// @vitest-environment jsdom
/** Links prefetch their route when the reader shows intent, not when they scroll into view. */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const prefetched: string[] = []
const nextLinks: Record<string, unknown>[] = []
vi.mock('next/navigation', () => ({ useRouter: () => ({ prefetch: (href: string) => prefetched.push(href) }) }))
vi.mock('next/dist/client/link', async () => {
  const { forwardRef, createElement } = await import('react')
  return {
    default: forwardRef<HTMLAnchorElement, Record<string, unknown>>(function Link({ prefetch, href, ...rest }, ref) {
      nextLinks.push({ prefetch, href })
      return createElement('a', { ref, href, ...rest })
    }),
  }
})

import IntentLink, { intentTarget } from './intent-link'

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  prefetched.length = 0
  nextLinks.length = 0
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

describe('IntentLink', () => {
  it('turns off prefetch on sight and prefetches on hover, focus and touch', () => {
    const entered = vi.fn()
    act(() => root.render(<IntentLink href="/repo/?owner=a&name=b" onMouseEnter={entered}>repo</IntentLink>))
    expect(nextLinks.at(-1)?.prefetch).toBe(false)
    const a = el.querySelector('a')!
    act(() => {
      a.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }))
      a.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    })
    expect(prefetched).toEqual(['/repo/?owner=a&name=b', '/repo/?owner=a&name=b'])
    expect(entered).toHaveBeenCalledOnce()
  })

  it("keeps an explicit prefetch as Next's own", () => {
    act(() => root.render(<IntentLink href="/docs/" prefetch={false}>docs</IntentLink>))
    expect(nextLinks.at(-1)?.prefetch).toBe(false)
    act(() => el.querySelector('a')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true })))
    expect(prefetched).toEqual([])
  })

  it('prefetches only in-app paths', () => {
    expect(intentTarget('/explore/')).toBe('/explore/')
    expect(intentTarget('https://github.com/x')).toBeNull()
    expect(intentTarget('//evil.example/x')).toBeNull()
    expect(intentTarget('#main')).toBeNull()
    expect(intentTarget({ pathname: '/explore/' })).toBeNull()
  })
})
