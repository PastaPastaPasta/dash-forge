/**
 * Forking a forge-v2 repository from the browser — the port of forge-core `fork.rs`, writing
 * the same documents in the same order:
 *
 *  1. a `repo` with `forkOf` = the parent, the owner's `maintainer`, the first `config`
 *     ({@link createRepo});
 *  2. one kind-0 `packManifest` per parent git pack **by reference**: `storage = 1`,
 *     `chunkCount = 0`, `uris` = the parent's Platform copies as
 *     `platform://<core>/<parentRepoId>/<uploader>/<packHashHex>` (in reader order: current
 *     maintainers' copies first), then every URI the parent's copies record, trimmed to 8
 *     URIs of ≤ 300 bytes with `s3://` dropped first; pack facts from the representative copy;
 *  3. a `refUpdate` for every parent branch and tag the fork does not have (or, with
 *     `defaultBranchOnly`, its default branch alone), as a GitHub fork copies them: a mirror's
 *     PR heads (`refs/mirror/pull/<n>/head`) and any other namespace stay the parent's (QW3-009).
 *     A ref the fork already has is the fork owner's from then on and is never moved. No refs at
 *     all when some pack has no copy a fork could name (they could point at objects the fork
 *     cannot serve). The default branch goes last ({@link defaultBranchLast}), so a fork that has
 *     it has everything it was made with.
 *
 * Each by-reference manifest is external-only (`storage` 1, no chunks: RC1 `storageShape`) and
 * keeps the parent's `sizeBytes`, which the parent's own manifest already held to 0–1 TiB.
 *
 * Browse locators are not copied: their `packRef`s index the parent's pack list, and nothing
 * needs paying for twice. A reader of the fork reuses the parent's published index, remapped
 * into the fork's pack list by `packHash`, and its history indexes (`loadBrowseContext`,
 * QW-023); the fork's own pushes index just the packs they store.
 *
 * Resumable without a journal: each step checks what the fork already has, and a same-named
 * repo of the signer's that is not a fork of this parent is refused, so the parent's packs and
 * refs are never written into an unrelated repository.
 *
 * **Sync fork** (P1-4, parity with forge-core `fork::sync_fork` and `dg repo sync`): one of the
 * fork's branches is fast-forwarded to its parent's. The parent's packs the fork does not record
 * yet are recorded the same way, by reference ({@link planSyncManifests}), then one ref update
 * moves the branch from its tip (named as `prevOid`) to the parent's. With a copier, every pack is
 * copied to the forker's storage before anything is written. Only a fast-forward is
 * written ({@link syncDecision}): a branch with commits of its own is never moved.
 */

import { bytesToHex } from '@noble/hashes/utils.js'
import type { EvoSDK } from '@dashevo/evo-sdk'

import { PACK_KIND } from '../constants'
import { isRecordableUri } from '../net'
import type { ForgeIds } from '../deployments'
import { mergeBaseTips } from '../rules'
import { orderPackCopies, type Role } from '../rules/v2'
import { bytesToBase64, queryAllDocuments, queryDocumentsWithProof, type WriteAuth } from '../sdk'
import { readConfigBundle, type ConfigBundle } from './config'
import { DOC, type RepoRef } from './contract'
import { readRepoPackManifests, type PackManifest } from './packs'
import { MANIFEST_MAX_URIS, MANIFEST_URI_MAX_LEN } from '../constants'
import { manifestUrisProblem, refNameHash, writePackManifest, writeRefUpdate, type PackManifestInput } from './push'
import { readRefUpdates, readRefs, resolveRefByHash, type ResolvedRef } from './refs'
import { readRepoById, toRepoDoc, repoRefOf, type RepoDoc } from './resolveRepo'
import { createRepo, findMembership, normalizeRepoName } from './writes'
import { retryUntil } from '../view/retry'

/** One copy of a parent pack, as the plan needs it (a `PackManifest` fits). */
export type ForkCopy = Pick<
  PackManifest,
  'packHash' | 'kind' | 'sizeBytes' | 'objectCount' | 'storage' | 'uris' | 'supersedes' | 'createdAt' | 'documentId' | 'uploader'
> & { readonly ownerRole?: Role | null }

/** The Platform chunk locator of `uploader`'s copy of `packHash` in `repo`. */
export function platformLocator(forge: ForgeIds, repoId: string, uploader: string, packHash: string): string {
  return `platform://${forge.core}/${repoId}/${uploader}/${packHash.toLowerCase()}`
}

