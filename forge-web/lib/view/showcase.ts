/**
 * Showcase repos (QW-045): the repos the landing page and Explore feature on a network, so a first
 * visit sees real projects rather than whatever test repos were created or starred last. Listed
 * per network key by owner, name and repo id: all of them are read in one composite by id (with
 * their star and issue counts and the owners' names, as Explore's ranked cards are), and a repo
 * is shown only when its owner and name are the entry's (so another repo of the same name, like a
 * second "forge-v2-demo", never stands in). One that does not resolve is left out. A network
 * with none configured features nothing.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'

import type { Network } from '../constants'
import { discoverReposById, lastActivity, planRecentPages, recentRepoRows, recentReposPage, REPO_PAGE, type DiscoveredRepo, type Keyset, type RepoPage } from './discovery'

export interface ShowcaseEntry {
  readonly owner: string
  readonly name: string
  /** The `repo` document id: the one repo this entry means. */
  readonly repoId: string
}

/**
 * By network key (`ACTIVE_NETWORK.key`). A network that gets a Forge deployment gets its entries
 * here as part of its pre-flight checklist (docs/mainnet-runbook.md), or its landing page features
 * nothing.
 */
export const SHOWCASE: Readonly<Record<string, readonly ShowcaseEntry[]>> = {
  // Empty until the official names and mirrors (github.com/dashpay/dash, dashpay/dips) are
  // imported on testnet and pinned here (launch criterion L11): never an id that is not live.
  testnet: [],
}

/** The showcase entries of a network key. */
export function showcaseFor(networkKey: string): readonly ShowcaseEntry[] {
  return SHOWCASE[networkKey] ?? []
}

/** The showcase repos that resolve, in the configured order (one request). */
export async function listShowcaseRepos(
  sdk: EvoSDK,
  network: Network,
  networkKey: string,
  entries: readonly ShowcaseEntry[] = showcaseFor(networkKey),
): Promise<DiscoveredRepo[]> {
  if (entries.length === 0) return []
  const byId = await discoverReposById(sdk, entries.map((e) => e.repoId), { network })
  return entries.flatMap((e) => {
    const r = byId.get(e.repoId)
    return r === undefined || r.ownerId !== e.owner || r.slug !== e.name || r.visibility !== 'public' ? [] : [r]
  })
}

/**
 * Repos Forge's own automated tests create on the public network (the nightly's `e2e-cli`,
 * `e2e-settings-…`, their forks `e2e-cli-fork-…`; every fixture name starts with `e2e`). They are
 * left out of the landing page and Explore's lists (F15); search, topics and profiles still list
 * them, and they stay on Dash Platform like any repo.
 */
const TEST_FIXTURE_NAME = /^e2e(?:[-_.]|$)/i

export function isTestFixture(repo: Pick<DiscoveredRepo, 'slug'>): boolean {
  return TEST_FIXTURE_NAME.test(repo.slug)
}

/** `repos` without the test fixtures ({@link isTestFixture}). */
export function dropTestFixtures<T extends Pick<DiscoveredRepo, 'slug'>>(repos: readonly T[]): T[] {
  return repos.filter((r) => !isTestFixture(r))
}

/**
 * The landing page's recent feed without the test debris (CJ-1): only repos with a description
 * and a push the page's push lookup saw (one in the last week, which every repo created in that
 * week and ever pushed has). When the lookup was cut short or refused (`pushesKnown` false), a
 * missing push proves nothing, so only the description counts. The rest stay one click away
 * ("Show all recent repos").
 */
export function isCurated(repo: DiscoveredRepo, pushesKnown = true): boolean {
  return repo.description.trim() !== '' && (repo.pushedAt != null || !pushesKnown)
}

/** Most repos of one owner the landing page's recent feed shows (ABU-V-03). */
export const RECENT_PER_OWNER = 2

/**
 * `repos` (newest first) with at most `max` per owner, the newest of each kept. One identity
 * creating repos in bulk must not own the front page; the full list is on Explore.
 */
export function capPerOwner<T extends { readonly ownerId: string }>(repos: readonly T[], max = RECENT_PER_OWNER): T[] {
  const seen = new Map<string, number>()
  return repos.filter((r) => {
    const n = (seen.get(r.ownerId) ?? 0) + 1
    seen.set(r.ownerId, n)
    return n <= max
  })
}

/**
 * The landing page's recent feed: `repos` without the test fixtures and `exclude` (the featured
 * ones, shown above it), then, unless `showAll`, only the curated ones ({@link isCurated}), then at
 * most {@link RECENT_PER_OWNER} per owner, newest activity (a push, else creation) first. The cap comes
 * last, so an owner's undescribed repos do not take the slots of their described ones. `notCurated`: how many "Show all" would add back (the
 * per-owner cap is not counted: it holds there too); `capped`: how many the cap left out.
 */
