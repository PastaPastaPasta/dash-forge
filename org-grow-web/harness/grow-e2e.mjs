// Live testnet e2e for organizations made and grown in Forge (local build on :4377).
import { chromium } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'

const BASE = process.env.BASE ?? 'http://localhost:4377'
const ROOT = '/work/scratch/org-grow/web'
const OUT = `${ROOT}/shots`
const STATE = `${ROOT}/state`
const LOG = `${ROOT}/e2e.log`
mkdirSync(OUT, { recursive: true })
mkdirSync(STATE, { recursive: true, mode: 0o700 })
const PASS = 'org-grow-e2e-passphrase-2026'
const WHO = { alice: 'OWNER', bob: 'MAINTAINER', carol: 'COLLAB' }
const T = 300_000
const [cmd, who, ...rest] = process.argv.slice(2)
const log = (...a) => {
  const line = `${new Date().toISOString().slice(11, 19)} ${a.join(' ')}`
  console.log(line)
  appendFileSync(LOG, `${line}\n`)
}
const file = (name) => `/work/home/agent/forge-secrets/testnet/org-grow/${WHO[name]}.identity.json`
const mnemonic = (name) => JSON.parse(readFileSync(file(name), 'utf8')).mnemonic

async function open(name) {
  const browser = await chromium.launch()
  const sf = `${STATE}/${name}.json`
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...(existsSync(sf) ? { storageState: sf } : {}) })
  const page = await ctx.newPage()
  page.on('console', (m) => {
    if (m.type() === 'error') log('console.error', m.text().slice(0, 300))
  })
  page.on('pageerror', (e) => log('pageerror', String(e).slice(0, 300)))
  const save = async () => writeFileSync(sf, JSON.stringify(await ctx.storageState({ indexedDB: true })), { mode: 0o600 })
  return { browser, ctx, page, save }
}
const shot = async (page, name) => {
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true })
  log('shot', name)
}

