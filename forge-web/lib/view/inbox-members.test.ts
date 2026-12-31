import { beforeEach, describe, expect, it, vi } from 'vitest'

const chain = vi.hoisted(() => ({ rows: [] as { repo: { id: string }; identity: string; at: number }[], read: new Set<string>(), unsure: new Set<string>(), mine: [] as string[], mineAt: 1, mineReads: 0 }))
vi.mock('./home-invites', async (orig) => ({
  ...(await orig<object>()),
  readJoinRequests: async () => ({ rows: chain.rows, read: chain.read, unsure: chain.unsure }),
}))
vi.mock('../repo/members', async (orig) => ({
  ...(await orig<object>()),
  readMemberRepoIds: async () => {
    chain.mineReads++
    return chain.mine.map((repoId) => ({ repoId, role: 'writer', createdAt: chain.mineAt, addedBy: 'O' }))
  },
}))

import type { EvoSDK } from '@dashevo/evo-sdk'
import type { ForgeIds } from '../deployments'
import { resetMemoryStores } from '../idb'
import { BACKFILL_MS, clearInbox, loadItems, markRead, threadKey, type Subscriptions } from './inbox'
import { MEMBER_READ_MAX, NODE_LAG_MS, accessAnswered, awaitAccess, joinItem, pollJoinRequests } from './inbox-members'

const NOW = 1_800_000_000_000
const sdk = {} as EvoSDK
const forge = {} as ForgeIds
const repo = { id: 'R', ownerId: 'ME', name: 'team', private: true }
const subs = (over: Partial<Subscriptions> = {}): Subscriptions => ({ at: NOW, repos: [{ repo, reason: 'owner' }], threads: [], droppedRepos: 0, droppedThreads: 0, ...over })
const poll = (): Promise<void> => pollJoinRequests(sdk, 'testnet', 'ME', subs(), { now: NOW })
const stored = async (): Promise<[string, boolean][]> => (await loadItems('testnet', 'ME')).map((i) => [i.actor, i.read])

beforeEach(() => {
  Object.assign(chain, { rows: [], read: new Set(['R']), unsure: new Set(), mine: [], mineAt: 1, mineReads: 0 })
  resetMemoryStores()
})

describe('pollJoinRequests', () => {
  it('tells me once of each person ready to join, as a kind every build draws', async () => {
    chain.rows = [{ repo, identity: 'X', at: NOW - 5 }, { repo, identity: 'Y', at: NOW - 6 }]
    await poll()
    await poll()
    const items = await loadItems('testnet', 'ME')
    expect(items.map((i) => [i.kind, i.actor, i.what, i.read])).toEqual([['repoPublic', 'X', 'is ready to join', false], ['repoPublic', 'Y', 'is ready to join', false]])
    expect(new Set(items.map(threadKey)).size).toBe(2)
  })

  it('stays read once I read it, and reads itself once they no longer wait', async () => {
    chain.rows = [{ repo, identity: 'X', at: NOW - 5 }, { repo, identity: 'Y', at: NOW - 6 }]
    await poll()
    await markRead('testnet', 'ME', [joinItem({ repo, identity: 'X', at: NOW - 5 }).id])
    await poll()
    expect(await stored()).toEqual([['X', true], ['Y', false]])
    chain.rows = []
    chain.read = new Set()
    await poll()
    expect(await stored()).toEqual([['X', true], ['Y', false]])
    chain.read = new Set(['R'])
    chain.unsure = new Set(['R:Y'])
    await poll()
    expect(await stored()).toEqual([['X', true], ['Y', false]])
    chain.unsure = new Set()
    await poll()
    expect(await stored()).toEqual([['X', true], ['Y', true]])
  })

  it('leaves old acceptances to the home and Settings', async () => {
    chain.rows = [{ repo, identity: 'X', at: NOW - BACKFILL_MS - 1 }]
    await poll()
    expect(await stored()).toEqual([])
  })
})

describe('accessAnswered', () => {
  const ask = (s: Subscriptions): Promise<boolean> => accessAnswered(sdk, 'testnet', forge, 'ME', s, NOW)

  it('reads nothing unless I accepted an invitation here', async () => {
    expect(await ask(subs())).toBe(false)
    expect(chain.mineReads).toBe(0)
  })

  it('asks for a refresh when a repo I belong to gives me another role, once', async () => {
    const member = (over: Partial<Subscriptions> = {}): Subscriptions => subs({ repos: [{ repo: { ...repo, ownerId: 'O' }, reason: 'reader' }], ...over })
    chain.mine = ['R']
    expect(await ask(member())).toBe(false)
    chain.mineAt = NOW + 1_000
    expect(await ask(member())).toBe(true)
    const told = { repo: { ...repo, ownerId: 'O' }, role: 'writer' as const, at: chain.mineAt, by: 'O' }
    expect(await ask(member({ at: NOW + 2_000, grants: [told] }))).toBe(false)
    // read from a node a little behind: the role given just before the read is still found
    expect(await ask(member({ at: NOW + 2_000 }))).toBe(true)
    expect(await ask(member({ at: NOW + 1_000 + NODE_LAG_MS }))).toBe(false)
  })

  it('looks for another role when the repo cap may have left out a membership', async () => {
    chain.mine = ['R']
    chain.mineAt = NOW + 1_000
    expect(await ask(subs({ droppedRepos: 1 }))).toBe(true)
  })

  it('asks once, not on every poll, about a role past the memberships the subscriptions read', async () => {
    chain.mine = Array.from({ length: MEMBER_READ_MAX + 1 }, (_, i) => `R${i}`)
    chain.mineAt = NOW + 1_000
    expect(await ask(subs({ droppedRepos: 1 }))).toBe(true)
    expect(await ask(subs({ droppedRepos: 1, at: NOW + 2_000 }))).toBe(false)
  })

  it('asks for a refresh when I was added, until the subscriptions hold the repo', async () => {
    await awaitAccess('testnet', 'ME', 'NEW', NOW - 10)
    expect(await ask(subs())).toBe(false)
    chain.mine = ['NEW']
    expect(await ask(subs())).toBe(true)
    expect(await ask(subs())).toBe(true)
    const reads = chain.mineReads
    const joined = subs({ repos: [{ repo: { ...repo, id: 'NEW', ownerId: 'O' }, reason: 'writer' }] })
    expect(await ask(joined)).toBe(false)
    expect(chain.mineReads).toBe(reads + 1)
    // let go: nothing is read for it again
    expect(await ask(subs())).toBe(false)
    expect(chain.mineReads).toBe(reads + 1)
  })

  it('keeps looking while the subscriptions hold the repo from before I agreed', async () => {
    await awaitAccess('testnet', 'ME', 'NEW', NOW + 10)
    const before = subs({ repos: [{ repo: { ...repo, id: 'NEW', ownerId: 'O' }, reason: 'writer' }] })
    expect(await ask(before)).toBe(false)
    chain.mine = ['NEW']
    expect(await ask(before)).toBe(true)
    expect(await ask({ ...before, at: NOW + 20 })).toBe(false)
  })

  it('stops looking after a week, and forgets on sign-out', async () => {
    await awaitAccess('testnet', 'ME', 'OLD', NOW - BACKFILL_MS - 1)
    expect(await ask(subs())).toBe(false)
    await awaitAccess('testnet', 'ME', 'NEW', NOW)
    await clearInbox('testnet', 'ME')
    expect(await ask(subs())).toBe(false)
    expect(chain.mineReads).toBe(0)
  })
})