/**
 * The parent's git packs (kind 0) a fork records, each with all of its copies in reader order
 * (current maintainers, then writers, then anyone; each by `($createdAt, $id)`), skipping packs
 * the fork already records. Ordered by each pack's first upload, so the fork's pack list lines
 * up with the parent's. Parity: forge-core `fork::plan_manifests`.
 */
export function planManifests<C extends ForkCopy>(parent: readonly C[], forkHas: ReadonlySet<string>): C[][] {
  return copyGroups(parent, (m) => m.kind === PACK_KIND.GIT_PACK && !forkHas.has(m.packHash.toLowerCase()))
}

/**
 * The copies in `manifests` that `keep` accepts, grouped by pack hash, each group in reader
 * order (current maintainers, then writers, then anyone; each by `($createdAt, $id)`), groups
 * ordered by their pack's first upload. Parity: forge-core `fork::plan_manifests`,
 * `own_copy::pin_groups`.
 */
export function copyGroups<C extends ForkCopy>(manifests: readonly C[], keep: (m: C) => boolean): C[][] {
  const byHash = new Map<string, C[]>()
  for (const m of manifests) {
    const hash = m.packHash.toLowerCase()
    if (!keep(m)) continue
    const group = byHash.get(hash)
    if (group === undefined) byHash.set(hash, [m])
    else group.push(m)
  }
  const ordered = [...byHash.values()].map((copies) => {
    const ranked = orderPackCopies(
      copies.map((c) => ({ id: c.documentId, packHash: c.packHash, ownerRole: c.ownerRole ?? null, createdAt: c.createdAt })),
    )
    return ranked.map((r) => copies.find((c) => c.documentId === r.id) as C)
  })
  const first = (g: readonly C[]): { createdAt: number; id: string } =>
    g.reduce(
      (min, m) => (m.createdAt < min.createdAt || (m.createdAt === min.createdAt && m.documentId < min.id) ? { createdAt: m.createdAt, id: m.documentId } : min),
      { createdAt: Number.POSITIVE_INFINITY, id: '' },
    )
  return ordered.sort((a, b) => {
    const fa = first(a)
    const fb = first(b)
    return fa.createdAt - fb.createdAt || (fa.id < fb.id ? -1 : fa.id > fb.id ? 1 : 0)
  })
}

/**
 * The fork's manifest for one parent pack from its `copies` (reader order): the first copy's
 * pack facts, no chunks of the fork's own, and every URI a reader of the parent could use.
 * Null when nothing a fork could name is left. Parity: forge-core `fork::fork_manifest`.
 */
export function forkManifest(forge: ForgeIds, parentRepoId: string, copies: readonly ForkCopy[]): PackManifestInput | null {
  const first = copies[0]
  if (first === undefined) return null
  let uris: string[] = []
  const push = (u: string): void => {
    if (!uris.includes(u)) uris.push(u)
  }
  for (const m of copies) if (m.storage === 0) push(platformLocator(forge, parentRepoId, m.uploader, m.packHash))
  for (const m of copies) for (const u of m.uris) push(u)
  // Private `s3://` locators go first when the list is too long: they only serve readers
  // holding that bucket's profile.
  if (manifestUrisProblem(uris) !== null) uris = uris.filter((u) => !u.startsWith('s3://'))
  const enc = new TextEncoder()
  uris = uris.filter((u) => enc.encode(u).length <= MANIFEST_URI_MAX_LEN).slice(0, MANIFEST_MAX_URIS)
  if (uris.length === 0) return null
  return {
    packHash: first.packHash.toLowerCase(),
    kind: first.kind,
    sizeBytes: first.sizeBytes,
    objectCount: first.objectCount,
    chunkCount: 0,
    storage: 1,
    uris,
    supersedes: first.supersedes,
  }
}

/**
 * A fork's copy of one parent pack: its URIs on the forker's storage that other readers can use.
 * Throws when the pack could not be copied, before anything of it is written. `source` is the
 * pack with its copies in reader order, when the caller has it.
 */
export type CopyPack = (packHash: string, source?: PackManifest) => Promise<readonly string[]>

/**
 * Whether the parent holds this pack on Platform (some copy has `storage` 0): permanent, so a
 * fork never copies it. Parity: forge-core `fork::fork_repo` (`on_platform`).
 */
