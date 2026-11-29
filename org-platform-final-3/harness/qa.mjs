import { chromium } from 'playwright'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const BASE = process.env.BASE ?? 'https://testnet-forge.dashhq.org'
const ORG = '7xmySibLg9RELWNvBcaU4ErgK9w7tyjjb3zjWW1UbPhL'
const S = `${process.env.HOME}/s`
const OUT = `${process.env.HOME}/out`
const STATE = `${process.env.HOME}/state`
mkdirSync(OUT, { recursive: true })
mkdirSync(STATE, { recursive: true, mode: 0o700 })
const PASS = 'qa-final-org-passphrase-2026'
const WHO = { alice: 'OWNER', bob: 'MAINTAINER', carol: 'COLLAB' }
const [cmd, who, ...rest] = process.argv.slice(2)
const T = 180_000

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)
const shot = async (page, name) => {
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true })
  log('shot', name)
}

async function browserCtx(name) {
  const browser = await chromium.launch()
  const file = name ? `${STATE}/${name}.json` : null
  const ctx = await browser.newContext(file && existsSync(file) ? { storageState: file, viewport: { width: 1280, height: 900 } } : { viewport: { width: 1280, height: 900 } })
  const page = await ctx.newPage()
  page.on('console', (m) => { if (m.type() === 'error') log('console.error', m.text().slice(0, 300)) })
  return { browser, ctx, page, save: async () => file && writeFileSync(file, JSON.stringify(await ctx.storageState({ indexedDB: true })), { mode: 0o600 }) }
}

