'use client'

/**
 * usePrivateHome — how the signed-in viewer reads a private repo (`docs/security/private-repos.md`
 * §5, §8; `ux-dx-spec.md` §6.3, §9), folded into the {@link RepoHome} every repo page renders.
 *
 * - Public repo: the home as it is, at once. For a signed-in member of one with members-only
 *   content, its members-key session is loaded beside it and the home re-rendered with it on
 *   `repo.lane` / `home.lane` ({@link withMembersSession}): the content gate opens members-only
 *   discussion through it, and their members-only branches and tags join the public ones
 *   ({@link withMembersRefs}, phase 3); the public config and refs stay exactly what everyone sees. A repository
 *   made public whose owner published keys of its earlier history (`private-repos.md` §18): every
 *   reader, signed in or not, gets those keys on `repo.published` (its packs) and, without a
 *   members-key session of their own, on `repo.lane` (its earlier discussion). Such a repo's
 *   home waits for them (`pending`): its packs are skipped or opened by them, so a home handed
 *   out without them would have the page skip, and list as missing, a pack they open.
 * - Private repo: signed out → `signed-out`; not a member → `outsider`; a member whose browser
 *   holds no encryption key → `no-key`; a member with one → the home re-read through their
 *   decryption session (`member`), whose `repo.session` every read of the page then decrypts
 *   through.
 * - Either kind, for a signed-in viewer whose browser holds an encryption key: their letter
 *   reader on `repo.letters` (`letter-session.ts`), which opens what was written to them by name
 *   or by role group, member or not.
 *
 * The decrypted home lives in memory only (a per-tab map for warm navigations, dropped when
 * the vault locks or the encryption key changes).
 */

import { useEffect, useMemo, useRef, useState } from 'react'

import { useAuth } from '@/contexts/auth-context'
import { useAsync } from '@/hooks/use-async'
import { useSdk } from '@/hooks/use-sdk'
import { encryptionOps } from '@/lib/auth/encryption-key'
import { onRepoContentWritten, readMembershipsCached, repoContractIds } from '@/lib/repo'
import {
  forgetPrivateRefs,
  invalidatePrivateSession,
  loadPrivateSessionCached,
  loadPublishedSessionCached,
  onPrivateSessionsClosed,
  privateSessionGeneration,
  peekPublishedSession,
  renewPrivateSession,
  sessionUnwrapper,
  type PrivateSession,
} from '@/lib/repo/private-session'
import { hasMembersKey } from '@/lib/repo/writes'
import { repoHasMembersKey } from '@/lib/repo/members-writes'
import { isBotOnly } from '@/lib/rules/roles'
import { membersAccessOf } from '@/lib/repo/members-access'
import { knownConversion } from '@/lib/repo/converted'
import { DOC } from '@/lib/repo/contract'
import { contractOf, repoSource } from '@/lib/repo/source'
import { letterSessionFor } from '@/lib/repo/letter-session'
import { queryDocuments } from '@/lib/sdk'
import { isPublicRef, loadPrivateHome, withLetterReader, withMembersRefs, withMembersSession, type RepoHome } from '@/lib/view'
import { forgetPrivateNav, sealMembersRefs, sealRepoUrls } from '@/lib/view/private-nav'
import { awaitingOwnRefMoves, forgetOwnRefMoves, OWN_MOVE_ATTEMPTS, showsOwnRefMoves } from '@/lib/view/own-ref-moves'
import { retryUntil } from '@/lib/view/retry'
import type { RepoAddress } from '@/hooks/use-query-param'

export interface PrivateHomeState {
  /** The home to render (the plain one until access is known). */
  readonly home: RepoHome
  /** Access is still being worked out: render a loading state, never the plain home's content. */
  readonly pending: boolean
  readonly error: string | null
  readonly retry: () => void
  /**
   * Before a quiet re-read gives the page `home`: read a private repo's decrypted home from it, so
   * the page then has it at hand. Rejects when that fails, leaving the page and its session alone.
   */
  readonly renew: (home: RepoHome) => Promise<void>
}

