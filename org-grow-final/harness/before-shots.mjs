// "Before" shots from a local static build of 68854986 (served on :4399, testnet): /org as a
// visitor and /org signed in with no organizations (import of a QA identity file).
import { chromium } from '/work/home/agent/workspace/dash-forge/forge-web/node_modules/@playwright/test/index.mjs'
const BASE = process.env.BASE ?? 'http://127.0.0.1:4399'
const OUT = process.argv[2]
const FILE = process.argv[3]
const PASS = 'org-grow-final-passphrase-2026'
const browser = await chromium.launch()
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const page = await ctx.newPage()
  await page.goto(`${BASE}/org/`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(8000)
  console.log('visitor:', (await page.locator('main').innerText()).replace(/\n/g, ' | '))
  await page.screenshot({ path: `${OUT}/before-org-visitor.png`, fullPage: true })
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' })
  const btn = page.getByRole('banner').getByRole('button', { name: /^sign in$/i }).first()
  await btn.waitFor({ timeout: 90_000 })
  await btn.click()
  const more = page.getByTestId('signin-more')
  await more.or(page.getByTestId('tile-import')).first().waitFor({ timeout: 60_000 })
  if (!(await page.getByTestId('tile-import').isVisible())) await more.click()
  await page.getByTestId('tile-import').click()
  await page.setInputFiles('input[type="file"]', FILE)
  const pwd = page.getByTestId('protect-password').first()
  if ((await pwd.count()) > 0 && (await pwd.getAttribute('open')) === null) await pwd.locator('summary').click()
  await page.getByLabel('Passphrase', { exact: true }).fill(PASS)
  await page.getByLabel('Repeat passphrase').fill(PASS)
  await page.getByRole('button', { name: /create this browser's key/i }).click()
  await page.getByTestId('funds-pill').waitFor({ state: 'attached', timeout: 300_000 })
  await page.evaluate(() => window.next.router.push('/org/'))
  await page.waitForTimeout(15000)
  console.log('signed in:', (await page.locator('main').innerText()).replace(/\n/g, ' | '))
  await page.screenshot({ path: `${OUT}/before-org-connect.png`, fullPage: true })
} finally {
  await browser.close()
}
