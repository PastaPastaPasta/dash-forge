/**
 * A branch's list from its last push alone ({@link loadFirstRoot}): right when the newest records
 * hold it, null (never a wrong list) whenever they don't.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { sha1 } from '@noble/hashes/legacy.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { zlibSync } from 'fflate'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { PACK_TYPE } from '../browse/pack'
import { serializeLocator, type IndexedObject } from '../browse/indexer'
import { ObjectLocator } from '../browse'
import { concat, objHeader, packFrame } from '../browse/pack-fixtures'
import type { PackManifest } from '../repo/packs'
import type { RepoRef } from '../repo'

const net = vi.hoisted(() => ({
  manifests: [] as unknown[],
  bytes: new Map<string, Uint8Array>(),
  reads: [] as string[],
  converted: false,
}))
vi.mock('../repo/packs', async (orig) => ({ ...(await orig<object>()), readNewestManifests: async (_s: unknown, _r: unknown, limit: number) => net.manifests.slice(0, limit) }))
vi.mock('./browse-source', () => ({
  convertedReads: () => (net.converted ? {} : null),
  wholeFragment: async (_s: unknown, _r: unknown, m: { packHash: string }) => {
    net.reads.push(m.packHash)
    return ObjectLocator.parse(net.bytes.get(m.packHash) as Uint8Array)
  },
  artifactRangeFetch: (_s: unknown, _r: unknown, m: { packHash: string }) => async (start: number, end: number) => {
    net.reads.push(m.packHash)
    return (net.bytes.get(m.packHash) as Uint8Array).slice(start, end)
  },
}))

import { loadFirstRoot, resetFirstRoot } from './first-root'

const REPO = { forge: {}, repoId: 'R', ownerId: 'owner', name: 'proj', visibility: 'public' } as unknown as RepoRef
const SDK = {} as EvoSDK
const text = (s: string): Uint8Array => new TextEncoder().encode(s)
const oidOf = (type: string, body: Uint8Array): string => bytesToHex(sha1(concat(text(`${type} ${body.length}\0`), body)))

/** Push `n`: a commit whose root tree holds one file, and its pack, index and records. */
function push(n: number, { packRef = n, full = false }: { packRef?: number; full?: boolean } = {}): { tip: string; file: string; records: PackManifest[] } {
  const file = `file-${n}.txt`
  const tree = concat(text(`100644 ${file}\0`), hexToBytes('ab'.repeat(20)))
  const commit = text(`tree ${oidOf('tree', tree)}\nauthor A <a@x> 1700000000 +0000\ncommitter A <a@x> 1700000000 +0000\n\npush ${n}\n`)
  const stored = [concat(objHeader(PACK_TYPE.COMMIT, commit.length), zlibSync(commit)), concat(objHeader(PACK_TYPE.TREE, tree.length), zlibSync(tree))]
  const [a, b] = stored as [Uint8Array, Uint8Array]
  const rows: IndexedObject[] = [
    { oidHex: oidOf('commit', commit), packRef, offset: 12, length: a.length, deltaDepth: 0 },
    { oidHex: oidOf('tree', tree), packRef, offset: 12 + a.length, length: b.length, deltaDepth: 0 },
  ] as IndexedObject[]
  const [pack, index] = [`p${n}`, `i${n}`]
  net.bytes.set(pack, packFrame(...stored))
  net.bytes.set(index, serializeLocator(rows))
  const record = (packHash: string, kind: number, createdAt: number): PackManifest =>
    ({ packHash, kind, sizeBytes: full ? 10_000_000 : (net.bytes.get(packHash) as Uint8Array).length, objectCount: 2, chunkCount: 1, storage: 0, uris: [], tips: [], supersedes: [], createdAt, documentId: `d${String(createdAt).padStart(6, '0')}`, uploader: 'owner', ownerRole: 'maintainer' }) as unknown as PackManifest
  return { tip: oidOf('commit', commit), file, records: [record(pack, 0, n * 10), record(index, 1, n * 10 + 1)] }
}
/** The repo after pushes `from`..`to`, its newest records first. */
function repoOf(from: number, to: number): ReturnType<typeof push>[] {
  const pushes = Array.from({ length: to - from + 1 }, (_, i) => push(from + i))
  net.manifests = pushes.flatMap((p) => p.records).reverse()
  return pushes
}

beforeEach(() => {
  resetFirstRoot()
  net.manifests = []
  net.bytes.clear()
  net.reads = []
  net.converted = false
})

describe('loadFirstRoot', () => {
  it('lists the files of a repo with hundreds of pushes from its last push alone', async () => {
    const last = repoOf(480, 500).at(-1)!
    const root = await loadFirstRoot(SDK, REPO, last.tip)
    expect(root?.entries.map((e) => e.name)).toEqual([last.file])
    expect(root?.commit.message).toContain('push 500')
    expect(net.reads.filter((r) => r.startsWith('p'))).toEqual(expect.arrayContaining(['p500']))
    expect(new Set(net.reads.filter((r) => r.startsWith('p')))).toEqual(new Set(['p500']))
    expect(net.reads.filter((r) => r.startsWith('i')).length).toBeLessThanOrEqual(3)
  })

  it('finds the branch a push to another one followed', async () => {
    const pushes = repoOf(480, 500)
    const root = await loadFirstRoot(SDK, REPO, pushes.at(-2)!.tip)
    expect(root?.entries.map((e) => e.name)).toEqual([pushes.at(-2)!.file])
  })

  it('answers null for a tip older pushes hold', async () => {
    expect(await loadFirstRoot(SDK, REPO, repoOf(480, 500)[0]!.tip)).toBeNull()
  })

  it('answers null, never another list, when the records it has name the wrong pack', async () => {
    const pushes = repoOf(480, 500)
    // The newest pack's record is not there yet: the one before it would be read in its place.
    net.manifests = net.manifests.filter((m) => (m as PackManifest).packHash !== 'p500')
    expect(await loadFirstRoot(SDK, REPO, pushes.at(-1)!.tip)).toBeNull()
  })

  it('reads no index the page reads at once anyway, nor a whole repo’s', async () => {
    const one = push(1)
    net.manifests = [...one.records].reverse()
    expect(await loadFirstRoot(SDK, REPO, one.tip)).toBeNull()
    resetFirstRoot()
    const big = push(2, { full: true })
    net.manifests = [...one.records, ...big.records].reverse()
    expect(await loadFirstRoot(SDK, REPO, big.tip)).toBeNull()
    expect(net.reads).not.toContain('i2')
  })

  it('leaves a repo that is or was private to the full index', async () => {
    const tip = repoOf(480, 500).at(-1)!.tip
    expect(await loadFirstRoot(SDK, { ...REPO, visibility: 'private' }, tip)).toBeNull()
    net.converted = true
    expect(await loadFirstRoot(SDK, REPO, tip)).toBeNull()
    expect(net.reads).toEqual([])
  })
})
