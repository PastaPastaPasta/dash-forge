// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ErrorState } from './states'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let clock = Date.parse('2026-12-29T00:00:00Z')
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime((clock += 3_600_000))
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.restoreAllMocks()
})
const show = (onRetry = vi.fn()): typeof onRetry => {
  act(() => root.render(<ErrorState message="Failed to fetch" onRetry={onRetry} />))
  return onRetry
}
const wait = (ms: number): void => act(() => void vi.advanceTimersByTime(ms))

describe('a read nothing answered', () => {
  it('is a loading state while the first retries run, and names the trouble once it lasts', () => {
    const retry = show()
    expect(host.querySelector('[data-testid="read-unreachable"]')).toBeNull()
    expect(host.textContent).toContain('Still reading from Platform')
    wait(2_700)
    expect(retry).toHaveBeenCalled()
    expect(host.querySelector('[data-testid="read-unreachable"]')).toBeNull()
    wait(3_400)
    expect(host.querySelector('[data-testid="read-unreachable"]')?.textContent).toContain("Couldn't reach Dash Platform")
    expect(host.textContent).toContain('Try again')
  })

  it('does not start its quiet time over when a retry fails again', () => {
    show()
    wait(4_000)
    act(() => root.render(<p>loading</p>))
    wait(1_000)
    show()
    wait(1_100)
    expect(host.querySelector('[data-testid="read-unreachable"]')).not.toBeNull()
  })

  it('says so at once when the browser is offline', () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    show()
    expect(host.querySelector('[data-testid="read-unreachable"]')).not.toBeNull()
  })
})
