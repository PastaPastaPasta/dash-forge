/**
 * Verified IPFS blocks kept in this browser between visits, so a repeat visit reads the packs'
 * commits, trees and files it read before without asking a peer or gateway. Blocks are
 * content-addressed: a kept block is hashed against its CID again on every read, so a corrupt or
 * tampered entry is a miss, never other bytes. Best-effort: any storage failure, or a read slower
 * than {@link READ_WAIT_MS}, is a miss.
 */

import { sha256 } from '@noble/hashes/sha2.js'
import { blockKey, type BlockId } from './wire'

/** Kept blocks beyond this total are evicted, least recently used first. */
export const BLOCK_CACHE_BUDGET_BYTES = 64 * 1024 * 1024
/** Blocks larger than this are not kept. */
const MAX_BLOCK_BYTES = 1024 * 1024
/** A read slower than this (a busy disk, writes queued ahead of it) is a miss: the network is asked at once. */
const READ_WAIT_MS = 40
/** Eviction runs after this many new bytes, not on every write. */
const EVICT_EVERY_BYTES = 4 * 1024 * 1024

const DB_NAME = 'dash-forge-blocks'
const DB_VERSION = 1
const BYTES = 'blocks'
const META = 'meta'

export interface BlockStore {
  get(id: BlockId): Promise<Uint8Array | undefined>
  /** Keep `bytes` (best-effort; resolves once written or given up, never rejects). */
  put(id: BlockId, bytes: Uint8Array): Promise<void>
}

interface Meta {
  readonly key: string
  readonly size: number
  readonly at: number
}

function verified(id: BlockId, bytes: Uint8Array): boolean {
  return blockKey({ codec: id.codec, digest: sha256(bytes) }) === blockKey(id)
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('block cache transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('block cache transaction aborted'))
  })
}

/** The IndexedDB-backed store, or null where there is no IndexedDB. */
export function idbBlockStore(budget = BLOCK_CACHE_BUDGET_BYTES, name = DB_NAME, readWaitMs = READ_WAIT_MS): BlockStore | null {
  if (typeof indexedDB === 'undefined') return null
  let db: Promise<IDBDatabase | null> | null = null
  const open = (): Promise<IDBDatabase | null> =>
    (db ??= new Promise<IDBDatabase | null>((resolve) => {
      const req = indexedDB.open(name, DB_VERSION)
      req.onupgradeneeded = () => {
        for (const name of [BYTES, META]) if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name, { keyPath: 'key' })
      }
      req.onsuccess = () => {
        const opened = req.result
        // A newer build upgrading the database: let it, and open again next time.
        opened.onversionchange = () => {
          opened.close()
          db = null
        }
        // Storage cleared or the browser dropped the connection: open again next time.
        opened.onclose = () => {
          db = null
        }
        resolve(opened)
      }
      req.onerror = () => resolve(null)
      req.onblocked = () => resolve(null)
    }))
  // Starts due, so each page's first write trims what earlier pages left over budget.
  let sinceEvict = EVICT_EVERY_BYTES
  const evict = async (d: IDBDatabase): Promise<void> => {
    const tx = d.transaction([BYTES, META], 'readwrite')
    const meta = tx.objectStore(META)
    const all = meta.getAll()
    all.onsuccess = () => {
      let total = 0
      for (const r of (all.result as Meta[]).sort((a, b) => b.at - a.at)) {
        total += r.size
        if (total > budget) {
          tx.objectStore(BYTES).delete(r.key)
          meta.delete(r.key)
        }
      }
    }
    await done(tx)
  }
  return {
    async get(id) {
      const read = (async (): Promise<Uint8Array | undefined> => {
        const d = await open()
        if (d === null) return undefined
        const key = blockKey(id)
        const tx = d.transaction(BYTES, 'readonly')
        const req = tx.objectStore(BYTES).get(key)
        await done(tx)
        const rec = req.result as { bytes?: unknown } | undefined
        if (!(rec?.bytes instanceof ArrayBuffer)) return undefined
        const bytes = new Uint8Array(rec.bytes)
        const ok = verified(id, bytes)
        // Off the read's path: the LRU touch, or dropping an entry that no longer hashes to its CID.
        const fix = d.transaction([BYTES, META], 'readwrite')
        if (ok) fix.objectStore(META).put({ key, size: bytes.length, at: Date.now() } satisfies Meta)
        else {
          fix.objectStore(BYTES).delete(key)
          fix.objectStore(META).delete(key)
        }
        return ok ? bytes : undefined
      })().catch(() => undefined)
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), readWaitMs)
      })
      try {
        return await Promise.race([read, late])
      } finally {
        clearTimeout(timer)
      }
    },
    put(id, bytes) {
      if (bytes.length > MAX_BLOCK_BYTES) return Promise.resolve()
      return (async () => {
        const d = await open()
        if (d === null) return
        const key = blockKey(id)
        const tx = d.transaction([BYTES, META], 'readwrite')
        tx.objectStore(BYTES).put({ key, bytes: bytes.slice().buffer })
        tx.objectStore(META).put({ key, size: bytes.length, at: Date.now() } satisfies Meta)
        await done(tx)
        sinceEvict += bytes.length
        if (sinceEvict >= EVICT_EVERY_BYTES) {
          sinceEvict = 0
          await evict(d)
        }
      })().catch(() => undefined)
    },
  }
}

/** An in-memory {@link BlockStore} (tests). */
export function memoryBlockStore(): BlockStore & { readonly entries: Map<string, Uint8Array> } {
  const entries = new Map<string, Uint8Array>()
  return {
    entries,
    get: async (id) => {
      const bytes = entries.get(blockKey(id))
      return bytes !== undefined && verified(id, bytes) ? bytes : undefined
    },
    put: async (id, bytes) => void entries.set(blockKey(id), bytes.slice()),
  }
}
