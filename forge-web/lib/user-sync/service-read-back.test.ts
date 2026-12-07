import * as secp from '@noble/secp256k1'
import { sha256 } from '@noble/hashes/sha2.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { StorageConfig } from '../storage/store'
import { fakePlatform, fakeReplaceKey, lagging, memoryStorage } from './fake-port'
import { parseDoc } from './lww'
import { openState, sealState } from './crypto'
import { decodeIdentifier } from '../auth/base58'
import { moveSyncKey, turnOnSync } from './move-key'
import type { Stored, UserSyncPort } from './platform'
import type { StateFields } from './crypto'
import { SyncReadBackError, syncUserSettings, type LocalStorageConfig, type SyncContext } from './service'

const ID = '4hUrroaDe281iaMpW6KL5yR2V6LFsUiY6tFFFnMY5c2t'
const NETWORK = 'testnet'

const CONFIG: StorageConfig = {
  version: 1,
  profiles: [{ name: 'home-kubo', settings: { kind: 'ipfs-kubo', provider: 'kubo', api: 'http://127.0.0.1:5001', gateway: 'http://127.0.0.1:8080', publicGateway: 'https://ipfs.example.org', pinningEndpoint: '' }, secrets: { apiAuth: 'Basic dGVzdDp0ZXN0' } }],
  defaultPolicy: { targets: ['home-kubo'], replicas: 1, platformFallback: false },
  repoPolicies: {},
  lastTests: {},
}

function memoryConfig(initial: StorageConfig): LocalStorageConfig {
  let config = initial
  return {
    load: async () => config,
    update: async (change) => (config = change(config) ?? config),
    syncId: async () => 'sync-id',
  }
}

/** A fresh identity that turns sync on with its recovery phrase: the `storage` and `prefs` slots are started empty. */
async function turnedOn() {
  const p = fakePlatform()
  p.maxKeyIds.set(ID, 3)
  const derive = async (r: number | 'legacy') => {
    const secret = sha256(new TextEncoder().encode(`words/${r}`))
    return { secret, pub: secp.getPublicKey(secret, true) }
  }
  const held: { keyId: number; E: Uint8Array }[] = []
  const moveCtx = {
    port: p.port(ID),
    networkKey: NETWORK,
    identityId: ID,
    derive,
    replace: fakeReplaceKey(p, ID),
    store: async (keyId: number, E: Uint8Array) => void held.push({ keyId, E: E.slice() }),
    maintainers: async () => [],
    sleep: async () => {},
  }
  const out = await turnOnSync(moveCtx)
  expect(out.startedSlots).toEqual(expect.arrayContaining(['storage', 'prefs']))
  const waits: number[] = []
  /** Moves sync to a new key with the same phrase; later contexts use it. */
  const move = async () => moveSyncKey({ ...moveCtx, held: held.at(-1)!.keyId })
  const ctx = (port: UserSyncPort): SyncContext => {
    const { keyId, E } = held.at(-1)!
    return {
    port,
    networkKey: NETWORK,
    network: NETWORK,
    identityId: ID,
    keyId,
    E,
    deviceId: 'aaaa',
    storage: memoryConfig(CONFIG),
    localStore: memoryStorage(),
    now: () => 1764100000000,
    sleep: async (ms) => void waits.push(ms),
    }
  }
  const { keyId, E } = held[0]!
  const state = { E, keyId, identityId: decodeIdentifier(ID), network: NETWORK }
  const storedDoc = async () => parseDoc(await openState(state, p.states.get(`${ID}/storage`)!.fields), 'storage')
  const storedEntries = async () => (await storedDoc()).entries
  /** Another device's write of the slot with `key` added. */
  const otherDevice = async (key: string, v: unknown) => {
    const doc = await storedDoc()
    await p.port(ID).writeState(await sealState(state, 'storage', { ...doc, entries: { ...doc.entries, [key]: { at: 1764100000500, v } } }), p.states.get(`${ID}/storage`)!)
  }
  return { p, ctx, waits, storedEntries, otherDevice, move }
}

