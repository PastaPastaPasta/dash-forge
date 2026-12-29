// @vitest-environment jsdom
/**
 * "Create a new identity": the 12 recovery words are not in the DOM until the person asks to
 * see them (a screen share or a screenshot of the sheet does not carry them), and the backup
 * quiz's answers (words of the phrase) never land in an input's `value` attribute.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Twelve obviously fake words (the quiz only compares strings).
const { WORDS } = vi.hoisted(() => ({ WORDS: Array.from({ length: 12 }, (_, i) => `fakeword${String.fromCharCode(97 + i)}`) }))

const NEW_ID = 'GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ec'
const ctl = vi.hoisted(() => ({
  checkGroup: async () => ({ notice: null }),
  groupTrust: () => null,
  openStored: vi.fn(async () => undefined),
  registerUsername: vi.fn(async (_input: unknown, label: string): Promise<string> => `${label}.dash`),
  abandonSignIn: () => undefined,
  reportCharge: () => undefined,
  persistKey: async () => undefined,
  storedKeyFor: async () => null,
}))
vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({ controller: ctl, reloadVaults: () => undefined }),
}))
const store = vi.hoisted(() => ({ journal: null as unknown, balanceCalls: [] as unknown[][], order: [] as string[], createdWith: [] as (string | null)[], onDeposit: null as ((duffs: number) => void) | null, hold: false, fail: null as Error | null, swapOnDiscard: null as unknown, held: 3_000_000 }))
vi.mock('@/lib/auth/create-identity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/create-identity')>()),
  readCreationJournal: async () => store.journal,
  // The deposit is still on the address unless the saved lock is counted as spent.
  depositBalance: async (...args: unknown[]) => {
    store.balanceCalls.push(args)
    return (args[2] as { countLock?: boolean } | undefined)?.countLock ? 0 : store.held
  },
  clearCreationJournal: async () => {
    store.order.push('clear-journal')
    store.journal = null
  },
  discardCreationJournal: async (_network: unknown, agreed: { depositAddress: string }) => {
    if (store.swapOnDiscard) store.journal = store.swapOnDiscard
    store.swapOnDiscard = null
    if ((store.journal as { depositAddress: string } | null)?.depositAddress !== agreed.depositAddress) return false
    store.journal = null
    return true
  },
  depositAddressOf: async () => 'yNewDepositAddress',
  createIdentityFromMnemonic: async (_sdk: unknown, o: { username?: string | null; onDeposit?: (duffs: number) => void }) => {
    store.createdWith.push(o.username ?? null)
    store.onDeposit = o.onDeposit ?? null
    if (store.fail) {
      o.onDeposit?.(3_000_000)
      throw store.fail
    }
    if (store.hold) await new Promise(() => undefined)
    return { identityId: 'GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ec', key: { limits: {} } }
  },
}))
vi.mock('@/lib/auth/connect', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/connect')>()),
  loadSdkLibrary: async () => undefined,
  connectPlatform: async () => ({}),
}))
vi.mock('@/lib/auth/hd', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/hd')>()),
  newMnemonic: async () => WORDS.join(' '),
  quizPositions: () => [0, 5, 11],
  isValidMnemonic: async () => true,
}))

const enrollPasskey = vi.hoisted(() => vi.fn(async (_name: string) => null))
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  passkeysAvailable: () => true,
  enrollPasskey: (name: string) => enrollPasskey(name),
}))
const sdkState = vi.hoisted(() => ({ sdk: {}, ready: true, network: 'devnet' }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => sdkState }))
vi.mock('@/lib/view/dpns', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/view/dpns')>()),
  dpnsLabelHolder: async () => null,
}))

const { CreateIdentityFlow } = await import('./create-identity-flow')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

function type(el: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}
function byText(text: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)
}
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await act(async () => Promise.resolve())
}
const wordsInDom = (): string[] => WORDS.filter((w) => document.body.innerHTML.includes(w))

beforeEach(async () => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root.render(<CreateIdentityFlow onDone={() => undefined} />))
  await flush()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('CreateIdentityFlow: the recovery words', () => {
  it('are masked until revealed, and can be hidden again', () => {
    expect(byText('I wrote them down')!.disabled).toBe(true)
    expect(host.querySelectorAll('[data-testid="mnemonic-words"] li')).toHaveLength(12)
    expect(wordsInDom()).toEqual([])
    act(() => byText('Reveal recovery phrase')!.click())
    expect(byText('I wrote them down')!.disabled).toBe(false)
    expect(wordsInDom()).toEqual(WORDS)
    act(() => byText('Hide recovery phrase')!.click())
    expect(byText('I wrote them down')!.disabled).toBe(false)
    expect(wordsInDom()).toEqual([])
  })

  it('keeps the quiz answers out of the DOM and still checks them', async () => {
    act(() => byText('Reveal recovery phrase')!.click())
    act(() => byText('I wrote them down')!.click())
    const answers: [string, string][] = [
      ['#quiz-0', WORDS[0]!],
      ['#quiz-5', WORDS[5]!],
      ['#quiz-11', 'wrongfakeword'],
    ]
    for (const [sel, value] of answers) act(() => type(host.querySelector<HTMLInputElement>(sel)!, value))
    for (const [sel, value] of answers) expect(host.querySelector<HTMLInputElement>(sel)!.getAttribute('value') ?? '').not.toContain(value)
    expect(wordsInDom()).toEqual([])
    expect(document.body.innerHTML).not.toContain('wrongfakeword')

    // A wrong word is flagged, not accepted.
    await act(async () => byText('Continue')!.click())
    expect(host.querySelectorAll('[data-testid="quiz-wrong"]')).toHaveLength(1)
    expect(host.querySelector('#quiz-11')).not.toBeNull()

    act(() => type(host.querySelector<HTMLInputElement>('#quiz-11')!, WORDS[11]!))
    expect(host.querySelectorAll('[data-testid="quiz-wrong"]')).toHaveLength(0)
    await act(async () => byText('Continue')!.click())
    expect(host.querySelector('#quiz-11')).toBeNull()
    expect(host.querySelector('[data-testid="create-username"]')).not.toBeNull()
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="create-username-skip"]')!.click())
    expect(host.querySelector('#vault-passphrase')).not.toBeNull()
    await act(async () => byText('Protect with a passkey')!.click())
    expect(enrollPasskey).toHaveBeenLastCalledWith('Dash Forge')
  })

  it('names the passkey after the username picked before it', async () => {
    act(() => byText('Reveal recovery phrase')!.click())
    act(() => byText('I wrote them down')!.click())
    for (const p of [0, 5, 11]) act(() => type(host.querySelector<HTMLInputElement>(`#quiz-${p}`)!, WORDS[p]!))
    await act(async () => byText('Continue')!.click())
    act(() => type(host.querySelector<HTMLInputElement>('[data-testid="username-input"]')!, 'alice2'))
    await act(async () => new Promise((r) => setTimeout(r, 450)))
    await flush()
    expect(host.querySelector('[data-testid="username-free"]')).not.toBeNull()
    await act(async () => byText('Continue as alice2.dash')!.click())
    await act(async () => byText('Protect with a passkey')!.click())
    expect(enrollPasskey).toHaveBeenLastCalledWith('alice2.dash')
    act(() => byText('Back')!.click())
    expect(host.querySelector<HTMLInputElement>('[data-testid="username-input"]')!.value).toBe('alice2')
    act(() => byText('Back')!.click())
    expect(byText('Continue')!.disabled).toBe(true)
    act(() => byText('Show words again')!.click())
    expect(wordsInDom()).toEqual([])
    act(() => byText('Reveal recovery phrase')!.click())
    expect(wordsInDom()).toEqual(WORDS)
  })

  it('"Show words again" masks the words and starts the quiz empty', () => {
    act(() => byText('Reveal recovery phrase')!.click())
    act(() => byText('I wrote them down')!.click())
    act(() => type(host.querySelector<HTMLInputElement>('#quiz-0')!, WORDS[0]!))
    act(() => byText('Show words again')!.click())
    expect(wordsInDom()).toEqual([])
    act(() => byText('Reveal recovery phrase')!.click())
    act(() => byText('I wrote them down')!.click())
    expect(host.querySelector<HTMLInputElement>('#quiz-0')!.value).toBe('')
    expect(byText('Continue')!.disabled).toBe(true)
  })
})

describe('CreateIdentityFlow: the username picked at sign-up', () => {
  const createWith = async (name: string | null, onDone: (c: unknown) => void): Promise<void> => {
    act(() => root.unmount())
    root = createRoot(host)
    act(() => root.render(<CreateIdentityFlow onDone={onDone} />))
    await flush()
    act(() => byText('Reveal recovery phrase')!.click())
    act(() => byText('I wrote them down')!.click())
    for (const p of [0, 5, 11]) act(() => type(host.querySelector<HTMLInputElement>(`#quiz-${p}`)!, WORDS[p]!))
    await act(async () => byText('Continue')!.click())
    if (name === null) await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="create-username-skip"]')!.click())
    else {
      act(() => type(host.querySelector<HTMLInputElement>('[data-testid="username-input"]')!, name))
      await act(async () => new Promise((r) => setTimeout(r, 450)))
      await flush()
      await act(async () => byText(`Continue as ${name}.dash`)!.click())
    }
    await act(async () => byText('Continue to funding')!.click())
    for (let i = 0; i < 5; i++) await flush()
  }
  beforeEach(() => {
    store.order.length = 0
    store.createdWith.length = 0
    ctl.registerUsername.mockClear()
    ctl.registerUsername.mockImplementation(async (_i: unknown, label: string) => {
      store.order.push('register')
      return `${label}.dash`
    })
  })

  it('is kept with the creation, then registered with the words once the identity exists', async () => {
    const onDone = vi.fn()
    await createWith('alice2', onDone)
    expect(store.createdWith).toEqual(['alice2'])
    expect(ctl.registerUsername).toHaveBeenCalledWith({ mnemonic: WORDS.join(' ') }, 'alice2')
    // The identity exists: a reload during the registration must not ask for the words again.
    expect(store.order).toEqual(['clear-journal', 'register'])
    expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ identityId: NEW_ID, username: { name: 'alice2.dash', error: null } }))
  })

  it('still finishes when the registration fails, and says why', async () => {
    ctl.registerUsername.mockRejectedValueOnce(new Error('name taken'))
    const onDone = vi.fn()
    await createWith('alice2', onDone)
    expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ identityId: NEW_ID, username: { name: 'alice2.dash', error: 'name taken' } }))
  })

  it('registers nothing when skipped', async () => {
    const onDone = vi.fn()
    await createWith(null, onDone)
    expect(store.createdWith).toEqual([null])
    expect(ctl.registerUsername).not.toHaveBeenCalled()
    expect(onDone.mock.calls[0]![0]).not.toHaveProperty('username')
  })

  it('keeps the address and says what is missing until the deposit is enough, then stops asking for one', async () => {
    store.hold = true
    try {
      await createWith(null, vi.fn())
      const hint = (): string => host.querySelector('[data-testid="fund-hint"]')?.textContent ?? ''
      const otherWays = (): Element | null => host.querySelector('[data-testid="fund-other-ways"]')
      expect(hint()).toContain('It sees your deposit by itself')
      act(() => store.onDeposit!(500_000))
      expect(hint()).toContain('Send at least 0.015 DASH more to the same address')
      expect(otherWays()).not.toBeNull()
      act(() => store.onDeposit!(2_000_000))
      expect(hint()).toContain('Your deposit is here')
      expect(otherWays()).toBeNull()
      expect(host.textContent).not.toContain('Fund your identity')
    } finally {
      store.hold = false
    }
  })

  it('shows the new deposit address after a failed creation is discarded and started again', async () => {
    const { IdentityNotCreatedError } = await vi.importActual<typeof import('@/lib/auth/create-identity')>('@/lib/auth/create-identity')
    store.fail = new IdentityNotCreatedError(NEW_ID, 'refused', { kind: 'partly', remaining: 1n })
    await createWith(null, vi.fn())
    expect(host.querySelector('[data-testid="fund-other-ways"]')).toBeNull()
    store.journal = { network: 'testnet', depositAddress: 'yNewDepositAddress', identityId: null, lockTxid: null, startedAt: 1 }
    await act(async () => byText('Discard this creation')!.click())
    for (let i = 0; i < 5; i++) await flush()
    store.fail = null
    store.hold = true
    try {
      await act(async () => byText('Discard anyway')!.click())
      await vi.waitFor(async () => {
        await flush()
        if (!byText('Reveal recovery phrase')) throw new Error('no new words yet')
      })
      for (let i = 0; i < 10; i++) await flush()
      act(() => byText('Reveal recovery phrase')!.click())
      act(() => byText('I wrote them down')!.click())
      for (const p of [0, 5, 11]) act(() => type(host.querySelector<HTMLInputElement>(`#quiz-${p}`)!, WORDS[p]!))
      await act(async () => byText('Continue')!.click())
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="create-username-skip"]')!.click())
      await act(async () => byText('Continue to funding')!.click())
      for (let i = 0; i < 5; i++) await flush()
      expect(host.querySelector('[data-testid="fund-other-ways"]')).not.toBeNull()
      expect(host.querySelector('[data-testid="fund-hint"]')!.textContent).toContain('It sees your deposit by itself')
    } finally {
      store.hold = false
    }
  })

  it('does not call a deposit that cannot create the identity needed to finish it', async () => {
    const { IdentityNotCreatedError } = await vi.importActual<typeof import('@/lib/auth/create-identity')>('@/lib/auth/create-identity')
    store.fail = new IdentityNotCreatedError(NEW_ID, 'refused', { kind: 'partly', remaining: 1n })
    store.held = 0
    try {
      await createWith(null, vi.fn())
      expect(host.textContent).toContain('trying again with this deposit cannot succeed')
      store.journal = { network: 'testnet', depositAddress: 'yNewDepositAddress', identityId: null, lockTxid: 'ab', lockRaw: '00', startedAt: 1 }
      await act(async () => byText('Discard this creation')!.click())
      for (let i = 0; i < 5; i++) await flush()
      expect(store.journal).not.toBeNull()
      expect(host.textContent).toContain('there is nothing left to finish')
      expect(host.textContent).not.toContain('needs to finish it')
    } finally {
      store.fail = null
      store.held = 3_000_000
      store.journal = null
    }
  })

  it('a resumed creation keeps the name it picked, for its passkey', async () => {
    act(() => root.unmount())
    store.journal = { network: 'devnet', depositAddress: 'yNewDepositAddress', identityId: null, lockTxid: null, lockRaw: null, startedAt: 1, username: 'alice2' }
    root = createRoot(host)
    act(() => root.render(<CreateIdentityFlow onDone={() => undefined} />))
    await flush()
    expect(host.querySelector('[data-testid="create-resume-username"]')!.textContent).toMatch(/alice2\.dash/)
    await act(async () => byText('Protect with a passkey')!.click())
    expect(enrollPasskey).toHaveBeenLastCalledWith('alice2.dash')
    store.journal = null
  })
})

describe('CreateIdentityFlow: discarding an unfinished creation', () => {
  it('warns about the deposit even when a lock was saved (it may never have been broadcast)', async () => {
    act(() => root.unmount())
    store.journal = { network: 'devnet', depositAddress: 'yUnfinishedDeposit', identityId: null, lockTxid: 'ab'.repeat(32), lockRaw: '00', startedAt: 1 }
    store.balanceCalls.length = 0
    root = createRoot(host)
    act(() => root.render(<CreateIdentityFlow onDone={() => undefined} />))
    await flush()
    expect(host.querySelector('[data-testid="create-resume"]')).not.toBeNull()
    await act(async () => byText('Discard this creation')!.click())
    await flush()
    expect(store.balanceCalls).toHaveLength(1)
    expect(store.balanceCalls[0]![2]).toBeUndefined()
    expect(host.textContent).toMatch(/The deposit address still holds 0\.0300 DASH/)
    expect(byText('Discard anyway')).toBeDefined()
    store.journal = null
  })

  const pending = (depositAddress: string, lockTxid: string | null = null): unknown => ({ network: 'testnet', depositAddress, identityId: null, lockTxid, lockRaw: null, startedAt: 1 })
  const open = async (journal: unknown): Promise<void> => {
    act(() => root.unmount())
    store.journal = journal
    root = createRoot(host)
    act(() => root.render(<CreateIdentityFlow onDone={() => undefined} />))
    await flush()
  }
  const press = async (label: string): Promise<void> => {
    await act(async () => byText(label)!.click())
    await flush()
  }

  it('shows a creation another tab started since, and discards nothing until asked about that one', async () => {
    await open(pending('yFirst'))
    await press('Discard this creation')
    store.journal = pending('ySecond')
    await press('Discard anyway')
    expect(store.journal).toEqual(pending('ySecond'))
    expect(host.textContent).toContain('Another tab started a different creation')
    expect(host.querySelector('[data-testid="create-resume"]')!.textContent).toContain('ySecond')
    await press('Discard this creation')
    expect(store.journal).toEqual(pending('ySecond'))
    // Replaced between the last read and the delete: still not deleted.
    store.swapOnDiscard = pending('yThird')
    await press('Discard anyway')
    expect(store.journal).toEqual(pending('yThird'))
    expect(byText('Discard this creation')).toBeDefined()
    store.journal = null
  })

  it('asks before forgetting a locked deposit, whose address reads empty', async () => {
    store.held = 0
    try {
      await open(pending('yLocked', 'ab'))
      await press('Discard this creation')
      expect(store.journal).toEqual(pending('yLocked', 'ab'))
      expect(host.textContent).toContain('Your deposit is already locked for this identity')
      // Another tab broadcasts the lock after the question about the balance.
      store.held = 3_000_000
      await open(pending('yFunded'))
      await press('Discard this creation')
      expect(host.textContent).toContain('still holds 0.0300 DASH')
      store.journal = pending('yFunded', 'cd')
      store.held = 0
      await press('Discard anyway')
      expect(store.journal).toEqual(pending('yFunded', 'cd'))
      expect(host.textContent).toContain('Your deposit is already locked for this identity')
      await press('Discard anyway')
      expect(store.journal).toBeNull()
    } finally {
      store.held = 3_000_000
      store.journal = null
    }
  })
})
