'use client'

/**
 * useRepoHome — resolve + compose a repo's home view-model from its route address.
 *
 * Connects the SDK (DPNS and the forge-v2 contracts preloaded), resolves the repo — its
 * forge-core `repo` document by `($ownerId, name)` or `?repo=` — and loads config + refs +
 * star count. Returns the async
 * state the repo chrome renders. `notFound` distinguishes an unresolved repo from a read error.
 *
 * Resolution is cached per `(network, owner, name, ?repo=)` with the settled value kept alongside the
 * promise, so navigating between a repo's pages (code → issues → commits …) renders the
 * composed home on the first paint — no "Resolving…" shell on warm navigations. Hits older
 * than {@link HOME_REVALIDATE_MS} serve the cached value and refresh in the background
 * (stale-while-revalidate); entries older than {@link HOME_CACHE_TTL_MS} resolve cold.
 * `reload()` bypasses the cache (and drops the repo's browse-plane cache with it).
 *
 * A page that shows no ref but the default branch (the issue and PR lists) asks for `refs:
 * 'default'`: a home with that branch alone, cached apart, so a page that lists refs never takes
 * it. Such a page takes a full home when one is cached, since that answers it too. The repo home asks
 * for `refs: 'first'`: the full home, shown with its default branch while the other refs are read.
 */

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'

import { useSdk } from '@/hooks/use-sdk'
import { useAsync, type AsyncState } from '@/hooks/use-async'
import { invalidateBrowseContext, loadBrowseContextCached, loadRepoHome, type RepoHome, type RepoHomeRefs } from '@/lib/view'
import { awaitingOwnRefMoves, forgetOwnRefMoves, OWN_MOVE_ATTEMPTS, showsOwnRefMoves } from '@/lib/view/own-ref-moves'
import { retryUntil, retryWhileMissing } from '@/lib/view/retry'
import { homeStage, startHomeStages, subscribeHomeStage } from '@/lib/view/home-progress'
import type { HomeStage } from '@/lib/view/home-progress'
import { useParam } from '@/hooks/use-query-param'
import { forgetPrivateHome, refreshPrivateHome } from '@/hooks/use-private-home'
import { onRepoContentWritten, repoKey, type RepoRef } from '@/lib/repo'
import type { Network } from '@/lib/constants'
import type { EvoSDK } from '@dashevo/evo-sdk'
import { evoSdkService, isUnreachableError, type SdkStatus } from '@/lib/sdk'
import type { RepoAddress } from '@/hooks/use-query-param'

export interface UseRepoResult extends AsyncState<RepoHome | null> {
  readonly ready: boolean
  readonly network: Network
  /** Re-read the home past the cache, dropping its browse context ({@link HomeReloadOptions}). */
  readonly reload: ReloadHome
  /** The step a cold read is on, for the loading view; undefined when none is running. */
  readonly stage: HomeStage | undefined
}

/** Re-read a repo's home. Resolves to false when a `quiet` re-read failed and the page kept what it shows. */
export type ReloadHome = (options?: HomeReloadOptions) => Promise<boolean>

/** How {@link UseRepoResult.reload} re-reads. */
export interface HomeReloadOptions {
  /**
   * Keep the viewer's private or members-key session, and the home read through it until the new
   * one is in: for a write that moves refs but changes no members or keys (a merge). A new session
   * re-keys the page's reads (`contentKey`), which drops what the page shows (a merge box's outcome).
   */
  readonly keepSession?: boolean
  /**
   * A re-read nobody pressed for (the first push arrived): the page stays as it is until the new
   * home is in, and stays if the read fails, instead of giving way to an error.
   */
  readonly quiet?: boolean
  /** With `quiet`: what else the page shows of the new home, read first. Its failure is the re-read's. */
  readonly prepare?: (home: RepoHome) => Promise<void>
}

// NOTE for future write flows: anything that mutates what RepoHome composes (refs, config,
// stars, the repo document) must call the hook's `reload()` — or delete the cache key — after the
// write lands, or the page can serve up-to-TTL-stale data on the next navigation.
const HOME_CACHE_TTL_MS = 5 * 60_000
/** Age beyond which a hit is served stale and refreshed in the background. */
const HOME_REVALIDATE_MS = 30_000

