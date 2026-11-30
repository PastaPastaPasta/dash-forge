import { describe, expect, it, vi } from 'vitest'

import { NETWORKS } from '../constants'
import {
  eligibleMasternodes,
  forgetNode,
  keptNodes,
  keptNodeSet,
  NODE_SET_MAX_AGE_MS,
  NODE_SET_SIZE,
  readNodeSet,
  stickyNodes,
  type NodeSetDeps,
} from './node-set'

class MemoryStorage {
  readonly map = new Map<string, string>()
  get length(): number {
    return this.map.size
  }
  key(i: number): string | null {
    return [...this.map.keys()][i] ?? null
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value)
  }
}

const NOW = 1_800_000_000_000

function masternodes(...entries: { address: string; status?: string; versionCheck?: string; platformHTTPPort?: number }[]): unknown {
  return { success: true, data: entries.map((e) => ({ status: 'ENABLED', versionCheck: 'success', ...e })) }
}

function deps(storage: MemoryStorage, body: unknown = masternodes(), fetchImpl?: typeof fetch): NodeSetDeps & { fetch: ReturnType<typeof vi.fn> } {
  const f = vi.fn(fetchImpl ?? (async () => new Response(JSON.stringify(body), { status: 200 })))
  let r = 0
  return { storage: () => storage, now: () => NOW, random: () => ((r = (r + 0.37) % 1)), fetch: f as unknown as typeof fetch & ReturnType<typeof vi.fn> }
}

describe('eligibleMasternodes', () => {
  it('keeps enabled nodes with a passed version check, at their platform HTTP port', () => {
    const body = masternodes(
      { address: '1.2.3.4:9999', platformHTTPPort: 443 },
      { address: '1.2.3.5:9999', versionCheck: 'fail', platformHTTPPort: 443 },
      { address: '1.2.3.6:9999', status: 'POSE_BANNED', platformHTTPPort: 443 },
      { address: '1.2.3.7:9999' },
      { address: 'bad/host:9999', platformHTTPPort: 443 },
    )
    expect(eligibleMasternodes(body, 443)).toEqual(['https://1.2.3.4:443', 'https://1.2.3.7:443'])
  })

  it('reads nothing from a failed or malformed answer', () => {
    expect(eligibleMasternodes({ success: false, data: [] }, 443)).toEqual([])
    expect(eligibleMasternodes(null, 443)).toEqual([])
    expect(eligibleMasternodes({ success: true, data: {} }, 443)).toEqual([])
  })
})

describe('stickyNodes', () => {
  const pool = ['https://a:1', 'https://b:1', 'https://c:1', 'https://d:1', 'https://e:1']

  it('keeps the kept nodes still eligible, then fills at random', () => {
    const picked = stickyNodes(pool, ['https://b:1', 'https://gone:1'], 3, () => 0)
    expect(picked).toEqual(['https://b:1', 'https://a:1', 'https://c:1'])
  })

  it('never repeats a node and takes all of a short list', () => {
    expect(stickyNodes(['https://a:1', 'https://a:1', 'https://b:1'], [], 3, () => 0.99)).toEqual(['https://b:1', 'https://a:1'])
  })
})

describe('keptNodes', () => {
  it('ignores an old, future-dated, or malformed entry', () => {
    const s = new MemoryStorage()
    s.setItem('forge.dapiNodes.mainnet', JSON.stringify({ at: NOW - NODE_SET_MAX_AGE_MS - 1, nodes: ['https://a:1'] }))
    expect(keptNodes(s, 'mainnet', NOW)).toBeNull()
    s.setItem('forge.dapiNodes.mainnet', JSON.stringify({ at: NOW + 60_000, nodes: ['https://a:1'] }))
    expect(keptNodes(s, 'mainnet', NOW)).toBeNull()
    s.setItem('forge.dapiNodes.mainnet', '{')
    expect(keptNodes(s, 'mainnet', NOW)).toBeNull()
    s.setItem('forge.dapiNodes.mainnet', JSON.stringify({ at: NOW, nodes: ['javascript:alert(1)', 'https://a:1/path', 'https://b:1'] }))
    expect(keptNodes(s, 'mainnet', NOW)).toEqual(['https://b:1'])
  })
})

