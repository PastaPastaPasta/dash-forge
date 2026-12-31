/**
 * Consents not acted on yet, for the owner's signed-in home (wave 22): adding a member takes their
 * own `consent` first, and the owner had no way to learn it had arrived but to open Settings →
 * Members. Nothing on chain records an invitation, and anyone may consent, so a row says they are
 * ready to join, never that they answered the owner. Reads only: each of the owner's most recent repos' consents (cached a
 * few minutes), and its members (the shared membership cache) only when a consent is new to it.
 *
 * What the owner handled here (dismissed on the home, or removed the member in Settings) is kept
 * in the inbox's IndexedDB store, per network and identity like the rest of the inbox, so "Sign
 * out" clears it too. A consent made after that mark (they withdrew and accepted
 * again) shows again. A removal made elsewhere (dg, another browser) leaves no mark here, so one is
 * made when this browser reads them as a member, and their copy of the members key says
 * they were added after they agreed. Without either (a public repo with no members-only content, added and removed elsewhere)
 * their standing consent shows until it is older than {@link INVITE_WINDOW_MS}.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'

import { NETWORKS, type Network } from '../constants'
import { idbGet, idbUpdate } from '../idb'
import type { ForgeIds } from '../deployments'
import type { Membership } from '../rules/v2'
import { holdsKeyShareSince, readConsentRows, readConsentRowsOfRepos, readMembershipsCached, type ConsentRow, type RepoRef } from '../repo'
import type { DiscoveredRepo } from './discovery'
import type { RepoLite } from './mine'

/** Settings → Members opened for this invitee (an identity id): their pending row is brought into view. */
export const INVITEE_PARAM = 'invitee'

/** The owner's repos whose invitations the home reads at most: the most recently pushed or created. */
export const HOME_INVITE_REPOS = 8

/** Rows the home lists at most. */
export const HOME_INVITES = 5

/** An acceptance older than this is not news; Settings → Members still lists it. */
export const INVITE_WINDOW_MS = 30 * 24 * 60 * 60_000

/** How long a repo's consents read stands before the home reads them again. */
export const CONSENTS_TTL_MS = 2 * 60_000

/** Handled marks kept at most (the newest). */
export const MAX_INVITE_MARKS = 200

/** An invitee who accepted and is not a member yet. */
export interface PendingInviteRow {
  readonly repo: DiscoveredRepo
  readonly identity: string
  /** When they accepted (the consent's `$createdAt`). */
  readonly at: number
}

/** Handled invitations: `repoId:identity` → when (ms). */
export type InviteMarks = Readonly<Record<string, number>>

const markKey = (repoId: string, identity: string): string => `${repoId}:${identity}`

/** The repos the home reads: owned by `me`, newest push (else creation) first, at most `max`. */
export function inviteRepos(owned: readonly DiscoveredRepo[], me: string, max = HOME_INVITE_REPOS): DiscoveredRepo[] {
  const recent = (r: DiscoveredRepo): number => Math.max(r.pushedAt ?? 0, r.createdAt)
  return owned
    .filter((r) => r.ownerId === me)
    .sort((a, b) => recent(b) - recent(a))
    .slice(0, max)
}

/** Whether the owner handled `consent` (dismissed it, or removed the member) since it was made. */
export function inviteHandled(marks: InviteMarks, repoId: string, consent: ConsentRow): boolean {
  const at = marks[markKey(repoId, consent.identity)]
  return at !== undefined && at >= consent.createdAt
}

/** The consents of `repo` worth a row: not the owner's, recent, and not handled since they were made. */
export function freshConsents(repo: Pick<DiscoveredRepo, 'key' | 'ownerId'>, consents: readonly ConsentRow[], marks: InviteMarks, now: number): ConsentRow[] {
  return consents.filter((c) => c.identity !== repo.ownerId && c.createdAt >= now - INVITE_WINDOW_MS && !inviteHandled(marks, repo.key, c))
}

const consentsCache = new Map<string, { readonly at: number; readonly promise: Promise<ConsentRow[]> }>()

