// @vitest-environment jsdom
/**
 * While the devnet is moving (`NEXT_PUBLIC_DEVNET_NOTICE=moving`) the write guard refuses every
 * write with the reason, even for a signed-in identity with funds; otherwise it is unchanged.
 */

import { fundsState, type KeyLimits } from '@/lib/view/funds'
import { addCosts, admissionFor, previewCreate, previewCredits, sumPreviews, KEY_RENEW_CREDITS } from '@/lib/sdk/cost'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  paused: null as string | null,
  origin: null as 'app-connect' | null,
  grants: null as { core: boolean; collab: boolean; community: boolean; meta: boolean } | null,
  unlockScope: null as 'full' | 'signing' | null,
  balance: '1000000000',
  keyLimits: null as KeyLimits | null,
}))
const toast = vi.hoisted(() => vi.fn())
const openLogin = vi.hoisted(() => vi.fn())
const openTopUp = vi.hoisted(() => vi.fn())
const recheckSession = vi.hoisted(() => vi.fn())

vi.mock('@/lib/devnet-notice', () => ({ writesPausedReason: () => state.paused }))
vi.mock('@/hooks/use-toasts', () => ({ toast }))
vi.mock('@/hooks/use-ui-store', () => ({
  useUiStore: (select: (s: unknown) => unknown) => select({ openLogin, openTopUp }),
}))
vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({
    identity: 'id1',
    signer: {},
    balance: state.balance,
    funds: fundsState(BigInt(state.balance), state.keyLimits),
    keyLimits: state.keyLimits,
    grants: state.grants,
    refreshBalance: vi.fn(async () => undefined),
    recheckSession,
    origin: state.origin,
    resuming: false,
    unlockScope: state.unlockScope,
  }),
}))
import { ConsensusRefusal } from '@/lib/sdk/write'
import { useWriteGuard, type WriteGuard } from './use-write-guard'

