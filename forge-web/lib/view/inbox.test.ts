/**
 * The local inbox, offline: feed planning and round-robin, cursors, item classification (never
 * my own actions), the jump-box parser, mentions and the assignment fold.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { sha256 } from '@noble/hashes/sha2.js'
import { beforeEach, describe, expect, it } from 'vitest'

import { idbEntries, idbPut, resetMemoryStores } from '../idb'
import { bytesToBase64, type DocumentQuery } from '../sdk'
import {
  BACKFILL_BUDGET,
  BACKFILL_MS,
  BACKFILL_TRIES,
  backfillQuery,
  backfillWindow,
  DEFAULT_PREFS,
  PAGE,
  advanceCursor,
  feedKey,
  feedQuery,
  HIDE_WATCH_MAX,
  hideWatchRepos,
  initialCursor,
  itemsToDrop,
  loadItems,
  markRead,
  NO_HIDES,
  pickRound,
  planFeeds,
  pruneHides,
  clearInbox,
  pollOnce,
  stateWhat,
  toItems,
  transitionWhat,
  inboxEmpty,
  inboxReachNote,
  visibleItems,
  withHides,
  type Feed,
  type InboxItem,
  type Subscriptions,
  type ThreadSub,
} from './inbox'
import { assignedTargets, mentions } from './mine'

/** A public ref name's `refNameHash` as a document carries it (base64 of its sha256). */
const refHash = (name: string): string => bytesToBase64(sha256(new TextEncoder().encode(name)))

const ME = 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr'
const OTHER = '7Ej2YTftCL23mVwvhviak8ZJMmpqcsVj7CU5KPxzyy4h'
const REPO = { id: '8H5JaQm8Z765UunuttoUuVsVMCmDoy2EBKgmGKYpdB2z', ownerId: ME, name: 'demo', private: false }
const FORGE = { core: 'CORE', collab: 'COLLAB', community: 'COLLAB', group: 'GROUP' }

const thread = (over: Partial<ThreadSub> = {}): ThreadSub => ({
  id: 'CR1u2SvFB97NvTF5zoqtYjjP4t2M5PyKEgFqPkKVThZP',
  kind: 'pull',
  number: 7,
  title: 'Fix it',
  repo: REPO,
  reason: 'author',
  since: 1000,
  ...over,
})

const subs = (over: Partial<Subscriptions> = {}): Subscriptions => ({
  at: 0,
  repos: [{ repo: REPO, reason: 'owner' }],
  threads: [thread()],
  droppedRepos: 0,
  droppedThreads: 0,
  ...over,
})

describe('planFeeds', () => {
  it('reads threads, their repos state feed, and my repos new-item feeds', () => {
    const keys = planFeeds(subs(), DEFAULT_PREFS).map(feedKey)
    expect(keys).toEqual([
      `comments:${thread().id}`,
      `reviews:${thread().id}`,
      `state:event:${REPO.id}`,
      `state:transition:${REPO.id}`,
      `new:issue:${REPO.id}`,
      `new:patch:${REPO.id}`,
      `madePublic:${REPO.id}`,
    ])
  })
  it('reads the make-public bundles of the public repos I belong to only (DESIGN §4.6)', () => {
    const priv = { repo: { ...REPO, id: 'P', private: true }, reason: 'writer' as const }
    const starred = { repo: { ...REPO, id: 'S' }, reason: 'starred' as const }
    const watched = { repo: { ...REPO, id: 'W' }, reason: 'watched' as const }
    const keys = planFeeds(subs({ repos: [{ repo: REPO, reason: 'reader' }, priv, starred, watched], threads: [] }), { stars: true, pushes: false }).map(feedKey)
    expect(keys.filter((k) => k.startsWith('madePublic:'))).toEqual([`madePublic:${REPO.id}`])
  })
  it('reads the reviews on every PR I follow (never an issue), stars and pushes only when opted in', () => {
    const starred = { repo: { ...REPO, id: 'S' }, reason: 'starred' as const }
    const s = subs({ repos: [{ repo: REPO, reason: 'owner' }, starred], threads: [thread({ reason: 'commented' }), thread({ id: 'I', kind: 'issue' })] })
    const off = planFeeds(s, DEFAULT_PREFS).map(feedKey)
    expect(off.filter((k) => k.startsWith('reviews:'))).toEqual([`reviews:${thread({ reason: 'commented' }).id}`])
    expect(off.some((k) => k.endsWith(':S'))).toBe(false)
    expect(off.some((k) => k.startsWith('push:'))).toBe(false)
    const on = planFeeds(s, { stars: true, pushes: true }).map(feedKey)
    expect(on).toContain('new:issue:S')
    expect(on).toContain(`push:refUpdate:${REPO.id}`)
    expect(on).toContain('push:protectedRefUpdate:S')
  })
  it('follows a watched repo (C-1 `watch`, every device) whatever the star preference', () => {
    const watched = { repo: { ...REPO, id: 'W' }, reason: 'watched' as const }
    const keys = planFeeds(subs({ repos: [watched], threads: [] }), DEFAULT_PREFS).map(feedKey)
    expect(keys).toEqual(['new:issue:W', 'new:patch:W'])
  })
})