async function signIn(page, name) {
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
  const banner = page.getByRole('banner')
  const btn = banner.getByRole('button', { name: /^sign in$|unlock$/i }).first()
  await page.getByTestId('funds-pill').or(btn).first().waitFor({ timeout: 90_000 })
  if (await page.getByTestId('funds-pill').isVisible()) return
  const isUnlock = /unlock/i.test((await btn.textContent()) ?? '')
  await btn.click()
  if (isUnlock) {
    const pw = page.getByLabel('Passphrase', { exact: true })
    await pw.waitFor({ timeout: 30_000 })
    await pw.fill(PASS)
    await page.getByRole('button', { name: /^unlock$/i }).click()
  } else {
    const more = page.getByTestId('signin-more')
    await more.or(page.getByTestId('tile-import')).first().waitFor({ timeout: 60_000 })
    if (!(await page.getByTestId('tile-import').isVisible())) await more.click()
    await page.getByTestId('tile-import').click()
    await page.setInputFiles('input[type="file"]', file(name))
    const pwd = page.getByTestId('protect-password').first()
    if ((await pwd.count()) > 0 && (await pwd.getAttribute('open')) === null) await pwd.locator('summary').click()
    await page.getByLabel('Passphrase', { exact: true }).fill(PASS)
    await page.getByLabel('Repeat passphrase').fill(PASS)
    await page.getByRole('button', { name: /create this browser's key/i }).click()
  }
  await page.getByTestId('funds-pill').waitFor({ state: 'attached', timeout: T })
}

async function unlockFull(page) {
  await page.goto(`${BASE}/settings/`, { waitUntil: 'domcontentloaded' })
  await page.getByTestId('encryption-key-panel').waitFor({ timeout: 90_000 })
  await page.waitForTimeout(2000)
  const pw = page.locator('#encryption-unlock-passphrase')
  if (await pw.count()) {
    await pw.fill(PASS)
    await pw.press('Enter')
    await pw.waitFor({ state: 'detached', timeout: 60_000 })
    log('unlocked fully')
  }
}

async function ensureSync(page, name) {
  await unlockFull(page)
  await page.locator('a[href="/settings/storage/"]').first().click()
  const note = page.getByTestId('sync-note')
  await note.waitFor({ timeout: 90_000 })
  await page.waitForTimeout(3000)
  const add = page.getByTestId('sync-add-key')
  if ((await add.count()) === 0 || !(await add.isVisible())) {
    const sum = note.locator('summary')
    if (await sum.count()) await sum.click()
  }
  if ((await add.count()) > 0 && (await add.isVisible())) {
    await add.click()
    const dlg = page.getByRole('dialog')
    await dlg.locator('textarea').fill(mnemonic(name))
    await dlg.getByRole('button', { name: /add the key/i }).click()
    await dlg.getByText(/Done\. Your settings sync/).waitFor({ timeout: 90_000 })
    log(name, 'sync key added')
  } else log(name, 'sync note:', (await note.innerText()).replace(/\n/g, ' | '))
}

/** Client-side navigation: a reload would drop the full unlock the sync key needs. */
async function go(page, path) {
  const ok = await page.evaluate((u) => {
    const r = window.next?.router
    if (r && typeof r.push === 'function') {
      r.push(u)
      return true
    }
    return false
  }, path)
  if (!ok) throw new Error('no client router')
  await page.waitForURL((u) => `${u.pathname}${u.search}`.startsWith(path.split('#')[0]) || u.href.includes(path), { timeout: 60_000 }).catch(() => undefined)
}

async function main() {
  const { browser, page, save } = await open(who)
  try {
    await signIn(page, who)
    await save()
    if (cmd !== 'signin') await unlockFull(page)
    if (cmd === 'signin') {
      await ensureSync(page, who)
      await save()
    } else if (cmd === 'create') {
      const name = rest[0]
      await go(page, '/org/')
      await page.getByTestId('org-new').waitFor({ timeout: 90_000 })
      await page.waitForTimeout(3000)
      await shot(page, '1-org-empty')
      const resume = page.getByTestId('org-new-resume')
      if (await resume.count()) await resume.click()
      else {
        await page.getByTestId('org-name').fill(name)
        await page.getByTestId('org-create').click()
      }
      await page.getByTestId('org-create-progress').waitFor({ timeout: 60_000 })
      const addr = page.getByTestId('org-deposit-address')
      await addr.or(page.getByTestId('org-title')).first().waitFor({ state: 'attached', timeout: T })
      if (await addr.count()) {
        const a = (await addr.textContent()).trim()
        log('deposit address', a)
        writeFileSync(`${ROOT}/deposit.txt`, a)
        await shot(page, '2-create-funding')
      }
      // Funding happens outside (faucet); wait for the page to finish.
      let n = 0
      for (;;) {
        if (await page.getByTestId('org-title').count()) break
        const err = page.getByTestId('org-new-error')
        if (await err.count()) throw new Error(`create failed: ${await err.textContent()}`)
        if (n % 10 === 0) {
          const steps = page.getByTestId('org-create-steps')
          if (await steps.count()) log('steps:', (await steps.innerText()).replace(/\n/g, ' | '))
          if (n === 20) await shot(page, '2-create-progress')
        }
        n++
        await page.waitForTimeout(3000)
        if (n > 400) throw new Error('create timed out')
      }
      log('org url', page.url())
      writeFileSync(`${ROOT}/org.txt`, new URL(page.url()).searchParams.get('id'))
      await page.waitForTimeout(8000)
      await shot(page, '3-org-1of1')
    } else if (cmd === 'org') {
      const org = readFileSync(`${ROOT}/org.txt`, 'utf8').trim()
      await go(page, `/org/?id=${org}`)
      await page.getByTestId('org-title').waitFor({ timeout: T })
      await page.waitForTimeout(Number(rest[1] ?? 10000))
      log(who, 'title:', await page.getByTestId('org-title').textContent())
      await shot(page, rest[0] ?? `org-${who}`)
    } else if (cmd === 'repo') {
      const org = readFileSync(`${ROOT}/org.txt`, 'utf8').trim()
      await go(page, `/new/?owner=${org}`)
      const nameField = page.locator('#repo-name, input[name="name"]').first()
      await nameField.waitFor({ timeout: T })
      await page.getByTestId('new-org-note').waitFor({ timeout: T })
      log('note:', await page.getByTestId('new-org-note').textContent())
      await nameField.fill(rest[0])
      await page.waitForTimeout(1500)
      await page.getByRole('button', { name: /^create/i }).last().click()
      const dlg = page.getByRole('dialog')
      await dlg.waitFor({ timeout: 30_000 })
      await shot(page, '4-repo-confirm')
      await dlg.getByRole('button', { name: /sign & create/i }).click()
      await page.waitForURL(/\/repo\//, { timeout: T })
      log('repo url', page.url())
      await page.waitForTimeout(8000)
      await shot(page, '4-repo-created')
    } else if (cmd === 'label') {
      const org = readFileSync(`${ROOT}/org.txt`, 'utf8').trim()
      const [labelName, tag] = rest
      await go(page, `/repo/labels/?owner=${org}&name=widgets`)
      await page.getByTestId('labels-page').waitFor({ timeout: T })
      await page.getByRole('button', { name: /new label/i }).click()
      const form = page.getByTestId('label-new-form')
      await form.getByLabel('Label name').fill(labelName)
      await form.getByRole('button', { name: /create label/i }).click()
      const dlg = page.getByRole('dialog')
      if (await dlg.waitFor({ timeout: 20_000 }).then(() => true, () => false)) {
        await dlg.getByRole('button', { name: /create|sign/i }).last().click()
        await dlg.waitFor({ state: 'detached', timeout: T })
      }
      await page.getByTestId('label-row').filter({ hasText: labelName }).first().waitFor({ timeout: T })
      log(who, 'created label', labelName, 'in', org, '/widgets')
      await shot(page, `${tag}-creator-label`)
    } else if (cmd === 'invite') {
      const org = readFileSync(`${ROOT}/org.txt`, 'utf8').trim()
      const [member, threshold, tag] = rest
      await go(page, `/org/?id=${org}`)
      await page.getByTestId('org-primary-add-member').waitFor({ timeout: T })
      await page.getByTestId('org-primary-add-member').click()
      await page.getByTestId('org-member').fill(member)
      await page.getByTestId('org-threshold').selectOption(threshold)
      await shot(page, `${tag}-add-member`)
      await page.getByTestId('org-invite').click()
      await page.getByTestId('org-join-link').waitFor({ timeout: T })
      const link = (await page.getByTestId('org-join-link').textContent()).trim()
      log('join link', link)
      writeFileSync(`${ROOT}/join-${tag}.txt`, link)
      await shot(page, `${tag}-invited`)
    } else if (cmd === 'join' || cmd === 'approve' || cmd === 'watch') {
      const tag = rest[0]
      const link = readFileSync(`${ROOT}/join-${tag}.txt`, 'utf8').trim()
      const org = readFileSync(`${ROOT}/org.txt`, 'utf8').trim()
      if (cmd === 'join') {
        await go(page, link.replace(BASE, ''))
        await page.getByTestId('org-join-button').waitFor({ timeout: T })
        await shot(page, `${tag}-join`)
        await page.getByTestId('org-join-button').click()
      } else {
        await go(page, `/org/?id=${org}`)
        await page.getByTestId('org-title').waitFor({ timeout: T })
        if (cmd === 'approve') {
          await page.getByTestId('org-change-approve').waitFor({ timeout: T })
          await page.getByTestId('org-change-approve').click()
          log(who, 'approved')
        }
      }
      // Keep the page open while the duties run.
      const until = Date.now() + Number(rest[1] ?? 900_000)
      let last = ''
      let seen = false
      while (Date.now() < until) {
        const steps = page.getByTestId('org-change-steps')
        const txt = (await steps.count()) ? (await steps.first().innerText()).replace(/\n/g, ' | ') : '(no change card)'
        const stage = (await page.getByTestId('org-change').count()) ? await page.getByTestId('org-change').first().getAttribute('data-stage') : 'none'
        if (txt + stage !== last) log(who, cmd, 'stage', stage, txt)
        last = txt + stage
        if (stage !== 'none') seen = true
        if ((await page.getByTestId('org-join-done').count()) > 0 || (cmd !== 'join' && stage === 'none' && seen)) break
        await page.waitForTimeout(4000)
      }
      await save()
    }
    await save()
  } catch (e) {
    await shot(page, `fail-${cmd}-${who}`).catch(() => undefined)
    const d = page.getByRole('dialog')
    if (await d.count().catch(() => 0)) log('dialog:', (await d.first().innerText().catch(() => '')).replace(/\n/g, ' | ').slice(0, 600))
    throw e
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  log('FAILED', cmd, who, String(e?.stack ?? e).slice(0, 800))
  process.exit(1)
})
