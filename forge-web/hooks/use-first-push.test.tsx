// @vitest-environment jsdom
/** The empty repo page's wait for its first push: when it reads, when it re-reads the page, when it stops. */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepoRef } from '@/lib/repo'

const hasAnyPush = vi.hoisted(() => vi.fn<() => Promise<boolean>>())
vi.mock('@/lib/repo/first-push', () => ({ hasAnyPush }))
const sdk = {}
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk, ready: true }) }))
const { FIRST_PUSH_POLL_MS, FIRST_PUSH_WAIT_MS, MAX_RELOADS, useFirstPush } = await import('./use-first-push')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const repo = { repoId: 'r' } as RepoRef
const onPushed = vi.fn()
let root: Root
let visible: 'visible' | 'hidden' = 'visible'
function Probe({ enabled }: { enabled: boolean }): null {
  useFirstPush(repo, enabled, onPushed)
  return null
}
const show = (enabled: boolean): void => act(() => root.render(<Probe enabled={enabled} />))
const pass = (ms: number): Promise<void> => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

beforeEach(() => {
  vi.useFakeTimers()
  visible = 'visible'
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visible)
  hasAnyPush.mockReset().mockResolvedValue(false)
  onPushed.mockReset()
  root = createRoot(document.createElement('div'))
})
afterEach(() => {
  act(() => root.unmount())
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('useFirstPush', () => {
  it('reads on an interval and re-reads the page once a push is there', async () => {
    show(true)
    await pass(FIRST_PUSH_POLL_MS)
    expect(hasAnyPush).toHaveBeenCalledTimes(1)
    expect(onPushed).not.toHaveBeenCalled()
    hasAnyPush.mockResolvedValue(true)
    await pass(FIRST_PUSH_POLL_MS)
    expect(onPushed).toHaveBeenCalledTimes(1)
    show(false)
    await pass(FIRST_PUSH_POLL_MS * 3)
    expect(hasAnyPush).toHaveBeenCalledTimes(2)
  })

  it('reads nothing while hidden, and at once when shown again', async () => {
    visible = 'hidden'
    show(true)
    await pass(FIRST_PUSH_POLL_MS * 5)
    expect(hasAnyPush).not.toHaveBeenCalled()
    visible = 'visible'
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')))
    expect(hasAnyPush).toHaveBeenCalledTimes(1)
  })

  it('asks again after a failed read, and gives up on a push the page never shows', async () => {
    hasAnyPush.mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(true)
    show(true)
    await pass(FIRST_PUSH_POLL_MS * (MAX_RELOADS + 6))
    expect(onPushed).toHaveBeenCalledTimes(MAX_RELOADS)
  })

  it('stops after the wait is over', async () => {
    show(true)
    await pass(FIRST_PUSH_WAIT_MS + FIRST_PUSH_POLL_MS)
    const reads = hasAnyPush.mock.calls.length
    await pass(FIRST_PUSH_POLL_MS * 10)
    expect(hasAnyPush).toHaveBeenCalledTimes(reads)
  })
})
