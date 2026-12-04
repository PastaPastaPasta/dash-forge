#!/usr/bin/env node
/**
 * Checks that what a browser stored for an origin survives a hosting move
 * (docs/launch/workers-cutover.md). Run `write` before the DNS change and `read` after it, with
 * the same profile directory: one Chromium profile, so the only thing that changes is the host
 * answering the origin.
 *
 *   node scripts/storage-survival.mjs write https://testnet-forge.dashhq.org /work/tmp/cutover-profile
 *   node scripts/storage-survival.mjs read  https://testnet-forge.dashhq.org /work/tmp/cutover-profile
 *
 * `write` opens the app, lets it write its own state, then stores a marker in localStorage and in
 * an IndexedDB database. `read` exits 1 unless both markers, and every localStorage key and
 * IndexedDB database `write` saw, are still there. Both print which server answered
 * (`servedBy`): GitHub.com for Pages, cloudflare for Workers. The markers are the proof; the app
 * may recreate its own keys while `read` waits.
 *
 * Rehearsal: with RESOLVE_TO=127.0.0.1:<port>, the origin's host resolves to that address (an
 * HTTPS `wrangler dev --local-protocol https`), so `read` sees the same origin served by Workers
 * before any DNS change. Certificate errors are ignored in that mode only.
 */

import { chromium } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [mode, origin, profile] = process.argv.slice(2)
if (!['write', 'read'].includes(mode) || !origin || !profile) {
  console.error('usage: storage-survival.mjs <write|read> <origin> <profile-dir>')
  process.exit(2)
}
const record = join(profile, 'storage-survival.json')
const resolveTo = process.env.RESOLVE_TO
const context = await chromium.launchPersistentContext(profile, {
  headless: true,
  ...(resolveTo
    ? { args: [`--host-resolver-rules=MAP ${new URL(origin).hostname}:443 ${resolveTo}`], ignoreHTTPSErrors: true }
    : {}),
})
const page = await context.newPage()
const response = await page.goto(`${origin}/`, { waitUntil: 'load' })
// Which host answered: storage belongs to the origin, so only this tells Pages from Workers.
const servedBy = `${response?.headers().server ?? '?'}${response?.headers()['cf-ray'] ? ' (cf-ray)' : ''}`
await page.waitForTimeout(15_000)

const snapshot = () =>
  page.evaluate(async () => {
    const dbs = indexedDB.databases ? (await indexedDB.databases()).map((d) => d.name).sort() : []
    const marker = await new Promise((resolve) => {
      const open = indexedDB.open('storage-survival', 1)
      open.onupgradeneeded = () => open.result.createObjectStore('kv')
      open.onsuccess = () => {
        const get = open.result.transaction('kv').objectStore('kv').get('marker')
        get.onsuccess = () => resolve(get.result ?? null)
        get.onerror = () => resolve(null)
      }
      open.onerror = () => resolve(null)
    })
    return { keys: Object.keys(localStorage).sort(), dbs, local: localStorage.getItem('storage-survival'), idb: marker }
  })

if (mode === 'write') {
  const stamp = new Date().toISOString()
  await page.evaluate(async (s) => {
    localStorage.setItem('storage-survival', s)
    await new Promise((resolve, reject) => {
      const open = indexedDB.open('storage-survival', 1)
      open.onupgradeneeded = () => open.result.createObjectStore('kv')
      open.onsuccess = () => {
        const tx = open.result.transaction('kv', 'readwrite')
        tx.objectStore('kv').put(s, 'marker')
        tx.oncomplete = resolve
        tx.onerror = reject
      }
      open.onerror = reject
    })
  }, stamp)
  const before = await snapshot()
  writeFileSync(record, JSON.stringify({ stamp, ...before }, null, 2))
  console.log(`wrote marker ${stamp} (servedBy ${servedBy}); ${before.keys.length} localStorage keys, ${before.dbs.length} IndexedDB databases`)
} else {
  const before = JSON.parse(readFileSync(record, 'utf8'))
  const after = await snapshot()
  const lostKeys = before.keys.filter((k) => !after.keys.includes(k))
  const lostDbs = before.dbs.filter((d) => !after.dbs.includes(d))
  const ok = after.local === before.stamp && after.idb === before.stamp && lostKeys.length === 0 && lostDbs.length === 0
  console.log(JSON.stringify({ ok, servedBy, marker: before.stamp, localStorage: after.local, indexedDB: after.idb, lostKeys, lostDbs }, null, 2))
  await context.close()
  process.exit(ok ? 0 : 1)
}
await context.close()
