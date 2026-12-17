// @vitest-environment jsdom
/**
 * On mainnet no normal flow asks for the recovery phrase: the top-up sheet leads with DashPay (a
 * balance) or the wallet (a key), and every master-key action sits behind one closed disclosure.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useUiStore } from '@/hooks/use-ui-store'

const ID = '9r27eDsuXEqoMNymW1A2MKFrpBhzSkepVKwXrGzq9dUD'
const session = vi.hoisted(() => ({ origin: null as 'app-connect' | null, refreshed: 0, balance: '19312430240', afterRefresh: null as string | null }))

vi.mock('@/lib/constants', async (orig) => {
  const real = await orig<typeof import('@/lib/constants')>()
  return { ...real, ACTIVE_NETWORK: { ...real.ACTIVE_NETWORK, network: 'mainnet' } }
})
vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({
    identity: ID,
    storage: 'vault',
    origin: session.origin,
    balance: session.balance,
    keyLimits: { remaining: 4_000_000_000n, total: 5_000_000_000n, expiresAt: Date.UTC(2027, 0, 1) },
    funds: { level: 'comfortable', reason: null, spendable: 4_000_000_000n },
    refreshBalance: async () => {
      session.refreshed++
      if (session.afterRefresh !== null) session.balance = session.afterRefresh
    },
  }),
}))
vi.mock('@/components/identity-top-up-flow', () => ({ IdentityTopUpFlow: () => <div data-testid="identity-top-up" /> }))

const { TopUpSheet } = await import('./top-up-sheet')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
const q = (sel: string): HTMLElement | null => document.querySelector<HTMLElement>(sel)
const closedDisclosure = (testId: string): boolean => (q(`[data-testid="${testId}"]`) as HTMLDetailsElement | null)?.open === false

beforeEach(() => {
  session.origin = null
  session.refreshed = 0
  session.balance = '19312430240'
  session.afterRefresh = null
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root.render(<TopUpSheet />))
})
afterEach(() => {
  act(() => useUiStore.getState().closeTopUp())
  act(() => root.unmount())
  host.remove()
})

describe('the top-up sheet on mainnet', () => {
  it("a wallet's identity with a low balance: buy credits in the wallet and check again; the phrase top-up is collapsed", async () => {
    session.origin = 'app-connect'
    act(() => root.render(<TopUpSheet />))
    act(() => useUiStore.getState().openTopUp())
    expect(q('[data-testid="top-up-in-dashpay"]')!.textContent).toMatch(/DashPay or Dash Wallet/)
    await act(async () => q('[data-testid="top-up-check-again"]')!.click())
    expect(session.refreshed).toBe(1)
    expect(q('[data-testid="top-up-checked"]')!.textContent).toMatch(/Your balance is 0\.193124 DASH/)
    expect(closedDisclosure('top-up-other-ways')).toBe(true)
    expect(q('[data-testid="top-up-phrase"] [data-testid="identity-top-up"]')).not.toBeNull()
  })

  it('a write that did not fit: once Check again reads a balance that covers it, Continue replaces the old shortfall', async () => {
    session.origin = 'app-connect'
    session.balance = '982300000'
    act(() => root.render(<TopUpSheet />))
    act(() => useUiStore.getState().openTopUp({ blocker: 'balance', shortfall: 174_600_000n, need: 1_156_900_000n }))
    expect(document.body.textContent).toContain('short by 0.001746 DASH')
    session.afterRefresh = '2173000000'
    await act(async () => q('[data-testid="top-up-check-again"]')!.click())
    act(() => root.render(<TopUpSheet />))
    expect(document.body.textContent).toContain("Your identity's balance (0.02173 DASH) now covers this write.")
    expect(document.body.textContent).not.toContain('short by')
    expect(q('[data-testid="top-up-in-dashpay"]')).toBeNull()
    expect(q('[data-testid="top-up-check-again"]')).toBeNull()
    expect(q('[data-testid="top-up-next"]')!.textContent).toBe('Continue')
    expect(q('[data-testid="top-up-checked"]')).toBeNull()
    expect(q('[data-testid="top-up-other-ways"]')).toBeNull()
    expect(q('[data-testid="top-up-coverage"]')).toBeNull()
  })

  it('a sheet that knows no requirement keeps Check again and its steps when a read finds nothing new', async () => {
    session.origin = 'app-connect'
    session.balance = '0'
    act(() => root.render(<TopUpSheet />))
    act(() => useUiStore.getState().openTopUp({ blocker: 'balance' }))
    await act(async () => q('[data-testid="top-up-check-again"]')!.click())
    expect(q('[data-testid="top-up-next"]')).toBeNull()
    expect(q('[data-testid="top-up-check-again"]')).not.toBeNull()
    expect(q('[data-testid="top-up-in-dashpay"]')).not.toBeNull()
    expect(document.body.textContent).toContain('does not cover this write')
  })

  it('a check from an earlier sheet is not shown in the next one', async () => {
    session.origin = 'app-connect'
    act(() => root.render(<TopUpSheet />))
    act(() => useUiStore.getState().openTopUp())
    await act(async () => q('[data-testid="top-up-check-again"]')!.click())
    expect(q('[data-testid="top-up-checked"]')).not.toBeNull()
    act(() => useUiStore.getState().closeTopUp())
    act(() => useUiStore.getState().openTopUp())
    expect(q('[data-testid="top-up-checked"]')).toBeNull()
  })

  it('an identity no wallet holds: leads with its ID to top up from, never the phrase', () => {
    act(() => useUiStore.getState().openTopUp())
    expect(q('[data-testid="top-up-in-dashpay"]')).toBeNull()
    expect(q('[data-testid="top-up-by-id"]')).not.toBeNull()
    expect(document.body.textContent).toContain(ID)
    expect(closedDisclosure('top-up-other-ways')).toBe(true)
  })

  it("a wallet's key: Renew in your wallet leads; top-up and the identity file are collapsed", () => {
    session.origin = 'app-connect'
    act(() => root.render(<TopUpSheet />))
    act(() => useUiStore.getState().openTopUp({ blocker: 'key-budget' }))
    expect(q('[data-testid="renew-in-wallet"]')).not.toBeNull()
    expect(closedDisclosure('top-up-master-actions')).toBe(true)
  })

  it('any other key: signing in again with the wallet leads, never the phrase', () => {
    act(() => useUiStore.getState().openTopUp({ blocker: 'key-expiry' }))
    expect(q('[data-testid="renew-stays-live"]')).not.toBeNull()
    expect(closedDisclosure('top-up-master-actions')).toBe(true)
    act(() => q('[data-testid="sign-in-with-wallet"]')!.click())
    expect(useUiStore.getState().loginView).toBe('wallet')
    expect(useUiStore.getState().topUp).toBeNull()
  })
})
