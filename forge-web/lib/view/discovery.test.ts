/**
 * Explore's discovery reads (L-25) against a Drive-shaped mock that answers composites the
 * way `documents.composite` does (page, by-id joins, bound lookups, counts) and records every
 * request, so each read's request budget is asserted, not assumed.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { NETWORKS } from '../constants'
import { base58Encode } from '../auth/base58'
import type { DocumentQuery, PlainDocument } from '../sdk'
import type { CompositeQuery } from '../sdk/composite'
import { resetStarShapes } from '../repo/star-shape'
import { cachedDpnsName, clearDpnsCache } from './dpns'
import { contractOf } from '../repo'
import { declaredOrgLink, orgNetworkName } from '../org/gate'
import { clearListedOrgs, listedOrgName } from './listed-orgs'
import type { Hidden } from './curation'
import {
  FORK_READ_AHEAD,
  discoverReposById,
  MIRROR_NAMED_PAGES,
  forkOwnersByParent,
  keysetPage,
  pageWalk,
  PUSH_WINDOW_MS,
  rankedRepos,
  prefixUpperBound,
  recentReposPage,
  pushesReadFor,
  recentlyActive,
  reposNamed,
  reposWithTopic,
  searchPrefix,
  searchRepos,
  type DiscoveredRepo,
} from './discovery'

// What this build hides, per test (the real list is empty): the filters take it from here.
const hiddenNow = vi.hoisted(() => ({ value: { repos: new Set<string>(), identities: new Set<string>() } as Hidden }))
vi.mock('./curation', async (orig) => {
  const real = await orig<typeof import('./curation')>()
  return {
    ...real,
    dropHidden: <T extends { key: string; ownerId: string }>(repos: readonly T[], hidden: Hidden = hiddenNow.value) => real.dropHidden(repos, hidden),
    activeHidden: () => hiddenNow.value,
    isHiddenRepo: (repoId: string, ownerId: string, hidden: Hidden = hiddenNow.value) => real.isHiddenRepo(repoId, ownerId, hidden),
  }
})

// The unit-test build targets testnet, which has no forge-v2 deployment: read moutai's ids.
vi.mock('../constants', async (orig) => {
  const real = await orig<typeof import('../constants')>()
  const { DEPLOYMENTS, forgeV2Ids } = await import('../deployments')
  const devnet = { ...real.NETWORKS.devnet, key: 'devnet-moutai', v2: forgeV2Ids(DEPLOYMENTS['devnet-moutai']) }
  return { ...real, NETWORKS: { ...real.NETWORKS, devnet } }
})


type Doc = Record<string, unknown>
const NET = 'devnet' as const
const FORGE = NETWORKS[NET].v2!
const DPNS = NETWORKS[NET].dpnsContractId
const NOW = Date.now()

function cmp(a: unknown, b: unknown): number {
  return a === b ? 0 : (a as string | number) < (b as string | number) ? -1 : 1
}

function matches(doc: Doc, [field, op, value]: readonly [string, string, unknown]): boolean {
  const v = field.split('.').reduce<unknown>((o, k) => (o !== null && typeof o === 'object' ? (o as Doc)[k] : undefined), doc)
  switch (op) {
    case '==':
      return v === value
    case 'in':
      return Array.isArray(value) && value.includes(v)
    case '<=':
      return cmp(v, value) <= 0
    case '>=':
      return cmp(v, value) >= 0
    case '<':
      return cmp(v, value) < 0
    case '>':
      return cmp(v, value) > 0
    default:
      throw new Error(`mock: unsupported operator ${op}`)
  }
}

/** Drive's walk: filter, order by the order fields (ties by $id), last direction wins, cap. */
function run(rows: Doc[], where: readonly (readonly [string, string, unknown])[], orderBy: readonly (readonly [string, string])[], limit: number): Doc[] {
  const out = rows.filter((d) => where.every((w) => matches(d, w)))
  out.sort((a, b) => {
    for (const [f] of orderBy) {
      const c = cmp(a[f], b[f])
      if (c !== 0) return c
    }
    return cmp(a['$id'], b['$id'])
  })
  if (orderBy[0]?.[1] === 'desc') out.reverse()
  return out.slice(0, Math.min(limit, 100))
}

interface Seen {
  composites: CompositeQuery[]
  queries: DocumentQuery[]
  counts: DocumentQuery[]
  ranked: Record<string, unknown>[]
}

function mockSdk(store: Record<string, Record<string, Doc[]>>, seen: Seen, opts: { noComposite?: boolean; fused?: boolean; failQuery?: string; refuse?: (q: CompositeQuery) => boolean } = {}): EvoSDK {
  const rows = (c: string, t: string): Doc[] => store[c]?.[t] ?? []
  const composite = async (q: CompositeQuery) => {
    seen.composites.push(q)
    if (opts.refuse?.(q)) throw new Error('unsupported error: this node does not answer that composite')
    // Drive's `page_direction`: the page path query's outer `left_to_right`. A page with a range
    // (or an `in`) walks in that field's order direction; an all-`==` page walks ascending
    // whatever its order asks; a page with no clause walks in its order's direction. A bound
    // documents sub-query (not a by-id join) whose outer ordering disagrees is refused, with
    // drive's message (bonsia refused Explore's later recent pages this way).
    const order = (q.orderBy ?? []) as readonly (readonly [string, string])[]
    const orderDir = (f: string): string | undefined => order.find(([o]) => o === f)?.[1]
    const walked = (q.where ?? []).find(([, op]) => op !== '==')
    const pageDir = (q.where ?? []).length === 0 ? order[0]?.[1] : walked === undefined ? 'asc' : orderDir(walked[0] as string)
    for (const s of q.subQueries) {
      const outer = (s.orderBy as readonly (readonly [string, string])[] | undefined)?.[0]?.[1]
      if (s.kind !== 'counts' && s.bind !== undefined && s.bind.field !== '$id' && outer !== undefined && outer !== pageDir) {
        throw new Error("unsupported error: a documents sub-query's outer ordering must match the page's direction; changing it for the merged proof would change its result")
      }
    }
    const page = run(rows(q.dataContractId, q.documentType), (q.where ?? []) as never, (q.orderBy ?? []) as never, q.limit)
    const subDocs: Doc[][] = []
    const subResults = q.subQueries.map((s, i) => {
      const contract = s.dataContractId ?? q.dataContractId
      const source = s.bind === undefined ? null : s.bind.source === undefined || s.bind.source === 'page' ? page : subDocs[s.bind.source as number] ?? []
      const values = source === null ? null : [...new Set(source.map((d) => d[s.bind!.sourceProperty]).filter((v) => v !== undefined))]
      if (s.kind === 'counts') {
        const counts = new Map<string, bigint>()
        for (const v of values ?? []) {
          const n = rows(contract, s.documentType).filter((d) => d[s.bind!.field] === v).length
          if (n > 0) counts.set(String(v), BigInt(n))
        }
        subDocs[i] = []
        return { kind: 'counts', counts }
      }
      const where = [...(s.where ?? []), ...(values === null ? [] : [[s.bind!.field, 'in', values] as const])]
      const nested = (d: Doc, f: string): unknown => f.split('.').reduce<unknown>((o, k) => (o !== null && typeof o === 'object' ? (o as Doc)[k] : undefined), d)
      const all = rows(contract, s.documentType).filter((d) => where.every(([f, op, v]) => matches({ ...d, [f]: nested(d, f) }, [f, op, v])))
      const docs = s.bind?.field === '$id' ? all : run(all, [], (s.orderBy ?? []) as never, s.limit ?? 100)
      subDocs[i] = docs
      return { kind: 'documents', documents: docs, missingIds: [] }
    })
    return { pageDocuments: page, subResults }
  }
  return {
    documents: {
      query: async (q: DocumentQuery) => {
        seen.queries.push(q)
        if (q.documentTypeName === opts.failQuery) throw new Error('mock: the node did not answer')
        const out = run(rows(q.dataContractId, q.documentTypeName), (q.where ?? []) as never, (q.orderBy ?? []) as never, q.limit ?? 100)
        return new Map(out.map((d) => [String(d['$id']), d]))
      },
      count: async (q: DocumentQuery) => {
        seen.counts.push(q)
        return new Map([['', 0n]])
      },
      // Drive's ranked walk: count per group, highest first, equal counts by group key descending.
      ranked: async (q: { dataContractId: string; documentTypeName: string; groupBy: string; limit: number }) => {
        seen.ranked.push(q as unknown as Record<string, unknown>)
        const counts = new Map<string, number>()
        // A document without the grouped property falls in the null group (key "", value null), as on chain.
        for (const d of rows(q.dataContractId, q.documentTypeName)) counts.set(String(d[q.groupBy] ?? ''), (counts.get(String(d[q.groupBy] ?? '')) ?? 0) + 1)
        const entries = [...counts.entries()]
          .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
          .slice(0, q.limit)
          .map(([g, n], i) => ({ groupKeyHex: Buffer.from(g).toString('hex'), groupValue: g === '' ? null : g, value: BigInt(n), rank: BigInt(i) }))
        return { startingRank: 0n, entries }
      },
      ...(opts.noComposite ? {} : { composite }),
    },
    dpns: { resolveName: async () => undefined },
    // forge-community as RC1 shapes its star (`star-shape.ts`): a separate starBeat ranks Trending;
    // or, `fused`, RC2 C1's star carrying the window itself.
    contracts: {
      fetch: async () => ({
        schemas: opts.fused ? { star: { indices: [{ name: 'byRepo' }, { name: 'byWeek', timeRange: { on: '$createdAt', range: 604800, step: 86400 } }] } } : { star: { indices: [{ name: 'byRepo' }] }, starBeat: {} },
      }),
    },
  } as unknown as EvoSDK
}

