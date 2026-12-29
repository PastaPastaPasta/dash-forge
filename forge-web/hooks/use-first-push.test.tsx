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
const { FIRST_PUSH_POLL_MS, FIRST_PUSH_WAIT_MS, MAX_RELOADS, RELOAD_REST_MS, useFirstPush } = await import('./use-first-push')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let repo = { repoId: 'r0' } as RepoRef
let n = 0
let waiting = false
const onPushed = vi.fn<() => void | Promise<boolean>>()
let root: Root
let visible: 'visible' | 'hidden' = 'visible'
function Probe({ enabled }: { enabled: boolean }): null {
  waiting = useFirstPush(repo, enabled, onPushed)
  return null
}
const show = (enabled: boolean): void => act(() => root.render(<Probe enabled={enabled} />))
const pass = (ms: number): Promise<void> => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

beforeEach(() => {
  repo = { repoId: `r${++n}` } as RepoRef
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

  it('asks again after a failed read, rests after a re-read, and gives up on a push the page never shows', async () => {
    hasAnyPush.mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(true)
    show(true)
    await pass(FIRST_PUSH_POLL_MS * 2)
    expect(onPushed).toHaveBeenCalledTimes(1)
    await pass(RELOAD_REST_MS - FIRST_PUSH_POLL_MS)
    expect(onPushed).toHaveBeenCalledTimes(1)
    await pass(RELOAD_REST_MS * (MAX_RELOADS + 3))
    expect(onPushed).toHaveBeenCalledTimes(MAX_RELOADS)
    expect(waiting).toBe(false)
  })

  it('looks again soon after a re-read that failed, without counting it', async () => {
    hasAnyPush.mockResolvedValue(true)
    onPushed.mockResolvedValue(false)
    show(true)
    await pass(FIRST_PUSH_POLL_MS * (MAX_RELOADS + 4))
    expect(onPushed.mock.calls.length).toBeGreaterThan(MAX_RELOADS)
    expect(waiting).toBe(true)
    onPushed.mockReset().mockResolvedValue(true)
    await pass(FIRST_PUSH_POLL_MS * 2)
    expect(onPushed).toHaveBeenCalledTimes(1)
  })

  it('keeps the count and the rest when a private repo’s re-read unmounts the page', async () => {
    hasAnyPush.mockResolvedValue(true)
    const remount = async (ms: number): Promise<void> => {
      show(true)
      await pass(ms)
      act(() => root.unmount())
      root = createRoot(document.createElement('div'))
    }
    await remount(FIRST_PUSH_POLL_MS)
    expect(onPushed).toHaveBeenCalledTimes(1)
    await remount(FIRST_PUSH_POLL_MS * 2)
    expect(onPushed).toHaveBeenCalledTimes(1)
    for (let i = 0; i < MAX_RELOADS + 3; i++) await remount(RELOAD_REST_MS + FIRST_PUSH_POLL_MS)
    expect(onPushed).toHaveBeenCalledTimes(MAX_RELOADS)
  })

  it('stops saying it waits after an hour, and starts over when the tab is shown again', async () => {
    show(true)
    expect(waiting).toBe(true)
    await pass(FIRST_PUSH_WAIT_MS + FIRST_PUSH_POLL_MS * 2)
    expect(waiting).toBe(false)
    const reads = hasAnyPush.mock.calls.length
    await pass(FIRST_PUSH_POLL_MS * 10)
    expect(hasAnyPush).toHaveBeenCalledTimes(reads)
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')))
    expect(waiting).toBe(true)
    expect(hasAnyPush).toHaveBeenCalledTimes(reads + 1)
  })
})
