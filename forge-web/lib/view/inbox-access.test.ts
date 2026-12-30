/** "@owner gave you Write access": how someone who accepted an invitation learns they were added. */

import { describe, expect, it } from 'vitest'

import { BACKFILL_MS, accessItems, accessThreadKey, isMarkedRead, threadKey, type RepoReason, type RepoSub, type Subscriptions } from './inbox'

const NOW = 100 * BACKFILL_MS
const repo = { id: 'R', ownerId: 'OWNER', name: 'team', private: true }
const subs = (reason: RepoReason, added?: RepoSub['added']): Subscriptions => ({ at: NOW, repos: [{ repo, reason, ...(added ? { added } : {}) }], threads: [], droppedRepos: 0, droppedThreads: 0 })
const at = NOW - 1000

describe('accessItems', () => {
  it('says once who gave me which access, leading to its own thread', () => {
    const [item, ...rest] = accessItems(subs('writer', { at, by: 'OWNER' }), 'ME', {}, NOW)
    expect(rest).toEqual([])
    expect(item).toEqual({ id: `access:R:${at}`, kind: 'repoPublic', access: true, repo, what: 'gave you Write access', actor: 'OWNER', at, read: false })
    expect(threadKey(item!)).toBe(accessThreadKey('R'))
    expect(isMarkedRead(item!, new Map([[accessThreadKey('R'), at]]))).toBe(true)
    expect(accessItems(subs('writer', { at, by: 'OWNER' }), 'ME', { R: at }, NOW)).toEqual([])
  })

  it('says it again when my role changed or I was added again since', () => {
    expect(accessItems(subs('maintainer', { at, by: 'OWNER' }), 'ME', { R: at - 1 }, NOW).map((i) => i.what)).toEqual(['gave you Maintain access'])
  })

  it('says nothing of old news, my own repos, or subscriptions an earlier build stored', () => {
    expect(accessItems(subs('writer', { at: NOW - BACKFILL_MS - 1, by: 'OWNER' }), 'ME', {}, NOW)).toEqual([])
    expect(accessItems(subs('writer', { at, by: 'ME' }), 'ME', {}, NOW)).toEqual([])
    expect(accessItems(subs('owner', { at, by: 'OWNER' }), 'ME', {}, NOW)).toEqual([])
    expect(accessItems(subs('writer'), 'ME', {}, NOW)).toEqual([])
  })
})
