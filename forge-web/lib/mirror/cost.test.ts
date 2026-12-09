import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  countComments,
  estimateMirrorCost,
  firstRunCap,
  formatDashAmount,
  githubActivity,
  KEEP_FOR_WIZARD,
  lastPage,
  readGithubActivity,
  suggestedKeyBudget,
  type GithubActivity,
} from './cost'
import { ACTION_COST_CAP } from './wizard'
import { CREDITS_PER_DASH, estimateChunkCredits } from '../sdk/cost'

/** bitcoin/bitcoin as GitHub reported it on 2026-12-09 (comments counted in windows). */
const BITCOIN: GithubActivity = {
  issues: 9119,
  prs: 26021,
  open: 882,
  comments: 254_900,
  commentsAtLeast: false,
  reviewComments: 164_200,
  reviews: 133_002,
  labelsPerItem: 0.8,
  branches: 6,
  tags: 377,
  releases: 74,
  openPrs: 492,
  releaseText: { bytes: 439, longShare: 0 },
  bodies: { item: 1981, title: 50, comment: 840, reviewComment: 392 },
  longBodies: { item: { share: 0.06, bytes: 12_348 }, comment: { share: 0.01, bytes: 6229 }, reviewComment: { share: 0, bytes: 0 } },
}
const BITCOIN_KIB = 334_970

describe('estimateMirrorCost', () => {
  it('prices bitcoin/bitcoin: code off Platform is cheap, on Platform is not, and the records dwarf both', () => {
    const c = estimateMirrorCost(BITCOIN_KIB, BITCOIN)
    expect(c.bucket.codeTotal).toBeCloseTo(0.367, 2)
    expect(c.platform.codeTotal).toBeGreaterThan(125)
    expect(c.platform.codeTotal).toBeLessThan(130)
    expect(c.bucket.recordsDash).toBeGreaterThan(450)
    expect(c.bucket.recordsDash).toBeLessThan(520)
    // Long texts' artifacts store their extra bytes as chunks on Platform.
    expect(c.platform.recordsDash).toBeGreaterThan(c.bucket.recordsDash)
    expect(c.bucket.fullTotal).toBeCloseTo(c.bucket.codeTotal + c.bucket.recordsDash)
    expect(c.bucket.records.map((l) => l.key)).toEqual(['issues', 'prs', 'comments', 'reviewComments', 'reviews', 'transitions', 'labels', 'prHeads', 'longTexts'])
    expect(c.bucket.records.find((l) => l.key === 'transitions')?.count).toBe(9119 + 26021 - 882)
    expect(c.bucket.firstUpload.find((l) => l.key === 'refs')?.count).toBe(383)
  })

  it('prices long texts as artifacts of the whole text, review comments included', () => {
    const quiet = { ...BITCOIN, issues: 0, prs: 0, open: 0, comments: 0, reviews: 0, labelsPerItem: 0, openPrs: 0, reviewComments: 100 }
    const long = (bytes: number) => estimateMirrorCost(1, { ...quiet, longBodies: { item: { share: 0, bytes: 0 }, comment: { share: 0, bytes: 0 }, reviewComment: { share: 0.5, bytes } } })
    const c = long(20_000)
    const lt = (kind: 'bucket' | 'platform') => c[kind].records.find((l) => l.key === 'longTexts')
    expect(lt('bucket')?.count).toBe(50)
    expect(lt('bucket')?.dash).toBeCloseTo(50 * 0.0018)
    // On Platform the artifact is the whole 20,000-byte text in chunks, not its 14,880 bytes past the field.
    expect(lt('platform')!.dash / 50 - 0.0018).toBeCloseTo(estimateChunkCredits(20_000) / CREDITS_PER_DASH)
    expect(long(40_000).platform.recordsDash).toBeGreaterThan(c.platform.recordsDash)
  })

  it('is never below one push, and prices nothing it could not count', () => {
    const c = estimateMirrorCost(0, null)
    expect(c.counted).toBe(false)
    expect(c.bucket.codeTotal).toBe(0.0055)
    expect(c.platform.codeTotal).toBe(0.011)
    expect(c.bucket.records).toEqual([])
    expect(c.bucket.fullTotal).toBe(c.bucket.codeTotal)
  })
})