/** Decrypted homes of this tab, by (network, repo, viewer): warm navigations paint at once. */
const warm = new Map<string, RepoHome>()
onPrivateSessionsClosed(() => {
  warm.clear()
  forgetPrivateNav()
})

/** Per repo: bumped by every content write of this tab, so a read started before one is not kept warm. */
const writes = new Map<string, number>()

function dropWarm(repoId: string): void {
  for (const k of warm.keys()) if (k.includes(`:${repoId}:`)) warm.delete(k)
}

// This tab moved a ref or stored a pack (a merge, a commit, a branch delete): the session stays
// open (its keys did not change) but reads its refs again. The warm homes still seed the next
// paint (the page stays mounted) while every reader re-reads them.
onRepoContentWritten((repo) => {
  writes.set(repo.repoId, (writes.get(repo.repoId) ?? 0) + 1)
  forgetPrivateRefs(repo)
})

/** Keep `home` warm unless this tab wrote to its repo since its read started (`written`). */
function keepWarm(key: string, repoId: string, written: number, home: RepoHome): void {
  if ((writes.get(repoId) ?? 0) === written) warm.set(key, home)
}

const refreshListeners = new Set<(repoId: string) => void>()

/** How long a failed read of a repository made public's published keys waits before its one retry. */
export const PUBLISHED_RETRY_MS = 1_500

/** Forget a repo's decrypted home and session (Retry / reload: read everything again). */
export function forgetPrivateHome(repo: RepoHome['repo']): void {
  dropWarm(repo.repoId)
  invalidatePrivateSession(repo)
}

/**
 * Re-read a private repo after a write that changed its members or keys: the page keeps showing
 * what it has until the new session is ready (the old one is retired shortly after).
 */
export function refreshPrivateHome(repo: RepoHome['repo']): void {
  forgetPrivateHome(repo)
  for (const l of refreshListeners) l(repo.repoId)
}

/**
 * A member's home, re-read (its session's refs dropped first) until it shows the ref moves this
 * tab made (L-09): a node a block behind still answers with the tip before a merge.
 */
export async function readOwnMoves(repo: RepoHome['repo'], load: () => Promise<RepoHome>, signal?: AbortSignal): Promise<RepoHome> {
  const shows = (h: RepoHome): boolean => showsOwnRefMoves(h.repo, [...h.branches, ...h.tags])
  const attempts = awaitingOwnRefMoves() ? OWN_MOVE_ATTEMPTS : 0
  let first = true
  const home = await retryUntil(
    () => {
      if (!first) forgetPrivateRefs(repo)
      first = false
      return load()
    },
    shows,
    attempts,
    undefined,
    signal,
  )
  // Stopped early (unmounted, or a newer reload): the next read still waits for the move.
  if (attempts > 0 && signal?.aborted !== true && !shows(home)) forgetOwnRefMoves(home.repo)
  return home
}

/**
 * A number that changes whenever `home` is a new object (the plain home was re-read), except when
 * it completes the list page's early home it replaces (`refsPending`: the same repo and
 * config, now with its refs): what was resolved from that one stands, under the new home's refs
 * ({@link withRefsOf}), so the page's reads are not keyed afresh.
 */
function useRevision(home: RepoHome | null): number {
  const last = useRef<{ home: RepoHome | null; rev: number }>({ home, rev: 0 })
  const prev = last.current.home
  if (prev !== home) {
    const completes = prev?.refsPending === true && home !== null && sameRead(prev, home)
    last.current = { home, rev: completes ? last.current.rev : last.current.rev + 1 }
  }
  return last.current.rev
}

/** Whether `home` holds the repo and config `early` was told with (a re-read of the same, for an own ref move, included). */
function sameRead(early: RepoHome, home: RepoHome): boolean {
  if (home.repo !== early.repo && (home.repo.repoId !== early.repo.repoId || home.repo.visibility !== early.repo.visibility)) return false
  return home.config === early.config || JSON.stringify(home.config) === JSON.stringify(early.config)
}

