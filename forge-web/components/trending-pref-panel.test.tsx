// @vitest-environment jsdom
/**
 * Settings → Stars: the "Count my stars toward Trending" toggle on a beat-shaped contract, and no
 * section at all on a fused-star one (RC2 C1) or while the shape is read.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { StarShape } from '@/lib/repo/star-shape'

let shape: StarShape | null = null
vi.mock('@/hooks/use-star-shape', () => ({ useStarShape: () => shape }))

const { TrendingPrefPanel } = await import('./trending-pref-panel')

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

function render(s: StarShape | null): HTMLElement | null {
  shape = s
  act(() => root.render(<TrendingPrefPanel />))
  return el.querySelector('[data-testid="trending-pref"]')
}

describe('TrendingPrefPanel', () => {
  it('offers the toggle on a beat-shaped star', () => {
    const panel = render('beat')!
    expect(panel.querySelector('[data-testid="trending-pref-toggle"]')).not.toBeNull()
    expect(panel.textContent).toContain('Count my stars toward Trending')
  })

  it.each([['fused' as const], [null]])('shows no section on a %s star shape, as there is nothing to choose', (s) => {
    render(s)
    expect(el.innerHTML).toBe('')
  })
})
