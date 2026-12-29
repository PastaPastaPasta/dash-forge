/**
 * The identity each owner name in a repo address last resolved to in this browser. A repeat visit
 * starts reading the repo under it while the name is resolved again, and keeps that read only when
 * the name still names the same identity ({@link rememberedOwner} is a guess, never an answer: a
 * username can be sold). Best-effort: without storage the two reads run one after the other.
 */

import { isIdentityId } from '../utils'

const KEY_PREFIX = 'forge.ownerIds.v1:'
/** Names kept, most recently resolved first. */
export const OWNER_MEMORY_MAX = 50

type Store = Pick<Storage, 'getItem' | 'setItem'>

function browserStore(): Store | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function read(network: string, store: Store | null): [name: string, id: string][] {
  try {
    const kept: unknown = JSON.parse(store?.getItem(KEY_PREFIX + network) ?? '[]')
    return Array.isArray(kept) ? kept.filter((e): e is [string, string] => Array.isArray(e) && typeof e[0] === 'string' && typeof e[1] === 'string' && isIdentityId(e[1])) : []
  } catch {
    return []
  }
}

/** The identity `name` (`alice.dash`) last resolved to on `network`, or null. */
export function rememberedOwner(network: string, name: string, store: Store | null = browserStore()): string | null {
  return read(network, store).find(([n]) => n === name)?.[1] ?? null
}

/** Record what `name` resolved to; null (it names no one now) forgets it. */
export function rememberOwner(network: string, name: string, id: string | null, store: Store | null = browserStore()): void {
  const kept = read(network, store)
  if (kept[0]?.[0] === name && kept[0][1] === id) return
  const rest = kept.filter(([n]) => n !== name)
  if (id === null && rest.length === kept.length) return
  try {
    store?.setItem(KEY_PREFIX + network, JSON.stringify(id === null ? rest : [[name, id], ...rest].slice(0, OWNER_MEMORY_MAX)))
  } catch {
    // Storage full or blocked: the next visit resolves the name first.
  }
}