describe('pickRound', () => {
  it('takes everything when under budget', () => {
    expect(pickRound([1, 2, 3], 5, 4)).toEqual({ round: [1, 2, 3], next: 0 })
  })
  it('round-robins with wrap-around so every feed is read in turn', () => {
    const feeds = [0, 1, 2, 3, 4]
    const a = pickRound(feeds, 0, 2)
    const b = pickRound(feeds, a.next, 2)
    const c = pickRound(feeds, b.next, 2)
    expect([a.round, b.round, c.round]).toEqual([
      [0, 1],
      [2, 3],
      [4, 0],
    ])
  })
})

describe('cursors', () => {
  it('starts a thread feed where I joined, others a week before the feed was first watched', () => {
    const seen = 10 * BACKFILL_MS
    expect(initialCursor({ kind: 'comments', thread: thread({ since: seen - 5 }) }, seen)).toEqual({ at: seen - 5 })
    expect(initialCursor({ kind: 'comments', thread: thread({ since: 0 }) }, seen)).toEqual({ at: seen - BACKFILL_MS })
    expect(initialCursor({ kind: 'new', type: 'issue', repo: REPO }, seen)).toEqual({ at: seen - BACKFILL_MS })
  })
  it('moves to the last row on a short page, and keeps its id on a full one', () => {
    const row = (at: number, i = at) => ({ at, id: `id${i}` })
    expect(advanceCursor({ at: 5 }, [])).toEqual({ at: 5 })
    expect(advanceCursor({ at: 5 }, [row(6), row(9)])).toEqual({ at: 9 })
    const full = Array.from({ length: PAGE }, (_, i) => row(100 + i))
    expect(advanceCursor({ at: 5 }, full)).toEqual({ at: 100 + PAGE - 1, afterId: `id${100 + PAGE - 1}` })
    // A full page from one busy block: continue inside the block, after its last id.
    const block = Array.from({ length: PAGE }, (_, i) => row(50, i))
    expect(advanceCursor({ at: 5 }, block)).toEqual({ at: 50, afterId: `id${PAGE - 1}` })
  })
  it('queries past the cursor on the right index', () => {
    const q = feedQuery(FORGE, { kind: 'comments', thread: thread() }, { at: 42 })
    expect(q).toMatchObject({ dataContractId: 'COLLAB', documentTypeName: 'comment', orderBy: [['$createdAt', 'asc']], limit: PAGE })
    expect(q.where).toEqual([['targetId', '==', thread().id], ['$createdAt', '>', 42]])
    expect(q.startAfter).toBeUndefined()
    const inBlock = feedQuery(FORGE, { kind: 'comments', thread: thread() }, { at: 42, afterId: 'X' })
    expect(inBlock.where?.[1]).toEqual(['$createdAt', '>=', 42])
    expect(inBlock.startAfter).toBe('X')
    expect(feedQuery(FORGE, { kind: 'push', type: 'refUpdate', repo: REPO }, { at: 1 }).dataContractId).toBe('CORE')
    expect(feedQuery(FORGE, { kind: 'reviews', thread: thread() }, { at: 1 }).where?.[0]).toEqual(['patchId', '==', thread().id])
  })
})

