/**
 * Moving settings sync to a new key (#751) over the fake forge-user: every slot and share opens
 * under the new key with its plaintext unchanged, the old key opens nothing, an interrupted move
 * carries on from where it stopped, a wrong phrase or an identity without sync writes nothing, and
 * a session still holding the old key writes nothing either.
 */

import * as secp from '@noble/secp256k1'
import { sha256 } from '@noble/hashes/sha2.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { decodeIdentifier } from '../auth/base58'
import type { StorageConfig } from '../storage/store'
import { encodePlain, inflateRaw, openShare, openStateBytes, repoStorageKey, sealStateBytes, type StateContext } from './crypto'
import { fakePlatform, fakeReplaceKey, memoryStorage, type FakePlatform } from './fake-port'
import { readGrantedStorage, reconcileRepoShare } from './maintainers'
import { GUARDED_SLOTS, SyncNotSetUpError, WrongSyncPhraseError, addSyncKey, moveSyncKey, turnOnSync, type DeriveSyncKey, type MoveContext } from './move-key'
import type { UserSyncPort } from './platform'
import { SyncKeyBehindError, SyncKeyChangedError, SyncKeyMovedError, SyncReadBackError, syncUserSettings } from './service'
import { storageEntries } from './storage-slot'
import { PENDING_TRUST_MS, assertMoveFinished, forgetFinishedMoves, moveUnfinished, pendingMove } from './unfinished-move'

const OWNER = '9oaYDFZ9n1zsuzMRdGLyUatghRj1zhTGJNi7uNQZzDjX'
const ALICE = 'HeHGBRkJ9zWrJ6RNRx5vtSWEDizrY6eGbYMuBqK8GfRw'
const BOB = 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr'
const REPO = 'sv4PJfH7SV4dSEJ7kFXYGk5iPzaviTT2TdXndfN7PHJ'
const NET = 'testnet'
const OLD_ID = 5

const R2 = { name: 'r2-main', settings: { kind: 's3', provider: 'r2', endpoint: 'https://acct.r2.cloudflarestorage.com', region: 'auto', bucket: 'forge', pathStyle: true, publicUrl: 'https://packs.example.org', prefix: '' }, secrets: { accessKeyId: 'AKIDTEST', secretAccessKey: 'test-secret-not-real' } } as StorageConfig['profiles'][number]
const CONFIG: StorageConfig = { version: 1, profiles: [R2], defaultPolicy: { targets: ['r2-main'], replicas: 1, platformFallback: false }, repoPolicies: { [REPO]: { targets: ['r2-main'], replicas: 1, platformFallback: true } }, lastTests: {} }
const VIEW = storageEntries(CONFIG)

/** The slots as some client wrote them: entries, an organization member phrase, and a slot this build does not know, kept byte for byte. */
const SLOTS: Record<string, unknown> = {
  org: { format: 'forge-user/org', version: 1, entries: { phrase: { at: 1, v: 'member words of the org slot' }, 'org:Org1': { at: 2, v: { room: 'Org1', cid: '00', organizer: OWNER, label: 'Acme' } } } },
  storage: { format: 'forge-user/storage', version: 1, entries: { 'profile:r2-main': { at: 1, v: { settings: R2.settings, secrets: R2.secrets } }, 'future:thing': { at: 2, v: { anything: [1, 'two'] } } } },
  prefs: { format: 'forge-user/prefs', version: 1, entries: { diff: { at: 3, v: 'split' }, gone: { at: 4, v: null } } },
  'later-slot': { format: 'forge-user/later-slot', version: 9, whatever: true },
}

/** A recovery phrase, as rotations: `seed` stands for the words. */
function phrase(seed: string): DeriveSyncKey {
  return async (r) => {
    const secret = sha256(new TextEncoder().encode(`${seed}/${r}`))
    return { secret, pub: secp.getPublicKey(secret, true) }
  }
}

async function E(seed: string, r: number | 'legacy'): Promise<Uint8Array> {
  return (await phrase(seed)(r)).secret
}

const ctxOf = (E: Uint8Array, keyId: number, id = OWNER): StateContext => ({ E, keyId, identityId: decodeIdentifier(id), network: NET })

interface World {
  platform: FakePlatform
  /** The compressed plaintext of each slot as first written. */
  plain: Record<string, Uint8Array>
  /** The share's plaintext at the start. */
  sharePlain: unknown
  aliceE: Uint8Array
}

async function world(): Promise<World> {
  const platform = fakePlatform()
  const e0 = await E('owner', 0)
  platform.keys.set(OWNER, { keyId: OLD_ID, pub: secp.getPublicKey(e0, true) })
  platform.maxKeyIds.set(OWNER, OLD_ID)
  const aliceE = secp.utils.randomSecretKey()
  platform.keys.set(ALICE, { keyId: 9, pub: secp.getPublicKey(aliceE, true) })
  platform.keys.set(BOB, { keyId: 4, pub: secp.getPublicKey(secp.utils.randomSecretKey(), true) })
  const port = platform.port(OWNER)
  const plain: Record<string, Uint8Array> = {}
  for (const [slot, value] of Object.entries(SLOTS)) {
    plain[slot] = encodePlain(value)
    await port.writeState(await sealStateBytes(ctxOf(e0, OLD_ID), slot, plain[slot]!), null)
  }
  const owner = { port, networkKey: NET, ownerId: OWNER, keyId: OLD_ID, E: e0 }
  await reconcileRepoShare(owner, { repoId: REPO, view: VIEW, maintainers: [ALICE, BOB] })
  // Bob removed and added again: grants have been at a later epoch than the share's first.
  await reconcileRepoShare(owner, { repoId: REPO, view: VIEW, maintainers: [ALICE], removed: [BOB] })
  await reconcileRepoShare(owner, { repoId: REPO, view: VIEW, maintainers: [ALICE, BOB] })
  const share = platform.shares.get(`${OWNER}/${REPO}`)!
  const rsk = await repoStorageKey(e0, decodeIdentifier(REPO), NET, share.fields.epoch)
  const sharePlain = await openShare(rsk, { network: NET, repoId: decodeIdentifier(REPO) }, share.fields)
  return { platform, plain, sharePlain, aliceE }
}

function moveCtx(platform: FakePlatform, over: Partial<MoveContext> = {}): MoveContext & { stored: { keyId: number; secret: Uint8Array }[] } {
  const stored: { keyId: number; secret: Uint8Array }[] = []
  return {
    port: platform.port(OWNER),
    networkKey: NET,
    identityId: OWNER,
    derive: phrase('owner'),
    replace: fakeReplaceKey(platform, OWNER),
    store: async (keyId, secret) => void stored.push({ keyId, secret: secret.slice() }),
    sleep: async () => {},
    maintainers: async () => [ALICE, BOB],
    stored,
    ...over,
  }
}

/** A port whose `n`-th write (0-based) fails before it lands. */
function failingAt(port: UserSyncPort, n: number): UserSyncPort {
  let count = 0
  const gate = <A extends unknown[]>(f: (...a: A) => Promise<void>) => async (...a: A): Promise<void> => {
    if (count++ === n) throw new Error('the connection dropped')
    await f(...a)
  }
  return { ...port, writeState: gate(port.writeState), writeShare: gate(port.writeShare), writeGrant: gate(port.writeGrant), deleteGrant: gate(port.deleteGrant) }
}

