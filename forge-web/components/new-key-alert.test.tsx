// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WatchedKey } from '@/lib/auth/key-watch'

const auth = vi.hoisted(() => ({ newKeys: [] as WatchedKey[], acknowledge: vi.fn() }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ newKeys: auth.newKeys, controller: { acknowledgeNewKeys: auth.acknowledge } }) }))
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: { href: string; children: unknown }) => <a href={href} {...rest}>{children as never}</a> }))

const { NewKeyAlert } = await import('./new-key-alert')
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
const k = (keyId: number, o: Partial<WatchedKey> = {}): WatchedKey => ({ keyId, purpose: 0, level: 2, disabled: false, ...o })
const q = (sel: string) => host.querySelector<HTMLElement>(sel)
const render = (keys: WatchedKey[]) => {
  auth.newKeys = keys
  act(() => root.render(<NewKeyAlert />))
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  auth.acknowledge.mockReset()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('the new-key alert', () => {
  it('asks "your dg sign-in?" for the one key this device expected, still naming it and offering Review', () => {
    render([k(6, { expected: true })])
    expect(q('[data-testid="new-key-alert"]')).toBeNull()
    const notice = q('[data-testid="new-key-notice"]')!
    expect(notice.getAttribute('role')).toBe('status')
    expect(notice.textContent).toContain('Key #6 was added to your identity: your dg auth login? It can act as you on Forge until it expires or is disabled.')
    expect(q('[data-testid="new-key-review"]')!.getAttribute('href')).toBe('/settings/keys/#disable')
    act(() => q('[data-testid="new-key-mine"]')!.click())
    expect(auth.acknowledge).toHaveBeenCalledOnce()
  })

  it('stays an alarm for any key not expected', () => {
    for (const keys of [[k(0, { level: 0 })], [k(7)], [k(7), k(9)]]) {
      render(keys)
      expect(q('[data-testid="new-key-notice"]')).toBeNull()
      expect(q('[data-testid="new-key-alert"]')!.getAttribute('role')).toBe('alert')
    }
    render([k(0, { level: 0 })])
    expect(q('[data-testid="new-key-alert"]')!.textContent).toContain('A new master key means someone else may control your identity.')
  })

  it('shows the expected key calmly beside an alarm naming only the other keys, each acknowledged on its own', () => {
    render([k(6, { expected: true }), k(8, { purpose: 1, level: 3, sync: true })])
    const alarm = q('[data-testid="new-key-alert"]')!
    const notice = q('[data-testid="new-key-notice"]')!
    expect(alarm.textContent).toContain('A key was added to your identity since this device last checked: #8 (medium encryption key).')
    expect(alarm.textContent).not.toContain('#6')
    expect(notice.textContent).toContain('Key #6 was added to your identity: your dg auth login?')
    act(() => alarm.querySelector<HTMLElement>('[data-testid="new-key-mine"]')!.click())
    expect(auth.acknowledge).toHaveBeenLastCalledWith([8])
    act(() => notice.querySelector<HTMLElement>('[data-testid="new-key-mine"]')!.click())
    expect(auth.acknowledge).toHaveBeenLastCalledWith([6])
  })

  it('keeps a sync-shaped key red, and says how to prove it is yours', () => {
    render([k(8, { purpose: 1, level: 3, sync: true })])
    expect(q('[data-testid="new-key-notice"]')).toBeNull()
    expect(q('[data-testid="new-key-alert"]')!.textContent).toContain('Moved settings sync with dg? Add the sync key with your recovery phrase: a key your move made then leaves this alert.')
    expect(q('[data-testid="new-key-sync-add"]')!.getAttribute('href')).toBe('/settings/storage/#sync')
    render([k(8, { purpose: 1, level: 3, sync: true }), k(0, { level: 0 })])
    expect(q('[data-testid="new-key-sync-add"]')).toBeNull()
    render([k(7)])
    expect(q('[data-testid="new-key-sync-add"]')).toBeNull()
  })

  it('renders nothing with no new keys', () => {
    render([])
    expect(host.innerHTML).toBe('')
  })
})
