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

  it('stays an alarm for any key not expected, or for more than one key', () => {
    for (const keys of [[k(0, { level: 0 })], [k(7)], [k(6, { expected: true }), k(7)]]) {
      render(keys)
      expect(q('[data-testid="new-key-notice"]')).toBeNull()
      expect(q('[data-testid="new-key-alert"]')!.getAttribute('role')).toBe('alert')
    }
    render([k(0, { level: 0 })])
    expect(q('[data-testid="new-key-alert"]')!.textContent).toContain('A new master key means someone else may control your identity.')
  })

  it('renders nothing with no new keys', () => {
    render([])
    expect(host.innerHTML).toBe('')
  })
})