const id = (s: string): string => s.padEnd(44, '1').slice(0, 44)
const OWNER_A = id('OwnerA')
const OWNER_B = id('OwnerB')

function repo(name: string, createdAt: number, ownerId = OWNER_A, extra: Doc = {}): Doc {
  return { $id: id(`R${name}${ownerId === OWNER_B ? 'B' : ''}`), $ownerId: ownerId, $createdAt: createdAt, name, visibility: 'public', description: '', ...extra }
}

/** 60 repos: `demo-00` … `demo-59`, one a second, plus ripgrep and jq (two owners each for jq). */
function store(): Record<string, Record<string, Doc[]>> {
  const repos: Doc[] = []
  for (let i = 0; i < 60; i++) repos.push(repo(`demo-${String(i).padStart(2, '0')}`, 1_000 + i * 1000))
  repos.push(repo('ripgrep', 500, OWNER_B), repo('jq', 400, OWNER_A), repo('jq', 400, OWNER_B))
  const star = (owner: string, target: string): Doc => ({ $id: id(`S${owner}${target}`), $ownerId: owner, repoId: target })
  const stars = [star('X1', id('RripgrepB')), star('X2', id('RripgrepB')), star('X3', id('RripgrepB')), star('X1', id('Rjq')), star('X2', id('Rdemo-05'))]
  const push = (target: string, at: number, n: number): Doc => ({ $id: id(`P${target}${n}`), $ownerId: OWNER_A, $createdAt: at, repoId: target })
  return {
    [FORGE.core]: {
      repo: repos,
      packManifest: [push(id('Rdemo-59'), NOW - 60_000, 1), push(id('RripgrepB'), NOW - 10_000, 1), push(id('Rdemo-58'), NOW - 30 * 86_400_000, 1)],
    },
    [FORGE.collab]: {
      star: stars,
      issue: [{ $id: id('I1'), repoId: id('RripgrepB') }, { $id: id('I2'), repoId: id('RripgrepB') }],
    },
    [DPNS]: {
      domain: [{ $id: id('D1'), label: 'burntsushi', normalizedParentDomainName: 'dash', records: { identity: OWNER_B } }],
    },
  }
}

/** `rankedRepos` with no stargazer floor: the ranking tests use small counts (the floor has its own tests). */
const rank = (sdk: EvoSDK, kind: Parameters<typeof rankedRepos>[1], opts: Parameters<typeof rankedRepos>[2] = {}) => rankedRepos(sdk, kind, { minStargazers: 1, ...opts })

const fresh = (): Seen => ({ composites: [], queries: [], counts: [], ranked: [] })
const names = (rs: readonly DiscoveredRepo[]): string[] => rs.map((r) => r.slug)
const requests = (s: Seen): number => s.composites.length + s.queries.length + s.counts.length + s.ranked.length

beforeEach(() => {
  clearDpnsCache()
  resetStarShapes()
  hiddenNow.value = { repos: new Set(), identities: new Set() }
})

describe('searchPrefix / prefixUpperBound', () => {
  it('reads a repo-name prefix, lowercased, the name part of owner/name', () => {
    expect(searchPrefix('  RipGrep ')).toBe('ripgrep')
    expect(searchPrefix('alice/forge-v2')).toBe('forge-v2')
    expect(searchPrefix('a b')).toBeNull()
    expect(searchPrefix('é')).toBeNull()
    expect(searchPrefix('')).toBeNull()
  })
  it('bounds a prefix range by bumping its last character', () => {
    expect(prefixUpperBound('rip')).toBe('riq')
    expect(prefixUpperBound('forge-')).toBe('forge.')
    // Every name with the prefix sorts below the bound, and the next name past it does not.
    expect('ripgrep' < prefixUpperBound('rip')).toBe(true)
    expect('riq' < prefixUpperBound('rip')).toBe(false)
  })
})

describe('keysetPage', () => {
  const rows = (vals: [string, number][]): Doc[] => vals.map(([i, at]) => ({ $id: i, at }))
  it('keeps the ids seen at the boundary, so ties are neither lost nor repeated', () => {
    const first = keysetPage<number>(rows([['a', 3], ['b', 2], ['c', 2], ['d', 2]]), 'at', 2, 2, null)
    expect(first.rows.map((d) => d['$id'])).toEqual(['a', 'b'])
    expect(first.next).toEqual({ at: 2, seen: ['b'] })
    // The next read starts AT 2 and returns b again; it is skipped.
    const second = keysetPage<number>(rows([['b', 2], ['c', 2], ['d', 2]]), 'at', 2, 3, first.next)
    expect(second.rows.map((d) => d['$id'])).toEqual(['c', 'd'])
    expect(second.next).toEqual({ at: 2, seen: ['b', 'c', 'd'] })
  })
  it('ends on a short read', () => {
    expect(keysetPage<number>(rows([['a', 1]]), 'at', 2, 2, null).next).toBeNull()
  })
})

