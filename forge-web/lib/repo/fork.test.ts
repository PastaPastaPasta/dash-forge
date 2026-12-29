/**
 * The fork plan, ported from forge-core `fork.rs` with the same test cases as its Rust tests:
 * a Platform pack is referenced by the parent's chunk locator (not re-uploaded), an external
 * pack keeps the parent's URIs, one manifest per pack with every copy (members first), and
 * refs are copied once without moving the fork's own.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ForgeIds } from '../deployments'
import type { RefState } from '../rules'

/** What the sync wrote, in order: manifests by pack hash, then the ref update. */
const written: unknown[] = []
vi.mock('./push', async (orig) => ({
  ...(await orig<typeof import('./push')>()),
  writePackManifest: vi.fn(async (_sdk: unknown, _auth: unknown, _repo: unknown, m: { packHash: string }, intent: string) => {
    written.push({ manifest: m.packHash, intent })
    return { documentId: 'm' }
  }),
  writeRefUpdate: vi.fn(async (_sdk: unknown, _auth: unknown, _repo: unknown, input: unknown, options: unknown) => {
    written.push({ ref: input, options })
    return { documentId: 'r', documentType: 'refUpdate' }
  }),
}))

/** The signer's repo of that name, and where its default branch points. */
const own = { doc: null as null | Record<string, unknown>, tip: null as string | null }
vi.mock('../sdk', async (orig) => ({
  ...(await orig<typeof import('../sdk')>()),
  queryDocumentsWithProof: vi.fn(async () => ({ documents: own.doc === null ? [] : [own.doc] })),
}))
vi.mock('./config', async (orig) => ({
  ...(await orig<typeof import('./config')>()),
  readConfigBundle: vi.fn(async () => ({ config: { defaultBranch: 'main' }, history: [] })),
}))
vi.mock('./refs', async (orig) => ({
  ...(await orig<typeof import('./refs')>()),
  resolveRefByHash: vi.fn(async () => (own.tip === null ? null : { refName: 'refs/heads/main', state: { state: 'resolved', oid: own.tip } })),
}))

const { checkFork, defaultBranchLast, forkManifest, forkableRef, heldOnPlatform, planManifests, planRefs, planSyncManifests, recordedPacks, syncFork, withOwnCopy } = await import('./fork')
type ForkCopy = import('./fork').ForkCopy

const FORGE: ForgeIds = { core: 'CORE', collab: 'COLLAB', community: 'COLLAB', group: 'G' }
const PARENT = 'A2KL77ngVM1ft1t1em2XKt1rWCBZANdAJMyfWrDGCcd1'
const UPLOADER = 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr'

function manifest(id: string, hash: number, storage: 0 | 1, at: number, uris: string[], extra: Partial<ForkCopy> = {}): ForkCopy {
  return {
    documentId: id,
    createdAt: at,
    uploader: UPLOADER,
    ownerRole: 'maintainer',
    packHash: hash.toString(16).padStart(2, '0').repeat(32),
    kind: 0,
    sizeBytes: 10,
    objectCount: 3,
    storage,
    uris,
    supersedes: [],
    ...extra,
  }
}

describe('fork_manifest', () => {
  it("references a Platform pack by the parent's chunk locator, not re-uploaded", () => {
    const f = forkManifest(FORGE, PARENT, [manifest('a', 1, 0, 1, [])])
    expect(f).not.toBeNull()
    expect([f?.storage, f?.chunkCount]).toEqual([1, 0])
    expect(f?.uris).toEqual([`platform://CORE/${PARENT}/${UPLOADER}/${'01'.repeat(32)}`])
    expect(f?.packHash).toBe('01'.repeat(32))
    expect([f?.kind, f?.sizeBytes, f?.objectCount]).toEqual([0, 10, 3])
  })

  it("keeps an external pack's URIs, and names nothing when there is nothing to name", () => {
    const f = forkManifest(FORGE, PARENT, [manifest('a', 2, 1, 1, ['https://x/p.pack', 'ipfs://bafy', 's3://b/p.pack'])])
    expect(f?.storage).toBe(1)
    expect(f?.uris).toEqual(['https://x/p.pack', 'ipfs://bafy', 's3://b/p.pack'])
    expect(forkManifest(FORGE, PARENT, [manifest('b', 3, 1, 1, [])])).toBeNull()
    expect(forkManifest(FORGE, PARENT, [])).toBeNull()
  })

  it('drops s3:// first when the list is too long, then trims to 8 URIs of at most 300 bytes', () => {
    const https = Array.from({ length: 7 }, (_, i) => `https://m${i}/p`)
    const f = forkManifest(FORGE, PARENT, [manifest('a', 4, 1, 1, ['s3://b/1', ...https, 's3://b/2', `https://long/${'x'.repeat(300)}`])])
    expect(f?.uris).toEqual(https)
    const fits = forkManifest(FORGE, PARENT, [manifest('a', 4, 1, 1, ['s3://b/1', 'https://y'])])
    expect(fits?.uris).toEqual(['s3://b/1', 'https://y'])
  })
})

