/**
 * The last root file list this browser showed for a public repo's ref, so a repeat visit paints
 * it at once while Platform and storage are read (the page labels it as not yet re-checked and
 * swaps in the fresh list when that lands).
 *
 * Only what the page displayed is kept: the commit, the root tree's entries, the README text, the
 * repo's description and when it was seen. Public content only: never a repo read through a private session or a members
 * lane ({@link rootCacheable}), nor one this build hides. Nothing here is
 * secret, so it may outlive the tab (`localStorage`, read synchronously so the first paint can use
 * it). It shares that storage with sign-in and settings state, so it keeps to a small total
 * budget and clears itself when storage is full. Every storage call is best-effort: where storage
 * is missing, full or throws, the page reads exactly as it would without a cache.
 */

import type { RepoRef } from '../repo/contract'
import { isHiddenRepo } from './curation'
import type { TreeEntry } from './git-objects'

export interface CachedRoot {
  readonly repoId: string
  readonly ownerId: string
  /** The page's `?ref=` selection ('' = the default branch). */
  readonly ref: string
  /** The selection's name as the page showed it (`main`, `v1.0`). */
  readonly refName: string
  /** The commit the list is the root tree of. */
  readonly commit: string
  readonly entries: readonly TreeEntry[]
  readonly readme?: { readonly name: string; readonly text: string }
  /** The repo's description as the header showed it (public, from its `repo` document). */
  readonly description?: string
  /** When the page showed it (ms). */
  readonly at: number
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & Partial<Pick<Storage, 'key' | 'length'>>

/** Repo refs kept, least recently seen dropped first. */
export const ROOT_CACHE_MAX_ENTRIES = 20
/** Largest stored entry (UTF-16 code units of its JSON): past it the README goes, then the entry. */
export const ROOT_CACHE_MAX_ENTRY_CHARS = 32 * 1024
/** All entries together (UTF-16 code units, about 512 KB): least recently seen go first past it. */
export const ROOT_CACHE_BUDGET_CHARS = 256 * 1024

const PREFIX = 'forge.rootCache.v1'
const INDEX_KEY = `${PREFIX}.index`

/** One kept entry: its storage key, size, and the address forms it was reached by (for a URL with no `repo=`). */
interface IndexRow {
  readonly key: string
  readonly network: string
  readonly repoId: string
  readonly ref: string
  readonly addrs: readonly string[]
  readonly size: number
  readonly at: number
}

function browserStore(): Store | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/** @internal The storage key of a (network, repo, ref) entry. */
export function rootCacheKey(network: string, repoId: string, ref: string): string {
  return `${PREFIX}:${network}:${repoId}:${ref}`
}

const addrForm = (owner: string, name: string): string => `${owner}/${name}`

/** What {@link readRootCache} needs of the page's address. */
export interface RootCacheAddress {
  readonly owner: string
  readonly name: string
  readonly repoId?: string
}

/**
 * Whether the root list read for `repo` may be kept: a public repo read as everyone reads it.
 * A private session or a members lane (members-only branches) means the page may hold something
 * not everyone can see, so none of it is kept. A letter reader is kept: it opens only issues and
 * comments written to specific people, never the file tree or README.
 */
export function rootCacheable(repo: RepoRef): boolean {
  return repo.visibility === 'public' && repo.session === undefined && repo.lane === undefined
}

function readIndex(store: Store): IndexRow[] {
  try {
    const raw = store.getItem(INDEX_KEY)
    if (raw === null) return []
    const rows: unknown = JSON.parse(raw)
    return Array.isArray(rows) ? rows.filter(isRow) : []
  } catch {
    return []
  }
}

function isRow(r: unknown): r is IndexRow {
  const o = r as Partial<IndexRow> | null
  return (
    typeof o === 'object' && o !== null &&
    typeof o.key === 'string' && o.key.startsWith(`${PREFIX}:`) && typeof o.network === 'string' && typeof o.repoId === 'string' && typeof o.ref === 'string' &&
    Array.isArray(o.addrs) && o.addrs.every((a) => typeof a === 'string') && typeof o.size === 'number' && typeof o.at === 'number'
  )
}

function writeIndex(store: Store, rows: readonly IndexRow[]): void {
  store.setItem(INDEX_KEY, JSON.stringify(rows))
}

function isEntry(e: unknown): e is CachedRoot {
  const o = e as Partial<CachedRoot> | null
  if (typeof o !== 'object' || o === null) return false
  if (typeof o.repoId !== 'string' || typeof o.ownerId !== 'string' || typeof o.ref !== 'string' || typeof o.refName !== 'string' || typeof o.at !== 'number') return false
  if (typeof o.commit !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(o.commit)) return false
  if (!Array.isArray(o.entries) || !o.entries.every((t) => typeof t?.name === 'string' && t.name !== '' && !t.name.includes('/') && typeof t.mode === 'number' && typeof t.oid === 'string')) return false
  if (o.description !== undefined && typeof o.description !== 'string') return false
  return o.readme === undefined || (typeof o.readme?.name === 'string' && typeof o.readme.text === 'string')
}

/** Every stored key starting with `prefix`, the index aside (entries another tab's index write or an unreadable index lost track of). */
function keysUnder(store: Store, prefix: string): string[] {
  const keys: string[] = []
  if (store.key === undefined || store.length === undefined) return keys
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i)
    if (k !== null && k.startsWith(prefix)) keys.push(k)
  }
  return keys
}

