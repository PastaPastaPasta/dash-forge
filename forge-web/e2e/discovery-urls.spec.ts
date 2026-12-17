import { test, expect, type Page } from '@playwright/test'
import { atRoute, collectPageErrors, countDapi, countDocumentQueries, DAPI_METHOD, DAPI_RESEND_SLACK, decodeDocumentsRequest, DEMO, deployment, loadSeedPulls, nodeSdk, ownerIs, repoUrl, runAxe, shot, skipWithoutFixture } from './helpers'
import { quorumGuard } from './quorum-sync'

// needs the read fixture seeded on this network (e2e/network.ts)
skipWithoutFixture()

// Not inside bonsia's quorum-service lag (#212): these specs count requests or read Verification.
test.beforeEach(quorumGuard)

/**
 * G14 (L-25, L-27, L-40): Explore search, the jump box, GitHub-style short URLs and the
 * Stargazers page, signed out, reads only, on moutai:
 *
 *   E2E_DEVNET=sakura E2E_PORT=<free port> pnpm exec playwright test discovery-urls.spec.ts
 *
 * The search and jump cases use the read fixture (`forge-v2-demo`), which every devnet has.
 * The showcase cases resolve the mirrors' owners by DPNS name, so they survive a devnet
 * re-mint; they skip (with the reason) where the showcase is not mirrored.
 */

/** Owner ids of showcase mirrors by DPNS label, read in Node (independent of the app). */
const showcaseOwners = new Map<string, Promise<string | null>>()
function showcaseOwner(label: string): Promise<string | null> {
  let owner = showcaseOwners.get(label)
  if (owner === undefined) {
    owner = nodeSdk()
      .then(async (sdk) => {
        const id = await sdk.dpns.resolveName(`${label}.dash`)
        return id ? String(id) : null
      })
      .catch(() => null)
    showcaseOwners.set(label, owner)
  }
  return owner
}

/** A repo card link in `scope` addressing `owner`'s repo `name`. */
function cardLink(page: Page, scope: string, owner: string, name: string) {
  return page.getByTestId(scope).locator(`a[href*="owner=${owner}"][href*="name=${name}"]`).first()
}

test('g1. Explore search finds the fixture repo by a name prefix, in one composite per page', async ({ page }) => {
  const { errors } = collectPageErrors(page)
  const dapi = countDapi(page)
  // Only the search composite's page names the `repo` type with a `name` range; count it.
  const repoReads = countDocumentQueries(page, 'forge-v2-')
  await page.goto('/explore/?q=forge-v2-dem', { waitUntil: 'domcontentloaded' })
  const results = page.getByTestId('explore-search-results')
  await expect(results.getByRole('heading', { name: /Results for “forge-v2-dem”/ })).toBeVisible()
  await expect(cardLink(page, 'explore-search-results', DEMO.owner, DEMO.name)).toBeVisible({ timeout: 60_000 })
  // The fixture has one star, read in the same composite (the card shows the proven count).
  await expect(results.locator('[title="Stars (provable count)"]').first()).toBeVisible()
  // The profile side's DPNS lookup names the homograph-safe label (f0rge-…), so it is not counted here.
  expect(repoReads.count(), 'the search is one composite (no per-repo reads)').toBe(1)
  await shot(page, 'g14-explore-search')
  test.info().annotations.push({ type: 'dapi', description: JSON.stringify(Object.fromEntries(dapi)) })

  // The box submits into ?q=: a new term replaces the results; nothing found says so, with one next step.
  const box = page.getByRole('searchbox', { name: /search repos, profiles and organizations/i })
  await expect(box).toHaveValue('forge-v2-dem')
  await box.fill('no such repo!')
  await box.press('Enter')
  await expect(page).toHaveURL(/\/explore\/?\?q=no\+such\+repo/)
  await expect(results.getByRole('status')).toContainText('No results for “no such repo!”', { timeout: 60_000 })
  await box.fill('zz-no-repo-starts-with-this')
  await box.press('Enter')
  const none = results.getByRole('status')
  await expect(none).toContainText('No results for “zz-no-repo-starts-with-this”', { timeout: 60_000 })
  await none.getByRole('button', { name: 'Clear search' }).click()
  await expect(page).toHaveURL(/\/explore\/?$/)
  await page.goto('/explore/?q=zz-no-repo-starts-with-this', { waitUntil: 'domcontentloaded' })
  await expect(results.getByRole('status')).toContainText('No results for', { timeout: 60_000 })

  const serious = await runAxe(page, 'explore-search')
  expect(serious, serious.map((v) => `${v.id}: ${v.help}`).join('\n')).toEqual([])
  expect(errors, errors.join('\n')).toEqual([])
})

