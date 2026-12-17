import { afterEach, describe, expect, it } from 'vitest'

import type { ResolvedRef } from '../repo'
import {
  commitReach,
  findInHistory,
  holdCommitReach,
  REACH_MAX_COMMITS,
  reachBase,
  reachKey,
  resetCommitReach,
  settleCommitReach,
} from './commit-reach'
import { Store } from './diff-fixtures'

describe('findInHistory', () => {
  // r ← a ← b ← m (a merge of b and side, which forks off a); `other` is no ancestor of m.
  const s = new Store()
  const t = s.files({ 'f.txt': 'x' })
  const r = s.commit(t)
  const a = s.commit(t, [r])
  const b = s.commit(t, [a])
  const side = s.commit(t, [a], 'side')
  const m = s.commit(t, [b, side])
  const other = s.commit(t, [r], 'other')
  const reader = s.reader()

  it('finds an ancestor on any parent, the fewest steps back', async () => {
    expect(await findInHistory(reader, b, [m])).toEqual({ state: 'found', back: 1 })
    expect(await findInHistory(reader, side, [m])).toEqual({ state: 'found', back: 1 })
    expect(await findInHistory(reader, r, [m])).toEqual({ state: 'found', back: 3 })
    expect(await findInHistory(reader, m, [m])).toEqual({ state: 'found', back: 0 })
  })

  it('reads each commit once and says it walked the whole history when not found', async () => {
    expect(await findInHistory(reader, other, [m])).toEqual({ state: 'not-found', checked: 5, reason: 'end' })
  })

  it('stops at the cap and claims nothing past it', async () => {
    expect(await findInHistory(reader, r, [m], { max: 2 })).toEqual({ state: 'not-found', checked: 2, reason: 'cap' })
    expect(await findInHistory(reader, a, [m], { max: 3 })).toEqual({ state: 'found', back: 2 })
  })

  it('stops when its time budget runs out, after reading at least one commit', async () => {
    expect(await findInHistory(reader, r, [m], { budgetMs: -1 })).toEqual({ state: 'not-found', checked: 1, reason: 'cap' })
  })

  it('a commit that cannot be read is no proof of absence', async () => {
    const gone = new Store()
    const gt = gone.files({ 'f.txt': 'y' })
    const root = gone.commit(gt)
    const tip = gone.commit(gt, [root])
    gone.objects.delete(root)
    expect(await findInHistory(gone.reader(), 'f'.repeat(40), [tip])).toEqual({ state: 'not-found', checked: 2, reason: 'unread' })
  })

  it('walks far histories up to the default cap', async () => {
    const long = new Store()
    const lt = long.files({ 'f.txt': 'z' })
    let tip = long.commit(lt)
    const root = tip
    for (let i = 0; i < REACH_MAX_COMMITS + 5; i++) tip = long.commit(lt, [tip])
    const near = await findInHistory(long.reader(), root, [tip])
    expect(near).toEqual({ state: 'not-found', checked: REACH_MAX_COMMITS, reason: 'cap' })
  })
})

describe('the reach store', () => {
  afterEach(resetCommitReach)
  const ref = (refName: string, oid: string): ResolvedRef => ({ refName, refNameHash: '', state: { state: 'resolved', oid, author: 'x', createdAt: 1 } })

  it('keys a walk by the default branch tips, so a new push starts a new one', () => {
    const before = reachBase([ref('refs/heads/main', '1'.repeat(40))], 'main')!
    const after = reachBase([ref('refs/heads/main', '2'.repeat(40))], 'main')!
    expect(reachKey('repo', 'ABC1234', before)).not.toBe(reachKey('repo', 'abc1234', after))
    expect(reachKey('repo', 'ABC1234', before)).toBe(reachKey('repo', 'abc1234', before))
    expect(reachBase([], 'main')).toBeNull()
    expect(reachBase([{ ...ref('refs/heads/main', ''), state: { state: 'unborn' } }], 'main')).toBeNull()
  })

  it('is checking only while held, and a result outlives the hold', () => {
    expect(commitReach('k')).toBeUndefined()
    const release = holdCommitReach('k')
    expect(commitReach('k')).toEqual({ state: 'checking' })
    release()
    release()
    expect(commitReach('k')).toBeUndefined()
    const again = holdCommitReach('k')
    settleCommitReach('k', { state: 'found', back: 2 })
    again()
    expect(commitReach('k')).toEqual({ state: 'found', back: 2 })
  })
})