describe('firstRunCap and suggestedKeyBudget', () => {
  it('lets a first run through the importer, whose estimate prices every write high', () => {
    const small = estimateMirrorCost(20, null)
    expect(firstRunCap(small.bucket, false)).toBe('0.1')
    expect(Number(firstRunCap(small.bucket, false))).toBeGreaterThan(ACTION_COST_CAP)
    const big = estimateMirrorCost(BITCOIN_KIB, BITCOIN)
    // 383 refs and 74 releases: the old fixed 0.1 stopped this first run at cap_exceeded.
    expect(firstRunCap(big.bucket, false)).toBe('0.59')
    expect(Number(firstRunCap(big.platform, false))).toBeGreaterThan(big.platform.codeTotal * 1.3)
    expect(Number(firstRunCap(big.bucket, true))).toBeGreaterThan(big.bucket.recordsBoundDash)
    expect(big.bucket.recordsBoundDash).toBeGreaterThan(big.bucket.recordsDash * 1.4)
  })

  it('covers what the importer reserves for many short issues, not twice their expected charge', () => {
    // A small repository: one branch, no releases, 1,000 open empty-body issues with 150-byte titles.
    const empty = {
      ...BITCOIN, issues: 1000, prs: 0, open: 1000, comments: 0, reviewComments: 0, reviews: 0, labelsPerItem: 0, openPrs: 0,
      branches: 1, tags: 0, releases: 0,
      bodies: { item: 0, title: 150, comment: 0, reviewComment: 0 },
      longBodies: { item: { share: 0, bytes: 0 }, comment: { share: 0, bytes: 0 }, reviewComment: { share: 0, bytes: 0 } },
    }
    const c = estimateMirrorCost(1, empty)
    // forge-import (sink.rs `create`, budget.rs): 150M + estimate_document_storage(title+160 + body_doc-160
    // + url + 100 + 180), body_doc being the header alone (+160): per issue, 1,000 of them.
    const perIssue = 150_000_000 + 18_000 + 27_412 * (150 + 160 + (180 + 160) - 160 + 80 + 100 + 180)
    const importer = (1000 * perIssue) / 1e11
    expect(importer).toBeGreaterThan(1.68)
    expect(c.bucket.recordsBoundDash).toBeGreaterThanOrEqual(importer)
    expect(Number(firstRunCap(c.bucket, true))).toBeGreaterThan(importer + c.bucket.codeTotal)
  })

  it('suggests twice the cap, from the 0.5 default up to the 10 DASH a key can hold', () => {
    expect(suggestedKeyBudget('0.1')).toBe('0.5')
    expect(suggestedKeyBudget('0.54')).toBe('1.1')
    expect(suggestedKeyBudget('172.77')).toBe('10')
  })
})

describe('formatDashAmount', () => {
  it('keeps two significant figures below 1 and drops noise above', () => {
    expect(formatDashAmount(0.0055)).toBe('0.0055')
    expect(formatDashAmount(0.358)).toBe('0.36')
    expect(formatDashAmount(1.25)).toBe('1.25')
    expect(formatDashAmount(12.04)).toBe('12')
    expect(formatDashAmount(127.9)).toBe('128')
    expect(formatDashAmount(0)).toBe('0')
  })
})

