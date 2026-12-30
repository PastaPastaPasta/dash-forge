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
 * again) shows again. A removal made elsewhere (dg, another browser) leaves no mark here: their
 * standing consent shows again until it is older than {@link INVITE_WINDOW_MS}.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'

import { NETWORKS, type Network } from '../constants'
import { idbGet, idbUpdate } from '../idb'
import { readConsentRows, readMembershipsCached, type ConsentRow, type RepoRef } from '../repo'
import type { DiscoveredRepo } from './discovery'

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
export function freshConsents(repo: DiscoveredRepo, consents: readonly ConsentRow[], marks: InviteMarks, now: number): ConsentRow[] {
  return consents.filter((c) => c.identity !== repo.ownerId && c.createdAt >= now - INVITE_WINDOW_MS && !inviteHandled(marks, repo.key, c))
}

const consentsCache = new Map<string, { readonly at: number; readonly promise: Promise<ConsentRow[]> }>()

function consentsCached(sdk: EvoSDK, ref: RepoRef, network: Network, now: number): Promise<ConsentRow[]> {
  const key = `${network}:${ref.repoId}`
  const hit = consentsCache.get(key)
  if (hit !== undefined && now - hit.at < CONSENTS_TTL_MS) return hit.promise
  const promise = readConsentRows(sdk, ref)
  consentsCache.set(key, { at: now, promise })
  promise.catch(() => {
    if (consentsCache.get(key)?.promise === promise) consentsCache.delete(key)
  })
  return promise
}

/** Test hook: forget the cached consents. */
export function resetInviteCache(): void {
  consentsCache.clear()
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
  const per = await Promise.all(
    inviteRepos(owned, me).map(async (repo): Promise<PendingInviteRow[]> => {
      const ref: RepoRef = { forge, repoId: repo.key, ownerId: repo.ownerId, name: repo.slug, visibility: repo.visibility }
      try {
        const fresh = freshConsents(repo, await consentsCached(sdk, ref, network, now), marks, now)
        if (fresh.length === 0) return []
        const members = new Set((await readMembershipsCached(sdk, ref, network)).map((m) => m.identity))
        return fresh.filter((c) => !members.has(c.identity)).map((c) => ({ repo, identity: c.identity, at: c.createdAt }))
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
export async function markInviteHandled(network: Network, me: string, repoId: string, identity: string, at = Date.now()): Promise<void> {
  try {
    await idbUpdate<InviteMarks>('inbox', storeKey(network, me), (current) => {
      const next = Object.entries({ ...(current ?? {}), [markKey(repoId, identity)]: at })
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_INVITE_MARKS)
      return [[storeKey(network, me), Object.fromEntries(next)]]
    })
  } catch {
    // Storage unavailable: the row stays.
  }
}
