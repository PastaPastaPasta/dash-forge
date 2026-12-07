/**
 * An action's toast ends once every one of its writes reported its charge, however late the
 * measurement lands (not after a fixed wait), and never waits forever.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { actionReportsSettled, noteActionReport } from './spend-scope'

const after = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.runOnlyPendingTimers()
  vi.useRealTimers()
})

/** Whether `p` has settled once the timers have run up to now. */
async function settled(p: Promise<void>): Promise<boolean> {
  let done = false
  void p.then(() => (done = true))
  await vi.advanceTimersByTimeAsync(0)
  return done
}

describe('actionReportsSettled', () => {
  it('an action with nothing to report ends at once', async () => {
    expect(await settled(actionReportsSettled('none', 45_000))).toBe(true)
  })

  it('waits for every report of the action, a late one too, and only for its own', async () => {
    noteActionReport('a', after(5_000))
    noteActionReport('a', after(30_000))
    noteActionReport('b', after(40_000))
    const wait = actionReportsSettled('a', 45_000)
    await vi.advanceTimersByTimeAsync(29_000)
    expect(await settled(wait)).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await settled(wait)).toBe(true)
  })

  it('a report noted while it waits is waited for too', async () => {
    noteActionReport('c', after(1_000))
    const wait = actionReportsSettled('c', 45_000)
    await vi.advanceTimersByTimeAsync(500)
    noteActionReport('c', after(10_000))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await settled(wait)).toBe(false)
    await vi.advanceTimersByTimeAsync(9_500)
    expect(await settled(wait)).toBe(true)
  })

  it('a failed report counts as settled, and a hung one gives up at the cap', async () => {
    noteActionReport('d', Promise.reject(new Error('unreadable')))
    expect(await settled(actionReportsSettled('d', 45_000))).toBe(true)
    noteActionReport('e', new Promise(() => undefined))
    const wait = actionReportsSettled('e', 45_000)
    await vi.advanceTimersByTimeAsync(44_000)
    expect(await settled(wait)).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await settled(wait)).toBe(true)
  })
})
