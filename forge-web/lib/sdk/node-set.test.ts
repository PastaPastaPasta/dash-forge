import { describe, expect, it, vi } from 'vitest'

import { NETWORKS } from '../constants'
import {
  dropNodeSet,
  eligibleMasternodes,
  keptNodes,
  keptNodeSet,
  NODE_SET_MAX_AGE_MS,
  NODE_SET_SIZE,
  noteNodeFault,
  publicHost,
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

describe('publicHost', () => {
  it('takes host names and public IPv4 addresses only', () => {
    for (const ok of ['1.2.3.4', '68.67.122.1', 'node.example.org', '172.32.0.1']) expect(publicHost(ok)).toBe(true)
    for (const bad of ['10.0.0.1', '127.0.0.1', '192.168.1.3', '172.16.0.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '224.0.0.1', '999.1.1.1', 'localhost', 'a.localhost', '[::1]', '0x7f.1', '0x7f000001', '0xc0.0xa8.1.3', 'printer.local', '']) {
      expect(publicHost(bad)).toBe(false)
    }
  })

  it('drops a private host from the masternode list', () => {
    expect(eligibleMasternodes(masternodes({ address: '192.168.0.5:9999', platformHTTPPort: 443 }, { address: '5.6.7.8:9999', platformHTTPPort: 443 }), 443)).toEqual(['https://5.6.7.8:443'])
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
    expect(d.fetch).toHaveBeenCalledWith('https://quorums.mainnet.networks.dash.org/masternodes')
    expect(nodes).toHaveLength(3)
    expect(keptNodeSet(NETWORKS.mainnet, s, NOW)).toEqual(nodes)
  })

  it('replaces a node found down on the next load and keeps the others', async () => {
    const s = new MemoryStorage()
    s.setItem('forge.dapiNodes.mainnet', JSON.stringify({ at: NOW - 1000, nodes: ['https://1.1.1.1:443', 'https://2.2.2.2:443', 'https://3.3.3.3:443'] }))
    // One fault is forgiven (a node restarting); the second takes the node out.
    noteNodeFault('https://2.2.2.2:443', s, true)
    expect(keptNodes(s, 'mainnet', NOW)).toHaveLength(3)
    noteNodeFault('https://2.2.2.2:443', s, true)
    const d = deps(s, masternodes({ address: '1.1.1.1:9999' }, { address: '2.2.2.2:9999' }, { address: '3.3.3.3:9999' }, { address: '4.4.4.4:9999' }))
    const nodes = await readNodeSet(NETWORKS.mainnet, d)
    expect(nodes.slice(0, 2)).toEqual(['https://1.1.1.1:443', 'https://3.3.3.3:443'])
    expect(nodes).toHaveLength(3)
    expect(nodes).not.toContain('https://2.2.2.2:443')
  })

  it("matches the gate's name for a node on the default port (mainnet's :443 is dropped from an origin)", () => {
    const s = new MemoryStorage()
    s.setItem('forge.dapiNodes.mainnet', JSON.stringify({ at: NOW - 1000, nodes: ['https://11.1.1.1:443', 'https://11.2.2.2:443', 'https://11.3.3.3:443'] }))
    expect(noteNodeFault('https://11.2.2.2', s, true)).toBe(false)
    expect(noteNodeFault('https://11.2.2.2', s, true)).toBe(true)
    expect(keptNodes(s, 'mainnet', NOW)).toEqual(['https://11.1.1.1:443', 'https://11.3.3.3:443'])
  })

  it('counts no fault while the browser is offline', () => {
    const s = new MemoryStorage()
    s.setItem('forge.dapiNodes.mainnet', JSON.stringify({ at: NOW - 1000, nodes: ['https://7.7.7.7:443', 'https://8.8.8.8:443', 'https://9.9.9.9:443'] }))
    for (let i = 0; i < 5; i++) noteNodeFault('https://7.7.7.7:443', s, false)
    expect(keptNodes(s, 'mainnet', NOW)).toContain('https://7.7.7.7:443')
  })

  it('a failed connect drops the whole kept set, and the retry reads from other nodes', async () => {
    const s = new MemoryStorage()
    const kept = ['https://1.1.1.1:443', 'https://2.2.2.2:443', 'https://3.3.3.3:443']
    s.setItem('forge.dapiNodes.mainnet', JSON.stringify({ at: NOW - 1000, nodes: kept }))
    s.setItem('forge.dapiNodes.other', '{not json')
    dropNodeSet(NETWORKS.mainnet, s, NOW, false)
    expect(keptNodes(s, 'mainnet', NOW)).toEqual(kept)
    dropNodeSet(NETWORKS.mainnet, s, NOW, true)
    expect(keptNodes(s, 'mainnet', NOW)).toBeNull()
    const list = masternodes(...['1.1.1.1', '2.2.2.2', '3.3.3.3', '4.4.4.4', '5.5.5.5', '6.6.6.6'].map((ip) => ({ address: `${ip}:9999` })))
    const next = await readNodeSet(NETWORKS.mainnet, deps(s, list))
    expect(next).toHaveLength(3)
    for (const n of next) expect(kept).not.toContain(n)
  })

  it('keeps the surviving nodes when the list cannot be read', async () => {
    const s = new MemoryStorage()
    s.setItem('forge.dapiNodes.mainnet', JSON.stringify({ at: NOW - 1000, nodes: ['https://1.1.1.1:443', 'https://3.3.3.3:443'] }))
    expect(await readNodeSet(NETWORKS.mainnet, deps(s, null, async () => { throw new TypeError('offline') }))).toEqual(['https://1.1.1.1:443', 'https://3.3.3.3:443'])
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
