/**
 * The `/mirror` wizard is resumable (`ux-dx-spec.md` §1(b)): what each step settled is kept in
 * IndexedDB per network and identity, so a closed tab (or a trip to GitHub's settings) picks up
 * where it stopped. Only public facts are kept: names, ids, the chosen storage profile's name,
 * and the runner key's id and limits. Never a private key: the runner key is shown once.
 */

import { idbDelete, idbGet, idbPut } from '../idb'
import type { ResolvedRef } from '../repo/refs'
import type { ActionHome, GithubRepo } from './wizard'

/** A runner key the wizard registered: everything but its private key. */
export interface RunnerKeyRecord {
  /** Negative: the person added a runner key of their own (made with `dg`). */
  readonly keyId: number
  readonly budgetCredits: string
  readonly expiresAt: number
  /** The person ticked "I added it to GitHub" (the page advances only then). */
  readonly saved: boolean
}

export type MirrorWay = 'action' | 'cli'

export interface MirrorProgress {
  readonly way: MirrorWay | null
  /** Null until asked, false for now, true for later. */
  readonly actionLater: boolean | null
  readonly github: GithubRepo | null
  /**
   * The person ticked the rights acknowledgement for this GitHub repository (LEG-10): the
   * wizard writes nothing to Platform before it, and a different repository asks again.
   */
  readonly rightsAcknowledged: boolean
  /**
   * The GitHub repository of the person's own that runs the Action, when they do not maintain
   * the source (null: the source itself). Added later: older records lack it, which means null.
   */
  readonly runner: ActionHome | null
  /** The Forge repository the mirror writes to, once it exists (created here or picked). */
  readonly repo: { readonly repoId: string; readonly name: string; readonly visibility?: 'public' | 'private' } | null
  /** The storage profile's name, or `platform`. */
  readonly storage: string | null
  readonly runnerKey: RunnerKeyRecord | null
  /**
   * The repository's refs ({@link refsFingerprint}) when the workflow step opened, before the
   * workflow could run: the first run is the first change from these. Null until read.
   */
  readonly refsBefore: string | null
  /** The person has added the workflow file on GitHub. */
  readonly workflowAdded: boolean
  /** When the wizard was first opened (ms): the start of the "under 10 minutes" clock. */
  readonly startedAt: number
  /** When this page first saw the mirror's first push on Platform (ms), or null. */
  readonly mirroredAt: number | null
}

export const EMPTY_PROGRESS: MirrorProgress = {
  way: null,
  actionLater: null,
  github: null,
  rightsAcknowledged: false,
  runner: null,
  repo: null,
  storage: null,
  runnerKey: null,
  refsBefore: null,
  workflowAdded: false,
  startedAt: 0,
  mirroredAt: null,
}

/** What an earlier answer invalidates: the workflow names it, and the wait watches for it. */
const DOWNSTREAM = { refsBefore: null, workflowAdded: false, mirroredAt: null } as const

const sameGithub = (a: GithubRepo | null, b: GithubRepo | null): boolean =>
  a?.owner === b?.owner && a?.name === b?.name && Boolean(a?.private) === Boolean(b?.private)

const sameHome = (a: ActionHome | null, b: ActionHome | null): boolean =>
  a?.owner === b?.owner && a?.name === b?.name && a?.defaultBranch === b?.defaultBranch

/**
 * `p` with the answer `patch`. A different GitHub repository also clears the Forge repository;
 * a different GitHub repository, Action repository, Forge repository, storage or runner key clears the workflow
 * and the wait, which were made for the old answer.
 */
export function withAnswer(p: MirrorProgress, patch: Partial<MirrorProgress>): MirrorProgress {
  const next = { ...p, ...patch }
  // The runner key's value was shown once and is saved in the old Action repository's secrets
  // only: the key step asks again (another key, or the one this tab still holds).
  const unsaved = next.runnerKey === null || 'runnerKey' in patch ? next.runnerKey : { ...next.runnerKey, saved: false }
  // A different GitHub repository is acknowledged afresh, unless the patch carries the answer.
  // An older page's "Later" answer belonged to the old repository too: the new one is set up here.
  if ('github' in patch && !sameGithub(p.github, next.github)) return { ...next, rightsAcknowledged: 'rightsAcknowledged' in patch ? next.rightsAcknowledged : false, runner: 'runner' in patch ? next.runner : null, actionLater: 'actionLater' in patch ? next.actionLater : null, repo: null, runnerKey: unsaved, ...DOWNSTREAM }
  if ('runner' in patch && !sameHome(next.runner, p.runner)) {
    return { ...next, ...DOWNSTREAM, runnerKey: unsaved }
  }
  const changed =
    ('repo' in patch && next.repo?.repoId !== p.repo?.repoId) ||
    ('storage' in patch && next.storage !== p.storage) ||
    ('runnerKey' in patch && next.runnerKey?.keyId !== p.runnerKey?.keyId)
  // A patch that states the baseline itself (a repository just created has no refs) keeps it.
  return changed ? { ...next, ...DOWNSTREAM, ...('refsBefore' in patch ? { refsBefore: next.refsBefore } : {}) } : next
}

/**
 * The progress to show once this identity's `saved` record has loaded. Nothing saved: a fresh
 * start that keeps only the GitHub repository checked before signing in (never another
 * identity's answers). A repository checked before signing in wins over a saved one.
 */
export function resumed(now: MirrorProgress, saved: MirrorProgress | null, openedAt: number): MirrorProgress {
  if (saved === null) return { ...EMPTY_PROGRESS, way: now.way, github: now.github, rightsAcknowledged: now.github !== null && now.rightsAcknowledged, startedAt: now.github !== null && now.startedAt ? now.startedAt : openedAt }
  const picked = now.way === null ? saved : withAnswer(saved, { way: now.way })
  return now.github !== null ? withAnswer(picked, now.rightsAcknowledged ? { github: now.github, rightsAcknowledged: true } : { github: now.github }) : picked
}

/**
 * A repository's resolved branches and tags, as one comparable string. Unborn or diverged refs
 * are left out: a node that has not caught up could show one differently from the next read.
 */
export function refsFingerprint(refs: readonly ResolvedRef[]): string {
  return refs
    .flatMap((r) => (r.state.state === 'resolved' ? [`${r.refName} ${r.state.oid}`] : []))
    .sort()
    .join('\n')
}

/** `networkKey`: `devnet-sakura`, not `devnet`, so a devnet reset does not resume old progress. */
const key = (networkKey: string, identityId: string): string => `mirror-wizard:${networkKey}:${identityId}`

/** The saved progress, or null. A record from an older shape is filled in with the defaults. */
export async function loadMirrorProgress(networkKey: string, identityId: string): Promise<MirrorProgress | null> {
  const v = await idbGet<MirrorProgress>('journal', key(networkKey, identityId))
  if (!v || typeof v !== 'object' || !('startedAt' in v)) return null
  const progress = { ...EMPTY_PROGRESS, ...v }
  if (!('way' in v) && progress.github !== null && progress.rightsAcknowledged) {
    return { ...progress, way: 'action', actionLater: progress.runnerKey !== null || progress.storage !== null || progress.workflowAdded ? false : null }
  }
  return progress
}

export function saveMirrorProgress(networkKey: string, identityId: string, progress: MirrorProgress): Promise<void> {
  return idbPut('journal', key(networkKey, identityId), progress)
}

export function clearMirrorProgress(networkKey: string, identityId: string): Promise<void> {
  return idbDelete('journal', key(networkKey, identityId))
}
