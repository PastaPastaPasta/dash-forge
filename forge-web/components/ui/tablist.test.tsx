// @vitest-environment jsdom
/**
 * WAI-ARIA horizontal tablist keyboard pattern: ArrowRight / ArrowLeft (wrapping, skipping
 * disabled tabs), Home / End, modifier keys ignored, and roving tabIndex.
 */

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { onTabListKeyDown, tabTabIndex } from './tablist'

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const key = (target: Element, init: KeyboardEventInit): void => {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
  })
}

function Tabs({ onPick }: { onPick?: (id: string) => void }): JSX.Element {
  const [active, setActive] = useState('one')
  const items = [
    { id: 'one', label: 'One', disabled: false },
    { id: 'two', label: 'Two', disabled: true },
    { id: 'three', label: 'Three', disabled: false },
    { id: 'four', label: 'Four', disabled: false },
  ]
  return (
    <div role="tablist" aria-label="Sample" onKeyDown={onTabListKeyDown}>
      {items.map((item, i) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          disabled={item.disabled}
          aria-selected={active === item.id}
          tabIndex={tabTabIndex(active === item.id, i, true)}
          onClick={() => {
            setActive(item.id)
            onPick?.(item.id)
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  )
}

describe('tablist keyboard navigation', () => {
  it('moves with ArrowRight / ArrowLeft (wrapping and skipping disabled tabs) and Home / End', () => {
    const pick = vi.fn()
    act(() => root.render(<Tabs onPick={pick} />))
    const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1, -1])

    tabs[0]!.focus()
    key(tabs[0]!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(tabs[2])
    expect(tabs[2]!.getAttribute('aria-selected')).toBe('true')
    expect(tabs.map((t) => t.tabIndex)).toEqual([-1, -1, 0, -1])

    key(tabs[2]!, { key: 'End' })
    expect(document.activeElement).toBe(tabs[3])
    expect(tabs[3]!.getAttribute('aria-selected')).toBe('true')

    // ArrowRight wraps from last enabled tab back to first.
    key(tabs[3]!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(tabs[0])
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true')

    // ArrowLeft wraps from first back to last.
    key(tabs[0]!, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(tabs[3])
    expect(tabs[3]!.getAttribute('aria-selected')).toBe('true')

    // Home jumps to first.
    key(tabs[3]!, { key: 'Home' })
    expect(document.activeElement).toBe(tabs[0])
    expect(pick).toHaveBeenCalledTimes(5)

    // Modified arrows (e.g. browser Alt+ArrowLeft Back) are ignored.
    key(tabs[0]!, { key: 'ArrowLeft', altKey: true })
    expect(document.activeElement).toBe(tabs[0])
    expect(pick).toHaveBeenCalledTimes(5)
  })

  it('gives the first tab tabIndex 0 when none is selected', () => {
    expect(tabTabIndex(false, 0, false)).toBe(0)
    expect(tabTabIndex(false, 1, false)).toBe(-1)
    expect(tabTabIndex(true, 2, true)).toBe(0)
  })
})
