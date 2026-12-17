import { describe, expect, it, vi } from 'vitest'

import type { ForgeIds } from '../deployments'
import type { DocumentQuery } from '../sdk'
import type { InboxItem, InboxThread, Subscriptions } from './inbox'

const { queries, sums } = vi.hoisted(() => ({ queries: [] as DocumentQuery[], sums: [] as string[][] }))
vi.mock('../sdk', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  queryDocumentsWithProof: vi.fn(async (_sdk: unknown, q: DocumentQuery) => {
    queries.push(q)
    const nums = (q.where?.find((w) => w[0] === 'number')?.[2] ?? []) as number[]
    // Number 99 has no document.
    return { documents: nums.filter((n) => n !== 99).map((n) => ({ $id: `${q.documentTypeName}-${n}`, $ownerId: 'A', $createdAt: 1, number: n })) }
  }),
}))
vi.mock('../repo/transitions', () => ({
  readThreadStates: vi.fn(async (_sdk: unknown, _ref: unknown, ids: string[]) => {
    sums.push(ids)
    return new Map(ids.map((id) => [id, { code: id === 'patch-5' ? 2 : 0, locked: false }]))
  }),
}))

const { RowStateCache, STATE_RECHECK_MS, STATE_RETRY_MS, STATE_TTL_MS, readRowStates, rowStateOf, stateWants } = await import('./thread-state')

const R1 = { id: 'R1', ownerId: 'O', name: 'one', private: false }
const R2 = { id: 'R2', ownerId: 'O', name: 'two', private: true }

const item = (id: string, kind: InboxItem['kind'], repo = R1, target?: InboxItem['target']): InboxItem => ({
  id,
  kind,
  repo,
  what: 'x',
  actor: 'A',
  at: 1,
  read: false,
  ...(target ? { target } : {}),
})

const thread = (key: string, repo: typeof R1, items: InboxItem[], target?: InboxItem['target']): InboxThread => ({ key, repo, items, unread: 0, ...(target ? { target } : {}) })

describe('rowStateOf', () => {
  it('reads an issue as open or closed, a PR as open, draft, merged or closed', () => {
    expect(rowStateOf('issue', 0)).toBe('open')
    expect(rowStateOf('issue', 1)).toBe('done')
    expect(rowStateOf('pull', 0)).toBe('open')
    expect(rowStateOf('pull', 8)).toBe('draft')
    expect(rowStateOf('pull', 2)).toBe('done')
    expect(rowStateOf('pull', 1)).toBe('closed')
  })
})

describe('stateWants', () => {
  const pr4 = { kind: 'pull' as const, number: 4, title: 'Add neg' }
  const is7 = { kind: 'issue' as const, number: 7, title: 'Bug' }
  const is9 = { kind: 'issue' as const, number: 9, title: 'Other' }
  const threads: InboxThread[] = [
    // A PR thread with its own `pull` item: that item is the PR document.
    thread('R1:pull:4', R1, [item('c1', 'comment', R1, pr4), item('P4', 'pull', R1, pr4)], pr4),
    // Comments only, on a followed issue: the subscription names it.
    thread('R1:issue:7', R1, [item('c2', 'comment', R1, is7)], is7),
    // Comments only, not followed: resolved by number later.
    thread('R2:issue:9', R2, [item('c3', 'review', R2, is9)], is9),
    // Pushes: no state.
    thread('R1:push', R1, [item('p1', 'push')]),
  ]
  const subs = { threads: [{ id: 'I7', kind: 'issue', number: 7, title: 'Bug', repo: R1, reason: 'commented', since: 0 }] } as unknown as Subscriptions

  it('groups issue and PR threads by repo with the document ids at hand', () => {
    expect(stateWants(threads, subs)).toEqual([
      {
        repo: R1,
        wants: [
          { key: 'R1:pull:4', kind: 'pull', number: 4, id: 'P4' },
          { key: 'R1:issue:7', kind: 'issue', number: 7, id: 'I7' },
        ],
      },
      { repo: R2, wants: [{ key: 'R2:issue:9', kind: 'issue', number: 9 }] },
    ])
  })

  it('leaves out the threads already known, and a repo with none left', () => {
    expect(stateWants(threads, null, (k) => k.startsWith('R1:')).map((r) => r.repo.id)).toEqual(['R2'])
    expect(stateWants(threads, null)[0]!.wants[1]).toEqual({ key: 'R1:issue:7', kind: 'issue', number: 7 })
  })
})

