// @vitest-environment jsdom
/** The contracts Forge seeds are taken out of wasm-sdk's own store before `build()` decodes them. */

import { beforeEach, expect, it, vi } from 'vitest'

import { unstoreSeeded } from './service'

const KEY = 'dash-sdk.contracts.testnet'
beforeEach(() => localStorage.clear())

it('drops only the seeded contracts, and the entry once nothing is left', () => {
  localStorage.setItem(KEY, JSON.stringify({ a: { version: 1 }, b: { version: 2 }, other: { version: 3 } }))
  localStorage.setItem('dash-sdk.contracts.mainnet', JSON.stringify({ a: {} }))
  unstoreSeeded('testnet', ['a', 'b', 'c'])
  expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ other: { version: 3 } })
  expect(localStorage.getItem('dash-sdk.contracts.mainnet')).toBe('{"a":{}}')
  unstoreSeeded('testnet', ['other'])
  expect(localStorage.getItem(KEY)).toBeNull()
})

it('leaves a store it does not recognize, or has nothing to drop from, as it is', () => {
  for (const raw of ['{', '[1]', '"x"', 'null', '{"other":1}']) {
    localStorage.setItem(KEY, raw)
    unstoreSeeded('testnet', ['a'])
    expect(localStorage.getItem(KEY)).toBe(raw)
  }
  const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new Error('denied')
  })
  expect(() => unstoreSeeded('testnet', ['a'])).not.toThrow()
  get.mockRestore()
})