/** A fake GitHub: `routes` maps a URL test to [body, Link header]. */
function github(routes: [RegExp, unknown, string?][]): { fetch: typeof fetch; urls: string[] } {
  const urls: string[] = []
  const f = (async (url: string) => {
    urls.push(url)
    const hit = routes.find(([re]) => re.test(url))
    if (!hit) return new Response('{}', { status: 404 })
    return new Response(JSON.stringify(hit[1]), { status: 200, headers: hit[2] ? { link: hit[2] } : {} })
  }) as unknown as typeof fetch
  return { fetch: f, urls }
}
const last = (n: number): string => `<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?per_page=1&page=${n}>; rel="last"`
const comment = (at: string) => ({ created_at: at, body: 'x'.repeat(10) })

describe('reading the counts from GitHub', () => {
  it('reads Link: rel="last"', () => {
    expect(lastPage(last(42))).toBe(42)
    expect(lastPage('<https://api.github.com/x?page=2>; rel="next"')).toBeNull()
    expect(lastPage(null)).toBeNull()
  })

  it('counts each list from one page, and the issues from one search', async () => {
    const { fetch, urls } = github([
      [/search\/issues/, { total_count: 30, items: [{ body: 'abcd', labels: [{}, {}] }, { body: '', labels: [] }] }],
      [/\/pulls\?state=all/, [{}], last(12)],
      [/\/pulls\?state=open/, [{}], last(2)],
      [/\/issues\/comments/, [comment('2020-01-01T00:00:00Z')], undefined],
      [/\/pulls\/comments/, [{ body: 'ab' }, { body: 'abcd' }], undefined],
      [/\/branches/, [{}], last(3)],
      [/\/tags/, [{}], last(5)],
      [/\/releases\?per_page=1$/, [{}], last(2)],
      [/\/releases\?per_page=100$/, [{ body: 'n'.repeat(6000), assets: [] }, { body: 'ab', assets: [{ name: 'x.tgz' }] }]],
    ])
    const a = await readGithubActivity({ owner: 'o', name: 'r', openIssues: 4 }, fetch)
    expect(a).toMatchObject({ openPrs: 2, releases: 2, issues: 18, prs: 12, open: 4, comments: 1, reviewComments: 2, reviews: 2, labelsPerItem: 1, branches: 3, tags: 5 })
    // Notes are priced up to the field (5,120 B), plus the asset list and 60 B of tag and name.
    expect(a.releaseText).toEqual({ bytes: (5120 + 2 + 60 + 2 + 60 + JSON.stringify([{ name: 'x.tgz' }]).length) / 2, longShare: 0.5 })
    expect(a.bodies).toEqual({ item: 2, title: 0, comment: 10, reviewComment: 3 })
    expect(urls).toHaveLength(9)
    expect(urls.every((u) => !u.endsWith('/repos/o/r'))).toBe(true)
  })

  it('counts comments past 30,000 in windows of 30,000', async () => {
    const page = (n: number, at: string) => Array.from({ length: n }, () => comment(at))
    const { fetch, urls } = github([
      [/since=2021/, page(40, '2022-01-01T00:00:00Z')],
      [/since=2019/, page(100, '2021-06-01T00:00:00Z')],
      [/page=300/, page(100, '2019-03-01T00:00:00Z')],
    ])
    const counted = await countComments('https://api.github.com/repos/o/r', fetch)
    expect(counted).toEqual({ count: 30_000 + 30_000 + 29_940, atLeast: false })
    expect(urls[1]).toContain(`since=${encodeURIComponent('2019-03-01T00:00:00Z')}`)
  })

  it('counts the last window from its first page when it ends on a page boundary', async () => {
    const { fetch } = github([
      [/page=300&since=/, []],
      [/since=.*per_page=100$/, [comment('2025-01-01T00:00:00Z')], last(7)],
      [/page=300/, Array.from({ length: 100 }, () => comment('2024-01-01T00:00:00Z'))],
    ])
    expect(await countComments('https://api.github.com/repos/o/r', fetch)).toEqual({ count: 30_000 + 700, atLeast: false })
  })
})

