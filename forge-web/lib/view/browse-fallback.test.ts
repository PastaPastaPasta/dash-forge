/**
 * Fallback-clone orchestrator: against a mock SDK serving platform `chunk` documents, the
 * full flow (download → sha256 verify → index → synthesized locator) yields a working
 * BrowseReader; a hash mismatch fails the run AND evicts the session cache so a retry
 * starts clean.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { zlibSync } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { gitOidHex } from '../browse'
import {
  T_BLOB,
  T_OFS_DELTA,
  T_REF_DELTA,
  concat,
  copyInsertDelta,
  hexToBytes,
  objHeader,
  ofsBase,
  packFrame,
} from '../browse/pack-fixtures'
import { CHUNK_PAYLOAD_MAX } from '../constants'
import type { PackManifest, RepoRef } from '../repo'
import { bytesToBase64 } from '../sdk'
import { base58Decode } from '../auth/base58'
import { AUTO_INDEX_DECODE_MAX_BYTES, cachedFallback, fallbackNeedsAsk, FallbackTooLargeError, startFallback, type FallbackProgress } from './browse-fallback'
import {
  artifactRangeFetch,
  externalFetchUrls,
  overrideMirrorRaceWidth,
  PackUnavailableError,
  resetExternalFetchState,
  StorageUnreachableError,
} from './browse-source'
import { beginView, contentChecks, resetContentChecks } from './content-checks'
import { describeUnavailable, noteRepoGateways, overrideDefaultGateways, readGateways } from './storage-status'
import { deriveTrust } from './trust'

/** A repo whose session caches key by `repoId` (each test uses its own). */
function testRepo(repoId: string): RepoRef {
  return { forge: { core: 'CORE', collab: 'COLLAB', community: 'COLLAB', group: 'G' }, repoId, ownerId: 'owner', name: '', visibility: 'public' }
}

/** Mock SDK serving each pack's bytes as `chunk` docs split at CHUNK_PAYLOAD_MAX. */
function mockSdk(packsByHash: Map<string, Uint8Array>): EvoSDK {
  return {
    documents: {
      query: (q: { where?: readonly (readonly unknown[])[] }): Promise<Map<string, unknown>> => {
        const packClause = (q.where ?? []).find((w) => w[0] === 'packHash')
        const seqClause = (q.where ?? []).find((w) => w[0] === 'seq')
        const bytes = packsByHash.get(bytesToHex(base58Decode(String(packClause?.[2] ?? ''))))
        const seqs = (seqClause?.[2] as number[]) ?? []
        const map = new Map<string, unknown>()
        if (bytes === undefined) return Promise.resolve(map)
        for (const seq of seqs) {
          const from = seq * CHUNK_PAYLOAD_MAX
          if (from >= bytes.length) continue
          const to = Math.min(from + CHUNK_PAYLOAD_MAX, bytes.length)
          map.set(`c${seq}`, { seq, d0: bytesToBase64(bytes.subarray(from, to)) })
        }
        return Promise.resolve(map)
      },
    },
  } as unknown as EvoSDK
}

function manifestFor(pack: Uint8Array, objectCount: number, overrides: Partial<PackManifest> = {}): PackManifest {
  return {
    packHash: bytesToHex(sha256(pack)),
    kind: 0,
    sizeBytes: pack.length,
    objectCount,
    chunkCount: Math.ceil(pack.length / CHUNK_PAYLOAD_MAX),
    storage: 0,
    uris: [],
    tips: [],
    supersedes: [],
    createdAt: 1,
    documentId: 'd1',
    uploader: 'owner',
    ...overrides,
  }
}

/** A pack with a base blob + an OFS_DELTA onto it. */
function fixturePack(): { pack: Uint8Array; baseOid: string; targetOid: string; base: Uint8Array; target: Uint8Array } {
  const base = new TextEncoder().encode('the quick brown fox jumps over the lazy dog\n')
  const target = new TextEncoder().encode('the quick brown fox jumps over the lazy cat\n')
  const baseStored = concat(objHeader(T_BLOB, base.length), zlibSync(base))
  const delta = copyInsertDelta(base.length, target.length, 40, new TextEncoder().encode('cat\n'))
  const deltaStored = concat(objHeader(T_OFS_DELTA, delta.length), ofsBase(baseStored.length), zlibSync(delta))
  return {
    pack: packFrame(baseStored, deltaStored),
    baseOid: gitOidHex('blob', base),
    targetOid: gitOidHex('blob', target),
    base,
    target,
  }
}

