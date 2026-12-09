import { describe, expect, it } from 'vitest'
import { FIRST_POLL_DELAY_MS, firstPollDelay } from './use-inbox'
import { POLL_MS } from '@/lib/view/inbox'

describe('firstPollDelay', () => {
  const now = 1_000_000_000

  it('waits the first delay when this browser never polled', () => {
    expect(firstPollDelay(null, now)).toBe(FIRST_POLL_DELAY_MS)
  })

  it('waits out the rest of the poll interval after a recent poll', () => {
    expect(firstPollDelay(now - 10_000, now)).toBe(POLL_MS - 10_000)
  })

  it('never polls sooner than the first delay, however old the last poll', () => {
    expect(firstPollDelay(now - 10 * POLL_MS, now)).toBe(FIRST_POLL_DELAY_MS)
    expect(firstPollDelay(now - POLL_MS + 1_000, now)).toBe(FIRST_POLL_DELAY_MS)
  })
})