/** `port`, where the first `reads` reads of each slot in `copies` return that copy (a node a block behind a create or a move). */
function stale(port: UserSyncPort, copies: ReadonlyMap<string, Stored<StateFields> | null>, reads: number): UserSyncPort {
  const left = new Map([...copies.keys()].map((slot) => [slot, reads]))
  return {
    ...port,
    async readState(ownerId, slot) {
      const n = left.get(slot) ?? 0
      if (n > 0) {
        left.set(slot, n - 1)
        return copies.get(slot)!
      }
      return port.readState(ownerId, slot)
    },
  }
}

describe('first settings sync right after sync is turned on', () => {
  beforeEach(() => vi.stubGlobal('localStorage', memoryStorage()))
  afterEach(() => vi.unstubAllGlobals())

  it('the storage write is read back once a read shows it, not the empty slot a node a block behind returns', async () => {
    const { p, ctx, waits, storedEntries } = await turnedOn()
    expect(Object.keys(await storedEntries())).toEqual([])
    const writes = p.writes
    const out = await syncUserSettings(ctx(lagging(p.port(ID), 2)))
    expect(p.writes - writes).toBe(1)
    expect(waits).toEqual([1500, 3000])
    expect(Object.keys(out.synced ?? {}).sort()).toEqual(['default', 'profile:home-kubo'])
    expect(Object.keys(await storedEntries()).sort()).toEqual(['default', 'profile:home-kubo'])
  })

  it('another device writing right after merges again at once, without waiting for a copy that will never come', async () => {
    const { p, ctx, waits, storedEntries, otherDevice } = await turnedOn()
    const port = p.port(ID)
    let raced = false
    const racing: UserSyncPort = {
      ...port,
      async writeState(fields, existing) {
        await port.writeState(fields, existing)
        if (fields.slot !== 'storage' || raced) return
        raced = true
        await otherDevice('repo:other', { targets: ['home-kubo'], replicas: 1, platformFallback: true })
      },
    }
    const out = await syncUserSettings(ctx(racing))
    expect(waits).toEqual([])
    expect(Object.keys(out.synced ?? {}).sort()).toEqual(['default', 'profile:home-kubo', 'repo:other'])
    expect(Object.keys(await storedEntries()).sort()).toEqual(['default', 'profile:home-kubo', 'repo:other'])
  })

  it('a storage write that never lands is not taken for one that read back', async () => {
    const { p, ctx, waits } = await turnedOn()
    const lost: UserSyncPort = { ...p.port(ID), writeState: async () => {} }
    await expect(syncUserSettings(ctx(lost))).rejects.toBeInstanceOf(SyncReadBackError)
    expect(waits).toEqual([1500, 3000, 4500, 1500, 3000, 4500])
  })

  it('a node that does not show the slots turn-on just created yet is waited for, not answered with a create that fails', async () => {
    const { p, ctx, waits, storedEntries } = await turnedOn()
    const writes = p.writes
    const out = await syncUserSettings(ctx(stale(p.port(ID), new Map([['storage', null], ['prefs', null]]), 2)))
    expect(p.writes - writes).toBe(1)
    expect(waits).toEqual([1500])
    expect(Object.keys(out.synced ?? {}).sort()).toEqual(['default', 'profile:home-kubo'])
    expect(Object.keys(await storedEntries()).sort()).toEqual(['default', 'profile:home-kubo'])
  })
})

describe('first settings sync right after sync moved to a new key', () => {
  beforeEach(() => vi.stubGlobal('localStorage', memoryStorage()))
  afterEach(() => vi.unstubAllGlobals())

  it('a node that still shows the slots under the key they moved from is waited for, not taken for an unfinished move', async () => {
    const { p, ctx, waits, move } = await turnedOn()
    await syncUserSettings(ctx(p.port(ID)))
    const before = new Map(['storage', 'prefs'].map((slot) => [slot, p.states.get(`${ID}/${slot}`)!]))
    const moved = await move()
    expect(moved.keyId).toBeGreaterThan(before.get('storage')!.fields.keyId)
    waits.length = 0
    const writes = p.writes
    const out = await syncUserSettings(ctx(stale(p.port(ID), before, 2)))
    expect(p.writes - writes).toBe(0)
    expect(waits).toEqual([1500, 1500])
    expect(Object.keys(out.synced ?? {}).sort()).toEqual(['default', 'profile:home-kubo'])
  })
})