export function landingRecent<T extends DiscoveredRepo>(
  repos: readonly T[],
  opts: { exclude?: ReadonlySet<string>; pushesKnown: boolean; showAll: boolean },
): { shown: T[]; notCurated: number; capped: number } {
  const base = dropTestFixtures(repos).filter((r) => !(opts.exclude?.has(r.key) ?? false))
  const list = opts.showAll ? base : base.filter((r) => isCurated(r, opts.pushesKnown))
  // Newest activity first, then the cap: an owner keeps their most active repos, not their newest.
  const shown = capPerOwner([...list].sort((a, b) => lastActivity(b) - lastActivity(a)))
  return { shown, notCurated: base.length - list.length, capped: list.length - shown.length }
}

/** Repos the landing feed tries to show before it stops reading older pages. */
const LANDING_TARGET = 12
/** Most pages the landing feed reads to reach {@link LANDING_TARGET}. */
const LANDING_PAGES = 3
/**
 * Most pages it reads in all: a page of nothing but test fixtures does not count toward
 * {@link LANDING_PAGES}, so a night of e2e runs cannot push every real repo off the landing.
 */
const LANDING_MAX_PAGES = 10

/** A page start as a map key: its boundary value and the ids already shown at it. */
const keysetKey = (k: Keyset<number>): string => `${k.at}|${k.seen.join(',')}`

/** A read of the landing feed: its repos, and whether their pushes are known and older ones follow. */
export interface RecentFeed {
  readonly repos: DiscoveredRepo[]
  readonly pushesComplete: boolean
  readonly fallback: boolean
  readonly more: boolean
}

/**
 * The newest public repos for the landing page, read on while one owner's (or the hidden ones')
 * flood leaves the visible feed short, at most {@link LANDING_PAGES} pages, not counting pages of
 * nothing but test fixtures, and {@link LANDING_MAX_PAGES} in all. One page, when it already fills
 * the feed. Hidden repos are already gone (`recentReposPage`).
 */
export async function recentFeed(
  sdk: EvoSDK,
  opts: { network: Network; limit?: number; onPage?: (soFar: RecentFeed) => void },
): Promise<RecentFeed> {
  const limit = opts.limit ?? REPO_PAGE
  // When the first page leaves the feed short: the newest repos' documents alone, beside the
  // second page, so every later page they reach is read at once ({@link planRecentPages}), not one
  // by one. A feed the first page fills (most loads off testnet) reads nothing more.
  const reads = new Map<string, Promise<RepoPage<number>>>()
  const read = (after: Keyset<number> | null): Promise<RepoPage<number>> => {
    const key = after === null ? '' : keysetKey(after)
    const held = reads.get(key)
    if (held !== undefined) return held
    const page = recentReposPage(sdk, { network: opts.network, limit, after })
    // A page read ahead that the feed stops before is never awaited: its failure is not one.
    page.catch(() => undefined)
    reads.set(key, page)
    return page
  }
  // The second page is read at once; the ones after it as soon as the documents are in.
  const readAhead = async (from: Keyset<number>): Promise<void> => {
    const held = await recentRepoRows(sdk, { network: opts.network }).catch(() => null)
    if (held === null || stopped) return
    for (const start of planRecentPages(held, from, limit, LANDING_MAX_PAGES - 1)) void read(start)
  }
  let stopped = false
  const repos: DiscoveredRepo[] = []
  let pushesComplete = true
  let fallback = false
  let after = null as Keyset<number> | null
  for (let i = 0, counted = 0; i < LANDING_MAX_PAGES && counted < LANDING_PAGES; i++) {
    const page = await read(after)
    if (page.repos.length === 0 || dropTestFixtures(page.repos).length > 0) counted++
    repos.push(...page.repos)
    pushesComplete &&= page.pushesComplete
    fallback ||= page.fallback
    after = page.next
    if (page.next === null || landingRecent(repos, { pushesKnown: pushesComplete && !fallback, showAll: false }).shown.length >= LANDING_TARGET) break
    if (i === 0) void readAhead(page.next)
    // What is read so far, while another page is read (the last one is the result).
    if (i + 1 < LANDING_MAX_PAGES && counted < LANDING_PAGES) opts.onPage?.({ repos: [...repos], pushesComplete, fallback, more: true })
  }
  stopped = true
  // `more`: older repos follow, so an empty result (every row read was hidden on this site) is not
  // an empty network.
  return { repos, pushesComplete, fallback, more: after !== null }
}
