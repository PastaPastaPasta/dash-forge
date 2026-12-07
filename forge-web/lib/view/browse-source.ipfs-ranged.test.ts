/**
 * A large index fragment stored on IPFS is read a range at a time from peers (each block checked
 * against the CID its uploader recorded), not downloaded whole, while a peer is connected; with
 * none, or when the peer will not serve it, it is read whole and checked against its sha256.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../repo/pack-mirrors', async (orig) => ({ ...(await orig<typeof import('../repo/pack-mirrors')>()), mirrorUrisOf: async () => [] }))

const peer = vi.hoisted(() => ({ ready: 0, connected: true, fails: false, reads: [] as string[], bytes: new Uint8Array() as Uint8Array<ArrayBufferLike> }))
vi.mock('../storage/p2p', async (orig) => ({
  ...(await orig<typeof import('../storage/p2p')>()),
  peerConnected: () => peer.connected,
  peerReady: async () => {
    peer.ready++
    return peer.connected
  },
  verifiedPeerRange: async (_cid: string, start: number, end: number) => {
    peer.reads.push(`${start}-${end}`)
    if (peer.fails) throw new Error('no IPFS peer served the block')
    return peer.bytes.slice(start, end)
  },
}))

import type { RepoRef } from '../repo'
import { base58Encode } from '../auth/base58'
import { DOC } from '../repo'
import { serializeLocator, type IndexedObject } from '../browse/indexer'
import { loadBrowseContext, resetExternalFetchState } from './browse-source'
import { overrideDefaultGateways } from './storage-status'

const REPO: RepoRef = { forge: { core: 'CORE', collab: 'COLLAB', community: 'COLLAB', group: 'GROUP' }, repoId: 'RANGED', ownerId: 'owner', name: 'proj', visibility: 'public' }
const CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'

// One pack of 40,000 objects and its index fragment (36 bytes a row: 1.4 MB, over the IPFS ranged threshold).
const OBJECTS = 40_000
const oidHex = (n: number): string => bytesToHex(sha256(new TextEncoder().encode(`object ${n}`))).slice(0, 40)
const rows: IndexedObject[] = Array.from({ length: OBJECTS }, (_, n) => ({ oidHex: oidHex(n), packRef: 0, offset: 100 + n, length: 10, deltaDepth: 0 }))
const FRAGMENT = serializeLocator(rows)
const hashId = (hex: string): string => base58Encode(hexToBytes(hex))
// A second full index of the same pack (a mirror re-indexing its whole history on a later sync).
const FRAGMENT2 = serializeLocator(rows.map((r) => ({ ...r, offset: r.offset + 1 })))
const CID2 = 'bafybeie463hnppoy4qtuwjprvwxxmd3vef6abyok227xoud4h3symhd57q'

/** More fragments the gateway serves, by CID. */
const EXTRA = new Map<string, Uint8Array>()

const manifests = [
  { $id: 'p0', $createdAt: 100, $ownerId: 'owner', packHash: hashId('a0'.repeat(32)), kind: 0, sizeBytes: 1000, chunkCount: 1, objectCount: OBJECTS, storage: 0, uris: [], tips: '', supersedes: '' },
  { $id: 'f0', $createdAt: 110, $ownerId: 'owner', packHash: hashId(bytesToHex(sha256(FRAGMENT))), kind: 1, sizeBytes: FRAGMENT.length, chunkCount: 0, objectCount: 0, storage: 1, uris: [`ipfs://${CID}`], tips: '', supersedes: '' },
]

const sdk = {
  documents: {
    query: async (q: { documentTypeName: string; limit?: number }) => {
      if (q.documentTypeName !== DOC.packManifest) return new Map()
      return new Map([...manifests].reverse().map((d) => [d.$id, d]))
    },
  },
} as unknown as EvoSDK

