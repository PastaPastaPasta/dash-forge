// @vitest-environment jsdom
/**
 * The shared dialog: a panel never taller than the screen, whose body scrolls between the title
 * and the actions (so a tall dialog's buttons stay in view on a phone); focus lands on the
 * `autoFocus` field and returns to the opener; the page under it does not scroll while it is open;
 * an overflowing body is a focus stop the keyboard can scroll.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Dialog } from './dialog'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
  document.body.style.overflow = ''
})

const render = (open: boolean, onClose = vi.fn()): void =>
  act(() =>
    root.render(
      <Dialog open={open} onClose={onClose} title="New board" footer={<button type="button">Sign &amp; create</button>}>
        <input aria-label="Name" autoFocus />
        <p>Template</p>
      </Dialog>,
    ),
  )

describe('Dialog', () => {
  it('keeps the actions out of the scrolling body, in a panel capped at the screen’s height', () => {
    render(true)
    const panel = document.querySelector('[role="dialog"]') as HTMLElement
    const body = panel.querySelector('[data-testid="dialog-body"]') as HTMLElement
    const footer = panel.querySelector('[data-testid="dialog-footer"]') as HTMLElement
    expect(panel.className).toMatch(/\bflex-col\b/)
    expect(panel.className).toContain('max-h-[calc(100dvh-10vh-1rem)]')
    expect(body.className).toMatch(/\boverflow-y-auto\b/)
    expect(body.className).toMatch(/\bmin-h-0\b/)
    expect(body.contains(footer)).toBe(false)
    expect(footer.className).toMatch(/\bshrink-0\b/)
    expect(body.nextElementSibling).toBe(footer)
    expect(footer.textContent).toBe('Sign & create')
  })

  it('focuses the autoFocus field, locks the page scroll while open, and gives both back on close', () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    document.body.style.overflow = 'auto'
    render(true)
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Name')
    expect(document.body.style.overflow).toBe('hidden')
    render(false)
    expect(document.body.style.overflow).toBe('auto')
    expect(document.activeElement).toBe(opener)
    opener.remove()
  })

  it('makes the body a labelled focus stop only while it overflows, so the keyboard can scroll it', () => {
    render(true)
    const body = () => document.querySelector('[data-testid="dialog-body"]') as HTMLElement
    expect(body().hasAttribute('tabindex')).toBe(false)
    expect(body().getAttribute('role')).toBeNull()
    render(false)
    const height = (over: number) => function (this: HTMLElement): number {
      return this.dataset['testid'] === 'dialog-body' ? over : 0
    }
    const sh = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(height(900))
    const ch = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(height(400))
    render(true)
    expect(body().tabIndex).toBe(0)
    expect(body().getAttribute('role')).toBe('region')
    expect(body().getAttribute('aria-label')).toBe('New board')
    sh.mockRestore()
    ch.mockRestore()
  })

  it('closes on Escape', () => {
    const onClose = vi.fn()
    render(true, onClose)
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
