import { beforeEach, describe, expect, it, vi } from 'vitest'

const chain = vi.hoisted(() => ({
  consents: {} as Record<string, { identity: string; createdAt: number }[] | 'throw'>,
  members: {} as Record<string, string[]>,
  consentReads: 0,
  memberReads: 0,
}))
vi.mock('../repo', async (orig) => ({
  ...(await orig<object>()),
  readConsentRows: async (_sdk: unknown, repo: { repoId: string }) => {
    chain.consentReads++
    const rows = chain.consents[repo.repoId] ?? []
    if (rows === 'throw') throw new Error('node down')
    return rows
  },
  readMembershipsCached: async (_sdk: unknown, repo: { repoId: string }) => {
    chain.memberReads++
    return (chain.members[repo.repoId] ?? []).map((identity) => ({ identity, role: 'writer', createdAt: 1 }))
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
  readPendingInvites,
  resetInviteCache,
} from './home-invites'

const NOW = 1_800_000_000_000
const sdk = {} as EvoSDK
const repo = (key: string, over: Partial<DiscoveredRepo> = {}): DiscoveredRepo => ({ key, ownerId: 'ME', name: key, slug: key, description: '', createdAt: 0, visibility: 'public', ...over })

beforeEach(() => {
  Object.assign(chain, { consents: {}, members: {}, consentReads: 0, memberReads: 0 })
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
    expect([chain.consentReads, chain.memberReads]).toEqual([2, 1])
    await readPendingInvites(sdk, 'testnet', 'ME', [repo('A'), repo('B')], { 'B:X': NOW }, NOW + 1000)
    expect([chain.consentReads, chain.memberReads]).toEqual([2, 1])
    await readPendingInvites(sdk, 'testnet', 'ME', [repo('A'), repo('B')], {}, NOW + CONSENTS_TTL_MS)
    expect(chain.consentReads).toBe(4)
  })

  it('reads a failed repo again on the next visit', async () => {
    chain.consents = { B: 'throw' }
    await readPendingInvites(sdk, 'testnet', 'ME', [repo('B')], {}, NOW)
    chain.consents = { B: [{ identity: 'X', createdAt: NOW - 10 }] }
    const rows = await readPendingInvites(sdk, 'testnet', 'ME', [repo('B')], {}, NOW + 1)
    expect(rows.map((r) => r.identity)).toEqual(['X'])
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
