import { describe, expect, it } from 'vitest'

import {
  countComments,
  estimateMirrorCost,
  firstRunCap,
  formatDashAmount,
  lastPage,
  readGithubActivity,
  suggestedKeyBudget,
  type GithubActivity,
} from './cost'
import { ACTION_COST_CAP } from './wizard'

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
  bodies: { item: 1981, comment: 840, reviewComment: 392 },
}
const BITCOIN_KIB = 334_970

describe('estimateMirrorCost', () => {
  it('prices bitcoin/bitcoin: code off Platform is cheap, on Platform is not, and the records dwarf both', () => {
    const c = estimateMirrorCost(BITCOIN_KIB, BITCOIN)
    expect(c.bucket.codeTotal).toBeCloseTo(0.358, 2)
    expect(c.platform.codeTotal).toBeGreaterThan(125)
    expect(c.platform.codeTotal).toBeLessThan(130)
    expect(c.bucket.recordsDash).toBeGreaterThan(450)
    expect(c.bucket.recordsDash).toBeLessThan(520)
    expect(c.platform.recordsDash).toBe(c.bucket.recordsDash)
    expect(c.bucket.fullTotal).toBeCloseTo(c.bucket.codeTotal + c.bucket.recordsDash)
    expect(c.bucket.records.map((l) => l.key)).toEqual(['issues', 'prs', 'comments', 'reviewComments', 'reviews', 'transitions', 'labels'])
    expect(c.bucket.records.find((l) => l.key === 'transitions')?.count).toBe(9119 + 26021 - 882)
    expect(c.bucket.firstUpload.find((l) => l.key === 'refs')?.count).toBe(383)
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
    expect(firstRunCap(big.bucket, false)).toBe('0.54')
    expect(Number(firstRunCap(big.platform, false))).toBeGreaterThan(big.platform.codeTotal * 1.3)
    expect(Number(firstRunCap(big.bucket, true))).toBeGreaterThan(big.bucket.recordsDash * 2)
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
      [/\/issues\/comments/, [comment('2020-01-01T00:00:00Z')], undefined],
      [/\/pulls\/comments/, [{ body: 'ab' }, { body: 'abcd' }], undefined],
      [/\/branches/, [{}], last(3)],
      [/\/tags/, [{}], last(5)],
      [/\/releases/, [], undefined],
    ])
    const a = await readGithubActivity({ owner: 'o', name: 'r', openIssues: 4 }, fetch)
    expect(a).toMatchObject({ issues: 18, prs: 12, open: 4, comments: 1, reviewComments: 2, reviews: 2, labelsPerItem: 1, branches: 3, tags: 5, releases: 0 })
    expect(a.bodies).toEqual({ item: 2, comment: 10, reviewComment: 3 })
    expect(urls).toHaveLength(7)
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
