// @vitest-environment jsdom
/**
 * The sync line's key states (#751): moved (one action, "Add the sync key"), a browser without the
 * identity's sync key (the same action), synced ("Move sync to a new key", one sheet: why, the
 * phrase, one button, then what to do next), and no key actions anywhere else. A turn-on or an
 * added key closes its sheet once it lands: the line says the rest.
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { UserSyncStatus } from '@/lib/user-sync/session'

const state = vi.hoisted(() => ({ status: { kind: 'off' } as UserSyncStatus, origin: null as string | null }))
const calls = vi.hoisted(() => ({ move: vi.fn(), add: vi.fn(), first: vi.fn(), check: vi.fn(), charged: vi.fn(), own: vi.fn() }))
vi.mock('@/hooks/use-user-sync', () => ({ useUserSyncStatus: () => state.status }))
vi.mock('@/components/org/use-org-guard', () => ({ useOrgWriteGuard: () => calls.check }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'testnet' }) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: 'Owner11111111111111111111111111111111111111', signer: {}, origin: state.origin, controller: { chargedUpdate: calls.charged, noteOwnKey: calls.own } }) }))
vi.mock('@/lib/auth/sync-key-move', () => ({ moveSyncKeyWithPhrase: calls.move, addSyncKeyWithPhrase: calls.add, turnOnSyncWithPhrase: calls.first }))
vi.mock('@/lib/spend-toast', () => ({ namedAction: (t: string) => ({ title: t, done: t }), spendAction: (_l: unknown, run: (tag: <A>(a: A) => A) => Promise<unknown>) => run((a) => ({ ...a, spendAction: 'action:1' })) }))
vi.mock('@/lib/constants', async (orig) => {
  const real = await orig<typeof import('@/lib/constants')>()
  return { ...real, ACTIVE_NETWORK: { ...real.ACTIVE_NETWORK, key: 'testnet', v2: { ...real.ACTIVE_NETWORK.v2, user: 'User111111111111111111111111111111111111111' } } }
})

import { ADD_SYNC_KEY, ADD_WHY, BEHIND_LINE, FINISH_ACTION, FINISH_WHY, ALREADY_NEWEST, MOVE_ACTION, MOVE_WHY, MOVED_DONE, MOVED_LINE, OTHER_DEVICES, ROTATE_NOW, TURN_ON_ACTION, TURN_ON_TITLE, TURN_ON_WHY, WALLET_NOTE, syncKeyCost } from './sync-key-sheet'
import { KEY_REGISTER_CREDITS, previewCreate, previewCredits, shownCredits, sumPreviews } from '@/lib/sdk/cost'
import { creditsAsDash } from '@/lib/view/format'
import { ADD_KEY_LINE, FIRST_KEY_LINE, SyncNote } from './sync-note'
import { syncSettingsHref } from '@/lib/settings-links'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  state.origin = null
  calls.check.mockReset().mockReturnValue(true)
  calls.move.mockReset().mockResolvedValue({ keyId: 6, created: true, ownerAdded: true, slots: 2, shares: 0, startedSlots: [], written: 2, credentials: true, walletKeyLeft: true })
  calls.add.mockReset().mockResolvedValue({ keyId: 6, ownerAdded: true })
  calls.first.mockReset().mockResolvedValue({ keyId: 5, created: true, ownerAdded: true, slots: 0, shares: 0, startedSlots: ['storage', 'prefs', 'org'], written: 3 })
  calls.charged.mockReset()
  calls.own.mockReset()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function show(status: UserSyncStatus): void {
  state.status = status
  act(() => root.render(<SyncNote />))
}

const byTestId = (id: string): HTMLElement | null => document.querySelector(`[data-testid="${id}"]`)
const dialogShown = (): boolean => document.querySelector('[role="dialog"]') !== null
const buttons = (): string[] => [...document.querySelectorAll('button')].map((b) => b.textContent ?? '')

function click(el: HTMLElement | null): void {
  if (el === null) throw new Error('no such element')
  act(() => el.click())
}

async function submit(phrase: string): Promise<void> {
  const field = document.getElementById('sync-key-phrase') as HTMLTextAreaElement
  field.value = phrase
  await act(async () => {
    byTestId('sync-key-submit')!.click()
  })
}

describe('the sync line', () => {
  it('moved: the one line and one action, no error styling', () => {
    show({ kind: 'moved', syncedAt: 1 })
    expect(byTestId('sync-note')?.textContent).toBe(`${MOVED_LINE} ${ADD_SYNC_KEY}`)
    expect(MOVED_LINE).toBe('Your synced settings moved to a new key.')
    expect(ADD_SYNC_KEY).toBe('Add the sync key')
    expect(buttons()).toEqual([ADD_SYNC_KEY])
    expect(document.querySelector('[role="alert"]')).toBeNull()
    expect(byTestId('sync-note')?.className).not.toMatch(/danger|caution/)
  })

  it('a browser without the identity’s sync key offers to add it, without saying anything moved; one without the offer shows none', () => {
    show({ kind: 'local', syncedAt: null, addKey: true })
    expect(byTestId('sync-note')?.textContent).toContain('On this device only')
    expect(byTestId('sync-note')?.textContent).toContain(ADD_KEY_LINE)
    expect(ADD_KEY_LINE).toBe("Your identity syncs its settings with a key this browser doesn't have yet.")
    expect(buttons()).toEqual([ADD_SYNC_KEY])
    expect(ADD_SYNC_KEY).toBe('Add the sync key')
    expect(byTestId('sync-note')?.textContent).not.toMatch(/new key|moved/)
    click(byTestId('sync-add-key'))
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe(ADD_SYNC_KEY)
    act(() => root.unmount())
    root = createRoot(host)
    show({ kind: 'local', syncedAt: null })
    expect(buttons()).toEqual([])
    expect(byTestId('sync-note')?.textContent).not.toContain(ADD_KEY_LINE)
  })

  it('an identity with no sync key yet: "Turn on sync", one line of why, then the sheet closes', async () => {
    show({ kind: 'local', syncedAt: null, firstKey: true })
    expect(byTestId('sync-note')?.textContent).toContain(FIRST_KEY_LINE)
    expect(byTestId('sync-note')?.textContent).not.toContain(ADD_KEY_LINE)
    expect(buttons()).toEqual([TURN_ON_ACTION])
    expect(TURN_ON_ACTION).toBe('Turn on sync')
    click(byTestId('sync-turn-on'))
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.querySelector('h2')?.textContent).toBe(TURN_ON_TITLE)
    expect(dialog.textContent).toContain(TURN_ON_WHY)
    expect(TURN_ON_WHY).toBe('Your settings follow your identity to every device you sign in on. Your recovery phrase adds a sync key to your identity.')
    // The first line says why, not the title again.
    expect(TURN_ON_WHY).not.toContain(TURN_ON_TITLE)
    // The fee is the standard cost preview (the key's identity update and the three slots it starts), not "one small fee".
    const cost = syncKeyCost('first')!
    expect(cost.credits).toBe(sumPreviews([previewCredits(KEY_REGISTER_CREDITS), previewCreate('state'), previewCreate('state'), previewCreate('state')]).credits)
    expect(shownCredits(cost)).toBeLessThan(cost.credits)
    expect(dialog.querySelector('[data-testid="cost-preview"]')?.textContent).toContain(creditsAsDash(shownCredits(cost)))
    expect([...dialog.querySelectorAll('button')].map((b) => b.textContent).filter((t) => t !== '')).toEqual([TURN_ON_ACTION])
    calls.first.mockImplementation(async (p: { charged: (u: () => Promise<void>) => Promise<void> }) => {
      await p.charged(async () => {})
      return { keyId: 5, created: true, ownerAdded: true, slots: 0, shares: 0, startedSlots: [], written: 3 }
    })
    calls.charged.mockImplementation(async (_id: string, _kind: string, run: () => Promise<boolean>) => run())
    await submit('words')
    expect(calls.first).toHaveBeenCalledTimes(1)
    expect(calls.first.mock.calls[0]![0]).toMatchObject({ mnemonic: 'words', networkKey: 'testnet' })
    // The identity update joins the action's one toast ("Settings sync turned on"), not a toast of its own.
    expect(calls.charged).toHaveBeenCalledWith('Owner11111111111111111111111111111111111111', 'key:encryption', expect.any(Function), 'action:1')
    expect(calls.add).not.toHaveBeenCalled()
    expect(calls.move).not.toHaveBeenCalled()
    expect(dialogShown()).toBe(false)
    expect(byTestId('sync-key-done')).toBeNull()
    expect(calls.own).toHaveBeenCalledWith('Owner11111111111111111111111111111111111111', 5)
  })

  it('turn on where the identity got a key meanwhile: it is added, as Add the sync key', async () => {
    calls.first.mockResolvedValue({ keyId: 7, created: false, slots: 0, shares: 0, startedSlots: [], written: 0 })
    show({ kind: 'local', syncedAt: null, firstKey: true })
    click(byTestId('sync-turn-on'))
    await submit('words')
    expect(dialogShown()).toBe(false)
    // Another device registered it, and it is no move's newest rotation: the alert keeps it.
    expect(calls.own).not.toHaveBeenCalled()
  })

  it('offers "Move sync to a new key" only when synced', () => {
    show({ kind: 'synced', syncedAt: 1 })
    expect(buttons()).toEqual([MOVE_ACTION])
    for (const s of [{ kind: 'syncing', syncedAt: 1 }, { kind: 'error', syncedAt: 1, message: 'x' }, { kind: 'local', syncedAt: null }] as const) {
      show(s)
      expect(buttons()).not.toContain(MOVE_ACTION)
    }
  })

  it('a move that stopped part-way: one line and "Finish the move", which opens the move sheet', async () => {
    show({ kind: 'behind', syncedAt: 1 })
    expect(byTestId('sync-note')?.textContent).toBe(`${BEHIND_LINE} ${FINISH_ACTION}`)
    expect(buttons()).toEqual([FINISH_ACTION])
    expect(document.querySelector('[role="alert"]')).toBeNull()
    click(byTestId('sync-finish-move'))
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.querySelector('h2')?.textContent).toBe(FINISH_ACTION)
    expect(dialog.textContent).toContain(FINISH_WHY)
    await submit('words')
    expect(calls.move).toHaveBeenCalledTimes(1)
    expect(calls.add).not.toHaveBeenCalled()
  })

  it('a move that fails after the update: the line turns to "Finish the move" (the only action), and it finishes there', async () => {
    const { onLocalSettingsChange } = await import('@/lib/user-sync/session')
    const checks = vi.fn()
    const off = onLocalSettingsChange(checks)
    calls.move.mockRejectedValueOnce(new Error('the synced storage settings did not read back as written'))
    show({ kind: 'synced', syncedAt: 1 })
    click(byTestId('sync-move-key'))
    await submit('words')
    expect(checks).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('the synced storage settings did not read back as written')
    show({ kind: 'behind', syncedAt: 1 })
    expect(BEHIND_LINE).toBe("Moving sync to a new key isn't finished.")
    expect(byTestId('sync-note')?.textContent).toBe(`${BEHIND_LINE} ${FINISH_ACTION}`)
    expect(buttons().filter((b) => b === MOVE_ACTION || b === ADD_SYNC_KEY)).toEqual([])
    // The sheet that failed stays open with its error across the change of line.
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('the synced storage settings did not read back as written')
    act(() => root.unmount())
    root = createRoot(host)
    show({ kind: 'behind', syncedAt: 1 })
    expect(buttons()).toEqual([FINISH_ACTION])
    click(byTestId('sync-finish-move'))
    await submit('words')
    expect(calls.move).toHaveBeenCalledTimes(2)
    expect(byTestId('sync-key-done')?.textContent).toContain(MOVED_DONE)
    off()
  })

  it('finishing a move whose run had nothing left to write still says what a move does next', async () => {
    calls.move.mockResolvedValue({ keyId: 6, created: false, slots: 2, shares: 0, startedSlots: [], written: 0 })
    show({ kind: 'behind', syncedAt: 1 })
    click(byTestId('sync-finish-move'))
    await submit('words')
    expect(byTestId('sync-key-done')?.textContent).toContain(MOVED_DONE)
    expect(byTestId('sync-key-done')?.textContent).toContain(OTHER_DEVICES)
  })

  it('a turn-on that stopped part-way, in a browser with no key: "Finish the move" runs the turn-on', async () => {
    show({ kind: 'behind', syncedAt: null, turnOn: true })
    expect(buttons()).toEqual([FINISH_ACTION])
    click(byTestId('sync-finish-move'))
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe(FINISH_ACTION)
    await submit('words')
    expect(calls.first).toHaveBeenCalledTimes(1)
    expect(calls.move).not.toHaveBeenCalled()
    expect(dialogShown()).toBe(false)
  })

  it('a refused add never asks for a check: nothing moved', async () => {
    const { onLocalSettingsChange } = await import('@/lib/user-sync/session')
    const checks = vi.fn()
    const off = onLocalSettingsChange(checks)
    calls.add.mockRejectedValueOnce(new Error('nope'))
    show({ kind: 'moved', syncedAt: 1 })
    click(byTestId('sync-add-key'))
    await submit('words')
    expect(checks).not.toHaveBeenCalled()
    expect(calls.own).not.toHaveBeenCalled()
    off()
  })

  it('nothing where sync is off', () => {
    show({ kind: 'off' })
    expect(byTestId('sync-note')).toBeNull()
  })
})

describe('the sheet', () => {
  it('add: why, the phrase warning, the phrase, one button; then the sheet closes', async () => {
    show({ kind: 'moved', syncedAt: 1 })
    click(byTestId('sync-add-key'))
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.querySelector('h2')?.textContent).toBe(ADD_SYNC_KEY)
    expect(dialog.textContent).toContain(ADD_WHY)
    expect(byTestId('phrase-warning')).not.toBeNull()
    expect([...dialog.querySelectorAll('button')].map((b) => b.textContent).filter((t) => t !== '')).toEqual(['Add the key'])
    await submit('  abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about ')
    expect(calls.add).toHaveBeenCalledTimes(1)
    expect(calls.add.mock.calls[0]![0]).toMatchObject({ identityId: 'Owner11111111111111111111111111111111111111', contractId: 'User111111111111111111111111111111111111111', mnemonic: '  abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about ' })
    expect(calls.move).not.toHaveBeenCalled()
    expect(dialogShown()).toBe(false)
    // A key dg moved (the newest rotation), made here from the phrase: the new-key alert stops naming it.
    expect(calls.own).toHaveBeenCalledWith('Owner11111111111111111111111111111111111111', 6)
  })

  it('add: a key the phrase makes but no move registered (rotation 0, an older rotation added back) stays in the new-key alert', async () => {
    calls.add.mockResolvedValue({ keyId: 7, ownerAdded: false })
    show({ kind: 'moved', syncedAt: 1 })
    click(byTestId('sync-add-key'))
    await submit('words')
    expect(calls.add).toHaveBeenCalledTimes(1)
    expect(calls.own).not.toHaveBeenCalled()
  })

  it('move: one line of why, then the four lines of what follows, the phrase field cleared', async () => {
    state.origin = 'app-connect'
    show({ kind: 'synced', syncedAt: 1 })
    click(byTestId('sync-move-key'))
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain(MOVE_WHY)
    const phrase = document.querySelector<HTMLTextAreaElement>('#sync-key-phrase')!
    await submit('words')
    expect(phrase.value).toBe('')
    expect(calls.move).toHaveBeenCalledTimes(1)
    expect(calls.move.mock.calls[0]![0]).toMatchObject({ mnemonic: 'words', networkKey: 'testnet' })
    const done = byTestId('sync-key-done')!
    for (const line of [MOVED_DONE, ROTATE_NOW, OTHER_DEVICES, WALLET_NOTE]) expect(done.textContent).toContain(line)
    expect(done.querySelector('a')?.getAttribute('href')).toContain('rotate-storage-credentials')
    expect(document.getElementById('sync-key-phrase')).toBeNull()
    expect(WALLET_NOTE).toBe('Wallet sign-ins no longer carry the sync key.')
  })

  it('move by a phrase-only identity with no synced credentials: no wallet or rotate lines', async () => {
    calls.move.mockResolvedValue({ keyId: 6, created: true, ownerAdded: true, slots: 2, shares: 0, startedSlots: [], written: 2, credentials: false, walletKeyLeft: true })
    show({ kind: 'synced', syncedAt: 1 })
    click(byTestId('sync-move-key'))
    const why = document.querySelector('[role="dialog"]')!.textContent!
    expect(why).toContain(MOVE_WHY)
    expect(why).not.toMatch(/wallet/i)
    await submit('words')
    const done = byTestId('sync-key-done')!
    expect(done.textContent).toBe(MOVED_DONE + OTHER_DEVICES)
    expect(byTestId('sync-key-rotate')).toBeNull()
    expect(byTestId('sync-key-wallet')).toBeNull()
  })

  it('move: the rotate line with synced credentials; the wallet line only for a wallet sign-in that left the wallet key', async () => {
    state.origin = 'app-connect'
    calls.move.mockResolvedValue({ keyId: 7, created: true, ownerAdded: true, slots: 2, shares: 0, startedSlots: [], written: 2, credentials: true, walletKeyLeft: false })
    show({ kind: 'synced', syncedAt: 1 })
    click(byTestId('sync-move-key'))
    await submit('words')
    expect(byTestId('sync-key-rotate')?.textContent).toContain(ROTATE_NOW)
    expect(byTestId('sync-key-wallet')).toBeNull()
  })

  it('the synced note is true for wallet and phrase sign-ins alike', () => {
    show({ kind: 'synced', syncedAt: 1 })
    expect(byTestId('sync-note')!.textContent).not.toMatch(/wallet/i)
    show({ kind: 'local', syncedAt: null })
    expect(byTestId('sync-note')!.textContent).not.toMatch(/wallet/i)
  })

  it('move that changed nothing: says so, not the rotate-credentials screen', async () => {
    calls.move.mockResolvedValue({ keyId: 6, created: false, slots: 2, shares: 0, startedSlots: [], written: 0 })
    show({ kind: 'synced', syncedAt: 1 })
    click(byTestId('sync-move-key'))
    await submit('words')
    expect(byTestId('sync-key-done')?.textContent).toBe(ALREADY_NEWEST)
    expect(ALREADY_NEWEST).toBe('Your synced settings already use your newest key.')
  })

  it('move: the identity update runs through the spend ledger', async () => {
    calls.move.mockImplementation(async (p: { charged: (u: () => Promise<void>) => Promise<void> }) => {
      const update = vi.fn(async () => {})
      await p.charged(update)
      return { keyId: 6, created: true, ownerAdded: true, slots: 0, shares: 0, startedSlots: [], written: 1 }
    })
    calls.charged.mockImplementation(async (_id: string, kind: string, run: () => Promise<boolean>) => run().then(() => kind === 'key:encryption'))
    show({ kind: 'synced', syncedAt: 1 })
    click(byTestId('sync-move-key'))
    await submit('words')
    expect(calls.charged).toHaveBeenCalledWith('Owner11111111111111111111111111111111111111', 'key:encryption', expect.any(Function), 'action:1')
  })

  it('a refusal is said in its words and nothing is done', async () => {
    calls.move.mockRejectedValue(new Error("This recovery phrase doesn't make this identity's sync key."))
    show({ kind: 'synced', syncedAt: 1 })
    click(byTestId('sync-move-key'))
    await submit('wrong words')
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("This recovery phrase doesn't make this identity's sync key.")
    expect(byTestId('sync-key-done')).toBeNull()
    expect((document.getElementById('sync-key-phrase') as HTMLTextAreaElement).value).toBe('wrong words')
  })

  it('checks a move before asking for a phrase and checks again before signing', async () => {
    show({ kind: 'synced', syncedAt: 1 })
    calls.check.mockReturnValue(false)
    click(byTestId('sync-move-key'))
    expect(dialogShown()).toBe(false)
    expect(calls.check).toHaveBeenCalledWith(syncKeyCost('move'), MOVE_ACTION)
    calls.check.mockReturnValue(true)
    click(byTestId('sync-move-key'))
    expect(byTestId('cost-preview')?.textContent).toMatch(/DASH.*Shared storage may cost more/)
    calls.check.mockReturnValue(false)
    await submit('unfinished input')
    expect(calls.move).not.toHaveBeenCalled()
    expect((document.getElementById('sync-key-phrase') as HTMLTextAreaElement).value).toBe('unfinished input')
  })
})

describe('arriving from an organization page (#sync, ?next=)', () => {
  const invite = '/settings/storage/?next=%2Forg%2F%3Fid%3DOrg1%26join%3Dc1#sync'
  afterEach(() => window.history.replaceState(null, '', '/'))
  const arrive = (url: string, status: UserSyncStatus): void => {
    window.history.replaceState(null, '', url)
    show(status)
  }

  it('#sync opens the note on its turn-on step and brings it into view', () => {
    const seen = vi.fn()
    Element.prototype.scrollIntoView = seen
    arrive(invite, { kind: 'local', syncedAt: null, firstKey: true })
    expect((byTestId('sync-note') as HTMLDetailsElement).open).toBe(true)
    expect(byTestId('sync-turn-on')?.textContent).toBe(TURN_ON_ACTION)
    expect(document.getElementById('sync')).not.toBeNull()
    expect(seen).toHaveBeenCalled()
    expect(byTestId('sync-back')).toBeNull()
  })

  it('Settings → Sync: a client-side navigation to /settings/storage/#sync opens the note, and so does #sync arriving on the mounted page', () => {
    const seen = vi.fn()
    Element.prototype.scrollIntoView = seen
    window.history.pushState(null, '', '/settings/')
    window.history.pushState(null, '', syncSettingsHref())
    show({ kind: 'synced', syncedAt: 1 })
    expect((byTestId('sync-note') as HTMLDetailsElement).open).toBe(true)
    expect(seen).toHaveBeenCalledTimes(1)

    window.history.pushState(null, '', '/settings/storage/')
    act(() => window.dispatchEvent(new HashChangeEvent('hashchange')))
    expect((byTestId('sync-note') as HTMLDetailsElement).open).toBe(false)
    window.history.pushState(null, '', '/settings/storage/#sync')
    act(() => window.dispatchEvent(new HashChangeEvent('hashchange')))
    expect((byTestId('sync-note') as HTMLDetailsElement).open).toBe(true)
    expect(seen).toHaveBeenCalledTimes(2)
  })

  it('the key alarm’s link to #sync, clicked on the storage page itself, opens the note with its Add the sync key', () => {
    Element.prototype.scrollIntoView = vi.fn()
    window.history.pushState(null, '', '/settings/storage/')
    show({ kind: 'local', syncedAt: null, addKey: true })
    expect((byTestId('sync-note') as HTMLDetailsElement).open).toBe(false)
    const link = document.createElement('a')
    link.href = syncSettingsHref()
    // A router link changes the URL by pushState, with no hashchange.
    link.addEventListener('click', (e) => e.preventDefault())
    document.body.appendChild(link)
    act(() => link.click())
    link.remove()
    expect((byTestId('sync-note') as HTMLDetailsElement).open).toBe(true)
    expect(buttons()).toEqual([ADD_SYNC_KEY])
  })

  it('once sync is on, the one next step goes back to the invitation', () => {
    arrive(invite, { kind: 'synced', syncedAt: 1 })
    const back = byTestId('sync-back-link') as HTMLAnchorElement
    expect(back.textContent).toBe('Back to the invitation')
    // (next/link drops the trailing slash the app's `trailingSlash` config keeps.)
    expect(back.getAttribute('href')).toMatch(/^\/org\/?\?id=Org1&join=c1$/)
  })

  it('turning sync on from the invitation: the sheet closes, and going back is the one step', async () => {
    arrive(invite, { kind: 'local', syncedAt: null, firstKey: true })
    click(byTestId('sync-turn-on'))
    await submit('words')
    expect(dialogShown()).toBe(false)
    // The key is stored: the driver starts the first sync.
    show({ kind: 'syncing', syncedAt: null })
    expect(byTestId('sync-back-link')?.textContent).toBe('Back to the invitation')
    expect(byTestId('sync-note')?.textContent).toContain('Syncing with your identity')
    expect(buttons()).toEqual([])
  })

  it('a next that leaves the site is ignored, and nothing opens without #sync', () => {
    arrive('/settings/storage/?next=%2F%2Fevil.example%2Forg%2F', { kind: 'synced', syncedAt: 1 })
    expect(byTestId('sync-back')).toBeNull()
    expect((byTestId('sync-note') as HTMLDetailsElement).open).toBe(false)
  })
})