export function heldOnPlatform(copies: readonly Pick<ForkCopy, 'storage'>[]): boolean {
  return copies.some((m) => m.storage === 0)
}

/**
 * `manifest` naming the forker's own addresses first, then the parent's, each once; when the
 * list is over the manifest's URI budget the parent's private `s3://` locators go, then the
 * tail. Parity: forge-core `own_copy::with_own_first`.
 */
export function withOwnCopy(manifest: PackManifestInput, own: readonly string[]): PackManifestInput {
  const bad = own.find((u) => !isRecordableUri(u))
  if (bad !== undefined) throw new Error(`refusing to record ${bad} on Platform: only public https addresses can be read by others`)
  const enc = new TextEncoder()
  let uris: string[] = []
  for (const u of [...own, ...manifest.uris]) {
    if (!uris.includes(u) && enc.encode(u).length <= MANIFEST_URI_MAX_LEN) uris.push(u)
  }
  if (manifestUrisProblem(uris) !== null) uris = uris.filter((u) => own.includes(u) || !u.startsWith('s3://'))
  return { ...manifest, uris: uris.slice(0, MANIFEST_MAX_URIS) }
}

/** A ref and the tip it resolves to (a diverged ref at its provisional tip), or null. */
export function refTip(ref: Pick<ResolvedRef, 'state'>): string | null {
  const s = ref.state
  if (s.state === 'resolved') return s.oid
  if (s.state === 'diverged') return s.heads[0]?.oid ?? null
  return null
}

/**
 * Whether a fork copies a parent ref: its branches and tags, as on GitHub. A mirror's PR heads
 * (`refs/mirror/pull/<n>/head`, QW3-009: 22 of dips' 27 refs and most of a fork's cost) and any
 * other namespace are the parent's own. Parity: forge-core `fork::forkable_ref`.
 */
export function forkableRef(refName: string): boolean {
  return refName.startsWith('refs/heads/') || refName.startsWith('refs/tags/')
}

/**
 * The refs a fork still needs: every parent branch and tag ({@link forkableRef}) with a tip that
 * the fork does not have at all, or only `onlyBranch` (the default branch, GitHub's "Copy the
 * main branch only"; QW3-010). Parity: forge-core `fork::plan_refs` (`dg repo fork
 * --default-branch-only`), vectors `fork_refs__*`.
 */
export function planRefs(
  parent: readonly Pick<ResolvedRef, 'refName' | 'state'>[],
  fork: readonly Pick<ResolvedRef, 'refName' | 'state'>[],
  onlyBranch?: string,
): { refName: string; oid: string }[] {
  const has = new Set(fork.filter((r) => refTip(r) !== null).map((r) => r.refName))
  const only = onlyBranch === undefined ? null : `refs/heads/${onlyBranch}`
  const out: { refName: string; oid: string }[] = []
  for (const r of parent) {
    if (has.has(r.refName) || !forkableRef(r.refName) || (only !== null && r.refName !== only)) continue
    const oid = refTip(r)
    if (oid !== null) out.push({ refName: r.refName, oid })
  }
  return out
}

/**
 * `refs` with the default branch last: a fork is taken for finished once its default branch has a
 * tip, so one stopped among its other branches must not have it yet. Parity: forge-core
 * `fork::default_branch_last`.
 */
export function defaultBranchLast<R extends { readonly refName: string }>(refs: readonly R[], defaultBranch: string): R[] {
  const last = `refs/heads/${defaultBranch}`
  return [...refs.filter((r) => r.refName !== last), ...refs.filter((r) => r.refName === last)]
}

/** What syncing a fork's branch with its parent's does (GitHub's "Sync fork"). */
export type SyncDecision =
  /** The parent's branch has no tip: nothing to sync with. */
  | 'parentEmpty'
  | 'upToDate'
  /** The fork's branch is behind (or missing): it moves to the parent's tip. The only write. */
  | 'fastForward'
  /** The fork's branch has the parent's tip and commits of its own. */
  | 'ahead'
  /** Both moved, or share no history: never moved; a pull request merges the parent's. */
  | 'diverged'

/**
 * {@link SyncDecision} from the two tips and their ancestry (`forkInParent`: the fork's tip is
 * an ancestor of the parent's; `parentInFork` the other way round). Parity: forge-core
 * `fork::sync_decision`, vectors `fork_sync__*`.
 */
