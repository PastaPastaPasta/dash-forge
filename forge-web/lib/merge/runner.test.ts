import type { EvoSDK } from '@dashevo/evo-sdk'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepoRef } from '../repo'
import type { WriteAuth } from '../sdk'
import { failureMessage, MergeStepError, mergeSteps, MergeStopped, newRun, runFor, runMergeSteps, type MergeRun, type MergeRunDeps, type StepEvent } from './runner'

const calls: string[] = []
const intents: string[] = []
const fail = new Set<string>()

vi.mock('../repo/push', () => ({
  writePackManifest: vi.fn(async (_s: unknown, _a: unknown, _r: unknown, input: { packHash: string; sizeBytes: number; storage: number; uris: readonly string[] }, intent: string) => {
    calls.push(`manifest:${input.packHash}:${input.storage}:${input.uris.join(',')}`)
    intents.push(`${intent}:${input.sizeBytes}`)
    if (fail.has('manifest')) throw new Error('manifest refused')
    return { documentId: 'M1', confirmed: true, cost: { credits: 0, dash: 0, tokenAmount: 0 }, actualCredits: null }
  }),
  writeRefUpdate: vi.fn(async (_s: unknown, _a: unknown, _r: unknown, input: { refName: string; newOid: string; prevOid?: string }, opts: { protectedPatterns?: readonly string[] }) => {
    calls.push(`ref:${input.refName}:${input.prevOid ?? '-'}->${input.newOid}:${opts.protectedPatterns === undefined ? 'fresh' : 'given'}`)
    if (fail.has('ref')) throw new Error('40120 not a maintainer')
    return { documentId: 'R1', confirmed: true, cost: { credits: 0, dash: 0, tokenAmount: 0 }, actualCredits: null, documentType: 'protectedRefUpdate' }
  }),
}))

vi.mock('../repo', () => ({
  setTargetState: vi.fn(async (_s: unknown, _a: unknown, _r: unknown, input: { action: string; oidHex: string; isMember: boolean; target: { type: string } }) => {
    // The merge is a member's merge transition on the patch.
    expect(input.isMember).toBe(true)
    expect(input.target.type).toBe('patch')
    calls.push(`event:${input.action}:${input.oidHex}`)
    return { documentId: 'E1', confirmed: true, cost: { credits: 0, dash: 0, tokenAmount: 0 }, actualCredits: null }
  }),
}))

const BASE = 'aa'.repeat(20)
const HEAD = 'bb'.repeat(20)
const TIP = 'cc'.repeat(20)
const PACK = new Uint8Array([1, 2, 3])

function deps(extra: Partial<MergeRunDeps> = {}): MergeRunDeps {
  return {
    sdk: {} as EvoSDK,
    auth: { identityId: 'me', network: 'devnet', getSigningKeyWif: () => '' } as WriteAuth,
    repo: { repoId: 'R', visibility: 'public' } as RepoRef,
    pull: { id: 'P', number: 7, author: 'alice', baseRefName: 'refs/heads/main' },
    input: { baseTip: BASE, headOid: HEAD, prNumber: 7, sourceLabel: 'refs/heads/fix', author: { name: 'n', email: 'e@x' }, headInBase: false },
    merge: async (_i, onPhase) => {
      calls.push('worker')
      onPhase('merge')
      onPhase('pack')
      return { kind: 'merge', newTip: TIP, pack: PACK, packHash: 'dd'.repeat(32), objectCount: 2 }
    },
    upload: async (bytes, info) => {
      calls.push(`upload:${bytes.length}:${info.objectCount}`)
      if (fail.has('upload')) throw new Error('403 from r2')
      return { storage: 1, chunkCount: 0, uris: ['https://pub/p.pack'] }
    },
    publishIndex: async (_p, h) => {
      calls.push(`index:${h}`)
      if (fail.has('index')) throw new Error('fragment upload 500')
      return 'packRef 3'
    },
    verifyPack: async () => {
      calls.push('verify')
      return fail.has('verify') ? ['ee'.repeat(20)] : []
    },
    readBaseHeads: async () => {
      calls.push('tip')
      if (fail.has('diverged')) return [BASE, 'ee'.repeat(20)]
      return [fail.has('moved') ? 'ff'.repeat(20) : BASE]
    },
    readBaseRef: async () => (fail.has('retargeted') ? 'refs/heads/next' : 'refs/heads/main'),
    intent: 'merge:P:bb',
    ...extra,
  }
}

beforeEach(() => {
  calls.length = 0
  intents.length = 0
  fail.clear()
})

