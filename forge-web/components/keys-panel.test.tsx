// @vitest-environment jsdom
/**
 * Settings → This browser's key on testnet: renewal is offered as the next step only when it is
 * due, or for a key a wallet granted, and in the way the key was made. Sign out asks first and
 * forgets the key, the same from Settings and the account menu.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useUiStore } from '@/hooks/use-ui-store'

const ID = '9r27eDsuXEqoMNymW1A2MKFrpBhzSkepVKwXrGzq9dUD'
const session = vi.hoisted(() => ({
  network: 'testnet',
  origin: null as string | null,
  storage: 'vault' as 'vault' | 'session',
  low: false,
  unlimited: false,
  forget: vi.fn(async () => undefined),
  logout: vi.fn(),
}))

vi.mock('@/lib/constants', async (orig) => {
  const real = await orig<typeof import('@/lib/constants')>()
  return { ...real, ACTIVE_NETWORK: { ...real.ACTIVE_NETWORK, get network() { return session.network } } }
})
vi.mock('@/components/pending-renewal', () => ({ PendingRenewal: () => null }))
vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({
    identity: ID,
    keyId: 3,
    heldOnly: [],
    keyLimits: { remaining: 400_000_000n, total: 500_000_000n, expiresAt: Date.UTC(2027, 2, 6) },
    storage: session.storage,
    funds: session.low ? { level: 'low', reason: 'key-expiry', spendable: 1n } : { level: 'comfortable', reason: null, spendable: 1n },
    balance: '2644496260',
    logout: session.logout,
    forget: session.forget,
    isLoading: false,
    grants: null,
    unlimitedKey: session.unlimited,
    unboundedKey: false,
    origin: session.origin,
  }),
}))

const { KeysPanel } = await import('./keys-panel')
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  session.network = 'testnet'
  session.origin = null
  session.storage = 'vault'
  session.low = false
  session.unlimited = false
  session.forget.mockClear()
  session.logout.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => useUiStore.getState().closeLogin())
  act(() => root.unmount())
  host.remove()
})

async function show(): Promise<void> {
  await act(async () => root.render(<KeysPanel />))
}
const button = (testId: string): HTMLButtonElement | null => host.querySelector(`[data-testid="${testId}"]`)
const masterActions = (): HTMLDetailsElement => host.querySelector<HTMLDetailsElement>('[data-testid="key-master-actions"]')!
const primaries = (): string[] =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.className.includes('bg-forge-700')).map((b) => b.textContent?.trim() ?? '')

describe('renewal (fresh key made in this browser)', () => {
  it('offers no renewal and no primary button while the key is far from due', async () => {
    await show()
    expect(button('key-renew-in-wallet')).toBeNull()
    expect(primaries()).toEqual([])
    expect(button('key-renew')?.textContent).toMatch(/Renew key/)
    // Top up, renew and revoke wait in one closed disclosure; Lock and Sign out stay in view.
    expect(masterActions().open).toBe(false)
    expect(masterActions().querySelector('summary')?.textContent).toBe('Top up, renew or revoke this key')
    expect(masterActions().contains(button('key-renew'))).toBe(true)
    expect(masterActions().contains(button('key-sign-out'))).toBe(false)
  })

  it('makes "Renew key" the next step once due, with the wallet as the quieter way', async () => {
    session.low = true
    await show()
    expect(primaries()).toEqual(['Renew key'])
    expect(masterActions().open).toBe(true)
    expect(button('key-renew-in-wallet')?.className).not.toMatch(/bg-forge-700/)
    act(() => button('key-renew')!.click())
    expect(useUiStore.getState().loginView).toBe('renew')
  })
})

describe('renewal on mainnet', () => {
  it('keeps the recovery-phrase actions folded even when the key is due', async () => {
    session.network = 'mainnet'
    session.low = true
    await show()
    expect(masterActions().open).toBe(false)
    expect(masterActions().querySelector('summary')?.textContent).toMatch(/needs your recovery phrase or identity file/)
  })
})

describe('renewal (key a wallet granted)', () => {
  it('shows where to disconnect a mainnet wallet key outside Advanced', async () => {
    session.network = 'mainnet'
    session.origin = 'app-connect'
    await show()
    const line = [...host.querySelectorAll('p')].find((p) => p.textContent?.includes('More → Tools → Connections and disconnect Dash Forge'))
    expect(line?.textContent).toContain('To disable this key in DashPay for Android')
    expect(line!.closest('details')).toBeNull()
  })

  it('offers "Renew in your wallet" but not as the primary while not due', async () => {
    session.origin = 'app-connect'
    await show()
    expect(button('key-renew-in-wallet')).not.toBeNull()
    expect(primaries()).toEqual([])
    expect(button('key-renew')?.textContent).toMatch(/Renew with identity file/)
  })

  it('makes "Renew in your wallet" the primary once due', async () => {
    session.origin = 'app-connect'
    session.low = true
    await show()
    expect(primaries()).toEqual(['Renew in your wallet'])
    act(() => button('key-renew-in-wallet')!.click())
    expect(useUiStore.getState().loginView).toBe('wallet-renew')
  })
})

describe('renewal (unlimited wallet key)', () => {
  it('is replaced, not renewed: one primary, no renewal beside it', async () => {
    session.origin = 'app-connect'
    session.unlimited = true
    session.low = true
    await show()
    expect(button('key-renew-in-wallet')).toBeNull()
    expect(primaries()).toEqual(['Replace with a limited key'])
  })
})

describe('sign out', () => {
  it('asks first, then forgets the key', async () => {
    await show()
    const signOut = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Sign out')!
    await act(async () => signOut.click())
    await act(async () => Promise.resolve())
    const confirm = document.querySelector<HTMLButtonElement>('[data-testid="confirm-action"]')
    expect(confirm?.textContent).toBe('Forget key')
    expect(session.forget).not.toHaveBeenCalled()
    await act(async () => confirm!.click())
    expect(session.forget).toHaveBeenCalledWith(ID)
  })

  it('drops a pasted key at once', async () => {
    session.storage = 'session'
    await show()
    const signOut = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Sign out')!
    await act(async () => signOut.click())
    expect(session.logout).toHaveBeenCalled()
    expect(session.forget).not.toHaveBeenCalled()
  })
})
