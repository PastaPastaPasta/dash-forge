import { test, expect, type Locator } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { atRoute, collectPageErrors, DEMO, ownerIs, routeOf, runAxe, shot, skipWithoutFixture } from './helpers'
import { E2E_NETWORK, E2E_TARGET_NAME, sdkOptions } from './network'
import { quorumGuard } from './quorum-sync'

// needs the read fixture seeded on this network (e2e/network.ts)
skipWithoutFixture()

// Not inside the devnet's quorum-service lag (#212): these tests wait a fixed time for a page's
// Platform content.
test.beforeEach(quorumGuard)

/** The read fixture's owner (`forge-contracts/scripts/seed-v2-fixture.mjs`). */
const DEMO_OWNER = DEMO.owner

/**
 * Explore, the header and the notifications page, signed out, on a devnet (reads only):
 *
 *   E2E_DEVNET=sakura E2E_PORT=4323 pnpm exec playwright test v2-explore.spec.ts
 *
 * The signed-in halves (my repos, the inbox, the key top-up) are in v2-inbox-topup.spec.ts,
 * gated on E2E_WRITE because signing in registers a key.
 */


test('x1. explore lists recent repos, trending, most starred and most forked, and says what it cannot know', async ({ page }) => {
  const { errors } = collectPageErrors(page)
  await page.goto('/explore/', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Explore', level: 1 })).toBeVisible()
  const recent = page.getByTestId('explore-recently-updated').or(page.getByTestId('explore-recent-repos'))
  await expect(recent.locator('a[href*="/repo"]').first()).toBeVisible({ timeout: 60_000 })
  // Trending and Most starred are proved ranked reads (C-1); no "needs an indexer" note.
  await expect(page.getByTestId('trending-note')).toHaveCount(0)
  // Its time-range read lands in a fresh tab, though it can be the page's first query: the SDK
  // starts at the protocol version (14 or more for `timeRange`) the deployment's snapshots prove.
  // Test fixtures (`e2e-…`) are left out of the rankings.
  const trending = page.getByTestId('explore-trending')
  if (await shownOnceSettled(trending, 'ranked-row')) await expect(trending.getByRole('heading', { name: /Trending (this week|today)/ })).toBeVisible()
  await expect(trending.getByText('That read did not land')).toHaveCount(0)
  const starred = page.getByTestId('explore-most-starred')
  if (await shownOnceSettled(starred, 'ranked-row')) await expect(starred.getByRole('heading', { name: 'Most starred' })).toBeVisible()
  // Most forked (ranked repo.forkOf, fresh core): the repos that are not forks form the index's
  // null group, which is never shown as a row.
  const forked = page.getByTestId('explore-most-forked')
  if (await shownOnceSettled(forked, 'ranked-row')) await expect(forked.getByRole('heading', { name: 'Most forked' })).toBeVisible()
  expect(await forked.getByTestId('ranked-row').evaluateAll((els) => els.filter((el) => !el.getAttribute('data-repo-id')).length)).toBe(0)
  const released = page.getByTestId('explore-recently-released')
  if (await shownOnceSettled(released, 'release-row')) await expect(released).toContainText('no cross-repo index')
  await expect(page.getByText(/sign in to see your repos/i)).toBeVisible()
  await shot(page, 'd-explore-signed-out')
  const serious = await runAxe(page, 'explore')
  expect(serious, serious.map((v) => `${v.id}: ${v.help}`).join('\n')).toEqual([])
  expect(errors, errors.join('\n')).toEqual([])
})

test('Explore opens an exact owner/name search', async ({ page }) => {
  await page.goto('/explore/')
  const input = page.locator('#explore-search')
  await input.fill(`${DEMO_OWNER}/forge-v2-demo`)
  await input.press('Enter')
  await expect(page).toHaveURL(atRoute(new RegExp(`/repo/?\\?${await ownerIs(DEMO_OWNER)}&name=forge-v2-demo(&|$)`)))
})

test('x2. the header: New menu, jump box, and the landing links Explore', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('link', { name: 'Explore' }).first()).toBeVisible()
  await page.getByRole('button', { name: 'New', exact: true }).click()
  const menu = page.getByRole('navigation', { name: 'New' })
  await expect(menu.getByRole('link', { name: /Repository/ })).toHaveAttribute('href', /\/new/)
  await expect(menu.getByRole('link', { name: /Mirror a GitHub repo/ })).toHaveAttribute('href', /\/mirror\/?$/)
  await page.waitForTimeout(300)
  await shot(page, 'd-header-new-menu')
  await expect(page.getByRole('button', { name: 'New', exact: true })).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await expect(page.getByRole('button', { name: 'New', exact: true })).toBeFocused()

  // #n outside a repo explains itself; owner/name jumps.
  const jump = page.getByLabel(/jump to a repo/i).first()
  await jump.fill('#1')
  await jump.press('Enter')
  await expect(page.getByRole('status').filter({ hasText: /inside a repo/ })).toBeVisible()
  await jump.fill(`${DEMO_OWNER}/forge-v2-demo`)
  await jump.press('Enter')
  await expect(page).toHaveURL(atRoute(new RegExp(`/repo/?\\?${await ownerIs(DEMO_OWNER)}&name=forge-v2-demo(&|$)`)))
})