describe('readNodeSet', () => {
  it('picks a few of the recorded testnet nodes and keeps them for the next load', async () => {
    const s = new MemoryStorage()
    const first = await readNodeSet(NETWORKS.testnet, deps(s))
    expect(first).toHaveLength(NODE_SET_SIZE)
    for (const n of first) expect(NETWORKS.testnet.dapiAddresses).toContain(n)
    const again = await readNodeSet(NETWORKS.testnet, { ...deps(s), random: () => 0.999 })
    expect(again).toEqual(first)
  })

  it('answers mainnet from the kept set without reading the masternode list', async () => {
    const s = new MemoryStorage()
    s.setItem('forge.dapiNodes.mainnet', JSON.stringify({ at: NOW - 1000, nodes: ['https://a:443', 'https://b:443', 'https://c:443'] }))
    const d = deps(s)
    expect(await readNodeSet(NETWORKS.mainnet, d)).toEqual(['https://a:443', 'https://b:443', 'https://c:443'])
    expect(d.fetch).not.toHaveBeenCalled()
  })

  it('reads the quorum service masternode list on a first mainnet load', async () => {
    const s = new MemoryStorage()
    const d = deps(s, masternodes({ address: '1.1.1.1:9999', platformHTTPPort: 443 }, { address: '2.2.2.2:9999', platformHTTPPort: 443 }, { address: '3.3.3.3:9999', platformHTTPPort: 443 }, { address: '4.4.4.4:9999', platformHTTPPort: 443 }))
    const nodes = await readNodeSet(NETWORKS.mainnet, d)
    expect(d.fetch).toHaveBeenCalledWith('https://quorums.mainnet.networks.dash.org/masternodes', expect.anything())
    expect(nodes).toHaveLength(3)
    expect(keptNodeSet(NETWORKS.mainnet, s, NOW)).toEqual(nodes)
  })

  it('replaces a node found down on the next load and keeps the others', async () => {
    const s = new MemoryStorage()
    s.setItem('forge.dapiNodes.mainnet', JSON.stringify({ at: NOW - 1000, nodes: ['https://1.1.1.1:443', 'https://2.2.2.2:443', 'https://3.3.3.3:443'] }))
    forgetNode('https://2.2.2.2:443', s)
    const d = deps(s, masternodes({ address: '1.1.1.1:9999' }, { address: '2.2.2.2:9999' }, { address: '3.3.3.3:9999' }, { address: '4.4.4.4:9999' }))
    const nodes = await readNodeSet(NETWORKS.mainnet, d)
    expect(nodes.slice(0, 2)).toEqual(['https://1.1.1.1:443', 'https://3.3.3.3:443'])
    expect(nodes).toHaveLength(3)
    expect(nodes).not.toContain('https://2.2.2.2:443')
  })

  it('leaves mainnet to the SDK discovery when the list cannot be read', async () => {
    const s = new MemoryStorage()
    expect(await readNodeSet(NETWORKS.mainnet, deps(s, null, async () => { throw new TypeError('offline') }))).toEqual([])
    expect(await readNodeSet(NETWORKS.mainnet, deps(s, null, async () => new Response('nope', { status: 503 })))).toEqual([])
    expect(await readNodeSet(NETWORKS.mainnet, deps(s, { success: true, data: [] }))).toEqual([])
    expect(s.map.size).toBe(0)
  })

  it('keeps a devnet configured list whole', async () => {
    expect(await readNodeSet(NETWORKS.devnet, deps(new MemoryStorage()))).toEqual([...NETWORKS.devnet.dapiAddresses])
  })
})
