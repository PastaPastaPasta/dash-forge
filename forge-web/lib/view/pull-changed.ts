/**
 * A pull request page tells this browser's other tabs when a write it made has shown (merged,
 * closed, commented…), so a tab still showing the PR reads it again instead of offering a Merge
 * that is already done. Same-origin `BroadcastChannel` only: nothing leaves the browser.
 */

export interface PullChange {
  readonly network: string
  readonly repoId: string
  readonly number: number
  /** Where the PR stands after the write. */
  readonly state: PullStanding
}

export type PullStanding = 'open' | 'closed' | 'merged'

export function standingOf(state: { readonly open: boolean; readonly merged: boolean }): PullStanding {
  return state.merged ? 'merged' : state.open ? 'open' : 'closed'
}

const CHANNEL = 'forge.pull-changed'

/** How long a tab is hidden before it reads the PR again on coming back. */
export const STALE_AFTER_HIDDEN_MS = 30_000

function isChange(v: unknown): v is PullChange {
  if (typeof v !== 'object' || v === null) return false
  const r = v as Record<string, unknown>
  return typeof r['network'] === 'string' && typeof r['repoId'] === 'string' && typeof r['number'] === 'number' && (r['state'] === 'open' || r['state'] === 'closed' || r['state'] === 'merged')
}

function channel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null
  try {
    return new BroadcastChannel(CHANNEL)
  } catch {
    return null
  }
}

let sender: BroadcastChannel | null | undefined
/** This tab: its own sender is another channel object, which its listener would hear. */
const TAB = Math.random().toString(36).slice(2)

/** Tell the other tabs (never this one) that `change.number` changed. */
export function announcePullChanged(change: PullChange): void {
  if (sender === undefined) sender = channel()
  try {
    sender?.postMessage({ ...change, from: TAB })
  } catch {
    /* another tab simply does not hear it */
  }
}

/** Hear the other tabs' {@link announcePullChanged}; returns the unsubscribe. */
export function onPullChanged(listener: (change: PullChange) => void): () => void {
  const c = channel()
  if (c === null) return () => undefined
  c.onmessage = (e: MessageEvent) => {
    if (isChange(e.data) && (e.data as { from?: unknown }).from !== TAB) listener(e.data)
  }
  return () => c.close()
}