async function expectMoved(w: World, keyId = OLD_ID + 1): Promise<void> {
  const { platform } = w
  const e1 = await E('owner', 1)
  expect(platform.keys.get(OWNER)).toEqual({ keyId, pub: secp.getPublicKey(e1, true) })
  expect(platform.disabledKeys.get(OWNER)?.map((k) => k.keyId)).toEqual([OLD_ID])
  for (const slot of Object.keys(SLOTS)) {
    const doc = platform.states.get(`${OWNER}/${slot}`)!
    expect(doc.fields.keyId).toBe(keyId)
    expect(await openStateBytes(ctxOf(e1, keyId), doc.fields)).toEqual(w.plain[slot])
  }
  const share = platform.shares.get(`${OWNER}/${REPO}`)!
  expect(share.fields.keyId).toBe(keyId)
  const grants = [...platform.grants.values()]
  expect(grants.map((g) => [g.fields.memberId, g.fields.senderKeyId, g.fields.epoch])).toEqual([[ALICE, keyId, share.fields.epoch]])
  const rsk = await repoStorageKey(e1, decodeIdentifier(REPO), NET, share.fields.epoch)
  expect(await openShare(rsk, { network: NET, repoId: decodeIdentifier(REPO) }, share.fields)).toEqual(w.sharePlain)
  const got = await readGrantedStorage({ port: platform.port(ALICE), networkKey: NET, memberId: ALICE, keyId: 9, E: w.aliceE }, { repoId: REPO, repoOwnerId: OWNER })
  expect(got?.profiles.map((p) => p.name)).toEqual(['r2-main'])
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage())
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('move sync to a new key', () => {
  it('re-seals every slot and the share under the next rotation, plaintext unchanged, grants from the new key', async () => {
    const w = await world()
    const before = Math.max(...[...w.platform.grants.values()].map((g) => g.fields.epoch), w.platform.shares.get(`${OWNER}/${REPO}`)!.fields.epoch)
    // Bob's key is gone: his grant goes, as a reconcile drops it.
    w.platform.keys.delete(BOB)
    const ctx = moveCtx(w.platform)
    const out = await moveSyncKey(ctx)
    expect(out).toMatchObject({ keyId: OLD_ID + 1, created: true, slots: 4, shares: 1, startedSlots: [], credentials: true, walletKeyLeft: true })
    expect(out.written).toBe(7)
    await expectMoved(w)
    expect(w.platform.shares.get(`${OWNER}/${REPO}`)!.fields.epoch).toBe(before + 1)
    expect(ctx.stored.map((s) => s.keyId)).toEqual([OLD_ID + 1])
    expect(ctx.stored[0]!.secret).toEqual(await E('owner', 1))
  })

  it('leaves the old key unable to open anything', async () => {
    const w = await world()
    w.platform.keys.delete(BOB)
    await moveSyncKey(moveCtx(w.platform))
    const e0 = await E('owner', 0)
    for (const slot of Object.keys(SLOTS)) {
      const doc = w.platform.states.get(`${OWNER}/${slot}`)!
      await expect(openStateBytes(ctxOf(e0, doc.fields.keyId), doc.fields)).rejects.toThrow()
      await expect(openStateBytes(ctxOf(e0, OLD_ID), doc.fields)).rejects.toThrow()
    }
    const share = w.platform.shares.get(`${OWNER}/${REPO}`)!
    const old = await repoStorageKey(e0, decodeIdentifier(REPO), NET, share.fields.epoch)
    await expect(openShare(old, { network: NET, repoId: decodeIdentifier(REPO) }, share.fields)).rejects.toThrow()
  })

  it('refuses a wrong phrase before anything is written', async () => {
    const w = await world()
    const writes = w.platform.writes
    const replace = vi.fn()
    const ctx = moveCtx(w.platform, { derive: phrase('someone else'), replace })
    await expect(moveSyncKey(ctx)).rejects.toBeInstanceOf(WrongSyncPhraseError)
    await expect(moveSyncKey(ctx)).rejects.toThrow("This recovery phrase doesn't make this identity's sync key.")
    expect(replace).not.toHaveBeenCalled()
    expect(w.platform.writes).toBe(writes)
    expect(ctx.stored).toEqual([])
  })

  it('refuses an identity with no live sync key', async () => {
    const platform = fakePlatform()
    platform.disabledKeys.set(OWNER, [{ keyId: OLD_ID, pub: secp.getPublicKey(await E('owner', 0), true) }])
    await expect(moveSyncKey(moveCtx(platform))).rejects.toBeInstanceOf(SyncNotSetUpError)
    await expect(moveSyncKey(moveCtx(fakePlatform()))).rejects.toThrow("This identity doesn't sync yet.")
    expect(platform.writes).toBe(0)
  })

  it('carries on after an interruption at every write, registering one key in all', async () => {
    const clean = await world()
    clean.platform.keys.delete(BOB)
    const start = clean.platform.writes
    await moveSyncKey(moveCtx(clean.platform))
    const total = clean.platform.writes - start
    expect(total).toBeGreaterThan(4)
    for (let n = 0; n < total; n++) {
      const w = await world()
      w.platform.keys.delete(BOB)
      await expect(moveSyncKey(moveCtx(w.platform, { port: failingAt(w.platform.port(OWNER), n) }))).rejects.toThrow('the connection dropped')
      const again = await moveSyncKey(moveCtx(w.platform))
      expect(again.created).toBe(false)
      expect(again.keyId).toBe(OLD_ID + 1)
      await expectMoved(w)
    }
  })

  it('carries on after the identity update landed but its answer was lost', async () => {
    const w = await world()
    w.platform.keys.delete(BOB)
    const lost = fakeReplaceKey(w.platform, OWNER)
    await expect(
      moveSyncKey(moveCtx(w.platform, { replace: async (add, disable) => { await lost(add, disable); throw new Error('no answer') } })),
    ).rejects.toThrow('no answer')
    expect(await moveSyncKey(moveCtx(w.platform))).toMatchObject({ created: false, credentials: true, walletKeyLeft: true, ownerAdded: true })
    await expectMoved(w)
  })

  /** An identity with only a `storage` slot (`plain`, sealed as is) under rotation 0, and no share. */
  async function storageOnly(plain: Uint8Array): Promise<FakePlatform> {
    const platform = fakePlatform()
    const e0 = await E('owner', 0)
    platform.keys.set(OWNER, { keyId: OLD_ID, pub: secp.getPublicKey(e0, true) })
    platform.maxKeyIds.set(OWNER, OLD_ID)
    await platform.port(OWNER).writeState(await sealStateBytes(ctxOf(e0, OLD_ID), 'storage', plain), null)
    return platform
  }

  it('credentials in the storage slot alone count, with no repository shared', async () => {
    const out = await moveSyncKey(moveCtx(await storageOnly(encodePlain(SLOTS['storage']))))
    expect(out).toMatchObject({ keyId: OLD_ID + 1, created: true, shares: 0, credentials: true, walletKeyLeft: true })
  })

  it('a storage slot that opens but does not inflate still moves, with no credentials claimed', async () => {
    const junk = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x00, 0x01])
    const platform = await storageOnly(junk)
    const out = await moveSyncKey(moveCtx(platform))
    expect(out).toMatchObject({ keyId: OLD_ID + 1, created: true, credentials: false, walletKeyLeft: true })
    const doc = platform.states.get(`${OWNER}/storage`)!
    expect(await openStateBytes(ctxOf(await E('owner', 1), OLD_ID + 1), doc.fields)).toEqual(junk)
  })

  it('a second move rotates again, from the moved key', async () => {
    const w = await world()
    w.platform.keys.delete(BOB)
    await moveSyncKey(moveCtx(w.platform))
    const out = await moveSyncKey(moveCtx(w.platform))
    // Rotation 1 is no wallet's: wallet sign-ins already did not carry it.
    expect(out).toMatchObject({ keyId: OLD_ID + 2, created: true, slots: 4, shares: 1, startedSlots: [], credentials: true, walletKeyLeft: false })
    const e2 = await E('owner', 2)
    expect(w.platform.keys.get(OWNER)?.pub).toEqual(secp.getPublicKey(e2, true))
    const doc = w.platform.states.get(`${OWNER}/storage`)!
    expect(await openStateBytes(ctxOf(e2, OLD_ID + 2), doc.fields)).toEqual(w.plain['storage'])
  })
})

