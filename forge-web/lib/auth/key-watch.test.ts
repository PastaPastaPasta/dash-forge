// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'

import { acknowledgeKeys, checkKeys, clearCliKeyExpected, cliKeyExpected, expectCliKey, forgetKeySnapshot, isForgeSignInKey, keyKind, markExpected, newKeysSince, type SignInKeyShape, type WatchedKey } from './key-watch'

const k = (keyId: number, o: Partial<WatchedKey> = {}): WatchedKey => ({ keyId, purpose: 0, level: 2, disabled: false, ...o })

describe('new-key alert', () => {
  beforeEach(() => localStorage.clear())

  it('says nothing on the first look, and records what it saw', () => {
    expect(checkKeys('devnet', 'id', [k(0, { level: 0 }), k(5)], [5])).toEqual([])
    expect(checkKeys('devnet', 'id', [k(0, { level: 0 }), k(5)], [5])).toEqual([])
  })

  it('names a live key this device did not add, until it is acknowledged', () => {
    checkKeys('devnet', 'id', [k(0, { level: 0 }), k(5)], [5])
    const keys = [k(0, { level: 0 }), k(5), k(6), k(7, { disabled: true })]
    expect(checkKeys('devnet', 'id', keys, [5]).map((x) => x.keyId)).toEqual([6])
    // Still there after a reload: the snapshot only moves on once seen.
    expect(checkKeys('devnet', 'id', keys, [5]).map((x) => x.keyId)).toEqual([6])
    acknowledgeKeys('devnet', 'id', [6])
    expect(checkKeys('devnet', 'id', keys, [5])).toEqual([])
  })

  it("never names this device's own keys, nor another identity's or network's snapshot", () => {
    checkKeys('devnet', 'id', [k(5)], [5])
    expect(checkKeys('devnet', 'id', [k(5), k(8)], [8])).toEqual([])
    expect(checkKeys('testnet', 'id', [k(9)], [])).toEqual([])
    expect(checkKeys('devnet', 'other', [k(9)], [])).toEqual([])
    forgetKeySnapshot('devnet', 'id')
    expect(checkKeys('devnet', 'id', [k(5), k(10)], [])).toEqual([])
  })

  it('never starts a snapshot from an acknowledgement', () => {
    acknowledgeKeys('devnet', 'id', [9])
    expect(checkKeys('devnet', 'id', [k(0, { level: 0 }), k(5), k(9)], [9])).toEqual([])
    expect(checkKeys('devnet', 'id', [k(0, { level: 0 }), k(5), k(9)], [9])).toEqual([])
  })

  it('compares against nothing when there is no snapshot', () => {
    expect(newKeysSince(null, [k(1)], [])).toEqual([])
    expect(newKeysSince([1], [k(1), k(2)], []).map((x) => x.keyId)).toEqual([2])
  })

  it('words keys plainly', () => {
    expect(keyKind({ purpose: 0, level: 0 })).toBe('master key')
    expect(keyKind({ purpose: 0, level: 2 })).toBe('high signing key')
    expect(keyKind({ purpose: 1, level: 3 })).toBe('medium encryption key')
  })
})

describe('a dg sign-in this device expected', () => {
  beforeEach(() => localStorage.clear())
  const NOW = 1_800_000_000_000
  const DAY = 24 * 60 * 60 * 1000
  const group = (id = 'GROUP') => ({ toJSON: () => ({ $type: 'contractGroup', id }) })
  const shape = (o: Partial<SignInKeyShape> = {}): SignInKeyShape => ({ purposeNumber: 0, securityLevelNumber: 2, totalBudget: 25_000_000_000n, expiresAt: BigInt(NOW + 180 * DAY), contractBounds: group(), ...o })

  it('has the shape of a dg sign-in key: HIGH authentication, the Forge group, a budget of at most 5 DASH, expiring within a year', () => {
    expect(isForgeSignInKey(shape(), 'GROUP', NOW)).toBe(true)
    expect(isForgeSignInKey(shape({ totalBudget: 500_000_000_000n }), 'GROUP', NOW)).toBe(true)
  })

  it('is no sign-in key in any other shape', () => {
    for (const o of [
      { securityLevelNumber: 0 }, { securityLevelNumber: 1 }, { securityLevelNumber: 3 }, { purposeNumber: 3 },
      { totalBudget: undefined }, { totalBudget: 0n }, { totalBudget: 500_000_000_001n },
      { expiresAt: undefined }, { expiresAt: BigInt(NOW - 1) }, { expiresAt: BigInt(NOW + 400 * DAY) },
      { contractBounds: undefined }, { contractBounds: group('OTHER') },
      { contractBounds: { toJSON: () => ({ $type: 'singleContract', id: 'GROUP' }) } },
    ] satisfies Partial<SignInKeyShape>[]) {
      expect(isForgeSignInKey(shape(o), 'GROUP', NOW), JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? String(v) : v))).toBe(false)
    }
    expect(isForgeSignInKey(shape(), undefined, NOW)).toBe(false)
  })

  it('is expected for a day after a dg auth login was copied here, per network, until cleared', () => {
    expect(cliKeyExpected('testnet', NOW)).toBe(false)
    expectCliKey('testnet', NOW)
    expect(cliKeyExpected('testnet', NOW + DAY - 1)).toBe(true)
    expect(cliKeyExpected('testnet', NOW + DAY)).toBe(false)
    expect(cliKeyExpected('mainnet', NOW)).toBe(false)
    clearCliKeyExpected('testnet')
    expect(cliKeyExpected('testnet', NOW)).toBe(false)
  })

  it('marks only a lone new key of the right shape, and only when one was expected', () => {
    const shapes = new Map([[6, true], [7, false]])
    expect(markExpected([k(6)], shapes, true)).toEqual([k(6, { expected: true })])
    expect(markExpected([k(6)], shapes, false)).toEqual([k(6)])
    expect(markExpected([k(7)], shapes, true)).toEqual([k(7)])
    expect(markExpected([k(6), k(8)], new Map([[6, true], [8, true]]), true)).toEqual([k(6), k(8)])
  })
})
