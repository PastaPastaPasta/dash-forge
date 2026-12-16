/**
 * RC2 S2/S3 in the inbox: the reviews on my PRs are one feed where forge-collab has
 * `review.toAuthor` (`patchId.$ownerId`, `$createdAt`), and the PRs I reviewed are followed on
 * every device where it has `review.author` (QW2-009). Without them, the per-thread reads stay.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { beforeEach, describe, expect, it } from 'vitest'

import { idbGet, idbPut, resetMemoryStores } from '../idb'
import { resetContractShapes } from '../repo/contract-shape'
import type { DocumentQuery } from '../sdk'
import {
  computeSubscriptions,
  DEFAULT_PREFS,
  feedKey,
  feedQuery,
  loadItems,
  NO_REVIEW_INDEXES,
  planFeeds,
  pollOnce,
  reviewIndexes,
  MAX_STALE_CURSORS,
  STALE_CURSOR_MS,
  staleThreadCursors,
  toItems,
  withReviewedThreads,
  type Feed,
  type Subscriptions,
  type ThreadSub,
} from './inbox'

const ME = 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr'
const OTHER = '7Ej2YTftCL23mVwvhviak8ZJMmpqcsVj7CU5KPxzyy4h'
const REPO_ID = '8H5JaQm8Z765UunuttoUuVsVMCmDoy2EBKgmGKYpdB2z'
const REPO = { id: REPO_ID, ownerId: OTHER, name: 'demo', private: false }
const PR_ID = 'Ad88NKGHimxUgGHrTGpBJjKpnzrQe8Zh4V5q13mRh85h'
const OLD_PR_ID = 'EJ6Nm8S4w2PnnqS4Zt1FDwMh4CjTKN2SkCgSvw4hLJWv'
const FORGE = { core: 'CORE', collab: 'COLLAB', community: 'COMMUNITY', group: 'GROUP' }

const myPr = (over: Partial<ThreadSub> = {}): ThreadSub => ({ id: PR_ID, kind: 'pull', number: 2, title: 'Fix', repo: REPO, reason: 'author', since: 200, ...over })
const subsWith = (threads: ThreadSub[], reviewIndexes?: Subscriptions['reviewIndexes']): Subscriptions => ({
  at: 1000,
  repos: [],
  threads,
  droppedRepos: 0,
  droppedThreads: 0,
  ...(reviewIndexes ? { reviewIndexes } : {}),
})

beforeEach(() => {
  resetMemoryStores()
  resetContractShapes()
})

/**
 * A chain of documents answering `==`, `in` and the range where clauses, with the registered
 * forge-collab's `review` indexes (`indexes`; null: the contract cannot be read). Every query is
 * recorded.
 */
function chainSdk(docs: readonly Record<string, unknown>[], indexes: readonly string[] | null = ['patch']): EvoSDK & { queries: DocumentQuery[] } {
  const holds = (d: Record<string, unknown>, [f, op, v]: readonly unknown[]): boolean => {
    const x = d[f as string]
    if (op === 'in') return (v as unknown[]).includes(x)
    if (op === '==') return x === v
    const n = v as number
    return op === '>' ? (x as number) > n : op === '>=' ? (x as number) >= n : op === '<' ? (x as number) < n : (x as number) <= n
  }
  const queries: DocumentQuery[] = []
  return {
    queries,
    contracts: {
      fetch: async (id: string) => {
        if (indexes === null) throw new Error('unreachable')
        return id === FORGE.collab ? { schemas: { review: { properties: {}, indices: indexes.map((name) => ({ name })) } } } : { schemas: {} }
      },
    },
    documents: {
      query: async (q: DocumentQuery) => {
        queries.push(q)
        const rows = docs.filter((d) => d['type'] === q.documentTypeName && (q.where ?? []).every((w) => holds(d, w)))
        return new Map(rows.slice(0, q.limit ?? 100).map((d) => [String(d['$id']), d]))
      },
    },
  } as unknown as EvoSDK & { queries: DocumentQuery[] }
}

const isReviewQuery = (q: DocumentQuery): boolean => q.documentTypeName === 'review'

