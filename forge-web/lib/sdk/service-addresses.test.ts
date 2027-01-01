import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EvoSDKOptions } from '@dashevo/evo-sdk'

vi.hoisted(() => {
  process.env['NEXT_PUBLIC_NETWORK'] = 'devnet'
  process.env['NEXT_PUBLIC_DEVNET_NAME'] = 'moutai'
})
const recorded = vi.hoisted(() => ({
  options: [] as EvoSDKOptions[],
  fetch: vi.fn(async (_id: string): Promise<unknown> => ({})),
  free: vi.fn(),
  snapshots: vi.fn(async () => ({})),
  emptyTestnet: false,
  gate: vi.fn(),
  version: 14,
  latest: vi.fn(async (_q: { contractIds: string[] }) => new Map()),
  epochs: vi.fn(async (_q: object): Promise<unknown> => new Map()),
  composite: vi.fn(async (_q: object): Promise<string> => 'composite'),
  query: vi.fn(async (_q: object): Promise<string> => 'plain'),
  storeAtBuild: [] as (string | null)[],
  pinned: vi.fn(),
  connectError: null as Error | null,
  onFault: null as ((node: string) => void) | null,
}))
vi.mock('./budget', () => ({
  installDapiFetchGate: recorded.gate,
  setDapiNodes: recorded.pinned,
  dapiBudget: { retryAfterMs: () => 0, onNodeFault: (fn: (node: string) => void) => ((recorded.onFault = fn), () => undefined) },
}))
vi.mock('./quorum-fetch', () => ({ installQuorumFetch: () => undefined, onQuorumLag: () => () => undefined, quorumLagSince: () => null }))
vi.mock('./wasm-fetch', () => ({ compileWasm: () => Promise.resolve({}), onWasmProgress: () => () => undefined }))
vi.mock('./contract-seed', () => ({ loadContractSnapshots: recorded.snapshots }))
vi.mock('../constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../constants')>()
  return {
    ...actual,
    NETWORKS: {
      ...actual.NETWORKS,
      get testnet() {
        return { ...actual.NETWORKS.testnet, dapiAddresses: recorded.emptyTestnet ? [] : actual.NETWORKS.testnet.dapiAddresses }
      },
    },
  }
})
vi.mock('@dashevo/evo-sdk', () => ({
  ensureInitialized: async () => undefined,
  DataContract: { fromBase64: () => ({}) },
  EvoSDK: class {
    constructor(options: EvoSDKOptions) {
      recorded.options.push(options)
      const storage = (globalThis as { localStorage?: Storage }).localStorage
      recorded.storeAtBuild.push(storage?.getItem(`dash-sdk.protocol-version.${options.network}`) ?? null)
    }
    connect = async () => {
      if (recorded.connectError !== null) throw recorded.connectError
    }
    epoch = { epochsInfo: recorded.epochs }
    documents = { composite: recorded.composite, query: recorded.query }
    contracts = { fetch: recorded.fetch, getLatestVersions: recorded.latest, addKnown: async () => true }
    wasm = { free: recorded.free }
    version = () => recorded.version
  },
}))

import testnetDeployment from '../../../forge-contracts/deployments/testnet.json'
import { NETWORKS, type Network } from '../constants'
import { EvoSdkService, LEARN_VERSION_MS, seedSdkVersion } from './service'

