// @vitest-environment jsdom
/**
 * w25: a browser commit's button ("Update branch", Apply) is never disabled for a missing commit
 * name and email. The fields show beside it (open from the start, or after the first click with
 * `untilTried`, one per suggestion), with no Save of their own: the click checks them, saves them
 * and goes on in the same click. What is typed in one set of fields is what every other set on the
 * page has (the merge box and "Update branch" ask for the same identity).
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PREFS_KEY } from '@/lib/view/prefs'
import { useCommitIdentityFields } from './branch-commit-panel'

vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const action = vi.fn()
function UpdateBranch({ untilTried = false, id = 'go' }: { untilTried?: boolean; id?: string }): JSX.Element {
  const identity = useCommitIdentityFields({ untilTried })
  return (
    <div>
      {identity.fields}
      <button
        type="button"
        data-testid={id}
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

  it('with untilTried, the first click only opens them, focused on the name with nothing marked wrong', () => {
    act(() => root.render(<UpdateBranch untilTried />))
    expect(q('commit-identity-fields')).toBeNull()
    act(() => go().click())
    expect(q('commit-identity-fields')).not.toBeNull()
    expect(document.activeElement).toBe(q('commit-identity-name'))
    expect(q('commit-identity-name-problem')).toBeNull()
    expect(action).not.toHaveBeenCalled()
    act(() => go().click())
    expect(q('commit-identity-name-problem')!.textContent).toBe('Enter your commit name.')
    expect(action).not.toHaveBeenCalled()
  })

  it('shares what is typed: filled in one set of fields, another button commits with it', () => {
    act(() =>
      root.render(
        <>
          <UpdateBranch id="merge" />
          <UpdateBranch id="update" />
        </>,
      ),
    )
    const [name, email] = [host.querySelectorAll<HTMLInputElement>('[data-testid="commit-identity-name"]'), host.querySelectorAll<HTMLInputElement>('[data-testid="commit-identity-email"]')]
    act(() => type(name[0]!, 'Alice Example'))
    act(() => type(email[0]!, 'alice@example.com'))
    expect(name[1]!.value).toBe('Alice Example')
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="update"]')!.click())
    expect(action).toHaveBeenCalledWith({ name: 'Alice Example', email: 'alice@example.com' })
    expect(q('commit-identity-fields')).toBeNull()
  })

  it('drops what was typed once no fields are shown', () => {
    act(() => root.render(<UpdateBranch />))
    act(() => type(q('commit-identity-name')!, 'Half typed'))
    act(() => root.render(<></>))
    act(() => root.render(<UpdateBranch />))
    expect(q('commit-identity-name')!.value).toBe('')
  })
})
