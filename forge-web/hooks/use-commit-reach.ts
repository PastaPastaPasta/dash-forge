'use client'

/**
 * Whether a commit opened by its id is in the default branch's proven history
 * ({@link findInHistory}): the commit page runs the walk on its reader
 * ({@link useCommitReachCheck}), and the Verification card reads it ({@link useCommitReach}).
 */

import { useEffect, useLayoutEffect, useSyncExternalStore } from 'react'

import type { BrowseReader } from '@/lib/browse'
import { repoKey } from '@/lib/repo'
import {
  commitReach,
  findInHistory,
  holdCommitReach,
  pinnedAt,
  reachBase,
  reachKey,
  selectRef,
  settleCommitReach,
  subscribeCommitReach,
  type PinnedReach,
  type RepoHome,
  type ReachBase,
  type ReachResult,
} from '@/lib/view'

/** The walk a page with `pinned` in its URL runs, or null: no pinned commit, a ref's own tip, or no default branch. */
function reachFor(home: RepoHome, pinned: string | undefined): { key: string; base: ReachBase } | null {
  if (pinned === undefined || pinnedAt(pinned, home.branches, home.tags, home.defaultBranch) !== undefined) return null
  const base = reachBase(home.branches, home.defaultBranch)
  return base === null ? null : { key: reachKey(repoKey(home.repo), pinned, base), base }
}

const NO_SUBSCRIPTION = (): (() => void) => () => undefined

/** The card's view of the walk for `pinned`: undefined when none runs or ran on this page. */
export function useCommitReach(home: RepoHome, pinned: string | undefined): PinnedReach | undefined {
  const reach = reachFor(home, pinned)
  const key = reach?.key
  const result = useSyncExternalStore(
    key === undefined ? NO_SUBSCRIPTION : subscribeCommitReach,
    () => (key === undefined ? undefined : commitReach(key)),
    () => undefined,
  )
  return reach === null || result === undefined ? undefined : { name: reach.base.name, state: reach.base.state, result }
}

/**
 * Run the walk for the commit page at `oid` (its URL param): held open (`checking`) while the
 * page is `loading` the commit and while the walk from the default branch's tips to `full`, the
 * commit read, runs. Neither loading nor read (an error): nothing is held, and the card says what
 * it said before. One hold covers both phases, so the card never shows the state in between. A
 * finished walk is kept for the session.
 */
export function useCommitReachCheck(
  reader: BrowseReader | null,
  home: RepoHome,
  oid: string,
  { loading, full }: { readonly loading: boolean; readonly full?: string },
): void {
  const reach = reachFor(home, selectRef(home.branches, home.tags, home.defaultBranch, oid).pinned)
  const key = reach?.key
  const tips = reach?.base.tips
  const active = loading || full !== undefined
  useLayoutEffect(() => {
    if (key === undefined || !active || isSettled(key)) return
    return holdCommitReach(key)
  }, [key, active])
  useEffect(() => {
    if (key === undefined || tips === undefined || reader === null || full === undefined || isSettled(key)) return
    let stopped = false
    findInHistory(reader, full, tips, { stopped: () => stopped })
      .catch((): ReachResult => ({ state: 'not-found', checked: 0, reason: 'unread' }))
      .then((result) => {
        if (!stopped) settleCommitReach(key, result)
      })
    return () => {
      stopped = true
    }
    // `tips` is part of `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, reader, full])
}

function isSettled(key: string): boolean {
  const r = commitReach(key)
  return r !== undefined && r.state !== 'checking'
}