export function syncDecision(forkTip: string | null, parentTip: string | null, forkInParent: boolean, parentInFork: boolean): SyncDecision {
  if (parentTip === null || parentTip === '') return 'parentEmpty'
  if (forkTip === null || forkTip === '') return 'fastForward'
  if (forkTip.toLowerCase() === parentTip.toLowerCase()) return 'upToDate'
  if (forkInParent) return 'fastForward'
  if (parentInFork) return 'ahead'
  return 'diverged'
}

/**
 * The parent branch a fork's default branch syncs with: the parent's default branch (its newest
 * config's, else its repo document's, else `main`, as `dg repo sync` and `dg repo fork` read it)
 * and where it points (null: no commits). Two reads (the parent's config timeline and that one
 * ref), and the repo document only when no config names a branch.
 */
export async function readSyncTarget(sdk: EvoSDK, parent: RepoRef): Promise<{ readonly branch: string; readonly tip: string | null }> {
  const bundle = await readConfigBundle(sdk, parent)
  const branch = bundle.config?.defaultBranch || (await readRepoById(sdk, parent.forge, parent.repoId))?.defaultBranch || 'main'
  return { branch, tip: await branchTip(sdk, parent, branch, bundle.history) }
}

async function branchTip(sdk: EvoSDK, repo: RepoRef, branch: string, history: ConfigBundle['history']): Promise<string | null> {
  const ref = await resolveRefByHash(sdk, repo, bytesToBase64(refNameHash(`refs/heads/${branch}`)), history)
  return ref === null ? null : refTip(ref)
}

/**
 * The branches of `pushes` that still stand where a fork's copy put them: `parent`'s branch of that
 * name is, or once was, at the same tip. The forker signed the copy, so nothing else tells it from
 * a push of their own. The parent's config, and two reads per branch.
 */
export async function copiedFromParent(sdk: EvoSDK, parent: RepoRef, pushes: readonly { readonly refName: string; readonly tip: string }[]): Promise<ReadonlySet<string>> {
  const config = readConfigBundle(sdk, parent)
  const copied = await Promise.all(
    pushes.map(async ({ refName, tip }) => {
      const hash = refNameHash(refName)
      const [updates, { history }] = await Promise.all([readRefUpdates(sdk, parent, bytesToBase64(hash)), config])
      return mergeBaseTips(updates, history, bytesToHex(hash)).historical.some((oid) => oid.toLowerCase() === tip.toLowerCase()) ? [refName] : []
    }),
  )
  return new Set(copied.flat())
}

/** Where `branch` of `repo` points, or null (no such branch). */
export async function readTipToCopy(sdk: EvoSDK, repo: RepoRef, branch: string): Promise<string | null> {
  return branchTip(sdk, repo, branch, (await readConfigBundle(sdk, repo)).history)
}

/**
 * The git packs a fork records already: by any of its current maintainers or writers (`ownerRole`,
 * the uploader's current role in the fork). A copy recorded by someone who is no longer one does
 * not count: its storage may be gone, so the parent's copy is recorded again rather than relied
 * on. Parity: forge-core `fork::recorded_packs`.
 */
export function recordedPacks(fork: readonly Pick<PackManifest, 'kind' | 'packHash' | 'ownerRole'>[]): Set<string> {
  return new Set(
    fork.filter((m) => m.kind === PACK_KIND.GIT_PACK && (m.ownerRole === 'maintainer' || m.ownerRole === 'writer')).map((m) => m.packHash.toLowerCase()),
  )
}

/** The manifests a sync writes: the parent's packs the fork lacks, by reference, and any no fork could name. */
export interface SyncManifests {
  readonly manifests: readonly PackManifestInput[]
  readonly unreferenceable: readonly string[]
  /** Packs (lowercase hashes) the parent holds on Platform ({@link heldOnPlatform}): never copied. */
  readonly onPlatform: ReadonlySet<string>
}

/** {@link SyncManifests} from both repos' manifests. Parity: forge-core `fork::plan_sync_manifests`. */
export function planSyncManifests(parent: RepoRef, parentManifests: readonly PackManifest[], forkManifests: readonly PackManifest[]): SyncManifests {
  const manifests: PackManifestInput[] = []
  const unreferenceable: string[] = []
  const onPlatform = new Set<string>()
  for (const copies of planManifests(parentManifests, recordedPacks(forkManifests))) {
    const input = forkManifest(parent.forge, parent.repoId, copies)
    if (input === null) {
      unreferenceable.push((copies[0] as PackManifest).packHash)
      continue
    }
    manifests.push(input)
    if (heldOnPlatform(copies)) onPlatform.add(input.packHash)
  }
  return { manifests, unreferenceable, onPlatform }
}

