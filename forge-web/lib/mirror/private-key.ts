/**
 * Private-repository helpers for the `/mirror` wizard:
 * - {@link exportPrivateRepoKey}: unwraps this single private repository's current write-epoch
 *   key in memory, formats `dfrk1:<repoId>:<epoch>:<64-hex>` for `DASH_FORGE_REPO_KEY`, and wipes
 *   the raw bytes before returning. The identity's `ENCRYPTION` key never leaves the vault.
 * - {@link readMirrorRefs}: reads branches and tags for a public or private mirror destination
 *   (attaching the unlocked private session when the destination is private).
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { encryptionKeyState, encryptionOps } from '@/lib/auth/encryption-key'
import type { Network } from '@/lib/constants'
import type { ForgeIds } from '@/lib/deployments'
import { contractOf, DOC, readRefs, resolveAnyRepoWith, type RepoRef, type ResolvedRef } from '@/lib/repo'
import { ownRawEpochKey } from '@/lib/repo/private-members'
import { loadPrivateSessionCached, loadPrivateSessionUncached, sessionUnwrapper } from '@/lib/repo/private-session'
import type { WriteAuth } from '@/lib/sdk'
import { dfrk1 } from './wizard'
import { refsFingerprint } from './progress'

export type ExportedRepoKey =
  | { readonly status: 'ok'; readonly value: string; readonly epoch: number }
  | { readonly status: 'locked' }
  | { readonly status: 'none' }
  | { readonly status: 'error'; readonly reason: string }

/**
 * Unwrap the current write-epoch key of private `repo` and format it as `dfrk1:`.
 * Never stores the key; wipes raw bytes immediately.
 */
export async function exportPrivateRepoKey(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  network: Network,
): Promise<ExportedRepoKey> {
  const state = await encryptionKeyState(network, auth.identityId)
  if (state === 'locked') return { status: 'locked' }
  if (state === 'none') return { status: 'none' }
  const ops = await encryptionOps(sdk, network, auth.identityId, contractOf(repo.forge, DOC.repoKey))
  if (ops === null) return { status: 'locked' }
  const session = await loadPrivateSessionUncached(sdk, repo, network, auth.identityId, sessionUnwrapper(ops))
  try {
    const epoch = session.resolution.writeEpoch
    if (epoch === null) {
      return {
        status: 'error',
        reason: 'This private repository has no usable write epoch right now. Check its Keys settings or run `dg repo keys repair`.',
      }
    }
    const raw = await ownRawEpochKey(session, { sdk, auth, repo, network, ops }, epoch)
    try {
      return { status: 'ok', value: dfrk1(repo.repoId, epoch, raw), epoch }
    } finally {
      raw.fill(0)
    }
  } finally {
    session.close()
  }
}

export interface MirrorRefsResult {
  readonly refs: readonly ResolvedRef[] | null
  readonly visibility: 'public' | 'private'
  readonly locked: boolean
  readonly keyState?: 'open' | 'locked' | 'none'
}

/**
 * Hash a private repository's resolved refs before storing `refsBefore` in IndexedDB so
 * plaintext private branch and tag names are never persisted outside the vault.
 */
export async function privateRefsFingerprint(refs: readonly ResolvedRef[]): Promise<string> {
  const raw = refsFingerprint(refs)
  if (raw === '') return ''
  const bytes = new TextEncoder().encode(raw)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
  return `sha256:${hex}`
}

/**
 * Read resolved branches and tags of the mirror destination. For a private destination, uses the
 * unlocked private session so encrypted ref names decrypt; returns `refs: null` if the tab lacks
 * an unlocked encryption key.
 */
export async function readMirrorRefs(
  sdk: EvoSDK,
  forge: ForgeIds,
  network: Network,
  identity: string,
  repo: { readonly repoId: string; readonly name: string },
): Promise<MirrorRefsResult | null> {
  const resolved = await resolveAnyRepoWith(sdk, forge, { owner: identity, name: repo.name, repoId: repo.repoId })
  if (!resolved) return null
  if (resolved.repo.visibility !== 'private') {
    return { refs: await readRefs(sdk, resolved.repo), visibility: 'public', locked: false }
  }
  const state = await encryptionKeyState(network, identity)
  if (state !== 'open') {
    return { refs: null, visibility: 'private', locked: state === 'locked', keyState: state }
  }
  const ops = await encryptionOps(sdk, network, identity, contractOf(forge, DOC.repoKey))
  if (ops === null) {
    return { refs: null, visibility: 'private', locked: true, keyState: 'locked' }
  }
  const session = await loadPrivateSessionCached(sdk, resolved.repo, network, identity, sessionUnwrapper(ops))
  const refs = await readRefs(sdk, { ...resolved.repo, session }, undefined, Promise.resolve(session.configHistory))
  return { refs, visibility: 'private', locked: false, keyState: 'open' }
}
