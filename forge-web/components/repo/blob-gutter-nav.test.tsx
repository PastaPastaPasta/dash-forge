// @vitest-environment jsdom
/**
 * Keyboard navigation in the code line-number gutter: one roving Tab stop for the whole file,
 * ArrowUp / ArrowDown / Home / End move focus between lines, and Enter / Space select lines
 * (with Shift extending the range).
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/view', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/view')>()
  return { ...real, highlightBlob: vi.fn(() => new Promise(() => undefined)) }
})

import { TextLines } from './blob-content'

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  window.history.replaceState(null, '', '/repo/blob/')
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  window.history.replaceState(null, '', '/')
})

const key = (target: Element, init: KeyboardEventInit): void => {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
  })
}

describe('TextLines keyboard line navigation', () => {
  it('exposes one roving Tab stop and navigates/selects lines with Arrow, Home, End, Space and Shift+Enter', () => {
    act(() => root.render(<TextLines text={'one\ntwo\nthree\nfour\n'} name="demo.txt" permalink="/repo/blob/?owner=o&name=r" />))
    const links = () => [...host.querySelectorAll<HTMLAnchorElement>('a[data-line-number]')]
    expect(links()).toHaveLength(4)
    // Only line 1 is in the Tab order initially.
    expect(links().map((a) => a.tabIndex)).toEqual([0, -1, -1, -1])

    links()[0]!.focus()
    key(links()[0]!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(links()[1])
    expect(links().map((a) => a.tabIndex)).toEqual([-1, 0, -1, -1])

    // Space selects line 2.
    key(links()[1]!, { key: ' ' })
    expect(window.location.hash).toBe('#L2')
    expect(host.querySelector('#L2')?.getAttribute('data-selected')).toBe('true')

    // End jumps to line 4; Shift+Enter extends the selection to #L2-L4.
    key(links()[1]!, { key: 'End' })
    expect(document.activeElement).toBe(links()[3])
    key(links()[3]!, { key: 'Enter', shiftKey: true })
    expect(window.location.hash).toBe('#L2-L4')
    expect(host.querySelector('#L3')?.getAttribute('data-selected')).toBe('true')
    expect(host.querySelector('#L4')?.getAttribute('data-selected')).toBe('true')

    // Home returns to line 1; ArrowUp at line 1 clamps to line 1.
    key(links()[3]!, { key: 'Home' })
    expect(document.activeElement).toBe(links()[0])
    key(links()[0]!, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(links()[0])
  })
})