describe('searchRepos (the repo.name index)', () => {
  it('finds a repo by a name prefix in ONE composite, with counts and the owner name', async () => {
    const seen = fresh()
    const page = await searchRepos(mockSdk(store(), seen), 'rip', { network: NET })
    expect(names(page.repos)).toEqual(['ripgrep'])
    expect(page.repos[0]).toMatchObject({ stars: 3, issues: 2 })
    expect(page.next).toBeNull()
    expect(requests(seen)).toBe(1)
    const [c] = seen.composites
    expect(c?.where).toEqual([
      ['name', '>=', 'rip'],
      ['name', '<', 'riq'],
    ])
    expect(c?.orderBy).toEqual([['name', 'asc']])
    // An ascending page reads its repos' pushes too (QW3-041), its lookup walking ascending as
    // the page does (a lookup must walk the page's direction).
    expect(c?.subQueries.map((s) => s.documentType)).toEqual(['star', 'issue', 'domain', 'packManifest'])
    expect(c?.subQueries[3]?.orderBy?.[0]).toEqual(['repoId', 'asc'])
    expect(cachedDpnsName(NET, OWNER_B)).toBe('burntsushi.dash')
  })

  /** Run `body` with a forge-org deployment, OWNER_B an organization named "W8 Walk Guild". */
  async function withOrgs(body: (s: ReturnType<typeof store>) => Promise<void>): Promise<void> {
    const forge = FORGE as { org?: string; meta?: string }
    const before = { org: forge.org, meta: forge.meta }
    forge.org = id('OrgContract')
    forge.meta ??= id('MetaContract')
    try {
      const profiles = contractOf(FORGE, 'profile')
      const s = store()
      s[forge.org] = { org: [{ $id: id('Roster'), $ownerId: OWNER_B, threshold: 2 }] }
      s[profiles] = {
        ...(s[profiles] ?? {}),
        profile: [
          { $id: id('PB'), $ownerId: OWNER_B, displayName: 'W8 Walk Guild', links: [declaredOrgLink(orgNetworkName(), 2, 2)] },
          { $id: id('PA'), $ownerId: OWNER_A, displayName: 'Not an org', links: [declaredOrgLink(orgNetworkName(), 1, 1)] },
        ],
      }
      await body(s)
    } finally {
      forge.org = before.org
      if (before.meta === undefined) delete forge.meta
      else forge.meta = before.meta
      clearListedOrgs()
    }
  }

  it('names an organization owner from the same composite: its roster, then its profile, no read per owner', () =>
    withOrgs(async (s) => {
      const seen = fresh()
      await searchRepos(mockSdk(s, seen), 'jq', { network: NET })
      expect(requests(seen)).toBe(1)
      const subs = seen.composites[0]!.subQueries
      expect(subs.map((q) => q.documentType)).toEqual(['star', 'issue', 'domain', 'packManifest', 'org', 'profile'])
      expect(subs[5]?.bind).toEqual({ source: 4, sourceProperty: '$ownerId', field: '$ownerId' })
      // Unique `$ownerId` indexes: the node refuses a limit on such a lookup.
      expect(subs[4]?.limit).toBeUndefined()
      expect(subs[5]?.limit).toBeUndefined()
      expect(listedOrgName(NET, OWNER_B)).toBe('W8 Walk Guild')
      // A profile that declares itself without a roster on Platform names nobody.
      expect(listedOrgName(NET, OWNER_A)).toBeNull()
    }))

  it('a node that refuses the organization lookups costs one more composite, never the counts and names', () =>
    withOrgs(async (s) => {
      const seen = fresh()
      const page = await searchRepos(mockSdk(s, seen, { refuse: (q) => q.subQueries.some((x) => x.documentType === 'org') }), 'rip', { network: NET })
      expect(page.fallback).toBe(false)
      expect(page.repos[0]).toMatchObject({ stars: 3, issues: 2 })
      expect(seen.composites.map((c) => c.subQueries.map((x) => x.documentType))).toEqual([
        ['star', 'issue', 'domain', 'packManifest', 'org', 'profile'],
        ['star', 'issue', 'domain', 'packManifest'],
      ])
      expect(listedOrgName(NET, OWNER_B)).toBeNull()
    }))

  it('pages a long result with a name keyset, one composite per page', async () => {
    const seen = fresh()
    const sdk = mockSdk(store(), seen)
    const all: string[] = []
    let page = await searchRepos(sdk, 'demo', { network: NET, limit: 24 })
    all.push(...names(page.repos))
    while (page.next !== null) {
      page = await searchRepos(sdk, 'demo', { network: NET, limit: 24, after: page.next })
      all.push(...names(page.repos))
    }
    expect(all).toHaveLength(60)
    expect(new Set(all).size).toBe(60)
    expect(all[0]).toBe('demo-00')
    expect(seen.composites).toHaveLength(3)
    expect(requests(seen)).toBe(3)
  })

  it('pages across repos sharing a name (jq by two owners) without losing one', async () => {
    const seen = fresh()
    const sdk = mockSdk(store(), seen)
    const first = await searchRepos(sdk, 'jq', { network: NET, limit: 1 })
    expect(first.repos).toHaveLength(1)
    expect(first.next).toEqual({ at: 'jq', seen: [first.repos[0]?.key] })
    const second = await searchRepos(sdk, 'jq', { network: NET, limit: 1, after: first.next })
    expect(second.repos).toHaveLength(1)
    expect(second.repos[0]?.key).not.toBe(first.repos[0]?.key)
    const third = await searchRepos(sdk, 'jq', { network: NET, limit: 1, after: second.next })
    expect(third.repos).toEqual([])
  })

  it('answers a text no repo name can start with, with no request', async () => {
    const seen = fresh()
    expect((await searchRepos(mockSdk(store(), seen), 'no such', { network: NET })).repos).toEqual([])
    expect(requests(seen)).toBe(0)
  })

  it('falls back to one plain page (no counts, never a request per repo) without the composite surface', async () => {
    const seen = fresh()
    const page = await searchRepos(mockSdk(store(), seen, { noComposite: true }), 'demo', { network: NET })
    expect(page.repos).toHaveLength(24)
    expect(page.repos[0]?.stars).toBeNull()
    expect(requests(seen)).toBe(1)
  })
})

describe('recentReposPage', () => {
  it('reads the newest page with counts, names and last-week pushes in ONE composite', async () => {
    const seen = fresh()
    const page = await recentReposPage(mockSdk(store(), seen), { network: NET })
    expect(page.repos).toHaveLength(24)
    expect(page.repos[0]?.slug).toBe('demo-59')
    expect(page.repos[0]?.pushedAt).toBe(NOW - 60_000)
    // A push older than the window is not read.
    expect(page.repos.find((r) => r.slug === 'demo-58')?.pushedAt).toBeNull()
    expect(page.pushesComplete).toBe(true)
    expect(page.repos.every((r) => r.pushesKnown === true)).toBe(true)
    expect(requests(seen)).toBe(1)
    expect(seen.composites[0]?.subQueries.map((s) => s.documentType)).toEqual(['star', 'issue', 'domain', 'packManifest'])
  })

  it('pages to the oldest repo, one composite per page', async () => {
    const seen = fresh()
    const sdk = mockSdk(store(), seen)
    const all: string[] = []
    let page = await recentReposPage(sdk, { network: NET })
    all.push(...names(page.repos))
    while (page.next !== null) {
      page = await recentReposPage(sdk, { network: NET, after: page.next })
      all.push(...names(page.repos))
    }
    expect(all).toHaveLength(63)
    expect(all.slice(-3).sort()).toEqual(['jq', 'jq', 'ripgrep'])
    expect(requests(seen)).toBe(3)
    // RC1 `repo.recent (visibility, $createdAt)`: public repos, paged on `$createdAt` within them.
    expect(seen.composites[0]?.where).toEqual([['visibility', '==', 'public']])
    expect(seen.composites[1]?.where).toEqual([['visibility', '==', 'public'], ['$createdAt', '<=', expect.any(Number)]])
    // The pushes lookup is ordered the way the node walks each page (drive's `page_direction`):
    // ascending on the all-`==` first page, the page's own `desc` once `$createdAt <=` bounds it.
    // Bonsia refused the later pages' composite when they were sent `asc` (a plain fallback,
    // without counts or names).
    const pushesOuter = (i: number) => seen.composites[i]?.subQueries.find((s) => s.documentType === 'packManifest')?.orderBy?.[0]
    expect(pushesOuter(0)).toEqual(['repoId', 'asc'])
    expect(pushesOuter(1)).toEqual(['repoId', 'desc'])
    expect(pushesOuter(2)).toEqual(['repoId', 'desc'])
  })
})

describe('pageWalk', () => {
  const recent = { field: '$createdAt', direction: 'desc' } as const
  it('walks ascending through an all-== prefix, whatever the order asks', () => {
    expect(pageWalk([['visibility', '==', 'public']], recent)).toBe('asc')
  })
  it('walks in the page order once the ordered field has a range', () => {
    expect(pageWalk([['visibility', '==', 'public'], ['$createdAt', '<=', 1]], recent)).toBe('desc')
    expect(pageWalk([['visibility', '==', 'public'], ['$createdAt', '<', 1]], recent)).toBe('desc')
    expect(pageWalk([['name', '>=', 'a'], ['name', '<', 'b']], { field: 'name', direction: 'asc' })).toBe('asc')
  })
  it('walks an `in` (a range to drive) and a page with no clause in the order direction', () => {
    expect(pageWalk([['$id', 'in', ['a', 'b']]], { field: '$id', direction: 'desc' })).toBe('desc')
    expect(pageWalk([], recent)).toBe('desc')
  })
})