async function signIn(page, name) {
  const banner = page.getByRole('banner')
  const btn = banner.getByRole('button', { name: /^sign in$|unlock$/i }).first()
  await page.getByTestId('funds-pill').or(btn).first().waitFor({ timeout: 60_000 })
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
    await page.setInputFiles('input[type="file"]', `${S}/${WHO[name]}.identity.json`)
    const pwd = page.getByTestId('protect-password').first()
    if ((await pwd.count()) > 0 && (await pwd.getAttribute('open')) === null) await pwd.locator('summary').click()
    await page.getByLabel('Passphrase', { exact: true }).fill(PASS)
    await page.getByLabel('Repeat passphrase').fill(PASS)
    await page.getByRole('button', { name: /create this browser's key/i }).click()
  }
  await page.getByTestId('funds-pill').waitFor({ state: 'attached', timeout: T })
}

const phrase = (name) => readFileSync(`${S}/${name}.phrase`, 'utf8').trim()

async function orgPage(page, extra = '') {
  await page.goto(`${BASE}/org/?id=${ORG}${extra}`, { waitUntil: 'domcontentloaded' })
  await page.getByTestId('org-title').waitFor({ timeout: T })
  await page.getByTestId('org-request').or(page.getByText('Nothing waiting.')).first().waitFor({ timeout: T })
  await page.waitForTimeout(4000)
}

async function dumpCards(page) {
  const earlier = page.locator('summary', { hasText: /Earlier requests/ })
  if (await earlier.count()) await earlier.first().click()
  const cards = page.getByTestId('org-request')
  const n = await cards.count()
  const out = []
  for (let i = 0; i < n; i++) {
    const c = cards.nth(i)
    const id = (await c.locator('dd.font-mono').first().textContent().catch(() => '')) ?? ''
    out.push({ state: await c.getAttribute('data-state'), id: id.trim(), text: (await c.innerText()).split('\nDetails')[0].replace(/\n+/g, ' | ') })
  }
  return out
}

function card(page, id) {
  return page.getByTestId('org-request').filter({ has: page.locator('dd.font-mono', { hasText: id }) }).first()
}

async function fillPhraseIn(scope, name, prefix) {
  const field = scope.getByTestId('org-phrase')
  await field.waitFor({ timeout: 30_000 })
  await field.fill(phrase(name))
  const type = await field.getAttribute('type')
  log('phrase field type', type)
  if (prefix) {
    await shot(scope.page ? scope.page() : scope, `${prefix}-masked`)
  }
  return type
}

async function unlockAndSend(page, who, tag) {
  const unlock = page.getByRole('dialog', { name: /unlock to sign/i })
  await unlock.waitFor({ timeout: 60_000 })
  await fillPhraseIn(unlock, who, null)
  log('phrase type before show:', await unlock.getByTestId('org-phrase').getAttribute('type'))
  await shot(page, `${tag}-phrase-masked`)
  await unlock.getByTestId('org-phrase-show').click()
  log('phrase type after show:', await unlock.getByTestId('org-phrase').getAttribute('type'), 'aria-pressed', await unlock.getByTestId('org-phrase-show').getAttribute('aria-pressed'))
  await unlock.getByTestId('org-phrase-show').click()
  log('phrase type after hide:', await unlock.getByTestId('org-phrase').getAttribute('type'))
  await unlock.getByTestId('org-unlock-submit').click()
  await page.waitForURL(/sent=1/, { timeout: T })
  log('url:', page.url())
  await page.getByTestId('org-send').waitFor({ timeout: T })
  await page.waitForTimeout(5000)
  await shot(page, `${tag}-sent`)
}

async function main() {
  const { browser, page, save } = await browserCtx(cmd === 'visitor' ? null : who)
  try {
    if (cmd === 'visitor') {
      const repo = rest[0]
      await page.goto(`${BASE}/org/?id=${ORG}`, { waitUntil: 'domcontentloaded' })
      const chip = page.getByTestId('owner-chip').first()
      await chip.waitFor({ timeout: T })
      log('org page chip:', await chip.innerText())
      await page.waitForTimeout(3000)
      await shot(page, '1-visitor-org-page')
      await page.goto(`${BASE}/u/?id=${ORG}`, { waitUntil: 'domcontentloaded' })
      await page.getByTestId('owner-chip').first().waitFor({ timeout: 20_000 }).then(async () => log('profile chip:', await page.getByTestId('owner-chip').first().innerText())).catch((e) => log('profile chip: none', e.message.slice(0, 80)))
      await page.waitForTimeout(3000)
      await shot(page, '1-visitor-profile')
      if (repo) {
        await page.goto(`${BASE}/repo/?owner=${ORG}&name=${repo}`, { waitUntil: 'domcontentloaded' })
        await page.getByTestId('owner-chip').first().waitFor({ timeout: T }).then(async () => log('repo chip:', await page.getByTestId('owner-chip').first().innerText())).catch((e) => log('repo chip: none', e.message.slice(0, 80)))
        await page.waitForTimeout(3000)
        await shot(page, '1-visitor-repo')
      }
    } else if (cmd === 'signin') {
      await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
      await signIn(page, who)
      await save()
      log('signed in', who)
    } else if (cmd === 'org') {
      await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
      await signIn(page, who)
      await orgPage(page)
      log('title:', await page.getByTestId('org-title').innerText())
      log('publish panel button:', await page.getByRole('button', { name: /publish/i }).count(), 'edit profile button:', await page.getByTestId('org-profile-edit').count())
      const members = page.locator('summary', { hasText: /^Members/ })
      if (await members.count()) { await members.first().click(); log('members:', (await members.first().locator('..').innerText()).replace(/\n+/g, ' | ')) }
      await shot(page, `${rest[0] ?? 'org'}-${who}`)
      console.log(JSON.stringify(await dumpCards(page), null, 1))
      await save()
    } else if (cmd === 'listing') {
      const [repo, description, tag] = rest
      await page.goto(`${BASE}/repo/settings/?owner=${ORG}&name=${repo}`, { waitUntil: 'domcontentloaded' })
      await signIn(page, who)
      const d = page.locator('#repo-description')
      await d.waitFor({ timeout: T })
      await page.waitForFunction(() => !document.querySelector('#repo-description')?.disabled, null, { timeout: T })
      await d.fill(description)
      await page.getByRole('button', { name: /^save/i }).first().click()
      const dlg = page.getByRole('dialog')
      await dlg.getByRole('button', { name: /sign & ask co-signers/i }).waitFor({ timeout: 60_000 })
      await shot(page, `${tag}-confirm`)
      await dlg.getByRole('button', { name: /sign & ask co-signers/i }).click()
      const unlock = page.getByRole('dialog', { name: /unlock to sign/i })
      await unlock.waitFor({ timeout: 60_000 })
      await fillPhraseIn(unlock, who, null)
      log('phrase type before show:', await unlock.getByTestId('org-phrase').getAttribute('type'))
      await shot(page, '7-phrase-masked')
      await unlock.getByTestId('org-phrase-show').click()
      log('phrase type after show:', await unlock.getByTestId('org-phrase').getAttribute('type'), 'aria-pressed', await unlock.getByTestId('org-phrase-show').getAttribute('aria-pressed'))
      await unlock.getByTestId('org-phrase-show').click()
      log('phrase type after hide:', await unlock.getByTestId('org-phrase').getAttribute('type'))
      await unlock.getByTestId('org-unlock-submit').click()
      await page.waitForURL(/sent=1/, { timeout: T })
      log('url:', page.url())
      await page.getByTestId('org-send').waitFor({ timeout: T })
      await page.waitForTimeout(5000)
      await shot(page, `${tag}-sent`)
      await save()
    } else if (cmd === 'act') {
      const [action, id, tag] = rest
      await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
      await signIn(page, who)
      await orgPage(page, `&request=${id}`)
      const c = card(page, id)
      await c.waitFor({ timeout: T })
      log('card before:', await c.getAttribute('data-state'), (await c.innerText()).split('\nDetails')[0].replace(/\n+/g, ' | '))
      await shot(page, `${tag}-before`)
      if (action === 'view') {
        // nothing more
      } else if (action === 'dismiss') {
        await c.getByTestId('org-dismiss').click()
        await page.waitForTimeout(2000)
        log('cards with id after dismiss:', await card(page, id).count(), 'visible:', await card(page, id).isVisible().catch(() => false))
        await shot(page, `${tag}-dismissed`)
      } else {
        await c.getByTestId(action === 'sign' ? 'org-sign' : 'org-decline').click()
        const dlg = page.getByRole('dialog')
        await dlg.waitFor({ timeout: 30_000 })
        if (await dlg.getByTestId('org-phrase').count()) await fillPhraseIn(dlg, who, null)
        await shot(page, `${tag}-confirm`)
        await dlg.getByRole('button', { name: action === 'sign' ? /^sign$/i : /^decline$/i }).click()
        const started = Date.now()
        while (Date.now() - started < 300_000) {
          if ((await dlg.count()) === 0) break
          const txt = (await dlg.innerText().catch(() => '')).replace(/\n+/g, ' | ')
          if (/error|refus|won't|could not|failed/i.test(txt) && !/Confirm|Sign \(|Signing/.test(txt.slice(0, 20))) { log('dialog text:', txt.slice(0, 600)); break }
          await page.waitForTimeout(1000)
        }
        log('dialog open after action:', await dlg.count(), (await dlg.innerText().catch(() => '')).replace(/\n+/g, ' | ').slice(0, 600))
        await shot(page, `${tag}-result`)
        if (await dlg.count()) await page.keyboard.press('Escape')
        await page.waitForTimeout(8000)
        await orgPage(page, `&request=${id}`)
        const after = card(page, id)
        await after.waitFor({ timeout: T })
        log('card after:', await after.getAttribute('data-state'), (await after.innerText()).split('\nDetails')[0].replace(/\n+/g, ' | '))
        await shot(page, `${tag}-after`)
      }
      await save()
    } else if (cmd === 'profileedit') {
      const [field, value, tag] = rest
      await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
      await signIn(page, who)
      await orgPage(page)
      log('title:', await page.getByTestId('org-title').innerText())
      await page.getByTestId('org-profile-edit').click({ timeout: T })
      const form = page.getByTestId('org-profile-form')
      await form.waitFor({ timeout: 30_000 })
      await form.locator(`#profile-${field}`).fill(value)
      await shot(page, `${tag}-form`)
      await form.getByTestId('org-profile-save').click()
      const dlg = page.getByRole('dialog')
      await dlg.getByRole('button', { name: /sign & ask co-signers/i }).waitFor({ timeout: 60_000 })
      log('confirm dialog:', (await dlg.innerText()).replace(/\n+/g, ' | ').slice(0, 500))
      await shot(page, `${tag}-confirm`)
      await dlg.getByRole('button', { name: /sign & ask co-signers/i }).click()
      await unlockAndSend(page, who, tag)
      await save()
    } else if (cmd === 'profile') {
      await page.goto(`${BASE}/u/?id=${ORG}`, { waitUntil: 'domcontentloaded' })
      await page.waitForTimeout(12000)
      log('profile text:', (await page.locator('main').innerText()).replace(/\n+/g, ' | ').slice(0, 900))
      await shot(page, `${rest[0]}`)
    } else if (cmd === 'mainnet') {
      const base = 'https://forge.dashhq.org'
      const reads = []
      page.on('request', (r) => { if (/platform|dapi|grpc|evo|getDocuments|org/i.test(r.url()) && !r.url().startsWith(base)) reads.push(r.url()) })
      await page.goto(`${base}/org/`, { waitUntil: 'networkidle' })
      await page.getByTestId('org-off').waitFor({ timeout: 60_000 })
      log('mainnet /org:', await page.getByTestId('org-off').innerText())
      await shot(page, '8-mainnet-org')
      await page.goto(`${base}/org/?id=${ORG}`, { waitUntil: 'networkidle' })
      log('mainnet /org?id:', await page.getByTestId('org-off').innerText().catch(() => 'no org-off'))
      await shot(page, '8-mainnet-org-id')
      log('external requests:', JSON.stringify([...new Set(reads.map((u) => new URL(u).host + new URL(u).pathname))]))
    }
  } catch (e) {
    log('FAIL', e.message.slice(0, 800))
    await shot(page, `fail-${cmd}-${who ?? 'v'}-${Date.now()}`).catch(() => {})
    process.exitCode = 1
  } finally {
    await browser.close()
  }
}
main()
