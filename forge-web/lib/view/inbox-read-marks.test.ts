/**
 * Read marks: a thread read on its page, or acted on by me, reads its notifications up to then,
 * stored ones and ones a later poll finds.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { beforeEach, describe, expect, it } from 'vitest'

import { idbEntries, idbPut, resetMemoryStores } from '../idb'
import type { DocumentQuery } from '../sdk'
import {
  BACKFILL_MS,
  clearInbox,
  DEFAULT_PREFS,
  docMarkKey,
  feedKey,
  isMarkedRead,
  loadItems,
  loadReadMarks,
  markThreadSeen,
  MAX_READ_MARKS,
  mergeReadMarks,
  ownReadMarks,
  planFeeds,
  pollOnce,
  readMarksToDrop,
  threadKeyOf,
  type Feed,
  type InboxItem,
  type Subscriptions,
  type ThreadSub,
} from './inbox'

const ME = 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr'
const OTHER = '7Ej2YTftCL23mVwvhviak8ZJMmpqcsVj7CU5KPxzyy4h'
const REPO = { id: '8H5JaQm8Z765UunuttoUuVsVMCmDoy2EBKgmGKYpdB2z', ownerId: ME, name: 'demo', private: false }
const FORGE = { core: 'CORE', collab: 'COLLAB', community: 'COLLAB', group: 'GROUP' }
const PR = 'CR1u2SvFB97NvTF5zoqtYjjP4t2M5PyKEgFqPkKVThZP'

const thread = (over: Partial<ThreadSub> = {}): ThreadSub => ({ id: PR, kind: 'pull', number: 7, title: 'Fix it', repo: REPO, reason: 'author', since: 0, ...over })
const subs = (over: Partial<Subscriptions> = {}): Subscriptions => ({ at: 0, repos: [{ repo: REPO, reason: 'owner' }], threads: [], droppedRepos: 0, droppedThreads: 0, ...over })
const item = (over: Partial<InboxItem> = {}): InboxItem => ({
  id: 'C1',
  kind: 'comment',
  repo: REPO,
  target: { kind: 'pull', number: 7, title: 'Fix it' },
  what: 'commented',
  actor: OTHER,
  at: 500,
  read: false,
  ...over,
})
const KEY = threadKeyOf(REPO.id, 'pull', 7)

/** An SDK over `docs` answering `==`, ranges, `$createdAt` order and `limit`. */
function chainSdk(docs: readonly Record<string, unknown>[]): EvoSDK {
  const holds = (d: Record<string, unknown>, [f, op, v]: readonly unknown[]): boolean => {
    const x = d[f as string] as number
    const n = v as number
    return op === '==' ? d[f as string] === v : op === '>' ? x > n : op === '>=' ? x >= n : op === '<' ? x < n : x <= n
  }
  return {
    documents: {
      query: async (q: DocumentQuery) => {
        const rows = docs
          .filter((d) => d['type'] === q.documentTypeName && (q.where ?? []).every((w) => holds(d, w)))
          .sort((a, b) => (a['$createdAt'] as number) - (b['$createdAt'] as number))
        return new Map(rows.slice(0, q.limit ?? 100).map((d) => [String(d['$id']), d]))
      },
    },
  } as unknown as EvoSDK
}

describe('planFeeds: my repos state changes', () => {
  it("reads a repo I belong to for my own state changes when no thread there is followed", () => {
    const watched = { repo: { ...REPO, id: 'W' }, reason: 'watched' as const }
    const starred = { repo: { ...REPO, id: 'S' }, reason: 'starred' as const }
    const keys = planFeeds(subs({ repos: [{ repo: REPO, reason: 'maintainer' }, watched, starred] }), { stars: true, pushes: false }).map(feedKey)
    expect(keys).toContain(`state:transition:${REPO.id}`)
    expect(keys.some((k) => k.startsWith('state:') && (k.endsWith(':W') || k.endsWith(':S')))).toBe(false)
    // A followed thread there: its own state feed (the same key, once).
    const withThread = planFeeds(subs({ threads: [thread()] }), DEFAULT_PREFS).map(feedKey)
    expect(withThread.filter((k) => k === `state:transition:${REPO.id}`)).toHaveLength(1)
  })
})