describe('reposWithTopic (QW-073: Explore by topic)', () => {
  const tag = (target: string, name: string, at: number): Doc => ({ $id: id(`T${target}${name}`), $ownerId: OWNER_A, $createdAt: at, repoId: id(target), name, vis: 'public' })

  it('lists the repos tagged with a topic, newest tag first, in two proved reads', async () => {
    const s = store()
    s[FORGE.core]!['topic'] = [tag('Rjq', 'cli', 100), tag('RripgrepB', 'cli', 300), tag('Rdemo-01', 'rust', 200), tag('Rdemo-02', 'cli', 200)]
    const seen = fresh()
    const r = await reposWithTopic(mockSdk(s, seen), 'cli', { network: NET })
    expect(names(r.repos)).toEqual(['ripgrep', 'demo-02', 'jq'])
    expect(r.more).toBe(false)
    expect(r.missing).toBe(0)
    expect(requests(seen)).toBe(2)
    expect(seen.queries[0]).toMatchObject({ documentTypeName: 'topic', where: [['name', '==', 'cli']], orderBy: [['$createdAt', 'desc']] })
  })

  it('says when more repos carry the topic than a page shows', async () => {
    const s = store()
    s[FORGE.core]!['topic'] = Array.from({ length: 60 }, (_, i) => tag(`Rdemo-${String(i).padStart(2, '0')}`, 'demo', i))
    const r = await reposWithTopic(mockSdk(s, fresh()), 'demo', { network: NET })
    expect(r.repos).toHaveLength(48)
    expect(r.repos[0]?.slug).toBe('demo-59')
    expect(r.more).toBe(true)
  })

  it('reads nothing for a name no topic can have', async () => {
    const seen = fresh()
    expect((await reposWithTopic(mockSdk(store(), seen), 'Not A Topic', { network: NET })).repos).toEqual([])
    expect(requests(seen)).toBe(0)
  })
})

describe('rankedRepos (C-1: proved ranked reads)', () => {
  it('most starred: one ranked read over every star, then the repos in ONE composite', async () => {
    const seen = fresh()
    const r = await rank(mockSdk(store(), seen), 'most-starred', { network: NET })
    // ripgrep 3; jq and demo-05 tie at 1, the larger repo id first (Rjq… > Rdemo…)
    expect(names(r.repos)).toEqual(['ripgrep', 'jq', 'demo-05'])
    expect(r.repos.map((x) => x.rankCount)).toEqual([3, 1, 1])
    expect(r.repos.map((x) => x.stars)).toEqual([3, 1, 1])
    expect(r.repos[0]?.pushedAt).toBe(NOW - 10_000)
    expect(r.missing).toBe(0)
    expect(requests(seen)).toBe(2)
    expect(seen.ranked[0]).toMatchObject({ documentTypeName: 'star', groupBy: 'repoId', aggregate: { type: 'count' }, direction: 'desc' })
    expect(seen.ranked[0]).not.toHaveProperty('timeRange')
    expect(seen.composites[0]).toMatchObject({ documentType: 'repo', where: [['$id', 'in', [id('RripgrepB'), id('Rjq'), id('Rdemo-05')]]] })
  })

  it('ranks past 100 stars (the bounded star read could not)', async () => {
    const s = store()
    const many = (target: string, n: number) => Array.from({ length: n }, (_, i) => ({ $id: id(`S${target}${i}`), $ownerId: id(`U${i}`), repoId: id(target) }))
    s[FORGE.collab]!['star'] = [...many('Rdemo-01', 150), ...many('RripgrepB', 120), ...many('Rjq', 3)]
    const r = await rank(mockSdk(s, fresh()), 'most-starred', { network: NET })
    expect(names(r.repos)).toEqual(['demo-01', 'ripgrep', 'jq'])
    expect(r.repos.map((x) => x.rankCount)).toEqual([150, 120, 3])
  })

  it('trending reads starBeat with the oldest (week) or newest (today) window', async () => {
    const s = store()
    s[FORGE.collab]!['starBeat'] = [{ $id: id('B1'), $ownerId: id('U1'), repoId: id('Rjq') }]
    const seen = fresh()
    const week = await rank(mockSdk(s, seen), 'week', { network: NET })
    await rank(mockSdk(s, seen), 'today', { network: NET })
    expect(names(week.repos)).toEqual(['jq'])
    expect(seen.ranked.map((q) => [q['documentTypeName'], (q['timeRange'] as { selector: string }[])[0]?.selector])).toEqual([
      ['starBeat', 'oldest'],
      ['starBeat', 'newest'],
    ])
  })

  it('most forked ranks by distinct fork owners, and drops the null group of repos that are not forks', async () => {
    const s = store()
    const fork = (name: string, of: string, owner: string) => ({ $id: id(`F${name}`), $ownerId: owner, $createdAt: NOW - 1000, name, visibility: 'public', description: '', forkOf: id(of) })
    // jq: two owners (X1 twice, X2 once). ripgrep: one owner. spam: ONE identity, five forks.
    s[FORGE.core]!['repo'] = [
      ...s[FORGE.core]!['repo']!,
      repo('spam', NOW - 5000),
      fork('jq-a', 'Rjq', 'X1'),
      fork('jq-b', 'Rjq', 'X1'),
      fork('jq-c', 'Rjq', 'X2'),
      fork('rg-a', 'RripgrepB', 'X3'),
      ...[1, 2, 3, 4, 5].map((i) => fork(`spam-${i}`, 'Rspam', 'X9')),
    ]
    const seen = fresh()
    const r = await rank(mockSdk(s, seen), 'most-forked', { network: NET, limit: 2 })
    // By raw count spam (5) would lead; by distinct owners jq (2) does, and spam counts once.
    expect(names(r.repos)).toHaveLength(2)
    expect(names(r.repos)[0]).toBe('jq')
    expect(r.repos.map((x) => x.rankCount)).toEqual([2, 1])
    expect(r.approximate).toBeUndefined()
    // It reads FORK_READ_AHEAD times the page of groups, so spam cannot crowd the real ones out.
    expect(seen.ranked[0]).toMatchObject({ documentTypeName: 'repo', groupBy: 'forkOf', limit: 2 * FORK_READ_AHEAD + 1 })
    // The ranked read, then ONE composite: the repos with their forks in a bound lookup.
    expect(requests(seen)).toBe(2)
    expect(seen.composites[0]?.subQueries.some((q) => q.documentType === 'repo' && q.bind?.field === 'forkOf')).toBe(true)
  })

  it('most forked does not count a fork made by the repo’s own owner', async () => {
    const s = store()
    const fork = (name: string, of: string, owner: string) => ({ $id: id(`F${name}`), $ownerId: owner, $createdAt: NOW - 1000, name, visibility: 'public', description: '', forkOf: id(of) })
    // ripgrep belongs to OWNER_B: its owner's fork is no vote for it.
    s[FORGE.core]!['repo'] = [...s[FORGE.core]!['repo']!, fork('rg-self', 'RripgrepB', OWNER_B), fork('jq-a', 'Rjq', 'X1')]
    const r = await rank(mockSdk(s, fresh()), 'most-forked', { network: NET })
    expect(names(r.repos)).toEqual(['jq'])
  })

  it('most forked reads a repo’s forks on their own when the lookup could not hold them, and says when even that is cut', async () => {
    const s = store()
    const fork = (name: string, of: string, owner: string) => ({ $id: id(`F${name}`), $ownerId: owner, $createdAt: NOW - 1000, name, visibility: 'public', description: '', forkOf: id(of) })
    // 150 forks of ripgrep by 150 different owners, 3 of jq: one composite holds 100 forks in all.
    s[FORGE.core]!['repo'] = [
      ...s[FORGE.core]!['repo']!,
      ...Array.from({ length: 150 }, (_, i) => fork(`rg-${String(i).padStart(3, '0')}`, 'RripgrepB', id(`U${String(i).padStart(3, '0')}`))),
      ...['X1', 'X2', 'X3'].map((o, i) => fork(`jq-${i}`, 'Rjq', o)),
    ]
    const seen = fresh()
    const r = await rank(mockSdk(s, seen), 'most-forked', { network: NET })
    const byName = new Map(r.repos.map((x) => [x.slug, x.rankCount]))
    expect(byName.get('jq')).toBe(3)
    // 150 forks, the first 100 read: a lower bound, and the result says so.
    expect(byName.get('ripgrep')).toBe(100)
    expect(r.approximate).toBe(true)
    expect(seen.queries.some((q) => q.documentTypeName === 'repo' && JSON.stringify(q.where) === JSON.stringify([['forkOf', '==', id('RripgrepB')]]))).toBe(true)
  })

  it('most forked skips the own-read of a repo whose fork count cannot place', async () => {
    const s = store()
    const fork = (name: string, of: string, owner: string) => ({ $id: id(`F${name}`), $ownerId: owner, $createdAt: NOW - 1000, name, visibility: 'public', description: '', forkOf: id(of) })
    // p0: 110 forks by 110 owners. p1..p9: 3 forks each. With limit 1 nothing but p0 can place.
    s[FORGE.core]!['repo'] = [
      ...s[FORGE.core]!['repo']!,
      ...Array.from({ length: 10 }, (_, i) => repo(`p${i}`, NOW - 6000 - i)),
      ...Array.from({ length: 110 }, (_, i) => fork(`p0-${String(i).padStart(3, '0')}`, 'Rp0', id(`V${String(i).padStart(3, '0')}`))),
      ...Array.from({ length: 9 }, (_, p) => [0, 1, 2].map((k) => fork(`p${p + 1}-${k}`, `Rp${p + 1}`, id(`W${p}${k}`)))).flat(),
    ]
    const seen = fresh()
    const r = await rank(mockSdk(s, seen), 'most-forked', { network: NET, limit: 1 })
    expect(names(r.repos)).toEqual(['p0'])
    const ownReads = seen.queries.filter((q) => q.documentTypeName === 'repo' && JSON.stringify(q.where).includes('"forkOf","=="'))
    // At most one batch of own-reads: once p0 is known, a 3-fork repo cannot beat it.
    expect(ownReads.length).toBeLessThanOrEqual(8)
  })

  it('most forked still counts distinct owners when the composite is refused (each repo’s forks read on its own)', async () => {
    const s = store()
    const fork = (name: string, of: string, owner: string) => ({ $id: id(`F${name}`), $ownerId: owner, $createdAt: NOW - 1000, name, visibility: 'public', description: '', forkOf: id(of) })
    s[FORGE.core]!['repo'] = [...s[FORGE.core]!['repo']!, fork('jq-a', 'Rjq', 'X1'), fork('jq-b', 'Rjq', 'X1'), fork('jq-c', 'Rjq', 'X2')]
    const base = mockSdk(s, fresh()) as unknown as { documents: Record<string, unknown> }
    const refusing = {
      ...base,
      documents: {
        ...base.documents,
        composite: async () => {
          throw new Error("grpc error: code: 'Client specified an invalid argument'")
        },
      },
    } as unknown as EvoSDK
    const r = await rank(refusing, 'most-forked', { network: NET })
    expect(r.repos.map((x) => [x.slug, x.rankCount])).toEqual([['jq', 2]])
  })

  it('an empty ranking costs one request and shows nothing', async () => {
    const s = store()
    s[FORGE.collab]!['starBeat'] = []
    const seen = fresh()
    const r = await rank(mockSdk(s, seen), 'week', { network: NET })
    expect(r.repos).toEqual([])
    expect(requests(seen)).toBe(1)
  })
})

