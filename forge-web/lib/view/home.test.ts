// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DiscoveredRepo } from './discovery'
import { RETURNING_ATTR, RETURNING_HIDE_MS, homeAction, homeRepos, homeStateThreads, homeStatesPending, homeThreads, returningHomeScript } from './home'
import type { InboxThread } from './inbox'

const repo = (key: string, name: string, pushedAt: number | null): DiscoveredRepo => ({
  key,
  ownerId: 'ME',
  name,
  slug: name,
  description: '',
  createdAt: 1,
  visibility: 'public',
  pushedAt,
})

const thread = (key: string, unread: number, kind?: 'issue' | 'pull'): InboxThread => ({
  key,
  repo: { id: 'R', ownerId: 'O', name: 'r', private: false },
  ...(kind ? { target: { kind, number: Number(key), title: 't' } } : {}),
  items: [{ id: key, kind: kind ?? 'issue', repo: { id: 'R', ownerId: 'O', name: 'r', private: false }, what: 'opened an issue', actor: 'A', at: 1, read: unread === 0 }],
  unread,
})

describe('homeRepos', () => {
  it('lists the most recently pushed first, then by name, once each, up to the cap', () => {
    const owned = [repo('a', 'alpha', null), repo('b', 'beta', 50), repo('c', 'gamma', 100)]
    const member = [repo('d', 'delta', null), repo('b', 'beta', 50)]
    expect(homeRepos(owned, member).map((r) => r.key)).toEqual(['c', 'b', 'a', 'd'])
    expect(homeRepos(owned, member, 2).map((r) => r.key)).toEqual(['c', 'b'])
  })
})

describe('homeThreads', () => {
  it('splits unread from read and counts every unread thread past the cap', () => {
    const threads = [thread('1', 1), thread('2', 0), thread('3', 2), thread('4', 1), thread('5', 0)]
    const r = homeThreads(threads, undefined, 2)
    expect(r.unread.map((t) => t.key)).toEqual(['1', '3'])
    expect(r.unreadTotal).toBe(3)
    expect(r.needsTotal).toBe(3)
    expect(r.recent.map((t) => t.key)).toEqual(['2', '5'])
  })

  it('moves an unread thread that is merged or closed to recent, in order, and keeps it in the unread count', () => {
    const threads = [thread('1', 1, 'pull'), thread('2', 0, 'issue'), thread('3', 1, 'issue'), thread('4', 1, 'pull'), thread('5', 1, 'pull'), thread('6', 1)]
    const states = new Map([
      ['1', 'done' as const],
      ['3', 'done' as const],
      ['4', 'open' as const],
      ['5', 'closed' as const],
    ])
    const r = homeThreads(threads, { states, read: new Set(['1', '3', '4', '5']) })
    expect(r.unread.map((t) => t.key)).toEqual(['4', '6'])
    expect(r.needsTotal).toBe(2)
    expect(r.unreadTotal).toBe(5)
    expect(r.recent.map((t) => t.key)).toEqual(['1', '2', '3', '5'])
    // A draft still needs me; a pushes thread has no state and stays.
    expect(homeThreads([thread('7', 1, 'pull')], { states: new Map([['7', 'draft' as const]]), read: new Set(['7']) }).unread).toHaveLength(1)
    // A state read before the thread's newest item (a reopen) is not trusted to move it.
    expect(homeThreads([thread('8', 1, 'pull')], { states: new Map([['8', 'done' as const]]), read: new Set() }).unread).toHaveLength(1)
  })
})

describe('homeStateThreads / homeStatesPending', () => {
  it('reads every unread thread and the read ones the home can list', () => {
    const threads = [thread('1', 0, 'issue'), thread('2', 1, 'issue'), thread('3', 0, 'pull'), thread('4', 1)]
    expect(homeStateThreads(threads, 1).map((t) => t.key)).toEqual(['2', '4', '1'])
  })

  it('waits only on unread issue and PR threads whose state has not come back', () => {
    const none = (read: string[] = []): { states: Map<string, 'open' | 'done'>; read: Set<string> } => ({ states: new Map(), read: new Set(read) })
    const threads = [thread('1', 0, 'issue'), thread('2', 1, 'pull'), thread('3', 1)]
    expect(homeStatesPending(threads, none())).toBe(true)
    expect(homeStatesPending(threads, none(['2']))).toBe(false)
    expect(homeStatesPending([thread('1', 0, 'issue'), thread('3', 1)], none())).toBe(false)
  })

  it('stops waiting once the first lists are known open, whatever comes after them', () => {
    const threads = [thread('1', 1, 'pull'), thread('2', 1, 'pull'), thread('3', 1, 'pull'), thread('4', 1, 'issue')]
    const states = new Map([
      ['1', 'done' as const],
      ['2', 'open' as const],
      ['3', 'open' as const],
    ])
    expect(homeStatesPending(threads, { states, read: new Set(['1', '2', '3']) }, 2)).toBe(false)
    // A finished one does not fill the list: the next is still waited on.
    expect(homeStatesPending(threads, { states, read: new Set(['1', '2']) }, 2)).toBe(true)
    expect(homeStatesPending(threads, { states, read: new Set(['2']) }, 2)).toBe(true)
  })
})

describe('homeAction', () => {
  it('points at what is new, else at a new repo', () => {
    expect(homeAction(3)).toEqual({ kind: 'notifications', unread: 3 })
    expect(homeAction(0)).toEqual({ kind: 'new' })
  })
})

describe('returningHomeScript', () => {
  afterEach(() => {
    localStorage.clear()
    document.documentElement.removeAttribute(RETURNING_ATTR)
    vi.useRealTimers()
  })
  const run = (): void => new Function(returningHomeScript('testnet'))()

  it('hides the landing in a browser that signed in on this network before, for a while at most', () => {
    vi.useFakeTimers()
    localStorage.setItem('forge:last-identity:testnet', 'ID')
    run()
    expect(document.documentElement.hasAttribute(RETURNING_ATTR)).toBe(true)
    vi.advanceTimersByTime(RETURNING_HIDE_MS)
    expect(document.documentElement.hasAttribute(RETURNING_ATTR)).toBe(false)
  })

  it('leaves the landing alone for a first visit, or a sign-in on another network', () => {
    run()
    expect(document.documentElement.hasAttribute(RETURNING_ATTR)).toBe(false)
    localStorage.setItem('forge:last-identity:mainnet', 'ID')
    run()
    expect(document.documentElement.hasAttribute(RETURNING_ATTR)).toBe(false)
  })
})