describe('toItems', () => {
  const doc = (owner: string, at: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ $id: `d${at}`, $ownerId: owner, $createdAt: at, ...extra })

  it('never notifies me of my own actions', () => {
    const f: Feed = { kind: 'comments', thread: thread() }
    expect(toItems(f, [doc(ME, 2000, { targetId: thread().id })], ME)).toEqual([])
    expect(toItems(f, [doc(OTHER, 2000, { targetId: thread().id })], ME)).toHaveLength(1)
  })
  it('turns new issues and PRs in my repos into items with their number and title', () => {
    const f: Feed = { kind: 'new', type: 'patch', repo: REPO }
    const [item] = toItems(f, [doc(OTHER, 5, { repoId: REPO.id, number: 3, title: 'Add X' })], ME)
    expect(item).toMatchObject({ kind: 'pull', what: 'opened a pull request', target: { kind: 'pull', number: 3, title: 'Add X' }, actor: OTHER, read: false })
  })
  it('reports state changes only on my threads, after I joined', () => {
    const t = thread({ since: 100 })
    const f: Feed = { kind: 'state', type: 'transition', repo: REPO, threads: [t] }
    const items = toItems(
      f,
      [
        doc(OTHER, 50, { targetId: t.id, kind: 11 }),
        doc(OTHER, 150, { targetId: t.id, kind: 13 }),
        doc(OTHER, 160, { targetId: 'someone-elses-thread', kind: 11 }),
        doc(ME, 180, { targetId: t.id, kind: 12 }),
      ],
      ME,
    )
    expect(items.map((i) => i.what)).toEqual(['merged'])
  })
  it('reports label and assignee events on my threads; a state kind on an event says nothing', () => {
    const t = thread({ since: 100 })
    const f: Feed = { kind: 'state', type: 'event', repo: REPO, threads: [t] }
    const items = toItems(f, [doc(OTHER, 150, { targetId: t.id, kind: 3 }), doc(OTHER, 170, { targetId: t.id, kind: 4, value: 'bug' })], ME)
    expect(items.map((i) => i.what)).toEqual(['labelled bug'])
  })
  it('in a private repo, never shows an event value: the feed has no keys to open or check it (L4)', () => {
    const repo = { ...REPO, private: true }
    const t = thread({ since: 0, repo })
    const f: Feed = { kind: 'state', type: 'event', repo, threads: [t] }
    const items = toItems(f, [doc(OTHER, 170, { targetId: t.id, kind: 4, value: 'planted' }), doc(OTHER, 171, { targetId: t.id, kind: 6, value: ME })], ME)
    expect(items.map((i) => i.what)).toEqual(['labelled', 'assigned someone'])
  })
  it('names review verdicts and pushes', () => {
    const reviews = toItems({ kind: 'reviews', thread: thread() }, [doc(OTHER, 5, { verdict: 1 }), doc(OTHER, 6, { verdict: 2 })], ME)
    expect(reviews.map((i) => i.what)).toEqual(['approved', 'requested changes'])
    const push = toItems({ kind: 'push', type: 'refUpdate', repo: REPO }, [doc(OTHER, 5, { refName: 'refs/heads/main', refNameHash: refHash('refs/heads/main') })], ME)
    expect(push[0]?.what).toBe('pushed to main')
  })
  it('names a push only by a ref name that hashes to the key it is filed under', () => {
    const feed: Feed = { kind: 'push', type: 'protectedRefUpdate', repo: REPO }
    const pushes = toItems(
      feed,
      [
        // Filed under another ref's key: it moves no ref named main.
        doc(OTHER, 5, { refName: 'refs/heads/main', refNameHash: refHash('refs/heads/scratch') }),
        doc(OTHER, 6, { refName: 'refs/heads/main' }),
        doc(OTHER, 7, { refName: 'refs/heads/main', refNameHash: 'not base64!' }),
        doc(OTHER, 8, { refName: 'refs/heads/../main', refNameHash: refHash('refs/heads/../main') }),
        doc(OTHER, 9, { refNameHash: refHash('refs/heads/main') }),
        doc(OTHER, 10, { refName: 'refs/tags/v1.0', refNameHash: refHash('refs/tags/v1.0') }),
      ],
      ME,
    )
    expect(pushes.map((i) => [i.id, i.what])).toEqual([['d10', 'pushed to v1.0']])
    // A private repo's name is sealed and its key keyed: the row never shows a name.
    const sealed = toItems({ ...feed, repo: { ...REPO, private: true } }, [doc(OTHER, 5, { refName: 'refs/heads/main', refNameHash: refHash('refs/heads/scratch') })], ME)
    expect(sealed.map((i) => i.what)).toEqual(['pushed to a branch'])
  })
  it('drops documents that do not parse instead of casting them', () => {
    expect(toItems({ kind: 'new', type: 'issue', repo: REPO }, [{ $id: 'x', $ownerId: OTHER }], ME)).toEqual([])
  })
})

