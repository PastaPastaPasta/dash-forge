import { beforeEach, describe, expect, it, vi } from 'vitest'

const chain = vi.hoisted(() => ({
  consents: {} as Record<string, { identity: string; createdAt: number }[] | 'throw'>,
  members: {} as Record<string, string[]>,
  /** When every member of `members` was added. */
  memberAt: Number.MAX_SAFE_INTEGER,
  consentReads: 0,
  memberReads: 0,
  batchReads: 0,
  held: [] as string[],
}))
vi.mock('../repo', async (orig) => ({
  ...(await orig<object>()),
  readConsentRows: async (_sdk: unknown, repo: { repoId: string }) => {
    chain.consentReads++
    const rows = chain.consents[repo.repoId] ?? []
    if (rows === 'throw') throw new Error('node down')
    return rows
  },
  readConsentRowsOfRepos: async (_sdk: unknown, _forge: unknown, ids: string[]) => {
    chain.batchReads++
    const rows = ids.map((id) => [id, chain.consents[id] ?? []] as const)
    if (rows.some(([, r]) => r === 'throw')) throw new Error('node down')
    return rows.flatMap(([, r]) => [...r]).length >= 100 ? null : new Map(rows)
  },
  holdsKeyShareSince: async (_sdk: unknown, _repo: unknown, identity: string) => chain.held.includes(identity),
  readMembershipsCached: async (_sdk: unknown, repo: { repoId: string }) => {
    chain.memberReads++
    return (chain.members[repo.repoId] ?? []).map((identity) => ({ identity, role: 'writer', createdAt: chain.memberAt }))
  },
}))

import type { EvoSDK } from '@dashevo/evo-sdk'
import { resetMemoryStores } from '../idb'
import { clearInbox } from './inbox'
import type { DiscoveredRepo } from './discovery'
import {
  CONSENTS_TTL_MS,
  HOME_INVITES,
  INVITE_WINDOW_MS,
  MAX_INVITE_MARKS,
  freshConsents,
  inviteHandled,
  inviteRepos,
  loadInviteMarks,
  markInviteHandled,
  readJoinRequests, readPendingInvites,
  resetInviteCache,
} from './home-invites'

const NOW = 1_800_000_000_000
const sdk = {} as EvoSDK
const repo = (key: string, over: Partial<DiscoveredRepo> = {}): DiscoveredRepo => ({ key, ownerId: 'ME', name: key, slug: key, description: '', createdAt: 0, visibility: 'public', ...over })

beforeEach(() => {
  Object.assign(chain, { consents: {}, members: {}, consentReads: 0, memberReads: 0, batchReads: 0, held: [], memberAt: Number.MAX_SAFE_INTEGER })
  resetInviteCache()
  resetMemoryStores()
})

describe('inviteRepos', () => {
  it("keeps my repos only, newest push or creation first, capped", () => {
    const rows = inviteRepos([repo('a', { createdAt: 5 }), repo('b', { createdAt: 1, pushedAt: 9 }), repo('c', { ownerId: 'OTHER', createdAt: 10 }), repo('d', { createdAt: 3 })], 'ME', 2)
    expect(rows.map((r) => r.key)).toEqual(['b', 'a'])
  })
})

describe('freshConsents', () => {
  it("drops the owner's own, old ones, and ones handled since they were made", () => {
    const r = repo('R')
    const rows = freshConsents(
      r,
      [
        { identity: 'ME', createdAt: NOW - 1 },
        { identity: 'OLD', createdAt: NOW - INVITE_WINDOW_MS - 1 },
        { identity: 'SEEN', createdAt: NOW - 100 },
        { identity: 'AGAIN', createdAt: NOW - 10 },
        { identity: 'NEW', createdAt: NOW - 5 },
      ],
      { 'R:SEEN': NOW - 50, 'R:AGAIN': NOW - 20 },
      NOW,
    )
    expect(rows.map((c) => c.identity)).toEqual(['AGAIN', 'NEW'])
  })
})

describe('readPendingInvites', () => {
  it('lists who accepted and is not a member, newest first, capped, skipping a repo whose read fails', async () => {
    chain.consents = {
      A: [{ identity: 'X', createdAt: NOW - 30 }, { identity: 'Y', createdAt: NOW - 10 }],
      B: 'throw',
      C: Array.from({ length: 6 }, (_, i) => ({ identity: `C${i}`, createdAt: NOW - 100 - i })),
    }
    chain.members = { A: ['X'] }
    const rows = await readPendingInvites(sdk, 'testnet', 'ME', [repo('A'), repo('B'), repo('C')], {}, NOW)
    expect(rows.map((r) => `${r.repo.key}:${r.identity}`)).toEqual(['A:Y', 'C:C0', 'C:C1', 'C:C2', 'C:C3'])
    expect(rows).toHaveLength(HOME_INVITES)
  })

  it('reads members only for a repo with a fresh consent, and caches the consents a while', async () => {
    chain.consents = { A: [], B: [{ identity: 'X', createdAt: NOW - 10 }] }
    await readPendingInvites(sdk, 'testnet', 'ME', [repo('A'), repo('B')], {}, NOW)
    expect([chain.batchReads, chain.consentReads, chain.memberReads]).toEqual([1, 0, 1])
    await readPendingInvites(sdk, 'testnet', 'ME', [repo('A'), repo('B')], { 'B:X': NOW }, NOW + 1000)
    expect([chain.batchReads, chain.memberReads]).toEqual([1, 1])
    await readPendingInvites(sdk, 'testnet', 'ME', [repo('A'), repo('B')], {}, NOW + CONSENTS_TTL_MS)
    expect([chain.batchReads, chain.consentReads]).toEqual([2, 0])
  })

  it('reads a failed repo again on the next visit', async () => {
    chain.consents = { B: 'throw' }
    await readPendingInvites(sdk, 'testnet', 'ME', [repo('B')], {}, NOW)
    chain.consents = { B: [{ identity: 'X', createdAt: NOW - 10 }] }
    const rows = await readPendingInvites(sdk, 'testnet', 'ME', [repo('B')], {}, NOW + 1)
    expect(rows.map((r) => r.identity)).toEqual(['X'])
  })
})

