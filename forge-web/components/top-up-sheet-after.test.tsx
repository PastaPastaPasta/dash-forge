// @vitest-environment jsdom
/**
 * The top-up sheet once a top-up lands (2026-12-06 re-walk, a-50: "Topped up: your balance is
 * now 0.02173" under "does not cover this write (short by 0.001746)"): it recomputes from the
 * balance now. Covered: the shortfall goes and Continue takes the user back to the write; still
 * short: the shortfall left. Opened ahead of any write: the balance and the key's cap read the
 * new balance, and Done closes it.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useUiStore } from '@/hooks/use-ui-store'

const auth = vi.hoisted(() => ({ balance: '982300000', remaining: 4_000_000_000n as bigint, refreshBalance: vi.fn(async () => undefined) }))
vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({
    identity: '9r27eDsuXEqoMNymW1A2MKFrpBhzSkepVKwXrGzq9dUD',
    storage: 'vault',
    origin: null,
    balance: auth.balance,
    keyLimits: { remaining: auth.remaining, total: 5_000_000_000n, expiresAt: null },
    funds: { level: 'low', reason: 'balance', spendable: BigInt(auth.balance) },
    refreshBalance: auth.refreshBalance,
  }),
}))
// The flow is covered in lib/auth/identity-top-up.test.ts; here it only reports the balance a top-up answered.
const landed = vi.hoisted(() => ({ balance: 0n as bigint | null }))
vi.mock('@/components/identity-top-up-flow', () => ({
  IdentityTopUpFlow: ({ onToppedUp }: { onToppedUp?: (b: bigint | null) => void }) => (
    <button type="button" data-testid="land-top-up" onClick={() => onToppedUp?.(landed.balance)}>
      land
    </button>
  ),
}))
vi.mock('@/components/ui/fiat-note', () => ({ FiatNote: () => null }))

const { TopUpSheet } = await import('./top-up-sheet')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
const q = (id: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const text = (): string => document.body.textContent ?? ''
const render = (): void => act(() => root.render(<TopUpSheet />))
// The re-walk's write: needed 0.011569 DASH with 0.009823 there.
const SHORT = { blocker: 'balance' as const, measuredAdmission: true as const, shortfall: 174_600_000n, need: 1_156_900_000n }

beforeEach(() => {
  landed.balance = 0n
  auth.balance = '982300000'
  auth.remaining = 4_000_000_000n
  auth.refreshBalance.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  render()
})
afterEach(() => {
  act(() => useUiStore.getState().closeTopUp())
  act(() => root.unmount())
  host.remove()
})

describe('the top-up sheet after a top-up', () => {
  it('before: the balance it opened at and the shortfall, with the top-up and no Continue', () => {
    act(() => useUiStore.getState().openTopUp(SHORT))
    expect(text()).toContain("Your identity's balance (0.009823 DASH) does not cover this write (short by 0.001746 DASH)")
    expect(text()).toContain('Dash Platform needs about 0.011569 DASH available to accept it. The final charge can be lower.')
    expect(q('top-up-next')).toBeNull()
    expect(q('top-up-coverage')).not.toBeNull()
  })

  it('a top-up that covers the write: no shortfall or old balance, and Continue reads the balance then closes the sheet', async () => {
    act(() => useUiStore.getState().openTopUp(SHORT))
    // The session's read is still behind the top-up: the top-up's own answer stands.
    landed.balance = 2_173_000_000n
    act(() => q('land-top-up')!.click())
    expect(text()).toContain("Your identity's balance (0.02173 DASH) now covers this write.")
    expect(text()).not.toMatch(/short by|0\.009823|does not cover/)
    expect(q('top-up-coverage')).toBeNull()
    expect(text()).not.toContain('Other ways to top up')
    expect(q('top-up-next')!.textContent).toBe('Continue')
    // The write checks the session's balance again, so Continue reads it first.
    await act(async () => q('top-up-next')!.click())
    expect(auth.refreshBalance).toHaveBeenCalledTimes(1)
    expect(useUiStore.getState().topUp).toBeNull()
  })

  it('keeps the renewal and write target until funded, then continues straight to the key', async () => {
    auth.balance = '0'
    render()
    act(() => useUiStore.getState().openTopUp({ blocker: 'balance', keyBlocker: 'key-expiry', need: 172_000_000n, shortfall: 172_000_000n }))
    expect(text()).toContain('a new key and this write (short by 0.00172 DASH)')
    expect(text()).not.toContain('Dash Platform needs')
    landed.balance = 144_000_000n
    act(() => q('land-top-up')!.click())
    expect(q('top-up-next')).toBeNull()
    landed.balance = 172_000_000n
    act(() => q('land-top-up')!.click())
    expect(text()).toContain('now covers a new key and this write')
    await act(async () => q('top-up-next')!.click())
    expect(useUiStore.getState().topUp?.blocker).toBe('key-expiry')
  })

  it('a top-up that still falls short: the shortfall left, no Continue', () => {
    act(() => useUiStore.getState().openTopUp(SHORT))
    landed.balance = 1_000_000_000n
    act(() => q('land-top-up')!.click())
    expect(text()).toContain("Your identity's balance (0.01 DASH) does not cover this write (short by 0.001569 DASH)")
    expect(q('top-up-next')).toBeNull()
  })

  it('a refusal measured on Platform while the session balance is stale-high stays short until the funds change', () => {
    auth.balance = '1000000000'
    render()
    act(() => useUiStore.getState().openTopUp({ blocker: 'balance', shortfall: 100_000_000n, need: 700_000_000n }))
    expect(text()).toContain('(short by 0.001 DASH)')
    expect(q('top-up-next')).toBeNull()
  })

  it('an empty balance (no requirement known): after the top-up, the new balance and Continue, never "does not cover"', () => {
    auth.balance = '0'
    render()
    act(() => useUiStore.getState().openTopUp({ blocker: 'balance' }))
    expect(text()).toContain('does not cover this write')
    landed.balance = 2_173_000_000n
    act(() => q('land-top-up')!.click())
    expect(text()).toContain("Your identity's balance is now 0.02173 DASH.")
    expect(text()).not.toContain('does not cover')
    expect(q('top-up-next')!.textContent).toBe('Continue')
  })

  it('opened ahead of any write: the balance and the key cap read the new balance, and Done closes it', () => {
    auth.remaining = 5_000_000_000n
    render()
    act(() => useUiStore.getState().openTopUp())
    expect(text()).toContain("Your identity's balance is 0.009823 DASH")
    expect(q('key-funds-line')!.textContent).toContain('capped by your 0.009823 DASH balance')
    expect(q('top-up-next')).toBeNull()
    landed.balance = 2_173_000_000n
    act(() => q('land-top-up')!.click())
    expect(text()).toContain("Your identity's balance is 0.02173 DASH")
    expect(q('key-funds-line')!.textContent).toContain('capped by your 0.02173 DASH balance')
    expect(text()).not.toContain('0.009823')
    expect(q('top-up-next')!.textContent).toBe('Done')
  })

  it('a new sheet starts from its own balance, not an earlier top-up', () => {
    act(() => useUiStore.getState().openTopUp(SHORT))
    landed.balance = 2_173_000_000n
    act(() => q('land-top-up')!.click())
    act(() => useUiStore.getState().closeTopUp())
    act(() => useUiStore.getState().openTopUp({ blocker: 'balance', shortfall: 50_000_000n, need: 1_032_300_000n }))
    expect(text()).toContain('(short by 0.0005 DASH)')
    expect(q('top-up-next')).toBeNull()
  })
})
