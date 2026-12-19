// @vitest-environment jsdom
/**
 * w25: a browser commit's button ("Update branch", Apply) is never disabled for a missing commit
 * name and email. The fields show beside it (open from the start, or after the first click with
 * `untilTried`, one per suggestion), with no Save of their own: the click checks them, saves them
 * and goes on in the same click.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PREFS_KEY } from '@/lib/view/prefs'
import { useCommitIdentityFields } from './branch-commit-panel'

vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const action = vi.fn()
function UpdateBranch({ untilTried = false }: { untilTried?: boolean }): JSX.Element {
  const identity = useCommitIdentityFields({ untilTried })
  return (
    <div>
      {identity.fields}
      <button
        type="button"
        data-testid="go"
        onClick={() => {
          const who = identity.take()
          if (who === null) return
          identity.keep(who)
          action(who)
        }}
      >
        Update branch
      </button>
    </div>
  )
}

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  window.localStorage.clear()
  action.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const q = (id: string): HTMLInputElement | null => host.querySelector<HTMLInputElement>(`[data-testid="${id}"]`)
const go = (): HTMLButtonElement => host.querySelector<HTMLButtonElement>('[data-testid="go"]')!
function type(el: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('the commit identity fields beside a browser commit button (w25)', () => {
  it('show from the start with no Save; an empty click says what is missing and does not commit', () => {
    act(() => root.render(<UpdateBranch />))
    expect(q('commit-identity-fields')).not.toBeNull()
    expect(go().disabled).toBe(false)
    expect([...host.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Update branch'])
    act(() => go().click())
    expect(q('commit-identity-name-problem')!.textContent).toBe('Enter your commit name.')
    expect(document.activeElement).toBe(q('commit-identity-name'))
    expect(action).not.toHaveBeenCalled()
    expect(window.localStorage.getItem(PREFS_KEY)).toBeNull()
  })

  it('a click with the fields filled saves them and goes on', () => {
    act(() => root.render(<UpdateBranch />))
    act(() => type(q('commit-identity-name')!, 'Alice Example'))
    act(() => type(q('commit-identity-email')!, 'alice@example.com'))
    act(() => go().click())
    expect(action).toHaveBeenCalledWith({ name: 'Alice Example', email: 'alice@example.com' })
    expect(JSON.parse(window.localStorage.getItem(PREFS_KEY)!)).toMatchObject({ mergeName: 'Alice Example', mergeEmail: 'alice@example.com' })
    expect(q('commit-identity-fields')).toBeNull()
  })

  it('with an identity saved, shows nothing and commits with it', () => {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify({ mergeName: 'Saved', mergeEmail: 'saved@example.com' }))
    act(() => root.render(<UpdateBranch />))
    expect(q('commit-identity-fields')).toBeNull()
    act(() => go().click())
    expect(action).toHaveBeenCalledWith({ name: 'Saved', email: 'saved@example.com' })
  })

  it('with untilTried, opens only at the first click, focused on the name', () => {
    act(() => root.render(<UpdateBranch untilTried />))
    expect(q('commit-identity-fields')).toBeNull()
    act(() => go().click())
    expect(q('commit-identity-fields')).not.toBeNull()
    expect(document.activeElement).toBe(q('commit-identity-name'))
    expect(action).not.toHaveBeenCalled()
  })
})