test('g2. Explore: most starred (labelled with its bound), recently updated, and recent repos page', async ({ page }) => {
  const { errors } = collectPageErrors(page)
  const dapi = countDapi(page)
  let domainReads = 0
  page.on('request', (req) => {
    if (DAPI_METHOD.exec(req.url())?.[1] === 'getDocuments' && decodeDocumentsRequest(req.postDataBuffer())?.documentType === 'domain') domainReads++
  })
  await page.goto('/explore/', { waitUntil: 'domcontentloaded' })
  const starred = page.getByTestId('explore-most-starred')
  // A ranking that settles empty hides its section.
  await expect(starred.locator('a[href*="/repo"], [data-empty]').first().or(starred.and(page.locator('[data-empty-section]')))).toBeAttached({ timeout: 60_000 })
  // Every ranked card shows its exact star count.
  const cards = starred.locator('a[href*="/repo"]')
  if ((await cards.count()) > 0) await expect(starred.locator('[title="Stars (provable count)"]').first()).toBeVisible()
  // The heading says how far the read went when it did not see every star.
  const partial = starred.locator('[data-partial]')
  if (await partial.isVisible()) await expect(starred.getByRole('heading')).toContainText(/Most starred among \d+ stars read/)

  const updated = page.getByTestId('explore-recently-updated')
  await expect(updated.getByRole('heading')).toContainText('Recently active')
  await expect(updated.locator('a[href*="/repo"], [data-empty]').first()).toBeVisible({ timeout: 60_000 })

  // "More repos" leaves out the repos Recently active shows, so it can be hidden when those are all.
  const recent = page.getByTestId('explore-recent-repos')
  const readMarker = page.getByTestId('explore-recent-read')
  await expect(readMarker).toHaveAttribute('data-settled', 'true', { timeout: 60_000 })
  // The first page's repos, read for "Recently released" (one read each): REPO_PAGE (24,
  // lib/view/discovery.ts) at most. A network with fewer repos (a scratch registration holds only
  // its own) fills less of it, so what it protects is the page size and the paging, not a fixture size.
  const firstPage = Number(await readMarker.getAttribute('data-first'))
  // Zero when the newest page is all test fixtures (testnet's nightly); Recently active above shows repos.
  expect(firstPage).toBeGreaterThanOrEqual(0)
  expect(firstPage).toBeLessThanOrEqual(24)
  // Test fixtures (`e2e-…`) are left out of the list, so a full page read can show fewer cards:
  // "Load more" is the signal that repos remain, not the card count.
  // Recent reads on by itself past pages of test fixtures, at most 4 page reads, before any click.
  const autoPages = Number(await readMarker.getAttribute('data-pages'))
  expect(autoPages).toBeLessThanOrEqual(4)
  const more = recent.getByRole('button', { name: 'Load more repos' })
  let clicked = 0
  if (await more.isVisible()) {
    const readBefore = Number(await readMarker.getAttribute('data-read'))
    await more.click()
    clicked = 1
    // A page of only fixtures adds no card: the read itself (rows read, or no more to read) is the progress.
    await expect
      .poll(async () => Number(await readMarker.getAttribute('data-read')) > readBefore || !(await more.isVisible()), { timeout: 60_000 })
      .toBe(true)
  }
  await shot(page, 'g14-explore-sections')

  // Request budget, derived from the page's shape rather than from the devnet's size: Featured is
  // one composite of the showcase repos (1, QW-045); trending,
  // most starred and most forked are a proved ranked read and one composite each (6; on the
  // fused star Trending's owner self-star check is a lookup in that composite, not a read per
  // repo created in the week, which made this 39 on a young devnet); recent is
  // one composite per page (2 here); "Recently released" reads the latest release of each repo
  // on the first recent page (one read per card, `firstPage`). Stars, issue counts, pushes and
  // the owners' DPNS names ride in those composites, so however many repos or distinct owners
  // the shared devnet grows, nothing else is read. A later recent page whose composite the node
  // refused fell back to the plain query and read each new owner's name on its own (it stepped
  // this past 40 as bonsia grew): no top-level `domain` read at all is allowed.
  const recentPages = autoPages + clicked
  const docs = dapi.get('getDocuments') ?? 0
  test.info().annotations.push({ type: 'dapi', description: JSON.stringify(Object.fromEntries(dapi)) })
  expect(dapi.get('getDocumentsCount') ?? 0, 'counts ride in the composites').toBe(0)
  expect(domainReads, 'owner names ride in the composites (no per-owner DPNS read)').toBe(0)
  expect(docs, `getDocuments on Explore (1 featured + 6 ranked + ${recentPages} recent pages + ${firstPage} release reads)`).toBeLessThanOrEqual(1 + 6 + recentPages + firstPage + DAPI_RESEND_SLACK)
  expect(errors, errors.join('\n')).toEqual([])
})