/** Read both repos' manifests and plan a sync's ({@link planSyncManifests}); `fork`: the fork's manifests. */
export async function readSyncManifests(sdk: EvoSDK, fork: RepoRef, parent: RepoRef): Promise<SyncManifests & { readonly fork: readonly PackManifest[] }> {
  const [p, f] = await Promise.all([readRepoPackManifests(sdk, parent), readRepoPackManifests(sdk, fork)])
  return { ...planSyncManifests(parent, p, f), fork: f }
}

/**
 * Fast-forward `refName` in `fork` from `forkTip` (null: the branch does not exist) to
 * `parentTip`: the manifests first, then one ref update naming the old tip. The caller decided
 * `fastForward` and checked the signer may move the branch. Refused before any write when some
 * pack has no copy a fork could name. Each write's intent derives from `intent`, so a retry of
 * the same sync finishes it without signing anything twice.
 */
export async function syncFork(
  sdk: EvoSDK,
  auth: WriteAuth,
  fork: RepoRef,
  input: { readonly refName: string; readonly forkTip: string | null; readonly parentTip: string; readonly plan: SyncManifests; readonly intent: string; readonly copy?: CopyPack },
  onProgress?: (done: number, total: number) => void,
): Promise<{ readonly manifestsWritten: number }> {
  if (fork.visibility !== 'public') throw new Error('only a public fork syncs')
  if (input.plan.unreferenceable.length > 0) {
    throw new Error(`${input.plan.unreferenceable.length} of the parent's packs have no copy a fork can reference: push the branch from a full clone instead`)
  }
  const manifests: PackManifestInput[] = []
  for (const planned of input.plan.manifests) {
    manifests.push(input.copy && !input.plan.onPlatform.has(planned.packHash) ? withOwnCopy(planned, await input.copy(planned.packHash)) : planned)
  }
  const total = manifests.length + 1
  let done = 0
  for (const m of manifests) {
    await writePackManifest(sdk, auth, fork, m, `${input.intent}:manifest:${m.packHash}`)
    onProgress?.(++done, total)
  }
  await writeRefUpdate(
    sdk,
    auth,
    fork,
    { refName: input.refName, newOid: input.parentTip, ...(input.forkTip !== null ? { prevOid: input.forkTip } : {}) },
    { intent: `${input.intent}:ref:${input.parentTip}` },
  )
  onProgress?.(++done, total)
  return { manifestsWritten: input.plan.manifests.length }
}

/** The signer's repo named `name`, or null. */
async function ownRepoNamed(sdk: EvoSDK, forge: ForgeIds, owner: string, name: string): Promise<RepoDoc | null> {
  const { documents } = await queryDocumentsWithProof(sdk, {
    dataContractId: forge.core,
    documentTypeName: DOC.repo,
    where: [
      ['$ownerId', '==', owner],
      ['name', '==', name],
    ],
    limit: 1,
  })
  const doc = documents[0]
  return doc === undefined ? null : toRepoDoc(doc)
}

/** Forks of `parentId` (the `forkOf` index), optionally only `owner`'s. */
export async function findForks(sdk: EvoSDK, forge: ForgeIds, parentId: string, owner?: string): Promise<RepoRef[]> {
  const docs = await queryAllDocuments(sdk, {
    dataContractId: forge.core,
    documentTypeName: DOC.repo,
    where: [['forkOf', '==', parentId]],
    orderBy: [['forkOf', 'asc']],
  })
  return docs
    .map(toRepoDoc)
    .filter((d) => owner === undefined || d.ownerId === owner)
    .map((d) => repoRefOf(forge, d))
}

/** What a fork name would do: a new repo, resume an interrupted fork, or clash. */
export type ForkNameCheck = { readonly kind: 'free' } | { readonly kind: 'resume'; readonly repoId: string } | { readonly kind: 'taken' }

export async function checkForkName(sdk: EvoSDK, parent: RepoRef, owner: string, name: string): Promise<ForkNameCheck> {
  const doc = await ownRepoNamed(sdk, parent.forge, owner, normalizeRepoName(name))
  if (doc === null) return { kind: 'free' }
  return doc.forkOf === parent.repoId ? { kind: 'resume', repoId: doc.repoId } : { kind: 'taken' }
}

