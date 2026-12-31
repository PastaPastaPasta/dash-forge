/**
 * Role changes an owner started in this browser and did not finish. A `writer` document is
 * immutable, so moving someone between the roles it carries removes them and adds them again: a
 * tab closed in between leaves them out, with nothing on Platform saying what was meant. The change
 * is noted here just before the removal and let go once they are added back, so Settings → Members
 * can offer to finish it rather than list them as removed.
 *
 * Kept in the `inbox` store under the identity's prefix, so "Sign out" clears it; earlier builds
 * leave the entry alone. It names roles only, never a key.
 */

import type { Network } from '../constants'
import { idbGet, idbUpdate } from '../idb'
import type { Membership, Role } from '../rules/v2'

export interface RoleChange {
  readonly from: Role
  readonly to: Role
  /** When the old role was about to be removed. */
  readonly at: number
}

type RoleChanges = Readonly<Record<string, RoleChange>>

/** A change noted longer ago than this, of someone who is still a member, never removed them. */
export const STARTED_MS = 10 * 60_000

/** Unfinished changes kept at most (the newest). */
export const MAX_ROLE_CHANGES = 100

const storeKey = (network: Network, me: string): string => `${network}:${me}:roleChanges`
const changeKey = (repoId: string, identity: string): string => `${repoId}:${identity}`

/** How long a change waits for storage, which must not hold it up when it does not answer. */
const STORAGE_WAIT_MS = 2_000
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** The changes this tab is making now; other tabs know them by a lock, which goes with the tab. */
const running = new Set<string>()
const locks = (): LockManager | undefined => (typeof navigator === 'undefined' ? undefined : navigator.locks)
const runKey = (network: Network, me: string, repoId: string, identity: string): string => `${network}:${me}:${changeKey(repoId, identity)}`

async function update(network: Network, me: string, edit: (all: Record<string, RoleChange>) => void): Promise<void> {
  const key = storeKey(network, me)
  const saved = idbUpdate<RoleChanges>('inbox', key, (current) => {
    const all = { ...(current ?? {}) }
    edit(all)
    const left = Object.entries(all)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, MAX_ROLE_CHANGES)
    return [[key, left.length === 0 ? undefined : Object.fromEntries(left)]]
  }).catch(() => undefined)
  await Promise.race([saved, sleep(STORAGE_WAIT_MS)])
}

/**
 * Run a role change, which calls `removing` just before it removes the old role. The note stays
 * when the change fails after that, and never keeps the change from running.
 */
export async function withRoleChange<T>(
  network: Network,
  me: string,
  repoId: string,
  identity: string,
  from: Role,
  to: Role,
  change: (removing: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const run = runKey(network, me, repoId, identity)
  const make = async (): Promise<T> => {
    const result = await change(() => update(network, me, (all) => void (all[changeKey(repoId, identity)] = { from, to, at: Date.now() })))
    await forgetRoleChange(network, me, repoId, identity)
    return result
  }
  running.add(run)
  try {
    const manager = locks()
    return await (manager === undefined ? make() : manager.request(run, { ifAvailable: true }, make))
  } finally {
    running.delete(run)
  }
}

/** `identity` was removed or dismissed on purpose, or added back: nothing is left to finish. */
export function forgetRoleChange(network: Network, me: string, repoId: string, identity: string): Promise<void> {
  return forget(network, me, repoId, identity)
}

/** Let the note go, unless it is no longer the one of `at`: another tab began a change since. */
function forget(network: Network, me: string, repoId: string, identity: string, at?: number): Promise<void> {
  const key = changeKey(repoId, identity)
  return update(network, me, (all) => {
    if (at === undefined || all[key]?.at === at) delete all[key]
  })
}

/**
 * The changes of `repoId` left unfinished, by identity: of those who are not in `members`, and not
 * being made now. The ones `members` shows finished, or never begun, are let go.
 */
export async function unfinishedRoleChanges(
  network: Network,
  me: string,
  repoId: string,
  members: readonly Pick<Membership, 'identity' | 'createdAt'>[],
  now = Date.now(),
): Promise<ReadonlyMap<string, RoleChange>> {
  const saved = idbGet<RoleChanges>('inbox', storeKey(network, me)).catch(() => undefined)
  const all = (await Promise.race([saved, sleep(STORAGE_WAIT_MS)])) ?? {}
  const held = new Set((await locks()?.query().catch(() => undefined))?.held?.map((l) => l.name))
  const out = new Map<string, RoleChange>()
  for (const [key, change] of Object.entries(all)) {
    if (!key.startsWith(`${repoId}:`)) continue
    const identity = key.slice(repoId.length + 1)
    const run = runKey(network, me, repoId, identity)
    if (running.has(run) || held.has(run)) continue
    const member = members.find((m) => m.identity === identity)
    if (member === undefined) out.set(identity, change)
    else if (member.createdAt >= change.at || now - change.at > STARTED_MS) await forget(network, me, repoId, identity, change.at)
  }
  return out
}
