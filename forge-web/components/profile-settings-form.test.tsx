// @vitest-environment jsdom
/** Settings → Profile: Save and Add key are always pressable; a click with nothing to send says what to do. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Profile } from '@/lib/repo/profile'

const ID = 'Id11111111111111111111111111111111111111111'
const h = vi.hoisted(() => ({
  stored: null as Profile | null,
  signer: {} as object | null,
  check: vi.fn((..._args: unknown[]) => true),
}))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'testnet' }) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: ID, signer: h.signer }) }))
vi.mock('@/hooks/use-dpns-name', () => ({ useDpnsName: () => 'alice.dash' }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ check: h.check, failed: () => '', disabledReason: 'Top up your balance to write again.' }) }))
vi.mock('@/lib/repo/profile', async (orig) => ({
  ...(await orig<typeof import('@/lib/repo/profile')>()),
  readProfile: async () => h.stored,
}))
vi.mock('@/components/ui/profile-avatar', () => ({ ProfileAvatar: () => null }))
vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: ({ open, title }: { open: boolean; title: string }) => (open ? <div data-testid="confirm">{title}</div> : null),
}))

const { ProfileSettings, FILL_IN, NOTHING_CHANGED, draftOf, problemTarget } = await import('./profile-settings')
const { PASTE_A_KEY } = await import('./signing-keys-section')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  h.stored = null
  h.signer = {}
  h.check.mockReset()
  h.check.mockImplementation(() => true)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await act(async () => await Promise.resolve())
}
const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}
const q = <T extends Element>(sel: string): T => host.querySelector(sel) as T
const links = (): string[] => [...host.querySelectorAll<HTMLInputElement>('input[aria-label^="Link "]')].map((l) => l.value)
const render = async (): Promise<void> => {
  act(() => root.render(<ProfileSettings />))
  await settle()
}
const save = (): void => act(() => q<HTMLButtonElement>('[data-testid="profile-save"]').click())

describe('the profile Save button', () => {
  it('a new, empty profile: Create is pressable, and a click focuses Bio and says what to fill', async () => {
    await render()
    const button = q<HTMLButtonElement>('[data-testid="profile-save"]')
    expect(button.textContent).toBe('Create profile')
    expect(button.disabled).toBe(false)
    expect(q('[data-testid="profile-save-note"]').textContent).toBe('')
    save()
    expect(q('[data-testid="profile-save-note"]').textContent).toBe(FILL_IN)
    expect(document.activeElement).toBe(q('#profile-bio'))
    expect(h.check).not.toHaveBeenCalled()
    expect(host.querySelector('[data-testid="confirm"]')).toBeNull()
    act(() => type(q('#profile-bio'), 'I build things'))
    expect(q('[data-testid="profile-save-note"]').textContent).toBe('')
    save()
    expect(h.check).toHaveBeenCalledTimes(1)
    expect(h.check.mock.calls[0]![2]).toBe('save your profile')
    expect(q('[data-testid="confirm"]').textContent).toBe('Create your profile?')
  })

  it('an unchanged profile says "Nothing changed." quietly and writes nothing', async () => {
    h.stored = { id: 'p', owner: ID, revision: 1, fields: { bio: 'hi', links: ['https://a.dev'] }, pubkeys: [] } as unknown as Profile
    await render()
    save()
    const note = q('[data-testid="profile-save-note"]')
    expect(note.textContent).toBe(NOTHING_CHANGED)
    expect(note.className).not.toMatch(/danger/)
    const first = note.firstElementChild
    save()
    expect(note.textContent).toBe(NOTHING_CHANGED)
    expect(note.firstElementChild).not.toBe(first)
    expect(h.check).not.toHaveBeenCalled()
  })

  it('a field that breaks the rule blocks the write and is focused', async () => {
    await render()
    act(() => type(q('#profile-link-0'), 'http://plain.dev'))
    save()
    expect(document.activeElement).toBe(q('#profile-link-0'))
    expect(q('[data-testid="profile-error-links"]')).not.toBeNull()
    expect(h.check).not.toHaveBeenCalled()
    expect(q('[data-testid="profile-save-note"]').textContent).toBe('')
  })

  it('stays pressable while the session cannot write: the guard opens its sheet on the click', async () => {
    h.signer = null
    h.check.mockImplementation(() => false)
    await render()
    act(() => type(q('#profile-location'), 'Lisbon'))
    expect(q<HTMLButtonElement>('[data-testid="profile-save"]').disabled).toBe(false)
    save()
    expect(h.check).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[data-testid="confirm"]')).toBeNull()
  })
})

describe('profile links', () => {
  it('shows the saved links and one empty box, and Add a link adds boxes up to four', async () => {
    h.stored = { id: 'p', owner: ID, revision: 1, fields: { links: ['https://a.dev'] }, pubkeys: [] } as unknown as Profile
    await render()
    expect(links()).toEqual(['https://a.dev', ''])
    act(() => q<HTMLButtonElement>('[data-testid="profile-add-link"]').click())
    expect(links()).toEqual(['https://a.dev', '', ''])
    expect(document.activeElement).toBe(q('#profile-link-2'))
    act(() => q<HTMLButtonElement>('[data-testid="profile-add-link"]').click())
    expect(links()).toHaveLength(4)
    expect(host.querySelector('[data-testid="profile-add-link"]')).toBeNull()
    save()
    expect(q('[data-testid="profile-save-note"]').textContent).toBe(NOTHING_CHANGED)
  })

  it('a new profile starts with one empty link box', async () => {
    await render()
    expect(links()).toEqual([''])
  })

  it('a full set of links shows no empty box and no Add a link', () => {
    const d = draftOf({ links: ['https://a.dev', 'https://b.dev', 'https://c.dev', 'https://d.dev'] })
    expect(d.links).toHaveLength(4)
    expect(draftOf({}, 0).links).toEqual([])
  })

  it('problemTarget points at the first broken link box', () => {
    const d = { ...draftOf({}), links: ['https://ok.dev', '', 'http://bad.dev', ''] }
    expect(problemTarget({ links: 'x' }, d)).toBe('profile-link-2')
    expect(problemTarget({ links: 'x' }, { ...d, links: ['https://ok.dev\u0085', 'http://bad.dev'] })).toBe('profile-link-1')
    expect(problemTarget({ bio: 'x', links: 'x' }, d)).toBe('profile-bio')
    expect(problemTarget({}, d)).toBeNull()
  })
})

describe('Add key', () => {
  it('is pressable with nothing pasted, and the click focuses the box with a one-line hint', async () => {
    await render()
    const add = q<HTMLButtonElement>('[data-testid="signing-key-add"]')
    expect(add.disabled).toBe(false)
    await act(async () => add.click())
    const hint = q('[data-testid="signing-key-hint"]')
    expect(hint.textContent).toBe(PASTE_A_KEY)
    expect(hint.className).not.toMatch(/danger/)
    expect(document.activeElement).toBe(q('#signing-key-paste'))
    expect(q('#signing-key-paste').getAttribute('aria-describedby')).toBe('signing-key-hint')
    expect(host.querySelector('[data-testid="signing-key-problem"]')).toBeNull()
    expect(h.check).not.toHaveBeenCalled()
    act(() => type(q('#signing-key-paste'), 'not a key'))
    expect(q('[data-testid="signing-key-hint"]').textContent).toBe('')
    await act(async () => q<HTMLButtonElement>('[data-testid="signing-key-add"]').click())
    await settle()
    expect(q('[data-testid="signing-key-problem"]')).not.toBeNull()
  })
})
