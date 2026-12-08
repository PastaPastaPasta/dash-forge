import type { EvoSDK } from '@dashevo/evo-sdk'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { MAGIC } from '../private/pack'
import { PACK_VERSION } from '../private/keys'
import type { RepoRef } from '../repo'
import type { RefNow } from '../repo/ref-admin'
import type { WriteAuth } from '../sdk'
import type { FileCommit } from './file-commit'
import {
  CommitStepError,
  CommitStopped,
  commitRunKey,
  runFileCommit,
  runKeyedFileCommit,
  type CommitRunDeps,
  type CommitStepEvent,
  type FileCommitRun,
  type FileCommitRuns,
} from './commit-runner'

const calls: string[] = []
const fail = new Set<string>()
const manifestHashes: string[] = []
const manifestIntents: string[] = []

vi.mock('../repo/push', () => ({
  writePackManifest: vi.fn(async (_s: unknown, _a: unknown, r: { repoId: string }, input: { packHash: string }, intent?: string) => {
    calls.push(`manifest:${r.repoId}`)
    manifestHashes.push(input.packHash)
    if (intent) manifestIntents.push(intent)
    if (fail.has('manifest')) throw new Error('manifest rejected')
    return { documentId: 'M1', confirmed: true, cost: { credits: 0, dash: 0 }, actualCredits: null }
  }),
  writeRefUpdate: vi.fn(async (_s: unknown, _a: unknown, r: { repoId: string }, input: { refName: string; newOid: string; prevOid?: string }) => {
    calls.push(`ref:${r.repoId}:${input.refName}:${input.prevOid ?? 'none'}->${input.newOid}`)
    if (fail.has('ref')) throw new Error('ref rejected')
    return { documentId: 'R1', confirmed: true, cost: { credits: 0, dash: 0 }, actualCredits: null, documentType: 'refUpdate' }
  }),
  repoContentWritten: vi.fn((r: { repoId: string }, moved?: { refName: string; newOid: string }) => {
    calls.push(`notified:${r.repoId}:${moved?.refName ?? ''}:${moved?.newOid ?? ''}`)
  }),
}))

vi.mock('../repo/members-branches', () => ({
  isListedMembersRef: vi.fn(() => false),
}))

vi.mock('../repo/private-writes', async (orig) => ({
  ...(await orig<typeof import('../repo/private-writes')>()),
  forgetSealedArtifact: vi.fn(async () => {
    calls.push('forgetSeal')
  }),
}))

const BASE = 'aa'.repeat(20)
const COMMIT = 'bb'.repeat(20)
const PLAIN_PACK = new Uint8Array([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 1])
const PLAIN_HASH = bytesToHex(sha256(PLAIN_PACK))

function fakeSealed(epoch: number, plain: Uint8Array): Uint8Array {
  // Valid DFPK v1 header (12+ bytes) so `sniff()` recognizes it as a sealed pack.
  const out = new Uint8Array(12 + plain.length)
  out.set(MAGIC, 0)
  out[4] = PACK_VERSION
  new DataView(out.buffer).setUint32(8, epoch)
  out.set(plain, 12)
  return out
}

const BUILT: FileCommit = {
  commit: COMMIT,
  tree: 'cc'.repeat(20),
  pack: { bytes: PLAIN_PACK, objectCount: 3, packHash: PLAIN_HASH },
  files: ['README.md'],
}

let refNow: RefNow