const services: EvoSdkService[] = []
beforeEach(() => {
  vi.useFakeTimers()
  recorded.options.length = 0
  recorded.storeAtBuild.length = 0
  recorded.emptyTestnet = false
  recorded.fetch.mockReset().mockResolvedValue({})
  recorded.snapshots.mockReset().mockResolvedValue({})
  recorded.free.mockClear()
  recorded.gate.mockClear()
  recorded.version = 14
  recorded.epochs.mockReset().mockResolvedValue(new Map())
  recorded.composite.mockReset().mockResolvedValue('composite')
  recorded.query.mockReset().mockResolvedValue('plain')
  recorded.latest.mockReset().mockResolvedValue(new Map())
  recorded.connectError = null
})
afterEach(() => {
  services.splice(0).forEach((service) => service.cleanup())
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function connect(network: Network): Promise<EvoSdkService> {
  const service = new EvoSdkService()
  services.push(service)
  await service.initialize({ network, contractIds: [] })
  return service
}

describe('trusted SDK endpoint selection', () => {
  it.each([false, true])('uses only the testnet deployment seeds, with custom quorum URL = %s', async (custom) => {
    if (custom) vi.stubGlobal('localStorage', { getItem: (key: string) => key === 'forge.quorumUrl.testnet' ? 'https://quorums.example.test' : null })
    await connect('testnet')
    const options = recorded.options[0]!
    expect(options).toMatchObject({ network: 'testnet', trusted: true, addresses: NETWORKS.testnet.dapiAddresses })
    expect(options.addresses).toHaveLength(29)
    expect(options.addresses).toEqual(testnetDeployment.dapiAddresses)
    expect(options.addresses).not.toContain('https://206.245.167.63:1443')
    expect(options.proofs).not.toBe(false)
    expect(options.version).toBeUndefined()
    expect(options.quorumUrl).toBe(custom ? 'https://quorums.example.test' : undefined)
    expect(options.settings).toEqual({ timeoutMs: 8000, banFailedAddress: false })
    expect(recorded.gate).toHaveBeenCalledWith(testnetDeployment.dapiAddresses)
  })

  it.each([false, true])('keeps mainnet SDK seeds despite the deployment list, with custom quorum URL = %s', async (custom) => {
    if (custom) vi.stubGlobal('localStorage', { getItem: (key: string) => key === 'forge.quorumUrl.mainnet' ? 'https://quorums.example.test' : null })
    expect(NETWORKS.mainnet.dapiAddresses.length).toBeGreaterThan(0)
    await connect('mainnet')
    const options = recorded.options[0]!
    expect(options).toMatchObject({ network: 'mainnet', trusted: true })
    expect(options).not.toHaveProperty('addresses')
    expect(options.quorumUrl).toBe(custom ? 'https://quorums.example.test' : undefined)
    expect(options.proofs).not.toBe(false)
    expect(recorded.gate).toHaveBeenCalledWith([])
  })

  describe('in a browser', () => {
    const KEPT = ['https://68.67.122.1:1443', 'https://68.67.122.2:1443', 'https://68.67.122.3:1443']
    function browser(items: Record<string, string>): Map<string, string> {
      const map = new Map(Object.entries(items))
      vi.stubGlobal('window', { addEventListener: () => undefined, removeEventListener: () => undefined })
      vi.stubGlobal('localStorage', {
        get length() {
          return map.size
        },
        key: (i: number) => [...map.keys()][i] ?? null,
        getItem: (k: string) => map.get(k) ?? null,
        setItem: (k: string, v: string) => void map.set(k, v),
      })
      return map
    }

    it('reads from the kept node set, which the gate pins, and a node that keeps failing leaves it', async () => {
      const map = browser({ 'forge.dapiNodes.testnet': JSON.stringify({ at: Date.now(), nodes: KEPT }) })
      recorded.pinned.mockClear()
      await connect('testnet')
      expect(recorded.options[0]!.addresses).toEqual(KEPT)
      expect(recorded.pinned).toHaveBeenCalledWith(KEPT)
      // One fault is forgiven; the second takes the node out, and the connection reading from it
      // is replaced by one reading from the other two and a new node.
      recorded.onFault!(KEPT[1]!)
      expect(recorded.options).toHaveLength(1)
      recorded.onFault!(KEPT[1]!)
      await vi.waitFor(() => expect(recorded.options).toHaveLength(2), { timeout: 5000 })
      const kept = JSON.parse(map.get('forge.dapiNodes.testnet')!) as { nodes: string[]; avoid: string[] }
      expect(kept.avoid).toEqual([KEPT[1]])
      expect(kept.nodes.slice(0, 2)).toEqual([KEPT[0], KEPT[2]])
      expect(recorded.options[1]!.addresses).toEqual(kept.nodes)
      expect(kept.nodes).toHaveLength(3)
    })

    it('a failed connect drops the kept set, so the next connect reads from other nodes', async () => {
      const map = browser({ 'forge.dapiNodes.testnet': JSON.stringify({ at: Date.now(), nodes: KEPT }) })
      recorded.connectError = new Error('every node hung')
      const service = new EvoSdkService()
      services.push(service)
      void service.initialize({ network: 'testnet', contractIds: [] }).catch(() => undefined)
      await vi.waitFor(() => expect(recorded.options).toHaveLength(1), { timeout: 5000 })
      expect(recorded.options[0]!.addresses).toEqual(KEPT)
      await vi.waitFor(() => expect(JSON.parse(map.get('forge.dapiNodes.testnet')!).nodes).toEqual([]), { timeout: 5000 })
      const kept = JSON.parse(map.get('forge.dapiNodes.testnet')!) as { nodes: string[]; avoid: string[] }
      expect(kept.avoid).toEqual(KEPT)
      // The reader's "Try again" (or a reconnect) connects anew.
      recorded.connectError = null
      await connect('testnet')
      const retry = recorded.options.at(-1)!.addresses!
      expect(retry).toHaveLength(3)
      for (const n of retry) expect(KEPT).not.toContain(n)
    })
  })

  it('retains the SDK fallback for an empty testnet deployment list', async () => {
    recorded.emptyTestnet = true
    await connect('testnet')
    expect(recorded.options[0]).toMatchObject({ network: 'testnet', trusted: true })
    expect(recorded.options[0]).not.toHaveProperty('addresses')
    expect(recorded.gate).toHaveBeenCalledWith([])
  })

  it('retains the configured devnet addresses, name, and quorum context', async () => {
    await connect('devnet')
    expect(recorded.options[0]).toMatchObject({
      network: 'devnet', trusted: true, devnetName: NETWORKS.devnet.devnetName,
      addresses: NETWORKS.devnet.dapiAddresses,
      ...(NETWORKS.devnet.quorumBaseUrl !== null ? { quorumUrl: NETWORKS.devnet.quorumBaseUrl } : {}),
    })
    expect(recorded.gate).toHaveBeenCalledWith(NETWORKS.devnet.dapiAddresses)
  })
})

describe('the protocol version before the first query', () => {
  const CORE = 'D2ZLdgghZTKGpES35a3KVDp5necSfZqqRHLSknjRPAV9'
  beforeEach(() => {
    recorded.snapshots.mockResolvedValue({ [CORE]: { version: 1, platformVersion: 14, bytes: '' } })
  })

  /**
   * Connect, noting each `getLatestVersions`: its ids, and whether a connection was live then.
   * (No localStorage here, so the seeded-snapshot check after going live is always due.)
   */
  async function connectNoting(network: Network): Promise<{ ids: string[]; live: boolean }[]> {
    const service = new EvoSdkService()
    services.push(service)
    const calls: { ids: string[]; live: boolean }[] = []
    recorded.latest.mockImplementation(async ({ contractIds }) => {
      calls.push({ ids: contractIds, live: service.generation > 0 })
      recorded.version = 14
      return new Map([[CORE, { version: 1 }]])
    })
    await service.initialize({ network, contractIds: [] })
    await vi.advanceTimersByTimeAsync(0)
    return calls
  }

  it('a new SDK below the snapshots\' version learns it from one proved read before going live', async () => {
    // rc.8 starts a testnet SDK at 13; with every contract seeded, nothing else would teach it 14.
    // The read asks the seeded-snapshot check's question, so that check sends nothing of its own.
    recorded.version = 13
    expect(await connectNoting('testnet')).toEqual([{ ids: [CORE], live: false }])
  })

  it('an SDK already at that version, or with no snapshots, sends nothing before going live', async () => {
    // Only the seeded-snapshot check, after going live.
    expect(await connectNoting('testnet')).toEqual([{ ids: [CORE], live: true }])

    recorded.version = 13
    recorded.snapshots.mockResolvedValue({})
    expect(await connectNoting('testnet')).toEqual([])
  })

  it("asks for the network's version as soon as it is connected, and only composites wait for the answer", async () => {
    let answer!: () => void
    recorded.epochs.mockReturnValue(new Promise((resolve) => (answer = () => resolve(new Map()))))
    const seeds: number[] = []
    recorded.snapshots.mockResolvedValue({ [CORE]: { version: 1, platformVersion: 14, get bytes() { seeds.push(recorded.epochs.mock.calls.length); return '' } } })
    const service = await connect('testnet')
    expect(recorded.epochs).toHaveBeenCalledWith({ startEpoch: 0, count: 1, ascending: true })
    // Not after the contracts were decoded: the answer is on its way meanwhile.
    expect(seeds).toEqual([1])
    const documents = service.getSdk().documents as unknown as { composite: (q: object) => Promise<string>; query: (q: object) => Promise<string> }
    const composite = documents.composite({ dataContractId: CORE })
    expect(await documents.query({ dataContractId: CORE })).toBe('plain')
    expect(recorded.composite).not.toHaveBeenCalled()
    answer()
    expect(await composite).toBe('composite')

    // The SDK is not freed under the question either.
    recorded.epochs.mockReturnValue(new Promise((resolve) => (answer = () => resolve(new Map()))))
    const other = new EvoSdkService()
    await other.initialize({ network: 'testnet', contractIds: [] })
    recorded.free.mockClear()
    other.cleanup()
    await vi.advanceTimersByTimeAsync(0)
    expect(recorded.free).not.toHaveBeenCalled()
    answer()
    await vi.waitFor(() => expect(recorded.free).toHaveBeenCalledTimes(1))
  })

  it('a version question that fails holds up nothing', async () => {
    recorded.epochs.mockRejectedValue(new Error('no available addresses'))
    const service = await connect('testnet')
    const documents = service.getSdk().documents as unknown as { composite: (q: object) => Promise<string> }
    expect(await documents.composite({ dataContractId: CORE })).toBe('composite')
  })

  it('a read that fails or does not answer does not hold up the connect', async () => {
    recorded.version = 13
    recorded.latest.mockRejectedValue(new Error('no available addresses'))
    const failed = new EvoSdkService()
    services.push(failed)
    await failed.initialize({ network: 'testnet', contractIds: [] })
    expect(failed.getStatus().phase).toBe('ready')

    let answer!: () => void
    const late = new Promise<Map<string, unknown>>((resolve) => (answer = () => resolve(new Map())))
    // Only the warm-up's read hangs (the seeded-snapshot check after going live is tracked anyway).
    recorded.latest.mockReset().mockReturnValueOnce(late).mockResolvedValue(new Map())
    const hung = new EvoSdkService()
    const connecting = hung.initialize({ network: 'testnet', contractIds: [] })
    await vi.waitFor(() => expect(recorded.latest).toHaveBeenCalledWith({ contractIds: [CORE] }))
    expect(hung.getStatus().phase).not.toBe('ready')
    await vi.advanceTimersByTimeAsync(LEARN_VERSION_MS)
    await connecting
    expect(hung.getStatus().phase).toBe('ready')

    // The read it stopped waiting for still borrows the SDK: retiring the connection frees it
    // only once that read settles (a wasm `free()` under a running call traps).
    recorded.free.mockClear()
    hung.cleanup()
    await vi.advanceTimersByTimeAsync(0)
    expect(recorded.free).not.toHaveBeenCalled()
    answer()
    await vi.waitFor(() => expect(recorded.free).toHaveBeenCalledTimes(1))
  })

  it.each(['testnet', 'mainnet'] as const)('a %s SDK is built with the snapshots\' version in its store, so a slow first read cannot leave it at 13 (#682)', async (network) => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) })
    recorded.version = 14
    await connect(network)
    expect(recorded.storeAtBuild).toEqual(['14'])
  })
})

