/**
 * The chain time an issue or PR page's read shows (wave 20): the newest `$createdAt` (or edit) among
 * the thread documents it returned. Every inbox item of a thread is one of those documents (the
 * issue or patch, a comment, an event, a transition, a review), so the page has shown everything
 * up to then. The device clock is never used: it may be fast (`CLOCK_TOLERANCE_MS`), and a node
 * a few blocks behind shows the thread as of an earlier time.
 */

import type { IssueThread, MembersOnlyTarget, PullThread } from './issues-view'

type Read = IssueThread | PullThread | MembersOnlyTarget

/** The newest document time `read` shows, or null when it shows none. */
export function threadSeenAt(read: Read | null | undefined): number | null {
  if (read === null || read === undefined) return null
  let at = -Infinity
  const see = (t: number | undefined | null): void => {
    if (typeof t === 'number' && Number.isFinite(t) && t > at) at = t
  }
  if ('issue' in read) {
    see(read.issue.createdAt)
    see(read.issue.updatedAt)
  }
  if ('pull' in read) {
    see(read.pull.createdAt)
    see(read.pull.updatedAt)
    for (const c of read.comments) see(c.createdAt)
    for (const r of read.reviews) see(r.createdAt)
  }
  if ('placeholder' in read) {
    see(read.placeholder.createdAt)
    see(read.stateAt)
  }
  for (const t of read.timeline ?? []) {
    see(t.at)
    if (t.kind === 'review') for (const c of t.comments) see(c.createdAt)
  }
  for (const m of read.membersOnly ?? []) see(m.item.createdAt)
  return at === -Infinity ? null : at
}
