/**
 * QW-066: the inbox lists one row per thread (an issue, a PR, a repo's pushes), newest thread
 * first, as GitHub does, instead of one row per event; and a write that joins a thread makes
 * the poller recompute its subscriptions at once.
 */

import { describe, expect, it } from 'vitest'

import { HEADLINE_BURST_MS, groupThreads, headlineItem, refreshesSubscriptions, threadKey, type InboxItem } from './inbox'

const repo = { id: 'R', ownerId: 'O', name: 'demo', private: false }
const other = { id: 'S', ownerId: 'O', name: 'other', private: false }
const item = (id: string, at: number, target: InboxItem['target'] | undefined, read = false, r = repo): InboxItem => ({
  id,
  kind: target ? 'comment' : 'push',
  repo: r,
  ...(target ? { target } : {}),
  what: `event ${id}`,
  actor: 'A',
  at,
  read,
})
const issue1 = { kind: 'issue' as const, number: 1, title: 'Old title' }
const issue1Renamed = { kind: 'issue' as const, number: 1, title: 'New title' }
const pull1 = { kind: 'pull' as const, number: 1, title: 'A PR' }

describe('groupThreads', () => {
  it('groups by repo and target (an issue and a PR with the same number are two threads)', () => {
    const threads = groupThreads([item('a', 10, issue1), item('b', 30, issue1Renamed, true), item('c', 20, pull1), item('d', 5, undefined), item('e', 40, issue1, false, other)])
    expect(threads.map((t) => t.key)).toEqual(['S:issue:1', 'R:issue:1', 'R:pull:1', 'R:push'])
    const i1 = threads[1]!
    expect(i1.items.map((i) => i.id)).toEqual(['b', 'a'])
    // The newest item's title names the thread; one of its two items is unread.
    expect(i1.target?.title).toBe('New title')
    expect(i1.unread).toBe(1)
  })

  it('updates the encrypted placeholder from a previously saved private thread', () => {
    const saved = { ...pull1, title: 'Encrypted (not readable here)' }
    const [thread] = groupThreads([item('old', 1, saved, false, { ...repo, private: true })])
    expect(thread?.target?.title).toBe('Read private pull request')
    expect(groupThreads([item('public', 1, saved)])[0]?.target?.title).toBe(saved.title)
  })

  it('keys a push without a target by its repo', () => {
    expect(threadKey(item('p', 1, undefined))).toBe('R:push')
  })
})

describe('refreshesSubscriptions', () => {
  it('is true for writes that join a thread or change what is watched', () => {
    for (const k of ['create:comment', 'create:issue', 'create:patch', 'create:watch', 'delete:watch', 'create:star', 'create:repo', 'create:review']) {
      expect(refreshesSubscriptions(k), k).toBe(true)
    }
  })
  it('is false for the rest', () => {
    for (const k of ['create:refUpdate', 'key:register', 'create:release', 'create:writer', 'refused:comment', 'create']) {
      expect(refreshesSubscriptions(k), k).toBe(false)
    }
  })
})

describe('headlineItem', () => {
  const pr = { kind: 'pull' as const, number: 15, title: 'Add mul' }
  const at = (id: string, t: number, kind: InboxItem['kind'], what: string, actor = 'M', extra: Partial<InboxItem> = {}): InboxItem => ({ id, kind, repo, target: pr, what, actor, at: t, read: false, ...extra })
  const head = (...items: InboxItem[]): string => headlineItem(groupThreads(items)[0]!).what

  it('a review and the inline comment written after it: the verdict heads the row', () => {
    expect(head(at('r', 100, 'review', 'requested changes'), at('c', 160, 'comment', 'commented'))).toBe('requested changes')
    expect(head(at('r', 100, 'review', 'approved in a members-only review'), at('c', 160, 'comment', 'commented'))).toBe('approved in a members-only review')
    expect(head(at('r', 100, 'review', 'reviewed'), at('c', 160, 'comment', 'commented'))).toBe('reviewed')
  })

  it('a close or merge over the comment it came with', () => {
    expect(head(at('c', 100, 'comment', 'commented'), at('s', 110, 'state', 'merged'))).toBe('merged')
    expect(head(at('s', 100, 'state', 'closed'), at('c', 110, 'comment', 'commented'))).toBe('closed')
  })

  it('the newest stays when someone else came after, it is long after, or it weighs as much', () => {
    expect(head(at('r', 100, 'review', 'requested changes'), at('c', 160, 'comment', 'commented', 'A'))).toBe('commented')
    expect(head(at('r', 100, 'review', 'requested changes'), at('c', 100 + HEADLINE_BURST_MS + 1, 'comment', 'commented'))).toBe('commented')
    expect(head(at('r', 100, 'review', 'approved'), at('s', 160, 'state', 'merged'))).toBe('merged')
    expect(head(at('c', 100, 'comment', 'commented'), at('l', 160, 'state', 'labelled bug'))).toBe('labelled bug')
  })

  it('a verdict over a mention in its inline comment; a mention or a reached state over a comment or label', () => {
    expect(head(at('r', 100, 'review', 'requested changes'), at('c', 160, 'comment', 'commented', 'M', { reason: 'mention' }))).toBe('requested changes')
    expect(head(at('c', 100, 'comment', 'commented', 'M', { reason: 'mention' }), at('l', 160, 'state', 'labelled bug'))).toBe('commented')
    expect(head(at('d', 100, 'state', 'marked ready for review'), at('c', 160, 'comment', 'commented'))).toBe('marked ready for review')
  })

  it('an unread row never names an item already read', () => {
    expect(head(at('r', 100, 'review', 'requested changes', 'M', { read: true }), at('c', 160, 'comment', 'commented'))).toBe('commented')
    expect(head(at('r', 100, 'review', 'requested changes', 'M', { read: true }), at('c', 160, 'comment', 'commented', 'M', { read: true }))).toBe('requested changes')
  })

  it('stops at another actor’s item between', () => {
    expect(head(at('r', 100, 'review', 'requested changes'), at('x', 120, 'comment', 'commented', 'A'), at('c', 160, 'comment', 'commented'))).toBe('commented')
  })
})