/** Every entry gone (storage full: give the room back to the app's own state). */
function clearAll(store: Store): void {
  try {
    const keys = new Set([...readIndex(store).map((r) => r.key), ...keysUnder(store, `${PREFIX}:`)])
    for (const k of keys) store.removeItem(k)
    store.removeItem(INDEX_KEY)
  } catch {
    /* best-effort */
  }
}

/**
 * The entry kept for `addr`'s `ref` on `network`: by `repo=` when the address names it, else by the
 * owner and name it was last reached by. Undefined when none is kept, the repo is hidden by this
 * build, or storage fails.
 */
export function readRootCache(network: string, addr: RootCacheAddress, ref: string, store: Store | null = browserStore()): CachedRoot | undefined {
  if (store === null) return undefined
  try {
    let key: string | undefined
    if (addr.repoId) key = rootCacheKey(network, addr.repoId, ref)
    else {
      const form = addrForm(addr.owner, addr.name)
      key = readIndex(store).find((r) => r.network === network && r.ref === ref && r.addrs.includes(form))?.key
    }
    if (key === undefined) return undefined
    const raw = store.getItem(key)
    if (raw === null) return undefined
    const entry: unknown = JSON.parse(raw)
    if (isEntry(entry) && (!addr.repoId || entry.repoId === addr.repoId) && entry.ref === ref) {
      if (!isHiddenRepo(entry.repoId, entry.ownerId)) return entry
      dropRootCache(network, entry.repoId, store)
      return undefined
    }
    store.removeItem(key)
    return undefined
  } catch {
    return undefined
  }
}

/** The entry with its README dropped when the whole would not fit, or null when the list alone does not. */
function fitted(entry: CachedRoot): string | null {
  const whole = JSON.stringify(entry)
  if (whole.length <= ROOT_CACHE_MAX_ENTRY_CHARS) return whole
  if (entry.readme === undefined) return null
  const { readme: _readme, ...bare } = entry
  const listOnly = JSON.stringify(bare)
  return listOnly.length <= ROOT_CACHE_MAX_ENTRY_CHARS ? listOnly : null
}

/**
 * Keep `entry` for `network`. `addr` is the address form it was reached at, to find it by from a
 * URL with no `repo=` (null: none to record). It becomes the most recently seen; past
 * {@link ROOT_CACHE_MAX_ENTRIES} or {@link ROOT_CACHE_BUDGET_CHARS} the least recently seen go.
 */
export function writeRootCache(network: string, addr: RootCacheAddress | null, entry: CachedRoot, store: Store | null = browserStore()): void {
  if (store === null) return
  const key = rootCacheKey(network, entry.repoId, entry.ref)
  try {
    const json = fitted(entry)
    const rows = readIndex(store)
    const prior = rows.find((r) => r.key === key)
    const others = rows.filter((r) => r.key !== key).sort((a, b) => b.at - a.at)
    if (json === null) {
      writeIndex(store, others)
      store.removeItem(key)
      return
    }
    const form = addr === null ? null : addrForm(addr.owner, addr.name)
    const addrs = [...(form === null ? [] : [form]), ...(prior?.addrs ?? []).filter((a) => a !== form)].slice(0, 4)
    const kept: IndexRow[] = [{ key, network, repoId: entry.repoId, ref: entry.ref, addrs, size: json.length, at: entry.at }]
    const gone: IndexRow[] = []
    let total = json.length
    for (const r of others) {
      if (kept.length < ROOT_CACHE_MAX_ENTRIES && total + r.size <= ROOT_CACHE_BUDGET_CHARS) {
        kept.push(r)
        total += r.size
      } else gone.push(r)
    }
    // The index first: an entry it does not name is never read by an address without `repo=`, and
    // one it names that is missing is a miss.
    writeIndex(store, kept)
    for (const r of gone) store.removeItem(r.key)
    store.setItem(key, json)
  } catch {
    // Full or unavailable: give the room back, and read cold next time, as with no cache.
    clearAll(store)
  }
}

/** Drop every ref kept for `repoId` on `network`, those the index lost track of too. */
export function dropRootCache(network: string, repoId: string, store: Store | null = browserStore()): void {
  if (store === null) return
  try {
    const rows = readIndex(store)
    const gone = rows.filter((r) => r.network === network && r.repoId === repoId)
    for (const k of new Set([...gone.map((r) => r.key), ...keysUnder(store, `${PREFIX}:${network}:${repoId}:`)])) store.removeItem(k)
    if (gone.length > 0) writeIndex(store, rows.filter((r) => !gone.includes(r)))
  } catch {
    /* best-effort */
  }
}

/** Forget that `owner`/`name` reached anything on `network` (it now names another repo). */
export function dropRootAlias(network: string, addr: { readonly owner: string; readonly name: string }, store: Store | null = browserStore()): void {
  if (store === null) return
  try {
    const form = addrForm(addr.owner, addr.name)
    const rows = readIndex(store)
    if (!rows.some((r) => r.network === network && r.addrs.includes(form))) return
    writeIndex(store, rows.map((r) => (r.network === network ? { ...r, addrs: r.addrs.filter((a) => a !== form) } : r)))
  } catch {
    /* best-effort */
  }
}