/** Every owner of a repo called `name` on the devnet, read in Node (the `repo.name` index). */
async function ownersOf(name: string): Promise<string[]> {
  const sdk = await nodeSdk()
  const r: Map<string, { toJSON(v: number): Record<string, unknown> } | undefined> = await sdk.documents.query({
    dataContractId: deployment().v2.forgeCore.contractId,
    documentTypeName: 'repo',
    where: [['name', '==', name]],
    orderBy: [['name', 'asc']],
    limit: 20,
  })
  return [...r.values()].filter((d) => d !== undefined).map((d) => String(d!.toJSON(14)['$ownerId']))
}

test('g3. the jump box: Enter on a bare word opens the search results, never a guessed profile or repo', async ({ page }) => {
  const { errors } = collectPageErrors(page)
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  const jump = page.getByLabel(/jump to a repo/i).first()
  const results = page.getByTestId('explore-search-results')

  // A repo name: the results list it, and a pick opens it.
  expect(await ownersOf(DEMO.name)).toContain(DEMO.owner)
  await jump.fill(DEMO.name)
  await jump.press('Enter')
  await expect(page).toHaveURL(new RegExp(`/explore/?\\?q=${DEMO.name}$`))
  await expect(results.getByRole('heading', { name: `Results for “${DEMO.name}”` })).toBeVisible()
  await expect(cardLink(page, 'explore-search-results', DEMO.owner, DEMO.name)).toBeVisible({ timeout: 60_000 })
  await shot(page, 'g14-jump-results')
  await cardLink(page, 'explore-search-results', DEMO.owner, DEMO.name).click()
  await expect(page).toHaveURL(atRoute(new RegExp(`/repo/?\\?${await ownerIs(DEMO.owner)}&name=${DEMO.name}`)), { timeout: 60_000 })
  await expect(page.getByText('No such identity')).toHaveCount(0)

  // A word that names nothing: "No results", with one next step.
  await jump.fill('zz-nothing-called-this')
  await jump.press('Enter')
  await expect(page).toHaveURL(/\/explore\/?\?q=zz-nothing-called-this/)
  await expect(results.getByRole('status')).toContainText('No results for “zz-nothing-called-this”', { timeout: 60_000 })
  await expect(results.getByRole('button', { name: 'Clear search' })).toBeVisible()

  // Free text (an organization's name has spaces): searched, never silently ignored.
  await jump.fill('Zz Nothing Guild')
  await jump.press('Enter')
  await expect(page).toHaveURL(/\/explore\/?\?q=Zz(%20|\+)Nothing(%20|\+)Guild/)
  await expect(results.getByRole('status')).toContainText('No results for “Zz Nothing Guild”', { timeout: 60_000 })

  // owner/name still goes straight to the repo (unchanged).
  await jump.fill(`${DEMO.owner}/${DEMO.name}`)
  await jump.press('Enter')
  await expect(page).toHaveURL(atRoute(new RegExp(`/repo/?\\?${await ownerIs(DEMO.owner)}&name=${DEMO.name}(&|$)`)))
  expect(errors, errors.join('\n')).toEqual([])
})