interface HomeCacheEntry {
  at: number
  promise: Promise<RepoHome | null>
  /** Present once the promise resolved — `value` may be null (an authentic not-found). */
  settled?: { value: RepoHome | null }
}
const homeCache = new Map<string, HomeCacheEntry>()

/**
 * A list page's home without its refs (`loadRepoHome`'s `early`), by cache key, with the load that
 * told it: shown only while that load is its key's current one and still reading, never cached as
 * the home.
 */
const earlyHomes = new Map<string, { readonly home: RepoHome; readonly load: HomeCacheEntry }>()
const earlyListeners = new Set<() => void>()

function noteEarlyHome(key: string, load: HomeCacheEntry, home: RepoHome | undefined): void {
  if (home === undefined) {
    if (earlyHomes.get(key)?.load !== load) return
    earlyHomes.delete(key)
  } else {
    // The first attempt's only: a re-read for this tab's own ref move keeps the home already shown.
    if (homeCache.get(key) !== load || load.settled !== undefined || earlyHomes.get(key)?.load === load) return
    earlyHomes.set(key, { home, load })
  }
  for (const l of earlyListeners) l()
}

/** The early home of `key`'s current, unsettled load, if one was told. */
function earlyHomeOf(key: string): RepoHome | undefined {
  const held = earlyHomes.get(key)
  return held !== undefined && homeCache.get(key) === held.load && held.load.settled === undefined ? held.home : undefined
}

function subscribeEarlyHome(listener: () => void): () => void {
  earlyListeners.add(listener)
  return () => earlyListeners.delete(listener)
}

/** What a home of the default branch alone adds to its address's key. */
const DEFAULT_REFS_SUFFIX = '\u0000refs=default'

/** @internal Exported for tests. */
export function homeCacheKey(network: Network, addr: RepoAddress, refs: RepoHomeRefs = 'all'): string {
  return `${network}/${addr.owner}/${addr.name}/${addr.repoId ?? ''}${refs === 'default' ? DEFAULT_REFS_SUFFIX : ''}`
}

/** @internal The cache keys a home under `key` may come from, best first: a full home answers every page. */
export function homeCacheKeys(key: string): readonly string[] {
  return key.endsWith(DEFAULT_REFS_SUFFIX) ? [key.slice(0, -DEFAULT_REFS_SUFFIX.length), key] : [key]
}

/**
 * The last home each address resolved to in this tab, whatever its age: shown under the
 * "can't reach Platform" banner when a revalidation fails (D-058). It was proof-checked when
 * it was read; the banner says it is not being re-checked.
 */
const lastGood = new Map<string, { value: RepoHome | null }>()

/**
 * Whether a failed read may show the last home this tab read instead of the error: only while
 * the service reports Platform unreachable (the banner says the page is not re-checked), and
 * only for an unreachable error. A one-off timeout while connected surfaces, as does a proof
 * or decode failure, so stale content never sits under a "Verified" card.
 */
export function keepLastGood(e: unknown, status: SdkStatus): boolean {
  return status.phase === 'error' && isUnreachableError(e)
}

// This tab moved a ref, stored a pack or published a release: every cached home of the repo
// (any address form) is out of date.
// A home still loading was started before the write and would settle on the old refs: it goes
// too (its caller keeps its own promise).
onRepoContentWritten((repo) => {
  for (const [k, entry] of homeCache) {
    if (entry.settled === undefined || entry.settled.value?.repo.repoId === repo.repoId) homeCache.delete(k)
  }
})

/**
 * What a home load starts the moment the repo's document is read, alongside the refs, so none of
 * it waits for the home:
 *  - `browse`: a public repo's browse context (L-15): a code page needs both, and one after the
 *    other was the cold home's longest chain. The session browse cache keeps it for the page's
 *    reader. A private repo's needs its session.
 *  - `totals`: a public repo's rail release count and repo size (`readAboutTotals`, two proved
 *    sums, session-cached), which the rail used to start only once the home had rendered it and
 *    its rows scrolled into view: now on every page with a rail, scrolled to or not.
 *  - `also`: the page's own first read ({@link FoundRepo}).
 */
