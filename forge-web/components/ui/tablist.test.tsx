// @vitest-environment jsdom
/**
 * WAI-ARIA horizontal tablist keyboard pattern: ArrowRight / ArrowLeft (wrapping, skipping
 * disabled tabs), Home / End, modifier keys ignored, non-tab descendants ignored, and roving
 * tabIndex.
 */

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { onTabListKeyDown } from './tablist'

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
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          disabled={item.disabled}
          aria-selected={active === item.id}
          tabIndex={active === item.id ? 0 : -1}
          onClick={() => {
            setActive(item.id)
            onPick?.(item.id)
          }}
        >
          {item.label}
        </button>
      ))}
      <button type="button" data-testid="non-tab">
        Extra
      </button>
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

  it('ignores arrow keys pressed on a non-tab descendant inside a tablist', () => {
    const pick = vi.fn()
    act(() => root.render(<Tabs onPick={pick} />))
    const extra = host.querySelector<HTMLButtonElement>('[data-testid="non-tab"]')!
    extra.focus()
    key(extra, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(extra)
    expect(pick).not.toHaveBeenCalled()
  })

  it('activates the target tab on rapid Right -> Left even before aria-selected updates', () => {
    const clicks: string[] = []
    act(() =>
      root.render(
        <div role="tablist" aria-label="Async" onKeyDown={onTabListKeyDown}>
          <button type="button" role="tab" aria-selected tabIndex={0} onClick={() => clicks.push('a')}>
            A
          </button>
          <button type="button" role="tab" aria-selected={false} tabIndex={-1} onClick={() => clicks.push('b')}>
            B
          </button>
        </div>,
      ),
    )
    const [tabA, tabB] = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    tabA!.focus()
    key(tabA!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(tabB)
    // Before aria-selected flips asynchronously, ArrowLeft returns to A and still clicks it.
    key(tabB!, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(tabA)
    expect(clicks).toEqual(['b', 'a'])
  })
})