describe('readRowStates', () => {
  it('resolves the ids it lacks by number, then reads every state in one sum', async () => {
    const forge = { core: 'CORE', collab: 'COLLAB', community: 'COMMUNITY', meta: 'META' } as unknown as ForgeIds
    const out = await readRowStates({} as never, forge, {
      repo: R1,
      wants: [
        { key: 'R1:pull:4', kind: 'pull', number: 4, id: 'P4' },
        { key: 'R1:pull:5', kind: 'pull', number: 5 },
        { key: 'R1:issue:99', kind: 'issue', number: 99 },
      ],
    })
    expect(queries.map((q) => q.documentTypeName).sort()).toEqual(['issue', 'patch'])
    expect(queries.find((q) => q.documentTypeName === 'patch')!.where).toEqual([
      ['repoId', '==', 'R1'],
      ['number', 'in', [5]],
    ])
    expect(sums).toEqual([['P4', 'patch-5']])
    // The issue whose number has no document is left out.
    expect([...out]).toEqual([
      ['R1:pull:4', 'open'],
      ['R1:pull:5', 'done'],
    ])
  })
})

describe('RowStateCache', () => {
  const K = 'testnet:R1:pull:4'

  it('reads a thread once, again after a newer item or the TTL, and an unreadable one after the retry wait', () => {
    const c = new RowStateCache()
    expect(c.wants(K, 10, 0)).toBe(true)
    c.begin([K])
    expect(c.wants(K, 10, 0)).toBe(false)
    c.settle(K, 'R1', 10, 0, 'open')
    expect(c.get(K)).toBe('open')
    expect(c.wants(K, 10, 1)).toBe(false)
    expect(c.wants(K, 11, 1)).toBe(true)
    expect(c.wants(K, 10, STATE_TTL_MS)).toBe(true)
    expect(c.covers(K, 10)).toBe(true)
    expect(c.covers(K, 11)).toBe(false)
    c.settle('testnet:R1:pull:5', 'R1', 10, 0, null)
    expect(c.get('testnet:R1:pull:5')).toBeUndefined()
    expect(c.covers('testnet:R1:pull:5', 10)).toBe(true)
    expect(c.covers('testnet:R1:pull:6', 0)).toBe(false)
    expect(c.wants('testnet:R1:pull:5', 10, STATE_RETRY_MS - 1)).toBe(false)
    expect(c.wants('testnet:R1:pull:5', 10, STATE_RETRY_MS)).toBe(true)
  })

  it('keeps the later read, and drops a repo on a write, ignoring reads begun before it', () => {
    const c = new RowStateCache()
    c.settle(K, 'R1', 11, 5, 'done')
    c.settle(K, 'R1', 10, 4, 'open')
    expect(c.get(K)).toBe('done')
    expect(c.dropRepo('R2', 6)).toBe(false)
    expect(c.dropRepo('R1', 6)).toBe(true)
    expect(c.get(K)).toBeUndefined()
    c.settle(K, 'R1', 11, 5, 'open')
    expect(c.get(K)).toBeUndefined()
    c.settle(K, 'R1', 11, 7, 'done')
    expect(c.get(K)).toBe('done')
  })

  it('reads a state again soon when it was read just after a write, and says when', () => {
    const c = new RowStateCache()
    c.dropRepo('R1', 1_000)
    c.settle(K, 'R1', 10, 2_000, 'open')
    expect(c.nextExpiry([K, 'testnet:R9:pull:1'])).toBe(2_000 + STATE_RECHECK_MS)
    expect(c.wants(K, 10, 2_000 + STATE_RECHECK_MS - 1)).toBe(false)
    expect(c.wants(K, 10, 2_000 + STATE_RECHECK_MS)).toBe(true)
    // Long after the write: the full TTL.
    c.settle(K, 'R1', 10, 100_000, 'done')
    expect(c.nextExpiry([K])).toBe(100_000 + STATE_TTL_MS)
    c.begin([K])
    expect(c.nextExpiry([K])).toBeNull()
  })
})
