/**
 * Resumable browser file-commit push runner for both public and private repositories:
 *
 *   verify (closure check, free) -> fresh ref pre-check (free) -> upload (sealed for private) ->
 *   manifest -> browse index (best effort) -> fresh ref check + ref update
 *
 * Reuses the browser merge/push pipeline (`storeSealed`, `manifestIntent`, `sealArtifact`,
 * `forgetSealedArtifact`, `publishMergeIndex`, `readRefNow`, `writePackManifest`,
 * `writeRefUpdate`, `repoContentWritten`). Unfinished runs are keyed by
 * `(baseTip, targetRef, commitOid)` so Retry resumes from the failed step without rebuilding
 * the commit or double-charging.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

import {
  MergeStopped,
  manifestIntent,
  storeSealed,
  type SealArtifact,
  type StoredArtifactPack,
  type UploadPack,
} from '../merge/runner'
import type { RepoRef } from '../repo'
import { isListedMembersRef } from '../repo/members-branches'
import { forgetSealedArtifact } from '../repo/private-writes'
import { repoContentWritten, writePackManifest, writeRefUpdate } from '../repo/push'
import {
  BRANCH_PREFIX,
  branchNameProblem,
  readRefNow as defaultReadRefNow,
  refWriteBlock,
  shortRef,
  type RefNow,
} from '../repo/ref-admin'
import { readRefs } from '../repo/refs'
import { isPlainBranchRef, isRc1RefName } from '../rules'
import { collisionReason, refCollision, type Role } from '../rules/v2'
import type { WriteAuth } from '../sdk'
import { formatBytes, plural } from '../view/format'
import type { FileCommit } from './file-commit'

export type CommitStepId = 'verify' | 'upload' | 'manifest' | 'index' | 'ref'

export function commitSteps(creatingBranch: boolean): readonly { readonly id: CommitStepId; readonly label: string }[] {
  return [
    { id: 'verify', label: 'Verify commit' },
    { id: 'upload', label: 'Upload pack to storage' },
    { id: 'manifest', label: 'Record the upload' },
    { id: 'index', label: 'Publish the browse index' },
    { id: 'ref', label: creatingBranch ? 'Create branch' : 'Update branch' },
  ]
}

/** Where a file commit lands: update an existing branch, create a new branch, or initial commit. */
export type CommitTarget =
  | {
      readonly kind: 'update'
      readonly refName: string
      readonly baseTip: string
      readonly role?: Role | null
    }
  | {
      readonly kind: 'create'
      /** Short branch name without `refs/heads/`. */
      readonly branchName: string
      readonly baseTip: string
      /** Existing live refs (`refs/heads/...`) to check for path/case collisions. */
      readonly existingRefs: readonly string[]
      readonly role: Role | null
    }
  | {
      readonly kind: 'initial'
      readonly refName: string
      readonly role?: Role | null
    }

/** Full ref name targeted by `target`. */
export function targetRefOf(target: CommitTarget): string {
  return target.kind === 'create' ? `${BRANCH_PREFIX}${target.branchName}` : target.refName
}

/** Base commit OID expected by `target` (`''` for an initial commit on an empty repo). */
export function baseTipOf(target: CommitTarget): string {
  return target.kind === 'initial' ? '' : target.baseTip.toLowerCase()
}

/** Stable identity key for a resumable commit run: `(baseTip, targetRef, commitOid)`. */
export function commitRunKey(baseTip: string, targetRef: string, commitOid: string): string {
  return `${baseTip.toLowerCase()}:${targetRef}:${commitOid.toLowerCase()}`
}

/** Progress of a commit run, kept across retries of the exact same `(baseTip, targetRef, commitOid)`. */
export interface FileCommitRun {
  readonly baseTip: string
  readonly targetRef: string
  readonly commitOid: string
  readonly done: readonly CommitStepId[]
  readonly stored?: StoredArtifactPack
  readonly manifestId?: string
  readonly refDocumentId?: string
}

/** Whether `run` belongs to the exact same `(baseTip, targetRef, commitOid)`. */
export function runMatchesCommit(run: FileCommitRun | null, baseTip: string, targetRef: string, commitOid: string): boolean {
  return run !== null && commitRunKey(run.baseTip, run.targetRef, run.commitOid) === commitRunKey(baseTip, targetRef, commitOid)
}

export type CommitStepEvent = {
  readonly step: CommitStepId
  readonly state: 'running' | 'done' | 'skipped'
  readonly detail?: string
}

