import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sha256 } from '@noble/hashes/sha2.js'
import { idbBlockStore } from './block-cache'
import { CODEC_RAW, type BlockId } from './wire'

let dbs = 0
const fresh = (budget?: number) => idbBlockStore(budget, `blocks-test-${++dbs}`, 10_000)!

function block(size: number, seed: number): { id: BlockId; bytes: Uint8Array } {
  const bytes = new Uint8Array(size).map((_, i) => (i * 31 + seed) & 0xff)
  return { id: { version: 1, codec: CODEC_RAW, digest: sha256(bytes) }, bytes }
}

describe('idbBlockStore', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps a block between stores on the same database, and misses one it never kept', async () => {
    const name = `blocks-test-${++dbs}`
    const a = block(1000, 1)
    await idbBlockStore(undefined, name, 10_000)!.put(a.id, a.bytes)
    expect(await idbBlockStore(undefined, name, 10_000)!.get(a.id)).toEqual(a.bytes)
    expect(await idbBlockStore(undefined, name, 10_000)!.get(block(1000, 2).id)).toBeUndefined()
  })

  it('never returns bytes that do not hash to the CID, and drops them', async () => {
    const store = fresh()
    const a = block(1000, 3)
    // Filed under another block's CID: a corrupt or planted entry.
    const other = block(1000, 4)
    await store.put(other.id, a.bytes)
    expect(await store.get(other.id)).toBeUndefined()
  })

  it('evicts the least recently used blocks past its budget', async () => {
    const MiB = 1024 * 1024
    const store = fresh(2 * MiB)
    const blocks = [1, 2, 3, 4, 5].map((seed) => block(MiB, seed))
    let now = 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1000))
    for (const b of blocks) await store.put(b.id, b.bytes)
    expect(await store.get(blocks[0]!.id)).toBeUndefined()
    expect(await store.get(blocks[3]!.id)).toEqual(blocks[3]!.bytes)
  })

  it('trims to budget on the first write of a later store on the same database', async () => {
    const MiB = 1024 * 1024
    const name = `blocks-test-${++dbs}`
    const blocks = [7, 8, 9].map((seed) => block(MiB, seed))
    let now = 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1000))
    for (const b of blocks) await idbBlockStore(64 * MiB, name, 10_000)!.put(b.id, b.bytes)
    const small = block(1000, 10)
    await idbBlockStore(2 * MiB, name, 10_000)!.put(small.id, small.bytes)
    const after = idbBlockStore(2 * MiB, name, 10_000)!
    expect(await after.get(blocks[0]!.id)).toBeUndefined()
    expect(await after.get(blocks[1]!.id)).toBeUndefined()
    expect(await after.get(blocks[2]!.id)).toEqual(blocks[2]!.bytes)
    expect(await after.get(small.id)).toEqual(small.bytes)
  })

  it('does not keep blocks over 1 MiB', async () => {
    const store = fresh()
    const big = block(1024 * 1024 + 1, 6)
    await store.put(big.id, big.bytes)
    expect(await store.get(big.id)).toBeUndefined()
  })
})
