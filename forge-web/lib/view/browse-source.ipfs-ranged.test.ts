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

const peer = vi.hoisted(() => ({ connected: true, fails: false, reads: [] as string[], bytes: new Uint8Array() as Uint8Array<ArrayBufferLike> }))
vi.mock('../storage/p2p', async (orig) => ({
  ...(await orig<typeof import('../storage/p2p')>()),
  peerConnected: () => peer.connected,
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
import { loadBrowseContext, RANGED_INDEX_MIN_BYTES, resetExternalFetchState } from './browse-source'
import { overrideDefaultGateways } from './storage-status'

const REPO: RepoRef = { forge: { core: 'CORE', collab: 'COLLAB', community: 'COLLAB', group: 'GROUP' }, repoId: 'RANGED', ownerId: 'owner', name: 'proj', visibility: 'public' }
const CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'

// One pack of 8,000 objects and its index fragment (36 bytes a row: over the ranged threshold).
const OBJECTS = 8_000
const oidHex = (n: number): string => bytesToHex(sha256(new TextEncoder().encode(`object ${n}`))).slice(0, 40)
const rows: IndexedObject[] = Array.from({ length: OBJECTS }, (_, n) => ({ oidHex: oidHex(n), packRef: 0, offset: 100 + n, length: 10, deltaDepth: 0 }))
const FRAGMENT = serializeLocator(rows)
const hashId = (hex: string): string => base58Encode(hexToBytes(hex))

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
  peer.reads.length = 0
  peer.bytes = FRAGMENT
  gateway.length = 0
  resetExternalFetchState()
  overrideDefaultGateways(['https://gw.test/ipfs/'])
  vi.stubGlobal('fetch', async (url: string) => {
    gateway.push(String(url))
    return new Response(FRAGMENT.slice())
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  overrideDefaultGateways(null)
})

describe('a large IPFS index fragment', () => {
  it('is over the ranged threshold', () => {
    expect(FRAGMENT.length).toBeGreaterThanOrEqual(RANGED_INDEX_MIN_BYTES)
  })

  it('while a peer is connected: read from peers a range at a time, never whole, never from a gateway', async () => {
    const state = await loadBrowseContext(sdk, REPO)
    expect(state.kind).toBe('ready')
    if (state.kind !== 'ready') return
    const hit = await state.context.locator.lookup(hexToBytes(oidHex(4321)))
    expect(hit).toMatchObject({ packRef: 0, offset: 100 + 4321 })
    expect(await state.context.locator.lookup(hexToBytes('ff'.repeat(20)))).toBeNull()
    const read = peer.reads.reduce((n, r) => n + Number(r.split('-')[1]) - Number(r.split('-')[0]), 0)
    expect(read).toBeLessThan(FRAGMENT.length / 4)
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

  it('a peer that serves other bytes: the rows do not check out, never a wrong answer', async () => {
    peer.bytes = FRAGMENT.map((b, i) => (i >= 1024 ? b ^ 0x5a : b))
    const state = await loadBrowseContext(sdk, { ...REPO, repoId: 'RANGED3' })
    if (state.kind !== 'ready') return
    const hit = await Promise.resolve(state.context.locator.lookup(hexToBytes(oidHex(4321)))).catch(() => null)
    expect(hit === null || (hit as { offset: number }).offset === 100 + 4321).toBe(true)
  })
})