export interface CommitRunDeps {
  readonly sdk: EvoSDK
  readonly auth: WriteAuth
  readonly repo: RepoRef
  readonly target: CommitTarget
  readonly built: FileCommit
  readonly upload: UploadPack | null
  /** Sealer for private repos (e.g. `(plain) => sealArtifact(sdk, auth, repo, plain)`). */
  readonly seal?: SealArtifact | null
  /** Cleanup hook after a private manifest lands; defaults to `forgetSealedArtifact`. */
  readonly forgetSeal?: (sealedBytes: Uint8Array) => Promise<void>
  /** Best-effort browse index publisher (`publishMergeIndex(..., seal)`). */
  readonly publishIndex: ((pack: Uint8Array, packHash: string, beginWrite: () => boolean) => Promise<string>) | null
  /** Closure check (`missingFromClosure`): returns missing OIDs (empty when complete). */
  readonly verifyPack: (pack: Uint8Array, commitOid: string, baseTip: string) => Promise<readonly string[]>
  /** Fresh ref and protected-pattern reader; defaults to `readRefNow(sdk, repo, refName)`. */
  readonly readRefNow?: (refName: string) => Promise<RefNow>
  /** Live branch ref list reader for checking parent/child name collisions on branch creation. */
  readonly readBranchRefs?: () => Promise<readonly string[]>
  /** Deterministic idempotency prefix for this commit's Platform writes. */
  readonly intent: string
  /** Time the best-effort browse index gets before its first write; past it the commit goes on without it. */
  readonly indexTimeoutMs?: number
}

export const INDEX_TIMEOUT_MS = 180_000

/**
 * `work(beginWrite)`, or a rejection once `ms` pass before it began writing. `beginWrite` stops
 * the clock (a write started is awaited to its end), or returns false once the time is up.
 */
function withIndexTimeout<T>(work: (beginWrite: () => boolean) => Promise<T>, ms: number): Promise<T> {
  let writing = false
  let late = false
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (writing) return
      late = true
      reject(new Error(`it didn't finish within ${Math.round(ms / 60_000)} min; the next CLI push or dg repack indexes it`))
    }, ms)
    const beginWrite = (): boolean => {
      if (late) return false
      writing = true
      clearTimeout(timer)
      return true
    }
    work(beginWrite).then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e: unknown) => {
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

/** Non-retryable stop (validation error, ref race, diverged branch, missing objects). */
export class CommitStopped extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CommitStopped'
  }
}

/** Retryable step failure carrying the partial {@link FileCommitRun} and underlying cause. */
export class CommitStepError extends Error {
  constructor(
    readonly step: CommitStepId,
    readonly reason: string,
    readonly run: FileCommitRun,
    readonly failure: unknown = undefined,
  ) {
    super(stepFailureMessage(run, step, reason))
    this.name = 'CommitStepError'
  }
}

function stepFailureMessage(run: FileCommitRun, step: CommitStepId, reason: string): string {
  const uploaded = run.done.includes('upload')
  const recorded = run.done.includes('manifest')
  if (!uploaded) {
    return `Could not upload changes: ${reason}. Try again.`
  }
  if (!recorded) {
    return `Changes were uploaded, but recording the upload failed: ${reason}. Retry to finish without uploading again.`
  }
  if (step === 'ref') {
    return `Changes were stored, but updating the branch failed: ${reason}. Retry to update the branch.`
  }
  return `Commit stopped at ${step}: ${reason}. Retry to continue.`
}

function reasonOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** Unfinished commit runs keyed by caller draft key, storing both run state and built commit. */
export type FileCommitRuns = Map<string, { readonly runKey: string; readonly run: FileCommitRun; readonly built: FileCommit }>

/**
 * Run a file commit for `draftKey`: reuses the previously built commit and partial run on retry
 * so Retry never rebuilds the commit (which would change its timestamp/OID) or double-charges.
 */