/**
 * Which numbers the demo repo has as issues and as PRs, read from Platform in Node. Issues and
 * PRs share one dense, per-repo number sequence (forge-v2.md §6.2: `tk` 0 for issues, 1 for
 * PRs) — a number can only ever be one or the other — and other suites keep opening PRs on this
 * repo, so the spec picks its cases from what is on chain instead of hard-coding them.
 */
async function demoNumbers(): Promise<{ issues: Set<number>; pulls: Set<number> }> {
  const root = resolve(__dirname, '../..')
  const evo = await import(pathToFileURL(join(root, 'forge-web/node_modules/@dashevo/evo-sdk/dist/evo-sdk.module.js')).href)
  const dep = JSON.parse(readFileSync(join(root, `forge-contracts/deployments/${E2E_TARGET_NAME}.json`), 'utf8'))
  const sdk = new evo.EvoSDK(sdkOptions(E2E_NETWORK === 'devnet' ? dep.dapiAddresses : undefined))
  await sdk.connect()
  const docs = async (dataContractId: string, documentTypeName: string, where: unknown[]): Promise<Record<string, unknown>[]> => {
    const r: Map<string, { toJSON(v: number): Record<string, unknown> } | undefined> = await sdk.documents.query({ dataContractId, documentTypeName, where, limit: 100 })
    return [...r.values()].filter((d): d is { toJSON(v: number): Record<string, unknown> } => d !== undefined).map((d) => d.toJSON(14))
  }
  const [repo] = await docs(dep.v2.forgeCore.contractId, 'repo', [['$ownerId', '==', DEMO_OWNER], ['name', '==', 'forge-v2-demo']])
  const numbers = async (type: string): Promise<Set<number>> =>
    new Set((await docs(dep.v2.forgeCollab.contractId, type, [['repoId', '==', repo?.['$id']]])).map((d) => Number(d['number'])))
  return { issues: await numbers('issue'), pulls: await numbers('patch') }
}