const PRIVATE = { repoId: 'R', visibility: 'private' } as RepoRef
const SEALED = new Uint8Array([0x44, 0x46, 0x50, 0x4b, 0x01, 0, 0, 0, 0, 0, 0, 1, 9, 9])

describe('merge step runner', () => {
  it('refuses a private repo with no sealer before anything runs: no worker, no upload, no write', async () => {
    // Its pack must be stored sealed; the browser merge must never store a plaintext one.
    const d = deps({ repo: PRIVATE })
    const events: StepEvent[] = []
    await expect(runMergeSteps(d, newRun({ baseTip: BASE, headOid: HEAD }), (e) => events.push(e))).rejects.toThrow(MergeStopped)
    await expect(runMergeSteps({ ...d, seal: null }, newRun({ baseTip: BASE, headOid: HEAD }), () => undefined)).rejects.toThrow(/can't be sealed here; nothing was written/)
    expect(calls).toEqual([])
    expect(events).toEqual([])
  })

  it('stores and records a private repo\'s pack sealed: the sealed bytes, their hash and size', async () => {
    const sealedHash = bytesToHex(sha256(SEALED))
    const sealed: Uint8Array[] = []
    const done = await runMergeSteps(
      deps({
        repo: PRIVATE,
        seal: async (plain) => {
          sealed.push(plain)
          return SEALED
        },
      }),
      newRun({ baseTip: BASE, headOid: HEAD }),
      () => undefined,
    )
    expect(sealed).toEqual([PACK])
    expect(calls).toEqual([
      'worker',
      'verify',
      'tip',
      `upload:${SEALED.length}:2`,
      `manifest:${sealedHash}:1:https://pub/p.pack`,
      `index:${sealedHash}`,
      'tip',
      `ref:refs/heads/main:${BASE}->${TIP}:fresh`,
      `event:merge:${TIP}`,
    ])
    // The manifest's intent names the sealed bytes: a re-seal after a rotation is a new record.
    expect(intents).toEqual([`merge:P:bb:manifest:${sealedHash}:${SEALED.length}`])
    expect(done.stored).toMatchObject({ packHash: sealedHash, sizeBytes: SEALED.length })
  })

  it('resumes a private manifest under the stored seal, or stores again once the key rotated', async () => {
    const sealedHash = bytesToHex(sha256(SEALED))
    fail.add('manifest')
    const d = deps({ repo: PRIVATE, seal: async () => SEALED })
    const err = (await runMergeSteps(d, newRun({ baseTip: BASE, headOid: HEAD }), () => undefined).catch((e: unknown) => e)) as MergeStepError
    expect(err).toBeInstanceOf(MergeStepError)
    expect(err.run.stored?.packHash).toBe(sealedHash)
    fail.delete('manifest')
    // Same key: the manifest records the stored bytes, nothing is uploaded again.
    calls.length = 0
    await runMergeSteps(d, err.run, () => undefined)
    expect(calls.filter((c) => c.startsWith('upload:'))).toEqual([])
    expect(calls).toContain(`manifest:${sealedHash}:1:https://pub/p.pack`)
    // Rotated: the sealer gives other bytes, so the pack is stored again and those are recorded.
    const rotated = new Uint8Array([...SEALED, 1])
    calls.length = 0
    await runMergeSteps({ ...d, seal: async () => rotated }, err.run, () => undefined)
    expect(calls.filter((c) => c.startsWith('upload:'))).toEqual([`upload:${rotated.length}:2`])
    expect(calls).toContain(`manifest:${bytesToHex(sha256(rotated))}:1:https://pub/p.pack`)
  })

  it('refuses a private pack the sealer returned unsealed, before a byte is stored', async () => {
    const err = await runMergeSteps(deps({ repo: PRIVATE, seal: async (plain) => plain }), newRun({ baseTip: BASE, headOid: HEAD }), () => undefined).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(MergeStopped)
    expect(String(err)).toMatch(/was not sealed; nothing was stored/)
    expect(calls.some((c) => c.startsWith('upload:') || c.startsWith('manifest:') || c.startsWith('ref:'))).toBe(false)
  })

  it('refuses to resume a run made for the other merge method (--no-ff vs fast-forward)', async () => {
    const d = deps()
    await expect(runMergeSteps({ ...d, input: { ...d.input, noFastForward: true } }, newRun({ baseTip: BASE, headOid: HEAD }), () => undefined)).rejects.toThrow(MergeStopped)
    await expect(runMergeSteps(d, newRun({ baseTip: BASE, headOid: HEAD, noFastForward: true }), () => undefined)).rejects.toThrow(MergeStopped)
    expect(calls).toEqual([])
  })

  it('refuses to resume a run made for another base branch (the PR was retargeted since)', async () => {
    const d = deps()
    // A partial run that moved main; the PR now merges into next, whose tip is the same.
    await expect(runMergeSteps({ ...d, pull: { ...d.pull, baseRefName: 'refs/heads/next' } }, newRun({ baseTip: BASE, headOid: HEAD }, 'refs/heads/main'), () => undefined)).rejects.toThrow(MergeStopped)
    expect(calls).toEqual([])
    const main = { ...newRun({ baseTip: BASE, headOid: HEAD }, 'refs/heads/main'), done: ['merge' as const] }
    expect(runFor(main, { baseTip: BASE, headOid: HEAD }, 'refs/heads/next').done).toEqual([])
    expect(runFor(main, { baseTip: BASE, headOid: HEAD }, 'refs/heads/main').done).toEqual(['merge'])
  })

  it('stops before the ref update when the PR is retargeted while the pack uploads', async () => {
    // The run started on main; a member retargets the PR to next before the ref step.
    fail.add('retargeted')
    const err = await runMergeSteps(deps(), newRun({ baseTip: BASE, headOid: HEAD }, 'refs/heads/main'), () => undefined).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(MergeStopped)
    expect(String(err)).toMatch(/retargeted to next since this merge started; the pack stays stored and unused/)
    // Nothing moved and no merge was recorded: only the tip read before paying, no ref update, no event.
    expect(calls.filter((c) => c === 'tip')).toHaveLength(1)
    expect(calls.some((c) => c.startsWith('ref:') || c.startsWith('event:'))).toBe(false)
  })

  it('stops before the merge transition when the PR was retargeted after the ref update', async () => {
    // A resumed run whose ref update landed; the PR was retargeted before the event retry.
    const d = deps()
    const moved = { ...(await runMergeSteps(d, newRun({ baseTip: BASE, headOid: HEAD }, 'refs/heads/main'), () => undefined)), done: ['fetch', 'merge', 'pack', 'upload', 'manifest', 'index', 'ref'] as MergeRun['done'] }
    calls.length = 0
    fail.add('retargeted')
    const err = await runMergeSteps(d, moved, () => undefined).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(MergeStopped)
    expect(String(err)).toMatch(/main was moved but no merge was recorded/)
    expect(calls.some((c) => c.startsWith('event:'))).toBe(false)
  })

  it('refuses to resume a run made as a merge for a rebase, or with another message', async () => {
    const d = deps()
    await expect(runMergeSteps({ ...d, input: { ...d.input, rebase: true } }, newRun({ baseTip: BASE, headOid: HEAD }), () => undefined)).rejects.toThrow(MergeStopped)
    await expect(runMergeSteps({ ...d, input: { ...d.input, message: 'new' } }, newRun({ baseTip: BASE, headOid: HEAD, message: 'old' }), () => undefined)).rejects.toThrow(MergeStopped)
    expect(calls).toEqual([])
  })

  it('runs every step in order and writes the pack, the protected ref and the merge event', async () => {
    const events: StepEvent[] = []
    const run = await runMergeSteps(deps(), newRun({ baseTip: BASE, headOid: HEAD }), (e) => events.push(e))
    expect(calls).toEqual([
      'worker',
      'verify',
      'tip', // the base checked before anything is paid for
      'upload:3:2',
      `manifest:${'dd'.repeat(32)}:1:https://pub/p.pack`,
      `index:${'dd'.repeat(32)}`,
      'tip',
      `ref:refs/heads/main:${BASE}->${TIP}:fresh`,
      `event:merge:${TIP}`,
    ])
    expect(run.done).toEqual(['fetch', 'merge', 'pack', 'upload', 'manifest', 'index', 'ref', 'event'])
    expect(events.filter((e) => e.state === 'done').map((e) => e.step)).toEqual(run.done)
  })

  it('a bypass of the branch rules really merges, then records the bypass after the merge event (QW-001/002)', async () => {
    const recordBypass = vi.fn(async (tip: string, intent: string) => {
      calls.push(`bypass:${tip}:${intent}`)
      if (fail.has('bypass')) throw new Error('comment refused')
      return 'C1'
    })
    fail.add('bypass')
    let err: unknown
    try {
      await runMergeSteps(deps({ recordBypass }), newRun({ baseTip: BASE, headOid: HEAD }), () => undefined)
    } catch (e) {
      err = e
    }
    // The code moved and the merge is recorded before the bypass record is attempted.
    expect(calls).toContain(`ref:refs/heads/main:${BASE}->${TIP}:fresh`)
    expect(calls.indexOf(`event:merge:${TIP}`)).toBeLessThan(calls.indexOf(`bypass:${TIP}:merge:P:bb:bypass`))
    const e = err as MergeStepError
    expect(e.step).toBe('bypass')
    expect(e.message).toBe('Pack stored, manifest written, base branch moved and merge recorded; recording the rules bypass failed: comment refused. Retry the bypass record.')
    // The retry writes only the record.
    fail.clear()
    calls.length = 0
    const run = await runMergeSteps(deps({ recordBypass }), e.run, () => undefined)
    expect(calls).toEqual([`bypass:${TIP}:merge:P:bb:bypass`])
    expect(run.bypassEventId).toBe('C1')
    expect(run.done.at(-1)).toBe('bypass')
  })

  it('shows the bypass step only for a bypass', () => {
    expect(mergeSteps(false).map((s) => s.id)).not.toContain('bypass')
    expect(mergeSteps(true).map((s) => s.id).at(-1)).toBe('bypass')
  })

  it('names what exists when a later step fails, and a retry resumes there without repeating writes', async () => {
    fail.add('ref')
    let err: unknown
    try {
      await runMergeSteps(deps(), newRun({ baseTip: BASE, headOid: HEAD }), () => undefined)
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(MergeStepError)
    const e = err as MergeStepError
    expect(e.step).toBe('ref')
    expect(e.message).toBe('Pack stored and manifest written; the ref update failed: 40120 not a maintainer. Retry ref update.')
    fail.clear()
    calls.length = 0
    const run = await runMergeSteps(deps(), e.run, () => undefined)
    expect(calls).toEqual(['tip', `ref:refs/heads/main:${BASE}->${TIP}:fresh`, `event:merge:${TIP}`])
    expect(run.eventId).toBe('E1')
  })

  it('a failed browse index is reported and skipped, never a failed merge', async () => {
    fail.add('index')
    const events: StepEvent[] = []
    const run = await runMergeSteps(deps(), newRun({ baseTip: BASE, headOid: HEAD }), (e) => events.push(e))
    expect(run.eventId).toBe('E1')
    expect(events.find((e) => e.step === 'index' && e.state === 'skipped')?.detail).toMatch(/fragment upload 500/)
    // The ref step names the branch's protection in plain words, never a document type.
    expect(events.find((e) => e.step === 'ref' && e.state === 'done')?.detail).toBe('protected branch, moved as a maintainer')
    expect(JSON.stringify(events)).not.toMatch(/RefUpdate/)
  })

  it('says nothing was written when the upload fails', async () => {
    fail.add('upload')
    await expect(runMergeSteps(deps(), newRun({ baseTip: BASE, headOid: HEAD }), () => undefined)).rejects.toThrow('Nothing was written; the upload failed: 403 from r2. Retry upload.')
  })

  it('without an upload function stops at the upload step, having written nothing', async () => {
    await expect(runMergeSteps(deps({ upload: null }), newRun({ baseTip: BASE, headOid: HEAD }), () => undefined)).rejects.toThrow(/Nothing was written; the upload failed: .*dg pr merge/)
    expect(calls).toEqual(['worker', 'verify'])
  })

  it('skips the upload and manifest for a merge that adds no objects', async () => {
    const run = await runMergeSteps(
      deps({ merge: async () => ({ kind: 'fast-forward', newTip: HEAD, pack: new Uint8Array(32), packHash: 'ee'.repeat(32), objectCount: 0 }) }),
      newRun({ baseTip: BASE, headOid: HEAD }),
      () => undefined,
    )
    expect(calls).toEqual(['verify', 'tip', `ref:refs/heads/main:${BASE}->${HEAD}:fresh`, `event:merge:${HEAD}`])
    expect(run.done).toContain('upload')
  })

  it('stops, without retry, on conflicts', async () => {
    await expect(
      runMergeSteps(deps({ merge: async () => ({ kind: 'conflict', paths: ['a.txt'] }) }), newRun({ baseTip: BASE, headOid: HEAD }), () => undefined),
    ).rejects.toThrow(/the merge conflicts in a\.txt, or changes them in a way only git merges; merge with `dg pr merge`/)
  })

  it('never builds on a stale run: a changed base tip or head starts over, and a moved branch stops before the ref', async () => {
    fail.add('ref')
    let partial: MergeStepError | null = null
    try {
      await runMergeSteps(deps(), newRun({ baseTip: BASE, headOid: HEAD }), () => undefined)
    } catch (e) {
      partial = e as MergeStepError
    }
    expect(partial?.run.result?.newTip).toBe(TIP)
    // The page reloads with a new base tip: the old run is dropped, not resumed.
    const moved = 'ab'.repeat(20)
    expect(runFor(partial?.run ?? null, { baseTip: moved, headOid: HEAD }).done).toEqual([])
    expect(runFor(partial?.run ?? null, { baseTip: BASE, headOid: HEAD }).result?.newTip).toBe(TIP)
    // An edited merge-commit message (M2) is a different commit: a retry with another starts over.
    const edited = { ...(partial?.run as MergeRun), message: 'Ship it' }
    expect(runFor(edited, { baseTip: BASE, headOid: HEAD, message: 'Ship it' }).result?.newTip).toBe(TIP)
    expect(runFor(edited, { baseTip: BASE, headOid: HEAD, message: 'Ship it now' }).done).toEqual([])
    expect(runFor(edited, { baseTip: BASE, headOid: HEAD }).done).toEqual([])
    // Resuming a run with inputs that changed underneath it is refused outright.
    await expect(runMergeSteps(deps({ input: { ...deps().input, baseTip: moved } }), partial!.run, () => undefined)).rejects.toBeInstanceOf(MergeStopped)
    // The branch moved on chain after the pack was built: stop before writing the ref.
    fail.clear()
    fail.add('moved')
    calls.length = 0
    await expect(runMergeSteps(deps(), partial!.run, () => undefined)).rejects.toThrow(/base branch moved/)
    expect(calls).toEqual(['tip'])
  })

  it('stops before paying on a diverged base: one update naming one head would leave it diverged', async () => {
    fail.add('diverged')
    const d = deps()
    await expect(runMergeSteps(d, newRun({ baseTip: BASE, headOid: HEAD }), () => undefined)).rejects.toThrow(
      /main has diverged \(2 heads from concurrent pushes\); nothing was written\. Merge its heads with git and push/,
    )
    expect(calls).toEqual(['worker', 'verify', 'tip'])
  })

  it('a base that diverges while the pack uploads still stops before the ref', async () => {
    let reads = 0
    const d = deps({
      readBaseHeads: async () => {
        calls.push('tip')
        reads += 1
        return reads === 1 ? [BASE] : [BASE, 'ee'.repeat(20)]
      },
    })
    await expect(runMergeSteps(d, newRun({ baseTip: BASE, headOid: HEAD }), () => undefined)).rejects.toThrow(
      /main has diverged \(2 heads from concurrent pushes\); the pack stays stored and unused\./,
    )
    expect(calls.filter((c) => c === 'tip')).toHaveLength(2)
    expect(calls.filter((c) => c.startsWith('ref') || c.startsWith('event'))).toEqual([])
  })

  it('a pack that misses part of the closure stops the merge before anything is paid for', async () => {
    fail.add('verify')
    await expect(runMergeSteps(deps(), newRun({ baseTip: BASE, headOid: HEAD }), () => undefined)).rejects.toThrow(/unfetchable/)
    expect(calls).toEqual(['worker', 'verify'])
  })

  it('reports a worker failure against the phase it happened in', async () => {
    const d = deps({
      merge: async (_i, onPhase) => {
        onPhase('merge')
        throw new Error('the worker blew up')
      },
    })
    await expect(runMergeSteps(d, newRun({ baseTip: BASE, headOid: HEAD }), () => undefined)).rejects.toMatchObject({ step: 'merge' })
  })

  it('H2: refuses a base that is not a plain existing branch, or a bad head, before any work', async () => {
    for (const d of [
      deps({ pull: { id: 'P', number: 7, author: 'alice', baseRefName: 'refs/tags/v1' } }),
      deps({ pull: { id: 'P', number: 7, author: 'alice', baseRefName: 'refs/heads/a..b' } }),
      deps({ input: { ...deps().input, headOid: 'x'.repeat(40) } }),
    ]) {
      calls.length = 0
      await expect(runMergeSteps(d, newRun(d.input), () => undefined)).rejects.toBeInstanceOf(MergeStopped)
      expect(calls).toEqual([])
    }
  })

  it('phrases partial states', () => {
    expect(failureMessage({ ...newRun({ baseTip: BASE, headOid: HEAD }), done: ['fetch', 'merge', 'pack', 'upload'] }, 'manifest', 'x')).toBe('Pack stored; the pack manifest failed: x. Retry manifest.')
    expect(failureMessage({ ...newRun({ baseTip: BASE, headOid: HEAD }), done: ['upload', 'manifest', 'ref'] }, 'event', 'y')).toBe('Pack stored, manifest written and base branch moved; the merge event failed: y. Retry merge event.')
  })
})
