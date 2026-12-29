import { beforeEach, describe, expect, it, vi } from 'vitest'

const hidden = vi.hoisted(() => new Set<string>())
vi.mock('./curation', async (orig) => ({ ...(await orig<typeof import('./curation')>()), isHiddenRepo: (repoId: string) => hidden.has(repoId) }))

import type { DiscoveredRepo } from './discovery'
import { keepSeenRepos, readSeenRepos, SEEN_REPOS_MAX, SEEN_REPOS_TTL_MS } from './seen-repos'

const repo = (key: string, over: Partial<DiscoveredRepo> = {}): DiscoveredRepo =>
  ({ key, ownerId: `owner-${key}`, name: key, slug: key, description: 'd', createdAt: 5, visibility: 'public', stars: 1, issues: null, pushedAt: 7, forge: { core: 'X' }, ...over }) as unknown as DiscoveredRepo
function memoryStore(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) }
}
const KEY = 'forge.seenRepos.v1:testnet:landing'
let store = memoryStore()
beforeEach(() => {
  store = memoryStore()
  hidden.clear()
})

describe('last-seen repo cards', () => {
  it('come back as shown, with the owner name, per network and list', () => {
    keepSeenRepos('testnet', 'landing', [repo('a'), repo('b')], (id) => (id === 'owner-a' ? 'alice.dash' : undefined), 1000, store)
    const seen = readSeenRepos('testnet', 'landing', 2000, store)
    expect(seen?.at).toBe(1000)
    expect(seen?.repos.map((r) => [r.key, r.ownerName, r.pushedAt])).toEqual([['a', 'alice.dash', 7], ['b', undefined, 7]])
    expect(readSeenRepos('testnet', 'active', 2000, store)).toBeNull()
    expect(readSeenRepos('mainnet', 'landing', 2000, store)).toBeNull()
  })

  it('never keep a private repo, keep a page of cards at most, and forget an emptied list', () => {
    const many = Array.from({ length: SEEN_REPOS_MAX + 3 }, (_, i) => repo(`r${i}`))
    keepSeenRepos('testnet', 'landing', [repo('secret', { visibility: 'private' }), ...many], () => undefined, 1, store)
    expect(store.map.get(KEY)).not.toContain('secret')
    expect(readSeenRepos('testnet', 'landing', 1, store)?.repos).toHaveLength(SEEN_REPOS_MAX)
    keepSeenRepos('testnet', 'landing', [], () => undefined, 2, store)
    expect(store.map.size).toBe(0)
  })

  it('leave out what this build hides, and go stale after the TTL', () => {
    keepSeenRepos('testnet', 'landing', [repo('a'), repo('b')], () => undefined, 1, store)
    hidden.add('a')
    expect(readSeenRepos('testnet', 'landing', 1, store)?.repos.map((r) => r.key)).toEqual(['b'])
    hidden.add('b')
    expect(readSeenRepos('testnet', 'landing', 1, store)).toBeNull()
    hidden.clear()
    expect(readSeenRepos('testnet', 'landing', SEEN_REPOS_TTL_MS + 2, store)).toBeNull()
  })

  it('are null for damaged entries, and survive storage that throws', () => {
    for (const raw of ['{', 'null', '{"at":1}', '{"at":1,"repos":[{"key":1}]}', '{"at":1,"repos":[{"key":"a","ownerId":"o","name":"a","slug":"a","description":"","createdAt":1,"visibility":"private"}]}']) {
      store.map.set(KEY, raw)
      expect(readSeenRepos('testnet', 'landing', 2, store)).toBeNull()
    }
    const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('quota') }, removeItem: () => undefined }
    expect(readSeenRepos('testnet', 'landing', 2, broken)).toBeNull()
    expect(() => keepSeenRepos('testnet', 'landing', [repo('a')], () => undefined, 2, broken)).not.toThrow()
  })
})
