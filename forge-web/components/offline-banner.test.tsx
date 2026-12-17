// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { OfflineBanner } from './offline-banner'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let online = true

beforeEach(() => {
  online = true
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('OfflineBanner', () => {
  it('stays hidden while online, appears when going offline mid-session, and clears on reconnect', () => {
    act(() => root.render(<OfflineBanner />))
    expect(host.querySelector('[data-testid="offline-banner"]')).toBeNull()

    online = false
    act(() => {
      window.dispatchEvent(new Event('offline'))
    })
    const banner = host.querySelector('[data-testid="offline-banner"]')
    expect(banner).not.toBeNull()
    expect(banner?.textContent).toContain("You're offline")

    online = true
    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    expect(host.querySelector('[data-testid="offline-banner"]')).toBeNull()
  })
})