describe('rankedRepos on a fused-star contract (RC2 C1: O-08 applied on read)', () => {
  /**
   * ripgrep (OwnerB, old): X1, X2 and its owner. hot (OwnerA, new): X1, X2 and its owner.
   * secret (OwnerB, private, new): four. solo (OwnerA, new): its owner only.
   */
  function fusedStore(): Record<string, Record<string, Doc[]>> {
    const s = store()
    s[FORGE.core]!['repo'] = [
      ...s[FORGE.core]!['repo']!,
      repo('hot', NOW - 60_000),
      repo('secret', NOW - 60_000, OWNER_B, { visibility: 'private' }),
      repo('solo', NOW - 60_000),
    ]
    const star = (owner: string, target: string): Doc => ({ $id: id(`S${owner}${target}`), $ownerId: owner, repoId: id(target) })
    s[FORGE.community]!['star'] = [
      ...['X1', 'X2', OWNER_B].map((o) => star(o, 'RripgrepB')),
      ...['X1', 'X2', OWNER_A].map((o) => star(o, 'Rhot')),
      ...['X1', 'X2', 'X3', 'X4'].map((o) => star(o, 'RsecretB')),
      star(OWNER_A, 'Rsolo'),
    ]
    return s
  }

  it('drops the private repo and owners\' stars on new repos, reading ahead, with no request of its own for the owner checks', async () => {
    const seen = fresh()
    const r = await rank(mockSdk(fusedStore(), seen, { fused: true }), 'week', { network: NET })
    // ripgrep keeps its owner's star (an old repo: when it was made is not known); hot loses its
    // owner's (3 → 2); solo's only star was its owner's; secret is private.
    expect(names(r.repos)).toEqual(['ripgrep', 'hot'])
    expect(r.repos.map((x) => x.rankCount)).toEqual([3, 2])
    expect(r.missing).toBe(0)
    expect(seen.ranked[0]).toMatchObject({ documentTypeName: 'star', limit: 24, timeRange: [{ field: '$createdAt', selector: 'oldest' }] })
    // Ranked read + one composite: the owners' stars are a lookup in the repos' composite, not
    // a read per new repo (that was the 39-request Explore).
    expect(seen.queries).toHaveLength(0)
    expect(requests(seen)).toBe(2)
    const lookup = seen.composites[0]?.subQueries.find((s) => s.documentType === 'star' && s.kind !== 'counts')
    expect(lookup).toMatchObject({ bind: { source: 'page', sourceProperty: '$ownerId', field: '$ownerId' }, orderBy: [['$ownerId', 'desc']], limit: 100 })
  })

  it('keeps an owner\'s own star out of the count however many repos are on the page', async () => {
    const s = fusedStore()
    const many = Array.from({ length: 8 }, (_, i) => repo(`fresh-${i}`, NOW - 60_000, OWNER_A))
    s[FORGE.core]!['repo'] = [...s[FORGE.core]!['repo']!, ...many]
    const star = (owner: string, target: string): Doc => ({ $id: id(`S${owner}${target}`), $ownerId: owner, repoId: target })
    // Each new repo: its owner's star and one stranger's. The stranger's is all that counts.
    s[FORGE.community]!['star'] = [...s[FORGE.community]!['star']!, ...many.flatMap((r) => [star(OWNER_A, String(r['$id'])), star('X9', String(r['$id']))])]
    const seen = fresh()
    const r = await rank(mockSdk(s, seen, { fused: true }), 'week', { network: NET, limit: 12 })
    expect(r.repos.filter((x) => x.slug.startsWith('fresh-')).map((x) => x.rankCount)).toEqual(Array(8).fill(1))
    expect(r.repos.find((x) => x.slug === 'hot')?.rankCount).toBe(2)
    expect(seen.queries).toHaveLength(0)
    expect(requests(seen)).toBe(2)
  })

  it('reads a pair on its own when the lookup ran out of rows before its owner\'s stars ended', async () => {
    const s = fusedStore()
    // OWNER_A stars 120 other repos: the lookup returns 100 of OWNER_A's stars, which may not include hot's.
    s[FORGE.community]!['star'] = [
      ...s[FORGE.community]!['star']!.filter((d) => !(d['$ownerId'] === OWNER_A && d['repoId'] === id('Rhot'))),
      ...Array.from({ length: 120 }, (_, i) => ({ $id: id(`SA${i}`), $ownerId: OWNER_A, repoId: id(`Rother${i}`) })),
      // Its id sorts last in the descending walk, after the 100 rows the lookup keeps.
      { $id: id('S0hot'), $ownerId: OWNER_A, repoId: id('Rhot') },
    ]
    const seen = fresh()
    const r = await rank(mockSdk(s, seen, { fused: true }), 'week', { network: NET })
    expect(r.repos.find((x) => x.slug === 'hot')?.rankCount).toBe(2)
    expect(seen.queries.map((q) => q.where)).toContainEqual([['$ownerId', '==', OWNER_A], ['repoId', '==', id('Rhot')]])
  })

  /** `sdk` on a node that refuses every composite. */
  function withoutComposite(sdk: EvoSDK): EvoSDK {
    const base = sdk as unknown as { documents: Record<string, unknown> }
    return {
      ...base,
      documents: {
        ...base.documents,
        composite: async () => {
          throw new Error("grpc error: code: 'Client specified an invalid argument'")
        },
      },
    } as unknown as EvoSDK
  }

  it('reads each pair on its own when the composite is refused', async () => {
    const seen = fresh()
    const r = await rank(withoutComposite(mockSdk(fusedStore(), seen, { fused: true })), 'week', { network: NET })
    // The plain repos read has no counts, so the ranking is the ranked read's alone; the owner
    // of `hot` still does not count toward it.
    expect(r.repos.find((x) => x.slug === 'hot')?.rankCount).toBe(2)
    expect(seen.queries.map((q) => q.where)).toContainEqual([['$ownerId', '==', OWNER_A], ['repoId', '==', id('Rhot')]])
  })

  it('shows at most the limit after re-ranking', async () => {
    const r = await rank(mockSdk(fusedStore(), fresh(), { fused: true }), 'today', { network: NET, limit: 1 })
    expect(names(r.repos)).toEqual(['ripgrep'])
  })

  it('counts a star as read when its owner check fails', async () => {
    // Only the per-pair read can fail: the composite's lookup is part of a proved read.
    const r = await rank(withoutComposite(mockSdk(fusedStore(), fresh(), { fused: true, failQuery: 'star' })), 'week', { network: NET })
    expect(names(r.repos)).toEqual(['ripgrep', 'hot', 'solo'])
    expect(r.repos.map((x) => x.rankCount)).toEqual([3, 3, 1])
  })

  it('leaves Most starred as it was: no read-ahead, no owner checks', async () => {
    const seen = fresh()
    await rank(mockSdk(fusedStore(), seen, { fused: true }), 'most-starred', { network: NET })
    expect(seen.ranked[0]).toMatchObject({ documentTypeName: 'star', limit: 12 })
    expect(seen.ranked[0]).not.toHaveProperty('timeRange')
    expect(seen.queries).toHaveLength(0)
  })
})

