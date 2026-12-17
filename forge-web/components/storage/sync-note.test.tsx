// @vitest-environment jsdom
/**
 * The sync line right after "Turn on sync" in an unlocked tab: once the key is stored the first
 * sync runs (`syncing` with no earlier sync, then `synced`, the last step through the real session
 * store), and the line never asks for an unlock on the way. An unlocked tab whose sync key is not
 * read yet doesn't either; a tab that holds the signing key alone, or none, still does, without
 * claiming the settings stay on this device: it can't read whether sync is on.
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SyncOutcome } from '@/lib/user-sync/service'

const auth = vi.hoisted(() => ({ unlockScope: 'full' as 'full' | 'signing' | null }))
const ID = vi.hoisted(() => 'Owner11111111111111111111111111111111111111')
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'testnet' }) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: ID, signer: {}, balance: '100000000000', groupKey: true, vaults: [{ identityId: ID, methods: ['passphrase'] }], origin: null, unlockScope: auth.unlockScope, controller: { noteOwnKey: vi.fn() } }) }))
vi.mock('@/lib/auth/sync-key-move', () => ({ moveSyncKeyWithPhrase: vi.fn(), addSyncKeyWithPhrase: vi.fn(), turnOnSyncWithPhrase: vi.fn() }))

import { FOR_NOW_LINE, LOCKED_SUMMARY, SYNCING_LINE, SyncNote, UNLOCK_LINE, UNLOCK_UNKNOWN_LINE } from './sync-note'
import { turnOnSyncWithPhrase } from '@/lib/auth/sync-key-move'
import { formatDate } from '@/lib/view/format'
import { requestUserSync, setSyncSubject, type UserSyncStatus } from '@/lib/user-sync/session'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  auth.unlockScope = 'full'
  act(() => setSyncSubject(null, { kind: 'off' }))
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const note = (): string => document.querySelector('[data-testid="sync-note"]')?.textContent ?? ''

function show(status: UserSyncStatus): void {
  act(() => setSyncSubject(ID, status))
  act(() => root.render(<SyncNote />))
}

function deferred(): { readonly promise: Promise<SyncOutcome | null>; readonly resolve: (o: SyncOutcome) => void } {
  let resolve!: (o: SyncOutcome) => void
  const promise = new Promise<SyncOutcome | null>((r) => (resolve = r))
  return { promise, resolve }
}

describe('the sync line after turning sync on', () => {
  it('an unlocked tab: syncing, then synced, never "unlock"', async () => {
    const seen: string[] = []
    act(() => setSyncSubject(ID, { kind: 'local', syncedAt: null, firstKey: true }))
    act(() => root.render(<SyncNote />))
    // The turn-on stored the key: the driver starts the first sync, with no earlier sync to show.
    act(() => setSyncSubject(ID, { kind: 'syncing', syncedAt: null }))
    const first = deferred()
    let run!: Promise<void>
    act(() => {
      run = requestUserSync(ID, () => first.promise)
    })
    seen.push(note())
    expect(note()).toContain('Syncing with your identity')
    expect(note()).toContain(SYNCING_LINE)
    await act(async () => {
      first.resolve({ syncedAt: 1_700_000_000_000 } as SyncOutcome)
      await run
    })
    seen.push(note())
    expect(note()).toContain('Synced with your identity')
    for (const line of seen) expect(line).not.toMatch(/unlock/i)
  })

  it('an unlocked tab whose sync key is not read yet says nothing about unlocking', () => {
    show({ kind: 'local', syncedAt: null })
    expect(note()).toBe(`On this device only${FOR_NOW_LINE}`)
  })

  it.each(['signing', null] as const)('a tab unlocked %s that never synced here: unlock, in words true whether sync is on or off', (scope) => {
    auth.unlockScope = scope
    show({ kind: 'local', syncedAt: null })
    expect(note()).toContain(`${LOCKED_SUMMARY}${UNLOCK_UNKNOWN_LINE}`)
    expect(note()).not.toMatch(/this device only|stay on this device|other devices/i)
  })

  it('a reloaded tab (signing key only) on a device that synced: synced with your identity, and unlock to see them', () => {
    auth.unlockScope = 'signing'
    show({ kind: 'local', syncedAt: 1_700_000_000_000 })
    expect(note()).toContain(`Synced with your identity${UNLOCK_LINE} Last synced ${formatDate(1_700_000_000_000)}.`)
    expect(note()).not.toMatch(/this device only/i)
    expect(document.querySelector('[data-testid="sync-unlock"] input[type="password"]')).not.toBeNull()
  })

  it('the turn-on sheet stays until the tab takes the key, so "Turn on sync" never shows again under it', async () => {
    vi.mocked(turnOnSyncWithPhrase).mockResolvedValue({ keyId: 5, created: false, slots: 0, shares: 0, startedSlots: [], written: 0, credentials: false, walletKeyLeft: false, ownerAdded: false })
    show({ kind: 'local', syncedAt: null, firstKey: true })
    act(() => (document.querySelector('[data-testid="sync-turn-on"]') as HTMLButtonElement).click())
    ;(document.getElementById('sync-key-phrase') as HTMLTextAreaElement).value = 'words'
    await act(async () => (document.querySelector('[data-testid="sync-key-submit"]') as HTMLButtonElement).click())
    expect(turnOnSyncWithPhrase).toHaveBeenCalledTimes(1)
    // Landed, but the tab has not taken the key yet: the sheet still covers the old step.
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    act(() => setSyncSubject(ID, { kind: 'syncing', syncedAt: null }))
    await act(async () => {})
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.querySelector('[data-testid="sync-turn-on"]')).toBeNull()
    expect(note()).toContain(SYNCING_LINE)
  })

  it('a first sync that failed still says so', () => {
    show({ kind: 'error', syncedAt: null, message: 'node unreachable' })
    expect(note()).toContain('could not sync just now (node unreachable)')
    expect(note()).not.toMatch(/unlock|Syncing/)
  })
})