describe('which key a move goes to', () => {
  const pubOf = async (r: number | 'legacy'): Promise<Uint8Array> => (await phrase('owner')(r)).pub

  it('a key added back under an older rotation is never resumed to: the move goes past the newest rotation', async () => {
    const w = await world()
    w.platform.keys.delete(BOB)
    await moveSyncKey(moveCtx(w.platform))
    // Rotation 0 disabled, rotation 1 live (key 6); rotation 0 registered again as key 7, now current.
    w.platform.olderKeys.set(OWNER, [w.platform.keys.get(OWNER)!])
    w.platform.keys.set(OWNER, { keyId: OLD_ID + 2, pub: await pubOf(0) })
    w.platform.maxKeyIds.set(OWNER, OLD_ID + 2)
    const port = w.platform.port(OWNER)
    const sealedWith: number[] = []
    const watched: UserSyncPort = { ...port, writeState: async (f, e) => { sealedWith.push(f.keyId); await port.writeState(f, e) }, writeShare: async (r, f, e) => { sealedWith.push(f.keyId); await port.writeShare(r, f, e) } }
    // Adding the key added back with the phrase stores it, but no move registered it: the new-key alert keeps it.
    const stored: { keyId: number; secret: Uint8Array }[] = []
    expect(await addSyncKey({ port, networkKey: NET, identityId: OWNER, derive: phrase('owner'), store: async (keyId, secret) => void stored.push({ keyId, secret: secret.slice() }) })).toEqual({ keyId: OLD_ID + 2, ownerAdded: false })
    const out = await moveSyncKey(moveCtx(w.platform, { port: watched }))
    expect(out).toMatchObject({ keyId: OLD_ID + 3, created: true, ownerAdded: true })
    expect(w.platform.keys.get(OWNER)).toEqual({ keyId: OLD_ID + 3, pub: await pubOf(2) })
    expect(w.platform.olderKeys.get(OWNER)).toEqual([])
    expect(w.platform.disabledKeys.get(OWNER)?.map((k) => k.keyId).sort()).toEqual([OLD_ID, OLD_ID + 1, OLD_ID + 2])
    expect(new Set(sealedWith)).toEqual(new Set([OLD_ID + 3]))
    const e2 = await E('owner', 2)
    expect(await openStateBytes(ctxOf(e2, OLD_ID + 3), w.platform.states.get(`${OWNER}/storage`)!.fields)).toEqual(w.plain['storage'])
  })

  it('a device holding an older key resumes: the update landed but nothing else did, and no second key is made', async () => {
    const platform = fakePlatform()
    platform.keys.set(OWNER, { keyId: OLD_ID, pub: await pubOf(0) })
    platform.maxKeyIds.set(OWNER, OLD_ID)
    // An identity with nothing synced yet: after the update, nothing is left under the old key.
    await expect(moveSyncKey(moveCtx(platform, { store: async () => { throw new Error('the vault refused') } }))).rejects.toThrow('the vault refused')
    expect(platform.keys.get(OWNER)?.keyId).toBe(OLD_ID + 1)
    const again = moveCtx(platform, { held: OLD_ID })
    const out = await moveSyncKey(again)
    expect(out).toMatchObject({ keyId: OLD_ID + 1, created: false, written: 0 })
    expect(again.stored.map((k) => k.keyId)).toEqual([OLD_ID + 1])
    expect(platform.disabledKeys.get(OWNER)?.map((k) => k.keyId)).toEqual([OLD_ID])
  })

  it('moves a legacy key (no rotation level) to rotation 1, and adds a legacy current key', async () => {
    const platform = fakePlatform()
    const legacy = await E('owner', 'legacy')
    platform.keys.set(OWNER, { keyId: OLD_ID, pub: await pubOf('legacy') })
    platform.maxKeyIds.set(OWNER, OLD_ID)
    const plain = encodePlain(SLOTS['storage'])
    await platform.port(OWNER).writeState(await sealStateBytes(ctxOf(legacy, OLD_ID), 'storage', plain), null)
    const stored: { keyId: number; secret: Uint8Array }[] = []
    expect(await addSyncKey({ port: platform.port(OWNER), networkKey: NET, identityId: OWNER, derive: phrase('owner'), store: async (keyId, secret) => void stored.push({ keyId, secret: secret.slice() }) })).toEqual({ keyId: OLD_ID, ownerAdded: false })
    expect(stored[0]!.secret).toEqual(legacy)
    const out = await moveSyncKey(moveCtx(platform))
    expect(out).toMatchObject({ keyId: OLD_ID + 1, created: true })
    expect(platform.keys.get(OWNER)?.pub).toEqual(await pubOf(1))
    expect(await openStateBytes(ctxOf(await E('owner', 1), OLD_ID + 1), platform.states.get(`${OWNER}/storage`)!.fields)).toEqual(plain)
  })

  it('refuses when the identity already has the key a move would add', async () => {
    const platform = fakePlatform()
    platform.keys.set(OWNER, { keyId: 9, pub: await pubOf(4) })
    platform.disabledKeys.set(OWNER, [{ keyId: 10, pub: await pubOf(5) }])
    platform.maxKeyIds.set(OWNER, 10)
    const replace = vi.fn()
    await expect(moveSyncKey(moveCtx(platform, { replace }))).rejects.toThrow('already has the sync key a move would add')
    expect(replace).not.toHaveBeenCalled()
    expect(platform.writes).toBe(0)
  })
})