const gateway: string[] = []
beforeEach(() => {
  peer.connected = true
  peer.fails = false
  peer.ready = 0
  peer.reads.length = 0
  peer.bytes = FRAGMENT
  gateway.length = 0
  resetExternalFetchState()
  overrideDefaultGateways(['https://gw.test/ipfs/'])
  vi.stubGlobal('fetch', async (url: string) => {
    gateway.push(String(url))
    const extra = [...EXTRA].find(([cid]) => String(url).includes(cid))
    return new Response((extra?.[1] ?? (String(url).includes(CID2) ? FRAGMENT2 : FRAGMENT)).slice())
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  overrideDefaultGateways(null)
})

describe('a large IPFS index fragment', () => {
  it('is over the IPFS ranged threshold (1 MiB)', () => {
    expect(FRAGMENT.length).toBeGreaterThanOrEqual(1024 * 1024)
  })

  it('while a peer is connected: read from peers a range at a time, never whole, never from a gateway', async () => {
    const state = await loadBrowseContext(sdk, REPO)
    expect(state.kind).toBe('ready')
    if (state.kind !== 'ready') return
    const hit = await state.context.locator.lookup(hexToBytes(oidHex(4321)))
    expect(hit).toMatchObject({ packRef: 0, offset: 100 + 4321 })
    expect(await state.context.locator.lookup(hexToBytes('ff'.repeat(20)))).toBeNull()
    // The fanout and the granules around each key: a few leaves at most, not the whole fragment.
    const leaves = new Set(peer.reads.map((r) => Math.floor(Number(r.split('-')[0]) / (256 * 1024))))
    expect(leaves.size).toBeLessThanOrEqual(3)
    expect(gateway.filter((u) => u.includes(CID))).toEqual([])
  })

  it('with no peer connected: read whole and checked, as before', async () => {
    peer.connected = false
    const state = await loadBrowseContext(sdk, REPO)
    expect(state.kind).toBe('ready')
    if (state.kind !== 'ready') return
    expect(await state.context.locator.lookup(hexToBytes(oidHex(7)))).toMatchObject({ packRef: 0 })
    expect(peer.reads).toEqual([])
    expect(gateway.some((u) => u.includes(CID))).toBe(true)
  })

  it('a peer that will not serve the fanout: read whole instead, not a failed index', async () => {
    peer.fails = true
    const state = await loadBrowseContext(sdk, { ...REPO, repoId: 'RANGED2' })
    expect(state.kind).toBe('ready')
    expect(gateway.some((u) => u.includes(CID))).toBe(true)
  })

  it('a peer that serves other bytes: the rows do not check out, and the whole read answers right', async () => {
    peer.bytes = FRAGMENT.map((b, i) => (i >= 1024 ? b ^ 0x5a : b))
    const state = await loadBrowseContext(sdk, { ...REPO, repoId: 'RANGED3' })
    expect(state.kind).toBe('ready')
    if (state.kind !== 'ready') return
    expect(await Promise.resolve(state.context.locator.lookup(hexToBytes(oidHex(4321))))).toMatchObject({ packRef: 0, offset: 100 + 4321 })
    expect(gateway.some((u) => u.includes(CID))).toBe(true)
  })

  it('after peer range reads keep failing this session, fragments are read whole without asking the peer', async () => {
    peer.fails = true
    await loadBrowseContext(sdk, { ...REPO, repoId: 'B1' })
    await loadBrowseContext(sdk, { ...REPO, repoId: 'B2' })
    const asked = peer.reads.length
    expect(asked).toBeGreaterThan(0)
    expect((await loadBrowseContext(sdk, { ...REPO, repoId: 'B3' })).kind).toBe('ready')
    expect(peer.reads.length).toBe(asked)
  })

  it('a fragment already opened this session does not wait for the peer again', async () => {
    const repo = { ...REPO, repoId: 'HELD' }
    await loadBrowseContext(sdk, repo)
    expect(peer.ready).toBe(1)
    await loadBrowseContext(sdk, repo)
    expect(peer.ready).toBe(1)
  })

  const both = [
    ...manifests,
    { $id: 'f1', $createdAt: 120, $ownerId: 'owner', packHash: hashId(bytesToHex(sha256(FRAGMENT2))), kind: 1, sizeBytes: FRAGMENT2.length, chunkCount: 0, objectCount: 0, storage: 1, uris: [`ipfs://${CID2}`], tips: '', supersedes: '' },
  ]
  const sdk2 = { documents: { query: async (q: { documentTypeName: string }) => (q.documentTypeName !== DOC.packManifest ? new Map() : new Map([...both].reverse().map((d) => [d.$id, d]))) } } as unknown as EvoSDK

  it('two full indexes of one history (a mirror re-indexing on each sync): only the newest is read, a range at a time', async () => {
    peer.bytes = FRAGMENT2
    const state = await loadBrowseContext(sdk2, { ...REPO, repoId: 'TWICE' })
    expect(state.kind).toBe('ready')
    if (state.kind !== 'ready') return
    expect(await state.context.locator.lookup(hexToBytes(oidHex(4321)))).toMatchObject({ packRef: 0, offset: 101 + 4321 })
    expect(peer.reads.length).toBeGreaterThan(0)
    expect(gateway).toEqual([])
  })

  it('two full indexes of one history with no peer: only the newest is downloaded', async () => {
    peer.connected = false
    const state = await loadBrowseContext(sdk2, { ...REPO, repoId: 'TWICE2' })
    expect(state.kind).toBe('ready')
    if (state.kind !== 'ready') return
    expect(await state.context.locator.lookup(hexToBytes(oidHex(7)))).toMatchObject({ packRef: 0, offset: 108 })
    expect(gateway.some((u) => u.includes(CID2))).toBe(true)
    expect(gateway.some((u) => u.includes(CID))).toBe(false)
  })

  it('a newest index full by its size that does not cover the packs: every fragment is read, and they answer', async () => {
    peer.connected = false
    // A second pack of 10 objects with its own fragment, then a "full" fragment whose 40,010 rows all name pack 0.
    const late: IndexedObject[] = Array.from({ length: 10 }, (_, n) => ({ oidHex: oidHex(OBJECTS + n), packRef: 1, offset: 100 + n, length: 10, deltaDepth: 0 }))
    const lateFragment = serializeLocator(late)
    const wrong = serializeLocator([...rows, ...late.map((r) => ({ ...r, packRef: 0, offset: 900_000 + r.offset }))])
    const CID3 = 'bafybeihotuue5jknhz7uo3bbkwhotxnnaxjfynozqbccqgooflbf52hyzi'
    const CID4 = 'bafybeifgjxotrmkhuuzscok5vkhpgv62yekiul2y2yscytfhyf7krqk6ly'
    EXTRA.set(CID3, lateFragment)
    EXTRA.set(CID4, wrong)
    const fragmentDoc = (id: string, at: number, bytes: Uint8Array, cid: string) => ({ $id: id, $createdAt: at, $ownerId: 'owner', packHash: hashId(bytesToHex(sha256(bytes))), kind: 1, sizeBytes: bytes.length, chunkCount: 0, objectCount: 0, storage: 1, uris: [`ipfs://${cid}`], tips: '', supersedes: '' })
    const docs = [
      ...manifests,
      { $id: 'p1', $createdAt: 120, $ownerId: 'owner', packHash: hashId('a1'.repeat(32)), kind: 0, sizeBytes: 1000, chunkCount: 1, objectCount: 10, storage: 0, uris: [], tips: '', supersedes: '' },
      fragmentDoc('f1', 130, lateFragment, CID3),
      fragmentDoc('f2', 140, wrong, CID4),
    ]
    const sdk3 = { documents: { query: async (q: { documentTypeName: string }) => (q.documentTypeName !== DOC.packManifest ? new Map() : new Map([...docs].reverse().map((d) => [d.$id, d]))) } } as unknown as EvoSDK
    try {
      const state = await loadBrowseContext(sdk3, { ...REPO, repoId: 'NOTFULL' })
      expect(state.kind).toBe('ready')
      if (state.kind !== 'ready') return
      // The fallback read the older fragments too (pack 0's own, and pack 1's beside the wrong rows).
      expect(gateway.some((u) => u.includes(CID))).toBe(true)
      expect(gateway.some((u) => u.includes(CID3))).toBe(true)
      expect(await state.context.locator.lookup(hexToBytes(oidHex(7)))).toMatchObject({ packRef: 0, offset: 107 })
    } finally {
      EXTRA.clear()
    }
  })
})
