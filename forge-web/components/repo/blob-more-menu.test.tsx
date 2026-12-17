// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: () => undefined }) }))

import { BlobMoreMenu } from './blob-content'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
const copied: string[] = []

beforeEach(() => {
  copied.length = 0
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copied.push(text)
      },
    },
  })
  window.history.replaceState(null, '', '/repo/blob/?owner=o&name=r&path=a.ts')
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  window.history.replaceState(null, '', '/')
})

describe('BlobMoreMenu live line-range permalink', () => {
  it('reads window.location.hash at click time even when selection changes after menu render', async () => {
    const base = 'https://forge.example/o/r/blob/0123456789abcdef0123456789abcdef01234567/a.ts'
    act(() => root.render(<BlobMoreMenu oid="0123456789abcdef0123456789abcdef01234567" name="a.ts" rawHref={null} downloadHref={null} permalink={base} />))

    // Open the menu before any line is selected.
    act(() => (host.querySelector('[data-testid="blob-more"]') as HTMLButtonElement).click())
    const btn = () => host.querySelector('[data-testid="copy-permalink"]') as HTMLButtonElement
    expect(btn().getAttribute('data-href')).toBe(base)

    // Simulate line selection via replaceState while the menu is already open (no re-render of BlobMoreMenu).
    window.history.replaceState(null, '', '/repo/blob/?owner=o&name=r&path=a.ts#L10-L20')
    await act(async () => {
      btn().click()
      await Promise.resolve()
    })
    expect(copied).toEqual([`${base}#L10-L20`])

    // Closing and reopening also updates data-href to reflect the live range.
    act(() => (host.querySelector('[data-testid="blob-more"]') as HTMLButtonElement).click())
    act(() => (host.querySelector('[data-testid="blob-more"]') as HTMLButtonElement).click())
    expect(btn().getAttribute('data-href')).toBe(`${base}#L10-L20`)
  })
})
