/**
 * Whether a commit opened by its id is in a proven branch's history (view glue), for the
 * Verification card's tip row.
 *
 * A branch's tip is proven against Platform, and every git object is hash-checked as it is read:
 * a commit names its parents by id, so a commit met by walking parents from the proven tip is the
 * one the branch's history holds, vouched for by the same proof as the tip's own tree and blobs.
 * The walk is bounded ({@link REACH_MAX_COMMITS}); a commit past it is not claimed.
 *
 * The page that reads the commit runs the walk on its reader; the card reads the result from a
 * small session store ({@link commitReach}), keyed by the repo, the pinned id and the tips walked.
 */

import type { ResolvedRef } from '../repo'
import type { RefState } from '../rules'
import { historyWalker } from './commit-log'
import { findBranch, headOidsOf } from './refs'
import { readCommit, type ObjectReader } from './tree-nav'

/** Commits a walk reads at most before it stops claiming anything. */
export const REACH_MAX_COMMITS = 1000
/** How long a walk may read, so slow storage cannot keep the card on Checking… for long. */
export const REACH_BUDGET_MS = 10_000

/**
 * A walk's outcome. `back`: the fewest parent steps from a tip. `reason` of a commit not found:
 * the whole history was walked (`end`), the cap or the time budget was reached (`cap`), or some
 * commits could not be read (`unread`).
 */
export type CommitReach =
  | { readonly state: 'checking' }
  | { readonly state: 'found'; readonly back: number }
  | { readonly state: 'not-found'; readonly checked: number; readonly reason: 'end' | 'cap' | 'unread' }

export type ReachResult = Exclude<CommitReach, { state: 'checking' }>

/**
 * Walk parents breadth-first from `tips` (every parent, each commit once) looking for `target`,
 * reading at most `max` commits within `budgetMs`. `stopped` ends the walk early (the page went
 * away); what it returns then is never published.
 */
export async function findInHistory(
  reader: ObjectReader,
  target: string,
  tips: readonly string[],
  {
    max = REACH_MAX_COMMITS,
    budgetMs = REACH_BUDGET_MS,
    stopped = () => false,
  }: { readonly max?: number; readonly budgetMs?: number; readonly stopped?: () => boolean } = {},
): Promise<ReachResult> {
  const until = Date.now() + budgetMs
  const want = target.toLowerCase()
  const seen = new Set(tips.map((t) => t.toLowerCase()))
  let frontier = [...seen]
  let checked = 0
  let unread = false
  const walker = historyWalker(reader)
  try {
    for (let back = 0; frontier.length > 0; back++) {
      if (frontier.includes(want)) return { state: 'found', back }
      const next: string[] = []
      for (const oid of frontier) {
        if (checked >= max || (checked > 0 && Date.now() >= until)) return next.includes(want) ? { state: 'found', back: back + 1 } : { state: 'not-found', checked, reason: 'cap' }
        if (stopped()) return { state: 'not-found', checked, reason: 'unread' }
        checked++
        let parents: readonly string[]
        try {
          parents = (await readCommit(walker, oid)).parents
        } catch {
          unread = true
          continue
        }
        for (const p of parents) {
          const id = p.toLowerCase()
          if (!seen.has(id)) {
            seen.add(id)
            next.push(id)
          }
        }
      }
      frontier = next
    }
  } finally {
    walker.flush?.()
  }
  return { state: 'not-found', checked, reason: unread ? 'unread' : 'end' }
}

/** The ref a pinned commit is looked for in: the default branch, with every live head of it. */
export interface ReachBase {
  readonly name: string
  readonly state: RefState
  readonly tips: readonly string[]
}

export function reachBase(branches: readonly ResolvedRef[], defaultBranch: string): ReachBase | null {
  const ref = findBranch(branches, defaultBranch)
  const tips = headOidsOf(ref)
  return ref === undefined || tips.length === 0 ? null : { name: defaultBranch, state: ref.state, tips }
}

/** The store key of one walk: the repo, the commit as the URL names it, and the tips walked. */
export function reachKey(repoKey: string, pinned: string, base: ReachBase): string {
  return `${repoKey}|${pinned.toLowerCase()}|${base.tips.join(',')}`
}

const CHECKING: CommitReach = { state: 'checking' }
/** Finished walks kept for the session (back and forward costs nothing), oldest dropped first. */
const MAX_KEPT = 200
const results = new Map<string, ReachResult>()
const holds = new Map<string, number>()
const listeners = new Set<() => void>()

function notify(): void {
  for (const l of listeners) l()
}

/** The walk for `key`: its result, `checking` while a page holds it open, else undefined (none runs). */
export function commitReach(key: string): CommitReach | undefined {
  return results.get(key) ?? (holds.has(key) ? CHECKING : undefined)
}

export function subscribeCommitReach(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/**
 * Mark `key`'s walk as running (the page is still reading the commit, or walking) until the
 * returned release: the card then says Checking… rather than Partly verified for a moment.
 */
export function holdCommitReach(key: string): () => void {
  holds.set(key, (holds.get(key) ?? 0) + 1)
  notify()
  let released = false
  return () => {
    if (released) return
    released = true
    const n = (holds.get(key) ?? 1) - 1
    if (n > 0) holds.set(key, n)
    else holds.delete(key)
    notify()
  }
}

export function settleCommitReach(key: string, result: ReachResult): void {
  results.delete(key)
  results.set(key, result)
  if (results.size > MAX_KEPT) results.delete(results.keys().next().value as string)
  notify()
}

/** Test hook: forget every walk. */
export function resetCommitReach(): void {
  results.clear()
  holds.clear()
  notify()
}
