import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { noteRead, pageReadsDone, resetPageReads } from './page-reads'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  resetPageReads()
  vi.useRealTimers()
})

/** Whether `wait` is over, `ms` from now. */
const overAfter = async (wait: Promise<void>, ms: number): Promise<boolean> => {
  let over = false
  void wait.then(() => (over = true))
  await vi.advanceTimersByTimeAsync(ms)
  return over
}

describe('pageReadsDone', () => {
  it('waits for every read, and for the next one a page starts right after', async () => {
    const first = noteRead('content')
    const wait = pageReadsDone({ maxMs: 20_000 })
    expect(await overAfter(wait, 5_000)).toBe(false)
    first()
    await vi.advanceTimersByTimeAsync(100)
    const second = noteRead('content')
    expect(await overAfter(wait, 5_000)).toBe(false)
    second()
    second()
    expect(await overAfter(wait, 400)).toBe(true)
  })

  it("does not wait for the repo's own read when asked for the content's alone, nor ever for one nobody waits for", async () => {
    noteRead('repo')
    noteRead('none')
    expect(await overAfter(pageReadsDone({ of: 'content', maxMs: 20_000 }), 400)).toBe(true)
    expect(await overAfter(pageReadsDone({ maxMs: 20_000 }), 400)).toBe(false)
  })

  it('ends at its longest, or when it is no longer wanted', async () => {
    noteRead('content')
    expect(await overAfter(pageReadsDone({ maxMs: 2_000 }), 2_001)).toBe(true)
    const stop = new AbortController()
    const wait = pageReadsDone({ maxMs: 20_000, signal: stop.signal })
    stop.abort()
    expect(await overAfter(wait, 0)).toBe(true)
  })
})
