import { test, expect, type Locator, type Page } from '@playwright/test'
import { DEMO, EMPTY, expectLanded, loadSeedPulls, repoUrl, runAxe, skipWithoutFixture, showOtherWays } from './helpers'
import { quorumGuard } from './quorum-sync'

// needs the read fixture seeded on this network (e2e/network.ts)
skipWithoutFixture()

/**
 * Accessibility via axe-core (WCAG 2.1 A/AA), on the forge-v2 read fixture (e2e/helpers.ts
 * `DEMO`), in BOTH themes.
 *
 * Target: 0 serious/critical violations on every route, each checked once its real content has
 * landed (not the loading shell). Moderate/minor findings are logged, not gated.
 *
 * The theme is set the way the app stores it (`localStorage.theme`, read by next-themes before
 * first paint), then switched in place after the dark check, and asserted on <html> each time:
 * emulating `prefers-color-scheme` alone does not switch the app, whose default is dark — which
 * is how an earlier "light" run was really a dark run.
 *
 * Each test waits a fixed 45 s for its page's Platform content, so it starts only while the
 * devnet's quorum keys can check DAPI's proofs (`quorum-sync.ts`): a test started in the gap
 * read nothing but "Waiting for the network's new quorum…" until it timed out.
 */

test.beforeEach(quorumGuard)

// A page whose URL needs a fixture PR number, resolved lazily (inside the test body) so
// importing this file never throws merely because the seed summary is absent.
type Href = string | (() => string)

const PAGES: [label: string, href: Href, ready: (page: Page) => Locator][] = [
  [
    'landing',
    '/',
    // A card, or the "Show all recent repos" offer when none of the newest has a description and a push.
    (page) => page.locator('section').filter({ hasText: 'Recent repos' }).first().locator('a[href*="/repo"], [data-testid="show-all-recent"]').first(),
  ],
  ['explore', '/explore/', (page) => page.getByRole('heading', { name: 'Explore' })],
  ['private', '/private/', (page) => page.getByRole('heading', { name: 'Private repositories', exact: true })],
  ['networks', '/networks/', (page) => page.getByRole('heading', { name: 'All networks' })],
  ['licenses', '/licenses/', (page) => page.getByRole('heading', { name: 'Third-party licenses', exact: true })],
  ['login', '/login/', (page) => page.getByRole('main')],
  ['new', '/new/', (page) => page.getByRole('main')],
  ['notifications', '/notifications/', (page) => page.getByRole('main')],
  ['settings', '/settings/', (page) => page.getByRole('main')],
  ['settings-storage', '/settings/storage/', (page) => page.getByRole('main')],
  ['settings-profile', '/settings/profile/', (page) => page.getByRole('heading', { name: 'Public profile' })],
  ['profile', `/u/?name=${DEMO.owner}`, (page) => page.getByRole('heading', { name: 'Repositories' })],
  ['profile-by-id', `/u/?id=${DEMO.owner}`, (page) => page.getByTestId('profile-card')],
  ['repo-home', repoUrl(), (page) => page.getByRole('link', { name: 'README.md' }).first()],
  ['tree', repoUrl('tree', '&path=src'), (page) => page.getByRole('link', { name: 'main.rs' }).first()],
  ['blob', repoUrl('blob', '&path=src/main.rs'), (page) => page.getByText('Your browser verifies what it shows').first()],
  ['commits', repoUrl('commits'), (page) => page.locator('a[href*="/repo/commit/"]').first()],
  ['branches', repoUrl('branches'), (page) => page.getByText('feature/greeting').first()],
  ['tags', repoUrl('tags'), (page) => page.getByText('v0.1.0').first()],
  ['activity', repoUrl('activity', '&branch=main'), (page) => page.getByTestId('ref-activity')],
  ['issues', repoUrl('issues'), (page) => page.getByRole('list', { name: 'Pinned issues' }).getByText('README should explain the event split')],
  ['issue', repoUrl('issue', '&number=3'), (page) => page.getByText('Done in docs/rules.md; closing.')],
  ['pulls', repoUrl('pulls'), (page) => page.locator('a[href*="/repo/pull/"]').first()],
  ['pull', () => repoUrl('pull', `&number=${loadSeedPulls().approved}`), (page) => page.getByRole('region', { name: 'Approvals' })],
  ['stargazers', repoUrl('stargazers'), (page) => page.getByRole('main').locator('a[href*="/u"]').first()],
  ['releases', repoUrl('releases'), (page) => page.getByText(/No releases|Latest/).first()],
  ['settings-repo', repoUrl('settings', '#collaborators'), (page) => page.getByRole('region', { name: 'Members' }).getByTestId('role-badge').filter({ hasText: /^Write$/ })],
  ['empty-repo', repoUrl('', '', EMPTY), (page) => page.getByText(/empty|nothing pushed|push/i).first()],
]

