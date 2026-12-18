'use client'

/**
 * Whether a commit opened by its id is in a branch's proven history ({@link findInHistory}): the
 * branch whose history it was opened from (`?branch=`, the commit log's links), else the default
 * branch. The commit page runs the walk on its reader ({@link useCommitReachCheck}), and the
 * Verification card reads it ({@link useCommitReach}).
 */

import { useEffect, useLayoutEffect, useSyncExternalStore } from 'react'

import type { BrowseReader } from '@/lib/browse'
import { useSdk } from '@/hooks/use-sdk'
import { useParam } from '@/hooks/use-query-param'
import { repoKey } from '@/lib/repo'
import {
  commitReach,
  holdCommitReach,
  pinnedAt,
  reachBase,
  reachKey,
  runCommitReach,
  selectRef,
  subscribeCommitReach,
  type PinnedReach,
  type RepoHome,
  type ReachBase,
} from '@/lib/view'

/**
 * The view of the commit page with `pinned` in its URL, or null: no pinned commit, a ref's own
 * tip, or no branch to look in. `branch`: the `?branch=` it was opened from, when the repo has it.
 */
function reachFor(home: RepoHome, pinned: string | undefined, network: string, branch: string): { view: string; base: ReachBase; repo: string } | null {
  if (pinned === undefined || pinnedAt(pinned, home.branches, home.tags, home.defaultBranch) !== undefined) return null
  const base = (branch !== '' ? reachBase(home.branches, branch) : null) ?? reachBase(home.branches, home.defaultBranch)
  const repo = `${network}|${repoKey(home.repo)}`
  return base === null ? null : { view: reachKey(repo, pinned, base), base, repo }
}

const NO_SUBSCRIPTION = (): (() => void) => () => undefined

/** The card's view of the walk for `pinned`: undefined when no commit page holds it open. */
export function useCommitReach(home: RepoHome, pinned: string | undefined): PinnedReach | undefined {
  const { network } = useSdk()
  const reach = reachFor(home, pinned, network, useParam('branch'))
  const view = reach?.view
  const result = useSyncExternalStore(
    view === undefined ? NO_SUBSCRIPTION : subscribeCommitReach,
    () => (view === undefined ? undefined : commitReach(view)),
    () => undefined,
  )
  return reach === null || result === undefined ? undefined : { name: reach.base.name, state: reach.base.state, result }
}

/**
 * Run the walk for the commit page at `oid` (its URL param): the page's view is held open
 * (`checking`) while it is `loading` the commit, and once it read it, bound to `full`, the
 * commit's full id, and the walk from the branch's tips to it. Neither loading nor read
 * (an error, such as an ambiguous short id): nothing is held, and the card says what it said
 * before. One hold covers both phases, so the card never shows the state in between. A finished
 * walk is kept for the session; leaving the page stops one still running.
 */
export function useCommitReachCheck(
  reader: BrowseReader | null,
  home: RepoHome,
  oid: string,
  { loading, full }: { readonly loading: boolean; readonly full?: string },
): void {
  const { network } = useSdk()
  const pinned = selectRef(home.branches, home.tags, home.defaultBranch, oid).pinned
  const reach = reachFor(home, pinned, network, useParam('branch'))
  // Only the commit the URL names: an annotated tag's id peels to a commit, which vouches for the commit, not the tag.
  full = full !== undefined && pinned !== undefined && full.toLowerCase().startsWith(pinned.toLowerCase()) ? full : undefined
  const view = reach?.view
  const tips = reach?.base.tips
  const walk = reach !== null && full !== undefined ? reachKey(reach.repo, full, reach.base) : undefined
  const active = loading || full !== undefined
  useLayoutEffect(() => {
    if (view === undefined || !active) return
    return holdCommitReach(view, walk ?? null)
  }, [view, walk, active])
  useEffect(() => {
    if (walk === undefined || tips === undefined || reader === null || full === undefined) return
    return runCommitReach(walk, reader, full, tips)
    // `tips` is part of `walk`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walk, reader, full])
}
