// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ identity: 'ME' as string | null, prefs: { stars: false, pushes: true } as { stars: boolean; pushes: boolean } | null, setPrefs: vi.fn() }))
vi.mock('next/link', () => ({ default: (props: React.ComponentProps<'a'>) => <a {...props} /> }))
vi.mock('@/components/sign-in-button', () => ({ SignInButton: () => <button type="button">Sign in</button> }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: state.identity }) }))
vi.mock('@/hooks/use-inbox', () => ({ useInboxStore: () => ({ prefs: state.prefs }), useInboxActions: () => ({ setPrefs: state.setPrefs }) }))

import { InboxPrefs } from './inbox-prefs'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  Object.assign(state, { identity: 'ME', prefs: { stars: false, pushes: true } })
  state.setPrefs.mockReset()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})
const boxes = (): HTMLInputElement[] => [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]

describe('InboxPrefs', () => {
  it('changes one choice and keeps the other', () => {
    act(() => root.render(<InboxPrefs />))
    expect(boxes().map((b) => b.checked)).toEqual([false, true])
    act(() => boxes()[0]!.click())
    expect(state.setPrefs).toHaveBeenCalledWith({ stars: true, pushes: true })
  })

  it('waits for the saved choices before taking a change', () => {
    state.prefs = null
    act(() => root.render(<InboxPrefs />))
    expect(host.querySelector('fieldset')?.disabled).toBe(true)
  })

  it('offers sign-in instead of choices when signed out', () => {
    state.identity = null
    act(() => root.render(<InboxPrefs />))
    expect(boxes()).toHaveLength(0)
    expect(host.textContent).toContain('Sign in')
  })
})