test('x3. #n in a repo opens the issue or the PR', async ({ page }) => {
  const { issues, pulls } = await demoNumbers()
  // Dense, shared numbering (forge-v2.md §6.2): a number is an issue XOR a PR, never both, so
  // the two sets are disjoint by construction. The old "both" chooser (app-header.tsx `goNumber`)
  // is defensive/unreachable code for this repo's own numbers now; nothing here exercises it.
  const overlap = [...issues].filter((n) => pulls.has(n))
  expect(overlap, 'issue and PR numbers must be disjoint under dense shared numbering').toEqual([])
  const issueOnly = [...issues][0]
  const pullOnly = [...pulls][0]
  const absent = Math.max(0, ...issues, ...pulls) + 1000
  test.info().annotations.push({ type: 'numbers', description: `issues ${[...issues]} · PRs ${[...pulls]}` })

  await page.goto(`/repo/?owner=${DEMO_OWNER}&name=forge-v2-demo`, { waitUntil: 'domcontentloaded' })
  const jump = page.getByLabel(/jump to a repo/i).first()
  const go = async (n: number): Promise<void> => {
    await jump.fill(`#${n}`)
    await jump.press('Enter')
  }

  // An issue number: straight to the issue.
  if (issueOnly !== undefined) {
    await go(issueOnly)
    await expect(page).toHaveURL(atRoute(new RegExp(`/repo/issue/?\\?.*number=${issueOnly}(&|$)`)), { timeout: 60_000 })
  }
  // A PR number: straight to the PR.
  if (pullOnly !== undefined) {
    await go(pullOnly)
    await expect(page).toHaveURL(atRoute(new RegExp(`/repo/pull/?\\?.*number=${pullOnly}(&|$)`)), { timeout: 60_000 })
  }

  // Neither: say so, stay put.
  // The page, not the address bar's spelling of its owner: that may turn to the owner's name meanwhile.
  const owner = new RegExp(`^${await ownerIs(DEMO_OWNER)}$`)
  const here = (): string => {
    const route = routeOf(page.url())
    const q = route.searchParams
    const who = owner.test(`owner=${q.get('owner')}`) ? DEMO_OWNER : q.get('owner')
    return `${route.pathname}?owner=${who}&name=${q.get('name')}&number=${q.get('number')}`
  }
  const before = here()
  await go(absent)
  await expect(page.getByRole('status').filter({ hasText: `No issue or PR #${absent}` })).toBeVisible({ timeout: 60_000 })
  expect(here()).toBe(before)
})

test('x4. notifications, signed out, say what they are', async ({ page }) => {
  await page.goto('/notifications/', { waitUntil: 'domcontentloaded' })
  await expect(page.getByText('This browser checks Dash Platform for activity while a Forge tab is open.', { exact: false })).toBeVisible()
  const serious = await runAxe(page, 'notifications-signed-out')
  expect(serious, serious.map((v) => `${v.id}: ${v.help}`).join('\n')).toEqual([])
})

test('x5. the header fits a 390 px phone', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  const page = await context.newPage()
  await page.goto('/explore/', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Explore', level: 1 })).toBeVisible()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow).toBeLessThanOrEqual(0)
  await expect(page.getByLabel(/jump to a repo/i).last()).toBeVisible()
  await expect(page.getByRole('button', { name: 'New', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /^sign in$/i }).first()).toBeVisible()
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await expect(page.getByRole('link', { name: /Mirror a GitHub repo/ })).toBeVisible()
  // The menu paints above the jump-box row: the point under its last item is the item.
  const item = page.getByRole('navigation', { name: 'New' }).getByRole('link').last()
  const box = await item.boundingBox()
  const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x ?? 0, y ?? 0)?.closest('a')?.textContent ?? '', [(box?.x ?? 0) + 20, (box?.y ?? 0) + 10])
  expect(hit).toBe(await item.textContent())
  await page.getByTestId('explore-recently-updated').locator('a[href*="/repo"]').first().waitFor({ timeout: 60_000 })
  await page.waitForTimeout(300)
  await shot(page, 'd-header-mobile-390')
  const serious = await runAxe(page, 'header-mobile')
  expect(serious, serious.map((v) => `${v.id}: ${v.help}`).join('\n')).toEqual([])
  await context.close()
})

/**
 * Wait for an Explore list that hides itself when it settles empty (`data-empty-section`) to
 * settle: true when it shows rows (`rowTestId`); false when it settled empty, hidden or kept
 * visible with its empty line because a partial-read note says something is missing.
 */
async function shownOnceSettled(section: Locator, rowTestId: string): Promise<boolean> {
  const hidden = section.and(section.page().locator('[data-empty-section]'))
  const emptyLine = section.locator('[data-empty]')
  await expect(section.getByTestId(rowTestId).first().or(hidden).or(emptyLine)).toBeAttached({ timeout: 60_000 })
  if ((await hidden.count()) > 0 || (await emptyLine.count()) > 0) return false
  await expect(section.getByTestId(rowTestId).first()).toBeVisible()
  return true
}