export async function runKeyedFileCommit(
  runs: FileCommitRuns,
  draftKey: string,
  baseTip: string,
  targetRef: string,
  build: () => Promise<FileCommit>,
  makeDeps: (built: FileCommit) => CommitRunDeps,
  onStep: (e: CommitStepEvent) => void,
  onBuilt?: (built: FileCommit) => void,
): Promise<{ readonly commit: FileCommit; readonly run: FileCommitRun }> {
  const saved = runs.get(draftKey)
  const canReuse =
    saved !== undefined &&
    saved.runKey === commitRunKey(baseTip, targetRef, saved.built.commit) &&
    runMatchesCommit(saved.run, baseTip, targetRef, saved.built.commit)

  let built: FileCommit | null = canReuse ? saved.built : null
  try {
    if (built === null) {
      built = await build()
      onBuilt?.(built)
    }
    const run = await runFileCommit(makeDeps(built), canReuse ? saved.run : null, onStep)
    runs.delete(draftKey)
    return { commit: built, run }
  } catch (e) {
    if (e instanceof CommitStepError && built !== null) {
      runs.set(draftKey, {
        runKey: commitRunKey(baseTip, targetRef, built.commit),
        run: e.run,
        built,
      })
    } else {
      runs.delete(draftKey)
    }
    throw e
  }
}

function validateTargetStatic(repo: RepoRef, target: CommitTarget): string {
  const refName = targetRefOf(target)
  if (target.kind === 'create') {
    const nameErr = branchNameProblem(target.branchName)
    if (nameErr !== null) throw new CommitStopped(`Invalid branch name: ${nameErr}. You weren't charged. Choose another name.`)
    const hit = refCollision(target.existingRefs, refName)
    if (hit !== null) {
      throw new CommitStopped(`Branch name conflicts with ${shortRef(hit)}: ${collisionReason(target.branchName, shortRef(hit))}. You weren't charged.`)
    }
  } else {
    if (!isRc1RefName(refName) || !isPlainBranchRef(refName)) {
      throw new CommitStopped("This branch name isn't valid. You weren't charged. Pick another branch.")
    }
  }
  if (repo.visibility === 'public' && isListedMembersRef(repo.repoId, refName)) {
    throw new CommitStopped("Members-only branches can't be edited in the browser. You weren't charged. Use git instead.")
  }
  return refName
}

function checkRefStateBeforeWrite(
  target: CommitTarget,
  refName: string,
  now: RefNow,
  commitOid: string,
  phase: 'pre-upload' | 'pre-ref',
): 'already-landed' | 'proceed' {
  const short = shortRef(refName)
  const chargeNote = phase === 'pre-upload' ? "You weren't charged." : "Changes were stored, but the branch didn't move."
  const state = now.state

  if (state?.state === 'resolved' && state.oid.toLowerCase() === commitOid.toLowerCase()) {
    return 'already-landed'
  }

  if (now.archived) {
    throw new CommitStopped(`This repository is archived. ${chargeNote}`)
  }

  if (target.kind === 'create') {
    const block = refWriteBlock(target.role, refName, now.patterns, 'create this branch')
    if (block !== null) throw new CommitStopped(`${block} ${chargeNote}`)
    if (state !== null && state.state !== 'unborn') {
      throw new CommitStopped(`Branch ${target.branchName} already exists. ${chargeNote} Choose another branch name.`)
    }
    return 'proceed'
  }

  if (target.role !== undefined) {
    const block = refWriteBlock(target.role, refName, now.patterns, 'commit to this branch')
    if (block !== null) throw new CommitStopped(`${block} ${chargeNote}`)
  }

  if (target.kind === 'initial') {
    if (state !== null && state.state !== 'unborn') {
      throw new CommitStopped(`${short} already has commits. ${chargeNote} Reload and edit from the latest version.`)
    }
    return 'proceed'
  }

  // target.kind === 'update'
  if (state?.state === 'diverged') {
    throw new CommitStopped(`${short} has diverged heads. ${chargeNote} Merge the branch with git first.`)
  }
  if (state === null || state.state === 'unborn') {
    throw new CommitStopped(`${short} was deleted before this commit ran. ${chargeNote} Pick another branch.`)
  }
  if (state.oid.toLowerCase() !== target.baseTip.toLowerCase()) {
    throw new CommitStopped(`${short} changed while you were editing. ${chargeNote} Reload and apply your edit again.`)
  }
  return 'proceed'
}

/**
 * Run or resume a browser file commit. Resolves with the completed {@link FileCommitRun},
 * or rejects with {@link CommitStepError} (retryable) or {@link CommitStopped} (not retryable).
 */