describe('reviewIndexes', () => {
  it('reads S2 and S3 off the registered forge-collab', async () => {
    expect(await reviewIndexes(chainSdk([], ['patch', 'verdicts', 'toAuthor', 'author']), FORGE)).toEqual({ toAuthor: true, author: true })
    resetContractShapes()
    expect(await reviewIndexes(chainSdk([], ['patch', 'verdicts', 'author']), FORGE)).toEqual({ toAuthor: false, author: true })
  })

  it('says so when the contract cannot be read', async () => {
    expect(await reviewIndexes(chainSdk([], null), FORGE)).toBeNull()
  })
})

describe('planFeeds with S2', () => {
  const comment: ThreadSub = { ...myPr({ id: 'C', reason: 'commented' }) }

  it('reads the reviews on my PRs as one feed, past the thread cap', () => {
    const feeds = planFeeds(subsWith([myPr(), comment], { toAuthor: true, author: false }), DEFAULT_PREFS, ME)
    expect(feeds.map(feedKey)).not.toContain(`reviews:${PR_ID}`)
    // A PR I only commented on keeps its own review feed: the S2 feed reads only mine.
    expect(feeds.map(feedKey)).toContain('reviews:C')
    const mine = feeds.find((f) => f.kind === 'myReviews')
    expect(mine).toMatchObject({ kind: 'myReviews', owner: ME })
    expect(mine && mine.kind === 'myReviews' ? mine.threads.map((t) => t.id) : []).toEqual([PR_ID, 'C'])
  })

  it('keeps one feed per PR I opened without S2 (or without my id)', () => {
    for (const feeds of [
      planFeeds(subsWith([myPr()], NO_REVIEW_INDEXES), DEFAULT_PREFS, ME),
      planFeeds(subsWith([myPr()]), DEFAULT_PREFS, ME),
      planFeeds(subsWith([myPr()], { toAuthor: true, author: true }), DEFAULT_PREFS),
    ]) {
      expect(feeds.map(feedKey)).toContain(`reviews:${PR_ID}`)
      expect(feeds.some((f) => f.kind === 'myReviews')).toBe(false)
    }
  })

  it('queries the derived property with ==, so a cursor can page it', () => {
    const f: Feed = { kind: 'myReviews', owner: ME, threads: [] }
    const q = feedQuery(FORGE, f, { at: 500, afterId: 'r9' })
    expect(q).toMatchObject({
      dataContractId: 'COLLAB',
      documentTypeName: 'review',
      where: [
        ['patchId.$ownerId', '==', ME],
        ['$createdAt', '>=', 500],
      ],
      orderBy: [['$createdAt', 'asc']],
      startAfter: 'r9',
    })
  })
})

