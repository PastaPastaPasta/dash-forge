import * as secp from '@noble/secp256k1'
import { sha256 } from '@noble/hashes/sha2.js'
import { describe, expect, it } from 'vitest'

import type { StateFields } from './crypto'
import { fakePlatform, fakeReplaceKey } from './fake-port'
import { turnOnSync } from './move-key'
import { getOrCreatePhrase, orgSlotView, readOrgSlot, setOrgPointer, type OrgSlotContext } from './org-slot'
import type { Stored, UserSyncPort } from './platform'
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

/** `port`, where the `reads` reads of a slot after each write still return the copy the write replaced (a node a block behind). */
function lagging(port: UserSyncPort, reads: number): UserSyncPort {
  const behind = new Map<string, { doc: Stored<StateFields> | null; left: number }>()
  return {
    ...port,
    async writeState(fields, existing) {
      const prior = await port.readState(ID, fields.slot)
      await port.writeState(fields, existing)
      behind.set(fields.slot, { doc: prior, left: reads })
    },
    async readState(ownerId, slot) {
      const b = behind.get(slot)
      if (b !== undefined && b.left > 0) {
        b.left--
        return b.doc
      }
      return port.readState(ownerId, slot)
    },
  }
}

describe('org slot right after sync is turned on', () => {
  /** A fresh identity that turns sync on with its recovery phrase: the `org` slot is started empty. */
  async function turnedOn() {
    const p = fakePlatform()
    p.maxKeyIds.set(ID, 3)
    const derive = async (r: number | 'legacy') => {
      const secret = sha256(new TextEncoder().encode(`words/${r}`))
      return { secret, pub: pub(secret) }
    }
    const held: { keyId: number; E: Uint8Array }[] = []
    const out = await turnOnSync({
      port: p.port(ID),
      networkKey: 'testnet',
      identityId: ID,
      derive,
      replace: fakeReplaceKey(p, ID),
      store: async (keyId, E) => void held.push({ keyId, E: E.slice() }),
      maintainers: async () => [],
      sleep: async () => {},
    })
    expect(out.startedSlots).toContain('org')
    const { keyId, E } = held[0]!
    const waits: number[] = []
    const ctx = (port: UserSyncPort): OrgSlotContext => ({ port, identityId: ID, keyId, E, networkKey: 'testnet', sleep: async (ms) => void waits.push(ms) })
    return { p, ctx, waits }
  }

  it('the member phrase written over the started slot is used once a read shows it, not the empty slot a node a block behind returns', async () => {
    const { p, ctx } = await turnedOn()
    expect(orgSlotView((await readOrgSlot(ctx(p.port(ID)))).doc).phrase).toBeNull()
    expect(await getOrCreatePhrase(ctx(lagging(p.port(ID), 1)), async () => 'new member words')).toBe('new member words')
    expect(orgSlotView((await readOrgSlot(ctx(p.port(ID)))).doc).phrase).toBe('new member words')
  })

  it('a pointer is read back once a read shows it, not the copy it replaced', async () => {
    const { p, ctx, waits } = await turnedOn()
    await getOrCreatePhrase(ctx(p.port(ID)), async () => 'words')
    await setOrgPointer(ctx(lagging(p.port(ID), 2)), 'org1', POINTER)
    expect(waits).toEqual([1500, 3000])
    expect(orgSlotView((await readOrgSlot(ctx(p.port(ID)))).doc).orgs['org1']).toEqual(POINTER)
  })

  it('a write that never lands is not taken for one that read back', async () => {
    const { p, ctx } = await turnedOn()
    const lost: UserSyncPort = { ...p.port(ID), writeState: async () => {} }
    await expect(getOrCreatePhrase(ctx(lost), async () => 'words')).rejects.toThrow('your organization key did not read back from Platform')
    await expect(setOrgPointer(ctx(lost), 'org1', POINTER)).rejects.toThrow('your organization key did not read back from Platform')
  })
})