function makeDeps(extra: Partial<CommitRunDeps> = {}): CommitRunDeps {
  return {
    sdk: {} as EvoSDK,
    auth: { identityId: 'me', network: 'testnet', getSigningKeyWif: () => '' } as WriteAuth,
    repo: { repoId: 'REPO1', ownerId: 'me', visibility: 'public' } as RepoRef,
    target: { kind: 'update', refName: 'refs/heads/main', baseTip: BASE, role: 'maintainer' },
    built: BUILT,
    upload: async (bytes, info) => {
      calls.push(`upload:${info.packHash}:${bytes.length}`)
      if (fail.has('upload')) throw new Error('storage 503')
      return { storage: 1, chunkCount: 0, uris: ['https://storage.example/p.pack'] }
    },
    publishIndex: async (_pack, packHash) => {
      calls.push(`index:${packHash}`)
      if (fail.has('index')) throw new Error('index upload failed')
      return 'fragment at packRef 0'
    },
    verifyPack: async (_pack, commit, baseTip) => {
      calls.push(`verify:${commit}:${baseTip}`)
      return []
    },
    readRefNow: async (r) => {
      calls.push(`readRef:${r}`)
      return refNow
    },
    intent: 'edit:REPO1:test',
    ...extra,
  }
}

beforeEach(() => {
  calls.length = 0
  fail.clear()
  manifestHashes.length = 0
  manifestIntents.length = 0
  refNow = { state: { state: 'resolved', oid: BASE, author: 'me', createdAt: 1 }, patterns: [], routing: [] }
})