describe('the S2 feed', () => {
  const review = (id: string, patchId: string, at: number, owner = OTHER): Record<string, unknown> => ({
    type: 'review',
    $id: id,
    $ownerId: owner,
    $createdAt: at,
    patchId,
    'patchId.$ownerId': ME,
    verdict: 1,
  })

  it('names the reviews on PRs it knows, never my own, and leaves the others to be resolved', () => {
    const f: Feed = { kind: 'myReviews', owner: ME, threads: [myPr()] }
    const items = toItems(f, [review('v1', PR_ID, 900), review('v2', OLD_PR_ID, 901), review('v3', PR_ID, 902, ME)] as never, ME)
    // On a PR I opened: filed under it even past the thread cap, where no subscription says so.
    expect(items.map((i) => [i.id, i.what, i.target?.number, i.reason])).toEqual([['v1', 'approved', 2, 'author']])
  })

  it('reads a PR past the thread cap, and its repo, only when a review names it', async () => {
    const sdk = chainSdk([
      { type: 'patch', $id: OLD_PR_ID, $ownerId: ME, $createdAt: 50, repoId: 'R2', number: 7, title: 'Old' },
      { type: 'repo', $id: 'R2', $ownerId: ME, $createdAt: 1, name: 'mine', visibility: 'public' },
    ])
    const f = { kind: 'myReviews', owner: ME, threads: [myPr()] } as const
    expect(await withReviewedThreads(sdk, FORGE, f, [review('v1', PR_ID, 900)] as never)).toBe(f)
    expect(sdk.queries).toHaveLength(0)
    const wider = await withReviewedThreads(sdk, FORGE, f, [review('v2', OLD_PR_ID, 901)] as never)
    expect(wider.threads.map((t) => [t.id, t.number, t.repo.name])).toEqual([
      [PR_ID, 2, 'demo'],
      [OLD_PR_ID, 7, 'mine'],
    ])
  })

  it('a poll stores the reviews on every PR I opened from one query, then pages on', async () => {
    await idbPut('inbox', `devnet:${ME}:subs`, subsWith([myPr()], { toAuthor: true, author: false }))
    const sdk = chainSdk([
      review('v1', PR_ID, 1500),
      review('v2', OLD_PR_ID, 1600),
      { type: 'patch', $id: OLD_PR_ID, $ownerId: ME, $createdAt: 50, repoId: REPO_ID, number: 7, title: 'Old' },
    ])
    const r = await pollOnce(sdk, 'devnet', FORGE, ME, { now: 2000 })
    expect(r.failed).toBe(0)
    expect(sdk.queries.filter(isReviewQuery)).toEqual([expect.objectContaining({ limit: 100 })])
    expect((await loadItems('devnet', ME)).map((i) => [i.id, i.target?.number]).sort()).toEqual([
      ['v1', 2],
      ['v2', 7],
    ])
    expect(await idbGet('inbox', `devnet:${ME}:cursor:myReviews`)).toEqual({ at: 1600 })
  })

  it('starts where the per-PR feeds an earlier build read had got to', async () => {
    await idbPut('inbox', `devnet:${ME}:subs`, subsWith([myPr()], { toAuthor: true, author: false }))
    await idbPut('inbox', `devnet:${ME}:cursor:reviews:${PR_ID}`, { at: 1550 })
    await idbPut('inbox', `devnet:${ME}:cursor:reviews:${OLD_PR_ID}`, { at: 1700 })
    const sdk = chainSdk([review('v1', PR_ID, 1500), review('v2', PR_ID, 1600)])
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 2000 })
    // v1 was within what #2's own feed read: not stored again (a pruned one stays gone).
    expect((await loadItems('devnet', ME)).map((i) => i.id)).toEqual(['v2'])
    // A cursor of a PR of mine goes once the S2 feed is past it (1600 > 1550); OLD_PR_ID's (1700)
    // is not past yet.
    expect(await idbGet('inbox', `devnet:${ME}:cursor:reviews:${PR_ID}`)).toBeUndefined()
    expect(await idbGet('inbox', `devnet:${ME}:cursor:reviews:${OLD_PR_ID}`)).toEqual({ at: 1700 })
    const later = chainSdk([review('v1', PR_ID, 1500), review('v2', PR_ID, 1600), review('v3', PR_ID, 1800)])
    await pollOnce(later, 'devnet', FORGE, ME, { now: 3000 })
    expect((await loadItems('devnet', ME)).map((i) => i.id).sort()).toEqual(['v2', 'v3'])
    expect(await idbGet('inbox', `devnet:${ME}:cursor:reviews:${PR_ID}`)).toBeUndefined()
    // A PR the S2 page never named is not known to be mine: its cursor waits to age out.
    expect(await idbGet('inbox', `devnet:${ME}:cursor:reviews:${OLD_PR_ID}`)).toEqual({ at: 1700 })
  })
})

describe('the switch from per-PR review feeds', () => {
  const review = (id: string, at: number): Record<string, unknown> => ({ type: 'review', $id: id, $ownerId: OTHER, $createdAt: at, patchId: PR_ID, 'patchId.$ownerId': ME, verdict: 3 })

  it("counts an old cursor's last block as unread when it stopped inside it", async () => {
    await idbPut('inbox', `devnet:${ME}:subs`, subsWith([myPr()], { toAuthor: true, author: false }))
    // #2's feed read part of the reviews at 1500 (up to v1) and none after.
    await idbPut('inbox', `devnet:${ME}:cursor:reviews:${PR_ID}`, { at: 1500, afterId: 'v1' })
    await pollOnce(chainSdk([review('v0', 1400), review('v1', 1500), review('v2', 1500)]), 'devnet', FORGE, ME, { now: 2000 })
    // v0 was read; the block at 1500 is stored again rather than risk losing v2.
    expect((await loadItems('devnet', ME)).map((i) => i.id).sort()).toEqual(['v1', 'v2'])
    // The feed ended at 1500 on a short page (no afterId): past the old cursor's block, so it goes.
    expect(await idbGet('inbox', `devnet:${ME}:cursor:reviews:${PR_ID}`)).toBeUndefined()
  })
})

