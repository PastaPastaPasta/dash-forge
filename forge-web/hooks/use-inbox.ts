'use client'

/**
 * The local notifications inbox, as React state (`ux-dx-spec.md` §5.10). One poller, mounted
 * by the header on every page, reads the chain every 60 s while the tab is visible and the
 * viewer is signed in; the header badge and `/notifications` read the same store. Everything
 * is computed and kept in this browser (IndexedDB); nothing is sent anywhere.
 */

import { useCallback, useEffect } from 'react'
import { create } from 'zustand'

import { useAuth } from '@/contexts/auth-context'
import { DEFAULT_NETWORK, NETWORKS, type Network } from '@/lib/constants'
import { ensureSdk } from '@/lib/sdk'
import { onSpendRecorded } from '@/lib/spend'
import { errorMessage } from '@/lib/utils'
import { resolveDpnsName } from '@/lib/view/dpns'
import { runtimeBasePath } from '@/lib/short-url'
import type { EvoSDK } from '@dashevo/evo-sdk'
import { readStandingBans } from '@/lib/repo/bans'
import type { RepoRef } from '@/lib/repo'
import { accessAnswered, pollJoinRequests } from '@/lib/view/inbox-members'
import {
  changesMembers,
  refreshesSubscriptions,
  threadKey,
  POLL_MS,
  firstPollDelay,
  isInboxPage,
  readLastPoll,
  writeLastPoll,
  inboxClears,
  loadHides,
  loadItems,
  loadPrefs,
  loadSubs,
  markRead,
  markThreadSeen,
  pollOnce,
  savePrefs,
  threadKeyOf,
  visibleItems,
  withoutBanned,
  type FeedsRead,
  type InboxItem,
  type InboxPrefs,
  type Subscriptions,
} from '@/lib/view/inbox'

interface InboxState {
  /** `<network>:<identity>` the state belongs to, or null when signed out. */
  readonly owner: string | null
  /** This browser's stored items for `owner` have been read (until then, none is known to be unread). */
  readonly loaded: boolean
  readonly items: readonly InboxItem[]
  readonly subs: Subscriptions | null
  readonly prefs: InboxPrefs | null
  readonly polling: boolean
  readonly lastPoll: number | null
  readonly lastFeeds: FeedsRead | null
  readonly error: string | null
  /** Bumped to ask the poller for an immediate round (optionally recomputing subscriptions, or reading every feed). */
  readonly nudge: { n: number; refreshSubs: boolean; full: boolean }
}

const initial: InboxState = {
  owner: null,
  loaded: false,
  items: [],
  subs: null,
  prefs: null,
  polling: false,
  lastPoll: null,
  lastFeeds: null,
  error: null,
  nudge: { n: 0, refreshSubs: false, full: false },
}

export const useInboxStore = create<InboxState>(() => initial)

const set = (patch: Partial<InboxState>): void => useInboxStore.setState(patch)

/** How long after one of this tab's writes the poller recomputes its subscriptions. */
const PARTICIPATION_DELAY_MS = 2_000

/** Ask the poller for a round now, recomputing subscriptions (queued if one is in flight); `full`: every feed. */
function nudge(full = false): void {
  set({ nudge: { n: useInboxStore.getState().nudge.n + 1, refreshSubs: true, full } })
}

/** Ask the poller for a regular round now (someone waiting to join was dismissed). */
export function checkInbox(): void {
  set({ nudge: { n: useInboxStore.getState().nudge.n + 1, refreshSubs: false, full: false } })
}

/** The thread on screen ({@link useThreadNewsAt}): every poll reads what can happen in it. */
let openThread: string | null = null

/** Threads with something unread, for the header badge (the list shows one row per thread). */
export function useUnreadCount(): number {
  return useInboxStore((s) => new Set(s.items.filter((i) => !i.read).map(threadKey)).size)
}

/**
 * Each repo's banned identities, by repo id, as the last poll read them for `key` (the network and
 * identity they belong to; UPDATE-1 `ban`).
 */
let banned: { readonly key: string; readonly byRepo: ReadonlyMap<string, ReadonlySet<string>> } = { key: '', byRepo: new Map() }

/**
 * How many repos' bans one poll reads at most (the newest items' repos first). Known limits
 * (Q5-B11, kept on purpose): the filter is empty until the first poll has read the bans, so a
 * banned identity's item can show until then; and an item of a repo beyond this many is not
 * filtered. The filter is a courtesy of the reader. The ban itself is refused on writes
 * (`refuseIfBanned`) and on thread pages.
 */
const BAN_REPOS_READ = 20

/**
 * Read the bans of the repos `items` come from: one read per repo, kept a while (`readBans`), the
 * {@link BAN_REPOS_READ} with the newest items. A private repo's are read too: ban documents and
 * members are plaintext.
 */
