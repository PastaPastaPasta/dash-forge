import { afterEach, describe, expect, it } from 'vitest'

import { lockVault } from '../auth/vault'
import { participantKeys, seedFromMnemonic } from './derive'
import { lockAll, NotAMemberError, unlockedFor, unlockPhrase } from './store'

const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

describe('org seed vault lock hygiene', () => {
  afterEach(() => {
    lockAll()
  })

  it('wipes unlocked org seed and derived secrets when lockVault() runs', () => {
    const expected = participantKeys(seedFromMnemonic(PHRASE, ''))
    const unlocked = unlockPhrase(PHRASE, '', [expected.authPub])
    expect(unlockedFor(expected.authPub)).toBe(unlocked)
    expect(unlocked.seed.some((b) => b !== 0)).toBe(true)
    expect(unlocked.keys.authSecret.some((b) => b !== 0)).toBe(true)
    expect(unlocked.keys.transportSecret.some((b) => b !== 0)).toBe(true)

    // Locking the browser vault synchronously clears and zeroizes org secrets even without any mounted hook.
    lockVault()
    expect(unlockedFor(expected.authPub)).toBeNull()
    expect(unlocked.seed.every((b) => b === 0)).toBe(true)
    expect(unlocked.keys.authSecret.every((b) => b === 0)).toBe(true)
    expect(unlocked.keys.transportSecret.every((b) => b === 0)).toBe(true)
  })

  it('returns the existing live entry on duplicate unlock without zeroing keys held by in-flight callers', () => {
    const expected = participantKeys(seedFromMnemonic(PHRASE, ''))
    const first = unlockPhrase(PHRASE, '', [expected.authPub])
    const seedSnapshot = new Uint8Array(first.seed)
    const authSnapshot = new Uint8Array(first.keys.authSecret)

    const second = unlockPhrase(PHRASE, '', [expected.authPub])
    expect(second).toBe(first)
    expect(first.seed).toEqual(seedSnapshot)
    expect(first.keys.authSecret).toEqual(authSnapshot)
  })

  it('rejects a non-member phrase without leaving an unlocked entry', () => {
    expect(() => unlockPhrase(PHRASE, '', ['0'.repeat(64)])).toThrow(NotAMemberError)
    const keys = participantKeys(seedFromMnemonic(PHRASE, ''))
    expect(unlockedFor(keys.authPub)).toBeNull()
  })
})