describe('computeSubscriptions with S3 (QW2-009)', () => {
  const docs = [
    { type: 'repo', $id: REPO_ID, $ownerId: OTHER, $createdAt: 1, name: 'demo' },
    { type: 'patch', $id: PR_ID, $ownerId: OTHER, $createdAt: 200, repoId: REPO_ID, number: 2, title: 'Fix' },
    // My review of #2, made on another device: this browser has no record of it.
    { type: 'review', $id: 'v1', $ownerId: ME, $createdAt: 3000, patchId: PR_ID, verdict: 1 },
  ]

  it('follows the PRs I reviewed on any device', async () => {
    const sdk = chainSdk(docs, ['patch', 'author'])
    const subs = await computeSubscriptions(sdk, 'devnet', FORGE, ME, DEFAULT_PREFS, 10_000)
    expect(subs.threads).toEqual([expect.objectContaining({ id: PR_ID, kind: 'pull', reason: 'reviewed', since: 2999 })])
    expect(subs.reviewIndexes).toEqual({ toAuthor: false, author: true })
    expect(subs.incomplete ?? []).toEqual([])
  })

  it('keeps the last known indexes when the contract cannot be read, and says so', async () => {
    const sdk = chainSdk(docs, null)
    const subs = await computeSubscriptions(sdk, 'devnet', FORGE, ME, DEFAULT_PREFS, 10_000, { toAuthor: true, author: true })
    expect(subs.reviewIndexes).toEqual({ toAuthor: true, author: true })
    expect(subs.threads).toEqual([expect.objectContaining({ id: PR_ID, reason: 'reviewed' })])
    expect(subs.incomplete).toEqual([expect.stringContaining('review indexes')])
  })

  it("recomputes subscriptions made against another deployment's forge-collab", async () => {
    await idbPut('inbox', `devnet:${ME}:subs`, { ...subsWith([], { toAuthor: true, author: true }), at: 9_000, collab: 'OLD-COLLAB' })
    const sdk = chainSdk(docs, ['patch'])
    const r = await pollOnce(sdk, 'devnet', FORGE, ME, { now: 10_000 })
    expect(r.subs).toMatchObject({ collab: 'COLLAB', reviewIndexes: NO_REVIEW_INDEXES })
  })

  it('without S3 reads no reviews by author (Drive would refuse), and keeps the browser record', async () => {
    const sdk = chainSdk(docs, ['patch'])
    const subs = await computeSubscriptions(sdk, 'devnet', FORGE, ME, DEFAULT_PREFS, 10_000)
    expect(sdk.queries.some(isReviewQuery)).toBe(false)
    expect(subs.threads).toEqual([])
    expect(subs.reviewIndexes).toEqual(NO_REVIEW_INDEXES)
  })
})

