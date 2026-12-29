/**
 * A PR page's first read, started as soon as the page's address resolves to a repo rather than
 * once the repo's whole home is in (its every ref and pack): the two run side by side, and the
 * page takes the read when it opens. Public repos only: a private one's needs its session.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'

import type { Network } from '../constants'
import { contentKey, type RepoRef } from '../repo'
import { loadPullOrMembersOnly } from './issues-view'

type PullRead = ReturnType<typeof loadPullOrMembersOnly>

/** Older than this, the page reads the PR itself. */
const AHEAD_MS = 30_000

/** One page opens at a time: the newest read only. */
let ahead: { readonly key: string; readonly at: number; readonly read: PullRead } | null = null

const keyOf = (repo: RepoRef, number: number, network: Network): string => `${network}/${contentKey(repo)}#${number}`

export function readPullAhead(sdk: EvoSDK, repo: RepoRef, number: number, network: Network): void {
  if (repo.visibility !== 'public' || !Number.isFinite(number)) return
  const read = loadPullOrMembersOnly(sdk, repo, number, network)
  read.catch(() => undefined)
  ahead = { key: keyOf(repo, number, network), at: Date.now(), read }
}

/**
 * The read started ahead for this PR, once, or null (none, too old, or another reader's: a
 * member's session opens more than a public read holds).
 */
export function takePullAhead(repo: RepoRef, number: number, network: Network): PullRead | null {
  const held = ahead
  if (held === null || held.key !== keyOf(repo, number, network)) return null
  ahead = null
  return Date.now() - held.at < AHEAD_MS ? held.read : null
}
