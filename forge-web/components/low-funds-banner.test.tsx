// @vitest-environment jsdom
/**
 * The low-funds banner sends a key a wallet granted (App Connect) to be renewed in that wallet;
 * every other key keeps "Renew key" (the identity file).
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useUiStore } from '@/hooks/use-ui-store'
import { ACTIVE_NETWORK } from '@/lib/constants'

const ID = '9r27eDsuXEqoMNymW1A2MKFrpBhzSkepVKwXrGzq9dUD'
const session = vi.hoisted(() => ({ storage: 'vault' as 'session' | 'vault', origin: null as 'app-connect' | 'passkey' | null, reason: 'key-expiry' as 'key-expiry' | 'key-budget' | 'balance', level: 'low' as 'low' | 'empty' }))

vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({
    identity: ID,
    origin: session.origin,
    storage: session.storage,
    funds: { level: session.level, reason: session.reason, spendable: 1_000_000_000n },
  }),
}))

const { LowFundsBanner } = await import('./low-funds-banner')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
const main = (): HTMLButtonElement => host.querySelector<HTMLButtonElement>('[data-testid="low-funds-banner"] button')!

async function show(): Promise<void> {
  act(() => root.render(<LowFundsBanner />))
  await act(async () => Promise.resolve())
}

beforeEach(() => {
  session.origin = null
  session.storage = 'vault'
  session.reason = 'key-expiry'
  session.level = 'low'
  sessionStorage.clear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => useUiStore.getState().closeLogin())
  act(() => root.unmount())
  host.remove()
})

describe('the low-funds banner', () => {
  it("renews a wallet-granted key in the wallet", async () => {
    session.origin = 'app-connect'
    await show()
    expect(main().textContent).toBe('Renew in your wallet')
    act(() => main().click())
    expect(useUiStore.getState().loginView).toBe('wallet-renew')
  })

  it('offers both renewals for a key a passkey restored (its maker is unknown)', async () => {
    session.origin = 'passkey'
    await show()
    expect(main().textContent).toBe('Renew in your wallet')
    const withFile = host.querySelector<HTMLButtonElement>('[data-testid="low-funds-renew-with-file"]')!
    expect(withFile.textContent).toBe('Renew with identity file')
    act(() => main().click())
    expect(useUiStore.getState().loginView).toBe('wallet-renew')
    act(() => withFile.click())
    expect(useUiStore.getState().loginView).toBe('renew')
  })

  it('a wallet-granted key shows no second button', async () => {
    session.origin = 'app-connect'
    await show()
    expect(host.querySelector('[data-testid="low-funds-renew-with-file"]')).toBeNull()
  })

  it('also for an empty budget', async () => {
    session.origin = 'app-connect'
    session.reason = 'key-budget'
    session.level = 'empty'
    await show()
    expect(main().textContent).toBe('Renew in your wallet')
  })

  it('on testnet, a key this browser registered renews in the wallet first, the identity file beside it', async () => {
    expect(ACTIVE_NETWORK.network).toBe('testnet')
    await show()
    expect(main().textContent).toBe('Renew in your wallet')
    const withFile = host.querySelector<HTMLButtonElement>('[data-testid="low-funds-renew-with-file"]')!
    act(() => withFile.click())
    expect(useUiStore.getState().loginView).toBe('renew')
    act(() => main().click())
    expect(useUiStore.getState().loginView).toBe('wallet-renew')
  })

  it('offers import when the tab uses a pasted key', async () => {
    session.storage = 'session'
    await show()
    expect(main().textContent).toBe('Use a limited key instead')
    expect(host.textContent).not.toMatch(/renew/i)
    act(() => main().click())
    expect(useUiStore.getState().loginView).toBe('import')
  })

  it('a low balance is still a top-up, whatever the key came from', async () => {
    session.origin = 'app-connect'
    session.reason = 'balance'
    await show()
    expect(main().textContent).toBe('Top up')
  })
})
