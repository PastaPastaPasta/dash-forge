import * as secp from '@noble/secp256k1'
import { describe, expect, it } from 'vitest'

import { fakePlatform } from './fake-port'
import { getOrCreatePhrase, orgSlotView, readOrgSlot, setOrgPointer, type OrgSlotContext } from './org-slot'
import { SyncKeyMovedError } from './service'

const ID = '4hUrroaDe281iaMpW6KL5yR2V6LFsUiY6tFFFnMY5c2t'
const OLD = new Uint8Array(32).fill(3)
const NEW = new Uint8Array(32).fill(5)
const pub = (E: Uint8Array): Uint8Array => secp.getPublicKey(E, true)
const POINTER = { room: 'r', cid: 'ab'.repeat(32), organizer: ID, label: 'Acme' }

/** An identity that moved sync from key 16 to key 30, with no `org` slot yet (a move before the slot was guarded). */
function moved() {
  const p = fakePlatform()
  p.keys.set(ID, { keyId: 30, pub: pub(NEW) })
  p.disabledKeys.set(ID, [{ keyId: 16, pub: pub(OLD) }])
  const ctx = (keyId: number, E: Uint8Array): OrgSlotContext => ({ port: p.port(ID), identityId: ID, keyId, E, networkKey: 'testnet' })
  return { p, ctx }
}

describe('org slot writes', () => {
  it('a browser holding a key the identity moved away from writes no member phrase', async () => {
    const { p, ctx } = moved()
    await expect(getOrCreatePhrase(ctx(16, OLD), async () => 'stale phrase')).rejects.toBeInstanceOf(SyncKeyMovedError)
    await expect(setOrgPointer(ctx(16, OLD), 'org1', POINTER)).rejects.toBeInstanceOf(SyncKeyMovedError)
    expect(p.writes).toBe(0)
    expect(p.states.size).toBe(0)
  })

  it('the current key starts the slot, and the old key then cannot change it', async () => {
    const { p, ctx } = moved()
    expect(await getOrCreatePhrase(ctx(30, NEW), async () => 'current phrase')).toBe('current phrase')
    expect(p.states.get(`${ID}/org`)?.fields.keyId).toBe(30)
    const writes = p.writes
    await expect(setOrgPointer(ctx(16, OLD), 'org1', POINTER)).rejects.toThrow(/sealed with sync key 30/)
    expect(p.writes).toBe(writes)
    expect(orgSlotView((await readOrgSlot(ctx(30, NEW))).doc).phrase).toBe('current phrase')
  })

  it('a slot still sealed under the moved-away key is not changed with it', async () => {
    const p = fakePlatform()
    p.keys.set(ID, { keyId: 16, pub: pub(OLD) })
    const ctx = (keyId: number, E: Uint8Array): OrgSlotContext => ({ port: p.port(ID), identityId: ID, keyId, E, networkKey: 'testnet' })
    expect(await getOrCreatePhrase(ctx(16, OLD), async () => 'old phrase')).toBe('old phrase')
    p.keys.set(ID, { keyId: 30, pub: pub(NEW) })
    p.disabledKeys.set(ID, [{ keyId: 16, pub: pub(OLD) }])
    const before = p.states.get(`${ID}/org`)
    const writes = p.writes
    await expect(setOrgPointer(ctx(16, OLD), 'org1', POINTER)).rejects.toBeInstanceOf(SyncKeyMovedError)
    expect(p.writes).toBe(writes)
    expect(p.states.get(`${ID}/org`)).toBe(before)
  })
})
