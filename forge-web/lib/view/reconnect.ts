/**
 * Retry a read that failed because the network or Platform did not answer, once it can answer
 * again (L-10, L-56): offline waits for the browser's `online` event, a hidden tab for it to be
 * shown, and otherwise the retry backs off, so a node that stays down is not hammered (the DAPI
 * rate budget is shared by every tab).
 *
 * Per-repo read outages are recorded here too: a browse read whose bytes never arrived
 * ({@link noteReadOutage}) has the view re-read once the connection is back.
 */

import { isOffline } from '../online'

/** Waits before an automatic retry while the browser says it is online (the last repeats). */
const BACKOFF_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000]
/** After the browser comes back online, give its connections this long before retrying. */
const ONLINE_SETTLE_MS = 1_000
/** Automatic retries this close together count as one streak (the backoff grows along it). */
const STREAK_WINDOW_MS = 90_000

let streak = 0
let lastRetryAt = -Infinity

/** Each wait is spread ±30%, so tabs that lost the connection together do not retry together. */
const JITTER = 0.3

/**
 * The wait before the next automatic retry, growing while retries keep failing (one call per
 * retry cycle). `random` is `Math.random` outside tests.
 */
export function nextBackoff(now: number, random: () => number = Math.random): number {
  streak = now - lastRetryAt < STREAK_WINDOW_MS ? streak + 1 : 0
  lastRetryAt = now
  const base = BACKOFF_MS[Math.min(streak, BACKOFF_MS.length - 1)] as number
  return Math.round(base * (1 - JITTER + 2 * JITTER * random()))
}

/** Run `retry` once the page can plausibly read again. Returns a cancel function. */
export function scheduleReconnect(retry: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let unlisten = (): void => undefined
  const wait = (target: EventTarget, event: string, then: () => void): void => {
    target.addEventListener(event, then, { once: true })
    unlisten = () => target.removeEventListener(event, then)
  }
  const arm = (): void => {
    if (isOffline()) wait(window, 'online', () => (timer = setTimeout(retry, ONLINE_SETTLE_MS)))
    else if (document.visibilityState === 'hidden') wait(document, 'visibilitychange', arm)
    else timer = setTimeout(retry, nextBackoff(Date.now()))
  }
  arm()
  return () => {
    clearTimeout(timer)
    unlisten()
  }
}

/**
 * How long a read that got no answer stays a loading state while it is retried: a single node
 * that lags or drops a request is over by the first retry, and needs nothing from the reader.
 */
export const QUIET_RETRY_MS = 6_000
/**
 * Trouble this long after the last is a new one, with a quiet start of its own. Longer than a
 * hanging read takes to fail (up to two minutes, with quorum recovery), so an outage is not quiet
 * again at each retry.
 */
const TROUBLE_GAP_MS = 150_000

let troubleSince = -Infinity
let troubleAt = -Infinity

/**
 * A read got no answer, or still has none: how much longer to say only that it is loading (0:
 * say that nothing answers). One clock for the page, since its retries come and go.
 */
export function quietRetryLeft(now: number): number {
  if (now - troubleAt > TROUBLE_GAP_MS) troubleSince = now
  troubleAt = now
  return Math.max(0, troubleSince + QUIET_RETRY_MS - now)
}

// ---------------------------------------------------------------------------------------------
// Per-repo read outages
// ---------------------------------------------------------------------------------------------

const outages = new Map<string, number>()
const listeners = new Set<() => void>()
/** Repos with an outage note waiting to be announced (one notification per burst, M3). */
const pending = new Set<string>()

/**
 * A browse read of repo `key` got no bytes (offline, a node or mirror that did not answer). A
 * page's reads fail together during an outage: the notes of one burst are announced once.
 */
export function noteReadOutage(key: string): void {
  if (pending.has(key)) return
  pending.add(key)
  queueMicrotask(() => {
    pending.delete(key)
    outages.set(key, (outages.get(key) ?? 0) + 1)
    for (const l of listeners) l()
  })
}

/** How many read outages repo `key` has had this session (a view compares it with the last it handled). */
export function readOutages(key: string): number {
  return outages.get(key) ?? 0
}

export function subscribeReadOutages(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