describe('reviews on PRs I follow but did not open (wave 21)', () => {
  const WATCHED_ID = 'Bq5yLx3kzN2VYn8uEj1QJb7aSpP6HcT4wRfDmZ9oGeKt'
  const watched = myPr({ id: WATCHED_ID, number: 9, reason: 'watching', reasons: ['watching'], author: OTHER, since: 100 })
  const mention = (id: string, at: number): Record<string, unknown> => ({ type: 'review', $id: id, $ownerId: OTHER, $createdAt: at, patchId: WATCHED_ID, verdict: 3, body: `@${ME} can you look?` })

  it('a review that mentions me on a watched PR is a mention', () => {
    expect(toItems({ kind: 'reviews', thread: watched }, [mention('m1', 500)] as never, ME)).toEqual([
      expect.objectContaining({ id: 'm1', kind: 'review', reason: 'mention', target: { kind: 'pull', number: 9, title: 'Fix' } }),
    ])
  })

  it("a poll with S2 reads the watched PR's own review feed and never takes its cursor over", async () => {
    await idbPut('inbox', `devnet:${ME}:subs`, subsWith([myPr(), myPr({ id: WATCHED_ID, number: 9, reason: 'commented', author: OTHER, since: 100 })], { toAuthor: true, author: false }))
    await idbPut('inbox', `devnet:${ME}:seen`, { [`reviews:${WATCHED_ID}`]: 100 })
    const sdk = chainSdk([mention('m1', 1500)])
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 2000 })
    expect((await loadItems('devnet', ME)).map((i) => [i.id, i.reason])).toEqual([['m1', 'mention']])
    expect(await idbGet('inbox', `devnet:${ME}:cursor:reviews:${WATCHED_ID}`)).toEqual({ at: 1500 })
    await pollOnce(chainSdk([mention('m1', 1500)]), 'devnet', FORGE, ME, { now: 3000 })
    expect(await idbGet('inbox', `devnet:${ME}:cursor:reviews:${WATCHED_ID}`)).toEqual({ at: 1500 })
  })
})