export function onFound(sdk: EvoSDK, network: Network, browse: boolean, totals: boolean, also?: FoundRepo): ((repo: RepoRef) => void) | undefined {
  if (!browse && !totals && also === undefined) return undefined
  return (repo) => {
    // Not while the home re-reads for this tab's own push: each re-read would start another.
    if (!awaitingOwnRefMoves()) also?.(sdk, repo, network)
    if (browse && repo.visibility !== 'private') loadBrowseContextCached(sdk, repo).catch(() => undefined)
    // A public repo's only: a member's are read under their session (other cache keys), and a
    // private repo's card shows only to members. Not while this tab waits to see its own push:
    // the home re-reads until it does, and an early size would be the one before the push.
    if (totals && repo.visibility === 'public' && !awaitingOwnRefMoves()) {
      import('@/lib/view/repo-facts').then((m) => m.readAboutTotals(sdk, repo, network)).catch(() => undefined)
    }
  }
}

/** Told a repo as soon as its document is read, to start what the page reads next beside its home. */
export type FoundRepo = (sdk: EvoSDK, repo: RepoRef, network: Network) => void

/** A page's own first read, begun with a read of the home (never for a home from the cache). */
export interface PageReads {
  /** The home's read begins: what the page can read from its address alone. */
  readonly start?: (sdk: EvoSDK, network: Network) => void
  readonly found?: FoundRepo
}

function startLoad(sdk: EvoSDK, key: string, network: Network, addr: RepoAddress, browse: boolean, totals: boolean, refs: RepoHomeRefs, page: PageReads = {}): HomeCacheEntry {
  page.start?.(sdk, network)
  const onStage = startHomeStages(key)
  // This read's cache entry, made below: an early home is told only once the read has awaited.
  const told: { entry?: HomeCacheEntry } = {}
  // Not while this tab waits to see its own ref move: the repo home would show its files as they were.
  const early = refs === 'default' || (refs === 'first' && !awaitingOwnRefMoves()) ? (home: RepoHome): void => void (told.entry !== undefined && noteEarlyHome(key, told.entry, home)) : undefined
  const load = (): Promise<RepoHome | null> => loadRepoHome(sdk, { network, ...addr }, onFound(sdk, network, browse, totals, page.found), { refs, onStage, early })
  // Zero extra reads unless this tab is waiting for its own ref move to show. A home of the
  // default branch alone judges only that branch's moves, and leaves the others to a full home.
  const scope = (home: RepoHome): ReadonlySet<string> | undefined => (home.refsPartial ? new Set(home.branches.map((b) => b.refName)) : undefined)
  // A private repo's plain home names no refs: its member's view waits for the move (`usePrivateHome`).
  const shows = (home: RepoHome | null): boolean =>
    home === null || home.repo.visibility === 'private' || showsOwnRefMoves(home.repo, [...home.branches, ...home.tags], scope(home))
  const attempts = awaitingOwnRefMoves() ? OWN_MOVE_ATTEMPTS : 0
  const read = retryUntil(load, shows, attempts).then((home) => {
    // One full run of re-reads is all a move gets: the next load takes the refs as they are. A
    // load that started before the move (no re-reads) leaves the expectation to the next one.
    if (attempts > 0 && home !== null && !shows(home) && !home.refsPartial) forgetOwnRefMoves(home.repo)
    return home
  })
  const entry: HomeCacheEntry = { at: Date.now(), promise: read }
  told.entry = entry
  homeCache.set(key, entry)
  const forgetEarly = (): void => noteEarlyHome(key, entry, undefined)
  entry.promise.then(forgetEarly, forgetEarly)
  entry.promise
    .then((value) => {
      entry.settled = { value }
      lastGood.set(key, entry.settled)
      // A home asked for the default branch alone that came out whole (the repo's refs fit the
      // chrome read), or a not-found, answers every page: the repo's other pages take it too.
      // Only the current load of its key: one a write invalidated, or a reload superseded, was
      // read before that and must not come back under the full key.
      const [full] = homeCacheKeys(key)
      if (full !== undefined && full !== key && value?.refsPartial !== true && homeCache.get(key) === entry) {
        const held = homeCache.get(full)
        if (held === undefined || held.at < entry.at) {
          homeCache.set(full, entry)
          lastGood.set(full, entry.settled)
        }
      }
    })
    .catch(() => {
      // Never cache a failed resolve — the next mount should retry against Platform.
      if (homeCache.get(key) === entry) homeCache.delete(key)
    })
  return entry
}

