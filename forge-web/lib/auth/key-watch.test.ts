// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'

import { acknowledgeKeys, checkKeys, clearCliKeyExpected, expectCliKey, forgetKeySnapshot, isForgeSignInKey, isForgeSyncKey, keyKind, markExpected, newKeysSince, type SignInKeyShape, type WatchedKey } from './key-watch'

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

  it('marks a lone sign-in-shaped key within 6 hours of a copy by this identity, and then only that key', () => {
    const H = 60 * 60 * 1000
    const shapes = new Map([[6, true], [7, false], [9, true]])
    expect(markExpected('testnet', 'me', [k(6)], shapes, NOW)).toEqual([k(6)])
    expectCliKey('testnet', 'me', NOW)
    expect(markExpected('testnet', 'other', [k(6)], shapes, NOW + H)).toEqual([k(6)])
    expect(markExpected('mainnet', 'me', [k(6)], shapes, NOW + H)).toEqual([k(6)])
    expect(markExpected('testnet', 'me', [k(7)], shapes, NOW + H)).toEqual([k(7)])
    expect(markExpected('testnet', 'me', [k(6), k(9)], shapes, NOW + H)).toEqual([k(6), k(9)])
    expect(markExpected('testnet', 'me', [k(6)], shapes, NOW + 6 * H)).toEqual([k(6)])
    expect(markExpected('testnet', 'me', [k(6)], shapes, NOW + H)).toEqual([k(6, { expected: true })])
    // Bound to key 6 now: a reload keeps it calm, another key is not.
    expect(markExpected('testnet', 'me', [k(6)], shapes, NOW + 2 * H)).toEqual([k(6, { expected: true })])
    expect(markExpected('testnet', 'me', [k(9)], shapes, NOW + 2 * H)).toEqual([k(9)])
    clearCliKeyExpected('testnet')
    expect(markExpected('testnet', 'me', [k(6)], shapes, NOW + 2 * H)).toEqual([k(6)])
  })

  it('takes a copy made while signed out for whoever signs in, and refuses a mark from the future', () => {
    const shapes = new Map([[6, true]])
    expectCliKey('testnet', null, NOW)
    expect(markExpected('testnet', 'anyone', [k(6)], shapes, NOW + 1)).toEqual([k(6, { expected: true })])
    expectCliKey('testnet', 'me', NOW + 1000)
    expect(markExpected('testnet', 'me', [k(6)], shapes, NOW)).toEqual([k(6)])
  })

  it('keeps the expected key calm when other keys arrive with it, and names only those in the alarm', () => {
    const H = 60 * 60 * 1000
    // 6: the dg sign-in; 8: the sync key dg moved; 9: another sign-in-shaped key.
    const shapes = new Map([[6, true], [8, false], [9, true]])
    expectCliKey('testnet', 'me', NOW)
    // Both arrived before this browser looked: the one sign-in-shaped key binds, the other stays red.
    expect(markExpected('testnet', 'me', [k(6), k(8, { purpose: 1, level: 3, sync: true })], shapes, NOW + H)).toEqual([k(6, { expected: true }), k(8, { purpose: 1, level: 3, sync: true })])
    // Bound to 6: a later key (even of the sign-in shape) never takes its place, and never hides it.
    expect(markExpected('testnet', 'me', [k(6), k(9)], shapes, NOW + 2 * H)).toEqual([k(6, { expected: true }), k(9)])
    expect(markExpected('testnet', 'me', [k(9), k(8)], shapes, NOW + 2 * H)).toEqual([k(9), k(8)])
  })

  it('binds nothing when two new keys have the sign-in shape, nor for a sync-shaped key alone', () => {
    const shapes = new Map([[6, true], [8, false], [9, true]])
    expectCliKey('testnet', 'me', NOW)
    expect(markExpected('testnet', 'me', [k(6), k(8), k(9)], shapes, NOW + 1)).toEqual([k(6), k(8), k(9)])
    expect(markExpected('testnet', 'me', [k(8, { sync: true })], shapes, NOW + 1)).toEqual([k(8, { sync: true })])
    // Still unbound: a lone sign-in key later binds as before.
    expect(markExpected('testnet', 'me', [k(9)], shapes, NOW + 2)).toEqual([k(9, { expected: true })])
  })
})

describe('the settings-sync key shape', () => {
  const bounds = ($type: string, id: string) => ({ toJSON: () => ({ $type, id }) })
  it('is ENCRYPTION bound to forge-user alone', () => {
    expect(isForgeSyncKey({ purposeNumber: 1, contractBounds: bounds('singleContract', 'USER') }, 'USER')).toBe(true)
    expect(isForgeSyncKey({ purposeNumber: 1, contractBounds: bounds('singleContract', 'OTHER') }, 'USER')).toBe(false)
    expect(isForgeSyncKey({ purposeNumber: 1, contractBounds: bounds('contractGroup', 'USER') }, 'USER')).toBe(false)
    expect(isForgeSyncKey({ purposeNumber: 0, contractBounds: bounds('singleContract', 'USER') }, 'USER')).toBe(false)
    expect(isForgeSyncKey({ purposeNumber: 1 }, 'USER')).toBe(false)
    expect(isForgeSyncKey({ purposeNumber: 1, contractBounds: bounds('singleContract', 'USER') }, undefined)).toBe(false)
  })
})
