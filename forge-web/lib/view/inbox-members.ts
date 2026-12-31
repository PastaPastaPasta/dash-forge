/**
 * The notifications about joining a repo, read beside the inbox's feeds on every poll:
 *
 * - **Mine to add** ({@link pollJoinRequests}): someone agreed to join a repo I own and waits to be
 *   added. One item per person and acceptance, read by itself once they are a member, dismissed or
 *   added and removed.
 * - **I was added** ({@link accessAnswered}): an invitation accepted in this browser and not answered
 *   yet is checked every poll, so "gave you access" arrives then, not at the subscriptions' next
 *   refresh (`SUBS_TTL_MS`). So is a new role in a repo I belong to already.
 *
 * Both keep their state in the `inbox` store, under the identity's prefix, so "Sign out" clears it.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'

import type { Network } from '../constants'
import type { ForgeIds } from '../deployments'
import { idbGet, idbUpdate } from '../idb'
import { readMemberRepoIds } from '../repo/members'
import { HOME_INVITE_REPOS, loadInviteMarks, readJoinRequests, type JoinRequest } from './home-invites'
import { BACKFILL_MS, MAX_ITEMS, inboxClears, loadItems, type InboxItem, type Subscriptions } from './inbox'

const itemKey = (network: Network, me: string, id: string): string => `${network}:${me}:item:${id}`

/**
 * A "ready to join" item. Stored as a kind earlier builds draw (a row about the repo, leading to
 * its home): they share the store.
 */
export function joinItem({ repo, identity, at }: JoinRequest): InboxItem {
  return { id: `join:${repo.id}:${identity}:${at}`, kind: 'repoPublic', joins: true, repo, what: 'is ready to join', actor: identity, at, read: false }
}

/** Read who waits to be added to my repos: a new one becomes an item, and the item of one who no longer waits is read. */
export async function pollJoinRequests(sdk: EvoSDK, network: Network, me: string, subs: Subscriptions, { now = Date.now(), stop = () => false }: { now?: number; stop?: () => boolean } = {}): Promise<void> {
  const repos = subs.repos.filter((r) => r.reason === 'owner').slice(0, HOME_INVITE_REPOS).map((r) => r.repo)
  if (repos.length === 0) return
  const clears = inboxClears(network, me)
  const stopped = (): boolean => stop() || inboxClears(network, me) !== clears
  const { rows, read, unsure } = await readJoinRequests(sdk, network, me, repos, await loadInviteMarks(network, me), now)
  const items = await loadItems(network, me)
  const waiting = new Map(rows.map((r) => [joinItem(r).id, joinItem(r)]))
  // A full inbox drops its oldest read items: one older than all it keeps was here before.
  const floor = items.length >= MAX_ITEMS ? Math.min(...items.map((i) => i.at)) : -Infinity
  for (const item of waiting.values()) {
    if (stopped()) return
    if (item.at < now - BACKFILL_MS || item.at <= floor) continue
    const key = itemKey(network, me, item.id)
    await idbUpdate<InboxItem>('inbox', key, (stored) => (stored === undefined ? [[key, item]] : []))
  }
  for (const item of items) {
    if (item.joins !== true || item.read || waiting.has(item.id) || !read.has(item.repo.id) || unsure.has(`${item.repo.id}:${item.actor}`)) continue
    if (stopped()) return
    const key = itemKey(network, me, item.id)
    await idbUpdate<InboxItem>('inbox', key, (stored) => (stored === undefined ? [] : [[key, { ...stored, read: true }]]))
  }
}

/** The repos I agreed to join in this browser and was not seen added to yet: repo id → when. */
type Awaiting = Readonly<Record<string, number>>

const awaitingKey = (network: Network, me: string): string => `${network}:${me}:awaitingAccess`

/** I accepted `repoId`'s invitation here: look for the answer on every poll. Never throws. */
export async function awaitAccess(network: Network, me: string, repoId: string, at = Date.now()): Promise<void> {
  const key = awaitingKey(network, me)
  await idbUpdate<Awaiting>('inbox', key, (current) => [[key, { ...current, [repoId]: at }]]).catch(() => undefined)
}

/** How far behind the subscriptions' own time a node they were read from may have been. */
export const NODE_LAG_MS = 5 * 60_000

/** How many memberships the subscriptions read at most (`listReposByOwner`). */
export const MEMBER_READ_MAX = 50

/** Repos whose subscription says I am a member of someone else's: where my role can change. */
const ROLE_REASONS: ReadonlySet<string> = new Set(['maintainer', 'writer', 'triage', 'reader', 'bot'])

/** Whether `mine` holds a role given since `subs` were computed (a role change is a new document). */
function roleGivenSince(subs: Subscriptions, me: string, mine: readonly { readonly repoId: string; readonly createdAt: number; readonly addedBy: string }[]): boolean {
  // past the repos the subscriptions read, a role can be missing from them for good: ask about it once
  const since = subs.at - (mine.length > MEMBER_READ_MAX ? 0 : NODE_LAG_MS)
  const told = new Map((subs.grants ?? []).map((g) => [g.repo.id, g.at]))
  return mine.some((r) => r.addedBy !== me && r.createdAt > since && r.createdAt > (told.get(r.repoId) ?? -Infinity))
}

/**
 * Whether a repo I accepted here ({@link awaitAccess}) has added me since `subs` were computed, so
 * they need computing again, or a repo I belong to gave me another role. An invitation that `subs`
 * read since hold, or older than {@link BACKFILL_MS}, is let go.
 */
export async function accessAnswered(sdk: EvoSDK, network: Network, forge: ForgeIds, me: string, subs: Subscriptions | undefined, now = Date.now()): Promise<boolean> {
  const key = awaitingKey(network, me)
  const awaiting = await idbGet<Awaiting>('inbox', key)
  // A repo the cap left out may be one I belong to.
  const member = subs?.repos.some((r) => ROLE_REASONS.has(r.reason)) === true || (subs?.droppedRepos ?? 0) > 0
  if (awaiting === undefined && !member) return false
  const known = new Set([...(subs?.repos ?? []).filter((r) => r.reason !== 'watched' && r.reason !== 'starred').map((r) => r.repo.id), ...(subs?.grants ?? []).map((g) => g.repo.id)])
  const over = Object.entries(awaiting ?? {}).filter(([id, at]) => (known.has(id) && (subs?.at ?? 0) > at) || at < now - BACKFILL_MS)
  if (over.length > 0) {
    await idbUpdate<Awaiting>('inbox', key, (current) => {
      const left = Object.entries(current ?? {}).filter(([id, at]) => !over.some(([o, t]) => o === id && t === at))
      return [[key, left.length === 0 ? undefined : Object.fromEntries(left)]]
    })
  }
  const waiting = Object.keys(awaiting ?? {}).filter((id) => !over.some(([o]) => o === id))
  if (waiting.length === 0 && !member) return false
  const mine = await readMemberRepoIds(sdk, forge, me)
  return waiting.some((id) => mine.some((r) => r.repoId === id)) || (member && subs !== undefined && roleGivenSince(subs, me, mine))
}