describe('thread cursor pruning (wave 21)', () => {
  const now = 100 * STALE_CURSOR_MS
  const DAY = 24 * 60 * 60_000

  it('counts idle time from when a cursor stopped being followed, not from its last document', () => {
    const cursors = new Map([
      ['comments:live', { at: 1 }],
      ['comments:quiet', { at: 1 }],
      ['comments:long-idle', { at: 1 }],
    ])
    const r = staleThreadCursors(cursors, new Set(['comments:live']), { 'comments:long-idle': now - STALE_CURSOR_MS, 'comments:live': 5 }, now)
    expect(r.drop).toEqual(['comments:long-idle'])
    // A cursor just unplanned starts its idle time now; a planned one leaves the record.
    expect(r.idle).toEqual({ 'comments:quiet': now })
  })

  it('past MAX_STALE_CURSORS drops the longest idle, never one idle under a week', () => {
    const n = MAX_STALE_CURSORS + 3
    const cursors = new Map(Array.from({ length: n }, (_, i) => [`comments:t${i}`, { at: 1 }] as const))
    const idle = Object.fromEntries(Array.from({ length: n }, (_, i) => [`comments:t${i}`, i < n - 1 ? now - i : now - 8 * DAY]))
    expect(staleThreadCursors(cursors, new Set(), idle, now).drop).toEqual([`comments:t${n - 1}`])
  })

  it('keeps what `keep` names however long idle', () => {
    const cursors = new Map([['reviews:x', { at: 5 }]])
    expect(staleThreadCursors(cursors, new Set(), { 'reviews:x': 0 }, now, () => true).drop).toEqual([])
  })

  it('a poll deletes a cursor idle 30 days and keeps the followed and recently idle ones', async () => {
    const t = 10 * STALE_CURSOR_MS
    await idbPut('inbox', `devnet:${ME}:subs`, { ...subsWith([myPr({ reason: 'commented' })]), at: t })
    await idbPut('inbox', `devnet:${ME}:cursor:comments:${PR_ID}`, { at: 1 })
    await idbPut('inbox', `devnet:${ME}:cursor:comments:${OLD_PR_ID}`, { at: 1 })
    await idbPut('inbox', `devnet:${ME}:cursor:comments:QUIET`, { at: 1 })
    await idbPut('inbox', `devnet:${ME}:idleCursors`, { [`comments:${OLD_PR_ID}`]: t - STALE_CURSOR_MS })
    await pollOnce(chainSdk([]), 'devnet', FORGE, ME, { now: t + 1 })
    expect(await idbGet('inbox', `devnet:${ME}:cursor:comments:${PR_ID}`)).toBeDefined()
    expect(await idbGet('inbox', `devnet:${ME}:cursor:comments:${OLD_PR_ID}`)).toBeUndefined()
    expect(await idbGet('inbox', `devnet:${ME}:cursor:comments:QUIET`)).toEqual({ at: 1 })
    expect(await idbGet('inbox', `devnet:${ME}:idleCursors`)).toEqual({ 'comments:QUIET': t + 1 })
  })

  it('prunes nothing against an incomplete subscription set', async () => {
    const t = 10 * STALE_CURSOR_MS
    await idbPut('inbox', `devnet:${ME}:subs`, { ...subsWith([]), at: t, incomplete: ['comments you wrote'] })
    await idbPut('inbox', `devnet:${ME}:cursor:comments:${OLD_PR_ID}`, { at: 1 })
    await idbPut('inbox', `devnet:${ME}:idleCursors`, { [`comments:${OLD_PR_ID}`]: 0 })
    await pollOnce(chainSdk([]), 'devnet', FORGE, ME, { now: t + 1 })
    expect(await idbGet('inbox', `devnet:${ME}:cursor:comments:${OLD_PR_ID}`)).toEqual({ at: 1 })
  })

  it("with S2, a watched PR's review cursor survives being unplanned and is never taken over", async () => {
    const W = 'Bq5yLx3kzN2VYn8uEj1QJb7aSpP6HcT4wRfDmZ9oGeKt'
    await idbPut('inbox', `devnet:${ME}:subs`, subsWith([myPr()], { toAuthor: true, author: false }))
    await idbPut('inbox', `devnet:${ME}:cursor:reviews:${W}`, { at: 1400 })
    const mine = { type: 'review', $id: 'v9', $ownerId: OTHER, $createdAt: 1600, patchId: PR_ID, 'patchId.$ownerId': ME, verdict: 1 }
    await pollOnce(chainSdk([mine]), 'devnet', FORGE, ME, { now: 2000 })
    expect(await idbGet('inbox', `devnet:${ME}:cursor:myReviews`)).toEqual({ at: 1600 })
    expect(await idbGet('inbox', `devnet:${ME}:cursor:reviews:${W}`)).toEqual({ at: 1400 })
  })

  it('with S2, an idle review cursor stays until the S2 feed has caught up since it went idle', async () => {
    const t = 10 * STALE_CURSOR_MS
    await idbPut('inbox', `devnet:${ME}:subs`, { ...subsWith([myPr()], { toAuthor: true, author: false }), at: t })
    await idbPut('inbox', `devnet:${ME}:cursor:reviews:${OLD_PR_ID}`, { at: t - 5 })
    await idbPut('inbox', `devnet:${ME}:idleCursors`, { [`reviews:${OLD_PR_ID}`]: 0 })
    await idbPut('inbox', `devnet:${ME}:cursor:myReviews`, { at: t - 10 })
    // The S2 read fails: it has not caught up, so the old cursor still says what was read.
    const failing = chainSdk([])
    const docs = failing.documents as unknown as { query: (q: DocumentQuery) => Promise<unknown> }
    const query = docs.query
    docs.query = async (q) => {
      if (isReviewQuery(q)) throw new Error('unreachable')
      return query(q)
    }
    await pollOnce(failing, 'devnet', FORGE, ME, { now: t + 1 })
    expect(await idbGet('inbox', `devnet:${ME}:cursor:reviews:${OLD_PR_ID}`)).toEqual({ at: t - 5 })
    // Caught up only before the cursor went idle: that read may predate what the cursor read.
    await idbPut('inbox', `devnet:${ME}:idleCursors`, { [`reviews:${OLD_PR_ID}`]: 10 })
    await idbPut('inbox', `devnet:${ME}:s2CaughtUp`, 9)
    await pollOnce(failing, 'devnet', FORGE, ME, { now: t + 1 })
    expect(await idbGet('inbox', `devnet:${ME}:cursor:reviews:${OLD_PR_ID}`)).toEqual({ at: t - 5 })
    // It reads a short page (caught up, though its cursor never moves): the cursor goes.
    await pollOnce(chainSdk([]), 'devnet', FORGE, ME, { now: t + 2 })
    expect(await idbGet('inbox', `devnet:${ME}:cursor:myReviews`)).toEqual({ at: t - 10 })
    expect(await idbGet('inbox', `devnet:${ME}:cursor:reviews:${OLD_PR_ID}`)).toBeUndefined()
    expect(await idbGet('inbox', `devnet:${ME}:idleCursors`)).toEqual({})
  })
})