let root: Root
let el: HTMLDivElement
let guard: WriteGuard
function Probe(): null {
  guard = useWriteGuard()
  return null
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  state.paused = null
  state.origin = null
  state.grants = null
  state.unlockScope = null
  state.balance = '1000000000'
  state.keyLimits = null
  openTopUp.mockClear()
  recheckSession.mockReset().mockResolvedValue(undefined)
  toast.mockClear()
  openLogin.mockClear()
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
  act(() => root.render(<Probe />))
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

describe('useWriteGuard while the devnet is moving', () => {
  it('lets a funded, signed-in write through when no move is under way', () => {
    expect(guard.check(1000)).toBe(true)
    expect(guard.disabledReason).toBeNull()
  })

  it('refuses the write with a toast naming the reason, and shows it on every disabled button', () => {
    state.paused = 'Writing is paused: this devnet was retired and Dash Forge moved to devnet sakura.'
    act(() => root.render(<Probe />))
    expect(guard.check(1000)).toBe(false)
    expect(toast).toHaveBeenCalledWith({ title: 'Writing is paused', detail: state.paused })
    expect(openLogin).not.toHaveBeenCalled()
    expect(guard.disabledReason).toBe(state.paused)
  })
})

describe('useWriteGuard after a write fails on a wallet-granted key', () => {
  const refusal = (code: number) => new ConsensusRefusal(code, `refused ${code}`, {}, false)

  it("reads the refusal as App Connect does: a revoked key opens the renew sheet with the wallet's words", () => {
    state.origin = 'app-connect'
    act(() => root.render(<Probe />))
    expect(guard.failed(refusal(20006))).toMatch(/^Your wallet revoked this browser's access/)
    expect(openTopUp).toHaveBeenCalledWith({ blocker: 'key-disabled' })
    expect(recheckSession).not.toHaveBeenCalled()
  })

  it('checks the session again after a write outside the key\'s bounds (20014), and survives a failed read', async () => {
    state.origin = 'app-connect'
    recheckSession.mockRejectedValue(new Error('offline'))
    act(() => root.render(<Probe />))
    guard.failed(refusal(20014))
    await Promise.resolve()
    expect(recheckSession).toHaveBeenCalledTimes(1)
  })

  it('leaves any other key as it was', () => {
    guard.failed(refusal(20014))
    expect(guard.failed(refusal(20006))).not.toMatch(/wallet revoked/)
    expect(recheckSession).not.toHaveBeenCalled()
  })
})

describe('useWriteGuard with a key from the older wallet code (one contract only)', () => {
  it('offers to replace the key (one wallet approval covers all of Forge), not a per-contract grant', () => {
    state.grants = { core: true, collab: false, community: false, meta: true }
    state.unlockScope = 'full'
    act(() => root.render(<Probe />))
    expect(guard.check(1000, 'core')).toBe(true)
    expect(guard.check(1000, 'community')).toBe(false)
    expect(openLogin).toHaveBeenCalledWith('wallet-replace')
  })

  it('asks a signing-only tab to unlock first (the grant may be sealed in the vault)', () => {
    state.grants = { core: true, collab: false, community: false, meta: true }
    state.unlockScope = 'signing'
    act(() => root.render(<Probe />))
    expect(guard.check(1000, 'collab')).toBe(false)
    expect(openLogin).toHaveBeenCalledWith('unlock')
  })
})

describe('useWriteGuard with an empty balance', () => {
  it("opens the top-up sheet with what the write needs, so it can tell once a top-up covers it", () => {
    state.balance = '0'
    act(() => root.render(<Probe />))
    expect(guard.check(1000)).toBe(false)
    expect(openTopUp).toHaveBeenCalledWith({ blocker: 'balance', shortfall: 1000n, need: 1000n })
  })

  it('sets aside the renewal fee so a single top-up funds both renewal and the issue', () => {
    const issue = sumPreviews([previewCreate('issue')])
    const admission = BigInt(issue.admit.balance)
    const renewal = BigInt(KEY_RENEW_CREDITS)
    state.keyLimits = { expiresAt: 1, remaining: null, total: null }
    state.balance = '0'
    act(() => root.render(<Probe />))
    expect(guard.check(issue)).toBe(false)
    expect(openTopUp).toHaveBeenLastCalledWith({ blocker: 'balance', keyBlocker: 'key-expiry', shortfall: admission + renewal, need: admission + renewal })

    state.balance = String(admission + renewal)
    act(() => root.render(<Probe />))
    expect(guard.check(issue)).toBe(false)
    expect(openTopUp).toHaveBeenLastCalledWith({ blocker: 'key-expiry' })

    state.balance = String(admission)
    state.keyLimits = null
    act(() => root.render(<Probe />))
    expect(guard.check(issue)).toBe(true)
  })

  it('asks once for the key fix and the write when the key has budget left but not enough', () => {
    const issue = sumPreviews([previewCreate('issue')])
    const admission = BigInt(issue.admit.balance)
    const renewal = BigInt(KEY_RENEW_CREDITS)
    state.keyLimits = { expiresAt: null, remaining: 1n, total: 500_000_000n }
    state.balance = '0'
    act(() => root.render(<Probe />))
    expect(guard.check(issue)).toBe(false)
    expect(openTopUp).toHaveBeenLastCalledWith({ blocker: 'balance', keyBlocker: 'key-budget', shortfall: admission + renewal, need: admission + renewal })

    state.balance = String(admission + renewal)
    act(() => root.render(<Probe />))
    expect(guard.check(issue)).toBe(false)
    expect(openTopUp).toHaveBeenLastCalledWith(expect.objectContaining({ blocker: 'key-budget' }))
  })

  it('opens the key sheet when renewal is funded, even if the issue alone would be short', () => {
    state.balance = String(KEY_RENEW_CREDITS)
    state.keyLimits = { expiresAt: null, remaining: 0n, total: 500_000_000n }
    act(() => root.render(<Probe />))
    expect(guard.check(previewCreate('issue'))).toBe(false)
    expect(openTopUp).toHaveBeenLastCalledWith({ blocker: 'key-budget' })
  })

  it('only describes a measured admission above the shown charge as a Platform requirement', () => {
    state.balance = '0'
    act(() => root.render(<Probe />))
    const issue = sumPreviews([previewCreate('issue')])
    expect(guard.check(issue)).toBe(false)
    expect(openTopUp.mock.lastCall?.[0]).toHaveProperty('measuredAdmission', true)
    for (const cost of [previewCredits(100), addCosts(issue), previewCreate('unmeasured'), previewCredits(1e9, admissionFor('issue', 0, 1e9), 100), previewCredits(100, { balance: 100, budget: 100, measured: true })]) {
      expect(guard.check(cost)).toBe(false)
      expect(openTopUp.mock.lastCall?.[0]).not.toHaveProperty('measuredAdmission')
    }
  })
})
