import { beforeEach, describe, expect, it, vi } from 'vitest'

// Repos this build hides (the curation list).
const hidden = vi.hoisted(() => new Set<string>())
vi.mock('./curation', async (orig) => ({ ...(await orig<typeof import('./curation')>()), isHiddenRepo: (repoId: string) => hidden.has(repoId) }))

import type { RepoRef } from '../repo/contract'
import { repoContentWritten } from '../repo/push'
import { ACTIVE_NETWORK } from '../constants'
import {
  dropRootAlias,
  dropRootCache,
  readRootCache,
  rootCacheable,
  rootCacheKey,
  ROOT_CACHE_MAX_ENTRIES,
  ROOT_CACHE_MAX_ENTRY_CHARS,
  ROOT_CACHE_BUDGET_CHARS,
  writeRootCache,
  type CachedRoot,
} from './root-cache'

function memoryStore(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  }
}

const OWNER = 'AyvEsSQfK5qBotCsi2gZpePa7DcniqWzZ281TaNsJGv7'
const C1 = '1'.repeat(40)
const entry = (over: Partial<CachedRoot> = {}): CachedRoot => ({
  repoId: 'repoA',
  ownerId: OWNER,
  ref: '',
  refName: 'main',
  commit: C1,
  entries: [
    { name: 'src', mode: 0o40000, oid: 'a'.repeat(40) },
    { name: 'Cargo.toml', mode: 0o100644, oid: 'b'.repeat(40) },
  ],
  readme: { name: 'README.md', text: '# hi' },
  at: 1000,
  ...over,
})
const addr = { owner: OWNER, name: 'dash-forge', repoId: 'repoA' }

let store: ReturnType<typeof memoryStore>
beforeEach(() => {
  store = memoryStore()
})

describe('keying', () => {
  it('reads back by network, repo id and ref', () => {
    writeRootCache('mainnet', addr, entry(), store)
    expect(readRootCache('mainnet', addr, '', store)).toEqual(entry())
    expect(readRootCache('testnet', addr, '', store)).toBeUndefined()
    expect(readRootCache('mainnet', { ...addr, repoId: 'repoB' }, '', store)).toBeUndefined()
    expect(readRootCache('mainnet', addr, 'dev', store)).toBeUndefined()
  })

  it('keeps each ref of a repo apart', () => {
    writeRootCache('mainnet', addr, entry(), store)
    writeRootCache('mainnet', addr, entry({ ref: 'dev', refName: 'dev', commit: '2'.repeat(40) }), store)
    expect(readRootCache('mainnet', addr, '', store)?.commit).toBe(C1)
    expect(readRootCache('mainnet', addr, 'dev', store)?.commit).toBe('2'.repeat(40))
  })

  it('finds an address with no repo id by the owner and name it was seen at', () => {
    writeRootCache('mainnet', addr, entry(), store)
    expect(readRootCache('mainnet', { owner: OWNER, name: 'dash-forge' }, '', store)?.repoId).toBe('repoA')
    expect(readRootCache('mainnet', { owner: OWNER, name: 'other' }, '', store)).toBeUndefined()
  })

  it('records no address form when told none, and forgets one that now names another repo', () => {
    writeRootCache('mainnet', null, entry(), store)
    expect(readRootCache('mainnet', { owner: OWNER, name: 'dash-forge' }, '', store)).toBeUndefined()
    writeRootCache('mainnet', addr, entry(), store)
    dropRootAlias('mainnet', addr, store)
    expect(readRootCache('mainnet', { owner: OWNER, name: 'dash-forge' }, '', store)).toBeUndefined()
    expect(readRootCache('mainnet', addr, '', store)).toBeDefined()
  })

  it('treats a malformed or mismatched entry as a miss and removes it', () => {
    const key = rootCacheKey('mainnet', 'repoA', '')
    writeRootCache('mainnet', addr, entry(), store)
    store.map.set(key, JSON.stringify({ ...entry(), entries: [{ name: '../x', mode: 1, oid: 'c' }] }))
    expect(readRootCache('mainnet', addr, '', store)).toBeUndefined()
    expect(store.map.has(key)).toBe(false)
    store.map.set(key, '{not json')
    expect(readRootCache('mainnet', addr, '', store)).toBeUndefined()
  })
})

