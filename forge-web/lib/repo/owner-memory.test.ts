import { describe, expect, it } from 'vitest'

import { OWNER_MEMORY_MAX, rememberedOwner, rememberOwner } from './owner-memory'

const A = 'AyvEsSQfK5qBotCsi2gZpePa7DcniqWzZ281TaNsJGv7'
const B = 'Amc7FjA3CJLae4stwztokTumqCX8KfDCkA3zNwVVYRZB'
function memoryStore(): Pick<Storage, 'getItem' | 'setItem'> & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) }
}

describe('the remembered owner of a name', () => {
  it('is per network, follows the name to a new identity, and is forgotten when the name goes', () => {
    const store = memoryStore()
    rememberOwner('testnet', 'alice.dash', A, store)
    expect(rememberedOwner('testnet', 'alice.dash', store)).toBe(A)
    expect(rememberedOwner('mainnet', 'alice.dash', store)).toBeNull()
    rememberOwner('testnet', 'alice.dash', B, store)
    expect(rememberedOwner('testnet', 'alice.dash', store)).toBe(B)
    rememberOwner('testnet', 'alice.dash', null, store)
    expect(rememberedOwner('testnet', 'alice.dash', store)).toBeNull()
  })

  it('keeps the newest names only', () => {
    const store = memoryStore()
    for (let i = 0; i <= OWNER_MEMORY_MAX; i++) rememberOwner('testnet', `u${i}.dash`, A, store)
    expect(rememberedOwner('testnet', 'u0.dash', store)).toBeNull()
    expect(rememberedOwner('testnet', `u${OWNER_MEMORY_MAX}.dash`, store)).toBe(A)
  })

  it('is null for a damaged entry, no storage, or a full one', () => {
    const store = memoryStore()
    for (const raw of ['{', '{"alice.dash":"x"}', '[["alice.dash","not an id"]]', '[["alice.dash"]]']) {
      store.map.set('forge.ownerIds.v1:testnet', raw)
      expect(rememberedOwner('testnet', 'alice.dash', store)).toBeNull()
    }
    expect(rememberedOwner('testnet', 'alice.dash', null)).toBeNull()
    const full = { getItem: () => null, setItem: () => { throw new Error('quota') } }
    expect(() => rememberOwner('testnet', 'alice.dash', A, full)).not.toThrow()
  })
})