function loadRepoHomeCached(sdk: EvoSDK, network: Network, addr: RepoAddress, browse: boolean, totals: boolean, refs: RepoHomeRefs, page?: PageReads): Promise<RepoHome | null> {
  for (const key of homeCacheKeys(homeCacheKey(network, addr, refs))) {
    const hit = homeCache.get(key)
    if (hit !== undefined && Date.now() - hit.at < HOME_CACHE_TTL_MS) {
      const fresh = Date.now() - hit.at < HOME_REVALIDATE_MS
      // Join a fresh or still-in-flight load; a settled-but-stale hit revalidates — the
      // caller's data was already seeded synchronously from the stale value.
      if (fresh || hit.settled === undefined) return hit.promise
    }
  }
  return startLoad(sdk, homeCacheKey(network, addr, refs), network, addr, browse, totals, refs, page).promise
}

/** The cached settled home for an address, if any — wrapper disambiguates a cached
 *  not-found (`{ value: null }`) from "no cache" (`undefined`). */
function peekRepoHome(network: Network, addr: RepoAddress, refs: RepoHomeRefs): { value: RepoHome | null } | undefined {
  for (const key of homeCacheKeys(homeCacheKey(network, addr, refs))) {
    const hit = homeCache.get(key)
    if (hit !== undefined && hit.settled !== undefined && Date.now() - hit.at < HOME_CACHE_TTL_MS) return hit.settled
  }
  return undefined
}

/** The last home any of `keys` resolved to (see {@link lastGood}). */
function lastGoodOf(keys: readonly string[]): { value: RepoHome | null } | undefined {
  for (const key of keys) {
    const kept = lastGood.get(key)
    if (kept !== undefined) return kept
  }
  return undefined
}

/**
 * `browse`: the page reads code, so the repo's browse index starts loading with the refs.
 * `totals`: the page shows the rail, so its release count and repo size start with them too.
 * `refs`: which refs the home resolves ({@link RepoHomeRefs}).
 * `page`: the page's own first read ({@link PageReads}).
 */