/** Each repo's consents, those read less than `maxAge` ago from the cache, the rest by one query where they fit in its page. */
function consentsOf(sdk: EvoSDK, forge: ForgeIds, repos: readonly RepoRef[], network: Network, now: number, maxAge: number): Map<string, Promise<ConsentRow[]>> {
  const keyOf = (id: string): string => `${network}:${id}`
  const stale = repos.filter((r) => {
    const hit = consentsCache.get(keyOf(r.repoId))
    return hit === undefined || now - hit.at >= maxAge
  })
  const together = stale.length > 1 ? readConsentRowsOfRepos(sdk, forge, stale.map((r) => r.repoId)).catch(() => null) : Promise.resolve(null)
  for (const ref of stale) {
    const key = keyOf(ref.repoId)
    const promise = together.then((by) => by?.get(ref.repoId) ?? readConsentRows(sdk, ref))
    consentsCache.set(key, { at: now, promise })
    promise.catch(() => {
      if (consentsCache.get(key)?.promise === promise) consentsCache.delete(key)
    })
  }
  return new Map(repos.map((r) => [r.repoId, consentsCache.get(keyOf(r.repoId))!.promise]))
}

/** Test hook: forget the cached consents. */
export function resetInviteCache(): void {
  consentsCache.clear()
  notHeldAt.clear()
}

/** Consents whose author held no key share when last looked, so a waiting person costs no read on every poll. */
const notHeldAt = new Map<string, number>()
const NOT_HELD_TTL_MS = 10 * 60_000
const heldKey = (repo: RepoRef, c: ConsentRow): string => `${repo.repoId}:${c.identity}:${c.createdAt}`

/**
 * Of `consents` (of people who are not members), those who were given a copy of `repo`'s members
 * key (a private repo's, or a public one's with members-only content) after they agreed: they were
 * added, then removed somewhere else.
 */
export async function removedSince(sdk: EvoSDK, repo: RepoRef, consents: readonly ConsentRow[]): Promise<ConsentRow[]> {
  if (consents.length === 0) return []
  const now = Date.now()
  const held = await Promise.all(
    consents.map(async (c) => {
      const key = heldKey(repo, c)
      if (now - (notHeldAt.get(key) ?? -Infinity) < NOT_HELD_TTL_MS) return false
      const holds = await holdsKeyShareSince(sdk, repo, c.identity, c.createdAt).catch(() => null)
      if (holds === false) notHeldAt.set(key, now)
      return holds === true
    }),
  )
  return consents.filter((_, i) => held[i])
}

/**
 * The consents that `members` answer: made before the membership they led to. A membership older
 * than the consent answers an earlier one (a list read before they were removed and agreed again).
 */
export function answeredConsents(members: readonly Pick<Membership, 'identity' | 'createdAt'>[], consents: readonly ConsentRow[]): ConsentRow[] {
  return consents.filter((c) => members.some((m) => m.identity === c.identity && m.createdAt >= c.createdAt))
}

/**
 * Who agreed to join `repo` and waits to be added; those since added (or added
 * and removed) are marked handled here. `unsure`: those who still show as the member they were
 * before they agreed again.
 */
async function waitingIn(sdk: EvoSDK, network: Network, me: string, repo: RepoRef, consents: readonly ConsentRow[], marks: InviteMarks, now: number): Promise<{ readonly waiting: ConsentRow[]; readonly unsure: ConsentRow[] }> {
  const fresh = freshConsents({ key: repo.repoId, ownerId: repo.ownerId }, consents, marks, now)
  if (fresh.length === 0) return { waiting: [], unsure: [] }
  const members = await readMembershipsCached(sdk, repo, network)
  const out = fresh.filter((c) => !members.some((m) => m.identity === c.identity))
  const removed = await removedSince(sdk, repo, out)
  const answered = answeredConsents(members, fresh)
  await markConsentsHandled(network, me, repo.repoId, [...answered, ...removed])
  return { waiting: out.filter((c) => !removed.includes(c)), unsure: fresh.filter((c) => !answered.includes(c) && !out.includes(c)) }
}

/**
 * The invitees of `me`'s recent repos who accepted and are not members yet, newest first, at most
 * {@link HOME_INVITES}. A repo whose read fails lists nothing (the home has no error for this).
 */
