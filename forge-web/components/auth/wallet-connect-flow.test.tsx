// @vitest-environment jsdom
/**
 * Wallet sign-in over an unfinished renewal whose key is locked: the renewal's passphrase input is
 * uncontrolled, so the typed passphrase never lands in the DOM's `value` attribute.
 *
 * App Connect v2, the only wallet sign-in (the older code is gone): the group check and the
 * locked-key check before the code, a plain "not offered here" where the chain cannot take it, the
 * poll cut short on focus and on the return page's message, the confirm step, and a renewal in the
 * wallet that granted the key (protection first, the old key's renewal mark ended on every way out
 * but a stored key).
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PendingRenewalChoiceError, PendingRenewalLockedError } from '@/lib/auth/controller'

const { ID, FORGE, v2, auth } = vi.hoisted(() => ({
  ID: '9r27eDsuXEqoMNymW1A2MKFrpBhzSkepVKwXrGzq9dUD',
  FORGE: { core: 'CoreContract111', collab: 'CollabContract111', community: 'CommunityContract111', group: 'Group111' },
  /** The App Connect v2 side of the fake chain and wallet. */
  v2: {
    available: false as boolean | null,
    released: true,
    /** What the fake wallet answers: resolve it from a test, or reject it. */
    pending: null as { resolve: (g: unknown) => void; reject: (e: Error) => void } | null,
    trigger: null as { fire: () => void } | null,
    awaited: 0,
    calls: [] as string[],
    /** The renewal request's private key, to see it spent. */
    renewalPriv: null as Uint8Array | null,
  },
  /** The signed-in session and controller the flow reads. */
  auth: {
    identity: null as string | null,
    unlockScope: null as 'full' | 'signing' | null,
    /** Where the signed-in key came from (a renewal's copy names the wallet only for its own key). */
    origin: 'app-connect' as 'dg' | 'app-connect' | 'passkey' | null,
    controller: {} as Record<string, unknown>,
  },
}))
const FAKE_VAULT_PASSPHRASE = 'fake-vault-passphrase-000'
const FAKE_RENEWAL_PASSPHRASE = 'fake-renewal-passphrase-789'
const adoptWalletKeys = vi.fn()
const forget = vi.fn()

vi.mock('@/lib/constants', async (importOriginal) => {
  const m = await importOriginal<typeof import('@/lib/constants')>()
  return { ...m, ACTIVE_NETWORK: { ...m.ACTIVE_NETWORK, v2: FORGE } }
})
vi.mock('@/lib/auth/connect', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/connect')>()),
  connectPlatform: async () => ({}),
  withPlatformRead: <T,>(p: Promise<T>) => p,
}))
vi.mock('@/lib/auth/app-connect-v2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/app-connect-v2')>()),
  appConnectSupport: async () => (v2.available === null ? null : { v2: v2.available, releasedWallet: v2.released }),
  readChainClock: async () => ({ timeMs: 1_800_000_000_000, protocolVersion: 14 }),
  newV2LoginRequest: () => {
    v2.calls.push('request')
    return fakeV2Request(null)
  },
  awaitV2Grant: (_sdk: unknown, _req: unknown, p: { trigger: { fire: () => void }; signal: AbortSignal }) => {
    v2.awaited++
    v2.trigger = p.trigger
    return new Promise((resolve, reject) => {
      v2.pending = { resolve, reject }
      // The real poll ends with an AbortError when the sheet closes or restarts.
      p.signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true })
    })
  },
}))
vi.mock('@/lib/auth/responder-profile', () => ({
  responderProfile: async () => ({ identityId: ID, name: null, namedAt: null, warnings: [] }),
}))
vi.mock('@/components/ui/qr', () => ({ Qr: ({ value }: { value: string }) => <figcaption data-testid="qr-value">{value}</figcaption> }))
vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({
    adoptWalletKeys,
    identity: auth.identity,
    forget,
    isLoading: false,
    vaults: [],
    unlockScope: auth.unlockScope,
    origin: auth.origin,
    controller: auth.controller,
  }),
}))

