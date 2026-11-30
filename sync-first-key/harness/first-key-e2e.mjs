// Live testnet e2e: a browser-created identity (no sync key) turns sync on with its phrase from
// the /org screen, then creates a 1-of-1 organization. Local static build on :4391.
import { chromium } from '/work/home/agent/workspace/dash-forge/.claude/worktrees/agent-a53fef7c207f8a6bd/forge-web/node_modules/@playwright/test/index.mjs'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const BASE = 'http://localhost:4391'
const ROOT = '/work/scratch/sfk/web'
const OUT = `${ROOT}/shots`
const STATE = `${ROOT}/state.json`
const LOG = `${ROOT}/e2e.log`
const SECRET = `${ROOT}/A.mnemonic`
mkdirSync(OUT, { recursive: true, mode: 0o700 })
const PASS = 'sfk-first-key-passphrase-2026'
const T = 300_000
const [cmd, ...rest] = process.argv.slice(2)
const log = (...a) => {
  const line = `${new Date().toISOString().slice(11, 19)} ${a.join(' ')}`
  console.log(line)
  appendFileSync(LOG, `${line}\n`)
}
const shot = async (page, name) => {
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true })
  log('shot', name)
}
const faucet = (address) => {
  const r = spawnSync('python3', ['-I', '/work/home/agent/.claude/skills/dash-faucet/scripts/request_core_faucet.py', address, '--amount', '0.05'], { encoding: 'utf8' })
  const txid = /"txid":\s*"([0-9a-f]+)"/.exec(r.stdout)?.[1]
  log('faucet', address, txid ?? `failed: ${r.stdout.slice(-300)} ${r.stderr.slice(-300)}`)
  return txid
}

async function open() {
  const browser = await chromium.launch()
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...(existsSync(STATE) ? { storageState: STATE } : {}) })
  const page = await ctx.newPage()
  page.on('console', (m) => {
    if (m.type() === 'error') log('console.error', m.text().slice(0, 300))
  })
  page.on('pageerror', (e) => log('pageerror', String(e).slice(0, 300)))
  const save = async () => writeFileSync(STATE, JSON.stringify(await ctx.storageState({ indexedDB: true })), { mode: 0o600 })
  return { browser, page, save }
}

async function createIdentity(page) {
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
  const btn = page.getByRole('banner').getByRole('button', { name: /^sign in$/i }).first()
  await btn.waitFor({ timeout: 90_000 })
  await btn.click()
  const more = page.getByTestId('signin-more')
  await more.or(page.getByTestId('tile-create')).first().waitFor({ timeout: 60_000 })
  if (!(await page.getByTestId('tile-create').isVisible())) await more.click()
  await page.getByTestId('tile-create').click()
  await page.getByRole('button', { name: 'Reveal recovery phrase' }).click()
  const words = await page.locator('[data-word]').allTextContents()
  if (words.length !== 12) throw new Error(`expected 12 words, got ${words.length}`)
  writeFileSync(SECRET, words.join(' '), { mode: 0o600 })
  log('phrase saved (12 words)')
  await page.getByRole('button', { name: 'I wrote them down' }).click()
  for (const input of await page.locator('input[id^="quiz-"]').all()) {
    const p = Number((await input.getAttribute('id')).slice(5))
    await input.fill(words[p])
  }
  await page.getByRole('button', { name: /^continue$/i }).click()
  const pwd = page.getByTestId('protect-password').first()
  await pwd.waitFor({ timeout: 30_000 })
  if ((await pwd.getAttribute('open')) === null) await pwd.locator('summary').click()
  await page.getByLabel('Passphrase', { exact: true }).fill(PASS)
  await page.getByLabel('Repeat passphrase').fill(PASS)
  await page.getByRole('button', { name: 'Continue to funding' }).click()
  const addr = page.getByTestId('deposit-address')
  await addr.waitFor({ state: 'attached', timeout: T })
  const address = (await addr.textContent()).trim()
  log('identity deposit address', address)
  await shot(page, '1-create-funding')
  faucet(address)
  await page.getByTestId('funds-pill').waitFor({ state: 'attached', timeout: 600_000 })
  log('identity created')
}

async function signIn(page) {
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
  const btn = page.getByRole('banner').getByRole('button', { name: /^sign in$|unlock$/i }).first()
  await page.getByTestId('funds-pill').or(btn).first().waitFor({ timeout: 90_000 })
  if (await page.getByTestId('funds-pill').isVisible()) return
  await btn.click()
  const pw = page.getByLabel('Passphrase', { exact: true })
  await pw.waitFor({ timeout: 30_000 })
  await pw.fill(PASS)
  await page.getByRole('button', { name: /^unlock$/i }).click()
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
  await page.waitForTimeout(1500)
}