test('g4. short URLs: branches, tags, stargazers, commit, releases/tag, tree, pull files, issues ?q=', async ({ page }) => {
  const base = `/${DEMO.owner}/${DEMO.name}`
  // Any real PR works for the pull/files case (only the canonical URL and "Files changed" are
  // checked): its number now comes from the seed summary, not the literal 1 (dense shared
  // numbering, forge-v2.md §6.2 — #1 is an issue in this fixture).
  const pr = loadSeedPulls().approved
  const cases: [string, RegExp, RegExp][] = [
    [`${base}/branches`, /\/repo\/branches\/?\?owner=/, /main/],
    [`${base}/tags`, /\/repo\/tags\/?\?owner=/, /v0\.1\.0/],
    [`${base}/stargazers`, /\/repo\/stargazers\/?\?owner=/, /Stargazers/],
    [`${base}/releases/tag/v0.1.0`, /\/repo\/release\/?\?owner=.*tag=v0\.1\.0/, /v0\.1\.0/],
    [`${base}/tree/main/src`, /\/repo\/tree\/?\?owner=.*ref=main&path=src/, /main\.rs/],
    [`${base}/pull/${pr}/files`, new RegExp(`/repo/pull/?\\?owner=.*number=${pr}&tab=files`), /Files changed/],
    [`${base}/issues?q=is%3Aclosed`, /\/repo\/issues\/?\?owner=.*q=is%3Aclosed/, /closed/i],
  ]
  for (const [short, canonical, content] of cases) {
    await page.goto(short, { waitUntil: 'domcontentloaded' })
    await expect(page, short).toHaveURL(atRoute(canonical), { timeout: 30_000 })
    await expect(page.getByText('Nothing here'), short).toHaveCount(0)
    await expect(page.locator('main').getByText(content).first(), short).toBeVisible({ timeout: 60_000 })
  }

  // /commit/<sha>: take the tip of main from the Branches page, open its short URL.
  await page.goto(`${base}/branches`, { waitUntil: 'domcontentloaded' })
  const tip = page.locator('main a[href*="/repo/commit"]').first()
  await expect(tip).toBeVisible({ timeout: 60_000 })
  const oid = new URL(String(await tip.getAttribute('href')), page.url()).searchParams.get('oid') ?? ''
  expect(oid).toMatch(/^[0-9a-f]{40}$/)
  await page.goto(`${base}/commit/${oid.slice(0, 12)}`, { waitUntil: 'domcontentloaded' })
  await expect(page).toHaveURL(atRoute(new RegExp(`/repo/commit/?\\?owner=.*oid=${oid.slice(0, 12)}`)))
  await expect(page.locator('main h1').first()).toBeVisible({ timeout: 60_000 })
  await expect(page.getByText('Nothing here')).toHaveCount(0)
  await shot(page, 'g14-short-commit')
})

test('g5. Stargazers has a heading, and no repo tab is lit', async ({ page }) => {
  const { errors } = collectPageErrors(page)
  await page.goto(repoUrl('stargazers'), { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { level: 1, name: /Stargazers/ })).toBeVisible({ timeout: 60_000 })
  await expect(page.locator('main [href*="/u/?id="], main [data-empty], main :text("No stargazers yet")').first()).toBeVisible({ timeout: 60_000 })
  const tabs = page.locator('a[aria-current="page"]')
  await expect(tabs.filter({ hasText: 'Code' })).toHaveCount(0)
  await shot(page, 'g14-stargazers')
  // On a Code route, Code is lit.
  await page.goto(repoUrl('branches'), { waitUntil: 'domcontentloaded' })
  await expect(page.locator('a[aria-current="page"]').filter({ hasText: 'Code' })).toHaveCount(1, { timeout: 60_000 })
  expect(errors, errors.join('\n')).toEqual([])
})

