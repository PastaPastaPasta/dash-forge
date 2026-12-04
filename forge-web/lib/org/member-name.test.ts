import { describe, expect, it } from 'vitest'

import { base58Encode } from '../auth/base58'
import { shortIdentity } from '../view/format'
import { givenName, memberName } from './service'

const ID = base58Encode(new Uint8Array(32).fill(7))

describe('memberName', () => {
  it('keeps a name the member gave its key ceremony', () => {
    expect(memberName('alice', 'alice-dpns.dash', 1)).toBe('alice')
  })

  it("reads dg's identity id fallback as an identity: its DPNS name, else a short id", () => {
    expect(memberName(ID, 'bob.dash', 2)).toBe('bob.dash')
    expect(memberName(ID, undefined, 2)).toBe(shortIdentity(ID))
    expect(memberName(ID, undefined, 2)).not.toBe(ID)
  })

  it("shortens the bound identity's own id over the one it gave as a name", () => {
    const bound = base58Encode(new Uint8Array(32).fill(8))
    expect(memberName(ID, undefined, 2, bound)).toBe(shortIdentity(bound))
  })

  it('without a given name: its DPNS name, else its number', () => {
    expect(memberName('', 'carol.dash', 3)).toBe('carol.dash')
    expect(memberName(undefined, undefined, 3)).toBe('Member 3')
  })
})

describe('givenName', () => {
  it('shortens an identity id given as a name and keeps any other name', () => {
    expect(givenName(ID)).toBe(shortIdentity(ID))
    expect(givenName('alice')).toBe('alice')
  })
})