export function useRepoHome(
  addr: RepoAddress,
  { browse = false, totals = false, refs = 'all', page }: { readonly browse?: boolean; readonly totals?: boolean; readonly refs?: RepoHomeRefs; readonly page?: PageReads } = {},
): UseRepoResult {
  const { sdk, ready, network, status: sdkStatus, recoveries } = useSdk()
  const enabled = ready && sdk !== null && addr.owner !== '' && (addr.name !== '' || !!addr.repoId)
  const key = homeCacheKey(network, addr, refs)
  // Just created in this tab (`/new` adds `created=1`): ride out a node one block behind.
  const justCreated = useParam('created') === '1'
  // The recovery count the last seed saw: only the re-read right after an outage seeds from
  // what this tab read before it, not every later navigation this session.
  const seededRecoveries = useRef(recoveries)
  const state = useAsync<RepoHome | null>(
    () =>
      retryWhileMissing(async () => {
        const home = await loadRepoHomeCached(sdk!, network, addr, browse, totals, refs, page)
        if (home === null && justCreated) for (const k of homeCacheKeys(key)) homeCache.delete(k)
        return home
      }, justCreated ? 8 : 0).catch((e: unknown) => {
        // Platform unreachable: keep what this tab already read (under the banner). Only an
        // unreachable Platform qualifies; a proof or decode failure is surfaced, never hidden
        // behind earlier content.
        const kept = lastGoodOf(homeCacheKeys(key))
        if (kept !== undefined && keepLastGood(e, evoSdkService.getStatus())) return kept.value
        throw e
      }),
    [ready, key, recoveries],
    {
      enabled,
      weight: 'repo',
      // A cached not-found seeds `null` as a REAL settled value (instant "Repo not found");
      // only a cache miss returns undefined (no seed → loading shell).
      // During an outage, and on the re-read after one (`recoveries`), seed from what this tab
      // already read so the page does not drop to a spinner.
      initial: () => {
        const recovered = recoveries !== seededRecoveries.current
        seededRecoveries.current = recoveries
        const settled = peekRepoHome(network, addr, refs) ?? (sdkStatus.phase === 'error' || recovered ? lastGoodOf(homeCacheKeys(key)) : undefined)
        return settled === undefined ? undefined : settled.value
      },
    },
  )
  const { data, reload: rerun } = state
  /** The home told before its read settled, while that is what the page shows. */
  const early = useRef<{ readonly key: string; readonly home: RepoHome } | null>(null)
  /** The home this page is on; null once it is gone. */
  const showing = useRef<string | null>(key)
  useEffect(() => {
    showing.current = key
    return () => {
      showing.current = null
    }
  }, [key])
  const readAgain = useRef<() => HomeCacheEntry>(null!)
  readAgain.current = () => startLoad(sdk!, key, network, addr, browse, totals, refs)
  const reload = useCallback<ReloadHome>(async (options) => {
    const quiet = options?.quiet === true && sdk !== null
    const held = homeCacheKeys(key).map((k) => [k, homeCache.get(k), lastGood.get(k)] as const)
    for (const [k] of held) homeCache.delete(k)
    const on = data ?? (early.current?.key === key ? early.current.home : null)
    if (on !== null) invalidateBrowseContext(repoKey(on.repo))
    let prepared = false
    if (quiet) {
      const again = readAgain.current()
      const home = await again.promise.catch(() => null)
      if (home === null) {
        for (const [k, entry, good] of held) {
          const now = homeCache.get(k)
          if (entry !== undefined && (now === undefined || now.settled?.value === null)) homeCache.set(k, entry)
          if (good !== undefined && lastGood.get(k)?.value === null) lastGood.set(k, good)
        }
        return false
      }
      if (showing.current === key && home.repo.visibility === 'private' && options.prepare !== undefined) {
        prepared = await options.prepare(home).then(() => true, () => false)
        if (!prepared && showing.current === key) return false
      }
      // The reader left meanwhile: the repo's next page, or the one now open, reads it again.
      if (showing.current !== key) {
        if (data !== null) refreshPrivateHome(data.repo)
        return true
      }
      // Another reload came in between: the page shows that one's home.
      if (homeCache.get(key) !== again) {
        if (prepared && data !== null) refreshPrivateHome(data.repo)
        return false
      }
      // `rerun` takes this read however long it took, so the page changes only once it is in.
      again.at = Date.now()
    }
    // A private repo's session, or a public one's members-key session: read afresh too.
    if (data !== null && options?.keepSession !== true && !prepared) forgetPrivateHome(data.repo)
    rerun()
    return true
  }, [key, data, rerun, sdk])
  // A page of the default branch alone may be joining a full home's read (recorded under its key).
  const stage = useSyncExternalStore(subscribeHomeStage, () => homeCacheKeys(key).map(homeStage).find((s) => s !== undefined), () => undefined)
  // A list page's home without its refs, from the moment its config is in until its own read
  // settles. Held here: the store drops it when the read settles, a render before this hook's
  // state does.
  // Never for a page that lists refs (`all`), which may be joining the repo home's read.
  const told = useSyncExternalStore(subscribeEarlyHome, () => (refs === 'all' ? undefined : homeCacheKeys(key).map(earlyHomeOf).find((h) => h !== undefined)), () => undefined)
  // The repo home keeps showing its files when only the read of the other refs failed.
  const refsLost = refs === 'first' && state.error !== null
  if (refs === 'all' || (state.settled && !refsLost)) early.current = null
  else if (told !== undefined) early.current = { key, home: told }
  const shown = early.current?.key === key ? early.current.home : undefined
  const failed = refsLost && !state.loading
  const pending = useMemo(() => (shown !== undefined && failed ? { ...shown, refsFailed: true as const } : shown), [shown, failed])
  if (pending !== undefined) return { ...state, data: pending, error: null, cause: undefined, loading: !failed, settled: true, reload, ready, network, stage }
  return { ...state, reload, ready, network, stage }
}
