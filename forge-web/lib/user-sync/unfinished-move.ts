/**
 * Whether a move of settings sync to a new key (or a turn-on) stopped part-way, as this browser
 * sees it: the move it started has not finished here (its pending marker), or the identity still
 * has a `state`, `share` or `grant` under a key other than its current one. Either way the one next
 * step is "Finish the move", which carries on from where it stopped.
 */

import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'

import type { IdentitySyncKey, UserSyncPort } from './platform'
import { SyncKeyBehindError } from './service'

export interface PendingMoveKey {
  readonly keyId: number
  readonly pub: Uint8Array
  /** When it was recorded (ms); 0 for a marker an older build wrote. */
  readonly at?: number
}

export interface PendingMove {
  get(): PendingMoveKey | null
  set(key: PendingMoveKey | null): void
}

/** The key a move from this browser registered and has not finished: an id and a public key (no secret), in localStorage. */
export function pendingMove(networkKey: string, identityId: string, now: () => number = Date.now): PendingMove {
  const key = `forge.syncMovePending:${networkKey}:${identityId}`
  return {
    get() {
      try {
        const v = JSON.parse(localStorage.getItem(key) ?? 'null') as { keyId?: unknown; pub?: unknown; at?: unknown } | null
        return v !== null && typeof v.keyId === 'number' && typeof v.pub === 'string' ? { keyId: v.keyId, pub: hexToBytes(v.pub), at: typeof v.at === 'number' ? v.at : 0 } : null
      } catch {
        return null
      }
    },
    set(v) {
      try {
        if (v === null) localStorage.removeItem(key)
        else localStorage.setItem(key, JSON.stringify({ keyId: v.keyId, pub: bytesToHex(v.pub), at: now() }))
      } catch {
        /* storage refused: a retry from here reads the identity alone */
      }
    },
  }
}

/** How long a marker alone (Platform can't be read) says a move is unfinished, and how long one whose key never showed up is kept. */
export const PENDING_TRUST_MS = 15 * 60_000

const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i])

function currentOf(keys: readonly IdentitySyncKey[]): IdentitySyncKey | null {
  return keys.filter((k) => !k.disabled).reduce<IdentitySyncKey | null>((a, k) => (a === null || k.keyId > a.keyId ? k : a), null)
}

/** (identity, held key, current key) this tab already found finished: the documents are listed once per change of key. */
const finished = new Set<string>()

/**
 * True when the move is not finished for this browser, which holds `heldKeyId` (null: none):
 * - a move from here registered a key (`pending`) and Platform can't be read just after (the
 *   network is down), or that key is the current one and this browser doesn't hold it yet;
 * - some `state` or `share` of the identity is sealed under, or a grant of it was sent from, a key
 *   other than the current one (only asked when this browser holds a key).
 * False when it can't tell (no read, or no live sync key at all). A marker whose key the identity
 * never got (the update didn't land) is dropped once it is old.
 */
export async function moveUnfinished(port: UserSyncPort, identityId: string, heldKeyId: number | null, pending: PendingMove, now: () => number = Date.now): Promise<boolean> {
  const marker = pending.get()
  const read = await port.identitySyncKeys(identityId).catch(() => null)
  if (read === null) return marker !== null && now() - (marker.at ?? 0) < PENDING_TRUST_MS
  const current = currentOf(read.keys)
  if (marker !== null && !read.keys.some((k) => same(k.pub, marker.pub)) && now() - (marker.at ?? 0) >= PENDING_TRUST_MS) pending.set(null)
  if (current === null) return false
  if (marker !== null && same(marker.pub, current.pub) && heldKeyId !== current.keyId) return true
  if (heldKeyId === null) return false
  const seen = `${identityId}:${heldKeyId}:${current.keyId}`
  if (finished.has(seen)) return false
  const states = await port.statesOf(identityId)
  if (states.some((s) => s.fields.keyId !== current.keyId)) return true
  const shares = await port.sharesOf(identityId)
  if (shares.some((s) => s.share.fields.keyId !== current.keyId)) return true
  const grants = await Promise.all(shares.map(({ repoId }) => port.grantsOf(identityId, repoId)))
  if (grants.flat().some((g) => g.fields.senderKeyId !== current.keyId)) return true
  finished.add(seen)
  return false
}

/** Refuse ({@link SyncKeyBehindError}) to sync while a move is unfinished for this browser ({@link moveUnfinished}). */
export async function assertMoveFinished(port: UserSyncPort, networkKey: string, identityId: string, heldKeyId: number): Promise<void> {
  if (await moveUnfinished(port, identityId, heldKeyId, pendingMove(networkKey, identityId))) throw new SyncKeyBehindError(heldKeyId, heldKeyId)
}

/** Forget what {@link moveUnfinished} found finished (tests). */
export function forgetFinishedMoves(): void {
  finished.clear()
}
