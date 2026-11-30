// Final live QA on the DEPLOYED testnet site: organizations made and grown in Forge.
// node final-e2e.mjs <cmd> <who> [args…]   (who = alice | bob | visitor | qaowner)
import { chromium } from '/work/home/agent/workspace/dash-forge/forge-web/node_modules/@playwright/test/index.mjs'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const BASE = process.env.BASE ?? 'https://testnet-forge.dashhq.org'
const ROOT = '/work/scratch/org-grow/final'
const OUT = `${ROOT}/shots`
const STATE = `${ROOT}/state`
const LOG = `${ROOT}/logs/web.log`
mkdirSync(OUT, { recursive: true })
const PASS = 'org-grow-final-passphrase-2026'
const T = 300_000
const [cmd, who, ...rest] = process.argv.slice(2)
const log = (...a) => {
  const line = `${new Date().toISOString().slice(11, 19)} [${who}] ${a.join(' ')}`
  console.log(line)
  appendFileSync(LOG, `${line}\n`)
}
const phraseFile = (name) => `${STATE}/${name}.mnemonic`
const rd = (n) => readFileSync(`${ROOT}/${n}.txt`, 'utf8').trim()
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
const flat = (s) => (s ?? '').replace(/\n/g, ' | ')

async function open(name) {
  const browser = await chromium.launch()
  const sf = `${STATE}/${name}.json`
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...(existsSync(sf) ? { storageState: sf } : {}) })
  const page = await ctx.newPage()
  page.on('console', (m) => {
    if (m.type() === 'error') log('console.error', m.text().slice(0, 300))
  })
  page.on('pageerror', (e) => log('pageerror', String(e).slice(0, 300)))
  const save = async () => {
    if (name === 'visitor') return
    writeFileSync(sf, JSON.stringify(await ctx.storageState({ indexedDB: true })), { mode: 0o600 })
  }
  return { browser, page, save }
}

async function createIdentity(page, name) {
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
  const btn = page.getByRole('banner').getByRole('button', { name: /^sign in$/i }).first()
  await btn.waitFor({ timeout: 90_000 })
  await btn.click()
  const more = page.getByTestId('signin-more')
  await more.or(page.getByTestId('tile-create')).first().waitFor({ timeout: 60_000 })
  await shot(page, `${name}-0-signin-sheet`)
  if (!(await page.getByTestId('tile-create').isVisible())) await more.click()
  await page.getByTestId('tile-create').click()
  await page.getByRole('button', { name: 'Reveal recovery phrase' }).click()
  const words = await page.locator('[data-word]').allTextContents()
  if (words.length !== 12) throw new Error(`expected 12 words, got ${words.length}`)
  writeFileSync(phraseFile(name), words.join(' '), { mode: 0o600 })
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
  await shot(page, `${name}-1-create-funding`)
  // Use the sheet's own faucet button when there is one; else the faucet API.
  const fbtn = page.getByRole('button', { name: /faucet/i }).first()
  if (await fbtn.count()) {
    await fbtn.click()
    log('clicked the faucet button')
    const ok = await page.getByTestId('funds-pill').waitFor({ state: 'attached', timeout: 240_000 }).then(() => true, () => false)
    if (!ok) {
      await shot(page, `${name}-1b-faucet-button-slow`)
      faucet(address)
    }
  } else faucet(address)
  await page.getByTestId('funds-pill').waitFor({ state: 'attached', timeout: 600_000 })
  log('identity created')
}