describe('paging past a huge tie (review: a stall at >= 100 repos sharing a name)', () => {
  it('steps strictly past a boundary shared by more repos than one read, and says so', async () => {
    const s = store()
    const tie = Array.from({ length: 130 }, (_, i) => ({ ...repo('same', 1, id(`T${i}`)), $id: id(`RT${String(i).padStart(3, '0')}`) }))
    s[FORGE.core]!['repo'] = [...tie, repo('samf', 2), repo('samz', 3)]
    const seen = fresh()
    const sdk = mockSdk(s, seen)
    const all: string[] = []
    let skipped = false
    let page = await searchRepos(sdk, 'sam', { network: NET, limit: 24 })
    all.push(...names(page.repos))
    for (let i = 0; page.next !== null && i < 20; i++) {
      page = await searchRepos(sdk, 'sam', { network: NET, limit: 24, after: page.next })
      all.push(...names(page.repos))
      skipped ||= page.skippedTies
    }
    // It ends (no stall), reaches the names after the tie, and reports the skipped part.
    expect(page.next).toBeNull()
    expect(all).toContain('samf')
    expect(all).toContain('samz')
    expect(skipped).toBe(true)
    expect(new Set(all.filter((n) => n === 'same')).size).toBe(1)
    const last = seen.composites.find((c) => c.where?.some(([, op]) => op === '>'))
    expect(last?.where?.[0]).toEqual(['name', '>', 'same'])
  })
})

describe('the composite refused (an older node)', () => {
  function refusing(): EvoSDK {
    const base = mockSdk(store(), fresh()) as unknown as { documents: Record<string, unknown> }
    return {
      ...base,
      documents: {
        ...base.documents,
        composite: async () => {
          throw new Error("grpc error: code: 'Client specified an invalid argument'")
        },
      },
    } as unknown as EvoSDK
  }
  it('pages with one plain query, marked as the fallback', async () => {
    const page = await recentReposPage(refusing(), { network: NET })
    expect(page.repos).toHaveLength(24)
    expect(page.fallback).toBe(true)
    expect(page.repos[0]?.stars).toBeNull()
    expect(page.repos[0]?.pushesKnown).toBeUndefined()
  })
  it('most starred still ranks, reading the ranked repos with one plain query', async () => {
    const r = await rank(refusing(), 'most-starred', { network: NET })
    expect(names(r.repos)).toEqual(['ripgrep', 'jq', 'demo-05'])
    expect(r.repos[0]?.stars).toBeNull()
    // The plain read has no pushes, so their absence proves nothing.
    expect(r.pushesComplete).toBe(false)
  })
})

describe('recentlyActive', () => {
  const row = (key: string, pushedAt: number | null, createdAt = 0): DiscoveredRepo => ({ key, ownerId: OWNER_A, name: key, slug: key, description: '', createdAt, visibility: 'public', pushedAt })
  it('keeps the copy with the newest push when a repo is in two lists', () => {
    const out = recentlyActive([[row('a', 5)], [row('a', 9)]])
    expect(out[0]?.pushedAt).toBe(9)
  })
  it('ranks by the newest push, else creation, each repo once', () => {
    const out = recentlyActive([[row('a', 5), row('b', null, 8), row('c', 9)], [row('a', 5), row('d', 7), row('e', null, 1)]])
    expect(out.map((r) => r.key)).toEqual(['c', 'b', 'd', 'a', 'e'])
  })
  it('stops at the limit', () => {
    expect(recentlyActive([[row('a', 1), row('b', 2), row('c', 3)]], 2).map((r) => r.key)).toEqual(['c', 'b'])
  })
  it('leaves out a repo created inside the push window and never pushed, once its pushes are known', () => {
    const now = PUSH_WINDOW_MS * 3
    const known = (r: DiscoveredRepo, pushesKnown: boolean): DiscoveredRepo => ({ ...r, pushesKnown })
    const lists = [[known(row('empty-new', null, now - 1000), true), known(row('pushed', now - 5000, now - 9000), true), known(row('old-quiet', null, now - PUSH_WINDOW_MS - 1), true)]]
    expect(recentlyActive(lists, 12, { now }).map((r) => r.key)).toEqual(['pushed', 'old-quiet'])
    // Per repo: one whose lookup was cut short stays, the others' empty ones still go.
    const mixed = [[known(row('cut-new', null, now - 1000), false), known(row('empty-new', null, now - 2000), true), row('unread-new', null, now - 3000)]]
    expect(recentlyActive(mixed, 12, { now }).map((r) => r.key)).toEqual(['cut-new', 'unread-new'])
    expect(recentlyActive(mixed).map((r) => r.key)).toEqual(['cut-new', 'empty-new', 'unread-new'])
  })
  it('keeps a new repo another list saw a push for', () => {
    const now = PUSH_WINDOW_MS * 3
    expect(recentlyActive([[{ ...row('a', null, now - 1000), pushesKnown: true }], [row('a', now - 500, now - 1000)]], 12, { now }).map((r) => r.key)).toEqual(['a'])
  })
  it('a repo any list read whole is known', () => {
    const now = PUSH_WINDOW_MS * 3
    expect(recentlyActive([[{ ...row('a', null, now - 1000), pushesKnown: false }], [{ ...row('a', null, now - 1000), pushesKnown: true }]], 12, { now })).toEqual([])
  })
})