describe('someone added, then removed elsewhere', () => {
  it('is not ready to join once this browser saw them a member', async () => {
    chain.consents = { A: [{ identity: 'X', createdAt: NOW - 10 }] }
    chain.members = { A: ['X'] }
    expect(await readPendingInvites(sdk, 'testnet', 'ME', [repo('A')], {}, NOW)).toEqual([])
    chain.members = {}
    const marks = await loadInviteMarks('testnet', 'ME')
    expect(marks).toEqual({ 'A:X': NOW - 10 })
    expect(await readPendingInvites(sdk, 'testnet', 'ME', [repo('A')], marks, NOW)).toEqual([])
  })

  it('is told by their copy of the members key, public repos included, and asks again only by agreeing again', async () => {
    chain.consents = { A: [{ identity: 'X', createdAt: NOW - 10 }], B: [{ identity: 'X', createdAt: NOW - 10 }, { identity: 'Y', createdAt: NOW - 10 }] }
    chain.held = ['X']
    const rows = await readPendingInvites(sdk, 'testnet', 'ME', [repo('A', { visibility: 'private' }), repo('B')], {}, NOW)
    expect(rows.map((r) => [r.repo.key, r.identity])).toEqual([['B', 'Y']])
    chain.consents = { A: [{ identity: 'X', createdAt: NOW + 5 }] }
    chain.held = []
    resetInviteCache()
    expect(await readPendingInvites(sdk, 'testnet', 'ME', [repo('A', { visibility: 'private' })], await loadInviteMarks('testnet', 'ME'), NOW + 6)).toHaveLength(1)
  })
})

describe('someone who agreed again after a removal', () => {
  it('shows once the member list, read before it, catches up', async () => {
    chain.consents = { A: [{ identity: 'X', createdAt: NOW - 10 }] }
    chain.members = { A: ['X'] }
    chain.memberAt = NOW - 500
    expect(await readPendingInvites(sdk, 'testnet', 'ME', [repo('A')], {}, NOW)).toEqual([])
    expect(await loadInviteMarks('testnet', 'ME')).toEqual({})
    const mine = [{ id: 'A', ownerId: 'ME', name: 'a', private: false }]
    expect(await readJoinRequests(sdk, 'testnet', 'ME', mine, {}, NOW)).toEqual({ rows: [], read: new Set(['A']), unsure: new Set(['A:X']) })
    chain.members = {}
    expect(await readPendingInvites(sdk, 'testnet', 'ME', [repo('A')], {}, NOW)).toHaveLength(1)
  })
})

describe('handled marks', () => {
  it('are kept per network and identity, capped to the newest, and go with the inbox', async () => {
    await markInviteHandled('testnet', 'ME', 'R', 'X', 5)
    await markInviteHandled('testnet', 'ME', 'R', 'Y', 7)
    expect(await loadInviteMarks('testnet', 'ME')).toEqual({ 'R:X': 5, 'R:Y': 7 })
    expect(await loadInviteMarks('mainnet', 'ME')).toEqual({})
    for (let i = 0; i < MAX_INVITE_MARKS; i++) await markInviteHandled('testnet', 'ME', 'S', `I${i}`, 100 + i)
    const marks = await loadInviteMarks('testnet', 'ME')
    expect(Object.keys(marks)).toHaveLength(MAX_INVITE_MARKS)
    expect(marks['R:X']).toBeUndefined()
    await clearInbox('testnet', 'ME')
    expect(await loadInviteMarks('testnet', 'ME')).toEqual({})
  })
})

describe('inviteHandled', () => {
  it('needs a mark, also for a consent whose time a node left out', () => {
    const consent = { identity: 'I', createdAt: 0 } as Parameters<typeof inviteHandled>[2]
    expect(inviteHandled({}, 'R', consent)).toBe(false)
    expect(inviteHandled({ 'R:I': 5 }, 'R', { ...consent, createdAt: 5 })).toBe(true)
    expect(inviteHandled({ 'R:I': 5 }, 'R', { ...consent, createdAt: 6 })).toBe(false)
  })
})
