import { describe, expect, it } from 'vitest'

import type { InboxItem, InboxThread, Subscriptions } from './inbox'
import { rowStateOf, stateWants } from './thread-state'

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