/** {@link ForkNameCheck}, telling a fork that is `ready` to use from an interrupted one. */
export type ForkCheck = ForkNameCheck | { readonly kind: 'ready'; readonly repoId: string }

/**
 * {@link checkForkName} for the fork dialog. A fork writes its default branch last, so one whose
 * default branch has a tip is ready, whatever its parent pushed since.
 */
export async function checkFork(sdk: EvoSDK, parent: RepoRef, owner: string, name: string): Promise<ForkCheck> {
  const check = await checkForkName(sdk, parent, owner, name)
  if (check.kind !== 'resume') return check
  const fork: RepoRef = { forge: parent.forge, repoId: check.repoId, ownerId: owner, name: normalizeRepoName(name), visibility: 'public' }
  return (await readSyncTarget(sdk, fork)).tip === null ? check : { kind: 'ready', repoId: check.repoId }
}

/** The steps of a fork, in order. */
export type ForkStep = 'repo' | 'maintainer' | 'config' | 'manifests' | 'refs'

/** Progress: a step starting or done, with `n of total` for the counted steps. */
export interface ForkProgress {
  readonly step: ForkStep
  readonly state: 'start' | 'done'
  readonly done?: number
  readonly total?: number
}

/** What a finished fork did. */
export interface ForkResult {
  readonly repoId: string
  readonly name: string
  readonly manifestsWritten: number
  /** Parent packs with no copy a fork could reference; no refs were copied when any. */
  readonly unreferenceable: readonly string[]
  readonly refsWritten: readonly string[]
}

/** What a fork will write: packs to record, and the branches and tags it may copy. */
export interface ForkPlan extends SyncManifests {
  /** All it lacks: the dialog narrows them to the default branch when asked. */
  readonly refs: readonly { readonly refName: string; readonly oid: string }[]
  /** The parent's branches and tags a fork can copy, by name, whether the fork has them or not. */
  readonly parentRefs: readonly { readonly refName: string }[]
  /** The refs the fork has already (none for a new fork). */
  readonly forkRefs: readonly string[]
  /** The default branch an existing fork was made with, whatever its parent's is now; null for a new one, or before its config. */
  readonly defaultBranch: string | null
  /** What still has to be created before anything is copied, in order (none once the fork stands). */
  readonly setup: readonly ('repo' | 'maintainer' | 'config')[]
}

/** {@link ForkPlan} for a new fork of `parent`, or for what `fork` (an existing one) still lacks. */
export async function planFork(sdk: EvoSDK, parent: RepoRef, fork: RepoRef | null = null): Promise<ForkPlan> {
  const [manifests, refs, forkManifests, forkRefs, config, maintainer] = await Promise.all([
    readRepoPackManifests(sdk, parent),
    readRefs(sdk, parent),
    fork === null ? [] : readRepoPackManifests(sdk, fork),
    fork === null ? [] : readRefs(sdk, fork),
    fork === null ? null : readConfigBundle(sdk, fork),
    fork === null ? null : findMembership(sdk, fork, 'maintainer', fork.ownerId),
  ])
  const plan = planSyncManifests(parent, manifests, fork === null ? [] : forkManifests.filter((m) => m.uploader === fork.ownerId))
  const blocked = plan.unreferenceable.length > 0
  return {
    ...plan,
    refs: blocked ? [] : planRefs(refs, forkRefs),
    parentRefs: blocked ? [] : planRefs(refs, []),
    forkRefs: forkRefs.filter((r) => refTip(r) !== null).map((r) => r.refName),
    defaultBranch: config?.config?.defaultBranch || null,
    setup: [...(fork === null ? ['repo' as const] : []), ...(maintainer === null ? ['maintainer' as const] : []), ...(config?.config ? [] : ['config' as const])],
  }
}

/** What the person was shown and agreed to copy: the run does not finish without it. */
export interface ForkExpected {
  /** Parent packs to record (lowercase hashes). */
  readonly packs: readonly string[]
  readonly refs: readonly string[]
}

/** More reads (1.5 s apart) of a parent that does not show everything it did when the fork was priced. */
const PARENT_LAG_RETRIES = 5

/** The fork stopped short of everything it was to copy. Running it again finishes it. */
export class ForkUnfinishedError extends Error {
  constructor(what: string) {
    super(`The fork isn't finished: ${what}. Wait a minute, then finish it; nothing is paid for twice.`)
    this.name = 'ForkUnfinishedError'
  }
}