describe('plan_manifests', () => {
  it('writes one manifest per pack with every copy, members first; skips locators and packs the fork has', () => {
    const stranger = '7Ej2YTftCL23mVwvhviak8ZJMmpqcsVj7CU5KPxzyy4h'
    const all = [
      // A former member's early, chunkless copy of pack 1 ...
      manifest('hostile', 1, 0, 1, [], { uploader: stranger, ownerRole: null }),
      // ... and the maintainer's later one.
      manifest('plat', 1, 0, 5, ['https://x/p1']),
      manifest('other', 2, 1, 2, ['https://y']),
      manifest('had', 3, 0, 3, []),
      manifest('locator', 4, 0, 1, [], { kind: 1 }),
    ]
    const plan = planManifests(all, new Set(['03'.repeat(32)]))
    expect(plan.map((g) => g.map((m) => m.documentId))).toEqual([['plat', 'hostile'], ['other']])
    const f = forkManifest(FORGE, PARENT, plan[0] ?? [])
    const h = '01'.repeat(32)
    expect(f?.uris).toEqual([`platform://CORE/${PARENT}/${UPLOADER}/${h}`, `platform://CORE/${PARENT}/${stranger}/${h}`, 'https://x/p1'])
  })
})

describe('plan_refs', () => {
  const r = (oid: string): RefState => ({ state: 'resolved', oid, author: 'a', createdAt: 1 })
  const ref = (refName: string, state: RefState) => ({ refName, state })

  it("copies refs once and leaves the fork's own alone", () => {
    const parent = [
      ref('refs/heads/main', r('aa')),
      ref('refs/heads/dev', r('bb')),
      ref('refs/heads/new', r('cc')),
      ref('refs/heads/gone', { state: 'unborn' }),
    ]
    // A resumed fork: main copied, dev since moved by the fork's owner.
    const fork = [ref('refs/heads/main', r('aa')), ref('refs/heads/dev', r('dd'))]
    expect(planRefs(parent, fork)).toEqual([{ refName: 'refs/heads/new', oid: 'cc' }])
    expect(planRefs(parent, [])).toHaveLength(3)
  })

  it("copies branches and tags only, never a mirror's PR heads (QW3-009)", () => {
    const parent = [
      ref('refs/heads/master', r('aa')),
      ref('refs/tags/v1', r('bb')),
      ref('refs/mirror/pull/12/head', r('cc')),
      ref('refs/notes/commits', r('dd')),
    ]
    expect(planRefs(parent, []).map((x) => x.refName)).toEqual(['refs/heads/master', 'refs/tags/v1'])
    expect(forkableRef('refs/mirror/pull/1/head')).toBe(false)
    expect(forkableRef('refs/heads/mirror/pull/1')).toBe(true)
  })

  it('copies the default branch alone when asked (QW3-010)', () => {
    const parent = [ref('refs/heads/develop', r('aa')), ref('refs/heads/master', r('bb')), ref('refs/tags/v1', r('cc'))]
    expect(planRefs(parent, [], 'develop')).toEqual([{ refName: 'refs/heads/develop', oid: 'aa' }])
    // A resumed fork that already has it copies nothing more.
    expect(planRefs(parent, [ref('refs/heads/develop', r('aa'))], 'develop')).toEqual([])
    // A parent without that branch: nothing (the dialog says so).
    expect(planRefs(parent, [], 'main')).toEqual([])
  })

  it('copies a diverged ref at its provisional tip', () => {
    const diverged: RefState = {
      state: 'diverged',
      heads: [
        { oid: 'ee', author: 'a', createdAt: 2, id: 'x' },
        { oid: 'ff', author: 'b', createdAt: 1, id: 'y' },
      ],
    }
    expect(planRefs([ref('refs/heads/race', diverged)], [])).toEqual([{ refName: 'refs/heads/race', oid: 'ee' }])
  })
})