async function main() {
  const { browser, page, save } = await open()
  try {
    if (cmd === 'create') {
      await createIdentity(page)
      await save()
      await shot(page, '2-created')
      return
    }
    await signIn(page)
    await unlockFull(page)
    await save()
    if (cmd === 'syncon') {
      await go(page, '/org/')
      const turnOn = page.getByTestId('org-sync-turn-on')
      await turnOn.waitFor({ timeout: 120_000 })
      log('org screen offers:', (await page.getByTestId('org-sync-first').innerText()).replace(/\n/g, ' | '))
      await shot(page, '3-org-turn-on-sync')
      await turnOn.click()
      const dlg = page.getByRole('dialog')
      await dlg.waitFor({ timeout: 30_000 })
      log('sheet:', (await dlg.innerText()).replace(/\n/g, ' | ').slice(0, 600))
      await shot(page, '4-turn-on-sheet')
      await dlg.locator('textarea').fill(readFileSync(SECRET, 'utf8'))
      await dlg.getByRole('button', { name: 'Turn on sync' }).click()
      const done = dlg.getByTestId('sync-key-done').or(dlg.getByRole('alert')).or(page.getByTestId('org-name'))
      await done.first().waitFor({ timeout: T })
      log('sheet result:', (await done.first().innerText()).replace(/\n/g, ' | '))
      await shot(page, '5-turn-on-done')
      if (await dlg.count()) await dlg.getByRole('button', { name: 'Close' }).click()
      await page.getByTestId('org-new').waitFor({ timeout: 60_000 })
      await page.getByTestId('org-name').waitFor({ timeout: 120_000 })
      await shot(page, '6-org-ready')
      await save()
    } else if (cmd === 'addkey') {
      await go(page, '/settings/storage/')
      const note = page.getByTestId('sync-note')
      await note.waitFor({ timeout: 90_000 })
      await page.waitForTimeout(5000)
      const sum = note.locator('summary')
      if (await sum.count()) await sum.click()
      await page.getByTestId('sync-add-key').click()
      const dlg = page.getByRole('dialog')
      await dlg.locator('textarea').fill(readFileSync(SECRET, 'utf8'))
      await dlg.getByRole('button', { name: 'Add the key' }).click()
      await dlg.getByTestId('sync-key-done').or(dlg.getByRole('alert')).first().waitFor({ timeout: T })
      log('add result:', (await dlg.innerText()).replace(/\n/g, ' | ').slice(0, 300))
      await shot(page, '7a-add-key-done')
      await save()
    } else if (cmd === 'settings') {
      await go(page, '/settings/storage/')
      const note = page.getByTestId('sync-note')
      await note.waitFor({ timeout: 90_000 })
      await page.waitForTimeout(15000)
      const sum = note.locator('summary')
      if (await sum.count()) await sum.click()
      log('sync note:', (await note.innerText()).replace(/\n/g, ' | '))
      await shot(page, rest[0] ?? '7-settings-synced')
    } else if (cmd === 'org') {
      const name = rest[0]
      await go(page, '/org/')
      await page.getByTestId('org-name').waitFor({ timeout: 120_000 })
      await page.waitForTimeout(3000)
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
        log('org deposit address', a)
        await shot(page, '8-org-funding')
        faucet(a)
      }
      let n = 0
      for (;;) {
        if (await page.getByTestId('org-title').count()) break
        const err = page.getByTestId('org-new-error')
        if (await err.count()) throw new Error(`create failed: ${await err.textContent()}`)
        if (n % 10 === 0) {
          const steps = page.getByTestId('org-create-steps')
          if (await steps.count()) log('steps:', (await steps.innerText()).replace(/\n/g, ' | '))
        }
        n++
        await page.waitForTimeout(3000)
        if (n > 400) throw new Error('create timed out')
      }
      log('org url', page.url())
      await page.waitForTimeout(8000)
      await shot(page, '9-org-1of1')
      await save()
    }
  } catch (e) {
    await shot(page, `fail-${cmd}`).catch(() => undefined)
    const d = page.getByRole('dialog')
    if (await d.count().catch(() => 0)) log('dialog:', (await d.first().innerText().catch(() => '')).replace(/\n/g, ' | ').slice(0, 600))
    throw e
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  log('FAILED', cmd, String(e?.stack ?? e).slice(0, 800))
  process.exit(1)
})