/** A v2 request as the (mocked) builder returns it; `hint`: the identity a renewal names. */
function fakeV2Request(hint: string | null): { appEphemeralPriv: Uint8Array } & Record<string, unknown> {
  return {
    request: { authBindings: [{ totalBudget: 5_000_000_000n, expiresAt: 1_807_776_000_000 }] },
    qrUri: 'dashpay://connect?v=2&n=d&r=qr',
    linkUri: 'dashpay://connect?v=2&n=d&r=link&cb=x',
    requestHash: new Uint8Array(20).fill(0xab),
    createdAt: Date.now(),
    expiresAt: Date.now() + 600_000,
    chainTimeAtCreation: 1_800_000_000_000,
    identityHint: hint,
    appEphemeralPriv: new Uint8Array(32).fill(7),
  }
}

const { WalletConnectFlow } = await import('./wallet-connect-flow')
const { offerDeferred } = await import('@/lib/auth/passkey-vault/offer')
const { ACTIVE_NETWORK } = await import('@/lib/constants')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

function type(el: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}
function byText(text: string): HTMLButtonElement {
  return [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)!
}
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await act(async () => Promise.resolve())
}

const checkGroup = vi.fn()
const walletSignInBlocker = vi.fn()
const walletRenewalRequest = vi.fn()
const endWalletRenewal = vi.fn()

beforeEach(() => {
  adoptWalletKeys.mockReset()
  v2.available = false
  v2.released = true
  v2.pending = null
  v2.trigger = null
  v2.awaited = 0
  v2.calls = []
  v2.renewalPriv = null
  auth.identity = null
  auth.unlockScope = null
  auth.origin = 'app-connect'
  checkGroup.mockReset().mockImplementation(async () => {
    v2.calls.push('group')
    return { unknown: [], unchecked: [], notice: null }
  })
  walletSignInBlocker.mockReset().mockImplementation(async () => {
    v2.calls.push('blocker')
    return null
  })
  walletRenewalRequest.mockReset().mockImplementation(async () => {
    v2.calls.push('renewal-request')
    const req = { ...fakeV2Request(ID), replacesKeyId: 7 }
    v2.renewalPriv = req.appEphemeralPriv
    return req
  })
  endWalletRenewal.mockReset()
  auth.controller = { checkGroup, walletSignInBlocker, walletRenewalRequest, endWalletRenewal }
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
let userAgent: { mockRestore: () => void } | undefined
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  userAgent?.mockRestore()
  userAgent = undefined
})

/** What the verified v2 grant is: the identity and its group-bound key (budget 0.05 DASH). */
const V2_GRANT = {
  identityId: ID,
  key: { keyId: 9, wif: 'wif', scope: { unbounded: false }, limits: { remaining: 5_000_000_000n, total: 5_000_000_000n, expiresAt: 1_807_776_000_000 } },
}
const q = (testId: string): HTMLElement | null => host.querySelector(`[data-testid="${testId}"]`)

describe('WalletConnectFlow: a locked unfinished renewal', () => {
  it('keeps the renewal passphrase out of the DOM and passes it on', async () => {
    v2.available = true
    adoptWalletKeys
      .mockRejectedValueOnce(new PendingRenewalChoiceError(7))
      .mockRejectedValueOnce(new PendingRenewalLockedError(7, ['passphrase'], false))
      .mockResolvedValueOnce(undefined)
    const onDone = vi.fn()
    act(() => root.render(<WalletConnectFlow onDone={onDone} />))
    await flush()
    await act(async () => v2.pending!.resolve(V2_GRANT))
    await flush()
    expect(host.querySelector('[data-testid="wallet-confirm"]')).not.toBeNull()
    act(() => q('wallet-confirm-me')!.click())
    act(() => type(host.querySelector<HTMLInputElement>('#vault-passphrase')!, FAKE_VAULT_PASSPHRASE))
    act(() => type(host.querySelector<HTMLInputElement>('#vault-passphrase-2')!, FAKE_VAULT_PASSPHRASE))
    expect(offerDeferred(ACTIVE_NETWORK.network, ID)).toBe(false)
    await act(async () => q('protect-password-save')!.click())
    // A passphrase was just chosen: the passkey backup offer waits for a later page load.
    expect(offerDeferred(ACTIVE_NETWORK.network, ID)).toBe(true)
    await act(async () => byText('Continue with the wallet').click())

    const input = host.querySelector<HTMLInputElement>('#renewal-passphrase')!
    expect(byText('Keep its key and continue').disabled).toBe(true)
    act(() => type(input, FAKE_RENEWAL_PASSPHRASE))
    expect(input.getAttribute('value') ?? '').not.toContain(FAKE_RENEWAL_PASSPHRASE)
    expect(document.body.innerHTML).not.toContain(FAKE_RENEWAL_PASSPHRASE)
    expect(byText('Keep its key and continue').disabled).toBe(false)
    await act(async () => byText('Keep its key and continue').click())
    expect(adoptWalletKeys).toHaveBeenLastCalledWith(ID, [V2_GRANT.key], expect.anything(), {
      origin: 'app-connect',
      discardPendingRenewal: true,
      renewalUnlock: { passphrase: FAKE_RENEWAL_PASSPHRASE },
    })
    expect(onDone).toHaveBeenCalled()
    expect(adoptWalletKeys).toHaveBeenCalledTimes(3)
  })
})