describe('stateWhat', () => {
  it('says who was assigned', () => {
    expect(stateWhat(6, ME, ME)).toBe('assigned you')
    expect(stateWhat(6, OTHER, ME)).toBe('assigned someone')
    expect(stateWhat(99, undefined, ME)).toBeNull()
    // State kinds are transitions now: an event carrying one says nothing.
    expect(stateWhat(1, undefined, ME)).toBeNull()
  })
  it('names every transition kind', () => {
    expect([1, 2, 11, 12, 13, 14, 15, 16, 17, 3].map(transitionWhat)).toEqual([
      'closed', 'reopened', 'closed', 'reopened', 'merged', 'marked draft', 'marked ready for review', 'closed', 'reopened', null,
    ])
  })
})

describe('assigned in a private repo (L4)', () => {
  it('ignores event values the scan cannot open or check', () => {
    const ev = { $id: 'a', targetId: 't', kind: 6, value: ME, $createdAt: 1 }
    expect([...assignedTargets([ev], ME)]).toEqual(['t'])
    expect([...assignedTargets([ev], ME, true)]).toEqual([])
  })
})

describe('inbox state', () => {
  beforeEach(() => resetMemoryStores())
  const item = (id: string, at: number, read = false): InboxItem => ({ id, kind: 'comment', repo: REPO, what: 'commented', actor: OTHER, at, read })

  it('marks one, then all, read; per identity', async () => {
    for (const it of [item('a', 1), item('b', 2)]) await idbPut('inbox', `devnet:${ME}:item:${it.id}`, it)
    await idbPut('inbox', `devnet:${OTHER}:item:z`, item('z', 3))
    await markRead('devnet', ME, ['a'])
    expect((await loadItems('devnet', ME)).map((i) => [i.id, i.read])).toEqual([
      ['b', false],
      ['a', true],
    ])
    await markRead('devnet', ME)
    expect((await loadItems('devnet', ME)).every((i) => i.read)).toBe(true)
    expect((await loadItems('devnet', OTHER))[0]?.read).toBe(false)
  })
  it('drops the oldest read items first when over the cap', () => {
    expect(itemsToDrop([item('new', 3), item('oldRead', 1, true), item('oldUnread', 0)], 2)).toEqual(['oldRead'])
    expect(itemsToDrop([item('a', 1)], 2)).toEqual([])
    // a read "ready to join" stays past older ones: dropped, the next poll would tell it again
    expect(itemsToDrop([{ ...item('join', 3, true), joins: true }, item('oldUnread', 0)], 1)).toEqual(['oldUnread'])
  })
})

describe('mentions and assignments (bounded scans)', () => {
  it('finds @name and the identity id, not look-alikes', () => {
    expect(mentions('ping @alice please', ME, 'alice.dash')).toBe(true)
    expect(mentions('@Alice: see this', ME, 'alice.dash')).toBe(true)
    expect(mentions('mail me at x@alice.dash', ME, 'alice.dash')).toBe(false)
    expect(mentions('@alicedev here', ME, 'alice.dash')).toBe(false)
    expect(mentions(`cc ${ME}`, ME, null)).toBe(true)
    expect(mentions(undefined, ME, 'alice')).toBe(false)
  })
  it('folds assign and unassign in ($createdAt, $id) order', () => {
    const ev = (targetId: string, kind: number, value: string, at: number, id = `e${at}`) => ({ $id: id, targetId, kind, value, $createdAt: at })
    const got = assignedTargets([ev('t1', 6, ME, 1), ev('t2', 6, ME, 2), ev('t2', 7, ME, 3), ev('t3', 6, OTHER, 4), ev('t1', 7, OTHER, 5)], ME)
    expect([...got]).toEqual(['t1'])
    // Same block: ($createdAt, $id) decides, whatever the input order.
    expect([...assignedTargets([ev('t4', 7, ME, 9, 'B'), ev('t4', 6, ME, 9, 'A')], ME)]).toEqual([])
    expect([...assignedTargets([ev('t4', 6, ME, 9, 'B'), ev('t4', 7, ME, 9, 'A')], ME)]).toEqual(['t4'])
  })
})