describe('ownReadMarks', () => {
  const docs = [
    { $id: 'A', $ownerId: ME, $createdAt: 600, targetId: PR, kind: 2 },
    { $id: 'B', $ownerId: OTHER, $createdAt: 700, targetId: PR, kind: 2 },
    { $id: 'C', $ownerId: ME, $createdAt: 650, targetId: 'UNKNOWN', kind: 2 },
  ]
  it('marks the threads I changed, by thread when known and by document otherwise', () => {
    const f: Feed = { kind: 'state', type: 'transition', repo: REPO, threads: [] }
    const marks = ownReadMarks(f, docs, ME, (id) => (id === PR ? KEY : undefined))
    expect([...marks]).toEqual([
      [KEY, 600],
      [docMarkKey('UNKNOWN'), 650],
    ])
  })
  it('marks a followed thread on my comment, never on anyone else’s', () => {
    const f: Feed = { kind: 'comments', thread: thread() }
    expect([...ownReadMarks(f, [{ $id: 'X', $ownerId: OTHER, $createdAt: 900 }], ME, () => undefined)]).toEqual([])
    expect([...ownReadMarks(f, [{ $id: 'X', $ownerId: ME, $createdAt: 900 }], ME, () => undefined)]).toEqual([[KEY, 900]])
  })
  it('keeps the later time when merged', () => {
    const marks = new Map([[KEY, 800]])
    expect(mergeReadMarks(marks, new Map([[KEY, 700]]))).toEqual([])
    expect(mergeReadMarks(marks, new Map([[KEY, 900]]))).toEqual([KEY])
    expect(marks.get(KEY)).toBe(900)
  })
})

describe('isMarkedRead', () => {
  it('reads what happened up to the mark, not after', () => {
    const marks = new Map([[KEY, 500]])
    expect(isMarkedRead(item({ at: 500 }), marks)).toBe(true)
    expect(isMarkedRead(item({ at: 501 }), marks)).toBe(false)
    expect(isMarkedRead(item({ target: { kind: 'issue', number: 7, title: 'x' } }), marks)).toBe(false)
  })
  it('reads a new issue or PR by a mark made on its document', () => {
    const pull = item({ id: PR, kind: 'pull', what: 'opened a pull request', at: 400 })
    expect(isMarkedRead(pull, new Map([[docMarkKey(PR), 450]]))).toBe(true)
    expect(isMarkedRead({ ...pull, kind: 'comment' }, new Map([[docMarkKey(PR), 450]]))).toBe(false)
  })
  it('drops the oldest marks past the cap', () => {
    const marks = new Map(Array.from({ length: MAX_READ_MARKS + 2 }, (_, i) => [`k${i}`, i] as const))
    expect(readMarksToDrop(marks)).toEqual(['k0', 'k1'])
  })
})