export async function readPendingInvites(
  sdk: EvoSDK,
  network: Network,
  me: string,
  owned: readonly DiscoveredRepo[],
  marks: InviteMarks,
  now = Date.now(),
): Promise<PendingInviteRow[]> {
  const forge = NETWORKS[network].v2
  if (forge === null) return []
  const refs = new Map(inviteRepos(owned, me).map((repo) => [repo, { forge, repoId: repo.key, ownerId: repo.ownerId, name: repo.slug, visibility: repo.visibility } satisfies RepoRef] as const))
  const consents = consentsOf(sdk, forge, [...refs.values()], network, now, CONSENTS_TTL_MS)
  const per = await Promise.all(
    [...refs].map(async ([repo, ref]): Promise<PendingInviteRow[]> => {
      try {
        const { waiting } = await waitingIn(sdk, network, me, ref, await consents.get(ref.repoId)!, marks, now)
        return waiting.map((c) => ({ repo, identity: c.identity, at: c.createdAt }))
      } catch {
        return []
      }
    }),
  )
  return per
    .flat()
    .sort((a, b) => b.at - a.at)
    .slice(0, HOME_INVITES)
}

/** Someone waiting to be added to a repo of mine. */
export interface JoinRequest {
  readonly repo: RepoLite
  readonly identity: string
  /** When they agreed (the consent's `$createdAt`). */
  readonly at: number
}

/**
 * {@link readPendingInvites} for the notifications: of `repos` (mine, the first
 * {@link HOME_INVITE_REPOS}), read now; `read` says which were, so what is gone from them is known, but for
 * `unsure` (`repoId:identity`), whose membership may be the one before they agreed again.
 */
export async function readJoinRequests(
  sdk: EvoSDK,
  network: Network,
  me: string,
  repos: readonly RepoLite[],
  marks: InviteMarks,
  now = Date.now(),
): Promise<{ readonly rows: readonly JoinRequest[]; readonly read: ReadonlySet<string>; readonly unsure: ReadonlySet<string> }> {
  const forge = NETWORKS[network].v2
  const read = new Set<string>()
  const unsure = new Set<string>()
  if (forge === null || repos.length === 0) return { rows: [], read, unsure }
  const refs = new Map(repos.slice(0, HOME_INVITE_REPOS).map((repo) => [repo, { forge, repoId: repo.id, ownerId: repo.ownerId, name: repo.name, visibility: repo.private ? 'private' : 'public' } satisfies RepoRef] as const))
  const consents = consentsOf(sdk, forge, [...refs.values()], network, now, 0)
  const per = await Promise.all(
    [...refs].map(async ([repo, ref]): Promise<JoinRequest[]> => {
      try {
        const { waiting, unsure: stale } = await waitingIn(sdk, network, me, ref, await consents.get(ref.repoId)!, marks, now)
        read.add(repo.id)
        for (const c of stale) unsure.add(`${repo.id}:${c.identity}`)
        return waiting.map((c) => ({ repo, identity: c.identity, at: c.createdAt }))
      } catch {
        return []
      }
    }),
  )
  return { rows: per.flat().sort((a, b) => b.at - a.at), read, unsure }
}

function storeKey(network: Network, me: string): string {
  return `${network}:${me}:invitesHandled`
}

/** What `me` handled in this browser; empty without storage. */
export async function loadInviteMarks(network: Network, me: string): Promise<InviteMarks> {
  try {
    return (await idbGet<InviteMarks>('inbox', storeKey(network, me))) ?? {}
  } catch {
    return {}
  }
}

/**
 * Mark `identity`'s acceptance for `repoId` handled by `me` (dismissed, or removed as a member):
 * the home lists it no more. Never throws: losing the mark only shows the row again.
 */
export function markInviteHandled(network: Network, me: string, repoId: string, identity: string, at = Date.now()): Promise<void> {
  return raiseMarks(network, me, [[markKey(repoId, identity), at]])
}

/** {@link markInviteHandled} for each of `consents` as it stands: one they make later still shows. */
export function markConsentsHandled(network: Network, me: string, repoId: string, consents: readonly ConsentRow[]): Promise<void> {
  return raiseMarks(network, me, consents.map((c) => [markKey(repoId, c.identity), c.createdAt]))
}

async function raiseMarks(network: Network, me: string, marks: readonly (readonly [string, number])[]): Promise<void> {
  if (marks.length === 0) return
  try {
    await idbUpdate<InviteMarks>('inbox', storeKey(network, me), (current) => {
      const all: Record<string, number> = { ...(current ?? {}) }
      for (const [key, at] of marks) all[key] = Math.max(all[key] ?? 0, at)
      const next = Object.entries(all)
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_INVITE_MARKS)
      return [[storeKey(network, me), Object.fromEntries(next)]]
    })
  } catch {
    // Storage unavailable: the row stays.
  }
}
