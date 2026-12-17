// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { AuthController } from './controller'
import { checkKeys, expectCliKey, markExpected, type WatchedKey } from './key-watch'

const ID = 'JCuebezAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const k = (keyId: number, o: Partial<WatchedKey> = {}): WatchedKey => ({ keyId, purpose: 0, level: 2, disabled: false, ...o })

function controllerShowing(newKeys: WatchedKey[]): AuthController {
  const c = new AuthController(async () => {
    throw new Error('no sdk in this test')
  }, 'devnet')
  ;(c as unknown as { state: object }).state = { ...c.getState(), session: { identityId: ID, network: 'devnet' }, newKeys }
  return c
}

afterEach(() => window.localStorage.clear())

describe('the new-key alert in the controller', () => {
  it('acknowledges only the keys named, and keeps the expected mark until its key is seen', () => {
    checkKeys('devnet', ID, [k(0, { level: 0 })], [])
    expectCliKey('devnet', ID)
    const shown = markExpected('devnet', ID, checkKeys('devnet', ID, [k(0, { level: 0 }), k(6), k(8, { purpose: 1, level: 3 })], []), new Map([[6, true]]))
    expect(shown).toEqual([k(6, { expected: true }), k(8, { purpose: 1, level: 3 })])
    const c = controllerShowing(shown)
    c.acknowledgeNewKeys([8])
    expect(c.getState().newKeys).toEqual([k(6, { expected: true })])
    // After a reload the mark still calms 6, and 8 is seen.
    expect(markExpected('devnet', ID, checkKeys('devnet', ID, [k(0, { level: 0 }), k(6), k(8)], []), new Map([[6, true]]))).toEqual([k(6, { expected: true })])
    c.acknowledgeNewKeys([6])
    expect(c.getState().newKeys).toEqual([])
    expect(checkKeys('devnet', ID, [k(0, { level: 0 }), k(6), k(8)], [])).toEqual([])
  })

  it('stops naming a key this browser now holds (a sync key added with the phrase), and only that key', () => {
    checkKeys('devnet', ID, [k(0, { level: 0 })], [])
    const c = controllerShowing(checkKeys('devnet', ID, [k(0, { level: 0 }), k(7), k(8, { purpose: 1, level: 3, sync: true })], []))
    c.noteOwnKey(ID, 8)
    expect(c.getState().newKeys).toEqual([k(7)])
    c.noteOwnKey('BWv9Ku1BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', 7)
    expect(c.getState().newKeys).toEqual([k(7)])
    expect(checkKeys('devnet', ID, [k(0, { level: 0 }), k(7), k(8)], []).map((x) => x.keyId)).toEqual([7])
  })
})