test('g6. showcase repos are discoverable: search, jump box and short URL (showcase repos)', async ({ page }) => {
  const owner = await showcaseOwner('unofficial-burntsushi-mirror')
  test.skip(owner === null, 'unofficial-burntsushi-mirror.dash does not resolve here: the showcase is not mirrored on this devnet')
  const id = owner as string
  await page.goto('/explore/?q=ripgr', { waitUntil: 'domcontentloaded' })
  await expect(cardLink(page, 'explore-search-results', id, 'ripgrep')).toBeVisible({ timeout: 60_000 })
  await shot(page, 'g14-showcase-search')

  const jump = page.getByLabel(/jump to a repo/i).first()
  await jump.fill('ripgrep')
  await jump.press('Enter')
  // The results list the repo (D-034: a bare word used to open /u/?name=ripgrep); a pick opens it.
  await expect(page).toHaveURL(/\/explore\/?\?q=ripgrep$/)
  await cardLink(page, 'explore-search-results', id, 'ripgrep').click({ timeout: 60_000 })
  await expect(page).toHaveURL(atRoute(new RegExp(`/repo/?\\?${await ownerIs(id)}&name=ripgrep`)), { timeout: 60_000 })

  await page.goto(`/${id}/ripgrep/tags`, { waitUntil: 'domcontentloaded' })
  await expect(page).toHaveURL(atRoute(/\/repo\/tags\/?\?owner=/))
  // A tag's link (the shell header's tabs would match a bare /repo prefix before the page resolves).
  await expect(page.locator('main a[href*="/repo/tree/"], main a[href*="/repo/release/"], main a[href*="/repo/commit/"]').first()).toBeVisible({ timeout: 60_000 })
})

test('g7. the address bar keeps the short URL: load, in-app navigation, Back, reload (CJ-6)', async ({ page }) => {
  const { errors } = collectPageErrors(page)
  // The owner is written by DPNS name when the fixture's owner has one, else by id.
  const owner = (await ownerIs(DEMO.owner)).slice('owner='.length)
  const shortOf = (rest: string): RegExp => new RegExp(`^[^?#]*/${owner}/${DEMO.name}/${rest}$`)
  const issues = shortOf('issues\\?(?:.*&)?q=is%3Aclosed(?:&.*)?')
  await page.goto(repoUrl('issues', '&q=is%3Aclosed'), { waitUntil: 'domcontentloaded' })
  await expect(page).toHaveURL(issues, { timeout: 60_000 })
  await expect(page).toHaveURL(atRoute(new RegExp(`/repo/issues/\\?${await ownerIs(DEMO.owner)}&name=${DEMO.name}&.*q=is%3Aclosed`)))
  await expect(page.getByTestId('issue-row').or(page.getByText(/No closed issues|No issues/i)).first()).toBeVisible({ timeout: 60_000 })
  await shot(page, 'g14-short-address-bar')
  // Copy link writes the owner as the address bar does.
  const barOwner = new URL(page.url()).pathname.split('/').at(-3)
  const copied = new URL(String(await page.getByTestId('copy-link').first().getAttribute('data-href')))
  expect(copied.pathname.split('/').at(-2)).toBe(barOwner)

  // In-app navigation: the next page's short URL.
  const pullsTab = page.getByRole('link', { name: /^Pull requests/ }).first()
  await pullsTab.click()
  await expect(page).toHaveURL(shortOf('pulls'), { timeout: 60_000 })
  await expect(pullsTab).toHaveAttribute('aria-current', 'page', { timeout: 60_000 })

  // The tab already open: no new history entry, and the address bar stays short.
  const entries = await page.evaluate(() => history.length)
  await pullsTab.click()
  await page.waitForTimeout(1_000)
  await expect(page).toHaveURL(shortOf('pulls'))
  expect(await page.evaluate(() => history.length)).toBe(entries)

  // Back: the issues search again, the same page.
  await page.goBack()
  await expect(page).toHaveURL(issues)
  await expect(page.getByRole('link', { name: /^Issues/ }).first()).toHaveAttribute('aria-current', 'page')

  // Reload: the 404 page's shim opens the route, and the address bar is short again.
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(page).toHaveURL(issues, { timeout: 60_000 })
  await expect(page.getByText('Nothing here')).toHaveCount(0)
  expect(errors, errors.join('\n')).toEqual([])
})