describe('pushesReadFor', () => {
  const idOf = (first: number, fill = 0): string => base58Encode(Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? first : fill)))
  const ids = [idOf(0x00, 0xff), idOf(0x01), idOf(0x10), idOf(0xff)]
  const push = (repoId: string): PlainDocument => ({ repoId, $createdAt: 1 })
  const full = (last: string): PlainDocument[] => Array.from({ length: 100 }, () => push(last))
  it('no lookup: nothing is known; a short one: every repo is', () => {
    expect(pushesReadFor(null, 'desc')(ids[0]!)).toBe(false)
    expect(pushesReadFor([push(ids[1]!)], 'desc')(ids[3]!)).toBe(true)
  })
  it('a full one: only the repos walked past before its last repo', () => {
    expect(ids.map(pushesReadFor(full(ids[2]!), 'desc'))).toEqual([false, false, false, true])
    expect(ids.map(pushesReadFor(full(ids[1]!), 'asc'))).toEqual([true, false, false, false])
  })
  it('compares identifier bytes, not base58 text', () => {
    // 0x10… encodes longer than 0x01… and starts with a lower digit, so text order disagrees.
    const [low, high] = [ids[1]!, ids[2]!]
    expect(high < low).toBe(true)
    expect(pushesReadFor(full(low), 'desc')(high)).toBe(true)
    expect(pushesReadFor(full(high), 'desc')(low)).toBe(false)
  })
  it('an id that does not decode is not known', () => {
    expect(pushesReadFor(full(ids[1]!), 'desc')('not-base58!')).toBe(false)
  })
})

describe('reposNamed (the jump box)', () => {
  it('says when more owners use a name than one read holds', async () => {
    const s = store()
    s[FORGE.core]!['repo'] = Array.from({ length: 25 }, (_, i) => repo('common', i, id(`Own${i}`)))
    const out = await reposNamed(mockSdk(s, fresh()), 'common', { network: NET })
    expect(out.repos).toHaveLength(20)
    expect(out.more).toBe(true)
  })
  it('finds every owner of a name in one composite', async () => {
    const seen = fresh()
    const out = await reposNamed(mockSdk(store(), seen), 'JQ', { network: NET })
    expect(out.repos.map((r) => r.ownerId).sort()).toEqual([OWNER_A, OWNER_B].sort())
    expect(out.more).toBe(false)
    expect(requests(seen)).toBe(1)
    expect(seen.composites[0]?.where).toEqual([['name', '==', 'jq']])
  })
  it('asks nothing for a word that cannot be a repo name', async () => {
    const seen = fresh()
    expect(await reposNamed(mockSdk(store(), seen), 'Not A Name!', { network: NET })).toEqual({ repos: [], more: false })
    expect(requests(seen)).toBe(0)
  })
})

describe('forkOwnersByParent', () => {
  const fork = (parent: string, owner: string) => ({ $id: `${parent}${owner}`, $ownerId: owner, forkOf: parent })
  it('counts each owner once per parent and leaves out the parent’s own owner', () => {
    const owners = forkOwnersByParent([fork('P', 'a'), fork('P', 'a'), fork('P', 'b'), fork('P', 'owner'), fork('Q', 'a')], new Map([['P', 'owner'], ['Q', 'qowner']]))
    expect([...(owners.get('P') ?? [])].sort()).toEqual(['a', 'b'])
    expect([...(owners.get('Q') ?? [])]).toEqual(['a'])
  })
  it('skips a row without a parent or an owner', () => {
    expect(forkOwnersByParent([{ $id: 'x' }, { $id: 'y', forkOf: 'P' }], new Map()).size).toBe(0)
  })
})

describe('the stargazer floor (ABU-02)', () => {
  const stars = (target: string, n: number) => Array.from({ length: n }, (_, i) => ({ $id: id(`S${target}${i}`), $ownerId: id(`U${i}`), repoId: id(target) }))

  it('Most starred lists a repo only from five stargazers, and reads no repo document below that', async () => {
    const s = store()
    s[FORGE.collab]!['star'] = [...stars('Rdemo-01', 5), ...stars('RripgrepB', 4), ...stars('Rjq', 1)]
    const seen = fresh()
    const r = await rankedRepos(mockSdk(s, seen), 'most-starred', { network: NET })
    expect(names(r.repos)).toEqual(['demo-01'])
    expect(r.repos[0]?.rankCount).toBe(5)
    expect(seen.composites[0]).toMatchObject({ where: [['$id', 'in', [id('Rdemo-01')]]] })
  })

  it('an unfloored network costs one request: nothing reaches the floor, so nothing is read', async () => {
    const seen = fresh()
    const r = await rankedRepos(mockSdk(store(), seen), 'most-starred', { network: NET })
    expect(r.repos).toEqual([])
    expect(r.missing).toBe(0)
    expect(requests(seen)).toBe(1)
  })

  it('Trending needs five new stargazers in the window', async () => {
    const s = store()
    s[FORGE.collab]!['starBeat'] = [...stars('Rjq', 4), ...stars('Rdemo-02', 5)]
    const r = await rankedRepos(mockSdk(s, fresh()), 'week', { network: NET })
    expect(names(r.repos)).toEqual(['demo-02'])
  })

  it('on a fused-star contract the owner’s own star does not help a repo over the floor', async () => {
    const s = store()
    s[FORGE.core]!['repo'] = [...s[FORGE.core]!['repo']!, repo('hot', NOW - 60_000), repo('hotter', NOW - 60_000)]
    const star = (owner: string, target: string): Doc => ({ $id: id(`S${owner}${target}`), $ownerId: owner, repoId: id(target) })
    // hot: its owner and four others (five, four without the owner). hotter: five others.
    s[FORGE.community]!['star'] = [
      ...[OWNER_A, 'X1', 'X2', 'X3', 'X4'].map((o) => star(o, 'Rhot')),
      ...['X1', 'X2', 'X3', 'X4', 'X5'].map((o) => star(o, 'Rhotter')),
    ]
    const r = await rankedRepos(mockSdk(s, fresh(), { fused: true }), 'week', { network: NET })
    expect(names(r.repos)).toEqual(['hotter'])
    expect(r.repos[0]?.rankCount).toBe(5)
  })
})

describe('hosted curation (docs/hosted-curation.md): hidden repos and identities leave every discovery read', () => {
  const hide = (repos: string[] = [], identities: string[] = []): void => {
    hiddenNow.value = { repos: new Set(repos), identities: new Set(identities) }
  }

  it('Recent and search drop a hidden repo and every repo of a hidden identity; paging is unchanged', async () => {
    hide([id('Rdemo-59')], [OWNER_B])
    const sdk = mockSdk(store(), fresh())
    const page = await recentReposPage(sdk, { network: NET })
    expect(names(page.repos)).not.toContain('demo-59')
    // The hidden one left a gap, so the read went on and filled the page.
    expect(page.repos).toHaveLength(24)
    // The keyset is of the unfiltered pages, so the next page starts where the last read ended.
    expect(page.next).not.toBeNull()
    expect(names((await searchRepos(sdk, 'rip', { network: NET })).repos)).toEqual([])
    expect(names((await searchRepos(sdk, 'jq', { network: NET })).repos)).toEqual(['jq'])
  })

  it('the jump box and the mirror lookup (reposNamed) do not see them', async () => {
    hide([], [OWNER_A])
    expect(names((await reposNamed(mockSdk(store(), fresh()), 'jq', { network: NET })).repos)).toEqual(['jq'])
  })

  it('ranked lists leave them out and do not call them unreadable', async () => {
    hide([id('Rjq')])
    const r = await rank(mockSdk(store(), fresh()), 'most-starred', { network: NET })
    expect(names(r.repos)).toEqual(['ripgrep', 'demo-05'])
    expect(r.missing).toBe(0)
  })

  it('a topic page leaves them out and does not call them unreadable', async () => {
    hide([id('Rjq')])
    const s = store()
    s[FORGE.core]!['topic'] = ['Rjq', 'RripgrepB'].map((t, i) => ({ $id: id(`T${t}`), $ownerId: OWNER_A, $createdAt: i, repoId: id(t), name: 'cli', vis: 'public' }))
    const r = await reposWithTopic(mockSdk(s, fresh()), 'cli', { network: NET })
    expect(names(r.repos)).toEqual(['ripgrep'])
    expect(r.missing).toBe(0)
  })

  it('the showcase read (discoverReposById) drops them even when an entry names one', async () => {
    hide([id('Rjq')])
    const got = await discoverReposById(mockSdk(store(), fresh()), [id('Rjq'), id('RripgrepB')], { network: NET })
    expect([...got.values()].map((r) => r.slug)).toEqual(['ripgrep'])
  })

  it('hides nothing when the list is empty', async () => {
    const page = await recentReposPage(mockSdk(store(), fresh()), { network: NET })
    expect(page.repos).toHaveLength(24)
  })
})