/** `resolved`, read from a list page's early home, with the public refs of `home`, the full one that replaced it. */
function withRefsOf(resolved: RepoHome, home: RepoHome): RepoHome {
  const { refsPending: _pending, refsFailed: _failed, ...rest } = resolved
  return {
    ...rest,
    defaultBranch: home.defaultBranch,
    branches: [...home.branches.filter(isPublicRef), ...resolved.branches.filter((r) => !isPublicRef(r))],
    tags: [...home.tags.filter(isPublicRef), ...resolved.tags.filter((r) => !isPublicRef(r))],
    refsPartial: home.refsPartial,
    membersOnlyRefs: resolved.membersOnlyRefs === true ? true : home.membersOnlyRefs,
  }
}

function tipOidsOf(
  list: readonly { readonly state: { readonly state: string; readonly oid?: string; readonly heads?: readonly { readonly oid: string }[] } }[],
): string[] {
  return list.flatMap((r) =>
    r.state.state === 'resolved' && r.state.oid !== undefined
      ? [r.state.oid]
      : r.state.state === 'diverged' && r.state.heads !== undefined
        ? r.state.heads.map((h) => h.oid)
        : [],
  )
}

function registerMembersRefs(addr: RepoAddress, home: RepoHome, clearIfEmpty: boolean): void {
  const allRefs = [...home.branches, ...home.tags]
  const secretRefs = allRefs.filter((r) => !isPublicRef(r))
  if (!clearIfEmpty && secretRefs.length === 0) return
  const publicRefs = allRefs.filter((r) => isPublicRef(r))
  sealMembersRefs(
    addr,
    secretRefs.map((r) => r.refName),
    tipOidsOf(secretRefs),
    tipOidsOf(publicRefs),
    publicRefs.map((r) => r.refName),
  )
}

