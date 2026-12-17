// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DiscoveredRepo } from './discovery'
import { RETURNING_ATTR, RETURNING_HIDE_MS, homeAction, homeRepos, homeThreads, returningHomeScript } from './home'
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

const thread = (key: string, unread: number): InboxThread => ({
  key,
  repo: { id: 'R', ownerId: 'O', name: 'r', private: false },
  items: [{ id: key, kind: 'issue', repo: { id: 'R', ownerId: 'O', name: 'r', private: false }, what: 'opened an issue', actor: 'A', at: 1, read: unread === 0 }],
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
    const r = homeThreads(threads, 2)
    expect(r.unread.map((t) => t.key)).toEqual(['1', '3'])
    expect(r.unreadTotal).toBe(3)
    expect(r.recent.map((t) => t.key)).toEqual(['2', '5'])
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