describe('sync fork (P1-4)', () => {
  beforeEach(() => {
    written.length = 0
  })
  const parentRepo = { forge: FORGE, repoId: PARENT, ownerId: UPLOADER, name: 'proj', visibility: 'public' } as const
  const forkRepo = { forge: FORGE, repoId: 'FORK', ownerId: 'ME', name: 'proj', visibility: 'public' } as const

  it("records only the parent's packs the fork lacks, whoever recorded the fork's", () => {
    const parent = [manifest('old', 1, 0, 1, []), manifest('new', 2, 0, 5, []), manifest('ext', 3, 1, 6, [])]
    // The fork records pack 1 (copied at fork time by a writer, not the syncer), and pack 2 by a
    // former writer, whose copy is not relied on.
    const fork = [
      manifest('f1', 1, 1, 2, ['platform://x'], { uploader: 'SOMEONE', ownerRole: 'writer' }),
      manifest('f2', 2, 1, 3, ['https://down.example/p2'], { uploader: 'GONE', ownerRole: null }),
      manifest('loc', 9, 0, 3, [], { kind: 1 }),
    ]
    expect([...recordedPacks(fork as never)]).toEqual(['01'.repeat(32)])
    const plan = planSyncManifests(parentRepo as never, parent as never, fork as never)
    expect(plan.manifests.map((m) => m.packHash)).toEqual(['02'.repeat(32)])
    expect(plan.unreferenceable).toEqual(['03'.repeat(32)])
  })

  it('writes the manifests, then one ref update naming the old tip', async () => {
    const A = 'a'.repeat(40)
    const B = 'b'.repeat(40)
    const plan = planSyncManifests(parentRepo as never, [manifest('new', 2, 0, 5, [])] as never, [])
    const progress: string[] = []
    await syncFork({} as never, {} as never, forkRepo as never, { refName: 'refs/heads/main', forkTip: A, parentTip: B, plan, intent: 'i' }, (d, t) => progress.push(`${d}/${t}`))
    expect(written).toEqual([
      { manifest: '02'.repeat(32), intent: `i:manifest:${'02'.repeat(32)}` },
      { ref: { refName: 'refs/heads/main', newOid: B, prevOid: A }, options: { intent: `i:ref:${B}` } },
    ])
    expect(progress).toEqual(['1/2', '2/2'])
  })

  it('creates a missing branch with no previous tip', async () => {
    const B = 'b'.repeat(40)
    await syncFork({} as never, {} as never, forkRepo as never, { refName: 'refs/heads/main', forkTip: null, parentTip: B, plan: { manifests: [], unreferenceable: [], onPlatform: new Set() }, intent: 'i' })
    expect(written).toEqual([{ ref: { refName: 'refs/heads/main', newOid: B }, options: { intent: `i:ref:${B}` } }])
  })

  it("records the forker's copy first when one is made; never copies a pack the parent holds on Platform", async () => {
    const plan = planSyncManifests(
      parentRepo as never,
      [manifest('a', 2, 0, 5, []), manifest('b', 3, 1, 6, ['https://parent.example/p3']), manifest('c', 4, 1, 7, ['https://parent.example/p4'])] as never,
      [],
    )
    const copy = vi.fn(async (hash: string) => [`https://mine.example/p${hash.slice(1, 2)}`])
    const seen: unknown[] = []
    const push = await import('./push')
    vi.mocked(push.writePackManifest).mockImplementation(async (_s, _a, _r, m) => {
      seen.push(m.uris)
      return { documentId: 'm' } as never
    })
    await syncFork({} as never, {} as never, forkRepo as never, { refName: 'refs/heads/main', forkTip: null, parentTip: 'b'.repeat(40), plan, intent: 'i', copy })
    expect(copy.mock.calls.map((c) => c[0])).toEqual(['03'.repeat(32), '04'.repeat(32)])
    expect(seen).toEqual([
      [`platform://CORE/${PARENT}/${UPLOADER}/${'02'.repeat(32)}`],
      ['https://mine.example/p3', 'https://parent.example/p3'],
      ['https://mine.example/p4', 'https://parent.example/p4'],
    ])
  })

  it('copies an external-only pack whose URIs carry a stale platform:// locator: the storage fact decides', async () => {
    const plan = planSyncManifests(
      parentRepo as never,
      [manifest('a', 2, 0, 5, []), manifest('s', 3, 1, 6, ['platform://OLD/x/y/z', 'https://parent.example/p3'])] as never,
      [],
    )
    expect([...plan.onPlatform]).toEqual(['02'.repeat(32)])
    expect(heldOnPlatform([manifest('s', 3, 1, 6, ['platform://OLD/x/y/z'])])).toBe(false)
    const copy = vi.fn(async (_hash: string) => ['https://mine.example/p3'])
    await syncFork({} as never, {} as never, forkRepo as never, { refName: 'refs/heads/main', forkTip: null, parentTip: 'b'.repeat(40), plan, intent: 'i', copy })
    expect(copy.mock.calls.map((c) => c[0])).toEqual(['03'.repeat(32)])
  })

  it('makes every copy before writing anything, and writes nothing when one fails', async () => {
    const plan = planSyncManifests(parentRepo as never, [manifest('b', 3, 1, 6, ['https://parent.example/p3']), manifest('c', 4, 1, 7, ['https://parent.example/p4'])] as never, [])
    const copy = vi.fn(async (hash: string) => {
      if (hash === '04'.repeat(32)) throw new Error('could not be copied')
      return ['https://mine.example/p3']
    })
    await expect(syncFork({} as never, {} as never, forkRepo as never, { refName: 'refs/heads/main', forkTip: null, parentTip: 'b'.repeat(40), plan, intent: 'i', copy })).rejects.toThrow(
      'could not be copied',
    )
    expect(copy).toHaveBeenCalledTimes(2)
    expect(written).toEqual([])
  })

  it('writes nothing when a pack has no copy a fork could name', async () => {
    await expect(
      syncFork({} as never, {} as never, forkRepo as never, { refName: 'refs/heads/main', forkTip: null, parentTip: 'b'.repeat(40), plan: { manifests: [], unreferenceable: ['03'], onPlatform: new Set() }, intent: 'i' }),
    ).rejects.toThrow(/no copy a fork can reference/)
    expect(written).toEqual([])
  })
})