describe('marks, stored', () => {
  beforeEach(() => resetMemoryStores())
  const put = (it: InboxItem): Promise<void> => idbPut('inbox', `devnet:${ME}:item:${it.id}`, it)

  it('a thread read on its page reads its items up to then, and only those', async () => {
    await put(item({ id: 'OLD', at: 500 }))
    await put(item({ id: 'NEW', at: 900 }))
    await put(item({ id: 'ELSE', at: 500, target: { kind: 'pull', number: 8, title: 'Other' } }))
    await markThreadSeen('devnet', ME, KEY, 600)
    const read = Object.fromEntries((await loadItems('devnet', ME)).map((i) => [i.id, i.read]))
    expect(read).toEqual({ OLD: true, NEW: false, ELSE: false })
    // An earlier time never moves the mark back.
    await markThreadSeen('devnet', ME, KEY, 100)
    expect((await loadReadMarks('devnet', ME)).get(KEY)).toBe(600)
    // Kept apart from the feeds' first-watched record (`seen`) and every other key.
    expect((await idbEntries('inbox', `devnet:${ME}:readAt:`)).map(([k]) => k)).toEqual([`devnet:${ME}:readAt:${KEY}`])
  })

  it('an older page read still applies the later mark stored', async () => {
    await markThreadSeen('devnet', ME, KEY, 600)
    // An item stored unread under that mark (a write that failed, say) is repaired by any later call.
    await put(item({ id: 'STUCK', at: 500 }))
    await markThreadSeen('devnet', ME, KEY, 100)
    expect((await loadItems('devnet', ME)).map((i) => i.read)).toEqual([true])
  })

  it('a clear of the inbox while a page marks leaves nothing behind', async () => {
    await put(item({ id: 'OLD', at: 500 }))
    const marking = markThreadSeen('devnet', ME, KEY, 600)
    await clearInbox('devnet', ME)
    await marking
    expect(await idbEntries('inbox', `devnet:${ME}:`)).toEqual([])
  })

  it('a later poll stores what happened before the page was read as read', async () => {
    const now = 10_000
    await idbPut('inbox', `devnet:${ME}:subs`, subs({ at: now, threads: [thread({ reason: 'commented' })] }))
    await markThreadSeen('devnet', ME, KEY, 5_000)
    const sdk = chainSdk([
      { type: 'comment', $id: 'C-BEFORE', $ownerId: OTHER, $createdAt: 4_000, targetId: PR, repoId: REPO.id },
      { type: 'comment', $id: 'C-AFTER', $ownerId: OTHER, $createdAt: 6_000, targetId: PR, repoId: REPO.id },
    ])
    await pollOnce(sdk, 'devnet', FORGE, ME, { now })
    const read = Object.fromEntries((await loadItems('devnet', ME)).map((i) => [i.id, i.read]))
    expect(read).toEqual({ 'C-BEFORE': true, 'C-AFTER': false })
  })

  it('my merge of a PR in my repo reads its "opened" notification, though I never joined the thread', async () => {
    const now = 10_000
    await idbPut('inbox', `devnet:${ME}:subs`, subs({ at: now }))
    const sdk = chainSdk([
      { type: 'patch', $id: PR, $ownerId: OTHER, $createdAt: 4_000, repoId: REPO.id, number: 7, title: 'Fix it' },
      { type: 'patch', $id: 'PR8', $ownerId: OTHER, $createdAt: 4_500, repoId: REPO.id, number: 8, title: 'Still open' },
      { type: 'transition', $id: 'MERGE', $ownerId: ME, $createdAt: 5_000, repoId: REPO.id, targetId: PR, kind: 2 },
    ])
    await pollOnce(sdk, 'devnet', FORGE, ME, { now })
    const read = Object.fromEntries((await loadItems('devnet', ME)).map((i) => [i.target?.number, i.read]))
    expect(read).toEqual({ 7: true, 8: false })
    expect((await loadReadMarks('devnet', ME)).get(KEY)).toBe(5_000)
  })
})

describe('a page read during a poll', () => {
  beforeEach(() => resetMemoryStores())
  it('reads what the poll stored before it saw the mark', async () => {
    const now = 10_000
    await idbPut('inbox', `devnet:${ME}:subs`, subs({ at: now, threads: [thread({ reason: 'commented' })] }))
    const base = chainSdk([{ type: 'comment', $id: 'C-BEFORE', $ownerId: OTHER, $createdAt: 4_000, targetId: PR, repoId: REPO.id }])
    // The page marks the thread once the poll has loaded its marks (at its first feed query).
    let marked = false
    const sdk = {
      documents: {
        query: async (q: DocumentQuery) => {
          if (!marked) {
            marked = true
            await markThreadSeen('devnet', ME, KEY, 5_000)
          }
          return (base as unknown as { documents: { query: (q: DocumentQuery) => Promise<unknown> } }).documents.query(q)
        },
      },
    } as unknown as EvoSDK
    await pollOnce(sdk, 'devnet', FORGE, ME, { now })
    expect((await loadItems('devnet', ME)).map((i) => [i.id, i.read])).toEqual([['C-BEFORE', true]])
  })
})

describe('my repo state feed with a stale cursor', () => {
  beforeEach(() => resetMemoryStores())
  it('resumes no more than a week back', async () => {
    const now = 100 * BACKFILL_MS
    await idbPut('inbox', `devnet:${ME}:subs`, subs({ at: now }))
    // Left from months ago, when a thread there was followed.
    await idbPut('inbox', `devnet:${ME}:cursor:state:transition:${REPO.id}`, { at: 5 })
    const queries: DocumentQuery[] = []
    const base = chainSdk([])
    const sdk = { documents: { query: (q: DocumentQuery) => (queries.push(q), (base as unknown as { documents: { query: (q: DocumentQuery) => Promise<unknown> } }).documents.query(q)) } } as unknown as EvoSDK
    await pollOnce(sdk, 'devnet', FORGE, ME, { now })
    const transition = queries.find((q) => q.documentTypeName === 'transition')
    expect(transition?.where).toContainEqual(['$createdAt', '>', now - BACKFILL_MS])
  })
})