describe('githubActivity', () => {
  afterEach(() => vi.unstubAllGlobals())

  function storage(seed: Record<string, string> = {}): Map<string, string> {
    const m = new Map(Object.entries(seed))
    vi.stubGlobal('localStorage', { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) })
    return m
  }

  it('answers from a day-old count kept in this browser without asking GitHub', async () => {
    storage({ 'forge.mirror.activity.v5:keep/me': JSON.stringify({ at: Date.now() - 60_000, activity: BITCOIN }) })
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    expect(await githubActivity({ owner: 'Keep', name: 'Me' })).toEqual(BITCOIN)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('ignores a kept count of another shape, and reads again after a failure', async () => {
    const kept = storage({ 'forge.mirror.activity.v5:old/shape': JSON.stringify({ at: Date.now(), activity: { issues: 1 } }) })
    const fetch = vi.fn(async () => new Response('{}', { status: 500 }))
    vi.stubGlobal('fetch', fetch)
    await expect(githubActivity({ owner: 'old', name: 'shape' })).rejects.toThrow('GitHub answered 500')
    const calls = fetch.mock.calls.length
    await expect(githubActivity({ owner: 'old', name: 'shape' })).rejects.toThrow()
    expect(fetch.mock.calls.length).toBeGreaterThan(calls)
    expect(JSON.parse(kept.get('forge.mirror.activity.v5:old/shape')!).activity).toEqual({ issues: 1 })
  })

  it('does not keep a partial comment count, so the next visit counts again', async () => {
    const kept = storage()
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(url.includes('/search/') ? '{"total_count":0,"items":[]}' : '[]', {
      status: 200,
      headers: { 'x-ratelimit-remaining': String(KEEP_FOR_WIZARD), ...(url.includes('/issues/comments') ? { link: '<https://api.github.com/x?per_page=100&page=300>; rel="last"' } : {}) },
    })))
    const a = await githubActivity({ owner: 'partial', name: 'count', openIssues: 0 })
    expect(a.commentsAtLeast).toBe(true)
    expect(kept.size).toBe(0)
    // Nor reused in this tab: the next lookup asks GitHub again.
    const asked = (globalThis.fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length
    await githubActivity({ owner: 'partial', name: 'count', openIssues: 0 })
    expect((globalThis.fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBeGreaterThan(asked)
  })

  it('keeps working when this browser has no storage', async () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') } })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })))
    await expect(githubActivity({ owner: 'no', name: 'storage' })).resolves.toMatchObject({ prs: 0, comments: 0 })
  })
})

describe('the open count for progress saved before it was read', () => {
  it('asks the search instead of pricing every issue as closed', async () => {
    const urls: string[] = []
    const fetch = (async (url: string) => {
      urls.push(url)
      return new Response(url.includes('is%3Aopen') ? '{"total_count":7,"items":[]}' : url.includes('/search/') ? '{"total_count":9,"items":[]}' : '[]', { status: 200 })
    }) as unknown as typeof globalThis.fetch
    const a = await readGithubActivity({ owner: 'o', name: 'r' }, fetch)
    expect(a.open).toBe(7)
    expect(urls.filter((u) => u.includes('is%3Aopen'))).toHaveLength(1)
  })
})

describe('the comment windows and the anonymous limit', () => {
  it('skips the windows when the wizard would run short of anonymous lookups, and says "at least"', async () => {
    const urls: string[] = []
    const fetch = (async (url: string) => {
      urls.push(url)
      const capped = url.includes('/issues/comments')
      return new Response(JSON.stringify([]), { status: 200, headers: { 'x-ratelimit-remaining': String(KEEP_FOR_WIZARD), ...(capped ? { link: last(300).replace('per_page=1', 'per_page=100') } : {}) } })
    }) as unknown as typeof globalThis.fetch
    const a = await readGithubActivity({ owner: 'o', name: 'r' }, fetch)
    expect(a.comments).toBe(30_000)
    expect(a.commentsAtLeast).toBe(true)
    expect(urls.filter((u) => u.includes('page=300'))).toHaveLength(0)
  })
})