describe('a fork\'s own copy', () => {
  const base = { packHash: '01'.repeat(32), kind: 0, sizeBytes: 10, objectCount: 3, chunkCount: 0, storage: 1, supersedes: [] } as const

  it("puts the forker's URIs first, then the parent's while they fit", () => {
    const parent = Array.from({ length: 8 }, (_, i) => `https://parent.example/${i}`)
    const out = withOwnCopy({ ...base, uris: ['platform://CORE/p/u/h', ...parent.slice(0, 7)] }, ['https://mine.example/x', 's3://bucket/x'])
    expect(out.uris).toEqual(['https://mine.example/x', 's3://bucket/x', 'platform://CORE/p/u/h', ...parent.slice(0, 5)])
    expect(out.storage).toBe(1)
    expect(out.chunkCount).toBe(0)
  })

  it("drops the parent's private s3:// locators before cutting the tail, never the forker's own", () => {
    const parent = Array.from({ length: 8 }, (_, i) => `https://parent.example/${i}`)
    const out = withOwnCopy({ ...base, uris: ['s3://their-bucket/a', 'https://mine.example/x', ...parent] }, ['https://mine.example/x', 's3://my-bucket/x'])
    expect(out.uris).toEqual(['https://mine.example/x', 's3://my-bucket/x', ...parent.slice(0, 6)])
    const fits = withOwnCopy({ ...base, uris: ['s3://their-bucket/a', 'https://parent.example/0'] }, ['https://mine.example/x'])
    expect(fits.uris).toEqual(['https://mine.example/x', 's3://their-bucket/a', 'https://parent.example/0'])
  })

  it('drops a duplicate address and refuses an own address nobody else can read', () => {
    expect(withOwnCopy({ ...base, uris: ['ipfs://bafyx'] }, ['ipfs://bafyx']).uris).toEqual(['ipfs://bafyx'])
    expect(() => withOwnCopy({ ...base, uris: [] }, ['http://192.168.1.2/x'])).toThrow(/only public https/)
  })
})

describe('defaultBranchLast', () => {
  it('copies the default branch after everything else: a fork that has it is finished', () => {
    const refs = ['refs/heads/a', 'refs/heads/main', 'refs/heads/z', 'refs/tags/main'].map((refName) => ({ refName }))
    expect(defaultBranchLast(refs, 'main').map((r) => r.refName)).toEqual(['refs/heads/a', 'refs/heads/z', 'refs/tags/main', 'refs/heads/main'])
    expect(defaultBranchLast([], 'main')).toEqual([])
  })
})

describe('checkFork', () => {
  const parent = { forge: FORGE, repoId: PARENT, ownerId: 'P', name: 'proj', visibility: 'public' } as const
  const check = () => checkFork({} as never, parent, 'me', 'Proj')
  const doc = (forkOf: string) => ({ $id: 'F', $ownerId: 'me', name: 'proj', forkOf })

  it('tells a fork that is ready from one that was interrupted before its refs', async () => {
    own.doc = doc(PARENT)
    own.tip = 'a'.repeat(40)
    expect(await check()).toEqual({ kind: 'ready', repoId: 'F' })
    own.tip = null
    expect(await check()).toEqual({ kind: 'resume', repoId: 'F' })
  })

  it('leaves a free name and an unrelated repo as they were', async () => {
    own.tip = 'a'.repeat(40)
    own.doc = null
    expect(await check()).toEqual({ kind: 'free' })
    own.doc = doc(UPLOADER)
    expect(await check()).toEqual({ kind: 'taken' })
  })
})