describe('a thread watched after its state events landed (L-17)', () => {
  beforeEach(() => resetMemoryStores())
  const ISSUE = thread({ id: 'ISSUE1', kind: 'issue', number: 1, title: 'First', since: 100 })
  const PR = thread({ id: 'PR2', kind: 'pull', number: 2, title: 'Greet by name', since: 300 })
  const MERGED = { $id: 'EV-MERGE', $ownerId: OTHER, $createdAt: 500, repoId: REPO.id, targetId: PR.id, kind: 13 }

  /** An SDK over `docs` answering `==`, ranges, `$createdAt` order and `limit` as Drive does; logs every query. */
  function chainSdk(docs: readonly Record<string, unknown>[]): { sdk: EvoSDK; queries: DocumentQuery[] } {
    const queries: DocumentQuery[] = []
    const holds = (d: Record<string, unknown>, [f, op, v]: readonly unknown[]): boolean => {
      const x = d[f as string] as number
      const n = v as number
      return op === '==' ? d[f as string] === v : op === '>' ? x > n : op === '>=' ? x >= n : op === '<' ? x < n : x <= n
    }
    const sdk = {
      documents: {
        query: async (q: DocumentQuery) => {
          queries.push(q)
          const desc = q.orderBy?.[0]?.[1] === 'desc'
          const rows = docs
            .filter((d) => d['type'] === q.documentTypeName && (q.where ?? []).every((w) => holds(d, w)))
            .sort((a, b) => ((a['$createdAt'] as number) - (b['$createdAt'] as number)) * (desc ? -1 : 1))
          return new Map(rows.slice(0, q.limit ?? 100).map((d) => [String(d['$id']), d]))
        },
      },
    } as unknown as EvoSDK
    return { sdk, queries }
  }
  const watch = (threads: ThreadSub[], at: number): Promise<void> => idbPut('inbox', `devnet:${ME}:subs`, subs({ at, repos: [], threads }))
  const backfills = (qs: readonly DocumentQuery[]): DocumentQuery[] => qs.filter((q) => q.where?.[0]?.[0] === 'targetId' && q.documentTypeName !== 'comment' && q.documentTypeName !== 'review')
  const stateReads = (qs: readonly DocumentQuery[]): DocumentQuery[] => qs.filter((q) => q.documentTypeName === 'event' || q.documentTypeName === 'transition')

  it('shows "merged" once the PR is watched, for one more query, once', async () => {
    const { sdk, queries } = chainSdk([{ ...MERGED, type: 'transition' }])
    // Poll 1: only the issue is watched; the repo's state feed reads the merge (on a PR not
    // watched yet) and moves past it.
    await watch([ISSUE], 1000)
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 1000 })
    expect(await loadItems('devnet', ME)).toEqual([])

    // Poll 2: the PR is watched now (the subscriptions were recomputed).
    await watch([PR, ISSUE], 2000)
    queries.length = 0
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 2000 })
    expect((await loadItems('devnet', ME)).map((i) => [i.target?.number, i.what])).toEqual([[2, 'merged']])
    // The budget: the two state feeds, plus ONE backfill (the event feed read nothing past the
    // PR's start, so it needs none): the PR's transitions on `perTarget`, windowed client-side.
    expect(backfills(queries)).toEqual([
      { dataContractId: 'COLLAB', documentTypeName: 'transition', where: [['targetId', '==', PR.id]], orderBy: [['targetId', 'asc']], limit: 100 },
    ])
    expect(stateReads(queries)).toHaveLength(3)

    // Poll 3: nothing is backfilled twice.
    queries.length = 0
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 3000 })
    expect(stateReads(queries)).toHaveLength(2)
    expect((await loadItems('devnet', ME)).map((i) => i.id)).toEqual(['EV-MERGE'])
  })

  it("backfills a PR author's review request the author-event feed read before the PR was watched (P1-1)", async () => {
    const ASKED = thread({ id: 'PR3', kind: 'pull', number: 3, title: 'Asked', since: 300, reason: 'review-requested', viaAuthor: true })
    const FIRST = thread({ id: 'PR4', kind: 'pull', number: 4, title: 'Asked first', since: 100, reason: 'review-requested', viaAuthor: true })
    const request = { type: 'authorEvent', $id: 'AE-ASK', $ownerId: OTHER, $createdAt: 500, repoId: REPO.id, targetId: ASKED.id, kind: 13, refId: ME }
    const { sdk, queries } = chainSdk([request])
    // Poll 1: only PR4 is watched; the repo's author-event feed reads the request on PR3 (not
    // watched yet) and moves past it.
    await watch([FIRST], 1000)
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 1000 })
    expect(await loadItems('devnet', ME)).toEqual([])

    // Poll 2: PR3 is watched now; its request is read once from its own history.
    await watch([ASKED, FIRST], 2000)
    queries.length = 0
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 2000 })
    expect((await loadItems('devnet', ME)).map((i) => [i.target?.number, i.what, i.reason])).toEqual([[3, 'requested your review', 'review_requested']])
    expect(backfills(queries).filter((q) => q.documentTypeName === 'authorEvent')).toEqual([
      { dataContractId: FORGE.community, documentTypeName: 'authorEvent', where: [['targetId', '==', 'PR3'], ['$createdAt', '>', 300], ['$createdAt', '<=', 500]], orderBy: [['$createdAt', 'desc']], limit: 20 },
    ])
  })

  it('a poll running when the inbox is cleared writes nothing after the clear (QW2-028)', async () => {
    const { sdk } = chainSdk([{ ...MERGED, type: 'transition' }])
    await watch([PR], 1000)
    const poll = pollOnce(sdk, 'devnet', FORGE, ME, { now: 1000 })
    await clearInbox('devnet', ME)
    await poll
    expect(await idbEntries('inbox', `devnet:${ME}:`)).toEqual([])
  })

  it('writes nothing once the poller has stopped (a forget must not be undone, QW2-028)', async () => {
    const { sdk } = chainSdk([{ ...MERGED, type: 'transition' }])
    await watch([PR], 1000)
    const before = (await idbEntries('inbox')).map(([k]) => k)
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 1000, stop: () => true })
    expect((await idbEntries('inbox')).map(([k]) => k)).toEqual(before)
  })

  it('needs no backfill when the feed has not read past the thread yet', async () => {
    const docs: Record<string, unknown>[] = []
    const { sdk, queries } = chainSdk(docs)
    await watch([ISSUE], 1000)
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 1000 })
    // The merge lands after that poll: the feed's next read, with the PR watched, sees it.
    docs.push({ ...MERGED, type: 'transition', $createdAt: 5000 })
    await watch([PR, ISSUE], 2000)
    queries.length = 0
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 2000 })
    expect(backfills(queries)).toEqual([])
    expect((await loadItems('devnet', ME)).map((i) => i.what)).toEqual(['merged'])
  })

  it('spreads many backfills over polls, BACKFILL_BUDGET at a time, and each runs once', async () => {
    const many = Array.from({ length: BACKFILL_BUDGET + 2 }, (_, i) => thread({ id: `T${i}`, kind: 'issue', number: 10 + i, since: 300 }))
    const { sdk, queries } = chainSdk([{ ...MERGED, type: 'transition', targetId: 'T0' }])
    await watch([ISSUE], 1000)
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 1000 })
    await watch([...many, ISSUE], 2000)
    const counts: number[] = []
    for (const now of [2000, 3000, 4000]) {
      queries.length = 0
      await pollOnce(sdk, 'devnet', FORGE, ME, { now })
      counts.push(backfills(queries).length)
    }
    expect(counts).toEqual([BACKFILL_BUDGET, 2, 0])
    expect((await loadItems('devnet', ME)).map((i) => i.target?.number)).toEqual([10])
  })

  it('on upgrade (cursors but no record) re-reads nothing, so pruned items never come back unread', async () => {
    const { sdk, queries } = chainSdk([{ ...MERGED, type: 'transition' }])
    await watch([PR, ISSUE], 2000)
    // An earlier build read both state feeds past the merge and has since pruned its items.
    for (const type of ['event', 'transition']) await idbPut('inbox', `devnet:${ME}:cursor:state:${type}:${REPO.id}`, { at: 900 })
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 2000 })
    expect(backfills(queries)).toEqual([])
    expect(await loadItems('devnet', ME)).toEqual([])
    // A thread watched after the upgrade is backfilled as usual.
    const LATER = thread({ id: 'PR3', kind: 'pull', number: 3, since: 300 })
    await watch([LATER, PR, ISSUE], 3000)
    queries.length = 0
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 3000 })
    expect(backfills(queries).map((q) => q.where?.[0]?.[2])).toEqual(['PR3', 'PR3'])
  })

  it('retries a failed backfill, reports it, and gives up after BACKFILL_TRIES', async () => {
    const { sdk: inner, queries } = chainSdk([{ ...MERGED, type: 'transition' }])
    const sdk = {
      documents: {
        query: (q: DocumentQuery) =>
          backfills([q]).length > 0 && (q.documentTypeName === 'event' || q.documentTypeName === 'transition')
            ? Promise.reject(new Error('node down'))
            : (inner as unknown as { documents: { query: (q: DocumentQuery) => Promise<unknown> } }).documents.query(q),
      },
    } as unknown as EvoSDK
    await watch([ISSUE], 1000)
    await pollOnce(inner, 'devnet', FORGE, ME, { now: 1000 })
    await watch([PR, ISSUE], 2000)
    const failures: number[] = []
    for (let i = 0; i < BACKFILL_TRIES + 1; i++) failures.push((await pollOnce(sdk, 'devnet', FORGE, ME, { now: 2000 + i })).failed)
    // One failed backfill per poll (the transition feed; event needs none), then no more tries.
    expect(failures).toEqual([...Array(BACKFILL_TRIES).fill(1), 0])
    // Every state backfill failed (the only ones that reached the SDK were the thread feeds').
    expect(stateReads(backfills(queries))).toEqual([])
  })

  it('does not re-read a thread that left the watch set and came back', async () => {
    const { sdk, queries } = chainSdk([{ ...MERGED, type: 'transition' }])
    await watch([ISSUE], 1000)
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 1000 })
    await watch([PR, ISSUE], 2000)
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 2000 })
    await watch([ISSUE], 3000)
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 3000 })
    await watch([PR, ISSUE], 4000)
    queries.length = 0
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 4000 })
    expect(backfills(queries)).toEqual([])
  })

  it('never reads before the feed\'s own floor, whatever the thread\'s age', () => {
    const f: Extract<Feed, { kind: 'state' }> = { kind: 'state', type: 'event', repo: REPO, threads: [PR] }
    const old = thread({ id: 'OLD', since: 10 })
    expect(backfillQuery(FORGE, f, old, { at: 900 }, 500)?.where).toEqual([['targetId', '==', 'OLD'], ['$createdAt', '>', 500], ['$createdAt', '<=', 900]])
    expect(backfillQuery(FORGE, f, old, { at: 500 }, 500)).toBeNull()
    // A page that stopped inside a busy block: the whole block at `at` is included.
    expect(backfillQuery(FORGE, f, PR, { at: 900, afterId: 'X' }, 0)?.where?.[2]).toEqual(['$createdAt', '<=', 900])
  })

  it('keeps a transition backfill to the same window, though its index cannot bound it by time', () => {
    const inWindow = backfillWindow(thread({ id: 'OLD', since: 10 }), { at: 900 }, 500)
    expect([499, 500, 501, 900, 901].map(inWindow)).toEqual([false, false, true, true, false])
  })
})

