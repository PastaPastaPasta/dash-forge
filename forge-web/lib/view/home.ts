/**
 * The signed-in home on `/` (wave 20): a returning user sees their own work, not the marketing
 * landing. Pure helpers here; the page is `components/home-page.tsx`.
 */

import type { Network } from '../constants'
import type { DiscoveredRepo } from './discovery'
import type { InboxThread } from './inbox'
import type { RowState } from './thread-state'

/** The `localStorage` key `lib/auth/last-identity.ts` keeps (read only, never written here). */
const LAST_IDENTITY_KEY = 'forge:last-identity:'

/** The `<html>` attribute set while a browser that signed in before is still deciding which home to show. */
export const RETURNING_ATTR = 'data-returning'

/** How long the landing stays hidden at most, should the app never start. */
export const RETURNING_HIDE_MS = 4_000

/**
 * An inline script for the static `/`: in a browser that has signed in on `network` before, it
 * hides the marketing landing before the first paint ({@link RETURNING_ATTR}, see globals.css) so
 * a signed-in user does not see it flash while the app works out the session. The app drops the
 * attribute once it knows; the timeout drops it should the app never start.
 */
export function returningHomeScript(network: Network): string {
  const key = JSON.stringify(LAST_IDENTITY_KEY + network)
  const attr = JSON.stringify(RETURNING_ATTR)
  return `(function(){try{if(!localStorage.getItem(${key}))return}catch(e){return}var d=document.documentElement;d.setAttribute(${attr},'');setTimeout(function(){d.removeAttribute(${attr})},${RETURNING_HIDE_MS})})();`
}

/** The repos shown on the home at most; the rest are on Explore. */
export const HOME_REPOS = 6

/** Threads listed under "Needs you" and under "Recent activity" at most. */
export const HOME_THREADS = 5

/**
 * The repos I own or belong to, most recently pushed first, then by name; a repo in both lists
 * (never, but cheap to guard) once.
 */
export function homeRepos(owned: readonly DiscoveredRepo[], member: readonly DiscoveredRepo[], max = HOME_REPOS): DiscoveredRepo[] {
  const seen = new Set<string>()
  const all = [...owned, ...member].filter((r) => !seen.has(r.key) && seen.add(r.key))
  return all
    .sort((a, b) => (b.pushedAt ?? 0) - (a.pushedAt ?? 0) || a.name.localeCompare(b.name))
    .slice(0, max)
}

/**
 * What the home knows of its threads' states: `states` for the icons, and `read`, the threads
 * whose state was read since their newest item (with a state or none).
 */
export interface HomeStates {
  readonly states: ReadonlyMap<string, RowState>
  readonly read: ReadonlySet<string>
}

const NONE: HomeStates = { states: new Map(), read: new Set() }

/** Whether a thread's issue or PR is merged or closed as of its newest item: nothing in it waits on me any more. */
export function threadFinished(t: InboxThread, { states, read }: HomeStates): boolean {
  if (t.target === undefined || !read.has(t.key)) return false
  const s = states.get(t.key)
  return s === 'done' || s === 'closed'
}

/**
 * The two lists: unread threads still open (`unread`, `needsTotal` past the cap), and the most
 * recent of the rest, read or finished (`recent`). `unreadTotal` counts every unread thread, as
 * the bell does.
 */
export function homeThreads(
  threads: readonly InboxThread[],
  known: HomeStates = NONE,
  max = HOME_THREADS,
): { readonly unread: InboxThread[]; readonly unreadTotal: number; readonly needsTotal: number; readonly recent: InboxThread[] } {
  const needs = threads.filter((t) => t.unread > 0 && !threadFinished(t, known))
  return {
    unread: needs.slice(0, max),
    unreadTotal: threads.filter((t) => t.unread > 0).length,
    needsTotal: needs.length,
    recent: threads.filter((t) => t.unread === 0 || threadFinished(t, known)).slice(0, max),
  }
}

/** The threads whose state the home reads: every unread one (it may be finished), and the read ones it can list. */
export function homeStateThreads(threads: readonly InboxThread[], max = HOME_THREADS): InboxThread[] {
  return [...threads.filter((t) => t.unread > 0), ...threads.filter((t) => t.unread === 0).slice(0, max)]
}

/**
 * Whether "Needs you" may still change once more states are read: an unread issue or PR thread's
 * state is unknown before the first `max` unread threads known to be open.
 */
export function homeStatesPending(threads: readonly InboxThread[], known: HomeStates, max = HOME_THREADS): boolean {
  let open = 0
  for (const t of threads) {
    if (t.unread === 0) continue
    if (t.target !== undefined && !known.read.has(t.key)) return true
    if (!threadFinished(t, known) && ++open >= max) return false
  }
  return false
}

/** How long the home's first lists wait at most for those states, so rows don't move after they show. */
export const HOME_STATE_HOLD_MS = 2_500

/**
 * The one primary action at the top of the home: what is new, else a new repo. A locked session
 * has none here: the header's Unlock is it.
 */
export type HomeAction = { readonly kind: 'notifications'; readonly unread: number } | { readonly kind: 'new' }

export function homeAction(unreadThreads: number): HomeAction {
  return unreadThreads > 0 ? { kind: 'notifications', unread: unreadThreads } : { kind: 'new' }
}
