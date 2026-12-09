import { describe, expect, it } from 'vitest'
import { FIRST_POLL_DELAY_MS, POLL_MS, firstPollDelay, isInboxPage } from './inbox'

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

  it('waits no longer than one poll interval when the last poll is in the future', () => {
    expect(firstPollDelay(now + 10 * POLL_MS, now)).toBe(POLL_MS)
  })
})

describe('isInboxPage', () => {
  it('is the notifications page, with or without its trailing slash or a path-gateway prefix', () => {
    expect(isInboxPage('/notifications/')).toBe(true)
    expect(isInboxPage('/notifications')).toBe(true)
    expect(isInboxPage('/ipfs/bafyexample/notifications/', '/ipfs/bafyexample')).toBe(true)
    expect(isInboxPage('/dash-forge/notifications/', '/dash-forge')).toBe(true)
  })

  it('is not a repo or a file that happens to be named notifications', () => {
    expect(isInboxPage('/alice/notifications')).toBe(false)
    expect(isInboxPage('/repo/tree/notifications/')).toBe(false)
    expect(isInboxPage('/')).toBe(false)
  })
})