const forkLock = (fork: Pick<RepoRef, 'forge' | 'ownerId' | 'name'>): string => `forge:fork:${fork.forge.core}:${fork.ownerId}:${fork.name}`

const webLocks = (): LockManager | undefined => (typeof navigator === 'undefined' ? undefined : navigator.locks)

/** One run per fork across this browser's tabs: two would each sign, and pay for, the same refs. */
async function exclusive<T>(fork: Parameters<typeof forkLock>[0], run: () => Promise<T>): Promise<T> {
  const locks = webLocks()
  if (locks === undefined) return run()
  return locks.request(forkLock(fork), { ifAvailable: true }, async (held) => {
    if (held === null) throw new Error('This fork is still being copied in another tab or window. Let it finish there.')
    return run()
  })
}

/** How often {@link watchForkRun} looks for a run: the lock says when one ends, not when one starts. */
const RUN_CHECK_MS = 5_000

/**
 * Tells `onChange` when `fork` is being copied by a tab of this browser (this one included), and
 * again when that run ends, until the returned function is called.
 */
export function watchForkRun(fork: RepoRef, onChange: (running: boolean) => void): () => void {
  const locks = webLocks()
  if (locks === undefined) return () => undefined
  const stop = new AbortController()
  const watch = async (): Promise<void> => {
    while (!stop.signal.aborted) {
      const { held } = await locks.query()
      if (stop.signal.aborted) return
      if (held?.some((l) => l.name === forkLock(fork))) {
        onChange(true)
        await locks.request(forkLock(fork), { mode: 'shared', signal: stop.signal }, () => undefined)
        onChange(false)
      }
      await new Promise((r) => setTimeout(r, RUN_CHECK_MS))
    }
  }
  watch().catch(() => undefined)
  return () => stop.abort()
}

/**
 * Fork `parent` as `name` under the signer. Resumable: rerun with the same name to finish an
 * interrupted fork; nothing is paid for twice. As on GitHub, the fork takes the parent's default
 * branch (QW2-013: it was always `main`) and, unless given another, its description (QW2-062: it
 * was "fork of <owner id>/<name>", which the page's "forked from" line already says).
 */
export async function forkRepoV2(
  sdk: EvoSDK,
  auth: WriteAuth,
  parent: RepoRef,
  input: {
    readonly name: string
    readonly description?: string
    readonly defaultBranch?: string
    /** Copy the default branch alone (GitHub's default), not every branch and tag (QW3-010). */
    readonly defaultBranchOnly?: boolean
    /** Copy each parent pack to the forker's storage first; without it, packs are by reference. */
    readonly copy?: CopyPack
    readonly expected?: ForkExpected
  },
  onProgress?: (p: ForkProgress) => void,
): Promise<ForkResult> {
  // A fork is public: forking a private repo would publish its decrypted names and code.
  if (parent.visibility !== 'public') throw new Error('a private repository cannot be forked')
  const name = normalizeRepoName(input.name)
  const owner = auth.identityId
  if (owner === parent.ownerId && name === parent.name) throw new Error('this repository is yours already; pick another name for the fork')
  return exclusive({ forge: parent.forge, ownerId: owner, name }, () => runFork(sdk, auth, parent, { ...input, name }, onProgress))
}

/** Those of `wanted` that `found` does not hold. */
const missingFrom = (wanted: readonly string[], found: readonly string[]): string[] => {
  const has = new Set(found)
  return wanted.filter((w) => !has.has(w))
}

const shortRef = (refName: string): string => (refName.startsWith('refs/tags/') ? `${refName.slice('refs/tags/'.length)} tag` : `${refName.replace('refs/heads/', '')} branch`)