async function signIn(page) {
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
  const btn = page.getByRole('banner').getByRole('button', { name: /^sign in$|unlock$/i }).first()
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
    if (who !== 'qaowner') throw new Error('no saved identity for ' + who)
    const more = page.getByTestId('signin-more')
    await more.or(page.getByTestId('tile-import')).first().waitFor({ timeout: 60_000 })
    if (!(await page.getByTestId('tile-import').isVisible())) await more.click()
    await page.getByTestId('tile-import').click()
    await page.setInputFiles('input[type="file"]', '/work/home/agent/forge-secrets/testnet/qa/OWNER.identity.json')
    const pwd = page.getByTestId('protect-password').first()
    if ((await pwd.count()) > 0 && (await pwd.getAttribute('open')) === null) await pwd.locator('summary').click()
    await page.getByLabel('Passphrase', { exact: true }).fill(PASS)
    await page.getByLabel('Repeat passphrase').fill(PASS)
    await page.getByRole('button', { name: /create this browser's key/i }).last().click()
    const lag = page.getByText(/signing in did not finish/i)
    await page.getByTestId('funds-pill').or(lag).first().waitFor({ state: 'attached', timeout: T })
    if (await lag.count()) {
      log('sign-in sheet:', flat(await lag.first().innerText()))
      await shot(page, `${who}-signin-lag`)
      await page.waitForTimeout(15000)
      const unlock = page.getByRole('button', { name: /^unlock/i }).or(page.getByText(/^unlock it instead$/i)).first()
      await unlock.click()
      const pw = page.getByLabel('Passphrase', { exact: true })
      await pw.waitFor({ timeout: 30_000 })
      await pw.fill(PASS)
      await page.getByRole('button', { name: /^unlock$/i }).last().click()
    }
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

async function watchChange(page, tag, ms) {
  const until = Date.now() + ms
  let last = ''
  let seen = false
  let n = 0
  while (Date.now() < until) {
    const steps = page.getByTestId('org-change-steps')
    const txt = (await steps.count()) ? flat(await steps.first().innerText({ timeout: 2000 }).catch(() => '(gone)')) : '(no change card)'
    const stage = (await page.getByTestId('org-change').count()) ? await page.getByTestId('org-change').first().getAttribute('data-stage', { timeout: 2000 }).catch(() => 'none') : 'none'
    const title = (await page.getByTestId('org-title').count()) ? flat(await page.getByTestId('org-title').first().innerText({ timeout: 2000 }).catch(() => '')) : ''
    if (txt + stage + title !== last) {
      log(cmd, 'stage', stage, txt, '| title', title)
      if (n < 6) await shot(page, `${tag}-${who}-${cmd}-step${n++}`)
    }
    last = txt + stage + title
    if (stage !== 'none') seen = true
    if ((await page.getByTestId('org-join-done').count()) > 0) {
      log('join done')
      break
    }
    if (cmd !== 'join' && stage === 'none' && seen) break
    await page.waitForTimeout(4000)
  }
}

async function main() {
  const { browser, page, save } = await open(who)
  try {
    if (cmd === 'newid') {
      await createIdentity(page, who)
      await save()
      await shot(page, `${who}-2-created`)
      return
    }
    if (cmd === 'visitor') {
      const org = rd('org')
      const repo = rd('repo')
      await page.goto(`${BASE}/org/`, { waitUntil: 'networkidle' })
      await page.waitForTimeout(5000)
      log('visitor /org:', flat(await page.locator('main').innerText()).slice(0, 600))
      await shot(page, 'after-org-visitor')
      await page.goto(`${BASE}/org/?id=${org}`, { waitUntil: 'networkidle' })
      await page.waitForTimeout(10000)
      log('visitor org page:', flat(await page.locator('main').innerText()).slice(0, 800))
      await shot(page, 'visitor-org-page')
      await page.goto(`${BASE}/repo/?owner=${org}&name=${repo}`, { waitUntil: 'networkidle' })
      await page.waitForTimeout(15000)
      log('visitor repo page:', flat(await page.locator('main').innerText()).slice(0, 1200))
      await shot(page, 'visitor-repo-page')
      await page.goto(`${BASE}/repo/commits/?owner=${org}&name=${repo}`, { waitUntil: 'networkidle' })
      await page.waitForTimeout(15000)
      log('visitor commits:', flat(await page.locator('main').innerText()).slice(0, 1500))
      await shot(page, 'visitor-repo-history')
      return
    }
    await signIn(page)
    await save()
    await unlockFull(page)
    await save()
    if (cmd === 'signin') return
    if (cmd === 'noorgs') {
      await go(page, '/org/')
      await page.waitForTimeout(12000)
      log('/org:', flat(await page.locator('main').innerText()).slice(0, 800))
      await shot(page, rest[0] ?? 'after-org-connect')
    } else if (cmd === 'syncon') {
      await go(page, '/org/')
      const turnOn = page.getByTestId('org-sync-turn-on')
      await turnOn.waitFor({ timeout: 120_000 })
      await page.waitForTimeout(3000)
      log('org screen offers:', flat(await page.getByTestId('org-sync-first').innerText()))
      await shot(page, `${who}-3-org-turn-on-sync`)
      await turnOn.click()
      const dlg = page.getByRole('dialog')
      await dlg.waitFor({ timeout: 30_000 })
      log('sheet:', flat(await dlg.innerText()).slice(0, 600))
      await shot(page, `${who}-4-turn-on-sheet`)
      await dlg.locator('textarea').fill(readFileSync(phraseFile(who), 'utf8'))
      await dlg.getByRole('button', { name: 'Turn on sync' }).click()
      const done = dlg.getByTestId('sync-key-done').or(dlg.getByRole('alert')).or(page.getByTestId('org-name'))
      await done.first().waitFor({ timeout: T })
      log('sheet result:', flat(await done.first().innerText()))
      await shot(page, `${who}-5-turn-on-result`)
      if ((await dlg.count()) && (await dlg.getByRole('button', { name: 'Close' }).count())) await dlg.getByRole('button', { name: 'Close' }).click()
      await page.getByTestId('org-name').waitFor({ timeout: 120_000 })
      await page.waitForTimeout(3000)
      log('/org after sync:', flat(await page.locator('main').innerText()).slice(0, 800))
      await shot(page, `${who}-6-org-ready`)
      await save()
    } else if (cmd === 'orgcreate') {
      const name = rest[0]
      await go(page, '/org/')
      await page.getByTestId('org-name').or(page.getByTestId('org-new-more')).first().waitFor({ timeout: 120_000 })
      await page.waitForTimeout(3000)
      if (!(await page.getByTestId('org-name').isVisible())) await page.getByTestId('org-new-more').locator('summary').click()
      const resume = page.getByTestId('org-new-resume')
      if (await resume.count()) await resume.click()
      else {
        await page.getByTestId('org-name').fill(name)
        await shot(page, '1-org-new-form')
        await page.getByTestId('org-create').click()
      }
      await page.getByTestId('org-create-progress').waitFor({ timeout: 60_000 })
      await shot(page, '2-org-create-progress')
      const addr = page.getByTestId('org-deposit-address')
      await addr.or(page.getByTestId('org-title')).first().waitFor({ state: 'attached', timeout: T })
      if (await addr.count()) {
        const a = (await addr.textContent()).trim()
        log('org deposit address', a)
        writeFileSync(`${ROOT}/org-deposit.txt`, a)
        await shot(page, '3-org-funding')
        const fbtn = page.getByTestId('org-funding').getByRole('button', { name: /faucet/i }).first()
        if (await fbtn.count()) {
          await fbtn.click()
          log('clicked the org faucet button')
        } else faucet(a)
      }
      let n = 0
      let fauceted = false
      for (;;) {
        if (await page.getByTestId('org-title').count()) break
        const err = page.getByTestId('org-new-error')
        if (await err.count()) throw new Error(`create failed: ${await err.textContent()}`)
        if (n % 5 === 0) {
          const steps = page.getByTestId('org-create-steps').or(page.getByTestId('org-new-steps'))
          if (await steps.count()) log('steps:', flat(await steps.first().innerText()))
          await shot(page, `3b-org-create-step-${String(n).padStart(3, '0')}`)
        }
        if (n === 60 && !fauceted && (await page.getByTestId('org-deposit-address').count())) {
          faucet(readFileSync(`${ROOT}/org-deposit.txt`, 'utf8').trim())
          fauceted = true
        }
        n++
        await page.waitForTimeout(3000)
        if (n > 400) throw new Error('create timed out')
      }
      log('org url', page.url())
      writeFileSync(`${ROOT}/org.txt`, new URL(page.url()).searchParams.get('id'))
      await page.waitForTimeout(10000)
      log('org page:', flat(await page.locator('main').innerText()).slice(0, 800))
      await shot(page, 'after-org-1of1')
      await save()
    } else if (cmd === 'org') {
      const org = rd('org')
      await go(page, `/org/?id=${org}`)
      await page.getByTestId('org-title').waitFor({ timeout: T })
      await page.waitForTimeout(Number(rest[1] ?? 15000))
      log('title:', await page.getByTestId('org-title').textContent())
      log('org page:', flat(await page.locator('main').innerText()).slice(0, 1200))
      await shot(page, rest[0] ?? `org-${who}`)
      await save()
    } else if (cmd === 'orglist') {
      await go(page, '/org/')
      await page.waitForTimeout(20000)
      log('/org:', flat(await page.locator('main').innerText()).slice(0, 800))
      await shot(page, rest[0] ?? `orglist-${who}`)
      if (rest[1]) {
        await go(page, `/org/?id=${rest[1]}`)
        await page.getByTestId('org-title').waitFor({ timeout: T })
        await page.waitForTimeout(20000)
        log('org page:', flat(await page.locator('main').innerText()).slice(0, 1200))
        await shot(page, `${rest[0]}-page`)
      }
    } else if (cmd === 'repo') {
      const org = rd('org')
      await go(page, `/org/?id=${org}`)
      await page.getByTestId('org-primary-new-repo').waitFor({ timeout: T })
      await shot(page, '4a-org-new-repo-primary')
      await page.getByTestId('org-primary-new-repo').click()
      const nameField = page.locator('#repo-name, input[name="name"]').first()
      await nameField.waitFor({ timeout: T })
      await page.getByTestId('new-org-note').waitFor({ timeout: T })
      log('note:', await page.getByTestId('new-org-note').textContent())
      await nameField.fill(rest[0])
      await page.waitForTimeout(1500)
      await shot(page, '4b-repo-form')
      await page.getByRole('button', { name: /^create/i }).last().click()
      const dlg = page.getByRole('dialog')
      await dlg.waitFor({ timeout: 30_000 })
      log('confirm:', flat(await dlg.innerText()).slice(0, 500))
      await shot(page, '4c-repo-confirm')
      await dlg.getByRole('button', { name: /sign & create|create/i }).last().click()
      await page.waitForURL(/\/repo\//, { timeout: T })
      log('repo url', page.url())
      writeFileSync(`${ROOT}/repo.txt`, rest[0])
      await page.waitForTimeout(10000)
      await shot(page, '4d-repo-created')
      await save()
    } else if (cmd === 'label') {
      const org = rd('org')
      const repo = rd('repo')
      const [labelName, tag] = rest
      await go(page, `/repo/labels/?owner=${org}&name=${repo}`)
      await page.getByTestId('labels-page').waitFor({ timeout: T })
      await page.getByRole('button', { name: /new label/i }).click()
      const form = page.getByTestId('label-new-form')
      await form.getByLabel('Label name').fill(labelName)
      await form.getByRole('button', { name: /create label/i }).click()
      const dlg = page.getByRole('dialog')
      if (await dlg.waitFor({ timeout: 20_000 }).then(() => true, () => false)) {
        log('label confirm:', flat(await dlg.innerText()).slice(0, 300))
        await dlg.getByRole('button', { name: /create|sign/i }).last().click()
        await dlg.waitFor({ state: 'detached', timeout: T })
      }
      await page.getByTestId('label-row').filter({ hasText: labelName }).first().waitFor({ timeout: T })
      log('created label', labelName, 'in', org, '/', repo)
      await page.waitForTimeout(2000)
      await shot(page, `${tag}-web-label`)
      await save()
    } else if (cmd === 'commits') {
      const org = rd('org')
      const repo = rd('repo')
      await go(page, `/repo/commits/?owner=${org}&name=${repo}`)
      await page.waitForTimeout(20000)
      log('commits:', flat(await page.locator('main').innerText()).slice(0, 1500))
      await shot(page, rest[0] ?? 'commits')
    } else if (cmd === 'invite') {
      const org = rd('org')
      const [member, threshold, tag] = rest
      await go(page, `/org/?id=${org}`)
      await page.getByTestId('org-primary-add-member').waitFor({ timeout: T })
      await page.getByTestId('org-primary-add-member').click()
      await page.getByTestId('org-member').fill(member)
      const sel = page.getByTestId('org-threshold')
      log('threshold options:', flat(await sel.innerText()), 'selected', await sel.inputValue())
      await sel.selectOption(threshold)
      await page.waitForTimeout(1000)
      await shot(page, `${tag}-add-member`)
      await page.getByTestId('org-invite').click()
      await page.getByTestId('org-join-link').waitFor({ timeout: T })
      const link = (await page.getByTestId('org-join-link').textContent()).trim()
      log('join link', link)
      writeFileSync(`${ROOT}/join-${tag}.txt`, link)
      await page.waitForTimeout(2000)
      await shot(page, `${tag}-invited`)
      // Stay on the page: the author posts config and the key-change request.
      await watchChange(page, tag, Number(rest[3] ?? 1_500_000))
      await page.waitForTimeout(10000)
      await shot(page, `${tag}-${who}-after`)
      await save()
    } else if (cmd === 'join' || cmd === 'approve' || cmd === 'watch') {
      const tag = rest[0]
      const org = rd('org')
      if (cmd === 'join') {
        const link = readFileSync(`${ROOT}/join-${tag}.txt`, 'utf8').trim()
        await go(page, link.replace(BASE, ''))
        await page.getByTestId('org-join-button').waitFor({ timeout: T })
        await page.waitForTimeout(3000)
        log('join screen:', flat(await page.locator('main').innerText()).slice(0, 600))
        await shot(page, `${tag}-join`)
        await page.getByTestId('org-join-button').click()
      } else {
        await go(page, `/org/?id=${org}`)
        await page.getByTestId('org-title').waitFor({ timeout: T })
        if (cmd === 'approve') {
          const ok = await page.getByTestId('org-change-approve').waitFor({ timeout: T }).then(() => true, () => false)
          await shot(page, `${tag}-${who}-approve-screen`)
          if (ok) {
            await page.getByTestId('org-change-approve').click()
            log('approved')
          } else log('no Approve button shown')
        }
      }
      await watchChange(page, tag, Number(rest[1] ?? 1_500_000))
      await page.waitForTimeout(5000)
      await shot(page, `${tag}-${who}-${cmd}-end`)
      await save()
    } else if (cmd === 'desc') {
      const org = rd('org')
      const repo = rd('repo')
      const text = rest[0]
      await go(page, `/repo/settings/?owner=${org}&name=${repo}`)
      const ta = page.locator('#repo-description')
      await ta.waitFor({ timeout: T })
      await page.waitForTimeout(8000)
      await ta.fill(text)
      await page.waitForTimeout(1000)
      await shot(page, 'desc-1-edit')
      await page.getByRole('button', { name: /^save/i }).first().click()
      const dlg = page.getByRole('dialog')
      await dlg.waitFor({ timeout: 30_000 })
      log('desc confirm:', flat(await dlg.innerText()).slice(0, 500))
      await shot(page, 'desc-2-confirm')
      await dlg.getByRole('button', { name: /sign & ask co-signers/i }).click()
      await dlg.waitFor({ state: 'detached', timeout: T }).catch(async () => {
        log('dialog still open:', flat(await dlg.innerText()).slice(0, 500))
      })
      await page.waitForTimeout(5000)
      log('after request:', flat(await page.locator('main').innerText()).slice(0, 800))
      await shot(page, 'desc-3-requested')
      await go(page, `/org/?id=${org}`)
      await page.getByTestId('org-title').waitFor({ timeout: T })
      await page.waitForTimeout(15000)
      log('org page:', flat(await page.locator('main').innerText()).slice(0, 1500))
      await shot(page, 'desc-4-org-request')
      await save()
    } else if (cmd === 'repopage') {
      const org = rd('org')
      const repo = rd('repo')
      await go(page, `/repo/?owner=${org}&name=${repo}`)
      await page.waitForTimeout(Number(rest[1] ?? 20000))
      log('repo page:', flat(await page.locator('main').innerText()).slice(0, 1200))
      await shot(page, rest[0] ?? 'repo-page')
    }
  } catch (e) {
    await shot(page, `fail-${cmd}-${who}`).catch(() => undefined)
    const d = page.getByRole('dialog')
    if (await d.count().catch(() => 0)) log('dialog:', flat(await d.first().innerText().catch(() => '')).slice(0, 600))
    throw e
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  log('FAILED', cmd, String(e?.stack ?? e).slice(0, 800))
  process.exit(1)
})
