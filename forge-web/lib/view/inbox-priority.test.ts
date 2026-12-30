/**
 * W25: new issues and PRs in my repos (and the reviews on my PRs) are read every poll, the other
 * feeds in turn, so a contributor's new issue reaches the maintainer's open tab within a minute
 * however many threads they follow; Check now reads every feed before it reports done.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

interface Q {
  readonly documentTypeName: string
  readonly where: readonly (readonly unknown[])[]
}
let docs: Record<string, unknown>[] = []
const reads: string[] = []

vi.mock('../sdk', async (orig) => ({
  ...(await orig<typeof import('../sdk')>()),
  queryDocumentsWithProof: vi.fn(async (_sdk: unknown, q: Q) => {
    const key = q.where.find((w) => w[0] === 'repoId' || w[0] === 'targetId' || w[0] === 'patchId')
    reads.push(`${q.documentTypeName}:${String(key?.[2])}`)
    const after = q.where.find((w) => w[0] === '$createdAt')
    const holds = (d: Record<string, unknown>): boolean =>
      d['type'] === q.documentTypeName && (key === undefined || d[key[0] as string] === key[2]) && (after === undefined || (d['$createdAt'] as number) > (after[2] as number))
    return { documents: docs.filter(holds) }
  }),
}))
vi.mock('../repo/contract-shape', async (orig) => ({
  ...(await orig<typeof import('../repo/contract-shape')>()),
  contractHasProperty: vi.fn(async () => true),
}))

import { base58Encode } from '../auth/base58'
import { idbPut, resetMemoryStores } from '../idb'
import {
  DEFAULT_PREFS,
  FULL_CHECK_MAX,
  MIN_ROTATION,
  PRIORITY_REPOS,
  ROUND_BUDGET,
  feedKey,
  feedsNote,
  loadItems,
  planFeeds,
  planRound,
  pollOnce,
  rotationBudget,
  ACTIVE_THREAD_MS,
  PRIORITY_THREADS,
  splitPriority,
  threadKeyOf,
  type InboxItem,
  type RepoSub,
  type Subscriptions,
  type ThreadSub,
} from './inbox'

const id = (b: number): string => base58Encode(new Uint8Array(32).fill(b))
const FORGE = { core: 'CORE', collab: 'COLLAB', community: 'COLLAB', group: 'GROUP' }
const ME = id(0x31)
const CONTRIB = id(0x32)
const repo = (b: number, name = `r${b}`) => ({ id: id(b), ownerId: ME, name, private: true })
const MINE = repo(0x11, 'mine')
const ELSEWHERE = { ...repo(0x12, 'elsewhere'), ownerId: CONTRIB }
const sdk = {} as unknown as EvoSDK
const MIN = 60_000

const thread = (n: number): ThreadSub => ({ id: id(0x40 + n), kind: 'issue', number: n, title: `t${n}`, repo: ELSEWHERE, reason: 'commented', since: 1 })
const subs = (repos: RepoSub[], threads: ThreadSub[] = [], over: Partial<Subscriptions> = {}): Subscriptions => ({ at: 0, repos, threads, droppedRepos: 0, droppedThreads: 0, collab: FORGE.collab, ...over })
const newItem = (r: ReturnType<typeof repo>, at: number): InboxItem => ({ id: `i${at}`, kind: 'issue', repo: r, target: { kind: 'issue', number: 1, title: 'x' }, what: 'opened an issue', actor: CONTRIB, at, read: false })

beforeEach(() => {
  resetMemoryStores()
  docs = []
  reads.length = 0
})

describe('splitPriority', () => {
  it('reads the new issues and PRs of my repos and the reviews on my PRs every poll, nothing else', () => {
    const s = subs([{ repo: MINE, reason: 'owner' }, { repo: repo(0x13), reason: 'starred' }, { repo: repo(0x14), reason: 'watched' }], [thread(1)], { reviewIndexes: { toAuthor: true, author: false } })
    const feeds = planFeeds(s, { stars: true, pushes: false }, ME)
    const { first, rest } = splitPriority(feeds, s, [])
    expect(first.map(feedKey)).toEqual(['myReviews', `new:issue:${MINE.id}`, `new:patch:${MINE.id}`])
    expect(rest.map(feedKey)).not.toContain(`new:issue:${MINE.id}`)
    expect(rest.map(feedKey)).toContain(`new:issue:${repo(0x13).id}`)
    expect(first.length + rest.length).toBe(feeds.length)
  })

  it(`caps them at ${PRIORITY_REPOS} repos: the ones with the newest issue or PR, then the owned ones`, () => {
    const repos: RepoSub[] = [1, 2, 3, 4, 5, 6].map((n) => ({ repo: repo(0x60 + n), reason: n <= 3 ? 'owner' : 'writer' }))
    const s = subs(repos)
    const busy = repo(0x66)
    const { first } = splitPriority(planFeeds(s, DEFAULT_PREFS, ME), s, [newItem(busy, 5)])
    const ids = [...new Set(first.flatMap((f) => (f.kind === 'new' ? [f.repo.id] : [])))]
    expect(ids.sort()).toEqual([busy.id, repo(0x61).id, repo(0x62).id, repo(0x63).id].sort())
    expect(first).toHaveLength(2 * PRIORITY_REPOS)
    expect(splitPriority(planFeeds(s, DEFAULT_PREFS, ME), s, []).of).toBe(6)
  })

  it('reads what can happen in the pull request on screen every poll, and no other thread', () => {
    const pull = (n: number): ThreadSub => ({ ...thread(n), kind: 'pull' })
    const s = subs([], [pull(1), pull(2)])
    const feeds = planFeeds(s, DEFAULT_PREFS, ME)
    const { first } = splitPriority(feeds, s, [], threadKeyOf(ELSEWHERE.id, 'pull', 2))
    expect(first.map(feedKey).sort()).toEqual([`comments:${pull(2).id}`, `reviews:${pull(2).id}`, `state:event:${ELSEWHERE.id}`, `state:transition:${ELSEWHERE.id}`].sort())
    expect(splitPriority(feeds, s, []).first).toEqual([])
  })

  it(`reads the comments of the ${PRIORITY_THREADS} threads active last every poll, and of none gone quiet`, () => {
    const now = 10 * ACTIVE_THREAD_MS
    const threads = [1, 2, 3, 4, 5].map((n) => ({ ...thread(n), since: n === 5 ? 1 : now - n * 1000 }))
    const s = subs([], threads)
    const feeds = planFeeds(s, DEFAULT_PREFS, ME)
    expect(splitPriority(feeds, s, [], null, now).first.map(feedKey).sort()).toEqual([1, 2, 3].map((n) => `comments:${thread(n).id}`).sort())
    const answered: InboxItem = { id: 'x', kind: 'state', repo: threads[4]!.repo, target: { kind: threads[4]!.kind, number: threads[4]!.number, title: '' }, what: 'closed', actor: CONTRIB, at: now, read: false }
    expect(splitPriority(feeds, s, [answered], null, now).first.map(feedKey)).toContain(`comments:${thread(5).id}`)
  })
})

describe('planRound', () => {
  const rest = Array.from({ length: 30 }, (_, i) => `f${i}`)
  it('reads every priority feed each poll and the rest in turn, never more than 16 a poll', () => {
    const first = ['a', 'b']
    const seen = new Set<string>()
    let offset = 0
    for (let poll = 0; poll < 3; poll++) {
      const r = planRound(first, rest, offset)
      expect(r.round.slice(0, 2)).toEqual(first)
      expect(r.round).toHaveLength(ROUND_BUDGET)
      for (const x of r.round.slice(2)) seen.add(x)
      offset = r.next
      expect(r.polls).toBe(3)
    }
    expect(seen.size).toBe(30)
    const most = planRound(Array.from({ length: 2 * PRIORITY_REPOS + 1 }, (_, i) => `p${i}`), rest, 0)
    expect(most.round).toHaveLength(2 * PRIORITY_REPOS + 1 + MIN_ROTATION)
    expect(most.round.length).toBeLessThanOrEqual(16)
    expect(rotationBudget(0)).toBe(ROUND_BUDGET)
  })

  it('full (Check now): every feed, once', () => {
    const r = planRound(['a'], rest, 7, true)
    expect(r.round).toHaveLength(31)
    expect(new Set(r.round).size).toBe(31)
    expect(r.all).toBe(true)
    expect(planRound(['a'], rest, 7).all).toBe(false)
    const big = Array.from({ length: 100 }, (_, i) => `g${i}`)
    const capped = planRound(['a'], big, 0, true)
    expect(capped.round).toHaveLength(1 + FULL_CHECK_MAX)
    expect(capped.all).toBe(false)
    expect(planRound(['a'], big, capped.next).round.slice(1)[0]).toBe(`g${FULL_CHECK_MAX}`)
  })
})

describe('the poll', () => {
  const many = Array.from({ length: 20 }, (_, i) => thread(i + 1))
  const seed = async (now: number): Promise<void> => {
    await idbPut('inbox', `devnet:${ME}:subs`, subs([{ repo: MINE, reason: 'owner' }], many, { at: now }))
  }

  it('a contributor’s new issue in my repo arrives at the next poll, however many threads I follow', async () => {
    const now = 100 * MIN
    await seed(now)
    const first = await pollOnce(sdk, 'devnet', FORGE, ME, { now })
    expect(first.feedsTotal).toBeGreaterThan(ROUND_BUDGET)
    expect(first.feedsRead).toBe(ROUND_BUDGET)
    for (let poll = 1; poll <= 3; poll++) {
      reads.length = 0
      docs.push({ type: 'issue', $id: id(0x90 + poll), $ownerId: CONTRIB, $createdAt: now + poll * MIN - 1, repoId: MINE.id, number: 10 + poll, title: `new ${poll}` })
      const r = await pollOnce(sdk, 'devnet', FORGE, ME, { now: now + poll * MIN })
      expect(reads).toContain(`issue:${MINE.id}`)
      expect(reads).toContain(`patch:${MINE.id}`)
      expect(r.feedsRead).toBeLessThanOrEqual(ROUND_BUDGET)
      expect((await loadItems('devnet', ME)).map((i) => i.target?.number)).toContain(10 + poll)
    }
  })

  it('Check now reads every feed in one go', async () => {
    const now = 100 * MIN
    await seed(now)
    const r = await pollOnce(sdk, 'devnet', FORGE, ME, { now, full: true })
    expect(r.all).toBe(true)
    expect(r.feedsRead).toBe(r.feedsTotal)
    expect(new Set(reads).size).toBe(r.feedsTotal)
    expect(r.priority).toEqual({ feeds: 5, repos: 1, of: 1, reviews: false, threads: 3 })
  })
})

describe('feedsNote', () => {
  it('says what every poll reads, how long the rest takes, and what Check now does', () => {
    expect(feedsNote({ read: 12, total: 34, failed: 0, priority: { feeds: 3, repos: 1, of: 1, reviews: true }, polls: 4 })).toBe(
      'This tab reads 34 feeds: new issues and pull requests in your repos and reviews on your pull requests every minute, the other 31 in turn, each about every 4 minutes. Check now reads all of them. Your own actions never notify you.',
    )
    expect(feedsNote({ read: 34, total: 34, failed: 1, priority: { feeds: 0, repos: 0, of: 0, reviews: false }, polls: 3, all: true })).toBe(
      'This tab reads 34 feeds in turn, each about every 3 minutes. Check now reads all of them. The last check read all of them. 1 feed could not be read; retried at the next check. Your own actions never notify you.',
    )
    expect(feedsNote({ read: 16, total: 120, failed: 0, priority: { feeds: 8, repos: 4, of: 9, reviews: false }, polls: 15 })).toBe(
      `This tab reads 120 feeds: new issues and pull requests in your 4 busiest repos every minute, the other 112 in turn, each about every 15 minutes. Check now reads ${FULL_CHECK_MAX} of them at once. Your own actions never notify you.`,
    )
    expect(feedsNote({ read: 12, total: 34, failed: 0, priority: { feeds: 6, repos: 1, of: 1, reviews: true, threads: 3 }, polls: 4 })).toContain('new issues and pull requests in your repos, reviews on your pull requests, and comments on your latest threads every minute, the other 28')
    expect(feedsNote({ read: 9, total: 9, failed: 0, polls: 1 })).toBe('This tab reads all 9 feeds every minute. Your own actions never notify you.')
    expect(feedsNote({ read: 0, total: 0, failed: 0 })).toBe('Your own actions never notify you.')
  })
})