describe('runFileCommit', () => {
  it('runs verify, ref pre-check, upload, manifest, index, and ref update for a public repo', async () => {
    const events: CommitStepEvent[] = []
    const run = await runFileCommit(makeDeps(), null, (e) => events.push(e))
    expect(run.done).toEqual(['verify', 'upload', 'manifest', 'index', 'ref'])
    expect(calls).toEqual([
      `verify:${COMMIT}:${BASE}`,
      'readRef:refs/heads/main',
      `upload:${PLAIN_HASH}:${PLAIN_PACK.length}`,
      'manifest:REPO1',
      `index:${PLAIN_HASH}`,
      'readRef:refs/heads/main',
      `ref:REPO1:refs/heads/main:${BASE}->${COMMIT}`,
      'readRef:refs/heads/main',
    ])
    expect(manifestHashes).toEqual([PLAIN_HASH])
  })

  it('seals private packs, forgets the cached seal after manifest, and re-seals on key rotation before manifest', async () => {
    const sealedEpoch1 = fakeSealed(1, PLAIN_PACK)
    const sealedEpoch2 = fakeSealed(2, PLAIN_PACK)
    const hash1 = bytesToHex(sha256(sealedEpoch1))
    const hash2 = bytesToHex(sha256(sealedEpoch2))

    let currentEpoch = 1
    const seal = vi.fn(async (plain: Uint8Array) => fakeSealed(currentEpoch, plain))
    const forgetSeal = vi.fn(async () => {
      calls.push('forgetSeal')
    })

    // First attempt uploads under epoch 1, then fails at manifest.
    fail.add('manifest')
    let partial: FileCommitRun | null = null
    try {
      await runFileCommit(
        makeDeps({
          repo: { repoId: 'PRIV1', ownerId: 'me', visibility: 'private' } as RepoRef,
          seal,
          forgetSeal,
        }),
        null,
        () => undefined,
      )
    } catch (e) {
      expect(e).toBeInstanceOf(CommitStepError)
      partial = (e as CommitStepError).run
    }
    expect(partial?.done).toEqual(['verify', 'upload'])
    expect(partial?.stored?.packHash).toBe(hash1)

    // Key rotates to epoch 2 before Retry: runner must detect the rotation, re-upload under
    // epoch 2, record a manifest for hash2 with a distinct intent, and forget the seal.
    currentEpoch = 2
    fail.clear()
    calls.length = 0
    manifestHashes.length = 0
    manifestIntents.length = 0

    const finished = await runFileCommit(
      makeDeps({
        repo: { repoId: 'PRIV1', ownerId: 'me', visibility: 'private' } as RepoRef,
        seal,
        forgetSeal,
      }),
      partial,
      () => undefined,
    )
    expect(finished.done).toContain('ref')
    expect(finished.stored?.packHash).toBe(hash2)
    expect(calls).toContain(`upload:${hash2}:${sealedEpoch2.length}`)
    expect(calls).toContain('forgetSeal')
    expect(manifestHashes).toEqual([hash2])
    expect(manifestIntents[0]).toContain(hash2)
  })

  it('creates a new branch with no prevOid and handles resume when the branch already points at the built commit', async () => {
    refNow = { state: null, patterns: ['refs/heads/main'], routing: ['refs/heads/main'] }
    const deps = makeDeps({
      target: {
        kind: 'create',
        branchName: 'main-patch-1',
        baseTip: BASE,
        existingRefs: ['refs/heads/main'],
        role: 'writer',
      },
    })
    const run = await runFileCommit(deps, null, () => undefined)
    expect(run.done).toEqual(['verify', 'upload', 'manifest', 'index', 'ref'])
    expect(calls).toContain(`ref:REPO1:refs/heads/main-patch-1:none->${COMMIT}`)

    // Resume when ref already equals built.commit (e.g., previous ref write landed after timeout)
    calls.length = 0
    refNow = { state: { state: 'resolved', oid: COMMIT, author: 'me', createdAt: 2 }, patterns: ['refs/heads/main'], routing: ['refs/heads/main'] }
    const partial: FileCommitRun = {
      baseTip: BASE,
      targetRef: 'refs/heads/main-patch-1',
      commitOid: COMMIT,
      done: ['verify', 'upload', 'manifest', 'index'],
      stored: { storage: 1, chunkCount: 0, uris: ['https://storage.example/p.pack'], packHash: PLAIN_HASH, sizeBytes: PLAIN_PACK.length },
    }
    const resumed = await runFileCommit(deps, partial, () => undefined)
    expect(resumed.done).toContain('ref')
    expect(calls.some((c) => c.startsWith('ref:'))).toBe(false)
    expect(calls.some((c) => c.startsWith('notified:REPO1:refs/heads/main-patch-1:'))).toBe(true)
  })

  it('validates new branch names, collisions, and protected patterns before spending anything', async () => {
    await expect(
      runFileCommit(
        makeDeps({
          target: { kind: 'create', branchName: 'bad..name', baseTip: BASE, existingRefs: ['refs/heads/main'], role: 'maintainer' },
        }),
        null,
        () => undefined,
      ),
    ).rejects.toThrow(CommitStopped)

    await expect(
      runFileCommit(
        makeDeps({
          target: { kind: 'create', branchName: 'main/sub', baseTip: BASE, existingRefs: ['refs/heads/main'], role: 'maintainer' },
        }),
        null,
        () => undefined,
      ),
    ).rejects.toThrow(CommitStopped)

    refNow = { state: null, patterns: ['refs/heads/release/*'], routing: ['refs/heads/release/*'] }
    await expect(
      runFileCommit(
        makeDeps({
          target: { kind: 'create', branchName: 'release/v1', baseTip: BASE, existingRefs: ['refs/heads/main'], role: 'writer' },
        }),
        null,
        () => undefined,
      ),
    ).rejects.toThrow(/You weren't charged/)
    expect(calls.filter((c) => c.startsWith('upload:'))).toEqual([])
  })

  it('commits an initial root commit on an empty repository with baseTip = "" and prevOid = undefined', async () => {
    refNow = { state: null, patterns: ['refs/heads/main'], routing: null }
    const run = await runFileCommit(
      makeDeps({
        target: { kind: 'initial', refName: 'refs/heads/main', role: 'maintainer' },
      }),
      null,
      () => undefined,
    )
    expect(run.done).toEqual(['verify', 'upload', 'manifest', 'index', 'ref'])
    expect(calls).toContain(`verify:${COMMIT}:`)
    expect(calls).toContain(`ref:REPO1:refs/heads/main:none->${COMMIT}`)
  })

  it('stops free before upload when the target branch moved or diverged', async () => {
    refNow = { state: { state: 'resolved', oid: 'dd'.repeat(20), author: 'other', createdAt: 2 }, patterns: [], routing: [] }
    await expect(runFileCommit(makeDeps(), null, () => undefined)).rejects.toThrow(/You weren't charged/)
    expect(calls.filter((c) => c.startsWith('upload:') || c.startsWith('manifest:') || c.startsWith('ref:'))).toEqual([])

    calls.length = 0
    refNow = {
      state: {
        state: 'diverged',
        heads: [
          { oid: BASE, author: 'me', createdAt: 1, id: '1' },
          { oid: 'ee'.repeat(20), author: 'other', createdAt: 2, id: '2' },
        ],
      },
      patterns: [],
      routing: [],
    }
    await expect(runFileCommit(makeDeps(), null, () => undefined)).rejects.toThrow(/diverged/)
    expect(calls.filter((c) => c.startsWith('upload:'))).toEqual([])
  })

  it('stops before moving the ref if the branch races while the pack is uploading', async () => {
    let reads = 0
    const deps = makeDeps({
      readRefNow: async (r) => {
        calls.push(`readRef:${r}`)
        reads += 1
        return {
          state: { state: 'resolved', oid: reads === 1 ? BASE : 'dd'.repeat(20), author: 'me', createdAt: reads },
          patterns: [],
          routing: [],
        }
      },
    })
    await expect(runFileCommit(deps, null, () => undefined)).rejects.toThrow(/branch didn't move/)
    expect(calls.some((c) => c.startsWith('upload:'))).toBe(true)
    expect(calls.some((c) => c.startsWith('ref:'))).toBe(false)
  })

  it('skips a failing browse index without failing the commit', async () => {
    fail.add('index')
    const events: CommitStepEvent[] = []
    const run = await runFileCommit(makeDeps(), null, (e) => events.push(e))
    expect(run.done).toEqual(['verify', 'upload', 'manifest', 'index', 'ref'])
    expect(events.some((e) => e.step === 'index' && e.state === 'skipped')).toBe(true)
  })

  it('goes on without a browse index that stalls before writing, and never cuts one off mid-write', async () => {
    vi.useFakeTimers()
    try {
      let gate!: () => boolean
      const events: CommitStepEvent[] = []
      const stalled = runFileCommit(
        makeDeps({
          publishIndex: (_p, _h, beginWrite) => {
            gate = beginWrite
            return new Promise<string>(() => undefined)
          },
          indexTimeoutMs: 5_000,
        }),
        null,
        (e) => events.push(e),
      )
      await vi.advanceTimersByTimeAsync(5_000)
      const run = await stalled
      expect(run.done).toEqual(['verify', 'upload', 'manifest', 'index', 'ref'])
      expect(events.find((e) => e.step === 'index' && e.state === 'skipped')?.detail).toMatch(/didn't finish/)
      expect(calls.some((c) => c.startsWith('ref:REPO1'))).toBe(true)
      expect(gate()).toBe(false)

      calls.length = 0
      let finishWrite!: (v: string) => void
      const writing = runFileCommit(
        makeDeps({
          publishIndex: (_p, _h, beginWrite) => {
            expect(beginWrite()).toBe(true)
            return new Promise<string>((resolve) => {
              finishWrite = resolve
            })
          },
          indexTimeoutMs: 5_000,
        }),
        null,
        () => undefined,
      )
      await vi.advanceTimersByTimeAsync(60_000)
      expect(calls.some((c) => c.startsWith('ref:REPO1'))).toBe(false)
      finishWrite('fragment at packRef 1')
      const done = await writing
      expect(done.done).toEqual(['verify', 'upload', 'manifest', 'index', 'ref'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reuses the built commit and uploaded pack on resumable retry via runKeyedFileCommit', async () => {
    const runs: FileCommitRuns = new Map()
    let buildCount = 0
    const build = async (): Promise<FileCommit> => {
      buildCount += 1
      return BUILT
    }

    fail.add('ref')
    await expect(
      runKeyedFileCommit(runs, 'draft-1', BASE, 'refs/heads/main', build, (b) => makeDeps({ built: b }), () => undefined),
    ).rejects.toThrow(CommitStepError)
    expect(buildCount).toBe(1)
    expect(runs.get('draft-1')?.runKey).toBe(commitRunKey(BASE, 'refs/heads/main', COMMIT))

    fail.clear()
    calls.length = 0
    const res = await runKeyedFileCommit(
      runs,
      'draft-1',
      BASE,
      'refs/heads/main',
      build,
      (b) => makeDeps({ built: b }),
      () => undefined,
    )
    expect(buildCount).toBe(1)
    expect(res.commit.commit).toBe(COMMIT)
    expect(calls).toEqual([
      'readRef:refs/heads/main',
      `ref:REPO1:refs/heads/main:${BASE}->${COMMIT}`,
      'readRef:refs/heads/main',
    ])
    expect(runs.size).toBe(0)
  })

  it('rechecks archived status, resumed-manifest staleness, live branch collisions, and post-write divergence', async () => {
    // Archived repo stops free before upload
    refNow = { state: { state: 'resolved', oid: BASE, author: 'me', createdAt: 1 }, patterns: [], routing: [], archived: true }
    await expect(runFileCommit(makeDeps(), null, () => undefined)).rejects.toThrow(/archived.*You weren't charged/i)
    expect(calls.filter((c) => c.startsWith('upload:'))).toEqual([])

    // Resumed manifest checks target ref before spending on manifest/index
    calls.length = 0
    refNow = { state: { state: 'resolved', oid: 'dd'.repeat(20), author: 'other', createdAt: 2 }, patterns: [], routing: [] }
    const partialAfterUpload: FileCommitRun = {
      baseTip: BASE,
      targetRef: 'refs/heads/main',
      commitOid: COMMIT,
      done: ['verify', 'upload'],
      stored: { storage: 1, chunkCount: 0, uris: ['https://storage.example/p.pack'], packHash: PLAIN_HASH, sizeBytes: PLAIN_PACK.length },
    }
    await expect(runFileCommit(makeDeps(), partialAfterUpload, () => undefined)).rejects.toThrow(CommitStopped)
    expect(calls.filter((c) => c.startsWith('manifest:') || c.startsWith('index:') || c.startsWith('ref:'))).toEqual([])

    // Live branch namespace collision (`topic` created concurrently blocks `topic/fix`)
    calls.length = 0
    refNow = { state: null, patterns: [], routing: [] }
    await expect(
      runFileCommit(
        makeDeps({
          target: { kind: 'create', branchName: 'topic/fix', baseTip: BASE, existingRefs: ['refs/heads/main'], role: 'maintainer' },
          readBranchRefs: async () => ['refs/heads/main', 'refs/heads/topic'],
        }),
        null,
        () => undefined,
      ),
    ).rejects.toThrow(/conflicts with topic/i)
    expect(calls.filter((c) => c.startsWith('upload:'))).toEqual([])

    // Upload failure does not claim "You weren't charged" (partial chunk writes may have charged)
    fail.add('upload')
    refNow = { state: { state: 'resolved', oid: BASE, author: 'me', createdAt: 1 }, patterns: [], routing: [] }
    await expect(runFileCommit(makeDeps(), null, () => undefined)).rejects.toThrow(/^Could not upload changes:.*Try again\.$/)
    fail.clear()

    // Post-write divergence stops without retrying the ref write
    let readCount = 0
    await expect(
      runFileCommit(
        makeDeps({
          readRefNow: async () => {
            readCount += 1
            if (readCount <= 2) {
              return { state: { state: 'resolved', oid: BASE, author: 'me', createdAt: 1 }, patterns: [], routing: [] }
            }
            return {
              state: {
                state: 'diverged',
                heads: [
                  { oid: COMMIT, author: 'me', createdAt: 2, id: '1' },
                  { oid: 'ee'.repeat(20), author: 'other', createdAt: 2, id: '2' },
                ],
              },
              patterns: [],
              routing: [],
            }
          },
        }),
        null,
        () => undefined,
      ),
    ).rejects.toThrow(CommitStopped)
  })
})