export async function runFileCommit(
  deps: CommitRunDeps,
  from: FileCommitRun | null,
  onStep: (e: CommitStepEvent) => void,
): Promise<FileCommitRun> {
  if (deps.repo.visibility !== 'public' && deps.seal == null) {
    throw new CommitStopped("This private repo can't encrypt changes here. You weren't charged. Reload and try again.")
  }

  const refName = validateTargetStatic(deps.repo, deps.target)
  const baseTip = baseTipOf(deps.target)
  const { built } = deps

  let run: FileCommitRun = runMatchesCommit(from, baseTip, refName, built.commit)
    ? (from as FileCommitRun)
    : { baseTip, targetRef: refName, commitOid: built.commit, done: [] }

  const readRef = deps.readRefNow ?? ((r: string) => defaultReadRefNow(deps.sdk, deps.repo, r))
  const readLiveBranches: (() => Promise<readonly string[]>) | null =
    deps.target.kind !== 'create'
      ? null
      : (deps.readBranchRefs ??
        (deps.readRefNow !== undefined
          ? null
          : async () =>
              (await readRefs(deps.sdk, deps.repo))
                .filter((r) => r.refName.startsWith(BRANCH_PREFIX) && r.state.state !== 'unborn')
                .map((r) => r.refName)))
  const forgetSeal = deps.forgetSeal ?? ((bytes: Uint8Array) => forgetSealedArtifact(deps.auth, deps.repo, bytes))

  const checkLiveBranchCollisions = async (
    step: CommitStepId,
    phase: 'pre-upload' | 'pre-ref',
    landed: boolean,
  ): Promise<void> => {
    if (landed || deps.target.kind !== 'create' || readLiveBranches === null) return
    const liveRefs = await attempt(step, () => readLiveBranches())
    const hit = refCollision(liveRefs, refName)
    if (hit !== null) {
      const chargeNote = phase === 'pre-upload' ? "You weren't charged." : "Changes were stored, but the branch didn't move."
      throw new CommitStopped(
        `Branch name conflicts with ${shortRef(hit)}: ${collisionReason(deps.target.branchName, shortRef(hit))}. ${chargeNote}`,
      )
    }
  }

  let lastSealed: Uint8Array | null = null
  const trackingSeal: SealArtifact | null =
    deps.seal == null
      ? null
      : async (plain: Uint8Array) => {
          const out = await deps.seal!(plain)
          lastSealed = out
          return out
        }

  const mark = (
    step: CommitStepId,
    patch: Partial<FileCommitRun> = {},
    state: 'done' | 'skipped' = 'done',
    detail?: string,
  ): void => {
    run = { ...run, ...patch, done: [...run.done, step] }
    onStep({ step, state, ...(detail !== undefined ? { detail } : {}) })
  }

  const attempt = async <T>(step: CommitStepId, work: () => Promise<T>, announceRunning = true): Promise<T> => {
    if (announceRunning) onStep({ step, state: 'running' })
    try {
      return await work()
    } catch (e) {
      if (e instanceof CommitStopped) throw e
      if (e instanceof MergeStopped) {
        throw new CommitStopped(`Could not encrypt changes for this private repo. You weren't charged. Reload and try again.`)
      }
      throw new CommitStepError(step, reasonOf(e), run, e)
    }
  }

  // Step 1: verify pack completeness (free)
  if (!run.done.includes('verify')) {
    onStep({ step: 'verify', state: 'running' })
    let missing: readonly string[]
    try {
      missing = await deps.verifyPack(built.pack.bytes, built.commit, baseTip)
    } catch (e) {
      throw new CommitStopped(`Could not verify the commit pack: ${reasonOf(e)}. You weren't charged. Use git instead.`)
    }
    if (missing.length > 0) {
      throw new CommitStopped(`This commit is missing ${plural(missing.length, 'object')}. You weren't charged. Use git instead.`)
    }
    mark('verify', {}, 'done', `${plural(built.pack.objectCount, 'object')} · ${formatBytes(built.pack.bytes.length)}`)
  }

  // Private key-rotation re-seal check (mirrors lib/merge/runner.ts:366-373):
  // If a private pack was uploaded but its manifest has not landed yet, check whether the
  // current write key still yields the same sealed bytes. If the key rotated, drop the stale
  // upload so it is re-uploaded under the new key.
  if (
    deps.repo.visibility !== 'public' &&
    trackingSeal !== null &&
    run.stored !== undefined &&
    run.done.includes('upload') &&
    !run.done.includes('manifest')
  ) {
    const stored = run.stored
    const again = await attempt('manifest', async () => bytesToHex(sha256(await trackingSeal(built.pack.bytes))))
    if (again !== stored.packHash) {
      const { stored: _stale, ...rest } = run
      run = { ...rest, done: run.done.filter((s) => s !== 'upload') }
    }
  }

  // Pre-spend fresh ref check (runs before upload, and also on resumed runs before recording manifest/index)
  let alreadyLanded = false
  if (!run.done.includes('manifest') && (run.done.includes('upload') || deps.upload !== null)) {
    const checkStep: CommitStepId = run.done.includes('upload') ? 'manifest' : 'upload'
    const checkPhase: 'pre-upload' | 'pre-ref' = run.done.includes('upload') ? 'pre-ref' : 'pre-upload'
    const now = await attempt(checkStep, () => readRef(refName))
    const verdict = checkRefStateBeforeWrite(deps.target, refName, now, built.commit, checkPhase)
    if (verdict === 'already-landed') alreadyLanded = true
    await checkLiveBranchCollisions(checkStep, checkPhase, alreadyLanded)
  }

  // Step 2: upload pack (sealed for private repos)
  if (!run.done.includes('upload')) {
    if (alreadyLanded) {
      mark('upload', {}, 'skipped', 'already committed')
    } else {
      const upload = deps.upload
      onStep({
        step: 'upload',
        state: 'running',
        detail: `${formatBytes(built.pack.bytes.length)}, ${plural(built.pack.objectCount, 'object')}`,
      })
      const stored = await attempt(
        'upload',
        async () => {
          if (upload === null) throw new Error("Your storage settings aren't unlocked yet")
          return storeSealed(deps.repo, trackingSeal, upload, built.pack.bytes, {
            packHash: built.pack.packHash,
            objectCount: built.pack.objectCount,
          })
        },
        false,
      )
      mark('upload', { stored })
    }
  }

  // Step 3: record pack manifest
  if (!run.done.includes('manifest')) {
    if (alreadyLanded) {
      mark('manifest', {}, 'skipped')
    } else {
      const stored = run.stored as StoredArtifactPack
      const w = await attempt('manifest', () =>
        writePackManifest(
          deps.sdk,
          deps.auth,
          deps.repo,
          { ...stored, kind: 0, objectCount: built.pack.objectCount },
          manifestIntent(`${deps.intent}:manifest`, built.pack.packHash, stored.packHash),
        ),
      )
      if (deps.repo.visibility !== 'public' && lastSealed !== null) {
        await forgetSeal(lastSealed).catch(() => undefined)
      }
      mark('manifest', { manifestId: w.documentId })
    }
  }

  // Step 4: publish browse index (best effort)
  if (!run.done.includes('index')) {
    const publish = deps.publishIndex
    if (alreadyLanded || publish === null || run.stored === undefined) {
      mark('index', {}, 'skipped', alreadyLanded ? 'already committed' : 'not available')
    } else {
      onStep({ step: 'index', state: 'running' })
      try {
        const packHash = run.stored.packHash
        const detail = await withIndexTimeout((beginWrite) => publish(built.pack.bytes, packHash, beginWrite), deps.indexTimeoutMs ?? INDEX_TIMEOUT_MS)
        mark('index', {}, 'done', detail)
      } catch (e) {
        mark('index', {}, 'skipped', `skipped: ${reasonOf(e)}`)
      }
    }
  }

  // Step 5: fresh ref re-check + ref update
  if (!run.done.includes('ref')) {
    const now = await attempt('ref', () => readRef(refName))
    const verdict = checkRefStateBeforeWrite(deps.target, refName, now, built.commit, 'pre-ref')
    await checkLiveBranchCollisions('ref', 'pre-ref', verdict === 'already-landed')
    if (verdict === 'already-landed') {
      repoContentWritten(deps.repo, { refName, newOid: built.commit.toLowerCase() })
      mark('ref', {}, 'done', 'already updated')
    } else {
      const prevOid = deps.target.kind === 'update' ? deps.target.baseTip : undefined
      const options = {
        intent: `${deps.intent}:ref`,
        ...(deps.repo.visibility === 'private' ? {} : { protectedPatterns: now.routing }),
      }
      const w = await attempt('ref', () =>
        writeRefUpdate(
          deps.sdk,
          deps.auth,
          deps.repo,
          { refName, newOid: built.commit, ...(prevOid ? { prevOid } : {}) },
          options,
        ),
      )
      // Best-effort post-write check: detect concurrent-push divergence without failing on a lagging node.
      const after = await readRef(refName).catch(() => null)
      if (after?.state?.state === 'diverged') {
        throw new CommitStopped(
          `${shortRef(refName)} diverged from a concurrent push while updating. Changes were stored; merge its heads with git.`,
        )
      }
      mark('ref', { refDocumentId: w.documentId }, 'done', shortRef(refName))
    }
  }

  return run
}