describe('review fixes (#766)', () => {
  const memoryPending = () => {
    let v: { keyId: number; pub: Uint8Array } | null = null
    return { get: () => v, set: (k: { keyId: number; pub: Uint8Array } | null) => void (v = k ? { ...k } : null) }
  }

  it('a slot or share that does not open stops the move before any key is disabled', async () => {
    for (const what of ['state', 'share'] as const) {
      const w = await world()
      if (what === 'state') {
        const doc = w.platform.states.get(`${OWNER}/prefs`)!
        const d0 = doc.fields.d0.slice()
        d0[0]! ^= 1
        w.platform.states.set(`${OWNER}/prefs`, { ...doc, fields: { ...doc.fields, d0 } })
      } else {
        const doc = w.platform.shares.get(`${OWNER}/${REPO}`)!
        const d0 = doc.fields.d0.slice()
        d0[0]! ^= 1
        w.platform.shares.set(`${OWNER}/${REPO}`, { ...doc, fields: { ...doc.fields, d0 } })
      }
      const writes = w.platform.writes
      const replace = vi.fn()
      await expect(moveSyncKey(moveCtx(w.platform, { replace }))).rejects.toThrow('does not open')
      expect(replace).not.toHaveBeenCalled()
      expect(w.platform.writes).toBe(writes)
      expect(w.platform.keys.get(OWNER)?.keyId).toBe(OLD_ID)
    }
  })

  it('a device with no key and nothing synced finishes the move it registered when the answer was lost', async () => {
    const platform = fakePlatform()
    platform.keys.set(OWNER, { keyId: OLD_ID, pub: secp.getPublicKey(await E('owner', 0), true) })
    platform.maxKeyIds.set(OWNER, OLD_ID)
    const pending = memoryPending()
    const land = fakeReplaceKey(platform, OWNER)
    await expect(moveSyncKey(moveCtx(platform, { pending, replace: async (a, d) => { await land(a, d); throw new Error('no answer') } }))).rejects.toThrow('no answer')
    const out = await moveSyncKey(moveCtx(platform, { pending }))
    expect(out).toMatchObject({ keyId: OLD_ID + 1, created: false, startedSlots: ['storage', 'prefs', 'org'] })
    expect(pending.get()).toBeNull()
    expect(platform.disabledKeys.get(OWNER)?.map((k) => k.keyId)).toEqual([OLD_ID])
    // Finished: the next move is a move of its own, to the next rotation.
    expect(await moveSyncKey(moveCtx(platform, { pending }))).toMatchObject({ keyId: OLD_ID + 2, created: true })
  })

  it('a grant a removal left behind (its epoch below the share’s) is deleted, never rewritten for the new epoch', async () => {
    const w = await world()
    const e0 = await E('owner', 0)
    const port = w.platform.port(OWNER)
    // A removal of Bob that stopped before his grant went: the share moved on, his grant did not.
    await expect(reconcileRepoShare({ port: { ...port, deleteGrant: async () => { throw new Error('the connection dropped') } }, networkKey: NET, ownerId: OWNER, keyId: OLD_ID, E: e0 }, { repoId: REPO, view: VIEW, maintainers: [ALICE], removed: [BOB] })).rejects.toThrow('the connection dropped')
    const shareEpoch = w.platform.shares.get(`${OWNER}/${REPO}`)!.fields.epoch
    expect(w.platform.grants.get(`${OWNER}/${REPO}/${BOB}`)!.fields.epoch).toBeLessThan(shareEpoch)
    // Interrupted again right after the stale grant goes: the retry still never brings it back.
    await expect(moveSyncKey(moveCtx(w.platform, { port: failingAt(w.platform.port(OWNER), 4) }))).rejects.toThrow('the connection dropped')
    await moveSyncKey(moveCtx(w.platform))
    expect(w.platform.grants.has(`${OWNER}/${REPO}/${BOB}`)).toBe(false)
    const alice = w.platform.grants.get(`${OWNER}/${REPO}/${ALICE}`)!
    expect(alice.fields.epoch).toBe(w.platform.shares.get(`${OWNER}/${REPO}`)!.fields.epoch)
    expect(alice.fields.senderKeyId).toBe(OLD_ID + 1)
    expect((await readGrantedStorage({ port: w.platform.port(ALICE), networkKey: NET, memberId: ALICE, keyId: 9, E: w.aliceE }, { repoId: REPO, repoOwnerId: OWNER }))?.profiles.map((p) => p.name)).toEqual(['r2-main'])
  })

  it('a device holding the current key with a slot still on the older one reads as behind, and the move finishes it', async () => {
    const w = await world()
    w.platform.keys.delete(BOB)
    await expect(moveSyncKey(moveCtx(w.platform, { port: failingAt(w.platform.port(OWNER), 1) }))).rejects.toThrow('the connection dropped')
    const e1 = await E('owner', 1)
    const sync = () => syncUserSettings({ port: w.platform.port(OWNER), networkKey: NET, network: NET, identityId: OWNER, keyId: OLD_ID + 1, E: e1, deviceId: 'aaaa', storage: null, localStore: memoryStorage(), sleep: async () => {} })
    await expect(sync()).rejects.toBeInstanceOf(SyncKeyBehindError)
    const { requestUserSync, setSyncSubject, userSyncStatus } = await import('./session')
    setSyncSubject(OWNER, { kind: 'local', syncedAt: 1 })
    await requestUserSync(OWNER, async () => sync())
    expect(userSyncStatus()).toEqual({ kind: 'behind', syncedAt: 1 })
    expect(await moveSyncKey(moveCtx(w.platform, { held: OLD_ID + 1 }))).toMatchObject({ keyId: OLD_ID + 1, created: false })
    await expectMoved(w)
    await expect(sync()).resolves.toBeDefined()
  })
})

describe('parity with forge-core (#766)', () => {
  it('rotation 0 current beside a live legacy key moves on to rotation 1 and never resumes onto rotation 0', async () => {
    const platform = fakePlatform()
    const legacy = await E('owner', 'legacy')
    const e0 = await E('owner', 0)
    platform.olderKeys.set(OWNER, [{ keyId: 3, pub: secp.getPublicKey(legacy, true) }])
    platform.keys.set(OWNER, { keyId: OLD_ID, pub: secp.getPublicKey(e0, true) })
    platform.maxKeyIds.set(OWNER, OLD_ID)
    const plain = encodePlain(SLOTS['storage'])
    await platform.port(OWNER).writeState(await sealStateBytes(ctxOf(legacy, 3), 'storage', plain), null)
    // This device holds rotation 0 and a slot is still under the legacy key: never "finished" under rotation 0.
    const out = await moveSyncKey(moveCtx(platform, { held: OLD_ID }))
    expect(out).toMatchObject({ keyId: OLD_ID + 1, created: true })
    expect(platform.keys.get(OWNER)?.pub).toEqual(secp.getPublicKey(await E('owner', 1), true))
    expect(platform.olderKeys.get(OWNER)).toEqual([])
    expect(platform.disabledKeys.get(OWNER)?.map((k) => k.keyId).sort()).toEqual([3, OLD_ID])
    for (const doc of platform.states.values()) expect(doc.fields.keyId).toBe(OLD_ID + 1)
  })

  it('deletes grants to anyone no longer a maintainer before the share moves, and on a resume; a repo gone has none', async () => {
    const w = await world()
    const out = await moveSyncKey(moveCtx(w.platform, { maintainers: async () => [ALICE] }))
    expect(out.created).toBe(true)
    expect([...w.platform.grants.values()].map((g) => [g.fields.memberId, g.fields.senderKeyId])).toEqual([[ALICE, OLD_ID + 1]])

    const r = await world()
    // Cut short after the share moved (4 slots, the share), before any grant was rewritten.
    await expect(moveSyncKey(moveCtx(r.platform, { port: failingAt(r.platform.port(OWNER), 5) }))).rejects.toThrow('the connection dropped')
    expect(r.platform.shares.get(`${OWNER}/${REPO}`)!.fields.keyId).toBe(OLD_ID + 1)
    // The repo is gone by the retry: every grant goes, none is lent the moved share.
    expect(await moveSyncKey(moveCtx(r.platform, { maintainers: async () => [] }))).toMatchObject({ created: false })
    expect(r.platform.grants.size).toBe(0)
  })

  it('a pending marker matches by public key, whatever id the update gave the key', async () => {
    const platform = fakePlatform()
    platform.keys.set(OWNER, { keyId: OLD_ID, pub: secp.getPublicKey(await E('owner', 0), true) })
    platform.maxKeyIds.set(OWNER, OLD_ID)
    let marker: { keyId: number; pub: Uint8Array } | null = null
    const pending = { get: () => marker, set: (k: { keyId: number; pub: Uint8Array } | null) => void (marker = k === null ? null : { keyId: 999, pub: k.pub }) }
    const land = fakeReplaceKey(platform, OWNER)
    await expect(moveSyncKey(moveCtx(platform, { pending, replace: async (a, d) => { await land(a, d); throw new Error('no answer') } }))).rejects.toThrow('no answer')
    expect(await moveSyncKey(moveCtx(platform, { pending }))).toMatchObject({ keyId: OLD_ID + 1, created: false })
  })

  it('a guarded slot an old client wrote during the move is sealed again, not skipped', async () => {
    const w = await world()
    w.platform.states.delete(`${OWNER}/storage`)
    const e0 = await E('owner', 0)
    const late = encodePlain({ format: 'forge-user/storage', version: 1, entries: { 'profile:late': { at: 9, v: { settings: R2.settings, secrets: R2.secrets } } } })
    const land = fakeReplaceKey(w.platform, OWNER)
    const replace = async (a: { keyId: number; pub: Uint8Array }, d: readonly number[]): Promise<void> => {
      await land(a, d)
      await w.platform.port(OWNER).writeState(await sealStateBytes(ctxOf(e0, OLD_ID), 'storage', late), null)
    }
    const out = await moveSyncKey(moveCtx(w.platform, { replace }))
    expect(out.startedSlots).toEqual([])
    const doc = w.platform.states.get(`${OWNER}/storage`)!
    expect(doc.fields.keyId).toBe(OLD_ID + 1)
    expect(await openStateBytes(ctxOf(await E('owner', 1), OLD_ID + 1), doc.fields)).toEqual(late)
  })

  it('a reconcile racing a move never overwrites the moved share', async () => {
    const w = await world()
    const e0 = await E('owner', 0)
    const port = w.platform.port(OWNER)
    let landed = false
    const racing: UserSyncPort = {
      ...port,
      readShare: async (owner, repo) => {
        if (!landed) {
          landed = true
          // The move lands and writes the share between the reconcile's start and its read.
          await fakeReplaceKey(w.platform, OWNER)({ keyId: OLD_ID + 1, pub: secp.getPublicKey(await E('owner', 1), true) }, [OLD_ID])
          const share = w.platform.shares.get(`${OWNER}/${REPO}`)!
          await port.writeShare(REPO, { ...share.fields, keyId: OLD_ID + 1, epoch: share.fields.epoch + 1 }, share)
        }
        return port.readShare(owner, repo)
      },
    }
    const writes = w.platform.writes
    await expect(reconcileRepoShare({ port: racing, networkKey: NET, ownerId: OWNER, keyId: OLD_ID, E: e0 }, { repoId: REPO, view: VIEW, maintainers: [ALICE] })).rejects.toThrow('moved to a new key')
    expect(w.platform.writes).toBe(writes + 1)
    expect(w.platform.shares.get(`${OWNER}/${REPO}`)!.fields.keyId).toBe(OLD_ID + 1)
  })
})

