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
  runCommitReach,
  settleCommitReach,
} from './commit-reach'
import { Store } from './diff-fixtures'
import type { ObjectReader } from './tree-nav'

/** A reader whose reads wait until `release`d, counting what it was asked for. */
function gatedReader(from: ObjectReader): { reader: ObjectReader; reads: string[]; release: () => void } {
  const reads: string[] = []
  const waiting: Array<() => void> = []
  const reader: ObjectReader = {
    readObject: (oid, opts) => {
      reads.push(oid)
      return new Promise((resolve, reject) => waiting.push(() => from.readObject(oid, opts).then(resolve, reject)))
    },
  }
  return { reader, reads, release: () => waiting.splice(0).forEach((go) => go()) }
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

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

  it('a read that never answers ends the walk at the deadline, claiming nothing', async () => {
    const hanging: ObjectReader = { readObject: () => new Promise(() => undefined) }
    expect(await findInHistory(hanging, r, [m], { budgetMs: 20 })).toEqual({ state: 'not-found', checked: 1, reason: 'cap' })
  })

  it('starts no read once stopped, even mid-read', async () => {
    const gate = gatedReader(reader)
    const stop = new AbortController()
    const walk = findInHistory(gate.reader, r, [m], { signal: stop.signal })
    await flush()
    expect(gate.reads).toEqual([m])
    stop.abort()
    gate.release()
    expect(await walk).toEqual({ state: 'not-found', checked: 1, reason: 'unread' })
    await flush()
    expect(gate.reads).toEqual([m])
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
  const base = reachBase([ref('refs/heads/main', '1'.repeat(40))], 'main')!
  const view = reachKey('repo', 'abcd', base)
  const x = reachKey('repo', 'abcd' + '1'.repeat(36), base)
  const y = reachKey('repo', 'abcd' + '2'.repeat(36), base)

  it('keys by the default branch tips, so a new push starts a new walk', () => {
    const after = reachBase([ref('refs/heads/main', '2'.repeat(40))], 'main')!
    expect(reachKey('repo', 'ABC1234', base)).not.toBe(reachKey('repo', 'abc1234', after))
    expect(reachKey('repo', 'ABC1234', base)).toBe(reachKey('repo', 'abc1234', base))
    expect(reachBase([], 'main')).toBeNull()
    expect(reachBase([{ ...ref('refs/heads/main', ''), state: { state: 'unborn' } }], 'main')).toBeNull()
  })

  it('is checking only while held, and shows a walk only while the page holds its id resolved to it', () => {
    expect(commitReach(view)).toBeUndefined()
    const release = holdCommitReach(view)
    expect(commitReach(view)).toEqual({ state: 'checking' })
    release()
    release()
    expect(commitReach(view)).toBeUndefined()
    settleCommitReach(x, { state: 'found', back: 2 })
    expect(commitReach(view)).toBeUndefined()
    const bound = holdCommitReach(view, x)
    expect(commitReach(view)).toEqual({ state: 'found', back: 2 })
    bound()
    expect(commitReach(view)).toBeUndefined()
  })

  it('never shows the walk of the commit a short id named before it named another', () => {
    settleCommitReach(x, { state: 'found', back: 2 })
    const first = holdCommitReach(view, x)
    expect(commitReach(view)).toEqual({ state: 'found', back: 2 })
    first()
    const resolving = holdCommitReach(view)
    expect(commitReach(view)).toEqual({ state: 'checking' })
    const second = holdCommitReach(view, y)
    resolving()
    expect(commitReach(view)).toEqual({ state: 'checking' })
    settleCommitReach(y, { state: 'not-found', checked: 3, reason: 'end' })
    expect(commitReach(view)).toEqual({ state: 'not-found', checked: 3, reason: 'end' })
    second()
  })

  it('never shows a walk while a short id is ambiguous', () => {
    settleCommitReach(x, { state: 'found', back: 2 })
    const resolving = holdCommitReach(view)
    expect(commitReach(view)).toEqual({ state: 'checking' })
    resolving()
    expect(commitReach(view)).toBeUndefined()
  })

  describe('running a walk', () => {
    const s = new Store()
    const t = s.files({ 'f.txt': 'x' })
    const r = s.commit(t)
    const a = s.commit(t, [r])
    const b = s.commit(t, [a])
    const walk = reachKey('repo', r, base)

    it('runs one walk per key, shared until it settles', async () => {
      const gate = gatedReader(s.reader())
      const one = runCommitReach(walk, gate.reader, r, [b])
      const two = runCommitReach(walk, gate.reader, r, [b])
      const view = holdCommitReach('v', walk)
      for (let i = 0; i < 3 && commitReach('v')?.state === 'checking'; i++) {
        await flush()
        gate.release()
      }
      await flush()
      expect(gate.reads).toEqual([b, a])
      expect(commitReach('v')).toEqual({ state: 'found', back: 2 })
      const three = runCommitReach(walk, gate.reader, r, [b])
      await flush()
      expect(gate.reads).toEqual([b, a])
      one()
      two()
      three()
      view()
    })

    it('a walk every page left issues no further reads and publishes nothing', async () => {
      const gate = gatedReader(s.reader())
      const release = runCommitReach(walk, gate.reader, r, [b])
      const view = holdCommitReach('v', walk)
      await flush()
      expect(gate.reads).toEqual([b])
      release()
      gate.release()
      await flush()
      gate.release()
      await flush()
      expect(gate.reads).toEqual([b])
      expect(commitReach('v')).toEqual({ state: 'checking' })
      view()
    })

    it('a walk started again after the first was left runs alone: the first reads no more', async () => {
      const first = gatedReader(s.reader())
      runCommitReach(walk, first.reader, r, [b])()
      const second = gatedReader(s.reader())
      const again = runCommitReach(walk, second.reader, r, [b])
      for (let i = 0; i < 3; i++) {
        await flush()
        first.release()
        second.release()
      }
      await flush()
      expect(first.reads).toEqual([b])
      expect(second.reads).toEqual([b, a])
      again()
    })

    it('a walk past its deadline settles as not found, never found', async () => {
      const hanging: ObjectReader = { readObject: () => new Promise(() => undefined) }
      const release = runCommitReach(walk, hanging, r, [b], { budgetMs: 20 })
      const view = holdCommitReach('v', walk)
      await new Promise((done) => setTimeout(done, 40))
      expect(commitReach('v')).toEqual({ state: 'not-found', checked: 1, reason: 'cap' })
      release()
      view()
    })
  })
})