export function usePrivateHome(home: RepoHome | null, addr: RepoAddress): PrivateHomeState | null {
  const repo = home?.repo ?? null
  const isPrivate = repo?.visibility === 'private'
  // Made public with earlier epochs its owner may publish: the page's config read said so (it ran
  // before this hook).
  const converted = repo !== null && !isPrivate && knownConversion(repo.repoId)?.sealOffEpoch != null
  const { sdk, ready, network } = useSdk(repoContractIds(repo))
  const { identity, resuming, controller, unlockScope, lockedIdentity } = useAuth()
  // A locked session is still that member (QW2-033): on a public repo the viewer is the identity the
  // Unlock would open, so a member sees "Unlock to read" over members-only content, not an outsider's
  // placeholders. Private repos wait for the unlock as before.
  const viewer = identity ?? lockedIdentity
  // Re-resolve once every session closed (the vault locked, or the encryption key changed).
  const [epoch, setEpoch] = useState(0)
  useEffect(() => onPrivateSessionsClosed(() => setEpoch((n) => n + 1)), [])
  const repoId = repo?.repoId ?? ''
  const reloadRef = useRef<() => void>(() => undefined)
  useEffect(() => {
    const l = (id: string): void => {
      if (id === repoId) reloadRef.current()
    }
    refreshListeners.add(l)
    return () => {
      refreshListeners.delete(l)
    }
  }, [repoId])
  const key = repo === null ? '' : `${network}:${repo.repoId}:${(isPrivate ? identity : viewer) ?? ''}`
  // Re-derive when the plain home is re-read (revalidation, Retry); the session itself is re-read
  // once its view-session TTL runs out, so new pushes and rotations show up.
  const revision = useRevision(home)
  // A repository made public: the keys its owner published, for everyone, read before the page
  // reads anything through the repo; none read (or none published) leaves the plain home. A
  // failed read is tried once more first, so a passing node error does not show packs those keys
  // open as members-only. A page mounted again starts from the keys already read.
  const usable = (session: PrivateSession | null): PrivateSession | null => (session !== null && session.resolution.keys.size > 0 ? session : null)
  const published = useAsync<PrivateSession | null>(
    async () => {
      const read = (): Promise<PrivateSession> => loadPublishedSessionCached(sdk!, (home as RepoHome).repo, network)
      const session = await read().catch(() => new Promise<void>((r) => setTimeout(r, PUBLISHED_RETRY_MS)).then(read)).catch(() => null)
      return usable(session)
    },
    [network, repoId, ready, epoch],
    {
      enabled: converted && ready && sdk !== null && home !== null,
      initial: () => {
        const hit = converted && repo !== null ? peekPublishedSession(repo, network) : undefined
        return hit === undefined ? undefined : usable(hit)
      },
    },
  )
  // The plain home re-read (Retry, a write) drops the cached session and closes it a minute later:
  // read the keys again. The ones in hand stay meanwhile, so the page never waits again.
  const keysRead = useRef({ repoId, revision })
  useEffect(() => {
    const before = keysRead.current
    keysRead.current = { repoId, revision }
    if (converted && before.repoId === repoId && before.revision !== revision) published.reload()
  }, [converted, repoId, revision]) // eslint-disable-line react-hooks/exhaustive-deps
  const publishedKnown = !converted || published.settled
  const keys = converted ? published.data : null
  // The home every reader starts from: with the published keys on `repo.published`, and for a
  // reader without a members-key session of their own (`outsider`) on `repo.lane` too.
  const publishedHome = useMemo<{ base: RepoHome; outsider: RepoHome } | null>(() => {
    if (home === null) return null
    if (keys === null) return { base: home, outsider: home }
    const base: RepoHome = { ...home, repo: { ...home.repo, published: keys } }
    return { base, outsider: { ...base, repo: { ...base.repo, lane: keys } } }
  }, [home, keys])
  /**
   * A public repo's home for this viewer: with their members-key session when they hold one (a
   * current member, or a member removed since who holds earlier key shares: `former`).
   */
  const membersHome = async (generation: number, written: number): Promise<RepoHome> => {
    // Without a members-key session of their own, a reader opens the earlier history with the
    // published keys (`outsider`).
    const { base, outsider } = publishedHome as NonNullable<typeof publishedHome>
    if (viewer === null) return outsider
    const members = await readMembershipsCached(sdk!, base.repo, network)
    const isMember = members.some((m) => m.identity === viewer)
    const lane = await membersAccessOf({
      identity: viewer,
      isMember,
      isBot: isBotOnly(members, viewer),
      // A non-member's answer comes from the page's own config read (no read of its own).
      hasMembersKey: () => (isMember ? hasMembersKey(sdk!, base.repo) : repoHasMembersKey(sdk!, base.repo)),
      ops: () => encryptionOps(sdk!, network, viewer, contractOf(base.repo.forge, DOC.repoKey)),
      // No session at all (the vault locked), or one resumed with the signing key only.
      locked: () => identity === null || controller.unlockScope() === 'signing',
      holdsShare: async () =>
        (await queryDocuments(sdk!, repoSource(base.repo).repoQuery(DOC.repoKey, { where: [['memberId', '==', viewer]], orderBy: [['memberId', 'asc']], limit: 1 }))).length > 0,
      session: async (ops) => {
        const session = await loadPrivateSessionCached(sdk!, base.repo, network, viewer, sessionUnwrapper(ops))
        if (generation !== privateSessionGeneration()) throw new Error('the vault locked; unlock to read members-only content')
        return session
      },
    })
    if (lane === null) return outsider
    if (lane.access !== 'member' && lane.access !== 'former') return { ...outsider, lane }
    // Members-only branches and tags join the public ones (phase 3); a failed read leaves the public refs
    // and must NOT clear previously registered members-only ref names (fail closed while stale data shows).
    const session = withMembersSession(base, lane.session, lane.access)
    let out = session
    let readOk = false
    try {
      out = await withMembersRefs(sdk!, session)
      readOk = true
    } catch {
      out = session
    }
    // A lock while `withMembersRefs` ran closed sessions and wiped `private-nav`: reject the stale
    // result before registering secret refs or keeping it warm.
    if (generation !== privateSessionGeneration()) throw new Error('the vault locked; unlock to read members-only content')
    // Read from an early home (the other public refs still to come): not kept, as it is not the repo's
    // whole ref list, but its members-only names are registered, as the page may already link them.
    if (out.refsPending === true) {
      if (readOk) registerMembersRefs(addr, out, false)
      return out
    }
    if (readOk) registerMembersRefs(addr, out, true)
    keepWarm(key, repoId, written, out)
    return out
  }
  /** `h` with this viewer's letter reader, when their browser holds an encryption key. */
  const withLetters = async (h: RepoHome, generation: number): Promise<RepoHome> => {
    if (identity === null) return h
    const letters = await letterSessionFor(sdk!, network, identity).catch(() => null)
    if (letters === null || generation !== privateSessionGeneration()) return h
    return withLetterReader(h, letters)
  }
  // What `renew` read from the home the page gets next: shown as it is, with no read left to fail.
  const renewed = useRef<{ readonly from: RepoHome; readonly key: string; readonly generation: number; readonly home: RepoHome } | null>(null)
  /** This tab's writes to the repo when the last read here started ({@link keepWarm}). */
  const readAt = useRef(0)
  const state = useAsync<RepoHome>(
    async (signal) => {
      const base = home as RepoHome
      const generation = privateSessionGeneration()
      const written = writes.get(repoId) ?? 0
      readAt.current = written
      if (!isPrivate) {
        const out = await withLetters(await membersHome(generation, written), generation)
        if (generation !== privateSessionGeneration()) throw new Error('the vault locked; unlock to read members-only content')
        if ((out.lane?.access === 'member' || out.lane?.access === 'former') && out.refsPending !== true) keepWarm(key, repoId, written, out)
        return out
      }
      // Once only: a later read of the same home (a member change) reads for itself.
      const opened = renewed.current
      renewed.current = null
      if (opened?.from === base && opened.key === key && opened.generation === generation && opened.home.private?.access === 'member' && !opened.home.private.session.closed) {
        sealRepoUrls(addr)
        keepWarm(key, repoId, written, opened.home)
        return opened.home
      }
      if (identity === null) return { ...base, private: { access: 'signed-out' } }
      const members = await readMembershipsCached(sdk!, base.repo, network)
      if (!members.some((m) => m.identity === identity)) return { ...base, private: { access: 'outsider' } }
      // a bot is never given the repo's key: nothing to unlock, add or repair for it
      if (isBotOnly(members, identity)) return { ...base, private: { access: 'bot' } }
      const ops = await encryptionOps(sdk!, network, identity, contractOf(base.repo.forge, DOC.repoKey))
      if (ops === null) return { ...base, private: { access: 'no-key' } }
      // A session picked up after a reload holds the signing key only: the encryption key needs
      // an interactive unlock in this tab first.
      if (controller.unlockScope() === 'signing') return { ...base, private: { access: 'locked' } }
      const session = await loadPrivateSessionCached(sdk!, base.repo, network, identity, sessionUnwrapper(ops))
      const decrypted = await withLetters(await readOwnMoves(base.repo, () => loadPrivateHome(sdk!, base, session), signal), generation)
      // A lock while this ran ended the session: nothing decrypted may be kept or shown.
      if (generation !== privateSessionGeneration()) throw new Error('the vault locked; unlock to read this private repo')
      // From here on, this repo's links carry tokens instead of decrypted names.
      sealRepoUrls(addr)
      keepWarm(key, repoId, written, decrypted)
      return decrypted
    },
    // An unlock in this tab (inline, or from the sign-in sheet) re-resolves the repo.
    [key, ready, epoch, revision, unlockScope, converted, publishedKnown, keys?.id ?? ''],
    {
      // A kept session is still being picked up: wait, rather than show the signed-out state. A
      // public repo's members-only content is looked up for a signed-in viewer only.
      enabled: (isPrivate || viewer !== null || converted) && ready && sdk !== null && home !== null && !resuming && publishedKnown,
      initial: () => {
        const hit = warm.get(key)
        if (hit === undefined) return undefined
        if (hit.private?.access === 'member') return hit.private.session.closed ? undefined : hit
        return (hit.lane?.access === 'member' || hit.lane?.access === 'former') && !hit.lane.session.closed ? hit : undefined
      },
    },
  )
  const renew = async (next: RepoHome): Promise<void> => {
    if (identity === null || state.data?.private?.access !== 'member') return
    const members = await readMembershipsCached(sdk!, next.repo, network)
    if (!members.some((m) => m.identity === identity)) return
    const ops = await encryptionOps(sdk!, network, identity, contractOf(next.repo.forge, DOC.repoKey))
    if (ops === null) return
    const generation = privateSessionGeneration()
    const opened = await renewPrivateSession(sdk!, next.repo, network, identity, sessionUnwrapper(ops), async (session) =>
      withLetters(await loadPrivateHome(sdk!, next, session), generation),
    )
    renewed.current = { from: next, key, generation, home: opened }
  }
  const reload = (): void => {
    if (converted) published.reload()
    state.reload()
  }
  reloadRef.current = reload
  // A public repo read for a signed-in viewer before their members access is known: marked, so
  // members-only placeholders wait rather than speak to an outsider (one object per home).
  const laneUnknown = !isPrivate && home !== null && viewer !== null && state.error === null && (state.data === null || state.data.repo.repoId !== home.repo.repoId)
  // Resolved from the early home the current one completed: the current home's refs laid over it.
  const resolved = state.data
  const current = useMemo<RepoHome | null>(
    () =>
      resolved === null || resolved.refsPending !== true || home === null || resolved.repo.repoId !== home.repo.repoId
        ? resolved
        : home.refsPending !== true
          ? withRefsOf(resolved, home)
          : resolved.refsFailed === home.refsFailed
            ? resolved
            : { ...resolved, refsFailed: home.refsFailed },
    [resolved, home],
  )
  // Complete now, without another read of the members access: kept for the next page like one read whole.
  useEffect(() => {
    if (current === null || current === resolved || current.refsPending === true || current.lane === undefined) return
    if ((current.lane.access === 'member' || current.lane.access === 'former') && !current.lane.session.closed) keepWarm(key, repoId, readAt.current, current)
  }, [current, resolved, key, repoId])
  const loadingHome = useMemo<RepoHome | null>(
    () => (laneUnknown && publishedHome !== null ? { ...publishedHome.base, laneLoading: true } : null),
    [laneUnknown, publishedHome],
  )
  if (home === null || publishedHome === null) return null
  // A public repo renders at once; once a member's members-key session is ready the page re-reads
  // its discussion through it (`contentKey`). A failed lookup leaves the public view as it is.
  if (!isPrivate) {
    // A repository made public waits for the keys its owner published (R9: its packs are skipped
    // or opened by them).
    if (!publishedKnown) return { home, pending: true, error: null, retry: reload, renew }
    const data = current
    const fresh = data !== null && state.error === null && data.repo.repoId === home.repo.repoId ? data : loadingHome ?? publishedHome.outsider
    // Before anything renders a link: warm seeds are keyed by repoId, so an address form that
    // differs from the first tab visit (e.g. with/without `?repo=`) must register its members-only
    // refs synchronously for `addr` too (idempotent; skipped if the session already closed).
    if ((fresh.lane?.access === 'member' || fresh.lane?.access === 'former') && !fresh.lane.session.closed) {
      registerMembersRefs(addr, fresh, false)
    }
    return { home: fresh, pending: false, error: null, retry: reload, renew }
  }
  if (state.error !== null) return { home, pending: false, error: state.error, retry: state.reload, renew }
  if (state.data === null) return { home, pending: true, error: null, retry: state.reload, renew }
  // Before anything renders a link: whatever address form reached this repo (a pinned id, a DPNS
  // owner), its links carry tokens, including on a warm seed (idempotent).
  if (state.data.private?.access === 'member') sealRepoUrls(addr)
  return { home: state.data, pending: false, error: null, retry: state.reload, renew }
}