describe('slots the identity lacks', () => {
  const EMPTY = (slot: string): string => `{"entries":{},"format":"forge-user/${slot}","version":1}`

  /** An identity with a share and only a slot of its own: no storage or prefs yet. */
  async function bare(): Promise<FakePlatform> {
    const w = await world()
    w.platform.states.delete(`${OWNER}/storage`)
    w.platform.states.delete(`${OWNER}/prefs`)
    w.platform.states.delete(`${OWNER}/org`)
    return w.platform
  }

  it('starts storage, prefs and org empty under the new key, the plaintext dg writes', async () => {
    const platform = await bare()
    const out = await moveSyncKey(moveCtx(platform))
    expect(out.startedSlots).toEqual(['storage', 'prefs', 'org'])
    const e1 = await E('owner', 1)
    for (const slot of ['storage', 'prefs', 'org']) {
      const doc = platform.states.get(`${OWNER}/${slot}`)!
      expect(doc.fields.keyId).toBe(OLD_ID + 1)
      const plain = await openStateBytes(ctxOf(e1, OLD_ID + 1), doc.fields)
      expect(new TextDecoder().decode(inflateRaw(plain))).toBe(EMPTY(slot))
    }
  })

  it('leaves a session holding the old key nothing to start under it', async () => {
    const platform = await bare()
    await moveSyncKey(moveCtx(platform))
    const writes = platform.writes
    const local = memoryStorage()
    local.setItem('forge:fiat:v1', JSON.stringify({ v: 1, enabled: true, currency: 'EUR' }))
    await expect(syncUserSettings({ port: platform.port(OWNER), networkKey: NET, network: NET, identityId: OWNER, keyId: OLD_ID, E: await E('owner', 0), deviceId: 'aaaa', storage: null, localStore: local })).rejects.toBeInstanceOf(SyncKeyChangedError)
    expect(platform.writes).toBe(writes)
  })

  it('carries on after an interruption while starting them, starting each once', async () => {
    const clean = await bare()
    const start = clean.writes
    await moveSyncKey(moveCtx(clean))
    const total = clean.writes - start
    for (let n = 0; n < total; n++) {
      const platform = await bare()
      await expect(moveSyncKey(moveCtx(platform, { port: failingAt(platform.port(OWNER), n) }))).rejects.toThrow('the connection dropped')
      const again = await moveSyncKey(moveCtx(platform))
      expect(again.created).toBe(false)
      expect([...platform.states.keys()].sort()).toEqual([`${OWNER}/later-slot`, `${OWNER}/org`, `${OWNER}/prefs`, `${OWNER}/storage`])
      for (const doc of platform.states.values()) expect(doc.fields.keyId).toBe(OLD_ID + 1)
      expect(platform.keys.get(OWNER)?.keyId).toBe(OLD_ID + 1)
      // Done: one more resume (a device still holding the old key) writes nothing and makes no key.
      const writes = platform.writes
      expect(await moveSyncKey(moveCtx(platform, { held: OLD_ID }))).toMatchObject({ keyId: OLD_ID + 1, created: false, written: 0 })
      expect(platform.writes).toBe(writes)
      expect(platform.keys.get(OWNER)?.keyId).toBe(OLD_ID + 1)
    }
  })
})

describe('a session holding the old key', () => {
  it('gets SyncKeyChangedError from sync and writes nothing', async () => {
    const w = await world()
    await moveSyncKey(moveCtx(w.platform))
    const writes = w.platform.writes
    const e0 = await E('owner', 0)
    const run = syncUserSettings({ port: w.platform.port(OWNER), networkKey: NET, network: NET, identityId: OWNER, keyId: OLD_ID, E: e0, deviceId: 'aaaa', storage: null, localStore: memoryStorage() })
    await expect(run).rejects.toBeInstanceOf(SyncKeyMovedError)
    await expect(syncUserSettings({ port: w.platform.port(OWNER), networkKey: NET, network: NET, identityId: OWNER, keyId: OLD_ID, E: e0, deviceId: 'aaaa', storage: null, localStore: memoryStorage() })).rejects.toBeInstanceOf(SyncKeyChangedError)
    expect(w.platform.writes).toBe(writes)
  })

  it('writes no share or grant after a move, nor during one cut short', async () => {
    const w = await world()
    const e0 = await E('owner', 0)
    const owner = { port: w.platform.port(OWNER), networkKey: NET, ownerId: OWNER, keyId: OLD_ID, E: e0 }
    // Cut short: the new key is registered, nothing sealed under it yet.
    await expect(moveSyncKey(moveCtx(w.platform, { port: failingAt(w.platform.port(OWNER), 0) }))).rejects.toThrow()
    let writes = w.platform.writes
    await expect(reconcileRepoShare(owner, { repoId: REPO, view: VIEW, maintainers: [ALICE] })).rejects.toBeInstanceOf(SyncKeyMovedError)
    expect(w.platform.writes).toBe(writes)
    await moveSyncKey(moveCtx(w.platform))
    writes = w.platform.writes
    await expect(reconcileRepoShare(owner, { repoId: REPO, view: VIEW, maintainers: [ALICE, BOB] })).rejects.toBeInstanceOf(SyncKeyMovedError)
    expect(w.platform.writes).toBe(writes)
  })

  it('a slot that never existed is not created under the old key', async () => {
    const platform = fakePlatform()
    const e0 = await E('owner', 0)
    platform.keys.set(OWNER, { keyId: OLD_ID + 1, pub: secp.getPublicKey(await E('owner', 1), true) })
    platform.disabledKeys.set(OWNER, [{ keyId: OLD_ID, pub: secp.getPublicKey(e0, true) }])
    const local = memoryStorage()
    local.setItem('forge:fiat:v1', JSON.stringify({ v: 1, enabled: true, currency: 'EUR' }))
    await expect(syncUserSettings({ port: platform.port(OWNER), networkKey: NET, network: NET, identityId: OWNER, keyId: OLD_ID, E: e0, deviceId: 'aaaa', storage: null, localStore: local })).rejects.toBeInstanceOf(SyncKeyMovedError)
    expect(platform.writes).toBe(0)
  })
})