describe('seedSdkVersion', () => {
  function storage(initial: Record<string, string> = {}): Map<string, string> {
    const store = new Map(Object.entries(initial))
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) })
    return store
  }

  it('raises a missing, lower or unreadable stored version to the floor', () => {
    for (const before of [undefined, '13', ' 12 ', 'garbage', '14abc', '']) {
      const store = storage(before === undefined ? {} : { 'dash-sdk.protocol-version.testnet': before })
      seedSdkVersion('testnet', 14)
      expect(store.get('dash-sdk.protocol-version.testnet')).toBe('14')
    }
  })

  it('never lowers a stored version and leaves other networks alone', () => {
    const store = storage({ 'dash-sdk.protocol-version.mainnet': '15', 'dash-sdk.protocol-version.testnet': '14' })
    seedSdkVersion('mainnet', 14)
    seedSdkVersion('testnet', 14)
    seedSdkVersion('devnet', 14)
    seedSdkVersion('testnet', 0)
    expect(Object.fromEntries(store)).toEqual({ 'dash-sdk.protocol-version.mainnet': '15', 'dash-sdk.protocol-version.testnet': '14' })
  })

  it('does nothing when storage is blocked', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('SecurityError') }, setItem: () => { throw new Error('SecurityError') } })
    expect(() => seedSdkVersion('testnet', 14)).not.toThrow()
  })
})
