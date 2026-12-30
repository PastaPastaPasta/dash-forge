/**
 * A PR page's first read, started before the page can ask for it. Two steps, each once, for the
 * newest page only:
 *  - its documents, as soon as Platform answers, by the page's address alone ({@link readPullDocsAhead}):
 *    beside the repo's own read, whichever repo it turns out to be. A private repo's too, sealed as
 *    they are; its page opens them once its session is up;
 *  - a public PR, folded from them as soon as the address resolves to its repo
 *    ({@link readPullAhead}) rather than once the repo's whole home is in (its every ref and pack).
 */

import type { EvoSDK } from '@dashevo/evo-sdk'

import type { Network } from '../constants'
import { contentKey, type RepoAddressParams, type RepoRef } from '../repo'
import { loadPullOrMembersOnly } from './issues-view'
import { onPullChanged, type PullChange } from './pull-changed'
import { readPullDocsAt, type PullDocs } from './pull-docs'

type PullRead = ReturnType<typeof loadPullOrMembersOnly>

/** Older than this, the page reads the PR itself. */
const AHEAD_MS = 30_000

/** One read held for the page that takes it: the newest only, until it is taken, old, or changed in another tab. */
function heldRead<T>(): { hold(value: T, changed: (c: PullChange) => boolean): void; take(is: (value: T) => boolean): T | null } {
  let held: { readonly value: T; readonly stop: () => void } | null = null
  const drop = (): void => {
    held?.stop()
    held = null
  }
  return {
    hold(value, changed) {
      drop()
      const unlisten = onPullChanged((c) => {
        if (changed(c)) drop()
      })
      const expiry = setTimeout(drop, AHEAD_MS)
      const stop = (): void => {
        clearTimeout(expiry)
        unlisten()
      }
      held = { value, stop }
    },
    take(is) {
      const value = held?.value
      if (value === undefined || !is(value)) return null
      drop()
      return value
    },
  }
}

const docsHeld = heldRead<{ readonly network: Network; readonly number: number; readonly read: Promise<PullDocs | null> }>()
const pullHeld = heldRead<{ readonly key: string; readonly read: PullRead }>()

/** Start reading PR `number` of the repo `addr` names, before that repo is known. */
export function readPullDocsAhead(sdk: EvoSDK, addr: RepoAddressParams, number: number, network: Network): void {
  if (!Number.isFinite(number)) return
  const read = readPullDocsAt(sdk, network, addr, number).catch(() => null)
  // Which repo it is is not known yet: a change to that number in any of them reads it again.
  docsHeld.hold({ network, number, read }, (c) => c.network === network && c.number === number)
}

/**
 * The PR (`loadPullOrMembersOnly`), from its documents read ahead when they are this repo's; they
 * answer one read only.
 */
export async function loadPullFirst(sdk: EvoSDK, repo: RepoRef, number: number, network: Network): PullRead {
  const docs = await docsHeld.take((h) => h.network === network && h.number === number)?.read
  return loadPullOrMembersOnly(sdk, repo, number, network, docs != null && docs.repoId === repo.repoId ? { docs } : {})
}

const keyOf = (repo: RepoRef, number: number, network: Network): string => `${network}/${contentKey(repo)}#${number}`

export function readPullAhead(sdk: EvoSDK, repo: RepoRef, number: number, network: Network): void {
  if (repo.visibility !== 'public' || !Number.isFinite(number)) return
  const read = loadPullFirst(sdk, repo, number, network)
  read.catch(() => undefined)
  // Changed in another tab before the page takes it: the page reads the PR itself.
  pullHeld.hold({ key: keyOf(repo, number, network), read }, (c) => c.network === network && c.repoId === repo.repoId && c.number === number)
}

/**
 * The read started ahead for this PR, once, or null (none, too old, or another reader's: a
 * member's session opens more than a public read holds).
 */
export function takePullAhead(repo: RepoRef, number: number, network: Network): PullRead | null {
  const key = keyOf(repo, number, network)
  return pullHeld.take((h) => h.key === key)?.read ?? null
}