describe('a failed identity read', () => {
  it("can't tell, so sync and sharing go ahead as before", async () => {
    const w = await world()
    const port = w.platform.port(OWNER)
    const blind: UserSyncPort = { ...port, identitySyncKeys: async () => { throw new Error('Platform is busy') } }
    const e0 = await E('owner', 0)
    const local = memoryStorage()
    local.setItem('forge:fiat:v1', JSON.stringify({ v: 1, enabled: true, currency: 'EUR' }))
    const writes = w.platform.writes
    await syncUserSettings({ port: blind, networkKey: NET, network: NET, identityId: OWNER, keyId: OLD_ID, E: e0, deviceId: 'aaaa', storage: null, localStore: local })
    expect(w.platform.writes).toBeGreaterThan(writes)
    const before = w.platform.writes
    await reconcileRepoShare({ port: blind, networkKey: NET, ownerId: OWNER, keyId: OLD_ID, E: e0 }, { repoId: REPO, view: VIEW, maintainers: [ALICE], removed: [BOB] })
    expect(w.platform.writes).toBeGreaterThan(before)
  })

  it('no live sync key at all (disabled in Devices & keys) is not a move: writes go ahead, a mismatch is the old error', async () => {
    const w = await world()
    const e0 = await E('owner', 0)
    w.platform.disabledKeys.set(OWNER, [w.platform.keys.get(OWNER)!])
    w.platform.keys.delete(OWNER)
    const local = memoryStorage()
    local.setItem('forge:fiat:v1', JSON.stringify({ v: 1, enabled: true, currency: 'EUR' }))
    const writes = w.platform.writes
    await syncUserSettings({ port: w.platform.port(OWNER), networkKey: NET, network: NET, identityId: OWNER, keyId: OLD_ID, E: e0, deviceId: 'aaaa', storage: null, localStore: local })
    expect(w.platform.writes).toBeGreaterThan(writes)
    const other = syncUserSettings({ port: w.platform.port(OWNER), networkKey: NET, network: NET, identityId: OWNER, keyId: OLD_ID + 4, E: e0, deviceId: 'aaaa', storage: null, localStore: memoryStorage() })
    await expect(other).rejects.toBeInstanceOf(SyncKeyChangedError)
    await expect(other).rejects.not.toBeInstanceOf(SyncKeyMovedError)
  })

  it('the current key id with another public key is a move', async () => {
    const w = await world()
    w.platform.keys.set(OWNER, { keyId: OLD_ID, pub: secp.getPublicKey(await E('owner', 1), true) })
    await expect(reconcileRepoShare({ port: w.platform.port(OWNER), networkKey: NET, ownerId: OWNER, keyId: OLD_ID, E: await E('owner', 0) }, { repoId: REPO, view: VIEW, maintainers: [ALICE], removed: [BOB] })).rejects.toBeInstanceOf(SyncKeyMovedError)
  })

  it('a read that shows another current key refuses', async () => {
    const w = await world()
    w.platform.keys.set(OWNER, { keyId: OLD_ID + 1, pub: secp.getPublicKey(await E('owner', 1), true) })
    const writes = w.platform.writes
    await expect(reconcileRepoShare({ port: w.platform.port(OWNER), networkKey: NET, ownerId: OWNER, keyId: OLD_ID, E: await E('owner', 0) }, { repoId: REPO, view: VIEW, maintainers: [ALICE], removed: [BOB] })).rejects.toBeInstanceOf(SyncKeyMovedError)
    expect(w.platform.writes).toBe(writes)
  })
})

describe('add the new key on another device', () => {
  it('stores the current key the phrase makes, and writes nothing', async () => {
    const w = await world()
    await moveSyncKey(moveCtx(w.platform))
    const writes = w.platform.writes
    const stored: { keyId: number; secret: Uint8Array }[] = []
    const ctx = { port: w.platform.port(OWNER), networkKey: NET, identityId: OWNER, derive: phrase('owner'), store: async (keyId: number, secret: Uint8Array) => void stored.push({ keyId, secret: secret.slice() }) }
    expect(await addSyncKey(ctx)).toEqual({ keyId: OLD_ID + 1, ownerAdded: true })
    expect(stored).toEqual([{ keyId: OLD_ID + 1, secret: await E('owner', 1) }])
    expect(w.platform.writes).toBe(writes)
    await expect(addSyncKey({ ...ctx, derive: phrase('someone else') })).rejects.toBeInstanceOf(WrongSyncPhraseError)
    expect(stored).toHaveLength(1)
  })
})

describe('the sync line after a move', () => {
  it('a sync refused for a moved key reads as moved, any other failure as an error', async () => {
    const { requestUserSync, setSyncSubject, userSyncStatus } = await import('./session')
    setSyncSubject(OWNER, { kind: 'syncing', syncedAt: 1 })
    setSyncSubject(OWNER, { kind: 'local', syncedAt: 1 })
    await requestUserSync(OWNER, async () => {
      throw new SyncKeyMovedError(6, 5)
    })
    expect(userSyncStatus()).toEqual({ kind: 'moved', syncedAt: 1 })
    await requestUserSync(OWNER, async () => {
      throw new SyncKeyChangedError(4, 5)
    })
    expect(userSyncStatus().kind).toBe('error')
  })
})