async function runFork(sdk: EvoSDK, auth: WriteAuth, parent: RepoRef, input: Parameters<typeof forkRepoV2>[3], onProgress: Parameters<typeof forkRepoV2>[4]): Promise<ForkResult> {
  const { name } = input
  const owner = auth.identityId
  const clash = await checkForkName(sdk, parent, owner, name)
  if (clash.kind === 'taken') {
    throw new Error(`you already have a repository named ${name} and it is not a fork of ${parent.name}; pick another name`)
  }

  const created = await createRepo(
    sdk,
    auth,
    parent.forge,
    {
      name,
      ...(input.description ? { description: input.description } : {}),
      ...(input.defaultBranch ? { defaultBranch: input.defaultBranch } : {}),
      forkOf: parent.repoId,
    },
    // A fork never turns members-only content on, so `members` never runs.
    (step, state) => {
      if (step !== 'members') onProgress?.({ step, state })
    },
  )
  const fork: RepoRef = { forge: parent.forge, repoId: created.repoId, ownerId: owner, name, visibility: 'public' }

  onProgress?.({ step: 'manifests', state: 'start' })
  // A node behind lists fewer packs or branches of the parent than the plan did. Copying those alone
  // would end in a fork that looks finished without its code, so the rest is waited for.
  const wanted = input.expected ?? { packs: [], refs: [] }
  const [parentManifests, forkManifests] = await Promise.all([
    retryUntil(() => readRepoPackManifests(sdk, parent), (rows) => missingFrom(wanted.packs, rows.map((m) => m.packHash.toLowerCase())).length === 0, PARENT_LAG_RETRIES),
    readRepoPackManifests(sdk, fork),
  ])
  if (missingFrom(wanted.packs, parentManifests.map((m) => m.packHash.toLowerCase())).length > 0) {
    throw new ForkUnfinishedError(`Platform isn't showing all of ${parent.name}'s code right now`)
  }
  const forkHas = new Set(forkManifests.filter((m) => m.uploader === owner).map((m) => m.packHash.toLowerCase()))
  const plan = planManifests(parentManifests, forkHas)
  const unreferenceable: string[] = []
  let written = 0
  for (const copies of plan) {
    const planned = forkManifest(parent.forge, parent.repoId, copies)
    if (planned === null) {
      unreferenceable.push((copies[0] as PackManifest).packHash)
      continue
    }
    const manifest = input.copy && !heldOnPlatform(copies) ? withOwnCopy(planned, await input.copy(planned.packHash, { ...(copies[0] as PackManifest), copies })) : planned
    await writePackManifest(sdk, auth, fork, manifest, `fork:${fork.repoId}:manifest:${manifest.packHash}`)
    written += 1
    onProgress?.({ step: 'manifests', state: 'start', done: written, total: plan.length })
  }
  onProgress?.({ step: 'manifests', state: 'done', done: written, total: plan.length })

  onProgress?.({ step: 'refs', state: 'start' })
  const refsWritten: string[] = []
  if (unreferenceable.length === 0) {
    const tips = (refs: readonly ResolvedRef[]): string[] => refs.filter((r) => refTip(r) !== null).map((r) => r.refName)
    const [parentRefs, forkRefs] = await Promise.all([
      retryUntil(() => readRefs(sdk, parent), (refs) => missingFrom(wanted.refs, tips(refs)).length === 0, PARENT_LAG_RETRIES),
      readRefs(sdk, fork),
    ])
    const absent = missingFrom(wanted.refs, [...tips(parentRefs), ...tips(forkRefs)])
    if (absent.length > 0) throw new ForkUnfinishedError(`Platform isn't showing ${absent.length === 1 ? `${parent.name}'s ${shortRef(absent[0] as string)}` : `${absent.length} of ${parent.name}'s branches and tags`} right now`)
    const defaultBranch = input.defaultBranch || 'main'
    // An interrupted fork keeps the default branch it was made with, whatever its parent's is now.
    const last = clash.kind === 'resume' ? (await readSyncTarget(sdk, fork)).branch : defaultBranch
    const lastRef = `refs/heads/${last}`
    const offered = tips(parentRefs).includes(lastRef)
    const todo = defaultBranchLast(planRefs(parentRefs, forkRefs, input.defaultBranchOnly === true ? (offered ? last : defaultBranch) : undefined), last)
    // A branch that came back since the plan may be picked instead of the one agreed to: plan again.
    if (missingFrom(wanted.refs, [...tips(forkRefs), ...todo.map((r) => r.refName)]).length > 0) throw new ForkUnfinishedError(`${parent.name}'s branches changed since this was planned`)
    for (const { refName, oid } of todo) {
      await writeRefUpdate(sdk, auth, fork, { refName, newOid: oid }, { intent: `fork:${fork.repoId}:ref:${refName}:${oid}` })
      refsWritten.push(refName)
      onProgress?.({ step: 'refs', state: 'start', done: refsWritten.length, total: todo.length })
    }
  }
  onProgress?.({ step: 'refs', state: 'done', done: refsWritten.length, total: refsWritten.length })
  return { repoId: fork.repoId, name, manifestsWritten: written, unreferenceable, refsWritten }
}
