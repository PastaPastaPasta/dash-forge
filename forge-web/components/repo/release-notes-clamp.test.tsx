// @vitest-environment jsdom
/** The releases list links a card's full notes only when its line clamp cuts them. */

import { act, useRef, type MutableRefObject } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { useClamped } from './releases-content'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let seen: boolean | null = null
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  seen = null
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function Box({ scroll, client, on = true }: { scroll: number; client: number; on?: boolean }): JSX.Element {
  const box = useRef<HTMLDivElement | null>(null) as MutableRefObject<HTMLDivElement | null>
  seen = useClamped(box, on, 'notes')
  return (
    <div
      ref={(el) => {
        if (el !== null) {
          Object.defineProperty(el, 'scrollHeight', { configurable: true, value: scroll })
          Object.defineProperty(el, 'clientHeight', { configurable: true, value: client })
        }
        box.current = el
      }}
    />
  )
}

describe('useClamped', () => {
  it('is true only when the text overflows its clamp, and never when off', () => {
    act(() => root.render(<Box scroll={200} client={120} />))
    expect(seen).toBe(true)
    act(() => root.unmount())
    root = createRoot(host)
    act(() => root.render(<Box scroll={60} client={60} />))
    expect(seen).toBe(false)
    act(() => root.unmount())
    root = createRoot(host)
    act(() => root.render(<Box scroll={200} client={120} on={false} />))
    expect(seen).toBe(false)
  })
})