describe('startFallback', () => {
  it('downloads, verifies, indexes, and serves objects through the synthesized locator', async () => {
    const { pack, baseOid, targetOid, base, target } = fixturePack()
    const manifest = manifestFor(pack, 2)
    const repo = testRepo('fallback-ok')
    const sdk = mockSdk(new Map([[manifest.packHash, pack]]))

    const phases: FallbackProgress['phase'][] = []
    const ctx = await startFallback(sdk, repo, [manifest], (p) => phases.push(p.phase))

    expect(phases).toContain('download')
    expect(phases).toContain('index')
    expect(Array.from((await ctx.reader.readObject(baseOid)).bytes)).toEqual(Array.from(base))
    expect(Array.from((await ctx.reader.readObject(targetOid)).bytes)).toEqual(Array.from(target))

    // The session cache holds the completed run; a second start joins it.
    expect(cachedFallback(repo.repoId)).not.toBeNull()
    await expect(startFallback(sdk, repo, [manifest])).resolves.toBe(ctx)
  })

  it('downloads Platform packs side by side, a bounded few at a time, and keeps their order', async () => {
    const blobs = Array.from({ length: 10 }, (_, i) => new TextEncoder().encode(`pack ${i} blob\n`))
    const packs = blobs.map((b) => packFrame(concat(objHeader(T_BLOB, b.length), zlibSync(b))))
    const manifests = packs.map((p, i) => manifestFor(p, 1, { documentId: `d${i}`, createdAt: i + 1 }))
    const inner = mockSdk(new Map(manifests.map((m, i) => [m.packHash, packs[i] as Uint8Array])))
    let inFlight = 0
    let peak = 0
    const sdk = {
      documents: {
        query: async (q: unknown): Promise<Map<string, unknown>> => {
          inFlight++
          peak = Math.max(peak, inFlight)
          await new Promise((r) => setTimeout(r, 5))
          inFlight--
          return (inner as unknown as { documents: { query: (q: unknown) => Promise<Map<string, unknown>> } }).documents.query(q)
        },
      },
    } as unknown as EvoSDK
    const ctx = await startFallback(sdk, testRepo('fallback-pooled'), manifests, () => undefined)
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(6)
    for (const b of blobs) expect(Array.from((await ctx.reader.readObject(gitOidHex('blob', b))).bytes)).toEqual(Array.from(b))
  })

  it('rejects on pack hash mismatch and evicts the cache entry', async () => {
    const { pack } = fixturePack()
    const manifest = manifestFor(pack, 2, { packHash: '00'.repeat(32) })
    const repo = testRepo('fallback-badhash')
    const sdk = mockSdk(new Map([[manifest.packHash, pack]]))

    // Refused as it downloads (bytes are checked against packHash before any use).
    await expect(startFallback(sdk, repo, [manifest])).rejects.toThrow(/does not hash to the pack/)
    await Promise.resolve() // let the eviction handler run
    expect(cachedFallback(repo.repoId)).toBeNull()
  })

  it('stops a clone started without asking at its smaller budget, and an asked-for one at the larger', async () => {
    // One blob whose header declares more than the budget: refused before anything is inflated.
    const pack = (declared: number): Uint8Array => packFrame(concat(objHeader(T_BLOB, declared), new Uint8Array(64)))
    const auto = pack(AUTO_INDEX_DECODE_MAX_BYTES + 1)
    const autoManifest = manifestFor(auto, 1)
    const autoRun = startFallback(mockSdk(new Map([[autoManifest.packHash, auto]])), testRepo('fallback-auto-big'), [autoManifest], undefined, true)
    await expect(autoRun).rejects.toBeInstanceOf(FallbackTooLargeError)
    await expect(autoRun).rejects.toMatchObject({ automatic: true })
    // Remembered for the session: the next page asks rather than decode these packs again.
    expect(fallbackNeedsAsk('fallback-auto-big', [autoManifest])).toBe(true)
    expect(fallbackNeedsAsk('fallback-auto-big', [manifestFor(pack(1), 1)])).toBe(false)

    const huge = pack(2 * 1024 * 1024 * 1024)
    const hugeManifest = manifestFor(huge, 1)
    const asked = startFallback(mockSdk(new Map([[hugeManifest.packHash, huge]])), testRepo('fallback-asked-big'), [hugeManifest])
    await expect(asked).rejects.toThrow(/too large to open in the browser/)
    await expect(asked).rejects.toMatchObject({ automatic: false })
    expect(fallbackNeedsAsk('fallback-asked-big', [hugeManifest])).toBe(false)
  })

  it('rejects when the manifest objectCount disagrees with the pack header', async () => {
    const { pack } = fixturePack()
    const manifest = manifestFor(pack, 5)
    const repo = testRepo('fallback-badcount')
    const sdk = mockSdk(new Map([[manifest.packHash, pack]]))
    await expect(startFallback(sdk, repo, [manifest])).rejects.toThrow(/header claims/)
  })
})

/** A single-blob pack (no deltas) holding `text`. */
function blobPack(text: string): { pack: Uint8Array; oid: string } {
  const body = new TextEncoder().encode(text)
  return { pack: packFrame(concat(objHeader(T_BLOB, body.length), zlibSync(body))), oid: gitOidHex('blob', body) }
}

/** Route `fetch` by URL: a handler returns bytes, or throws for a dead host. */
function stubFetch(routes: Record<string, () => Uint8Array>): string[] {
  const calls: string[] = []
  vi.stubGlobal('fetch', (url: string) => {
    calls.push(url)
    const route = routes[url]
    if (route === undefined) return Promise.reject(new TypeError('fetch failed: connection refused'))
    const bytes = route()
    return Promise.resolve(new Response(new Blob([bytes as BlobPart]), { status: 200 }))
  })
  return calls
}