describe('hides (maintainer moderation)', () => {
  const SPAM = 'Bp1zqfsUqVq6c5L5rXbZxQ9i3JXxj7AoNxw1YnHzWb5K'
  const COMMENT = '4eZ6XBhzQjYy5o2SEmYQfDuVZ2KpFwvH1BqQ3eqE8yGc'
  const at = 5_000
  const now = at + 1_000
  const feed = (threads: readonly ThreadSub[] = []): Extract<Feed, { kind: 'state' }> => ({ kind: 'state', type: 'event', repo: REPO, threads })
  const newIssue: InboxItem = { id: SPAM, kind: 'issue', repo: REPO, target: { kind: 'issue', number: 9, title: 'Buy now' }, what: 'opened an issue', actor: OTHER, at, read: false }
  const comment: InboxItem = { id: COMMENT, kind: 'comment', repo: REPO, target: { kind: 'pull', number: 7, title: 'Fix it' }, what: 'commented', actor: OTHER, at, read: false }
  const hideDoc = (target: string, by: string, over: Record<string, unknown> = {}) => ({ $id: `H${target.slice(0, 6)}${by.slice(0, 4)}`, $ownerId: by, $createdAt: at + 10, targetId: target, kind: 24, ...over })

  it('reads hides from any thread of a repo event page, once each', () => {
    const docs = [hideDoc(SPAM, ME), { $id: 'L', $ownerId: OTHER, $createdAt: at, targetId: SPAM, kind: 1, value: 'bug' }]
    const once = withHides(NO_HIDES, feed(), docs, true)
    expect(once.threads[SPAM]?.events.map((e) => e.kind)).toEqual(['hide'])
    expect(withHides(once, feed(), docs, true).threads[SPAM]?.events).toHaveLength(1)
  })

  it('leaves out a hidden issue and a hidden comment, as the lists do', () => {
    let hides = withHides(NO_HIDES, feed(), [hideDoc(SPAM, ME)], true)
    hides = withHides(hides, feed([thread()]), [hideDoc(thread().id, ME, { refId: COMMENT, $id: 'HC' })], true)
    expect(visibleItems([newIssue, comment], hides, subs())).toEqual([])
    // The followed thread's key is recorded: its comment stays hidden after it leaves the watch set.
    expect(visibleItems([comment], hides, subs({ threads: [] }))).toEqual([])
    // An unhide by the owner restores the issue.
    const back = withHides(hides, feed(), [hideDoc(SPAM, ME, { kind: 25, $id: 'U', $createdAt: at + 20 })], true)
    expect(visibleItems([newIssue], back, subs()).map((i) => i.id)).toEqual([SPAM])
  })

  it('counts only the owner without the contract proof, and never a maintainer over the owner', () => {
    const byOther = withHides(NO_HIDES, feed(), [hideDoc(SPAM, OTHER)], false)
    expect(visibleItems([newIssue], byOther, subs())).toHaveLength(1)
    const proved = withHides(NO_HIDES, feed(), [hideDoc(SPAM, 'MAINT')], true)
    expect(visibleItems([newIssue], proved, subs())).toHaveLength(0)
    // The owner's own thread: a maintainer's hide does not count.
    const ownersThread = thread({ author: ME })
    const ownerItem: InboxItem = { ...comment, id: 'C2' }
    const onOwners = withHides(NO_HIDES, feed([ownersThread]), [hideDoc(ownersThread.id, 'MAINT')], true)
    expect(visibleItems([ownerItem], onOwners, subs({ threads: [ownersThread] }))).toHaveLength(1)
  })

  it('reads the events of a few watched repos with recent new items for hides, from their oldest item', () => {
    const repoOnly = subs({ threads: [] })
    const watch = hideWatchRepos([newIssue, { ...newIssue, id: 'X', at: at - 1 }], now)
    expect(watch.get(REPO.id)).toBe(at - 1)
    expect(planFeeds(repoOnly, DEFAULT_PREFS, ME, new Set(watch.keys())).map(feedKey)).toContain(`state:event:${REPO.id}`)
    expect(planFeeds(repoOnly, DEFAULT_PREFS, ME).map(feedKey)).not.toContain(`state:event:${REPO.id}`)
    // Older than a week: not watched for hides.
    expect(hideWatchRepos([newIssue], at + BACKFILL_MS + 1).size).toBe(0)
    const many = Array.from({ length: HIDE_WATCH_MAX + 3 }, (_, n) => ({ ...newIssue, id: `I${n}`, at: at + n, repo: { ...REPO, id: `R${n}` } }))
    expect(hideWatchRepos(many, now).size).toBe(HIDE_WATCH_MAX)
  })

  it('keeps the hides of the threads with the newest hides', () => {
    const hides = withHides(NO_HIDES, feed(), [hideDoc(SPAM, ME), hideDoc('OLD', ME, { $id: 'O', $createdAt: 1 })], true)
    expect(Object.keys(pruneHides(hides, 1).threads)).toEqual([SPAM])
  })
})

describe('inboxReachNote (FEAT-05)', () => {
  it('says notifications need an open Forge tab', () => {
    expect(inboxEmpty(false)).toContain('while a Forge tab is open')
    const note = inboxReachNote(false)
    expect(note).toContain('only arrive while a Forge tab is open')
  })

  it('names email and push when the build has a notification service', () => {
    expect(inboxEmpty(true)).toContain('For email or push')
    const note = inboxReachNote(true)
    expect(note).not.toContain('only arrive while a Forge tab is open')
    expect(note).toContain('only email and push reach you')
  })
})
