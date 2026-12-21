// @vitest-environment jsdom
/**
 * Devices & keys, "Disable all other keys": the button offers exactly the keys that can be
 * disabled one by one (never this browser's key, the master, encryption or another app's), the
 * dialog names them, and one master-key signature sends them to the controller.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetMemoryStores } from '@/lib/idb'
import type { KeyRow } from '@/lib/auth/devices'

const ID = '9r27eDsuXEqoMNymW1A2MKFrpBhzSkepVKwXrGzq9dUD'
const WORDS = Array(12).fill('abandon').join(' ')

const row = (keyId: number, role: KeyRow['role'], o: Partial<KeyRow> = {}): KeyRow => ({
  keyId,
  role,
  kind: role === 'signing' || role === 'forge-contract' ? 'wallet' : role === 'forge' ? 'forge-limited' : 'other',
  bounds: role === 'signing' ? 'any contract' : 'Forge contract group',
  current: false,
  purpose: role === 'encryption' ? 1 : 0,
  level: role === 'master' ? 0 : 2,
  disabledAt: null,
  budgetTotal: null,
  budgetLeft: null,
  expiresAt: null,
  thisBrowser: false,
  ...o,
})

const rows: KeyRow[] = [
  row(0, 'master', { level: 0 }),
  row(1, 'signing'), // a wallet sign-in
  row(4, 'encryption'),
  row(9, 'forge', { thisBrowser: true, current: true }),
  row(10, 'forge'),
  row(11, 'forge-contract'), // the iOS wallet's key
  row(12, 'forge', { disabledAt: 5 }),
  row(14, 'other', { kind: 'other', bounds: 'contract group X' }),
]

const passkeys = vi.hoisted(() => ({ problem: 'Checking whether passkeys work on this page.' as string | null, rows: [] as { id: string; keyId: number; encryptionKey: boolean }[] }))
const auth = {
  disableIdentityKey: vi.fn(async (_input: unknown, _keyId: number, _o?: unknown): Promise<boolean> => true),
  identityKeys: vi.fn(async (): Promise<KeyRow[]> => rows),
  disableOtherKeys: vi.fn(async (_input: unknown, onProgress?: (done: number, total: number) => void): Promise<number[]> => {
    onProgress?.(4, 4)
    return [1, 10, 11, 14]
  }),
}

// One object for every render: the page reloads its keys whenever the controller changes.
const listPlatformPasskeys = async () => passkeys.rows
const none = async () => null
const session = {
  identity: ID,
  isLoading: false,
  newKeys: [] as { keyId: number }[],
  storage: 'vault' as const,
  get platformPasskeyProblem() {
    return passkeys.problem
  },
  vaults: [],
  listPlatformPasskeys,
  pendingPlatformPasskey: none,
  platformPasskeyLeftOut: async () => 0,
  controller: { identityKeys: auth.identityKeys, disableOtherKeys: auth.disableOtherKeys, disableIdentityKey: auth.disableIdentityKey },
}
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => session }))

const { DevicesKeys } = await import('./devices-keys')
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

function type(el: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}
const button = (text: RegExp): HTMLButtonElement => [...host.querySelectorAll('button')].find((b) => text.test(b.textContent ?? '')) as HTMLButtonElement
const render = async (): Promise<void> => {
  await act(async () => root.render(<DevicesKeys />))
}

beforeEach(() => {
  session.newKeys = []
  passkeys.problem = 'Checking whether passkeys work on this page.'
  passkeys.rows = []
  auth.disableIdentityKey.mockClear()
  resetMemoryStores()
  localStorage.clear()
  auth.identityKeys.mockClear()
  auth.disableOtherKeys.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
})

describe('Disable all other keys', () => {
  it('counts the keys it would disable and lists them in a confirm dialog', async () => {
    await render()
    expect(host.querySelector('[data-testid="disable-others"]')!.textContent).toMatch(/Disables the 4 authentication keys other than this browser's, wallet sign-ins/)
    expect(document.querySelector('[data-testid="disable-others-dialog"]')).toBeNull()
    await act(async () => button(/Disable all other keys/).click())
    const listed = [...document.querySelectorAll('[data-testid="disable-others-list"] li')].map((li) => li.getAttribute('data-key-id'))
    // Wallet sign-ins and another app's key are listed too; this browser's key, the master and
    // the encryption key are not.
    expect(listed).toEqual(['1', '10', '11', '14'])
    const kinds = [...document.querySelectorAll('[data-testid="disable-others-list"] li')].map((li) => li.getAttribute('data-kind'))
    expect(kinds).toEqual(['wallet', 'forge-limited', 'wallet', 'other'])
    expect(document.querySelector('[data-testid="disable-others-list"]')!.textContent).toMatch(/wallet sign-in: any contract/)
    expect(document.querySelector('[data-testid="disable-others-warning"]')!.textContent).toMatch(/wallet sign-in, for one\) will need to sign in again/)
    expect(document.querySelector('[data-testid="disable-others-encryption-note"] a')!.getAttribute('href')).toMatch(/#replacing-it-after-a-lost-device$/)
    expect(auth.disableOtherKeys).not.toHaveBeenCalled()
  })

  it('signs once with the master key and reloads the list', async () => {
    await render()
    await act(async () => button(/Disable all other keys/).click())
    act(() => button(/^Recovery phrase$/).click())
    act(() => type(document.querySelector('[data-testid="disable-others-dialog"] textarea')!, WORDS))
    await act(async () => button(/Sign & disable 4 keys/).click())
    expect(auth.disableOtherKeys).toHaveBeenCalledTimes(1)
    expect(auth.disableOtherKeys.mock.calls[0]![0]).toEqual({ mnemonic: WORDS })
    // The dialog closed and the page read the keys again.
    expect(document.querySelector('[data-testid="disable-others-dialog"]')).toBeNull()
    expect(auth.identityKeys).toHaveBeenCalledTimes(2)
  })

  it('a failure stays in the dialog and keeps nothing of the master key', async () => {
    auth.disableOtherKeys.mockRejectedValueOnce(new Error('Disabled 10 of 12 keys, then it stopped: timeout. Run it again to disable the rest.'))
    await render()
    await act(async () => button(/Disable all other keys/).click())
    act(() => button(/^Recovery phrase$/).click())
    act(() => type(document.querySelector('[data-testid="disable-others-dialog"] textarea')!, WORDS))
    await act(async () => button(/Sign & disable 4 keys/).click())
    expect(document.querySelector('[role="alert"]')!.textContent).toMatch(/Disabled 10 of 12 keys/)
    expect(document.querySelector<HTMLTextAreaElement>('[data-testid="disable-others-dialog"] textarea')!.value).toBe('')
  })

  it('offers nothing when no other key can be disabled', async () => {
    auth.identityKeys.mockResolvedValueOnce(rows.filter((r) => [0, 4, 9, 12].includes(r.keyId)))
    await render()
    expect(host.querySelector('[data-testid="disable-others"]')).toBeNull()
  })
})

describe('Disable one key, and the passkeys that hold it', () => {
  const settle = async (): Promise<void> => {
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
  }
  const disableRow = async (keyId: number): Promise<void> => {
    await render()
    await act(async () => host.querySelector<HTMLButtonElement>(`[data-key-id="${keyId}"] [data-testid="key-disable"]`)!.click())
    await settle()
  }
  const sign = async (): Promise<void> => {
    act(() => button(/^Recovery phrase$/).click())
    act(() => type(document.querySelector('[data-testid="disable-key-dialog"] textarea')!, WORDS))
    await act(async () => button(/Sign once & disable/).click())
  }

  it('shows the passkeys section only where passkeys are offered', async () => {
    await render()
    expect(host.querySelector('[data-testid="passkeys-section"]')).toBeNull()
    passkeys.problem = null
    act(() => root.unmount())
    root = createRoot(host)
    await render()
    await settle()
    expect(host.querySelector('[data-testid="passkeys-section"]')).not.toBeNull()
  })

  it('offers to remove the passkeys that hold the key, and sends the choice with the disable', async () => {
    passkeys.problem = null
    passkeys.rows = [{ id: 'a', keyId: 10, encryptionKey: false }, { id: 'b', keyId: 9, encryptionKey: false }]
    await disableRow(10)
    expect(document.querySelector('[data-testid="remove-passkeys-option"]')!.textContent).toMatch(/Also remove the passkey that holds this key/)
    await sign()
    expect(auth.disableIdentityKey).toHaveBeenCalledWith({ mnemonic: WORDS }, 10, { removePasskeys: true })
  })

  it('disables as before when no passkey holds the key', async () => {
    passkeys.problem = null
    passkeys.rows = [{ id: 'b', keyId: 9, encryptionKey: false }]
    await disableRow(10)
    expect(document.querySelector('[data-testid="remove-passkeys-option"]')).toBeNull()
    await sign()
    expect(auth.disableIdentityKey).toHaveBeenCalledWith({ mnemonic: WORDS }, 10)
  })

  it('clears rows and ignores stale in-flight key loads when the active identity switches', async () => {
    let resolveFirst!: (rows: KeyRow[]) => void
    auth.identityKeys.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
        }),
    )
    session.identity = ID
    await render()
    expect(host.querySelector('[data-testid="key-rows"]')).toBeNull()

    // Switch identity before first request resolves
    const otherRows = [row(0, 'master', { level: 0 }), row(22, 'forge', { thisBrowser: true, current: true })]
    auth.identityKeys.mockImplementationOnce(async () => otherRows)
    session.identity = 'OTHER_IDENTITY_ID'
    await render()
    await settle()
    expect(host.querySelector('[data-key-id="22"]')).not.toBeNull()

    // Now the stale first identity load resolves — must NOT overwrite OTHER_IDENTITY_ID's rows
    await act(async () => {
      resolveFirst(rows)
      await Promise.resolve()
    })
    expect(host.querySelector('[data-key-id="22"]')).not.toBeNull()
    expect(host.querySelector('[data-key-id="9"]')).toBeNull()
    session.identity = ID
  })
})

describe('Key list layout', () => {
  const ids = (sel: string): string[] => [...host.querySelectorAll(`${sel} [data-testid="key-row"]`)].map((li) => li.getAttribute('data-key-id')!)

  it('lists Forge keys compactly (this browser first) and tucks retired and other keys away', async () => {
    await render()
    expect(ids('[data-testid="forge-keys"] > ul')).toEqual(['9', '11', '10'])
    expect(ids('[data-testid="key-rows-retired"]')).toEqual(['12'])
    expect(host.querySelector('[data-testid="key-rows-retired"] summary')!.textContent).toBe('1 expired or disabled')
    expect(host.querySelector<HTMLDetailsElement>('[data-testid="key-rows-retired"]')!.open).toBe(false)
    const other = host.querySelector<HTMLDetailsElement>('[data-testid="other-keys"]')!
    expect(other.open).toBe(false)
    expect(other.querySelector('summary')!.textContent).toBe('Other keys on your identity (4)')
    expect(ids('[data-testid="other-keys"]')).toEqual(['0', '1', '4', '14'])
    expect(host.querySelector('[data-testid="forge-keys"]')!.textContent).not.toMatch(/Forge key with a budget/)
    expect(host.querySelector('[data-testid="forge-keys"] h2')!.textContent).toMatch(/Forge keys \(4\)/)
    expect(other.textContent).toMatch(/Master key\. Adds and disables keys/)
    expect(host.querySelector('[data-key-id="9"] [data-testid="key-disable"]')).toBeNull()
    expect(host.querySelector('[data-key-id="9"] [data-testid="key-revoke-link"]')!.getAttribute('href')).toMatch(/^\/settings\/?$/)
    expect(host.querySelector('[data-key-id="10"] [data-testid="key-disable"]')).not.toBeNull()
    expect(host.querySelector('[data-key-id="12"] [data-testid="key-disable"]')).toBeNull()
  })

  it('puts new Forge keys right after this browser\'s', async () => {
    session.newKeys = [{ keyId: 10 }]
    await render()
    expect(ids('[data-testid="forge-keys"] > ul')).toEqual(['9', '10', '11'])
    expect(host.querySelector('[data-key-id="10"]')!.textContent).toMatch(/New/)
  })

  it('opens the other keys when one of them is new', async () => {
    session.newKeys = [{ keyId: 14 }]
    await render()
    const other = host.querySelector<HTMLDetailsElement>('[data-testid="other-keys"]')!
    expect(other.open).toBe(true)
    expect(ids('[data-testid="other-keys"]')[0]).toBe('14')
    expect(host.querySelector('[data-key-id="14"]')!.textContent).toMatch(/New/)
  })

  it('says when a Forge key has no budget or never expires, and what kind it is', async () => {
    await render()
    expect(host.querySelector('[data-key-id="10"] [data-testid="key-row-meta"]')!.textContent).toBe('no budget · never expires')
    expect(host.querySelector('[data-key-id="11"] [data-testid="key-row-meta"]')!.textContent).toBe('wallet sign-in · Forge contract group · no budget · never expires')
  })

  it('opens the expired and disabled keys after disabling one, so it does not vanish', async () => {
    await render()
    await act(async () => host.querySelector<HTMLButtonElement>('[data-key-id="10"] [data-testid="key-disable"]')!.click())
    auth.identityKeys.mockResolvedValueOnce(rows.map((r) => (r.keyId === 10 ? { ...r, disabledAt: 6 } : r)))
    act(() => button(/^Recovery phrase$/).click())
    act(() => type(document.querySelector('[data-testid="disable-key-dialog"] textarea')!, WORDS))
    await act(async () => button(/Sign once & disable/).click())
    await act(async () => {
      await Promise.resolve()
    })
    const retired = host.querySelector<HTMLDetailsElement>('[data-testid="key-rows-retired"]')!
    expect(ids('[data-testid="key-rows-retired"]')).toEqual(['12', '10'])
    expect(retired.open).toBe(true)
  })
})