describe('turn sync on (an identity with no live sync key)', () => {
  const EMPTY = (slot: string): string => `{"entries":{},"format":"forge-user/${slot}","version":1}`

  /** An identity made in the browser or with `dg auth new`: keys 0–4, none of them forge-user's. */
  function fresh(): FakePlatform {
    const platform = fakePlatform()
    platform.maxKeyIds.set(OWNER, 4)
    return platform
  }

  /** The `world` identity after its sync key was disabled (Devices & keys): its slots and share still under it. */
  async function disabled(): Promise<World> {
    const w = await world()
    w.platform.disabledKeys.set(OWNER, [w.platform.keys.get(OWNER)!])
    w.platform.keys.delete(OWNER)
    w.platform.keys.delete(BOB)
    return w
  }

  it('registers rotation 0 at the next key id, disables nothing, starts the guarded slots and stores the key', async () => {
    const platform = fresh()
    const replace = vi.fn(fakeReplaceKey(platform, OWNER))
    const ctx = moveCtx(platform, { replace })
    const out = await turnOnSync(ctx)
    expect(out).toMatchObject({ keyId: 5, created: true, slots: 0, shares: 0, startedSlots: [...GUARDED_SLOTS], written: 3 })
    expect(replace).toHaveBeenCalledTimes(1)
    expect(replace.mock.calls[0]![1]).toEqual([])
    const e0 = await E('owner', 0)
    expect(platform.keys.get(OWNER)).toEqual({ keyId: 5, pub: secp.getPublicKey(e0, true) })
    expect(platform.disabledKeys.get(OWNER) ?? []).toEqual([])
    expect(ctx.stored.map((s) => s.keyId)).toEqual([5])
    expect(ctx.stored[0]!.secret).toEqual(e0)
    for (const slot of GUARDED_SLOTS) {
      const doc = platform.states.get(`${OWNER}/${slot}`)!
      expect(doc.fields.keyId).toBe(5)
      expect(new TextDecoder().decode(inflateRaw(await openStateBytes(ctxOf(e0, 5), doc.fields)))).toBe(EMPTY(slot))
    }
    // A move refuses it as before: it has nothing to move.
    await expect(moveSyncKey(moveCtx(fresh()))).rejects.toBeInstanceOf(SyncNotSetUpError)
    // A move from it: the empty slots hold no credential and no repository is shared.
    expect(await moveSyncKey(moveCtx(platform))).toMatchObject({ keyId: 6, created: true, credentials: false, walletKeyLeft: true })
  })

  it('beside disabled keys only: the next rotation (never a disabled one again), every slot and the share sealed under it', async () => {
    const w = await disabled()
    const replace = vi.fn(fakeReplaceKey(w.platform, OWNER))
    const ctx = moveCtx(w.platform, { replace })
    const out = await turnOnSync(ctx)
    expect(out).toMatchObject({ keyId: OLD_ID + 1, created: true, slots: 4, shares: 1, startedSlots: [] })
    expect(replace.mock.calls[0]![1]).toEqual([])
    await expectMoved(w)
    expect(ctx.stored.map((s) => s.keyId)).toEqual([OLD_ID + 1])

    // Rotations 0 and 1 both disabled: rotation 2.
    w.platform.disabledKeys.set(OWNER, [...w.platform.disabledKeys.get(OWNER)!, w.platform.keys.get(OWNER)!])
    w.platform.keys.delete(OWNER)
    const again = await turnOnSync(moveCtx(w.platform))
    expect(again).toMatchObject({ keyId: OLD_ID + 2, created: true })
    expect(w.platform.keys.get(OWNER)?.pub).toEqual(secp.getPublicKey(await E('owner', 2), true))
    const e2 = await E('owner', 2)
    for (const slot of Object.keys(SLOTS)) expect(await openStateBytes(ctxOf(e2, OLD_ID + 2), w.platform.states.get(`${OWNER}/${slot}`)!.fields)).toEqual(w.plain[slot])
  })

  it('a wrong phrase writes nothing', async () => {
    // Disabled keys it doesn't make: their slots stop it before the update.
    const w = await disabled()
    const writes = w.platform.writes
    const replace = vi.fn()
    const ctx = moveCtx(w.platform, { derive: phrase('someone else'), replace })
    await expect(turnOnSync(ctx)).rejects.toThrow("which this recovery phrase doesn't make")
    expect(replace).not.toHaveBeenCalled()
    expect(w.platform.writes).toBe(writes)
    expect(ctx.stored).toEqual([])

    // No sync key at all: the update refuses it (the phrase doesn't make the master key).
    const platform = fresh()
    const refused = moveCtx(platform, {
      derive: phrase('someone else'),
      replace: async () => {
        throw new Error("This recovery phrase doesn't make this identity's master key. Check the phrase.")
      },
    })
    await expect(turnOnSync(refused)).rejects.toThrow("doesn't make this identity's master key")
    expect(platform.writes).toBe(0)
    expect(platform.keys.has(OWNER)).toBe(false)
    expect(refused.stored).toEqual([])
  })

  it('an identity that syncs: adds its current key, writes nothing and registers none', async () => {
    const w = await world()
    const writes = w.platform.writes
    const replace = vi.fn()
    const ctx = moveCtx(w.platform, { replace })
    expect(await turnOnSync(ctx)).toMatchObject({ keyId: OLD_ID, created: false, written: 0, ownerAdded: false })
    expect(replace).not.toHaveBeenCalled()
    expect(w.platform.writes).toBe(writes)
    expect(ctx.stored.map((s) => s.keyId)).toEqual([OLD_ID])
    expect(ctx.stored[0]!.secret).toEqual(await E('owner', 0))
    await expect(turnOnSync(moveCtx(w.platform, { derive: phrase('someone else') }))).rejects.toBeInstanceOf(WrongSyncPhraseError)
  })

  it('waits for a node a block behind to show each slot it wrote', async () => {
    const platform = fresh()
    const port = platform.port(OWNER)
    let behind = 0
    const lagging: UserSyncPort = {
      ...port,
      writeState: async (f, existing) => {
        await port.writeState(f, existing)
        behind = 2
      },
      readState: async (owner, slot) => (behind-- > 0 ? null : port.readState(owner, slot)),
    }
    const sleep = vi.fn(async () => {})
    expect(await turnOnSync(moveCtx(platform, { port: lagging, sleep }))).toMatchObject({ created: true, startedSlots: [...GUARDED_SLOTS] })
    expect(sleep).toHaveBeenCalled()
    // A node that never shows it: the run stops, and says so.
    const other = fresh()
    const never: UserSyncPort = { ...other.port(OWNER), readState: async () => null }
    await expect(turnOnSync(moveCtx(other, { port: never }))).rejects.toBeInstanceOf(SyncReadBackError)
  })

  it('an update whose answer was lost is finished under the key it registered, with no second one', async () => {
    const platform = fresh()
    let v: { keyId: number; pub: Uint8Array } | null = null
    const pending = { get: () => v, set: (k: { keyId: number; pub: Uint8Array } | null) => void (v = k) }
    const land = fakeReplaceKey(platform, OWNER)
    await expect(turnOnSync(moveCtx(platform, { pending, replace: async (a, d) => { await land(a, d); throw new Error('no answer') } }))).rejects.toThrow('no answer')
    expect(platform.keys.get(OWNER)?.keyId).toBe(5)
    const replace = vi.fn()
    const ctx = moveCtx(platform, { pending, replace })
    expect(await turnOnSync(ctx)).toMatchObject({ keyId: 5, created: false, startedSlots: [...GUARDED_SLOTS] })
    expect(replace).not.toHaveBeenCalled()
    expect(pending.get()).toBeNull()
    expect(ctx.stored.map((s) => s.keyId)).toEqual([5])
  })
})

