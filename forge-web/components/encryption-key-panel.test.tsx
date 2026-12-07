// @vitest-environment jsdom
/**
 * Importing the identity's encryption key in Settings is a key change for the passkeys that hold
 * the old one: this device's are encrypted again right after (`resealPlatformPasskeys`, no prompt),
 * and a failure of that never fails the import.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ID = '9r27eDsuXEqoMNymW1A2MKFrpBhzSkepVKwXrGzq9dUD'
const CORE = 'CoreContractIdForTestsOnly1111111111111111111'

const m = vi.hoisted(() => ({
  reseal: undefined as unknown as ReturnType<typeof vi.fn>,
  importKey: undefined as unknown as ReturnType<typeof vi.fn>,
}))

let scope: 'full' | 'signing' = 'full'
const guardState = { disabledReason: null as string | null, allow: true, checkCalls: 0 }
vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({ identity: ID, signer: { identityId: ID }, balance: '100000000000', storage: 'vault', unlockScope: scope, controller: { resealPlatformPasskeys: m.reseal } }),
}))
vi.mock('@/hooks/use-write-guard', () => ({
  useWriteGuard: () => ({
    disabledReason: guardState.disabledReason,
    check: () => {
      guardState.checkCalls += 1
      return guardState.allow
    },
    failed: (e: unknown) => String(e),
  }),
}))
vi.mock('@/components/auth/unlock-more', () => ({
  UnlockMore: ({ title, testId }: { title: string; testId: string }) => <div data-testid={testId}>{title}</div>,
}))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'devnet' }) }))
vi.mock('@/lib/constants', async (orig) => {
  const real = await orig<typeof import('@/lib/constants')>()
  return { ...real, NETWORKS: { ...real.NETWORKS, devnet: { ...real.NETWORKS.devnet, v2: { ...(real.NETWORKS.devnet.v2 ?? {}), core: CORE } } } }
})
vi.mock('@/lib/auth/vault', async (orig) => ({
  ...(await orig<typeof import('@/lib/auth/vault')>()),
  storedEncryptionKeyIds: async () => [],
  onEncryptionKeyChange: () => () => undefined,
}))
vi.mock('@/lib/auth/encryption-key', async (orig) => ({
  ...(await orig<typeof import('@/lib/auth/encryption-key')>()),
  importEncryptionKey: (...args: unknown[]) => m.importKey(...args),
}))

const { EncryptionKeyPanel } = await import('./encryption-key-panel')
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

async function importFromPhrase(): Promise<void> {
  await act(async () => root.render(<EncryptionKeyPanel />))
  await act(async () => {
    await Promise.resolve()
  })
  const words = host.querySelector<HTMLTextAreaElement>('#enc-phrase')!
  words.value = Array(12).fill('abandon').join(' ')
  const use = [...host.querySelectorAll('button')].find((b) => /Use my encryption key/.test(b.textContent ?? ''))!
  await act(async () => use.click())
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

beforeEach(() => {
  scope = 'full'
  guardState.disabledReason = null
  guardState.allow = true
  guardState.checkCalls = 0
  m.reseal = vi.fn(async () => ({ resealed: 1, needUpdate: 0 }))
  m.importKey = vi.fn(async () => 7)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('importing an encryption key in Settings', () => {
  it('encrypts this device’s passkeys again with it, without asking for a passkey', async () => {
    await importFromPhrase()
    expect(m.importKey).toHaveBeenCalledTimes(1)
    expect(host.textContent).toMatch(/encryption key 7 is stored in this browser/)
    // No id: this device's own passkeys, no prompt.
    expect(m.reseal).toHaveBeenCalledTimes(1)
    expect(m.reseal).toHaveBeenCalledWith()
  })

  it('a re-seal that fails does not fail the import', async () => {
    m.reseal.mockRejectedValueOnce(new Error('Platform is busy'))
    await importFromPhrase()
    expect(host.textContent).toMatch(/encryption key 7 is stored in this browser/)
    expect(host.querySelector('[role="alert"]')).toBeNull()
  })

  it('does not re-seal when no key was found to import', async () => {
    m.importKey.mockResolvedValueOnce(null)
    await importFromPhrase()
    expect(m.reseal).not.toHaveBeenCalled()
  })
})

describe('inline, where a private action asks for the key (New repo, a private repo)', () => {
  const INLINE = { title: 'Unlock to create a private repo', testId: 'setup', unlockTestId: 'new-private-unlock' }
  const render = async (): Promise<void> => {
    await act(async () => root.render(<EncryptionKeyPanel inline={INLINE} />))
    await act(async () => {
      await Promise.resolve()
    })
  }

  it('a tab holding only the signing key gets the shared unlock or protect prompt in place, with the asking title', async () => {
    scope = 'signing'
    await render()
    expect(host.querySelector('[data-testid="new-private-unlock"]')!.textContent).toBe('Unlock to create a private repo')
    expect(host.querySelector('[data-testid="encryption-key-panel"], #private-repos, h2')).toBeNull()
    expect(host.querySelector('#enc-phrase')).toBeNull()
    expect(host.textContent).not.toMatch(/Settings/)
  })

  it('once unlocked, the key is added right there and the caller is told', async () => {
    await render()
    expect(host.querySelector('[data-testid="setup"]')).not.toBeNull()
    expect(host.querySelector('#private-repos')).toBeNull()
    const words = host.querySelector<HTMLTextAreaElement>('#enc-phrase')!
    words.value = Array(12).fill('abandon').join(' ')
    const use = [...host.querySelectorAll('button')].find((b) => /Use my encryption key/.test(b.textContent ?? ''))!
    await act(async () => use.click())
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(m.importKey).toHaveBeenCalledTimes(1)
    expect(host.textContent).toMatch(/encryption key 7 is stored in this browser/)
  })

  it('Settings keeps its own card and title', async () => {
    scope = 'signing'
    await act(async () => root.render(<EncryptionKeyPanel />))
    expect(host.querySelector('#private-repos')).not.toBeNull()
    expect(host.querySelector('[data-testid="encryption-unlock"]')!.textContent).toBe('Unlock this tab to manage your encryption key')
  })

  it('guards on-chain encryption key registration with useWriteGuard', async () => {
    guardState.disabledReason = 'Balance is 0 — reading still works.'
    await act(async () => root.render(<EncryptionKeyPanel />))
    await act(async () => {
      await Promise.resolve()
    })
    const registerTab = [...host.querySelectorAll('[role="tab"]')].find((b) => /Register a new key/.test(b.textContent ?? '')) as HTMLButtonElement
    await act(async () => registerTab.click())
    const registerBtn = [...host.querySelectorAll('button')].find((b) => /Register and store/.test(b.textContent ?? '')) as HTMLButtonElement
    expect(registerBtn.disabled).toBe(true)
  })
})