async function readInboxBans(sdk: EvoSDK, network: Network, me: string, items: readonly InboxItem[]): Promise<void> {
  const forge = NETWORKS[network].v2
  if (forge === null) return
  const repos = new Map<string, InboxItem['repo']>()
  for (const i of [...items].sort((a, b) => b.at - a.at)) {
    if (repos.size >= BAN_REPOS_READ) break
    if (!repos.has(i.repo.id)) repos.set(i.repo.id, i.repo)
  }
  const out = new Map<string, ReadonlySet<string>>()
  await Promise.all(
    [...repos.values()].map(async (r) => {
      const ref: RepoRef = { forge, repoId: r.id, ownerId: r.ownerId, name: r.name, visibility: r.private ? 'private' : 'public' }
      const standing = await readStandingBans(sdk, ref, network).catch(() => new Map())
      if (standing.size > 0) out.set(r.id, new Set(standing.keys()))
    }),
  )
  banned = { key: `${network}:${me}`, byRepo: out }
}

async function reloadLocal(owner: string, network: Network, me: string): Promise<void> {
  const [stored, subs, prefs, hides] = await Promise.all([loadItems(network, me), loadSubs(network, me), loadPrefs(network, me), loadHides(network, me)])
  // What a maintainer hid, or a banned identity wrote, stays out, as in the issue and PR lists.
  const items = withoutBanned(visibleItems(stored, hides, subs ?? null), banned.key === `${network}:${me}` ? banned.byRepo : new Map())
  const state = useInboxStore.getState()
  // Prefs are the store's once loaded: a poll finishing mid-toggle must not revert them.
  if (state.owner === owner) set({ loaded: true, items, subs: subs ?? null, prefs: state.prefs ?? prefs })
}

/**
 * Run the inbox poller for the signed-in identity. Mount exactly once, app-wide (the
 * `InboxPoller` in `Providers`), so page navigations never restart it. Polls
 * {@link firstPollDelay} after sign-in or a page load (at once on the notifications page), then
 * every {@link POLL_MS} while the document is visible, and at once when the tab becomes
 * visible again or {@link useInboxActions} nudges. A nudge that arrives while a poll is in
 * flight is queued and runs right after it, never dropped.
 */
export function useInboxPoller(): void {
  const { identity } = useAuth()
  const network = DEFAULT_NETWORK
  const forge = NETWORKS[network].v2

  useEffect(() => {
    if (identity === null || forge === null) {
      set(initial)
      return
    }
    const owner = `${network}:${identity}`
    if (useInboxStore.getState().owner !== owner) set({ ...initial, owner, lastPoll: readLastPoll(network, identity) })
    void reloadLocal(owner, network, identity)

    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    // My DPNS name, for mentions (`@name`); read once per identity. Without one (none, or the
    // lookup failed) a mention is matched by my identity id only.
    let name: string | null | undefined
    // Per effect (so a new identity never waits on the old one's poll).
    let inFlight = false
    let queued: { refreshSubs: boolean; full: boolean } | null = null
    // A subscription refresh or full read asked for while the tab was hidden: the next visible round does it.
    let refreshWhenVisible = false
    let fullWhenVisible = false
    const run = async (asked: boolean, wantFull = false): Promise<void> => {
      if (cancelled) return
      if (inFlight) {
        queued = { refreshSubs: asked || (queued?.refreshSubs ?? false), full: wantFull || (queued?.full ?? false) }
        return
      }
      if (document.visibilityState !== 'visible') {
        refreshWhenVisible ||= asked
        fullWhenVisible ||= wantFull
        return
      }
      const refreshSubs = asked || refreshWhenVisible
      const full = wantFull || fullWhenVisible
      refreshWhenVisible = false
      fullWhenVisible = false
      inFlight = true
      set({ polling: true })
      const clearsAtStart = inboxClears(network, identity)
      try {
        const sdk = await ensureSdk(network)
        if (name === undefined) name = await resolveDpnsName(sdk, identity, network)
        const answered = refreshSubs || (await accessAnswered(sdk, network, forge, identity, await loadSubs(network, identity)).catch(() => false))
        const r = await pollOnce(sdk, network, forge, identity, { refreshSubs: answered, full, stop: () => cancelled, name: name ?? null, open: openThread })
        if (cancelled || useInboxStore.getState().owner !== owner) return
        await pollJoinRequests(sdk, network, identity, r.subs, { stop: () => cancelled }).catch(() => undefined)
        if (cancelled || useInboxStore.getState().owner !== owner) return
        const at = Date.now()
        writeLastPoll(network, identity, at, clearsAtStart)
        // A poll cut short (no round planned) leaves the last round's account.
        const lastFeeds = r.polls === undefined ? useInboxStore.getState().lastFeeds : { read: r.feedsRead, total: r.feedsTotal, failed: r.failed, polls: r.polls, ...(r.priority ? { priority: r.priority } : {}), ...(r.all !== undefined ? { all: r.all } : {}) }
        set({ lastPoll: at, lastFeeds, error: null })
        await readInboxBans(sdk, network, identity, await loadItems(network, identity)).catch(() => undefined)
        await reloadLocal(owner, network, identity)
      } catch (e) {
        if (!cancelled) set({ error: errorMessage(e) })
      } finally {
        inFlight = false
        if (!cancelled) set({ polling: false })
        const next = queued
        queued = null
        if (next !== null && !cancelled) void run(next.refreshSubs, next.full)
      }
    }
    const schedule = (wait: number = POLL_MS): void => {
      timer = setTimeout(() => {
        void run(false).finally(() => {
          if (!cancelled) schedule()
        })
      }, wait)
    }
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void run(false)
    }
    const unsubscribe = useInboxStore.subscribe((state, prev) => {
      if (state.nudge.n !== prev.nudge.n) void run(state.nudge.refreshSubs, state.nudge.full)
    })
    // QW-066: a thread this identity just took part in (a comment, a new issue or PR, a watch
    // or star) is watched from the next round, not after the subscriptions' next
    // refresh (up to SUBS_TTL_MS) or a reload. The write is confirmed; a short wait lets the
    // other nodes a read may reach catch up.
    let participation: ReturnType<typeof setTimeout> | null = null
    let refreshAfter = false
    const offSpend = onSpendRecorded((e) => {
      if (e.identityId !== identity || e.network !== network) return
      const refresh = refreshesSubscriptions(e.kind)
      if (!refresh && !changesMembers(e.kind)) return
      refreshAfter ||= refresh
      if (participation !== null) clearTimeout(participation)
      participation = setTimeout(() => {
        void run(refreshAfter)
        refreshAfter = false
      }, PARTICIPATION_DELAY_MS)
    })
    // The notifications page itself checks at once.
    if (isInboxPage(window.location.pathname, runtimeBasePath())) {
      void run(false)
      schedule()
    } else schedule(firstPollDelay(readLastPoll(network, identity), Date.now()))
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      if (timer !== null) clearTimeout(timer)
      unsubscribe()
      offSpend()
      if (participation !== null) clearTimeout(participation)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [identity, forge, network])
}