describe('exclusions', () => {
  it('never returns a repo this build hides, and drops it', () => {
    writeRootCache('mainnet', addr, entry(), store)
    hidden.add('repoA')
    try {
      expect(readRootCache('mainnet', addr, '', store)).toBeUndefined()
    } finally {
      hidden.clear()
    }
    expect(readRootCache('mainnet', addr, '', store)).toBeUndefined()
  })

  const repo = (over: Partial<RepoRef> = {}): RepoRef => ({ repoId: 'r', ownerId: OWNER, name: 'n', visibility: 'public', forge: {} as RepoRef['forge'], ...over })
  it('keeps only a public repo read as everyone reads it', () => {
    expect(rootCacheable(repo())).toBe(true)
    expect(rootCacheable(repo({ visibility: 'private' }))).toBe(false)
    expect(rootCacheable(repo({ session: {} as RepoRef['session'] }))).toBe(false)
    expect(rootCacheable(repo({ lane: {} as RepoRef['lane'] }))).toBe(false)
    expect(rootCacheable(repo({ letters: {} as RepoRef['letters'] }))).toBe(true)
  })
})

describe('invalidation', () => {
  it('drops every ref of a repo, and only that repo', () => {
    writeRootCache('mainnet', addr, entry(), store)
    writeRootCache('mainnet', addr, entry({ ref: 'dev' }), store)
    writeRootCache('mainnet', { ...addr, repoId: 'repoB' }, entry({ repoId: 'repoB' }), store)
    dropRootCache('mainnet', 'repoA', store)
    expect(readRootCache('mainnet', addr, '', store)).toBeUndefined()
    expect(readRootCache('mainnet', addr, 'dev', store)).toBeUndefined()
    expect(readRootCache('mainnet', { ...addr, repoId: 'repoB' }, '', store)).toBeDefined()
  })

  it('drops an entry of the repo the index lost track of', () => {
    const swept = { ...store, key: (i: number) => [...store.map.keys()][i] ?? null, get length() { return store.map.size } }
    writeRootCache('mainnet', addr, entry(), swept)
    writeRootCache('mainnet', { ...addr, repoId: 'repoB' }, entry({ repoId: 'repoB' }), swept)
    store.map.set(rootCacheKey('mainnet', 'repoA', 'dev'), JSON.stringify(entry({ ref: 'dev' })))
    store.map.set(rootCacheKey('mainnet', 'repoAB', ''), JSON.stringify(entry({ repoId: 'repoAB' })))
    dropRootCache('mainnet', 'repoA', swept)
    expect(store.map.has(rootCacheKey('mainnet', 'repoA', ''))).toBe(false)
    expect(store.map.has(rootCacheKey('mainnet', 'repoA', 'dev'))).toBe(false)
    expect(store.map.has(rootCacheKey('mainnet', 'repoAB', ''))).toBe(true)
    expect(readRootCache('mainnet', { ...addr, repoId: 'repoB' }, '', swept)).toBeDefined()
  })

  it('keeps the description the header showed', () => {
    writeRootCache('mainnet', addr, entry({ description: 'A forge on Dash Platform' }), store)
    expect(readRootCache('mainnet', addr, '', store)?.description).toBe('A forge on Dash Platform')
  })

  it("drops a repo's entries when this tab writes to it", async () => {
    await import('./browse-source')
    const local = memoryStore()
    vi.stubGlobal('localStorage', local)
    try {
      const a = { ...addr, repoId: 'written' }
      writeRootCache(ACTIVE_NETWORK.key, a, entry({ repoId: 'written' }))
      expect(readRootCache(ACTIVE_NETWORK.key, a, '')).toBeDefined()
      repoContentWritten({ repoId: 'written', ownerId: OWNER, name: 'n', visibility: 'public', forge: {} as RepoRef['forge'] })
      expect(readRootCache(ACTIVE_NETWORK.key, a, '')).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('size bound', () => {
  it(`keeps the ${ROOT_CACHE_MAX_ENTRIES} most recently seen`, () => {
    for (let i = 0; i < ROOT_CACHE_MAX_ENTRIES + 5; i++) writeRootCache('mainnet', { ...addr, repoId: `r${i}` }, entry({ repoId: `r${i}`, at: i }), store)
    const kept = [...store.map.keys()].filter((k) => k.startsWith('forge.rootCache.v1:'))
    expect(kept).toHaveLength(ROOT_CACHE_MAX_ENTRIES)
    expect(readRootCache('mainnet', { ...addr, repoId: 'r0' }, '', store)).toBeUndefined()
    expect(readRootCache('mainnet', { ...addr, repoId: `r${ROOT_CACHE_MAX_ENTRIES + 4}` }, '', store)).toBeDefined()
  })

  it('drops the README of an entry too large to keep whole, and skips a list too large alone', () => {
    writeRootCache('mainnet', addr, entry({ readme: { name: 'README.md', text: 'x'.repeat(ROOT_CACHE_MAX_ENTRY_CHARS) } }), store)
    const kept = readRootCache('mainnet', addr, '', store)
    expect(kept?.entries).toHaveLength(2)
    expect(kept?.readme).toBeUndefined()
    const huge = Array.from({ length: 4000 }, (_, i) => ({ name: `file-${i}.txt`, mode: 0o100644, oid: 'd'.repeat(40) }))
    writeRootCache('mainnet', addr, entry({ entries: huge }), store)
    expect(readRootCache('mainnet', addr, '', store)).toBeUndefined()
  })

  it('keeps all entries within a total budget, least recently seen dropped first', () => {
    const big = (i: number): CachedRoot => entry({ repoId: `r${i}`, at: i, readme: { name: 'README.md', text: 'x'.repeat(ROOT_CACHE_MAX_ENTRY_CHARS - 1000) } })
    for (let i = 0; i < 12; i++) writeRootCache('mainnet', { ...addr, repoId: `r${i}` }, big(i), store)
    const total = [...store.map.entries()].filter(([k]) => k.startsWith('forge.rootCache.v1:')).reduce((n, [, v]) => n + v.length, 0)
    expect(total).toBeLessThanOrEqual(ROOT_CACHE_BUDGET_CHARS)
    expect(readRootCache('mainnet', { ...addr, repoId: 'r11' }, '', store)).toBeDefined()
    expect(readRootCache('mainnet', { ...addr, repoId: 'r0' }, '', store)).toBeUndefined()
  })

  it('clears itself when storage is full, so the app keeps its room', () => {
    writeRootCache('mainnet', addr, entry(), store)
    const full = { ...store, setItem: (k: string, v: string) => { if (k.startsWith('forge.rootCache.v1:')) throw new Error('QuotaExceededError'); store.setItem(k, v) } }
    writeRootCache('mainnet', { ...addr, repoId: 'repoB' }, entry({ repoId: 'repoB' }), full)
    expect([...store.map.keys()].filter((k) => k.startsWith('forge.rootCache'))).toEqual([])
  })

  it('behaves as no cache when storage throws', () => {
    const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('quota') }, removeItem: () => { throw new Error('denied') } }
    expect(() => writeRootCache('mainnet', addr, entry(), broken)).not.toThrow()
    expect(readRootCache('mainnet', addr, '', broken)).toBeUndefined()
    expect(() => dropRootCache('mainnet', 'repoA', broken)).not.toThrow()
    expect(readRootCache('mainnet', addr, '', null)).toBeUndefined()
  })
})