const THEMES = ['dark', 'light'] as const
type Theme = (typeof THEMES)[number]

/**
 * Switch the theme in place, the way next-themes takes a choice made in another tab (its
 * `storage` listener), so one page load serves both themes.
 */
async function switchTheme(page: Page, theme: Theme): Promise<void> {
  await page.emulateMedia({ colorScheme: theme })
  await page.evaluate((t) => {
    localStorage.setItem('theme', t)
    window.dispatchEvent(new StorageEvent('storage', { key: 'theme', newValue: t }))
  }, theme)
  await expect.poll(() => page.evaluate(() => document.documentElement.className)).toContain(theme)
}

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ colorScheme: THEMES[0] })
  await page.addInitScript((t) => localStorage.setItem('theme', t), THEMES[0])
})

for (const [label, href, ready] of PAGES) {
  test(`a11y: ${label} has no serious/critical axe violations in either theme`, async ({ page }) => {
    await page.goto(typeof href === 'function' ? href() : href, { waitUntil: 'domcontentloaded' })
    await expectLanded(page, ready(page))
    for (const theme of THEMES) {
      await switchTheme(page, theme)
      const serious = await runAxe(page, `${label}-${theme}`)
      expect
        .soft(
          serious,
          `serious/critical a11y violations on ${label} (${theme}):\n` +
            serious.map((v) => `${v.id}: ${v.help} — ${v.nodes.map((n) => n.target.join(' ')).slice(0, 4).join(' | ')}`).join('\n'),
        )
        .toEqual([])
    }
  })
}

test('a11y: sign-in views, in either theme', async ({ page }) => {
  await page.goto('/explore/', { waitUntil: 'domcontentloaded' })
  await page.getByRole('banner').getByRole('button', { name: 'Sign in' }).click()
  const dialog = page.getByRole('dialog', { name: 'Sign in to Dash Forge' })
  await expect(dialog).toBeVisible()
  const views: [string, () => Promise<void>][] = [
    ['tiles', async () => {}],
    ['help', async () => { await showOtherWays(dialog); await dialog.getByTestId('signin-help').locator('summary').click() }],
    ['import', async () => { await showOtherWays(dialog); await dialog.getByTestId('tile-import').click() }],
    ['import-phrase', async () => dialog.getByRole('tab', { name: 'Recovery phrase' }).click()],
  ]
  for (const [view, open] of views) {
    await open()
    await page.waitForTimeout(250) // the 150 ms fade-in: axe reads blended colors mid-fade
    for (const theme of THEMES) {
      await switchTheme(page, theme)
      const serious = await runAxe(page, `signin-${view}-${theme}`)
      expect.soft(serious, `${view} (${theme}): ` + serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`).join('\n')).toEqual([])
    }
  }
})

// QW4-044: one h1 per page, naming it (axe's wcag tags leave out page-has-heading-one).
test('a11y: the profile and the signed-out /new and /settings gates have one h1', async ({ page }) => {
  const pages: [href: string, h1: RegExp][] = [
    [`/u/?name=${DEMO.owner}`, new RegExp(`^Profile of `)],
    ['/new/', /^Sign in to create a repo$/],
    ['/settings/', /^Sign in to see your settings$/],
    ['/settings/profile/', /^Public profile$/],
  ]
  for (const [href, h1] of pages) {
    await page.goto(href, { waitUntil: 'domcontentloaded' })
    const heading = page.locator('h1')
    await expect(heading).toHaveCount(1, { timeout: 60_000 })
    await expect(heading).toHaveText(h1)
  }
})
