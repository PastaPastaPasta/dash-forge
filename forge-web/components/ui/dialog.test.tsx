// @vitest-environment jsdom
/**
 * The shared dialog: a panel never taller than the screen, whose body scrolls between the title
 * and the actions (so a tall dialog's buttons stay in view on a phone); focus lands on the
 * `autoFocus` field and returns to the opener; the page under it does not scroll while it is open.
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

  it('closes on Escape', () => {
    const onClose = vi.fn()
    render(true, onClose)
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