describe('startFallback with external-storage packs', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    resetContentChecks()
    resetExternalFetchState()
    overrideDefaultGateways(null)
  })

  it('skips an external pack no mirror serves, reports it, and still serves the rest', async () => {
    const plat = blobPack('on-chain content\n')
    const ext = blobPack('content only the dead mirror had\n')
    const platform = manifestFor(plat.pack, 1, { createdAt: 1, documentId: 'a' })
    const external = manifestFor(ext.pack, 1, {
      storage: 1,
      chunkCount: 0,
      uris: ['https://mirror.example/forge-byo/pack', 's3://forge-byo/pack'],
      createdAt: 2,
      documentId: 'b',
      uploader: 'owner',
    })
    const repo = testRepo('fallback-partial')
    const calls = stubFetch({})
    const ctx = await startFallback(mockSdk(new Map([[platform.packHash, plat.pack]])), repo, [platform, external])

    expect(calls).toEqual(['https://mirror.example/forge-byo/pack']) // s3:// is not browser-fetchable
    expect(ctx.unavailable).toHaveLength(1)
    expect(ctx.unavailable?.[0]?.packHash).toBe(external.packHash)
    expect(ctx.unavailable?.[0]?.hosts).toEqual(['mirror.example'])
    expect(Array.from((await ctx.reader.readObject(plat.oid)).bytes)).toEqual(
      Array.from(new TextEncoder().encode('on-chain content\n')),
    )
    // A needed object from the skipped pack gets a per-view error naming pack and storage.
    await expect(ctx.reader.readObject(ext.oid)).rejects.toThrow(
      new RegExp(`${external.packHash.slice(0, 12)}.*mirror\\.example`),
    )
    // The trust ledger reports the gap: content is partial, never verified.
    const checks = contentChecks(repo.repoId)
    expect(checks.unavailablePacks).toEqual([external.packHash])
    const trust = deriveTrust({
      network: 'devnet',
      connection: 'trusted',
      tip: 'missing',
      checks,
      configuredBackend: 'platform',
    })
    expect(trust.content.state).toBe('partial')
    expect(trust.content.detail).toMatch(/1 pack could not be fetched from its storage; some objects may be missing|could not be fetched/)
  })

  it('reports a fork pack whose parent chunks are missing, naming Platform as the source', async () => {
    const plat = blobPack("the fork's own pack\n")
    const inherited = blobPack('only the parent had this\n')
    const fork: RepoRef = {
      forge: { core: 'CORE', collab: 'COLLAB', community: 'COLLAB', group: 'GROUP' },
      repoId: 'FORK',
      ownerId: 'forker',
      name: 'proj',
      visibility: 'public',
    }
    const own = manifestFor(plat.pack, 1, { createdAt: 1, documentId: 'a', uploader: 'forker' })
    const hash = bytesToHex(sha256(inherited.pack))
    const parentCopy = manifestFor(inherited.pack, 1, {
      storage: 1,
      chunkCount: 0,
      uris: [`platform://CORE/PARENT/uploader/${hash}`],
      createdAt: 2,
      documentId: 'b',
      uploader: 'forker',
    })
    // The parent's chunks are gone: only the fork's own pack is served.
    const ctx = await startFallback(mockSdk(new Map([[own.packHash, plat.pack]])), fork, [own, parentCopy])
    expect(ctx.unavailable).toHaveLength(1)
    expect(ctx.unavailable?.[0]?.hosts).toEqual(['platform'])
    const read = ctx.reader.readObject(inherited.oid)
    await expect(read).rejects.toThrow(/the parent repo's chunks on Platform/)
    await expect(read).rejects.not.toThrow(/external storage/)
    expect(describeUnavailable(ctx.unavailable ?? [], [])).toEqual(['chunks on Platform (missing)'])
    expect(contentChecks('FORK').unreachable).toEqual(['chunks on Platform (missing)'])
  })

  it('the summary names the place that served the file on view, not the session\'s first (L-18)', async () => {
    const plat = blobPack('README, pushed to Platform\n')
    const s3 = blobPack('a file pushed to S3\n')
    const platform = manifestFor(plat.pack, 1, { createdAt: 1, documentId: 'a' })
    const external = manifestFor(s3.pack, 1, { storage: 1, chunkCount: 0, uris: ['https://files.example/forge-byo/p.pack'], createdAt: 2, documentId: 'b' })
    stubFetch({ 'https://files.example/forge-byo/p.pack': () => s3.pack })
    const repo = testRepo('fallback-l18')
    const ctx = await startFallback(mockSdk(new Map([[platform.packHash, plat.pack]])), repo, [platform, external])
    const summary = (): string =>
      deriveTrust({
        network: 'devnet',
        connection: 'trusted',
        quorum: { state: 'agreed', primary: 'q', secondary: 'n', overlap: 4 },
        tip: 'missing',
        checks: contentChecks(repo.repoId),
        configuredBackend: 'platform',
      }).summary

    // Each page reads through a reader for its view, as BrowseBoundary gives it.
    // (The rail starts each view when its route commits.)
    const visit = (route: string) => {
      beginView(repo.repoId, route)
      return ctx.reader.forView(route)
    }
    // The repo home read the README (Platform), then the viewer opened the S3 file.
    const home = visit('/repo')
    await home.readObject(plat.oid)
    expect(summary()).toMatch(/· from Platform$/)
    const file = visit('/repo/blob?path=s3')
    await file.readObject(s3.oid)
    expect(summary()).toMatch(/· from files\.example$/)
    // The home page's walk, still reading after the viewer left it, is not counted.
    await home.readObject(plat.oid)
    expect(summary()).toMatch(/· from files\.example$/)
    // A memo hit still names its place: the next visit reads nothing new.
    await visit('/repo?again').readObject(plat.oid)
    expect(summary()).toMatch(/· from Platform$/)
    // The shared reader (no view) reports nothing: only a page's own reads name places.
    await ctx.reader.readObject(s3.oid)
    expect(summary()).toMatch(/· from Platform$/)
  })

  it('reports a pack named by several manifests once', async () => {
    const plat = blobPack('kept\n')
    const ext = blobPack('gone\n')
    const platform = manifestFor(plat.pack, 1, { createdAt: 1, documentId: 'a' })
    const external = (documentId: string): PackManifest =>
      manifestFor(ext.pack, 1, { storage: 1, uris: ['https://mirror.example/p'], createdAt: 2, documentId })
    stubFetch({})
    const ctx = await startFallback(
      mockSdk(new Map([[platform.packHash, plat.pack]])),
      testRepo('fallback-dup'),
      [platform, external('b'), external('c')],
    )
    expect(ctx.unavailable).toHaveLength(1)
  })

  it('names a recorded copy that failed before another served the pack (survivability)', async () => {
    const ext = blobPack('the bucket is gone, the gateway has it\n')
    const external = manifestFor(ext.pack, 1, {
      storage: 1,
      chunkCount: 0,
      uris: ['https://bucket.example/p.pack', 'https://mirror.example/p.pack'],
    })
    const repo = testRepo('fallback-names-dead-copy')
    overrideMirrorRaceWidth(1)
    const calls = stubFetch({ 'https://mirror.example/p.pack': () => ext.pack })
    try {
      const ctx = await startFallback(mockSdk(new Map()), repo, [external])
      expect(ctx.unavailable).toEqual([])
      expect(calls).toEqual(['https://bucket.example/p.pack', 'https://mirror.example/p.pack'])
    } finally {
      overrideMirrorRaceWidth(null)
    }
    const checks = contentChecks(repo.repoId)
    expect(checks.sources).toEqual(['mirror.example'])
    expect(checks.fellBackFrom).toEqual(["bucket.example (didn't answer)"])
    // Nothing is missing: the copy is named, and no state is lowered for it.
    expect(checks.unreachable).toEqual([])
    const trust = deriveTrust({ network: 'devnet', connection: 'trusted', tip: 'missing', checks, configuredBackend: 's3' })
    expect(trust.source.detail).toBe("mirror.example. Unavailable, another copy served instead: bucket.example (didn't answer).")
    expect(trust.source.state).toBe(trust.content.state)
  })

  it('names no fallback when the first choice serves, or only another gateway lacked the CID', async () => {
    const ext = blobPack('on ipfs\n')
    // The first choice serves while the second has already failed: no fallback.
    const first = manifestFor(ext.pack, 1, { storage: 1, chunkCount: 0, uris: ['https://own.example/p.pack', 'https://dead.example/p.pack'] })
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.startsWith('https://dead.example/')) return Promise.reject(new TypeError('fetch failed'))
      await new Promise((r) => setTimeout(r, 20))
      return new Response(new Blob([ext.pack as BlobPart]), { status: 200 })
    })
    const repo = testRepo('fallback-first-choice')
    await startFallback(mockSdk(new Map()), repo, [first])
    expect(contentChecks(repo.repoId).fellBackFrom).toEqual([])
    // A default gateway lacks the CID and the next one has it: the IPFS copy is fine.
    const cidOnly = manifestFor(ext.pack, 1, { storage: 1, chunkCount: 0, uris: ['ipfs://bafkreionipfs'] })
    overrideDefaultGateways(['https://lacking.example', 'https://having.example'])
    overrideMirrorRaceWidth(1)
    try {
      stubFetch({ 'https://having.example/ipfs/bafkreionipfs': () => ext.pack })
      const gw = testRepo('fallback-other-gateway')
      await startFallback(mockSdk(new Map()), gw, [cidOnly])
      expect(contentChecks(gw.repoId).sources).toEqual(['having.example'])
      expect(contentChecks(gw.repoId).fellBackFrom).toEqual([])
    } finally {
      overrideMirrorRaceWidth(null)
    }
  })

  it('a ranged read names the copy that failed before another served it', async () => {
    const ext = blobPack('ranged\n')
    const external = manifestFor(ext.pack, 1, {
      storage: 1,
      chunkCount: 0,
      uris: ['https://bucket.example/r.pack', 'https://mirror.example/r.pack'],
    })
    const repo = testRepo('range-names-dead-copy')
    vi.stubGlobal('fetch', (url: string) =>
      url.startsWith('https://bucket.example/')
        ? Promise.resolve(new Response('', { status: 403 }))
        : Promise.resolve(new Response(new Blob([ext.pack as BlobPart]), { status: 206 })),
    )
    const got = await artifactRangeFetch(mockSdk(new Map()), repo, external)(0, ext.pack.length)
    expect(Array.from(got)).toEqual(Array.from(ext.pack))
    expect(contentChecks(repo.repoId).sources).toEqual(['mirror.example'])
    expect(contentChecks(repo.repoId).fellBackFrom).toEqual(['bucket.example (access denied)'])
  })

  it('fetches an ipfs:// pack through a gateway and verifies it', async () => {
    const ext = blobPack('pinned on ipfs\n')
    const external = manifestFor(ext.pack, 1, { storage: 1, chunkCount: 0, uris: ['ipfs://bafkreitest'] })
    const repo = testRepo('fallback-ipfs')
    overrideDefaultGateways(['https://gw-a.example', 'https://gw-b.example'])
    const [first, second] = externalFetchUrls(external.uris)
    expect(first).toBe('https://gw-a.example/ipfs/bafkreitest')
    // The first gateway is down; the second answers its liveness probe and serves the bytes.
    stubFetch({ 'https://gw-b.example/ipfs/bafkqaaa': () => new Uint8Array(), [second as string]: () => ext.pack })
    const ctx = await startFallback(mockSdk(new Map()), repo, [external])
    expect(ctx.unavailable).toEqual([])
    expect((await ctx.reader.readObject(ext.oid)).type).toBe('blob')
    expect(contentChecks(repo.repoId).sources).toEqual(['gw-b.example'])
  })

  it("tries the gateway the repo's config advertises first, even when the manifest records only a CID", async () => {
    const ext = blobPack('on my own gateway\n')
    // The manifest records only `ipfs://`: the repo's gateway comes from `config.backend.uris`
    // (the repo home notes it), so only that preference can put it ahead of the defaults.
    const external = manifestFor(ext.pack, 1, { storage: 1, chunkCount: 0, uris: ['ipfs://bafkreimine'] })
    const repo = testRepo('fallback-own-gw')
    noteRepoGateways(repo.repoId, 'config', ['https://mine.example/ipfs/'])
    overrideDefaultGateways(['https://slow.example'])
    const calls = stubFetch({
      'https://mine.example/ipfs/bafkqaaa': () => new Uint8Array(),
      'https://slow.example/ipfs/bafkqaaa': () => new Uint8Array(),
      'https://mine.example/ipfs/bafkreimine': () => ext.pack,
    })
    const ctx = await startFallback(mockSdk(new Map()), repo, [external])
    expect(ctx.unavailable).toEqual([])
    expect(contentChecks(repo.repoId).sources).toEqual(['mine.example'])
    expect(calls.filter((u) => u.endsWith('/bafkreimine'))[0]).toBe('https://mine.example/ipfs/bafkreimine')
  })

  it('skips a gateway that answered 429, but never one that only threw (a CORS-less 403/404)', async () => {
    const ext = blobPack('served by the dedicated gateway\n')
    const external = manifestFor(ext.pack, 1, { storage: 1, chunkCount: 0, uris: ['ipfs://bafkreided'] })
    const repo = testRepo('fallback-dedicated')
    overrideDefaultGateways(['https://retired.example', 'https://dedicated.example'])
    const calls: string[] = []
    vi.stubGlobal('fetch', (url: string) => {
      calls.push(url)
      if (url.startsWith('https://retired.example/')) return Promise.resolve(new Response('', { status: 429 }))
      // A dedicated gateway refuses the probe CID without CORS headers: the browser throws.
      if (url.endsWith('/bafkqaaa')) return Promise.reject(new TypeError('Failed to fetch'))
      return Promise.resolve(new Response(new Blob([ext.pack as BlobPart]), { status: 200 }))
    })
    const ctx = await startFallback(mockSdk(new Map()), repo, [external])
    expect(ctx.unavailable).toEqual([])
    expect(contentChecks(repo.repoId).sources).toEqual(['dedicated.example'])
    expect(calls).not.toContain('https://retired.example/ipfs/bafkreided')
  })

  it('names a 429 gateway when no gateway works, and still tries it once when all look down', async () => {
    const ext = blobPack('nobody can serve this\n')
    const external = manifestFor(ext.pack, 1, { storage: 1, chunkCount: 0, uris: ['ipfs://bafkreigone'] })
    overrideDefaultGateways(['https://retired.example', 'https://broken.example'])
    const calls: string[] = []
    vi.stubGlobal('fetch', (url: string) => {
      calls.push(url)
      return Promise.resolve(new Response('', { status: url.includes('retired.example') ? 429 : 504 }))
    })
    const err = await startFallback(mockSdk(new Map()), testRepo('fallback-no-gw'), [external]).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(StorageUnreachableError)
    const places = describeUnavailable((err as StorageUnreachableError).packs, readGateways())
    expect(places.join(' | ')).toMatch(/ipfs gateway retired\.example \(/)
    // Every URL looked down: each still got one real attempt rather than none.
    expect(calls).toContain('https://retired.example/ipfs/bafkreigone')
  })

  it('treats a mirror serving the wrong bytes as unavailable, not as content', async () => {
    const plat = blobPack('real\n')
    const ext = blobPack('expected\n')
    const platform = manifestFor(plat.pack, 1, { createdAt: 1, documentId: 'a' })
    const external = manifestFor(ext.pack, 1, { storage: 1, uris: ['https://mirror.example/p'], createdAt: 2, documentId: 'b' })
    const repo = testRepo('fallback-liar')
    // Same length as the real pack, different bytes: only the sha256 check can catch it.
    stubFetch({ 'https://mirror.example/p': () => blobPack('forgery!\n').pack })
    const ctx = await startFallback(mockSdk(new Map([[platform.packHash, plat.pack]])), repo, [platform, external])
    expect(ctx.unavailable?.[0]?.reason).toMatch(/sha256/)
    expect(ctx.unavailable?.[0]?.corrupt).toBe(true)
    expect(contentChecks(repo.repoId).corruptMirrorPacks).toEqual([external.packHash])
    await expect(ctx.reader.readObject(ext.oid)).rejects.toThrow(/could not be fetched/)
  })

  it('still fails loudly when an on-chain pack cannot be read', async () => {
    const plat = blobPack('on-chain\n')
    const platform = manifestFor(plat.pack, 1)
    const repo = testRepo('fallback-platform-missing')
    // The chunk documents are absent: platform storage must not be skipped.
    await expect(startFallback(mockSdk(new Map()), repo, [platform])).rejects.toThrow(/missing chunk/)
    // Nor a ranged read of it: no external copy is recorded, so the chunk error stands.
    const range = artifactRangeFetch(mockSdk(new Map()), testRepo('range-platform-missing'), platform)(0, plat.pack.length)
    await expect(range).rejects.toThrow(/missing chunk/)
    await expect(range).rejects.not.toBeInstanceOf(PackUnavailableError)
  })

  it('reads an on-chain pack from its external copy when its chunks cannot be, naming the chunks', async () => {
    const both = blobPack('pushed to platform and a bucket\n')
    const hash = bytesToHex(sha256(both.pack))
    // A push to ['platform', 's3']: storage 0, the bucket's URL (and the chunks' own locator,
    // which is not an external copy) recorded alongside.
    const manifest = manifestFor(both.pack, 1, {
      uris: [`platform://CORE/REPO/owner/${hash}`, 'https://bucket.example/p.pack'],
    })
    const calls = stubFetch({ 'https://bucket.example/p.pack': () => both.pack })
    const expectFellBack = (repo: RepoRef, why: string): void => {
      const checks = contentChecks(repo.repoId)
      expect(checks.sources).toEqual(['bucket.example'])
      expect(checks.fellBackFrom).toEqual([`chunks on Platform (${why})`])
      expect(checks.unreachable).toEqual([])
      const trust = deriveTrust({ network: 'devnet', connection: 'trusted', tip: 'missing', checks, configuredBackend: 'platform' })
      expect(trust.source.detail).toBe(`bucket.example. Unavailable, another copy served instead: chunks on Platform (${why}).`)
      expect(trust.source.state).toBe(trust.content.state)
    }

    // The whole-pack load (the in-browser clone): the chunk documents are absent.
    const cloned = testRepo('fallback-chunks-to-bucket')
    const ctx = await startFallback(mockSdk(new Map()), cloned, [manifest])
    expect(ctx.unavailable).toEqual([])
    expect((await ctx.reader.readObject(both.oid)).type).toBe('blob')
    expectFellBack(cloned, 'missing')

    // A ranged read (the indexed browse): the chunk query itself fails.
    const failing = { documents: { query: () => Promise.reject(new Error('node unreachable')) } } as unknown as EvoSDK
    const ranged = testRepo('range-chunks-to-bucket')
    const got = await artifactRangeFetch(failing, ranged, manifest)(5, 20)
    expect(Array.from(got)).toEqual(Array.from(both.pack.subarray(5, 20)))
    expectFellBack(ranged, "didn't answer")
    expect(calls.every((u) => u === 'https://bucket.example/p.pack')).toBe(true)
  })

  it("tries a copy's external copies before the next copy's chunks", async () => {
    const both = blobPack('two writers hold it\n')
    // Copy 0: its chunks missing, its bucket down. Copy 1 (another writer's): readable chunks.
    const first = manifestFor(both.pack, 1, { uris: ['https://bucket.example/p.pack'], documentId: 'c0', uploader: 'gone' })
    const second = manifestFor(both.pack, 1, { documentId: 'c1', uploader: 'owner' })
    const manifest = { ...first, copies: [first, second] }
    const calls = stubFetch({})
    const sdk = mockSdk(new Map([[first.packHash, both.pack]]))
    // The mock serves chunks by pack hash alone: copy 0's reads fail as a missing uploader's would.
    const byUploader = {
      documents: {
        query: (q: { where?: readonly (readonly unknown[])[] }) =>
          (q.where ?? []).some((w) => w[0] === '$ownerId' && w[2] === 'gone') ? Promise.resolve(new Map()) : sdk.documents.query(q as never),
      },
    } as unknown as EvoSDK
    const repo = testRepo('copies-chunks-then-bucket')
    const got = await artifactRangeFetch(byUploader, repo, manifest)(0, both.pack.length)
    expect(Array.from(got)).toEqual(Array.from(both.pack))
    expect(calls).toEqual(['https://bucket.example/p.pack'])
    expect(contentChecks(repo.repoId).sources).toEqual(['platform'])
  })

  it('names Platform and every host tried when neither the chunks nor an external copy serves', async () => {
    const both = blobPack('nowhere to be found\n')
    const manifest = manifestFor(both.pack, 1, { uris: ['https://bucket.example/p.pack'] })
    stubFetch({})
    const whole = startFallback(mockSdk(new Map()), testRepo('fallback-chunks-and-bucket'), [manifest])
    await expect(whole).rejects.toBeInstanceOf(PackUnavailableError)
    await expect(whole).rejects.toMatchObject({ hosts: ['platform', 'bucket.example'] })
    const repo = testRepo('range-chunks-and-bucket')
    const range = artifactRangeFetch(mockSdk(new Map()), repo, manifest)(0, both.pack.length)
    await expect(range).rejects.toMatchObject({ hosts: ['platform', 'bucket.example'] })
    expect(contentChecks(repo.repoId).unreachable).toEqual(['chunks on Platform (missing)', "bucket.example (didn't answer)"])
    expect(contentChecks(repo.repoId).fellBackFrom).toEqual([])
  })

  it('fails with the reasons when no live pack at all could be fetched', async () => {
    const ext = blobPack('x\n')
    const external = manifestFor(ext.pack, 1, { storage: 1, uris: ['https://mirror.example/p'] })
    stubFetch({})
    await expect(
      startFallback(mockSdk(new Map()), testRepo('fallback-none'), [external]),
    ).rejects.toThrow(/none of this repo's 1 live packs could be fetched/)
  })

  it('never hits one origin with more than 4 requests at once', async () => {
    const packs = Array.from({ length: 10 }, (_, i) => blobPack(`pack ${i}\n`))
    const manifests = packs.map((p, i) =>
      manifestFor(p.pack, 1, { storage: 1, uris: [`https://one.example/p${i}`], createdAt: i, documentId: `d${i}` }),
    )
    let active = 0
    let peak = 0
    vi.stubGlobal('fetch', async (url: string) => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 5))
      active -= 1
      const i = Number(url.slice(url.lastIndexOf('p') + 1))
      return new Response(new Blob([packs[i]?.pack as BlobPart]), { status: 200 })
    })
    const ctx = await startFallback(mockSdk(new Map()), testRepo('fallback-origin'), manifests)
    expect(ctx.unavailable).toEqual([])
    expect(peak).toBeLessThanOrEqual(4)
  })

  it('retries a timed-out mirror once before calling the pack unavailable', async () => {
    const ext = blobPack('slow once\n')
    const external = manifestFor(ext.pack, 1, { storage: 1, uris: ['https://slow.example/p'] })
    let calls = 0
    vi.useFakeTimers()
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
      calls += 1
      if (calls === 1) {
        // Never answers; the 15 s deadline aborts it.
        return new Promise((_, reject) =>
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        )
      }
      return Promise.resolve(new Response(new Blob([ext.pack as BlobPart]), { status: 200 }))
    })
    const run = startFallback(mockSdk(new Map()), testRepo('fallback-retry'), [external])
    await vi.advanceTimersByTimeAsync(16_000)
    vi.useRealTimers()
    const ctx = await run
    expect(calls).toBe(2)
    expect(ctx.unavailable).toEqual([])
  })

  it('remembers a dead mirror for the session instead of asking it again', async () => {
    const plat = blobPack('base\n')
    const platform = manifestFor(plat.pack, 1, { createdAt: 0, documentId: 'a' })
    const dead = (i: number): PackManifest => {
      const p = blobPack(`gone ${i}\n`)
      return manifestFor(p.pack, 1, { storage: 1, uris: ['https://mirror.example/p'], createdAt: i + 1, documentId: `x${i}` })
    }
    // The host answers, with an error: dead for the session.
    const calls: string[] = []
    vi.stubGlobal('fetch', (url: string) => {
      calls.push(url)
      return Promise.resolve(new Response('gone', { status: 404 }))
    })
    const sdk = mockSdk(new Map([[platform.packHash, plat.pack]]))
    await startFallback(sdk, testRepo('fallback-dead'), [platform, dead(1)])
    await startFallback(sdk, testRepo('fallback-dead-2'), [platform, dead(2)])
    expect(calls).toEqual(['https://mirror.example/p'])
  })

  it('never marks a mirror dead when nothing answered: it is asked again once back online (M1, L-10)', async () => {
    const plat = blobPack('base\n')
    const platform = manifestFor(plat.pack, 1, { createdAt: 0, documentId: 'a' })
    const ext = (i: number): PackManifest => {
      const p = blobPack(`later ${i}\n`)
      return manifestFor(p.pack, 1, { storage: 1, uris: ['https://mirror.example/q'], createdAt: i + 1, documentId: `y${i}` })
    }
    // Offline or refused: a network error, not an answer.
    const calls = stubFetch({})
    const sdk = mockSdk(new Map([[platform.packHash, plat.pack]]))
    await startFallback(sdk, testRepo('fallback-net-1'), [platform, ext(1)])
    await startFallback(sdk, testRepo('fallback-net-2'), [platform, ext(2)])
    expect(calls).toEqual(['https://mirror.example/q', 'https://mirror.example/q'])
  })

  it('cancels external downloads when an on-chain pack fails', async () => {
    const plat = blobPack('on-chain\n')
    const ext = blobPack('big external\n')
    const platform = manifestFor(plat.pack, 1, { createdAt: 0, documentId: 'a' })
    const external = manifestFor(ext.pack, 1, { storage: 1, uris: ['https://slow.example/big'], createdAt: 1, documentId: 'b' })
    let aborted = false
    vi.stubGlobal(
      'fetch',
      (_url: string, init: RequestInit) =>
        new Promise((_, reject) =>
          init.signal?.addEventListener('abort', () => {
            aborted = true
            reject(new DOMException('aborted', 'AbortError'))
          }),
        ),
    )
    await expect(
      startFallback(mockSdk(new Map()), testRepo('fallback-cancel'), [platform, external]),
    ).rejects.toThrow(/missing chunk/)
    expect(aborted).toBe(true)
  })

  it('cancels at once when an on-chain pack fails while another is still downloading, and fails with that pack', async () => {
    const missing = manifestFor(blobPack('gone\n').pack, 1, { createdAt: 0, documentId: 'a' })
    const slow = blobPack('slow on-chain\n')
    const stalled = manifestFor(slow.pack, 1, { createdAt: 1, documentId: 'b' })
    const external = manifestFor(blobPack('external\n').pack, 1, { storage: 1, uris: ['https://slow.example/x'], createdAt: 2, documentId: 'c' })
    let release: () => void = () => undefined
    const served = mockSdk(new Map([[stalled.packHash, slow.pack]]))
    const sdk = {
      documents: {
        query: (q: { where?: readonly (readonly unknown[])[] }) => {
          const hash = bytesToHex(base58Decode(String((q.where ?? []).find((w) => w[0] === 'packHash')?.[2] ?? '')))
          const answer = (served as unknown as { documents: { query: (q: unknown) => Promise<unknown> } }).documents.query(q)
          return hash === stalled.packHash ? new Promise((r) => (release = () => r(answer))) : answer
        },
      },
    } as unknown as EvoSDK
    let aborted = false
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise((_, reject) => init.signal?.addEventListener('abort', () => ((aborted = true), reject(new DOMException('aborted', 'AbortError'))))))
    const run = startFallback(sdk, testRepo('fallback-cancel-stalled'), [missing, stalled, external])
    run.catch(() => undefined)
    await vi.waitFor(() => expect(aborted).toBe(true))
    release()
    await expect(run).rejects.toThrow(/missing chunk/)
  })

  it('reports download progress that never goes back', async () => {
    const packs = [blobPack('one\n'), blobPack('two\n'), blobPack('three\n')]
    const manifests = packs.map((p, i) => manifestFor(p.pack, 1, { createdAt: i, documentId: `p${i}` }))
    const seen: number[] = []
    await startFallback(mockSdk(new Map(manifests.map((m, i) => [m.packHash, (packs[i] as { pack: Uint8Array }).pack]))), testRepo('fallback-progress'), manifests, (p) => {
      if (p.phase === 'download') seen.push(p.bytesFetched)
    })
    expect(seen.length).toBeGreaterThan(0)
    expect(seen).toEqual([...seen].sort((a, b) => a - b))
    expect(seen[seen.length - 1]).toBe(manifests.reduce((a, m) => a + m.sizeBytes, 0))
  })

  it("names the skipped pack when a thin pack's REF_DELTA base was in it", async () => {
    // Pack A (external, unreachable) holds the base blob; pack B (platform) holds a REF_DELTA
    // onto it — the shape an imported thin pack can have.
    const base = new TextEncoder().encode('the quick brown fox jumps over the lazy dog\n')
    const target = new TextEncoder().encode('the quick brown fox jumps over the lazy cat\n')
    const baseOid = gitOidHex('blob', base)
    const packA = packFrame(concat(objHeader(T_BLOB, base.length), zlibSync(base)))
    const delta = copyInsertDelta(base.length, target.length, 40, new TextEncoder().encode('cat\n'))
    const packB = packFrame(concat(objHeader(T_REF_DELTA, delta.length), hexToBytes(baseOid), zlibSync(delta)))
    const a = manifestFor(packA, 1, { storage: 1, uris: ['https://mirror.example/a'], createdAt: 0, documentId: 'a' })
    const b = manifestFor(packB, 1, { createdAt: 1, documentId: 'b' })
    stubFetch({})
    await expect(
      startFallback(mockSdk(new Map([[b.packHash, packB]])), testRepo('fallback-thin'), [a, b]),
    ).rejects.toThrow(new RegExp(`${a.packHash.slice(0, 12)}.*mirror\\.example`))
  })

  it('expires a partial clone so a later view retries the mirrors', async () => {
    vi.useFakeTimers()
    const plat = blobPack('kept\n')
    const platform = manifestFor(plat.pack, 1, { createdAt: 0, documentId: 'a' })
    const ext = blobPack('later\n')
    const external = manifestFor(ext.pack, 1, { storage: 1, uris: ['https://flaky.example/p'], createdAt: 1, documentId: 'b' })
    const repo = testRepo('fallback-expiry')
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('nope', { status: 503 })))
    // Platform chunk reads are gathered for one timer turn (`queueChunkSeqs`): let the fake clock
    // run that turn, a millisecond at a time, until the clone is built.
    let built = false
    const cloning = startFallback(mockSdk(new Map([[platform.packHash, plat.pack]])), repo, [platform, external]).finally(() => {
      built = true
    })
    while (!built) await vi.advanceTimersByTimeAsync(1)
    await cloning
    expect(cachedFallback(repo.repoId, [platform, external])).not.toBeNull()
    await vi.advanceTimersByTimeAsync(61_000)
    expect(cachedFallback(repo.repoId, [platform, external])).toBeNull()
  })
})