describe('a move that stopped part-way, as the browser that ran it sees it', () => {
  beforeEach(() => forgetFinishedMoves())

  const NONE = { get: () => null, set: () => {} }

  /** A web move whose network went after the identity update and the first `n` documents it sealed again (`org` first). */
  async function cut(n = 1) {
    const w = await world()
    w.platform.keys.delete(BOB)
    const pending = pendingMove(NET, OWNER)
    await expect(moveSyncKey(moveCtx(w.platform, { port: failingAt(w.platform.port(OWNER), n), held: OLD_ID, pending }))).rejects.toThrow('the connection dropped')
    return { w, pending, port: w.platform.port(OWNER) }
  }
  const down = (port: UserSyncPort): UserSyncPort => ({ ...port, identitySyncKeys: async () => Promise.reject(new Error('node unreachable')) })

  it('reads as unfinished from the marker and from Platform, though its old key still syncs the slots left behind', async () => {
    const { w, pending, port } = await cut()
    expect(w.platform.states.get(`${OWNER}/org`)!.fields.keyId).toBe(OLD_ID + 1)
    expect(w.platform.states.get(`${OWNER}/storage`)!.fields.keyId).toBe(OLD_ID)
    // What the browser showed before: its old key still syncs the storage and prefs slots ("Synced").
    const e0 = await E('owner', 0)
    await expect(syncUserSettings({ port, networkKey: NET, network: NET, identityId: OWNER, keyId: OLD_ID, E: e0, deviceId: 'aaaa', storage: null, localStore: memoryStorage() })).resolves.toBeDefined()
    expect(pending.get()?.keyId).toBe(OLD_ID + 1)
    expect(await moveUnfinished(port, OWNER, OLD_ID, pending)).toBe(true)
    await expect(assertMoveFinished(port, NET, OWNER, OLD_ID)).rejects.toBeInstanceOf(SyncKeyBehindError)
    // A fresh load with the marker gone (another browser, cleared storage): the documents still say so.
    expect(await moveUnfinished(port, OWNER, OLD_ID, NONE)).toBe(true)
    // The network still down: a recent marker alone says so; without one nothing can be told.
    expect(await moveUnfinished(down(port), OWNER, OLD_ID, pending)).toBe(true)
    expect(await moveUnfinished(down(port), OWNER, OLD_ID, NONE)).toBe(false)
  })

  it('the sync line says to finish it, and finishing it clears it with no second key', async () => {
    const { w, pending, port } = await cut()
    const { requestUserSync, setSyncSubject, userSyncStatus } = await import('./session')
    setSyncSubject(OWNER, { kind: 'synced', syncedAt: 1 })
    await requestUserSync(OWNER, async () => {
      await assertMoveFinished(port, NET, OWNER, OLD_ID)
      return null
    })
    expect(userSyncStatus()).toEqual({ kind: 'behind', syncedAt: 1 })
    expect(await moveSyncKey(moveCtx(w.platform, { held: OLD_ID, pending }))).toMatchObject({ keyId: OLD_ID + 1, created: false })
    await expectMoved(w)
    expect(pending.get()).toBeNull()
    await expect(assertMoveFinished(port, NET, OWNER, OLD_ID + 1)).resolves.toBeUndefined()
  })

  it('cut right after the update, before any document moved: unfinished, and the move finishes it', async () => {
    const { w, pending, port } = await cut(0)
    expect(await moveUnfinished(port, OWNER, OLD_ID, pending)).toBe(true)
    expect(await moveUnfinished(port, OWNER, OLD_ID, NONE)).toBe(true)
    expect(await moveSyncKey(moveCtx(w.platform, { held: OLD_ID, pending }))).toMatchObject({ created: false })
    await expectMoved(w)
  })

  it('cut after every document moved, before the key was kept: the marker says so, and finishing writes nothing', async () => {
    const w = await world()
    w.platform.keys.delete(BOB)
    const pending = pendingMove(NET, OWNER)
    await expect(moveSyncKey(moveCtx(w.platform, { held: OLD_ID, pending, store: async () => Promise.reject(new Error('vault locked')) }))).rejects.toThrow('vault locked')
    const port = w.platform.port(OWNER)
    expect(await moveUnfinished(port, OWNER, OLD_ID, NONE)).toBe(false)
    expect(await moveUnfinished(port, OWNER, OLD_ID, pending)).toBe(true)
    const before = w.platform.writes
    expect(await moveSyncKey(moveCtx(w.platform, { held: OLD_ID, pending }))).toMatchObject({ created: false, written: 0 })
    expect(w.platform.writes).toBe(before)
    expect(pending.get()).toBeNull()
  })

  it('only the grants left: the browser that already holds the new key still reads as unfinished', async () => {
    const w = await world()
    w.platform.keys.delete(BOB)
    const port = w.platform.port(OWNER)
    let grants = 0
    const cutAtGrant: UserSyncPort = { ...port, writeGrant: async (f, e) => { if (grants++ === 0) throw new Error('the connection dropped'); await port.writeGrant(f, e) } }
    await expect(moveSyncKey(moveCtx(w.platform, { port: cutAtGrant }))).rejects.toThrow('the connection dropped')
    expect([...w.platform.states.values()].every((s) => s.fields.keyId === OLD_ID + 1)).toBe(true)
    expect(w.platform.shares.get(`${OWNER}/${REPO}`)!.fields.keyId).toBe(OLD_ID + 1)
    expect(await moveUnfinished(port, OWNER, OLD_ID + 1, NONE)).toBe(true)
  })

  it('a move another device finished is not unfinished here: this browser just lacks the new key (moved)', async () => {
    const w = await world()
    w.platform.keys.delete(BOB)
    await moveSyncKey(moveCtx(w.platform))
    const port = w.platform.port(OWNER)
    expect(await moveUnfinished(port, OWNER, OLD_ID, NONE)).toBe(false)
    const e0 = await E('owner', 0)
    await expect(syncUserSettings({ port, networkKey: NET, network: NET, identityId: OWNER, keyId: OLD_ID, E: e0, deviceId: 'aaaa', storage: null, localStore: memoryStorage() })).rejects.toBeInstanceOf(SyncKeyMovedError)
  })

  it('a marker whose update never landed is not a move to finish; once old it is dropped, and offline it no longer counts', async () => {
    const w = await world()
    w.platform.keys.delete(BOB)
    const t = 1_000_000
    const pending = pendingMove(NET, OWNER, () => t)
    await expect(moveSyncKey(moveCtx(w.platform, { pending, replace: async () => Promise.reject(new Error('rejected')) }))).rejects.toThrow('rejected')
    const port = w.platform.port(OWNER)
    expect(await moveUnfinished(port, OWNER, OLD_ID, pending, () => t)).toBe(false)
    expect(pending.get()).not.toBeNull()
    expect(await moveUnfinished(down(port), OWNER, OLD_ID, pending, () => t + 60_000)).toBe(true)
    expect(await moveUnfinished(down(port), OWNER, OLD_ID, pending, () => t + PENDING_TRUST_MS)).toBe(false)
    expect(await moveUnfinished(port, OWNER, OLD_ID, pending, () => t + PENDING_TRUST_MS)).toBe(false)
    expect(pending.get()).toBeNull()
  })

  it('a turn-on cut after its update: a browser with no key reads it as unfinished, and the turn-on finishes it', async () => {
    const platform = fakePlatform()
    platform.maxKeyIds.set(OWNER, 4)
    const pending = pendingMove(NET, OWNER)
    const ctx = moveCtx(platform, { pending, port: failingAt(platform.port(OWNER), 1) })
    await expect(turnOnSync(ctx)).rejects.toThrow('the connection dropped')
    const port = platform.port(OWNER)
    expect(await moveUnfinished(port, OWNER, null, pending)).toBe(true)
    expect(await moveUnfinished(port, OWNER, null, NONE)).toBe(false)
    const done = moveCtx(platform, { pending })
    expect(await turnOnSync(done)).toMatchObject({ keyId: platform.keys.get(OWNER)!.keyId, created: false })
    expect(done.stored.map((s) => s.keyId)).toEqual([platform.keys.get(OWNER)!.keyId])
    expect(GUARDED_SLOTS.every((slot) => platform.states.get(`${OWNER}/${slot}`)?.fields.keyId === platform.keys.get(OWNER)!.keyId)).toBe(true)
    expect(await moveUnfinished(port, OWNER, null, pending)).toBe(false)
  })
})
