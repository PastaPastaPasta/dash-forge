/**
 * Whether a move of settings sync to a new key stopped part-way, as this browser sees it: the move
 * it started has not finished here (its pending marker), or the identity still has a `state`,
 * `share` or `grant` under a key other than its current one. Either way the one next step is
 * "Finish the move" (`moveSyncKey` carries on from where it stopped).
 */

import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'

import type { IdentitySyncKey, UserSyncPort } from './platform'

export interface PendingMoveKey {
  readonly keyId: number
  readonly pub: Uint8Array
}

export interface PendingMove {
  get(): PendingMoveKey | null
  set(key: PendingMoveKey | null): void
}

/** The key a move from this browser registered and has not finished: an id and a public key (no secret), in localStorage. */
export function pendingMove(networkKey: string, identityId: string): PendingMove {
  const key = `forge.syncMovePending:${networkKey}:${identityId}`
  return {
    get() {
      try {
        const v = JSON.parse(localStorage.getItem(key) ?? 'null') as { keyId?: unknown; pub?: unknown } | null
        return v !== null && typeof v.keyId === 'number' && typeof v.pub === 'string' ? { keyId: v.keyId, pub: hexToBytes(v.pub) } : null
      } catch {
        return null
      }
    },
    set(v) {
      try {
        if (v === null) localStorage.removeItem(key)
        else localStorage.setItem(key, JSON.stringify({ keyId: v.keyId, pub: bytesToHex(v.pub) }))
      } catch {
        /* storage refused: a retry from here reads the identity alone */
      }
    },
  }
}

const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i])

function currentOf(keys: readonly IdentitySyncKey[]): IdentitySyncKey | null {
  return keys.filter((k) => !k.disabled).reduce<IdentitySyncKey | null>((a, k) => (a === null || k.keyId > a.keyId ? k : a), null)
}

/** (identity, held key, current key) this tab already found finished: the documents are listed once per change of key. */
const finished = new Set<string>()

/**
 * True when the move is not finished for this browser, which holds `heldKeyId`:
 * - a move from here registered a key (`pending`) and the identity can't be read (the network is
 *   down), or that key is the current one and this browser doesn't hold it yet;
 * - some `state` or `share` of the identity is sealed under, or a grant of it was sent from, a key
 *   other than the current one.
 * False when it can't tell (no read, or no live sync key at all).
 */
export async function moveUnfinished(port: UserSyncPort, identityId: string, heldKeyId: number, pending: PendingMoveKey | null): Promise<boolean> {
  const read = await port.identitySyncKeys(identityId).catch(() => null)
  if (read === null) return pending !== null
  const current = currentOf(read.keys)
  if (current === null) return false
  if (pending !== null && same(pending.pub, current.pub) && heldKeyId !== current.keyId) return true
  const seen = `${identityId}:${heldKeyId}:${current.keyId}`
  if (finished.has(seen)) return false
  const states = await port.statesOf(identityId)
  if (states.some((s) => s.fields.keyId !== current.keyId)) return true
  const shares = await port.sharesOf(identityId)
  if (shares.some((s) => s.share.fields.keyId !== current.keyId)) return true
  for (const { repoId } of shares) {
    const grants = await port.grantsOf(identityId, repoId)
    if (grants.some((g) => g.ownerId === identityId && g.fields.senderKeyId !== current.keyId)) return true
  }
  finished.add(seen)
  return false
}

/** Forget what {@link moveUnfinished} found finished (tests). */
export function forgetFinishedMoves(): void {
  finished.clear()
}
