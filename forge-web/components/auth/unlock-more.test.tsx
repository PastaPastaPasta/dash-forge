// @vitest-environment jsdom
/**
 * The "Unlock to …" passphrase is an uncontrolled input: React mirrors a controlled input's value
 * into the `value` attribute, which put the passphrase in the DOM.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ID = '9r27eDsuXEqoMNymW1A2MKFrpBhzSkepVKwXrGzq9dUD'
const FAKE_PASSPHRASE = 'fake-passphrase-not-real-123'
const unlockMore = vi.fn(async (_method: unknown) => undefined)
const protectKey = vi.fn(async (_protection: unknown): Promise<void> => undefined)
const passkey = vi.hoisted(() => ({ available: true, output: new Uint8Array([7, 7, 7]) }))
const enrollPasskey = vi.fn(async (_label: string) => ({ credentialId: new Uint8Array([1]), prfSalt: new Uint8Array([2]), output: passkey.output }) as { credentialId: Uint8Array; prfSalt: Uint8Array; output: Uint8Array } | null)

const session = vi.hoisted(() => ({ whole: false, methods: ['passphrase'] as string[], scope: 'signing' as 'signing' | 'full' }))
const logout = vi.fn()
vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({
    identity: session.whole ? null : ID,
    locked: session.whole,
    vaults: [{ identityId: ID, keyId: 6, createdAt: 0, methods: session.methods }],
    controller: { unlockMore },
    protectKey,
    isLoading: false,
    logout,
    unlockScope: session.whole ? null : session.scope,
  }),
}))
const dpns = vi.hoisted(() => ({ name: 'alice.dash' as string | undefined }))
vi.mock('@/hooks/use-dpns-name', () => ({ useDpnsName: () => dpns.name }))
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  passkeysAvailable: () => passkey.available,
  enrollPasskey: (label: string) => enrollPasskey(label),
}))

const { UnlockMore } = await import('./unlock-more')
const { offerDeferred } = await import('@/lib/auth/passkey-vault/offer')
const { ACTIVE_NETWORK } = await import('@/lib/constants')
const { useUiStore } = await import('@/hooks/use-ui-store')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

function type(el: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

beforeEach(() => {
  unlockMore.mockClear()
  protectKey.mockClear()
  enrollPasskey.mockClear()
  session.whole = false
  session.methods = ['passphrase']
  session.scope = 'signing'
  logout.mockClear()
  passkey.available = true
  dpns.name = 'alice.dash'
  passkey.output = new Uint8Array([7, 7, 7])
  useUiStore.getState().closeLogin()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('UnlockMore', () => {
  it('keeps the typed passphrase out of the DOM and still unlocks with it', async () => {
    act(() => root.render(<UnlockMore title="Unlock" />))
    const input = host.querySelector<HTMLInputElement>('#unlock-more-passphrase')!
    const submit = host.querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(submit.disabled).toBe(true)
    act(() => type(input, FAKE_PASSPHRASE))
    expect(input.getAttribute('value') ?? '').not.toContain(FAKE_PASSPHRASE)
    expect(document.body.innerHTML).not.toContain(FAKE_PASSPHRASE)
    expect(submit.disabled).toBe(false)
    await act(async () => submit.click())
    expect(unlockMore).toHaveBeenCalledWith({ passphrase: FAKE_PASSPHRASE })
    expect(input.value).toBe('')
  })

  it('over a fully locked session offers the header\'s Unlock, not a passphrase field (R8)', () => {
    session.whole = true
    act(() => root.render(<UnlockMore title="Unlock to read members-only content" />))
    expect(host.querySelector('input')).toBeNull()
    expect(useUiStore.getState().loginOpen).toBe(false)
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="unlock-more-open"]')!.click())
    expect(useUiStore.getState().loginOpen).toBe(true)
  })
})

describe('UnlockMore over a key kept by this browser alone', () => {
  const primaries = (): HTMLButtonElement[] => [...host.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.className.includes('bg-forge-700'))

  it('says why in one line and offers a single primary action', () => {
    session.methods = ['device']
    act(() => root.render(<UnlockMore title="Unlock to view this private repo" />))
    expect(host.textContent).toContain('Private repos, storage settings and wallet sign-ins need a passkey or passphrase on this key.')
    expect(primaries().map((b) => b.textContent!.trim())).toEqual(['Protect with a passkey'])
    expect(host.querySelector<HTMLDetailsElement>('[data-testid="unlock-more-protect-password"]')!.open).toBe(false)
  })

  it('protects and unlocks in one passkey gesture, and holds the backup offer for this page load', async () => {
    session.methods = ['device']
    const then = vi.fn()
    act(() => root.render(<UnlockMore title="Unlock" then={then} />))
    expect(offerDeferred(ACTIVE_NETWORK.network, ID)).toBe(false)
    // While the vault is resealed: the offer is already held back, and the passkey output still whole.
    const during: { deferred: boolean; output: number[] }[] = []
    protectKey.mockImplementationOnce(async (p) => {
      during.push({ deferred: offerDeferred(ACTIVE_NETWORK.network, ID), output: [...(p as { passkey: { output: Uint8Array } }).passkey.output] })
    })
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="unlock-more-protect-passkey"]')!.click())
    expect(enrollPasskey).toHaveBeenCalledTimes(1)
    expect(enrollPasskey).toHaveBeenCalledWith('alice.dash')
    expect(protectKey).toHaveBeenCalledTimes(1)
    expect(protectKey.mock.calls[0]![0]).toMatchObject({ passkey: { credentialId: new Uint8Array([1]) } })
    expect(then).toHaveBeenCalledTimes(1)
    expect(during).toEqual([{ deferred: true, output: [7, 7, 7] }])
    expect([...passkey.output]).toEqual([0, 0, 0])
  })

  it('opens the password route when the passkey cannot protect keys here', async () => {
    session.methods = ['device']
    enrollPasskey.mockResolvedValueOnce(null)
    act(() => root.render(<UnlockMore title="Unlock" />))
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="unlock-more-protect-passkey"]')!.click())
    expect(protectKey).not.toHaveBeenCalled()
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('Use a passphrase')
    expect(host.querySelector<HTMLDetailsElement>('[data-testid="unlock-more-protect-password"]')!.open).toBe(true)
  })

  it('without passkeys the password is the one primary action', async () => {
    session.methods = ['device']
    passkey.available = false
    act(() => root.render(<UnlockMore title="Unlock" />))
    expect(host.querySelector('[data-testid="unlock-more-protect-passkey"]')).toBeNull()
    expect(primaries().map((b) => b.textContent!.trim())).toEqual(['Protect with passphrase'])
    act(() => type(host.querySelector<HTMLInputElement>('#vault-passphrase')!, FAKE_PASSPHRASE))
    act(() => type(host.querySelector<HTMLInputElement>('#vault-passphrase-2')!, FAKE_PASSPHRASE))
    // Enter in the repeat field protects too.
    await act(async () => host.querySelector('#vault-passphrase-2')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(protectKey).toHaveBeenCalledWith({ passphrase: FAKE_PASSPHRASE })
  })

  it('a cancelled passkey says so once and opens the passphrase route', async () => {
    session.methods = ['device']
    enrollPasskey.mockRejectedValueOnce(new Error('The operation was cancelled.'))
    act(() => root.render(<UnlockMore title="Unlock" />))
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="unlock-more-protect-passkey"]')!.click())
    expect(protectKey).not.toHaveBeenCalled()
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('The operation was cancelled. Try again, or use a passphrase.')
    expect(host.querySelector<HTMLDetailsElement>('[data-testid="unlock-more-protect-password"]')!.open).toBe(true)
  })

  it('a failed protect shows why, does not go on, and still wipes the passkey output', async () => {
    session.methods = ['device']
    const then = vi.fn()
    protectKey.mockRejectedValueOnce(new Error('this key is already protected'))
    act(() => root.render(<UnlockMore title="Unlock" then={then} />))
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="unlock-more-protect-passkey"]')!.click())
    expect(then).not.toHaveBeenCalled()
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('this key is already protected')
    expect([...passkey.output]).toEqual([0, 0, 0])
  })

  it.skipIf(ACTIVE_NETWORK.network === 'mainnet')('its recovery route marks a tab holding only the signing key to lock on submit, so the lost unlock is never asked for', () => {
    act(() => root.render(<UnlockMore title="Unlock" />))
    const route = [...host.querySelectorAll('button')].find((b) => /Replace this key/.test(b.textContent ?? ''))!
    act(() => route.click())
    expect(logout).not.toHaveBeenCalled()
    expect(useUiStore.getState().loginView).toBe('import')
    expect(useUiStore.getState().loginLockFirst).toBe(true)
  })

  it.skipIf(ACTIVE_NETWORK.network === 'mainnet')('a tab holding the whole vault keeps its session on the recovery route', () => {
    session.scope = 'full'
    act(() => root.render(<UnlockMore title="Unlock" />))
    const route = [...host.querySelectorAll('button')].find((b) => /Replace this key/.test(b.textContent ?? ''))!
    act(() => route.click())
    expect(logout).not.toHaveBeenCalled()
    expect(useUiStore.getState().loginView).toBe('import')
    expect(useUiStore.getState().loginLockFirst).toBe(false)
  })
})
