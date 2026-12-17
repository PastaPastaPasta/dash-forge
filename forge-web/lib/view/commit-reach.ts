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
 * small session store ({@link commitReach}). A walk is keyed by the repo, the full id the page
 * resolved and the tips walked, never by the id as the URL names it: a short id may name another
 * commit later, or several. The card finds a walk only through the page that holds the URL's id
 * open, and only once that page resolved it.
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

const TIMED_OUT = Symbol('timed out')

/** `read`, or {@link TIMED_OUT} once `ms` pass or `signal` aborts first. */
function within<T>(read: Promise<T>, ms: number, signal: AbortSignal | undefined): Promise<T | typeof TIMED_OUT> {
  read.catch(() => undefined)
  return new Promise((resolve, reject) => {
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve(TIMED_OUT)
    }
    const timer = setTimeout(done, Math.max(0, ms))
    signal?.addEventListener('abort', done)
    read.then(
      (v) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        resolve(v)
      },
      (e: unknown) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        reject(e)
      },
    )
  })
}

/**
 * Walk parents breadth-first from `tips` (every parent, each commit once) looking for `target`,
 * reading at most `max` commits within `budgetMs`. A read still pending at the deadline ends the
 * walk as reaching the cap. `signal` ends the walk early (the page went away): no read starts
 * after it, and what the walk returns then is never published.
 */
export async function findInHistory(
  reader: ObjectReader,
  target: string,
  tips: readonly string[],
  {
    max = REACH_MAX_COMMITS,
    budgetMs = REACH_BUDGET_MS,
    signal,
  }: { readonly max?: number; readonly budgetMs?: number; readonly signal?: AbortSignal } = {},
): Promise<ReachResult> {
  const until = Date.now() + budgetMs
  const want = target.toLowerCase()
  const seen = new Set(tips.map((t) => t.toLowerCase()))
  let frontier = [...seen]
  let checked = 0
  let unread = false
  const stopped = (): boolean => signal?.aborted === true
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
          const commit = await within(readCommit(walker, oid), until - Date.now(), signal)
          if (commit === TIMED_OUT) return { state: 'not-found', checked, reason: stopped() ? 'unread' : 'cap' }
          parents = commit.parents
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

/**
 * A store key: the repo, a commit id and the tips walked. With the id as the URL names it, the
 * page's view of it ({@link holdCommitReach}); with the full id the page resolved, a walk.
 */
export function reachKey(repoKey: string, oid: string, base: ReachBase): string {
  return `${repoKey}|${oid.toLowerCase()}|${base.tips.join(',')}`
}

const CHECKING: CommitReach = { state: 'checking' }
/** Finished walks kept for the session (back and forward costs nothing), oldest dropped first. */
const MAX_KEPT = 200
const results = new Map<string, ReachResult>()
/** Per view, the walk each page holding it open resolved its id to (null: still resolving). */
const views = new Map<string, Array<{ readonly walk: string | null }>>()
const running = new Map<string, { readonly stop: AbortController; users: number }>()
const listeners = new Set<() => void>()

function notify(): void {
  for (const l of listeners) l()
}

/**
 * What the card says for `view`: undefined when no page holds it open; `checking` while the page
 * resolves the id or walks; else the walk's result, for the full id the page resolved last.
 */
export function commitReach(view: string): CommitReach | undefined {
  const holders = views.get(view)
  if (holders === undefined) return undefined
  const walk = holders.findLast((h) => h.walk !== null)?.walk
  return (walk == null ? undefined : results.get(walk)) ?? CHECKING
}

export function subscribeCommitReach(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/**
 * Hold `view` open until the returned release: the card says Checking… rather than Partly
 * verified for a moment. `walk`: the key of the walk for the full id the page resolved the URL's
 * id to (null while it resolves); the card reads that walk's result, and no other.
 */
export function holdCommitReach(view: string, walk: string | null = null): () => void {
  const holder = { walk }
  views.set(view, [...(views.get(view) ?? []), holder])
  notify()
  let released = false
  return () => {
    if (released) return
    released = true
    const left = (views.get(view) ?? []).filter((h) => h !== holder)
    if (left.length > 0) views.set(view, left)
    else views.delete(view)
    notify()
  }
}

export function settleCommitReach(walk: string, result: ReachResult): void {
  results.delete(walk)
  results.set(walk, result)
  if (results.size > MAX_KEPT) results.delete(results.keys().next().value as string)
  notify()
}

/**
 * Run the walk `walk` (from `tips` to `target`, the full id) unless it finished or runs: one walk
 * per key, shared by every caller until the last one releases it, which stops it (no read starts
 * after that, and it publishes nothing).
 */
export function runCommitReach(walk: string, reader: ObjectReader, target: string, tips: readonly string[], opts: { readonly budgetMs?: number; readonly max?: number } = {}): () => void {
  if (results.has(walk)) return () => undefined
  let run = running.get(walk)
  if (run === undefined) {
    const started = { stop: new AbortController(), users: 0 }
    run = started
    running.set(walk, started)
    findInHistory(reader, target, tips, { ...opts, signal: started.stop.signal })
      .catch((): ReachResult => ({ state: 'not-found', checked: 0, reason: 'unread' }))
      .then((result) => {
        if (started.stop.signal.aborted) return
        running.delete(walk)
        settleCommitReach(walk, result)
      })
  }
  const shared = run
  shared.users++
  let released = false
  return () => {
    if (released) return
    released = true
    if (--shared.users > 0) return
    shared.stop.abort()
    if (running.get(walk) === shared) running.delete(walk)
  }
}

/** Test hook: forget every walk, stopping those running. */
export function resetCommitReach(): void {
  for (const run of running.values()) run.stop.abort()
  running.clear()
  results.clear()
  views.clear()
  notify()
}