/** The app-wide inbox poller as a component, for `Providers` (renders nothing). */
export function InboxPoller(): null {
  useInboxPoller()
  return null
}

/** Mark read, mark all read, change what is watched, read every feed now. */
export function useInboxActions(): {
  markRead: (ids: readonly string[]) => Promise<void>
  markAllRead: () => Promise<void>
  setPrefs: (prefs: InboxPrefs) => Promise<void>
  pollNow: () => void
} {
  const { identity } = useAuth()
  const network = DEFAULT_NETWORK
  const owner = identity === null ? null : `${network}:${identity}`
  const mark = useCallback(
    async (ids?: readonly string[]) => {
      if (identity === null || owner === null) return
      await markRead(network, identity, ids)
      await reloadLocal(owner, network, identity)
    },
    [identity, network, owner],
  )
  return {
    markRead: useCallback((ids: readonly string[]) => mark(ids), [mark]),
    markAllRead: useCallback(() => mark(), [mark]),
    setPrefs: useCallback(
      async (prefs: InboxPrefs) => {
        if (identity === null) return
        set({ prefs })
        await savePrefs(network, identity, prefs)
        nudge()
      },
      [identity, network],
    ),
    pollNow: useCallback(() => nudge(true), []),
  }
}

/**
 * When someone else last did something in this thread, as the inbox knows it (chain time), or null:
 * later than what the thread's page shows, the page is behind. Every poll reads that thread meanwhile. Posts made public are not news of
 * the thread: the bundle that says so is not one of its documents.
 */
export function useThreadNewsAt(repoId: string, kind: 'issue' | 'pull', number: number): number | null {
  const key = threadKeyOf(repoId, kind, number)
  useEffect(() => {
    openThread = key
    return () => {
      if (openThread === key) openThread = null
    }
  }, [key])
  return useInboxStore((s) => s.items.reduce<number | null>((at, i) => (i.kind !== 'madePublic' && threadKey(i) === key && i.at > (at ?? 0) ? i.at : at), null))
}

/**
 * An issue or PR page read for the signed-in identity: its thread's notifications up to `seenAt`
 * (the chain time of the newest document the page's read showed, `threadSeenAt`; null while
 * loading) are read, here and when a later poll finds them, so the bell drops at once. A newer read
 * showing more marks again; a hidden tab marks when it is next shown.
 */
export function useMarkThreadSeen(repoId: string, kind: 'issue' | 'pull', number: number, seenAt: number | null): void {
  const { identity } = useAuth()
  const network = DEFAULT_NETWORK
  useEffect(() => {
    if (identity === null || seenAt === null || !Number.isFinite(seenAt) || !Number.isFinite(number)) return
    const owner = `${network}:${identity}`
    let done = false
    const mark = (): void => {
      if (done || document.visibilityState !== 'visible') return
      done = true
      void markThreadSeen(network, identity, threadKeyOf(repoId, kind, number), seenAt)
        .then(() => reloadLocal(owner, network, identity))
        .catch(() => {
          // Tried again when the tab is next shown.
          done = false
        })
    }
    mark()
    document.addEventListener('visibilitychange', mark)
    return () => document.removeEventListener('visibilitychange', mark)
  }, [identity, network, repoId, kind, number, seenAt])
}