describe('reposNamed pages past the first twenty (ABU-04)', () => {
  const many = (n: number): Record<string, Record<string, Doc[]>> => {
    const s = store()
    s[FORGE.core]!['repo'] = Array.from({ length: n }, (_, i) => ({ ...repo('dash', 1_000 + i, id(`O${i}`)), $id: id(`Rdash${String(i).padStart(3, '0')}`) }))
    return s
  }

  it('reads one page for the jump box', async () => {
    const seen = fresh()
    const r = await reposNamed(mockSdk(many(45), seen), 'dash', { network: NET })
    expect(r.repos).toHaveLength(20)
    expect(r.more).toBe(true)
    expect(seen.composites).toHaveLength(1)
  })

  it('reads up to MIRROR_NAMED_PAGES pages\' worth in ONE composite, and says "no more" only at the end', async () => {
    const seen = fresh()
    const r = await reposNamed(mockSdk(many(45), seen), 'dash', { network: NET, pages: MIRROR_NAMED_PAGES })
    expect(r.repos).toHaveLength(45)
    expect(new Set(r.repos.map((x) => x.key)).size).toBe(45)
    expect(r.more).toBe(false)
    expect(seen.composites).toHaveLength(1)
    expect(seen.composites[0]?.limit).toBe(MIRROR_NAMED_PAGES * 20)
  })

  it('stops at what one composite holds and keeps saying "more"', async () => {
    const r = await reposNamed(mockSdk(many(130), fresh()), 'dash', { network: NET, pages: MIRROR_NAMED_PAGES })
    expect(r.repos).toHaveLength(MIRROR_NAMED_PAGES * 20)
    expect(new Set(r.repos.map((x) => x.key)).size).toBe(MIRROR_NAMED_PAGES * 20)
    expect(r.more).toBe(true)
  })
})

describe('a page of hidden repos does not read as the end (docs/hosted-curation.md)', () => {
  const hideOwner = (owner: string): void => {
    hiddenNow.value = { repos: new Set(), identities: new Set([owner]) }
  }
  /** 40 newest repos by one identity, then the store's 60 others. */
  function flooded(): Record<string, Record<string, Doc[]>> {
    const s = store()
    const spam = Array.from({ length: 40 }, (_, i) => ({ ...repo(`spam-${String(i).padStart(2, '0')}`, 1_000_000 + i, id('SPAMMER')), $id: id(`Rspam${String(i).padStart(2, '0')}`) }))
    s[FORGE.core]!['repo'] = [...s[FORGE.core]!['repo']!, ...spam]
    return s
  }

  it('Recent reads on past a first page that is all hidden, and still pages from where it ended', async () => {
    hideOwner(id('SPAMMER'))
    const seen = fresh()
    const sdk = mockSdk(flooded(), seen)
    const page = await recentReposPage(sdk, { network: NET })
    // Page one (24 spam) is all hidden; the read went on and filled the page.
    expect(page.repos.length).toBeGreaterThan(0)
    expect(names(page.repos).some((n) => n.startsWith('spam-'))).toBe(false)
    expect(seen.composites.length).toBeGreaterThan(1)
    expect(page.next).not.toBeNull()
    const next = await recentReposPage(sdk, { network: NET, after: page.next })
    const all = [...names(page.repos), ...names(next.repos)]
    expect(new Set(all).size).toBe(all.length)
  })

  it('costs nothing extra when nothing on the page is hidden', async () => {
    const seen = fresh()
    await recentReposPage(mockSdk(flooded(), seen), { network: NET })
    expect(seen.composites).toHaveLength(1)
  })

  it('search reads on too', async () => {
    hideOwner(id('SPAMMER'))
    const page = await searchRepos(mockSdk(flooded(), fresh()), 'spam', { network: NET })
    expect(page.repos).toEqual([])
    const demo = await searchRepos(mockSdk(flooded(), fresh()), 'demo', { network: NET })
    expect(demo.repos.length).toBeGreaterThan(0)
  })

  it('stops after a few reads rather than walking the whole network', async () => {
    hideOwner(id('SPAMMER'))
    const s = flooded()
    s[FORGE.core]!['repo'] = Array.from({ length: 200 }, (_, i) => ({ ...repo(`spam-${String(i).padStart(3, '0')}`, 1_000_000 + i, id('SPAMMER')), $id: id(`Rspam${String(i).padStart(3, '0')}`) }))
    const seen = fresh()
    const page = await recentReposPage(mockSdk(s, seen), { network: NET })
    expect(page.repos).toEqual([])
    expect(seen.composites).toHaveLength(3)
    expect(page.next).not.toBeNull()
  })
})

describe('Most forked: hidden, incomplete and both lookups', () => {
  const fork = (name: string, of: string, owner: string) => ({ $id: id(`F${name}`), $ownerId: owner, $createdAt: NOW - 1000, name, visibility: 'public', description: '', forkOf: id(of) })

  it('leaves a hidden parent out and does not read its forks on their own', async () => {
    hiddenNow.value = { repos: new Set([id('Rjq')]), identities: new Set() }
    const s = store()
    s[FORGE.core]!['repo'] = [...s[FORGE.core]!['repo']!, ...Array.from({ length: 150 }, (_, i) => fork(`jq-${String(i).padStart(3, '0')}`, 'Rjq', id(`U${String(i).padStart(3, '0')}`))), fork('rg-a', 'RripgrepB', 'X1')]
    const seen = fresh()
    const r = await rank(mockSdk(s, seen), 'most-forked', { network: NET })
    expect(names(r.repos)).toEqual(['ripgrep'])
    expect(r.missing).toBe(0)
    expect(seen.queries.some((q) => JSON.stringify(q.where) === JSON.stringify([['forkOf', '==', id('Rjq')]]))).toBe(false)
  })

  it('does not count the forks of a hidden identity', async () => {
    hiddenNow.value = { repos: new Set(), identities: new Set(['X9']) }
    const s = store()
    s[FORGE.core]!['repo'] = [...s[FORGE.core]!['repo']!, fork('rg-a', 'RripgrepB', 'X9'), fork('jq-a', 'Rjq', 'X1')]
    const r = await rank(mockSdk(s, fresh()), 'most-forked', { network: NET })
    expect(names(r.repos)).toEqual(['jq'])
  })

  it('says when the examined window was full and a repo past it could place', async () => {
    const s = store()
    // limit 1 reads 3 groups. Three junk repos each forked many times by ONE identity fill it;
    // jq, forked by two identities, is past the window.
    const junk = ['j1', 'j2', 'j3'].map((n) => repo(n, NOW - 5000))
    s[FORGE.core]!['repo'] = [
      ...s[FORGE.core]!['repo']!,
      ...junk,
      ...junk.flatMap((j, k) => Array.from({ length: 6 }, (_, i) => fork(`${j['name']}-f${i}`, `R${j['name']}`, `Z${k}`))),
      fork('jq-a', 'Rjq', 'X1'),
      fork('jq-b', 'Rjq', 'X2'),
    ]
    const r = await rank(mockSdk(s, fresh()), 'most-forked', { network: NET, limit: 1 })
    expect(r.incomplete).toBe(true)
  })

  it('is complete when the window is not full', async () => {
    const s = store()
    s[FORGE.core]!['repo'] = [...s[FORGE.core]!['repo']!, fork('jq-a', 'Rjq', 'X1')]
    expect((await rank(mockSdk(s, fresh()), 'most-forked', { network: NET })).incomplete).toBeUndefined()
  })
})
