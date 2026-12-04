#!/usr/bin/env node
/**
 * Compares how two origins serve one build (docs/launch/workers-cutover.md): every file in its
 * forge-manifest.json, and the routes that differ between hosts (deep links, 404s, redirects,
 * security.txt). Typically the live GitHub Pages site against `wrangler dev` on the same build.
 *
 *   node infra/workers-site/compare.mjs <manifest.json> <origin-a> <origin-b> [owner/repo]
 *
 * Prints a Markdown report. Exits 1 when a manifest file does not serve its hash on either side.
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const [manifestPath, a, b, repo = 'forge/dash-forge'] = process.argv.slice(2)
if (!manifestPath || !a || !b) {
  console.error('usage: compare.mjs <manifest.json> <origin-a> <origin-b> [owner/repo]')
  process.exit(2)
}
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const files = manifest.files
const byHash = new Map(Object.entries(files).map(([p, h]) => [h, p]))
const sha = (buf) => createHash('sha256').update(buf).digest('hex')
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compare.mjs)', Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }

/** Follows redirects by hand, so the chain is visible. A network error becomes a row, not a crash. */
async function get(origin, path) {
  try {
    return await fetchChain(origin, path)
  } catch (e) {
    return { status: `error: ${e.cause?.code ?? e.message}`, chain: '', type: '', cache: '', hash: '', served: '' }
  }
}

async function fetchChain(origin, path) {
  let url = new URL(path, origin)
  const chain = []
  for (let i = 0; i < 5; i++) {
    const r = await fetch(url, { headers: HEADERS, redirect: 'manual' })
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      chain.push(`${r.status}→${new URL(r.headers.get('location'), url).pathname}`)
      url = new URL(r.headers.get('location'), url)
      continue
    }
    const body = Buffer.from(await r.arrayBuffer())
    const h = sha(body)
    return {
      status: r.status,
      chain: chain.join(' '),
      type: (r.headers.get('content-type') ?? '').split(';')[0],
      cache: r.headers.get('cache-control') ?? '',
      hash: h,
      served: byHash.get(h) ?? `${body.length} B, not in manifest`,
    }
  }
  return { status: 'loop', chain: chain.join(' '), type: '', cache: '', hash: '', served: '' }
}

const enc = (p) => p.split('/').map(encodeURIComponent).join('/')
const rows = []
let mismatches = 0
const cacheByKind = new Map()
for (const [path, want] of Object.entries(files)) {
  const [ra, rb] = await Promise.all([get(a, `/${enc(path)}`), get(b, `/${enc(path)}`)])
  const okA = ra.hash === want
  const okB = rb.hash === want
  if (!okA || !okB) {
    mismatches++
    rows.push(`| \`${path}\` | ${ra.status} ${okA ? 'match' : 'DIFFERS'} | ${rb.status} ${okB ? 'match' : 'DIFFERS'} |`)
  }
  const kind = path.endsWith('.html') ? 'html' : path.startsWith('_next/static/') ? '_next/static' : 'other'
  const key = `${kind}\t${ra.cache}\t${rb.cache}`
  cacheByKind.set(key, (cacheByKind.get(key) ?? 0) + 1)
}

const [owner, name] = repo.split('/')
const routes = [
  '/',
  '/index.html',
  '/explore',
  '/explore/',
  '/404.html',
  '/404/',
  `/${owner}/${name}`,
  `/${owner}/${name}/issues/1`,
  `/${owner}/${name}/tree/HEAD/docs`,
  '/github.com/dashpay/dash',
  '/nope/x/y/z',
  '/_next/static/chunks/missing-0000.js',
  '/.well-known/security.txt',
  '/forge-manifest.json',
  '/og.png',
  '/robots.txt',
]
const cell = (r) => `${r.chain ? `${r.chain} ` : ''}**${r.status}** ${r.type} · ${r.served}`
const routeRows = []
for (const route of routes) {
  const [ra, rb] = await Promise.all([get(a, route), get(b, route)])
  routeRows.push(`| \`${route}\` | ${cell(ra)} | ${cell(rb)} |`)
}

console.log(`Build \`${manifest.commit}\` (${manifest.network}), ${Object.keys(files).length} files.\n`)
console.log(`**Manifest files:** ${Object.keys(files).length - mismatches} of ${Object.keys(files).length} serve their hash on both sides.\n`)
if (rows.length) console.log(`| File | A | B |\n|---|---|---|\n${rows.slice(0, 20).join('\n')}${rows.length > 20 ? `\n| … ${rows.length - 20} more | | |` : ''}\n`)
console.log(`| Route | A: ${a} | B: ${b} |\n|---|---|---|\n${routeRows.join('\n')}\n`)
console.log('| Files | Cache-Control A | Cache-Control B | Count |\n|---|---|---|---|')
for (const [key, n] of cacheByKind) {
  const [kind, ca, cb] = key.split('\t')
  console.log(`| ${kind} | \`${ca}\` | \`${cb}\` | ${n} |`)
}
process.exit(mismatches ? 1 : 0)