describe('WalletConnectFlow: App Connect v2 sign-in', () => {
  it('shows the v2 request first, after the group and locked-key checks, with one-approval terms', async () => {
    v2.available = true
    act(() => root.render(<WalletConnectFlow onDone={vi.fn()} />))
    await flush()
    expect(v2.calls).toEqual(['group', 'blocker', 'request'])
    expect(q('qr-value')!.textContent).toBe('dashpay://connect?v=2&n=d&r=qr')
    expect(q('approval-terms')!.textContent).toMatch(/One approval covers all of Forge, spending up to 0\.05\d* DASH/)
    expect(q('approval-terms')!.textContent).toMatch(/until /)
    if (ACTIVE_NETWORK.network === 'testnet') {
      expect(q('wallet-support')!.querySelector('a')?.href).toBe('https://github.com/dashpay/dash-wallet/releases/tag/v12.1.0')
      expect(q('wallet-support')!.textContent).toContain('Android testnet APK')
      expect(q('wallet-support')!.textContent).toContain('installs beside the store app')
    } else {
      expect(q('wallet-support')!.textContent).toMatch(/App Connect v2/)
    }
    expect(host.textContent).not.toMatch(/older code/i)
    expect(v2.awaited).toBe(1)
  })

  it.each([
    ['a desktop browser', 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0 Safari/537.36', false],
    ['a phone browser', 'Mozilla/5.0 (Linux; Android 14; Pixel 7) Chrome/131.0 Mobile Safari/537.36', true],
  ])('on %s, shows the QR, "Open in wallet" and "Copy link" together', async (_device, ua, phone) => {
    userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)
    v2.available = true
    act(() => root.render(<WalletConnectFlow onDone={vi.fn()} />))
    await flush()
    expect(q('qr-value')!.textContent).toBe('dashpay://connect?v=2&n=d&r=qr')
    expect(q('wallet-deep-link')!.getAttribute('href')).toBe('dashpay://connect?v=2&n=d&r=link&cb=x')
    expect(q('wallet-copy-link')).not.toBeNull()
    expect(host.querySelector('details [data-testid="qr-value"]')).toBeNull()
    // A phone leads with the button; a computer with the QR.
    const linkFirst = q('wallet-deep-link')!.compareDocumentPosition(q('qr-value')!) & Node.DOCUMENT_POSITION_FOLLOWING
    expect(Boolean(linkFirst)).toBe(phone)
  })

  it('at a protocol no released wallet reads, the code still shows and Details explains the upgrade', async () => {
    v2.available = true
    v2.released = false
    act(() => root.render(<WalletConnectFlow onDone={vi.fn()} />))
    await flush()
    expect(q('qr-value')).not.toBeNull()
    expect(q('wallet-support')!.textContent).toMatch(/Wallet sign-in is unverified on .* since its latest Platform upgrade/)
  })

  it('offers the install step from the code only when the sheet gives one', async () => {
    v2.available = true
    const onGetDashPay = vi.fn()
    act(() => root.render(<WalletConnectFlow onDone={vi.fn()} onGetDashPay={onGetDashPay} />))
    await flush()
    act(() => (q('wallet-get-dashpay') as HTMLButtonElement).click())
    expect(onGetDashPay).toHaveBeenCalledOnce()
    // Not where no released wallet reads the chain: the install step would lead to a wallet that can't sign in.
    v2.released = false
    act(() => root.render(<WalletConnectFlow key="unreleased" onDone={vi.fn()} onGetDashPay={onGetDashPay} />))
    await flush()
    expect(q('qr-value')).not.toBeNull()
    expect(q('wallet-get-dashpay')).toBeNull()
    act(() => root.render(<WalletConnectFlow onDone={vi.fn()} />))
    await flush()
    expect(q('wallet-get-dashpay')).toBeNull()
  })

  it('where v2 is not on offer, says so and shows no code (there is no older code to fall back on)', async () => {
    act(() => root.render(<WalletConnectFlow onDone={vi.fn()} />))
    await flush()
    expect(q('qr-value')).toBeNull()
    expect(host.querySelector('[role="alert"]')!.textContent).toMatch(/Wallet sign-in isn't available.*Choose another way\./)
    expect(v2.calls).toEqual([])
    expect(byText('Try again')).toBeDefined()
  })

  it('a protocol check Platform did not answer is an error to retry, not "not offered"', async () => {
    v2.available = null
    act(() => root.render(<WalletConnectFlow onDone={vi.fn()} />))
    await flush()
    expect(q('qr-value')).toBeNull()
    expect(host.querySelector('[role="alert"]')!.textContent).toMatch(/Couldn't read Platform/)
    expect(byText('Try again')).toBeDefined()
  })

  it('says v2 cannot be offered when the group check refuses', async () => {
    v2.available = true
    checkGroup.mockRejectedValueOnce(new Error('refusing to bind a key to this group'))
    act(() => root.render(<WalletConnectFlow onDone={vi.fn()} />))
    await flush()
    expect(q('qr-value')).toBeNull()
    expect(host.querySelector('[role="alert"]')!.textContent).toMatch(/Wallet sign-in isn't available/)
    expect(v2.awaited).toBe(0)
  })

  it('asks to unlock first when a locked vault holds a wallet key', async () => {
    v2.available = true
    walletSignInBlocker.mockResolvedValueOnce({ identityId: ID, message: 'Unlock the key stored for this identity first.' })
    const onUnlock = vi.fn()
    act(() => root.render(<WalletConnectFlow onDone={vi.fn()} onUnlock={onUnlock} />))
    await flush()
    expect(q('wallet-blocked')!.textContent).toContain('Unlock the key stored')
    expect(q('qr-value')).toBeNull()
    expect(v2.calls).not.toContain('request')
    await act(async () => byText('Unlock').click())
    expect(onUnlock).toHaveBeenCalledWith(ID)
    await act(async () => byText('Forget this key').click())
    await act(async () => byText('Cancel').click())
    expect(forget).not.toHaveBeenCalled()
    await act(async () => byText('Forget this key').click())
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="confirm-action"]')!.click())
    expect(forget).toHaveBeenCalledWith(ID)
    expect(v2.calls).toContain('request')
  })

  it('confirms who answered, shows the granted limits and the group notice, then stores it as App Connect\'s', async () => {
    v2.available = true
    checkGroup.mockResolvedValueOnce({ unknown: ['x'], unchecked: [], notice: 'The group also holds 1 contract this build does not know.' })
    const onDone = vi.fn()
    adoptWalletKeys.mockResolvedValue(undefined)
    act(() => root.render(<WalletConnectFlow onDone={onDone} />))
    await flush()
    await act(async () => v2.pending!.resolve(V2_GRANT))
    await flush()
    expect(q('wallet-confirm')).not.toBeNull()
    expect(q('granted-identity')!.getAttribute('title')).toBe(ID)
    expect(q('responder-warning')).toBeNull()
    expect(q('unlimited-key-warning')).toBeNull()
    expect(q('approval-terms')!.textContent).toMatch(/spending capped at 0\.05\d* DASH/)
    expect(q('group-notice')!.textContent).toContain('does not know')
    act(() => q('wallet-confirm-me')!.click())
    act(() => type(host.querySelector<HTMLInputElement>('#vault-passphrase')!, FAKE_VAULT_PASSPHRASE))
    act(() => type(host.querySelector<HTMLInputElement>('#vault-passphrase-2')!, FAKE_VAULT_PASSPHRASE))
    await act(async () => q('protect-password-save')!.click())
    expect(adoptWalletKeys).toHaveBeenCalledWith(ID, [V2_GRANT.key], expect.objectContaining({ passphrase: FAKE_VAULT_PASSPHRASE }), {
      discardPendingRenewal: false,
      origin: 'app-connect',
    })
    expect(onDone).toHaveBeenCalled()
  })

  it('keeps the key in this browser alone on "Skip for now", and starts over on "Not me"', async () => {
    v2.available = true
    const onDone = vi.fn()
    adoptWalletKeys.mockResolvedValue(undefined)
    act(() => root.render(<WalletConnectFlow onDone={onDone} />))
    await flush()
    await act(async () => v2.pending!.resolve(V2_GRANT))
    await flush()
    act(() => q('wallet-confirm-me')!.click())
    expect(q('wallet-protect')).not.toBeNull()
    expect(q('protect-why')!.textContent).toContain('needs a passkey or passphrase for private repos, members-only posts, storage settings and settings sync across visits.')
    await act(async () => q('protect-skip')!.click())
    expect(adoptWalletKeys).toHaveBeenCalledWith(ID, [V2_GRANT.key], { device: true }, { discardPendingRenewal: false, origin: 'app-connect' })
    expect(onDone).toHaveBeenCalled()
  })

  it('polls at once when the tab regains focus or becomes visible', async () => {
    v2.available = true
    act(() => root.render(<WalletConnectFlow onDone={vi.fn()} />))
    await flush()
    const fire = vi.spyOn(v2.trigger!, 'fire')
    act(() => void window.dispatchEvent(new Event('focus')))
    expect(fire).toHaveBeenCalledTimes(1)
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
    expect(fire).toHaveBeenCalledTimes(2)
  })

  it("polls at once when the return page reports this request, and ignores another's", async () => {
    v2.available = true
    act(() => root.render(<WalletConnectFlow onDone={vi.fn()} />))
    await flush()
    const fire = vi.spyOn(v2.trigger!, 'fire')
    const page = new BroadcastChannel('forge-app-connect')
    const acks: unknown[] = []
    page.onmessage = (e: MessageEvent) => acks.push(e.data)
    page.postMessage({ type: 'forge-app-connect-callback', requestHash: 'cd'.repeat(20), status: 'ok' })
    page.postMessage({ type: 'forge-app-connect-callback', requestHash: 'ab'.repeat(20), status: 'ok' })
    await new Promise((r) => setTimeout(r, 40))
    expect(fire).toHaveBeenCalledTimes(1)
    expect(acks).toEqual([{ type: 'forge-app-connect-ack', requestHash: 'ab'.repeat(20) }])
    page.close()
  })

  it('names a refusal and offers another try', async () => {
    v2.available = true
    act(() => root.render(<WalletConnectFlow onDone={vi.fn()} />))
    await flush()
    await act(async () => v2.pending!.reject(new Error('Two identities answered.')))
    await flush()
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('Two identities answered.')
    expect(byText('Try again')).toBeDefined()
  })
})

describe('WalletConnectFlow: App Connect v2, the edges', () => {
  it('shows a failed group read with Try again', async () => {
    v2.available = true
    checkGroup.mockRejectedValueOnce(new Error('Reading the contract group timed out'))
    act(() => root.render(<WalletConnectFlow onDone={vi.fn()} />))
    await flush()
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('timed out')
    expect(byText('Try again')).toBeDefined()
    expect(v2.awaited).toBe(0)
  })

  it('takes a failed request off screen and offers another try', async () => {
    v2.available = true
    act(() => root.render(<WalletConnectFlow onDone={vi.fn()} />))
    await flush()
    expect(q('qr-value')).not.toBeNull()
    await act(async () => v2.pending!.reject(new Error('The key your wallet sent has no spending limit or no expiry.')))
    await flush()
    // The spent code is gone; the error stands with Try again.
    expect(q('qr-value')).toBeNull()
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('no spending limit')
    await act(async () => byText('Try again').click())
    await flush()
    expect(v2.calls.filter((c) => c === 'request')).toHaveLength(2)
  })

  it('says what the wallet reported when it returns with a decline', async () => {
    v2.available = true
    act(() => root.render(<WalletConnectFlow onDone={vi.fn()} />))
    await flush()
    const page = new BroadcastChannel('forge-app-connect')
    page.postMessage({ type: 'forge-app-connect-callback', requestHash: 'ab'.repeat(20), status: 'declined' })
    await act(async () => new Promise((r) => setTimeout(r, 40)))
    expect(q('wallet-reported')!.textContent).toContain('Sign-in declined')
    page.close()
  })
})

describe('WalletConnectFlow: renew in the wallet that granted the key', () => {
  const fillProtection = (): void => {
    act(() => type(host.querySelector<HTMLInputElement>('#vault-passphrase')!, FAKE_VAULT_PASSPHRASE))
    act(() => type(host.querySelector<HTMLInputElement>('#vault-passphrase-2')!, FAKE_VAULT_PASSPHRASE))
  }

  it('chooses the protection before any request exists', async () => {
    auth.identity = ID
    act(() => root.render(<WalletConnectFlow mode="renew" onDone={vi.fn()} />))
    await flush()
    expect(q('wallet-renew-prepare')).not.toBeNull()
    expect(q('qr-value')).toBeNull()
    expect(walletRenewalRequest).not.toHaveBeenCalled()
    expect(byText('Continue to your wallet').disabled).toBe(false)
    fillProtection()
    expect(byText('Continue to your wallet').disabled).toBe(false)
    expect(walletRenewalRequest).not.toHaveBeenCalled()
  })

  it('shows the code, stores the new key as App Connect\'s and keeps the renewal mark until then', async () => {
    auth.identity = ID
    adoptWalletKeys.mockResolvedValue(undefined)
    const onDone = vi.fn()
    act(() => root.render(<WalletConnectFlow mode="renew" onDone={onDone} />))
    await flush()
    fillProtection()
    await act(async () => byText('Continue to your wallet').click())
    await flush()
    expect(walletRenewalRequest).toHaveBeenCalledTimes(1)
    expect(q('qr-value')!.textContent).toBe('dashpay://connect?v=2&n=d&r=qr')
    expect(host.textContent).toMatch(/Approve in your wallet/)
    expect(q('approval-terms')!.textContent).toMatch(/One approval covers all of Forge/)
    expect(endWalletRenewal).not.toHaveBeenCalled()
    await act(async () => v2.pending!.resolve(V2_GRANT))
    await flush()
    expect(adoptWalletKeys).toHaveBeenCalledWith(ID, [V2_GRANT.key], expect.objectContaining({ passphrase: FAKE_VAULT_PASSPHRASE }), {
      discardPendingRenewal: false,
      origin: 'app-connect',
    })
    expect(onDone).toHaveBeenCalled()
    // Stored: the controller already cleared the mark.
    expect(endWalletRenewal).not.toHaveBeenCalled()
  })

  it("a key this browser registered itself: the copy doesn't claim a wallet gave it", async () => {
    auth.identity = ID
    auth.origin = null
    act(() => root.render(<WalletConnectFlow mode="renew" onDone={vi.fn()} />))
    await flush()
    fillProtection()
    await act(async () => byText('Continue to your wallet').click())
    await flush()
    const terms = q('approval-terms')!.textContent
    expect(terms).toMatch(/Approve in the wallet that holds this identity/)
    expect(terms).not.toMatch(/gave this browser its key/)
  })

  it('ends the renewal when the sheet closes before the wallet answers', async () => {
    auth.identity = ID
    act(() => root.render(<WalletConnectFlow mode="renew" onDone={vi.fn()} />))
    await flush()
    fillProtection()
    await act(async () => byText('Continue to your wallet').click())
    await flush()
    await act(async () => {
      root.render(<></>)
    })
    // The poll ends with an abort; the renewal's mark goes with it.
    await act(async () => v2.pending!.reject(new DOMException('cancelled', 'AbortError')))
    await flush()
    expect(endWalletRenewal).toHaveBeenCalledWith(expect.objectContaining({ identityHint: ID, replacesKeyId: 7 }))
    expect(adoptWalletKeys).not.toHaveBeenCalled()
  })

  it('ends the renewal when the wallet refuses, and names why', async () => {
    auth.identity = ID
    act(() => root.render(<WalletConnectFlow mode="renew" onDone={vi.fn()} />))
    await flush()
    fillProtection()
    await act(async () => byText('Continue to your wallet').click())
    await flush()
    await act(async () => v2.pending!.reject(new Error("The key your wallet sent has no spending limit or no expiry. Forge didn't use it.")))
    await flush()
    expect(endWalletRenewal).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('no spending limit')
  })

  it('keeps a granted key that failed to store on screen, with the reason', async () => {
    auth.identity = ID
    adoptWalletKeys.mockRejectedValue(new Error('Another tab changed the key stored meanwhile.'))
    act(() => root.render(<WalletConnectFlow mode="renew" onDone={vi.fn()} />))
    await flush()
    fillProtection()
    await act(async () => byText('Continue to your wallet').click())
    await flush()
    await act(async () => v2.pending!.resolve(V2_GRANT))
    await flush()
    expect(q('wallet-renew-store')).not.toBeNull()
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('Another tab changed')
    expect(byText('Store the new key')).toBeDefined()
    // Not given up until the sheet closes.
    expect(endWalletRenewal).not.toHaveBeenCalled()
  })

  it('closing the sheet before the wallet request exists spends it and ends the renewal', async () => {
    auth.identity = ID
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    walletRenewalRequest.mockImplementation(async () => {
      await gate
      const req = { ...fakeV2Request(ID), replacesKeyId: 7 }
      v2.renewalPriv = req.appEphemeralPriv
      return req
    })
    act(() => root.render(<WalletConnectFlow mode="renew" onDone={vi.fn()} />))
    await flush()
    fillProtection()
    await act(async () => byText('Continue to your wallet').click())
    await flush()
    await act(async () => {
      root.render(<></>)
    })
    await act(async () => release())
    await flush()
    expect(v2.awaited).toBe(0)
    expect(endWalletRenewal).toHaveBeenCalledWith(expect.objectContaining({ identityHint: ID, replacesKeyId: 7 }))
    expect(v2.renewalPriv!.every((b) => b === 0)).toBe(true)
  })

  it('a granted key that cannot be stored yet is held for a decision, then stored', async () => {
    auth.identity = ID
    adoptWalletKeys.mockRejectedValueOnce(new PendingRenewalChoiceError(7)).mockResolvedValueOnce(undefined)
    const onDone = vi.fn()
    act(() => root.render(<WalletConnectFlow mode="renew" onDone={onDone} />))
    await flush()
    fillProtection()
    await act(async () => byText('Continue to your wallet').click())
    await flush()
    await act(async () => v2.pending!.resolve(V2_GRANT))
    await flush()
    // The wallet has disabled the old key: the new one is kept on screen, not dropped.
    expect(q('wallet-renew-store')).not.toBeNull()
    expect(q('pending-renewal-choice')).not.toBeNull()
    expect(onDone).not.toHaveBeenCalled()
    expect(endWalletRenewal).not.toHaveBeenCalled()
    await act(async () => byText('Continue with the wallet').click())
    await flush()
    expect(adoptWalletKeys).toHaveBeenLastCalledWith(ID, [V2_GRANT.key], expect.anything(), { discardPendingRenewal: true, origin: 'app-connect' })
    expect(onDone).toHaveBeenCalled()
    expect(endWalletRenewal).not.toHaveBeenCalled()
  })

  it('closing the sheet with the new key unstored ends the renewal', async () => {
    auth.identity = ID
    adoptWalletKeys.mockRejectedValue(new Error('The vault is locked.'))
    act(() => root.render(<WalletConnectFlow mode="renew" onDone={vi.fn()} />))
    await flush()
    fillProtection()
    await act(async () => byText('Continue to your wallet').click())
    await flush()
    await act(async () => v2.pending!.resolve(V2_GRANT))
    await flush()
    expect(q('wallet-renew-store')).not.toBeNull()
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('vault is locked')
    // Not a way out that unmounts the flow (it would drop the key): only a retry.
    expect(byText('Unlock')).toBeUndefined()
    expect(endWalletRenewal).not.toHaveBeenCalled()
    act(() => root.unmount())
    expect(endWalletRenewal).toHaveBeenCalledTimes(1)
    root = createRoot(host)
  })

  it('closing the sheet while the new key is being stored leaves the mark to that attempt', async () => {
    auth.identity = ID
    let fail: (e: Error) => void = () => undefined
    adoptWalletKeys.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          fail = reject
        }),
    )
    act(() => root.render(<WalletConnectFlow mode="renew" onDone={vi.fn()} />))
    await flush()
    fillProtection()
    await act(async () => byText('Continue to your wallet').click())
    await flush()
    await act(async () => v2.pending!.resolve(V2_GRANT))
    await flush()
    act(() => root.unmount())
    // Mid-store: another tab must keep treating the old key as replaced.
    expect(endWalletRenewal).not.toHaveBeenCalled()
    await act(async () => fail(new Error('Another tab changed the key stored meanwhile.')))
    expect(endWalletRenewal).toHaveBeenCalledTimes(1)
    root = createRoot(host)
  })

  it('asks a signing-only tab to unlock first', async () => {
    auth.identity = ID
    auth.unlockScope = 'signing'
    act(() => root.render(<WalletConnectFlow mode="renew" onDone={vi.fn()} />))
    await flush()
    expect(q('renew-unlock')).not.toBeNull()
    expect(walletRenewalRequest).not.toHaveBeenCalled()
  })
})
