/**
 * QW-045: the showcase repos are read in one composite by id, shown in the configured order,
 * and only when the document is the entry's own (its owner and name), never another repo that
 * shares a name (Explore's Trending #1 was a second "forge-v2 demo" of another owner).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const queries: { where: unknown[] }[] = []
let answer: Record<string, unknown>[] = []
// Pages the recent feed is read from, in order (recentFeed).
let feedPages: { repos: unknown[]; next: unknown; pushesComplete?: boolean; fallback?: boolean }[] = []
const feedReads: unknown[] = []
// The newest repos' documents the feed plans its later pages from (null: none, read page by page).
let feedRows: Record<string, unknown>[] | null = null
let feedByStart: Map<number | null, { repos: unknown[]; next: unknown }> | null = null
vi.mock('./discovery', async (orig) => {
  const real = await orig<typeof import('./discovery')>()
  return {
    ...real,
    recentReposPage: vi.fn(async (_sdk: unknown, opts: { after?: { at: number } | null }) => {
      feedReads.push(opts.after ?? null)
      // With `feedByStart`, a page is answered by where it starts (pages read ahead come in any order).
      const page = feedByStart !== null ? (feedByStart.get(opts.after?.at ?? null) ?? { repos: [], next: null }) : (feedPages[feedReads.length - 1] ?? { repos: [], next: null })
      return { pushesComplete: true, fallback: false, skippedTies: false, ...page }
    }),
    recentRepoRows: vi.fn(async () => feedRows),
    // The composite's rows, as `reposOf` turns them into cards.
    discoverReposById: vi.fn(async (_sdk: unknown, ids: readonly string[]) => {
      queries.push({ where: [['$id', 'in', ids]] })
      return new Map(answer.map((d) => [d['$id'] as string, real.fromRepoDoc({ repoId: d['$id'], ownerId: d['$ownerId'], name: d['name'], displayName: '', description: '', visibility: d['visibility'], defaultBranch: null, topics: [], forkOf: null, createdAt: 0 } as never, { stars: 1 })]))
    }),
  }
})

import type { EvoSDK } from '@dashevo/evo-sdk'
import { RECENT_PER_OWNER, capPerOwner, dropTestFixtures, isCurated, isTestFixture, landingRecent, listShowcaseRepos, recentFeed, type ShowcaseEntry } from './showcase'
import { planRecentPages } from './discovery'

// A network's entries, as SHOWCASE lists them (bonsia's mirrors and demo repo).
const entries: readonly ShowcaseEntry[] = [
  { owner: '3gvojK6k3Kt3QjeerN5JE8tbvFhUaTChwhZMbYKjizzs', name: 'dips', repoId: '9iRKx1dVvr4Eu3ckjGCo7dKwPKoM1cTdbfge72mCp993' },
  { owner: '7A1MEuLjzcHZq8bLBzGYSUkpb2VM9dv7gtNuNYrPxKt3', name: 'dash', repoId: '6qf6HGBvKAaMyDuV8xn1CijNQE3xysLzAGzKXZiXZUvW' },
  { owner: '2X2XM6kF5DK9Vx8Mfot4wetvppBKLE1W3tC87NA36jXP', name: 'forge-v2-demo', repoId: 'HhkpzikUjK1k5f3JHpYGBLYHf9mYZJFKbyeK7mwrpYA3' },
]
const doc = (i: number, over: Record<string, unknown> = {}): Record<string, unknown> => {
  const e = entries[i]!
  return { $id: e.repoId, $ownerId: e.owner, name: e.name, visibility: 'public', description: e.name, ...over }
}

beforeEach(() => {
  queries.length = 0
  feedReads.length = 0
  feedPages = []
})

describe('listShowcaseRepos', () => {
  it('reads every entry at once and keeps the configured order', async () => {
    answer = [doc(2), doc(0), doc(1)]
    const got = await listShowcaseRepos({} as EvoSDK, 'devnet', 'devnet-sakura', entries)
    expect(queries).toHaveLength(1)
    expect((queries[0] as { where: unknown[] }).where).toEqual([['$id', 'in', entries.map((e) => e.repoId)]])
    expect(got.map((r) => r.slug)).toEqual(['dips', 'dash', 'forge-v2-demo'])
    // With the composite's counts, as the ranked cards have them.
    expect(got.every((r) => r.stars === 1)).toBe(true)
  })

  it('leaves out a document that is not the entry’s, a private one, and a missing one', async () => {
    answer = [doc(0, { $ownerId: '6eBY8D5'.padEnd(44, 'x') }), doc(1, { visibility: 'private' })]
    expect(await listShowcaseRepos({} as EvoSDK, 'devnet', 'devnet-sakura', entries)).toEqual([])
  })

  it('reads nothing on a network with no showcase', async () => {
    expect(await listShowcaseRepos({} as EvoSDK, 'testnet', 'testnet')).toEqual([])
    expect(queries).toHaveLength(0)
  })
})

describe('isCurated: the landing feed keeps described, pushed repos (CJ-1)', () => {
  const repo = (description: string, pushedAt: number | null) =>
    ({ key: 'k', ownerId: 'o', name: 'n', slug: 'n', description, createdAt: 0, visibility: 'public', pushedAt }) as const
  it('keeps a repo with a description and a push', () => {
    expect(isCurated(repo('A tool', 1))).toBe(true)
  })
  it('drops one without a description, or with only whitespace', () => {
    expect(isCurated(repo('', 1))).toBe(false)
    expect(isCurated(repo('   ', 1))).toBe(false)
  })
  it('drops one with no push read', () => {
    expect(isCurated(repo('A tool', null))).toBe(false)
  })
  it('keeps a described one when the push lookup was incomplete, which proves nothing', () => {
    expect(isCurated(repo('A tool', null), false)).toBe(true)
    expect(isCurated(repo('', null), false)).toBe(false)
  })
})

describe('capPerOwner: the landing feed shows at most two repos per owner (ABU-V-03)', () => {
  const row = (key: string, ownerId: string) => ({ key, ownerId })
  it('is two by default', () => {
    expect(RECENT_PER_OWNER).toBe(2)
  })
  it('keeps each owner’s newest two, in feed order', () => {
    const feed = [row('1', 'spam'), row('2', 'spam'), row('3', 'alice'), row('4', 'spam'), row('5', 'bob'), row('6', 'spam'), row('7', 'alice'), row('8', 'alice')]
    expect(capPerOwner(feed).map((r) => r.key)).toEqual(['1', '2', '3', '5', '7'])
  })
  it('lets a flood by one owner take no more than the cap', () => {
    const flood = Array.from({ length: 24 }, (_, i) => row(`f${i}`, 'spam'))
    expect(capPerOwner([...flood, row('real', 'alice')]).map((r) => r.key)).toEqual(['f0', 'f1', 'real'])
  })
  it('takes the cap as a parameter and leaves a short feed alone', () => {
    expect(capPerOwner([row('1', 'a'), row('2', 'a'), row('3', 'a')], 1)).toHaveLength(1)
    expect(capPerOwner([])).toEqual([])
  })
})

describe('landingRecent: curated first, then the per-owner cap', () => {
  const repo = (key: string, ownerId: string, described: boolean) =>
    ({ key, ownerId, name: key, slug: key, description: described ? 'A tool' : '', createdAt: 0, visibility: 'public', pushedAt: 1 }) as const
  const feed = [repo('a1', 'a', false), repo('a2', 'a', false), repo('a3', 'a', true), repo('b1', 'b', true)]

  it('lets an owner’s undescribed repos not take the slots of their described one', () => {
    const r = landingRecent(feed, { pushesKnown: true, showAll: false })
    expect(r.shown.map((x) => x.key)).toEqual(['a3', 'b1'])
    expect(r.notCurated).toBe(2)
    expect(r.capped).toBe(0)
  })

  it('"Show all" still holds the cap, and says how many it left out', () => {
    const r = landingRecent(feed, { pushesKnown: true, showAll: true })
    expect(r.shown.map((x) => x.key)).toEqual(['a1', 'a2', 'b1'])
    expect(r.notCurated).toBe(0)
    expect(r.capped).toBe(1)
  })

  it('leaves out the featured repos before anything else', () => {
    const r = landingRecent(feed, { exclude: new Set(['a3']), pushesKnown: true, showAll: false })
    expect(r.shown.map((x) => x.key)).toEqual(['b1'])
  })
})

describe('test fixtures stay off the showcase lists (F15)', () => {
  const repo = (slug: string, createdAt = 0, pushedAt: number | null = 1) =>
    ({ key: slug, ownerId: slug, name: slug, slug, description: 'A tool', createdAt, visibility: 'public', pushedAt }) as const

  it('knows the nightly fixtures by name', () => {
    for (const name of ['e2e', 'e2e-cli', 'e2e-settings-4419343-7695', 'e2e-cli-fork-e2e-cli', 'E2E_demo', 'e2e.x']) expect(isTestFixture({ slug: name }), name).toBe(true)
    for (const name of ['forge-v2-demo', 'e2ee-chat', 'my-e2e-tests', 'dash']) expect(isTestFixture({ slug: name }), name).toBe(false)
  })

  it('drops them from the landing feed, even with "Show all"', () => {
    const feed = [repo('e2e-cli'), repo('dash'), repo('e2e-cli-fork-e2e-cli')]
    expect(dropTestFixtures(feed).map((r) => r.slug)).toEqual(['dash'])
    for (const showAll of [false, true]) {
      const r = landingRecent(feed, { pushesKnown: true, showAll })
      expect(r.shown.map((x) => x.slug)).toEqual(['dash'])
      expect(r.notCurated).toBe(0)
    }
  })

  it('keeps an owner’s most active repos under the cap, not their newest', () => {
    const own = (slug: string, createdAt: number, pushedAt: number | null) => ({ ...repo(slug, createdAt, pushedAt), ownerId: 'same' })
    const feed = [own('newest', 31, null), own('newer', 21, null), own('old-but-busy', 1, 100)]
    expect(landingRecent(feed, { pushesKnown: false, showAll: false }).shown.map((x) => x.slug)).toEqual(['old-but-busy', 'newest'])
  })

  it('orders the landing feed by newest activity: a push, else creation', () => {
    const feed = [repo('new-unpushed', 50, null), repo('old-pushed', 10, 90), repo('old', 5, 20)]
    expect(landingRecent(feed, { pushesKnown: false, showAll: false }).shown.map((x) => x.slug)).toEqual(['old-pushed', 'new-unpushed', 'old'])
  })
})

describe('recentFeed: read on while a flood leaves the feed short', () => {
  const row = (key: string, ownerId: string) => ({ key, ownerId, name: key, slug: key, description: 'A tool', createdAt: 0, visibility: 'public', pushedAt: 1 })

  it('reads one page when it already fills the feed', async () => {
    feedPages = [{ repos: Array.from({ length: 14 }, (_, i) => row(`r${i}`, `o${i}`)), next: { at: 1, seen: [] } }]
    const r = await recentFeed({} as EvoSDK, { network: 'devnet' })
    expect(r.repos).toHaveLength(14)
    expect(feedReads).toHaveLength(1)
  })

  it('reads the next pages when one owner flooded the first', async () => {
    const flood = Array.from({ length: 24 }, (_, i) => row(`f${i}`, 'spammer'))
    feedPages = [
      { repos: flood, next: { at: 9, seen: [] } },
      { repos: Array.from({ length: 24 }, (_, i) => row(`r${i}`, `o${i}`)), next: { at: 5, seen: [] } },
    ]
    const r = await recentFeed({} as EvoSDK, { network: 'devnet' })
    expect(feedReads).toEqual([null, { at: 9, seen: [] }])
    expect(r.repos).toHaveLength(48)
    expect(landingRecent(r.repos, { pushesKnown: true, showAll: false }).shown.length).toBeGreaterThanOrEqual(12)
  })

  it('hands each page but the last to onPage as it lands, the rows read so far', async () => {
    const flood = Array.from({ length: 24 }, (_, i) => row(`f${i}`, 'spammer'))
    feedPages = [
      { repos: flood, next: { at: 9, seen: [] } },
      { repos: Array.from({ length: 24 }, (_, i) => row(`r${i}`, `o${i}`)), next: { at: 5, seen: [] } },
    ]
    const seen: number[] = []
    const r = await recentFeed({} as EvoSDK, { network: 'devnet', onPage: (soFar) => seen.push(soFar.repos.length) })
    expect(seen).toEqual([24])
    expect(r.repos).toHaveLength(48)
  })

  it('stops at three pages, and at the end of the list', async () => {
    const flood = (n: number) => Array.from({ length: 24 }, (_, i) => row(`f${n}-${i}`, 'spammer'))
    feedPages = [1, 2, 3, 4].map((n) => ({ repos: flood(n), next: { at: n, seen: [] } }))
    await recentFeed({} as EvoSDK, { network: 'devnet' })
    expect(feedReads).toHaveLength(3)
    feedReads.length = 0
    feedPages = [{ repos: flood(1), next: null }]
    await recentFeed({} as EvoSDK, { network: 'devnet' })
    expect(feedReads).toHaveLength(1)
  })

  it('reads past pages of nothing but test fixtures, up to ten', async () => {
    const fixtures = (n: number) => Array.from({ length: 24 }, (_, i) => row(`e2e-${n}-${i}`, `t${n}-${i}`))
    feedPages = [
      ...[1, 2, 3, 4].map((n) => ({ repos: fixtures(n), next: { at: 10 - n, seen: [] } })),
      { repos: Array.from({ length: 14 }, (_, i) => row(`r${i}`, `o${i}`)), next: { at: 1, seen: [] } },
    ]
    const r = await recentFeed({} as EvoSDK, { network: 'devnet' })
    expect(feedReads).toHaveLength(5)
    expect(landingRecent(r.repos, { pushesKnown: true, showAll: false }).shown.map((x) => x.slug)).toContain('r0')
    feedReads.length = 0
    feedPages = Array.from({ length: 12 }, (_, n) => ({ repos: fixtures(n), next: { at: 20 - n, seen: [] } }))
    const capped = await recentFeed({} as EvoSDK, { network: 'devnet' })
    expect(feedReads).toHaveLength(10)
    expect(capped.more).toBe(true)
  })

  it('counts a page with one real repo among the fixtures', async () => {
    const mixed = (n: number) => [...Array.from({ length: 23 }, (_, i) => row(`e2e-${n}-${i}`, `t${n}-${i}`)), row(`r${n}`, `o${n}`)]
    feedPages = [1, 2, 3, 4].map((n) => ({ repos: mixed(n), next: { at: 10 - n, seen: [] } }))
    await recentFeed({} as EvoSDK, { network: 'devnet' })
    expect(feedReads).toHaveLength(3)
  })

  it('says older repos follow when every row read was hidden, so the page is not called empty', async () => {
    feedPages = [1, 2, 3].map((n) => ({ repos: [], next: { at: n, seen: [] } }))
    const r = await recentFeed({} as EvoSDK, { network: 'devnet' })
    expect(r.repos).toHaveLength(0)
    expect(r.more).toBe(true)
    feedReads.length = 0
    feedPages = [{ repos: [], next: null }]
    expect((await recentFeed({} as EvoSDK, { network: 'devnet' })).more).toBe(false)
  })
})

describe('recentFeed: the pages after the first are read side by side', () => {
  const row = (key: string, ownerId: string) => ({ key, ownerId, name: key, slug: key, description: 'A tool', createdAt: 0, visibility: 'public', pushedAt: 1 })
  /** `n` repo documents, newest first, created a second apart from `top` down. */
  const docs = (n: number, top = 1_000_000): Record<string, unknown>[] => Array.from({ length: n }, (_, i) => ({ $id: `d${String(i).padStart(3, '0')}`, $createdAt: top - i * 1000 }))

  it('plans each page start from the documents as the node would cut it', () => {
    const rows = docs(100)
    const from = { at: 977_000, seen: ['d023'] }
    const starts = planRecentPages(rows as never, from, 24, 9)
    // From d023 (shown): d024–d047, then d048–d071, d072–d095; d095 on is past the documents.
    expect(starts).toEqual([from, { at: 953_000, seen: ['d047'] }, { at: 929_000, seen: ['d071'] }, { at: 905_000, seen: ['d095'] }])
    // A whole list (fewer rows than a read holds) plans to its end; a cap holds.
    expect(planRecentPages(docs(40) as never, from, 24, 9)).toEqual([from])
    expect(planRecentPages(rows as never, from, 24, 2)).toHaveLength(2)
  })

  it('after a short first page, reads every planned page at once, then stops where the serial read would', async () => {
    feedReads.length = 0
    feedRows = docs(100)
    const fixtures = (n: number) => Array.from({ length: 24 }, (_, i) => row(`e2e-${n}-${i}`, `t${n}-${i}`))
    const first = { at: 977_000, seen: ['d023'] }
    const starts = planRecentPages(feedRows as never, first, 24, 9)
    expect(starts).toHaveLength(4)
    // Each page ends where the next planned one starts; the last one holds real repos.
    feedByStart = new Map([
      [null, { repos: fixtures(0), next: first }],
      ...starts.map((start, i): [number, { repos: unknown[]; next: unknown }] => [
        start.at,
        { repos: i < 3 ? fixtures(i + 1) : Array.from({ length: 14 }, (_, j) => row(`r${j}`, `o${j}`)), next: starts[i + 1] ?? { at: 881_000, seen: ['d119'] } },
      ]),
    ])
    const r = await recentFeed({} as EvoSDK, { network: 'devnet' })
    expect(landingRecent(r.repos, { pushesKnown: true, showAll: false }).shown.map((x) => x.slug)).toContain('r0')
    // Page 1, then pages 2–5 read ahead: each start read once, none read again.
    expect(feedReads).toEqual([null, ...starts])
    feedRows = null
    feedByStart = null
  })

  it('reads no documents when the first page fills the feed', async () => {
    const { recentRepoRows } = await import('./discovery')
    vi.mocked(recentRepoRows).mockClear()
    feedReads.length = 0
    feedPages = [{ repos: Array.from({ length: 14 }, (_, i) => row(`r${i}`, `o${i}`)), next: { at: 1, seen: [] } }]
    await recentFeed({} as EvoSDK, { network: 'devnet' })
    expect(feedReads).toHaveLength(1)
    expect(recentRepoRows).not.toHaveBeenCalled()
  })

  it('reads on page by page when the documents cannot be read', async () => {
    feedReads.length = 0
    feedRows = null
    const flood = Array.from({ length: 24 }, (_, i) => row(`f${i}`, 'spammer'))
    feedPages = [
      { repos: flood, next: { at: 9, seen: [] } },
      { repos: Array.from({ length: 24 }, (_, i) => row(`r${i}`, `o${i}`)), next: { at: 5, seen: [] } },
    ]
    const r = await recentFeed({} as EvoSDK, { network: 'devnet' })
    expect(feedReads).toEqual([null, { at: 9, seen: [] }])
    expect(r.repos).toHaveLength(48)
  })
})
