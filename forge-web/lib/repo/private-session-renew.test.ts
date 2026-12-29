/** A quiet re-read opens a new session beside the one a page shows, and swaps it in only once it is read. */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { base58Encode } from '../auth/base58'
import type { RepoRef } from './index'
import type { PrivateSession } from './private-session'

vi.mock('../sdk', async (orig) => ({ ...(await orig<typeof import('../sdk')>()), queryAllDocuments: async () => [], queryDocuments: async () => [] }))
vi.mock('./members', async (orig) => ({ ...(await orig<object>()), readMembershipsCached: async () => [], readMemberships: async () => [] }))

const { closePrivateSessions, invalidatePrivateSession, loadPrivateSessionCached, renewPrivateSession } = await import('./private-session')

const id = (b: number): string => base58Encode(new Uint8Array(32).fill(b))
const REPO: RepoRef = { forge: { core: 'CORE', collab: 'COLLAB', community: 'COLLAB', group: 'GROUP' }, repoId: id(1), ownerId: id(2), name: 'secret', visibility: 'private' }
const SDK = {} as EvoSDK
const cached = (): Promise<PrivateSession> => loadPrivateSessionCached(SDK, REPO, 'testnet', id(3), null)

let next: PrivateSession
/** Renew, with `meanwhile` happening while the repo is read through the new session. */
const renew = (meanwhile: () => void): Promise<string> =>
  renewPrivateSession(SDK, REPO, 'testnet', id(3), null, async (s) => {
    next = s
    meanwhile()
    return 'read'
  })

beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  closePrivateSessions()
  vi.useRealTimers()
})

describe('renewPrivateSession', () => {
  it('caches the new session once it is read, and ends the old one a minute later', async () => {
    const old = await cached()
    expect(await renew(() => undefined)).toBe('read')
    expect((await cached()).id).toBe(next.id)
    expect(old.closed).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect([old.closed, next.closed]).toEqual([true, false])
  })

  it('leaves the old session alone when the read fails', async () => {
    const old = await cached()
    await expect(renew(() => { throw new Error('timed out') })).rejects.toThrow('timed out')
    await vi.advanceTimersByTimeAsync(60_000)
    expect([old.closed, next.closed]).toEqual([false, true])
    expect((await cached()).id).toBe(old.id)
  })

  it.each([
    ['a lock', closePrivateSessions],
    ['a member or key change', () => invalidatePrivateSession(REPO)],
  ])('%s meanwhile wins: neither session stays', async (_, meanwhile) => {
    const old = await cached()
    await expect(renew(meanwhile)).rejects.toThrow('opened again meanwhile')
    await vi.advanceTimersByTimeAsync(60_000)
    expect([old.closed, next.closed]).toEqual([true, true])
    expect([old.id, next.id]).not.toContain((await cached()).id)
  })
})
