/**
 * evo-sdk singleton service — the one Platform connection for the whole app.
 *
 * S0.3 (DECIDED): the WASM-viable connection uses `new EvoSDK({ network, trusted: true, ... })`
 * with proof-verified reads. `EvoSDK.testnet()` and `{proofs:false}`
 * both crash WASM, so forge-web is trust-minimized (quorum keys from a known endpoint),
 * never "fully trustless". Proofs are always on (~0% per-query overhead).
 *
 * Pattern ported from yappr's `evo-sdk-service`: idempotent initialize, in-flight promise
 * dedupe, contract preload before marking ready, and reconnect. One process-wide instance.
 *
 * **Connections are generations behind one stable handle.** A trusted connection fetches the
 * quorum keys once, at connect, and never again for reads: wasm-sdk's `context_provider.rs`
 * builds its provider with `with_refetch_if_not_found(false)`, and the refresh it has
 * (`refresh_quorums`) is crate-private and runs only before a broadcast. Once the network
 * rotates past the prefetched quorums every read fails with "Quorum not found in cache"
 * (D-024), and a connection whose nodes all failed can stay unusable (D-702). From JS the only
 * refresh is a new connection, so the service builds one and swaps it in once it is connected
 * and warm. Callers hold {@link EvoSdkService.getSdk}'s handle, which forwards each call to the
 * connection that is current at that moment: a call already running finishes on the
 * connection it started on, and a writer holding the handle keeps working across a swap.
 * A new connection is built:
 *   - every {@link REFRESH_MS} while the tab is visible, before the keys go stale;
 *   - when a read fails on stale keys or on no usable node: one reconnect, then one retry;
 *   - before a write whose SDK call never refreshes the keys itself (L-06, {@link EvoSdkService.ensureFresh}).
 * A connect that fails is retried with backoff (D-058). Every connection is trusted: a
 * failure never falls back to unverified reads.
 *
 * What a new connection takes over from the one it replaces:
 *   - the protocol version: wasm-sdk seeds each new SDK at the version the last one learned
 *     (`protocol_version_store`, in localStorage, mainnet/testnet; a devnet's floor is current),
 *     the handle's `version()` never reports lower than a version a connection proved, and a
 *     connection below the deployment's version learns it before it goes live (without a
 *     store every connection starts at the built-in floor; {@link learnVersion});
 *   - which bundled contract snapshots turned out outdated: those are fetched, not seeded
 *     again. It preloads only the contracts pages used recently, not every id ever named.
 * A refreshed connection is installed only while no write is running and the last one ended
 * {@link WRITE_SETTLE_MS} ago: rs-sdk keeps nonces per `Sdk` instance, and a fresh cache asking
 * a node a block behind would sign a nonce this tab already used.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { noteClockOk, noteClockSkew } from './clock-skew'

import { dapiReadAddresses, NETWORKS, quorumEndpoint, type Network } from '../constants'
import { forgeContractIds } from '../deployments'
import { isOffline } from '../online'
import { userQuorumUrl } from '../quorum-url'
import { installQuorumFetch, onQuorumLag, quorumLagSince } from './quorum-fetch'
import { dapiBudget, installDapiFetchGate, setDapiNodes } from './budget'
import { dropNodeSet, noteNodeFault, originOf, preconnectNodes, readNodeSet } from './node-set'
import { ContractReadRefusedError, isContractMissingError } from './contract-missing'
import { isQuorumMiss, isQuorumServiceError, isStaleConnectionError } from './unreachable'
import { loadContractSnapshots, type ContractSnapshots } from './contract-seed'
import { followSdkVersion, setStaleContractHandler, shareInFlight, type StaleContractCause } from './query'
import { compileWasm, onWasmProgress, type DownloadProgress } from './wasm-fetch'
import { loadRest, loadRestWhenQuiet, onRestLost, REST_LOST, restLost } from './wasm-rest'
import { setWriteHold } from './write'

/** The status once {@link restLost}. */
const LOST: SdkStatus = { phase: 'error', message: REST_LOST, retryAt: null, stopped: true }

/** How often the seeded contracts are checked against the network (spec §3.4: once per hour). */
const SEED_CHECK_MS = 60 * 60 * 1000
const SEED_CHECK_KEY = 'forge.seededContractsChecked.v1'

/** When the seeded contracts of `deploymentKey` last matched the network, or 0. */
function lastSeedCheck(deploymentKey: string, versions: string): number {
  try {
    const saved = JSON.parse(localStorage.getItem(SEED_CHECK_KEY) ?? '{}') as Record<string, { at?: number; versions?: string }>
    const entry = saved[deploymentKey]
    return entry?.versions === versions && typeof entry.at === 'number' && entry.at <= Date.now() ? entry.at : 0
  } catch {
    return 0
  }
}

function recordSeedCheck(deploymentKey: string, versions: string): void {
  try {
    const saved = JSON.parse(localStorage.getItem(SEED_CHECK_KEY) ?? '{}') as Record<string, unknown>
    saved[deploymentKey] = { at: Date.now(), versions }
    localStorage.setItem(SEED_CHECK_KEY, JSON.stringify(saved))
  } catch {
    // No storage: the check simply runs on every load.
  }
}

export interface EvoSdkConfig {
  readonly network: Network
  /** Contract ids to preload (DPNS + the forge-v2 contracts). */
  readonly contractIds: readonly string[]
  /** Per-request timeout (ms). */
  readonly timeoutMs?: number
}

/** One connected, warmed SDK and the contracts it was seeded with (id → snapshot version). */
export interface Connection {
  readonly sdk: EvoSDK
  readonly seeded: Map<string, number>
  /** The warm-up's version read, when it was still running as the connection went live ({@link learnVersion}). */
  readonly warming?: Promise<unknown>
  /** Settles when this SDK has a proved answer to tell the network's version from, or none came ({@link proveVersion}). */
  readonly versionProved?: Promise<unknown> | undefined
  /** The seeded contracts' latest versions, when the warm-up read them ({@link revalidateSeeded} uses them). */
  readonly latest?: LatestVersions
}

/** What `getDataContractsLatestVersions` answers: each contract's current version. */
type LatestVersions = Awaited<ReturnType<EvoSDK['contracts']['getLatestVersions']>>

/** What a new connection takes over from the one it replaces. */
export interface Carry {
  /**
   * Bundled contract snapshots found outdated on an earlier connection: fetched, not seeded,
   * so a refresh does not bring the old version back.
   */
  readonly outdated: ReadonlySet<string>
}

/** Reconnect this often while the tab is visible, well inside a quorum's lifetime (D-024). */
export const REFRESH_MS = 5 * 60_000
/** A write that needs fresh quorum keys ({@link EvoSdkService.ensureFresh}) reuses a connection this young. */
export const FRESH_WRITE_MS = 30_000
/** A failed read triggers a reconnect at most this often. */
export const RECOVER_GAP_MS = 15_000
/**
 * The pauses between a read's attempts while the network's quorum service catches up with a
 * quorum rotation (#212: on bonsia it lists a new quorum about 50 s after DAPI does, and until
 * then a proof signed by that quorum cannot be checked). Each attempt after a pause reconnects
 * first, so it reads the service's list again; the pauses are at least {@link RECOVER_GAP_MS}, so
 * every one can. Mirrors forge-core's `platform::quorum` (the CLI waits up to 240 s).
 */
export const QUORUM_WAITS_MS: readonly number[] = [15_000, 15_000, 20_000, 30_000, 40_000]
/**
 * How long reads wait for a rotated quorum, counted from the rotation's first miss and shared by
 * every read that waits on it: past the quorum service's usual lag, with room for a slower one.
 */
export const QUORUM_BUDGET_MS = 120_000
/** A quorum miss this long after the rotation's last one starts a new rotation (a new budget). */
export const QUORUM_QUIET_MS = 120_000
/** Before reconnecting after "no available addresses", wait out rate-limit holds up to this. */
export const RECOVER_MAX_WAIT_MS = 15_000
/**
 * Waits before each automatic retry of a failed connect. After the last one the service stops
 * retrying by itself (`stopped`): a link that failed this many connects in a row will not get
 * better on a timer, and a page that spins on it forever reads as broken. "Try again", a tab that
 * is shown again, or the browser coming back online tries again. Failures while the browser is
 * offline do not count: no timer runs then, and coming back online retries at once.
 */
export const CONNECT_BACKOFF_MS: readonly number[] = [5_000, 15_000, 30_000, 60_000]
/** A connect (quorum prefetch + contract warm-up) that takes longer than this is abandoned. */
export const CONNECT_TIMEOUT_MS = 60_000
/** Retry unproved refusals on the normal SDK rotation (four attempts, retaining stale recovery). */
export const CONTRACT_REFUSAL_WAITS_MS: readonly number[] = [250, 500, 1000]
/** After a write ends, how long a connection swap still waits (every node has seen it by then). */
export const WRITE_SETTLE_MS = 15_000
/** Download progress reaches the UI at most this often. */
export const PROGRESS_INTERVAL_MS = 250

/** The connection's state, for the loading and unreachable UI. */
export type SdkStatus =
  | { readonly phase: 'idle' }
  /** The SDK's WebAssembly is downloading (first connect only). */
  | { readonly phase: 'downloading'; readonly progress: DownloadProgress }
  | { readonly phase: 'connecting' }
  | { readonly phase: 'ready' }
  /**
   * The connect failed; `retryAt` is when the next automatic attempt runs (epoch ms). `stopped`:
   * the automatic retries ran out ({@link CONNECT_BACKOFF_MS}); only "Try again" (or the tab
   * shown again, or the browser back online) tries again.
   */
  | { readonly phase: 'error'; readonly message: string; readonly retryAt: number | null; readonly stopped?: boolean }

/**
 * Facade methods that only read, keyed `facade.method`, so running one again on a new
 * connection is harmless. Every other method (broadcasts, creates, replaces, deletes, waits,
 * identity updates) runs once, on the current connection. The `*WithProof` variants are the
 * same reads returning their proof metadata as well.
 */
const READS: Readonly<Record<string, readonly string[]>> = {
  addresses: ['get', 'getMany'],
  documents: ['query', 'get', 'count', 'composite', 'chained', 'history', 'sum', 'average', 'ranked', 'having'],
  identities: [
    'fetch', 'fetchUnproved', 'getKeys', 'nonce', 'contractNonce', 'keysRemainingBudgets', 'balance', 'balances',
    'balanceAndRevision', 'byPublicKeyHash', 'byNonUniquePublicKeyHash', 'contractKeys', 'tokenBalances',
  ],
  contracts: ['fetch', 'getHistory', 'getMany', 'getByRange', 'getLatestVersions'],
  dpns: ['resolveName', 'username', 'usernames', 'getUsernameByName'],
  epoch: ['current', 'epochsInfo', 'finalizedInfos'],
  system: ['status', 'currentQuorumsInfo', 'totalCreditsInPlatform', 'pathElements'],
  contractGroups: ['info', 'members', 'forContract'],
  group: ['info', 'infos', 'members'],
}

export const RETRYABLE_READS: ReadonlySet<string> = new Set(
  Object.entries(READS).flatMap(([facade, methods]) => methods.flatMap((m) => [`${facade}.${m}`, `${facade}.${m}WithProof`])),
)

/** The EvoSDK facades (evo-sdk 4.2 `sdk.d.ts`). */
const FACADE_NAMES = new Set([
  'addresses', 'documents', 'identities', 'contracts', 'tokens', 'dpns', 'epoch', 'protocol',
  'stateTransitions', 'system', 'group', 'contractGroups', 'voting', 'shielded', 'encryptedFor',
  'moderationCharters',
])

type Connector = (config: EvoSdkConfig, carry: Carry, signal: AbortSignal) => Promise<Connection>

export interface Clock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
}

/** The contract id a `documents` / `contracts` read names (its query's, or the bare id), if any. */
function contractOf(args: unknown[]): string | undefined {
  const first = args[0] as { dataContractId?: unknown; contractId?: unknown } | string | undefined
  if (typeof first === 'string') return first
  const id = typeof first?.dataContractId === 'string' ? first.dataContractId : first?.contractId
  return typeof id === 'string' ? id : undefined
}

function messageOf(e: unknown): string {
  if (e instanceof Error) return e.message
  if (typeof e === 'string') return e
  try {
    const m = (e as { message?: unknown } | null)?.message
    return typeof m === 'string' ? m : String(e)
  } catch {
    return ''
  }
}

function visible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible'
}

/** The protocol version `sdk` has learned, or undefined. */
function versionOf(sdk: EvoSDK): number | undefined {
  try {
    const v = sdk.version()
    return Number.isInteger(v) && v > 0 ? v : undefined
  } catch {
    return undefined
  }
}

/**
 * Free a connection's wasm SDK. Only for a connection no call is using: wasm-bindgen's explicit
 * `free()` takes ownership and traps if an async call still borrows the object (the service
 * frees a retired connection once its last call returned, {@link EvoSdkService.retire}).
 */
function dispose(connection: Connection): void {
  // The warm-up's read still borrows the SDK: free it once that read settles.
  if (connection.warming !== undefined || connection.versionProved !== undefined) {
    void Promise.all([connection.warming, connection.versionProved]).then(() => dispose({ sdk: connection.sdk, seeded: connection.seeded }))
    return
  }
  try {
    ;(connection.sdk.wasm as unknown as { free?: () => void }).free?.()
  } catch {
    // Not connected, or already freed: nothing to release.
  }
}

type AnyFn = (...args: unknown[]) => unknown
type Facades = Record<string, Record<string, AnyFn>>

export class EvoSdkService {
  private current: Connection | null = null
  /** When {@link current} went live: its quorum keys are this old. */
  private installedAt = -Infinity
  private generationNo = 0
  /** Bumped by a network switch and by `cleanup()`: an attempt started under another epoch is dropped. */
  private epoch = 0
  private network: Network | null = null
  private contractIds: string[] = []
  private timeoutMs: number | undefined
  private initPromise: Promise<void> | null = null
  private status: SdkStatus = { phase: 'idle' }
  private readonly listeners = new Set<() => void>()
  private refreshing: Promise<boolean> | null = null
  private recovering: Promise<boolean> | null = null
  private lastRecoverAt = -Infinity
  /** The quorum rotation reads are waiting out: its first miss (the budget's start) and its last. */
  private rotation: { readonly start: number; last: number } | null = null
  /** Reads holding for a rotated quorum ({@link quorumWaitSince}), and since when some have been. */
  private quorumWaiters = 0
  private quorumWaitStart = 0
  private refreshTimer: unknown = null
  private refreshDue = false
  private retryTimer: unknown = null
  private failures = 0
  /** A connect failed since the last live one (offline ones too, which spend no retry). */
  private down = false
  private recoveries = 0
  /** The highest protocol version any connection learned (never lowered by a new one). */
  private learnedVersion: number | undefined
  /** Contracts read through the handle: id → last use (a refresh preloads the recent ones). */
  private readonly usedContracts = new Map<string, number>()
  /** Bundled snapshots found outdated: later connections fetch these instead of seeding them. */
  private readonly outdated = new Set<string>()
  private runningWrites = 0
  private lastWriteEnd = -Infinity
  private writeWaiters: (() => void)[] = []
  /**
   * A read failed on the live connection: swap as soon as the new one is ready, even under a
   * write. A connection that can no longer read holds no nonce state worth keeping, and a
   * write whose own read is waiting on the recovery would otherwise never end.
   */
  private swapUrgent = false
  /**
   * The evidence that a contract is missing from the network (a devnet reset,
   * or a build made for other contracts), or null. Once set, the app shows one state instead of
   * every view failing on its own. Only a fresh proof of absence can set it.
   */
  private missing: string | null = null
  /** A fetch confirming {@link missing} is running. */
  private confirming = false
  /** When a confirmation last found the contract or could not corroborate its absence. */
  private presentAt = -Infinity
  private progressAt = -Infinity
  private progressTimer: unknown = null
  private latest: DownloadProgress = { loaded: 0, total: 0 }
  private readonly aborts = new Set<AbortController>()
  /** Calls running through the handle, per connection. */
  private readonly inFlight = new Map<Connection, number>()
  /** Replaced connections waiting for their last call before they are freed. */
  private readonly retired = new Set<Connection>()
  private readonly handle: EvoSDK

  constructor(
    private readonly connector: Connector = connectTrusted,
    private readonly clock: Clock = realClock,
  ) {
    this.handle = this.makeHandle()
    onWasmProgress((progress) => this.onProgress(progress))
    // The SDK met a quorum its list lacks and is asking the quorum service again: say so at once.
    onQuorumLag(() => this.notify())
    onRestLost(() => this.lose())
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (!visible()) return
        if (this.refreshDue) void this.refresh()
        if (this.status.phase === 'error' && this.retryTimer === null) this.retryOnceMore()
      })
    }
    if (typeof window !== 'undefined') {
      // Back online is the likeliest moment for a connect to work: try now, not at the countdown.
      window.addEventListener('online', () => {
        if (this.status.phase === 'error') this.retryConnect()
      })
    }
  }

  /** Whether the SDK is connected and its contracts are preloaded. */
  get isReady(): boolean {
    return this.current !== null
  }

  /**
   * Whether the live connection proof-checks its reads. A trusted connect prefetches the
   * quorum keys and verifies every plain `.query()` against them (design-freeze-2 #5); any
   * other connection would return node answers unchecked. The trust panel derives its
   * "proofs" state from this rather than assuming it. Every connection this service builds
   * is trusted.
   */
  get isTrusted(): boolean {
    return this.isReady
  }

  /** Increments whenever a new connection goes live. */
  get generation(): number {
    return this.generationNo
  }

  /**
   * Increments each time Platform becomes reachable again after an outage, so views re-read
   * once rather than on every routine reconnect.
   */
  get recoveryCount(): number {
    return this.recoveries
  }

  getStatus(): SdkStatus {
    return this.status
  }

  /**
   * While reads are held for a quorum rotation the network's quorum service has not caught up
   * with, when that rotation's first miss was seen; null otherwise. A status, not an error: the
   * reads go out again by themselves ({@link waitForQuorum}). Also while the SDK, inside a read,
   * is asking the quorum service again for a quorum its list lacks (`quorum-fetch.ts`
   * `quorumLagSince`), before the read's attempts have all failed.
   */
  get quorumWaitSince(): number | null {
    return this.quorumWaiters > 0 ? this.quorumWaitStart : quorumLagSince()
  }

  /** Evidence and the original error for this build's missing contracts, or null (see {@link missing}). */
  get contractsMissing(): string | null {
    return this.missing
  }

  private isForgeContract(contract: string | undefined): contract is string {
    const forge = this.network !== null ? NETWORKS[this.network].v2 : null
    return contract !== undefined && forge !== null && forgeContractIds(forge).includes(contract)
  }

  /**
   * Only a fresh proved contract fetch can mark a recorded Forge contract absent app-wide.
   * In rc.4, raw contracts.fetch() calls getDataContract -> fetch_contract_seeding_cache ->
   * DataContract::fetch_by_identifier: it makes a proved request, bypassing both bundled
   * snapshots and the SDK contract cache. Undefined is proved None; a rejection proves nothing.
   * Concurrent failures share one check; inconclusive checks have a cooldown.
   */
  private async noteMissing(contract: string | undefined, e: unknown): Promise<void> {
    if (this.missing !== null || this.confirming || contract === undefined || this.network === null) return
    if (!this.isForgeContract(contract)) return
    const connection = this.current
    if (connection === null || this.clock.now() - this.presentAt < RECOVER_GAP_MS) return
    const epoch = this.epoch
    this.confirming = true
    try {
      // Call the raw SDK, never this.handle: one independent proof read after the retry budget.
      const found = await this.track(connection, (sdk) => sdk.contracts.fetch(contract))
      if (this.epoch !== epoch) return
      if (found === undefined) {
        this.missing = `Platform proved contract ${contract} absent: ${messageOf(e)}`
        this.notify()
      }
    } catch {
      // A refusal, transport failure, or failed proof is inconclusive, never a network reset.
    } finally {
      if (this.epoch === epoch) {
        this.confirming = false
        this.presentAt = this.clock.now()
      }
    }
  }

  /** Fresh calls on the normal SDK rotate nodes; an unproved refusal never establishes absence. */
  private async readWithContractRetry<T>(read: (sdk: EvoSDK) => Promise<T>, contract: string | undefined): Promise<T> {
    const epoch = this.epoch
    const forgeContract = this.isForgeContract(contract)
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.withRecovery(read)
      } catch (e) {
        if (!isContractMissingError(e) || this.epoch !== epoch) throw e
        if (this.missing !== null && forgeContract) throw new Error(this.missing, { cause: e })
        const wait = CONTRACT_REFUSAL_WAITS_MS[attempt]
        if (wait === undefined) {
          await this.noteMissing(contract, e)
          if (this.epoch !== epoch) throw e
          if (this.missing !== null && forgeContract) throw new Error(this.missing, { cause: e })
          throw new ContractReadRefusedError(e)
        }
        await new Promise<void>((resolve) => this.clock.setTimeout(resolve, wait))
        if (this.epoch !== epoch) throw e
        if (this.missing !== null && forgeContract) throw new Error(this.missing, { cause: e })
      }
    }
  }

  /** Follow status and connection changes. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** The config the next connect uses (the ids every mount asked for, in order). */
  private get config(): EvoSdkConfig | null {
    if (this.network === null) return null
    return { network: this.network, contractIds: [...this.contractIds], ...(this.timeoutMs !== undefined ? { timeoutMs: this.timeoutMs } : {}) }
  }

  /**
   * Connect (idempotent). Re-initializes only if the network changed; new contract ids for
   * the same network are added to the config (never replacing it) and preloaded on the live
   * connection without tearing it down.
   */
  async initialize(config: EvoSdkConfig): Promise<void> {
    if (this.network !== null && this.network !== config.network) this.cleanup()
    this.network = config.network
    liveServices.add(this)
    if (this.timeoutMs === undefined) this.timeoutMs = config.timeoutMs
    const missing = config.contractIds.filter((id) => !this.contractIds.includes(id))
    this.contractIds.push(...missing)
    if (this.current !== null) {
      if (missing.length > 0) await this.track(this.current, (sdk) => preload(sdk, missing))
      return
    }
    // Every page mount lands here. During an outage it waits for the scheduled retry
    // (`retryAt`) rather than starting another attempt; only "Try again" skips the wait.
    if (this.status.phase === 'error') {
      if (this.initPromise) return this.initPromise
      throw new Error(this.status.message)
    }
    await this.connectFirst()
  }

  /** The first connect for the configured network, and each retry of it after a failure. */
  private connectFirst(): Promise<void> {
    if (this.initPromise) return this.initPromise
    const config = this.config
    if (config === null) return Promise.reject(new Error('cannot connect before initialize()'))
    const epoch = this.epoch
    this.clearRetry()
    if (this.status.phase !== 'downloading') this.setStatus({ phase: 'connecting' })
    const run = this.attempt(config).then(
      (connection) => {
        if (this.epoch !== epoch) {
          dispose(connection)
          return
        }
        this.install(connection)
        this.scheduleRefresh()
      },
      (e: unknown) => {
        if (this.epoch === epoch) this.fail(e)
        throw e
      },
    )
    this.initPromise = run
    const clear = (): void => {
      if (this.initPromise === run) this.initPromise = null
    }
    run.then(clear, clear)
    return run
  }

  /** Build a connection for `config` with what the current one can hand over; abortable by cleanup. */
  private attempt(base: EvoSdkConfig): Promise<Connection> {
    const config = { ...base, contractIds: this.preloadIds() }
    const controller = new AbortController()
    this.aborts.add(controller)
    const run = this.connector(config, { outdated: this.outdated }, controller.signal)
    void run.then(
      () => this.aborts.delete(controller),
      () => this.aborts.delete(controller),
    )
    return run
  }

  /**
   * The contract ids a connection preloads: all of them for the first connect; for a refresh
   * only those pages read in the last two refresh periods (the rest load on first use).
   */
  private preloadIds(): string[] {
    if (this.current === null) return [...this.contractIds]
    const cutoff = this.clock.now() - 2 * REFRESH_MS
    return [...this.usedContracts].filter(([, at]) => at >= cutoff).map(([id]) => id)
  }

  /** Platform is unreachable: report it and schedule the next attempt. */
  private fail(cause: unknown): void {
    // Offline explains the failure and the online listener retries: it spends no automatic retry.
    if (!isOffline()) this.failures++
    this.down = true
    noteClockSkew(cause)
    this.setStatus({ phase: 'error', message: messageOf(cause) || 'could not reach Platform', retryAt: null })
    this.scheduleRetry()
  }

  /**
   * The SDK's own code stopped half way ({@link restLost}): no connection can be built on it again, so
   * the reader is told, and the "Try again" button loads the page (`hooks/use-sdk.ts`). Not by itself: what
   * they typed is still there.
   */
  private lose(): void {
    this.clearRetry()
    this.down = true
    this.setStatus(LOST)
  }

  /** Try a failed connect again now (the "Try again" button). */
  retryNow(): void {
    if (this.status.phase !== 'error') return
    this.retryConnect()
    // The live connection cannot read; nothing a write holds on it is worth waiting for.
    this.urgeSwap()
  }

  /** Retry a failed connect: the first connect if there is none, else a refresh. */
  private retryConnect(): void {
    if (restLost()) return
    if (this.current === null) void this.connectFirst().catch(() => undefined)
    else void this.refresh()
  }

  /** A retry the user's own action earned once the automatic ones ran out (else the next one). */
  private retryOnceMore(): void {
    if (this.status.phase === 'error' && this.status.stopped === true) this.retryConnect()
    else this.scheduleRetry()
  }

  private scheduleRetry(): void {
    this.clearRetry()
    if (this.status.phase !== 'error') return
    if (this.failures > CONNECT_BACKOFF_MS.length) {
      this.setStatus({ ...this.status, retryAt: null, stopped: true })
      return
    }
    // Offline, a timer would only fail again: the online listener retries when the network is back.
    // A hidden tab waits: the visibilitychange listener schedules the retry when it is shown.
    if (isOffline() || !visible()) {
      this.setStatus({ ...this.status, retryAt: null })
      return
    }
    const wait = CONNECT_BACKOFF_MS[Math.max(this.failures, 1) - 1] ?? 5_000
    this.setStatus({ ...this.status, retryAt: this.clock.now() + wait })
    this.retryTimer = this.clock.setTimeout(() => {
      this.retryTimer = null
      this.retryConnect()
    }, wait)
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) this.clock.clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer !== null) this.clock.clearTimeout(this.refreshTimer)
    this.refreshTimer = this.clock.setTimeout(() => {
      this.refreshTimer = null
      if (visible()) void this.refresh()
      else this.refreshDue = true
    }, REFRESH_MS)
  }

  private install(connection: Connection): void {
    const previous = this.current
    if (previous !== null) this.learn(previous.sdk)
    this.current = connection
    this.installedAt = this.clock.now()
    this.generationNo++
    // Observable without React (the e2e suite waits for a swap to go live on it).
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.dataset['sdkGeneration'] = String(this.generationNo)
    }
    if (this.down) {
      // Back from an outage (a scheduled retry, "Try again", or a refresh that got through).
      this.down = false
      this.failures = 0
      this.clearRetry()
      this.recoveries++
    }
    // The normalizer follows the handle, which never reports below a version already proved.
    followSdkVersion(this.handle)
    // Bound to this connection: a later one installs its own.
    const replaced = (id: string): void => {
      this.outdated.add(id)
    }
    // Counted like any call, so a swap does not free the connection under them.
    setStaleContractHandler((ids, cause, documentVersion) => this.track(connection, () => refreshStaleRead(connection, ids, cause, replaced, documentVersion)))
    // Off the critical path, on every connection (at most once an hour while the versions
    // match): are the seeded contracts still the network's current versions?
    if (this.network !== null) {
      const key = NETWORKS[this.network].key
      // After the version's answer, which this would ask for too.
      const revalidate = (): Promise<void> => revalidateSeeded(connection, key, replaced)
      void this.track(connection, () => connection.versionProved?.then(revalidate) ?? revalidate())
    }
    this.setStatus({ phase: 'ready' })
    if (previous === null) loadRestWhenQuiet()
    else this.retire(previous)
  }

  /**
   * Build a new connection (a fresh quorum-key prefetch) and swap it in once it is connected
   * and warm, and no write needs the old one. Concurrent calls share one attempt. On failure
   * the current connection stays; resolves to whether a new one went live.
   */
  refresh(): Promise<boolean> {
    if (this.refreshing) return this.refreshing
    const config = this.config
    if (config === null || this.current === null || restLost()) return Promise.resolve(false)
    const epoch = this.epoch
    this.refreshDue = false
    const run = this.attempt(config).then(
      async (connection) => {
        // A write can hold the swap back; a connection that waited a whole refresh period
        // has keys as old as the one it would replace, so build a fresh one instead.
        if (!(await this.writesSettled(REFRESH_MS)) || this.epoch !== epoch || this.current === null) {
          dispose(connection)
          return false
        }
        this.install(connection)
        return true
      },
      (e: unknown) => {
        // A retry during an outage that failed again: report it and back off further.
        if (this.epoch === epoch && this.status.phase === 'error') this.fail(e)
        return false
      },
    )
    this.refreshing = run
    void run.then(() => {
      if (this.refreshing !== run) return
      this.refreshing = null
      this.swapUrgent = false
      if (this.epoch === epoch && this.current !== null) this.scheduleRefresh()
    })
    return run
  }

  /**
   * Before a write whose result is proof-checked against the connection's quorum keys by an SDK
   * call that never refreshes them (wasm-sdk `identityCreate`, L-06): build a new connection
   * unless the current one is at most `maxAgeMs` old. Resolves to whether the connection is that
   * fresh; a failed rebuild keeps the current one (the caller checks what landed instead).
   */
  async ensureFresh(maxAgeMs = FRESH_WRITE_MS): Promise<boolean> {
    if (this.current === null) return false
    if (this.clock.now() - this.installedAt <= maxAgeMs) return true
    return this.refresh()
  }

  /** Force a fresh connection (e.g. after a network drop). Preserves the config. */
  async reconnect(): Promise<void> {
    if (!this.config) throw new Error('cannot reconnect before initialize()')
    if (this.current === null) return this.connectFirst()
    if (!(await this.refresh())) throw new Error('could not reconnect to Platform')
  }

  /**
   * Run `write` as a write the connection must not be swapped under (the SDK's per-instance
   * nonce cache, see the module comment). A refresh that completes meanwhile waits. The part of the
   * SDK only writes use is in first (`wasm-rest.ts`).
   */
  async holdForWrite<T>(write: () => Promise<T>): Promise<T> {
    this.runningWrites++
    try {
      await loadRest()
      return await write()
    } finally {
      this.runningWrites--
      this.lastWriteEnd = this.clock.now()
      if (this.runningWrites === 0) this.wakeWriteWaiters()
    }
  }

  /**
   * True once no write runs and the last ended {@link WRITE_SETTLE_MS} ago, or at once when a
   * recovery or "Try again" needs the swap ({@link swapUrgent}); false if that takes longer
   * than `maxWaitMs`.
   */
  private async writesSettled(maxWaitMs: number): Promise<boolean> {
    const deadline = this.clock.now() + maxWaitMs
    for (;;) {
      if (this.swapUrgent) return true
      const now = this.clock.now()
      if (now >= deadline) return false
      const settle = this.runningWrites > 0 ? Infinity : this.lastWriteEnd + WRITE_SETTLE_MS - now
      if (settle <= 0) return true
      await new Promise<void>((r) => {
        this.writeWaiters.push(r)
        this.clock.setTimeout(r, Math.min(settle, deadline - now))
      })
    }
  }

  /**
   * A swap is needed now (a failing connection, or the user asked): the refresh in flight
   * stops waiting on writes. No-op without one, so the flag never outlives its refresh.
   */
  private urgeSwap(): void {
    if (this.refreshing === null) return
    this.swapUrgent = true
    this.wakeWriteWaiters()
  }

  private wakeWriteWaiters(): void {
    const waiters = this.writeWaiters
    this.writeWaiters = []
    waiters.forEach((w) => w())
  }

  /**
   * Run a read; if it failed because its connection went stale (rotated quorum keys, no usable
   * node), reconnect once and run it again on the new connection. A read whose connection was
   * already replaced just runs again; a new reconnect starts at most every
   * {@link RECOVER_GAP_MS}, and reads failing meanwhile share it. A read that still fails on a
   * quorum miss waits for the network's quorum service to catch up ({@link waitForQuorum}).
   */
  async withRecovery<T>(read: (sdk: EvoSDK) => Promise<T>): Promise<T> {
    const used = this.live()
    try {
      return await this.track(used, read)
    } catch (e) {
      if (!isStaleConnectionError(e)) throw e
      if (isQuorumMiss(e)) this.noteQuorumMiss()
      let retried = used
      try {
        if (this.current === used && !(await this.recover(e, used))) throw e
        const now = this.current
        if (now === null || now === used) throw e
        retried = now
        return await this.track(now, read)
      } catch (again) {
        return this.waitForQuorum(read, again, retried)
      }
    }
  }

  /** Platform is unreachable (a failed connect or reconnect), not merely lagging. */
  private unreachable(): boolean {
    return this.status.phase === 'error'
  }

  /**
   * Count a quorum miss towards the rotation it belongs to (a new one after
   * {@link QUORUM_QUIET_MS} without a miss) and return that rotation.
   */
  private noteQuorumMiss(): { readonly start: number; last: number } {
    const now = this.clock.now()
    if (this.rotation === null || now - this.rotation.last >= QUORUM_QUIET_MS) this.rotation = { start: now, last: now }
    else this.rotation.last = now
    return this.rotation
  }

  /**
   * A read failed on a quorum miss even on a new connection: the network rotated a quorum that
   * its quorum service, the connection's only source of keys, does not list yet (#212). Pause by
   * {@link QUORUM_WAITS_MS} (cut short by a new connection going live, and never past
   * {@link QUORUM_BUDGET_MS} from the rotation's first miss), reconnect unless that already
   * happened (a new connection reads the service's list again), and run the read again, until it
   * lands, fails otherwise, or the budget is spent. Meanwhile {@link quorumWaitSince} says so,
   * and the read stays pending rather than failing. A quorum service or network that does not
   * answer is no lag: the reconnect fails, the service moves to its unreachable state, and the
   * read fails at once. Only reads get here (writes run once; the write engine's own nonce and
   * landing checks are reads), so a write is never sent again by it.
   */
  private async waitForQuorum<T>(read: (sdk: EvoSDK) => Promise<T>, cause: unknown, missedOn: Connection): Promise<T> {
    if (!isQuorumMiss(cause) || this.unreachable() || this.current === null) throw cause
    const epoch = this.epoch
    const deadline = this.noteQuorumMiss().start + QUORUM_BUDGET_MS
    let last = cause
    let failed = missedOn
    if (this.quorumWaiters++ === 0) this.quorumWaitStart = this.clock.now()
    this.notify()
    try {
      for (const step of QUORUM_WAITS_MS) {
        const pause = Math.min(step, deadline - this.clock.now())
        if (pause <= 0) break
        await this.pauseUnlessSwapped(pause)
        if (this.epoch !== epoch || this.current === null) break
        if (this.current === failed && !(await this.recover(last, failed)) && this.unreachable()) break
        const used = this.live()
        try {
          const value = await this.track(used, read)
          // The service caught up: the next rotation starts a budget of its own.
          this.rotation = null
          return value
        } catch (e) {
          if (!isQuorumMiss(e)) throw e
          this.noteQuorumMiss()
          last = e
          failed = used
        }
      }
      throw last
    } finally {
      this.quorumWaiters--
      this.notify()
    }
  }

  /** Wait `ms`, or less if a new connection goes live meanwhile (another read's reconnect). */
  private pauseUnlessSwapped(ms: number): Promise<void> {
    const generation = this.generationNo
    return new Promise((resolve) => {
      let timer: unknown = null
      const done = (): void => {
        this.clock.clearTimeout(timer)
        unsubscribe()
        resolve()
      }
      const unsubscribe = this.subscribe(() => {
        if (this.generationNo !== generation) done()
      })
      timer = this.clock.setTimeout(done, ms)
    })
  }

  /** One recovery (the rate-limit wait and the reconnect) that every failing read shares. */
  private recover(cause: unknown, used: Connection): Promise<boolean> {
    if (this.recovering !== null) return this.recovering
    if (this.refreshing !== null) {
      // A routine refresh waiting on a write: this connection is failing, swap when ready.
      this.urgeSwap()
      return this.refreshing
    }
    // During an outage the retry timer owns reconnects: reads failing meanwhile neither
    // reconnect nor push the next retry back.
    if (this.status.phase === 'error') return Promise.resolve(false)
    if (this.clock.now() - this.lastRecoverAt < RECOVER_GAP_MS) return Promise.resolve(false)
    this.lastRecoverAt = this.clock.now()
    const run = (async (): Promise<boolean> => {
      // Rate-limited nodes (budget.ts): reconnecting at once would go straight back to them.
      if (/no available addresses/i.test(messageOf(cause))) {
        const wait = Math.min(dapiBudget.retryAfterMs(), RECOVER_MAX_WAIT_MS)
        if (wait > 0) await new Promise((r) => this.clock.setTimeout(() => r(undefined), wait))
      }
      // Replaced while waiting (a routine refresh went live): the read just runs again.
      if (this.current !== used) return this.current !== null
      const refreshing = this.refresh()
      this.urgeSwap()
      const renewed = await refreshing
      if (!renewed && this.current !== null && this.status.phase === 'ready') {
        // The connection can no longer read and a new one cannot be built: Platform is
        // unreachable. Pages drop to their cached content under the unreachable banner, and
        // the connect is retried with backoff.
        this.fail(cause)
      }
      return renewed
    })()
    this.recovering = run
    void run.then(() => {
      if (this.recovering === run) this.recovering = null
    })
    return run
  }

  /** The connected SDK (a handle that follows reconnects). Throws if not yet initialized. */
  getSdk(): EvoSDK {
    this.live()
    return this.handle
  }

  private live(): Connection {
    if (this.current === null) throw new Error('EvoSDK not initialized — call initialize() first')
    return this.current
  }

  /** Drop the connection and reset state; attempts still running are aborted and dropped. */
  cleanup(): void {
    liveServices.delete(this)
    this.epoch++
    this.aborts.forEach((a) => a.abort())
    this.aborts.clear()
    if (this.current !== null) this.retire(this.current)
    this.current = null
    setStaleContractHandler(null)
    this.network = null
    this.contractIds = []
    this.timeoutMs = undefined
    this.initPromise = null
    this.refreshing = null
    this.swapUrgent = false
    this.recovering = null
    this.rotation = null
    this.failures = 0
    this.down = false
    this.usedContracts.clear()
    this.outdated.clear()
    this.missing = null
    this.confirming = false
    this.presentAt = -Infinity
    this.learnedVersion = undefined
    this.clearRetry()
    if (this.refreshTimer !== null) this.clock.clearTimeout(this.refreshTimer)
    this.refreshTimer = null
    this.setStatus({ phase: 'idle' })
  }

  /**
   * The SDK download reports progress. Only a connect waiting on it shows it (a wallet-only
   * wasm load does not move the service), at most every {@link PROGRESS_INTERVAL_MS}; once
   * every byte is in, the connect shows "Connecting…".
   */
  private onProgress(progress: DownloadProgress): void {
    if (!this.showsProgress()) return
    const done = progress.total > 0 && progress.loaded >= progress.total
    if (done) {
      if (this.progressTimer !== null) this.clock.clearTimeout(this.progressTimer)
      this.progressTimer = null
      this.setStatus({ phase: 'connecting' })
      return
    }
    const now = this.clock.now()
    const show = (): void => {
      this.progressTimer = null
      this.progressAt = this.clock.now()
      if (this.showsProgress()) this.setStatus({ phase: 'downloading', progress: this.latest })
    }
    this.latest = progress
    if (now - this.progressAt >= PROGRESS_INTERVAL_MS) show()
    else if (this.progressTimer === null) this.progressTimer = this.clock.setTimeout(show, this.progressAt + PROGRESS_INTERVAL_MS - now)
  }

  /**
   * Only a connect that is waiting on the download shows its progress. The phase alone says so:
   * the download reports its first progress before `initPromise` is set.
   */
  private showsProgress(): boolean {
    const p = this.status.phase
    return p === 'connecting' || p === 'downloading'
  }

  private setStatus(status: SdkStatus): void {
    // Nothing that was still running when the SDK was lost says otherwise.
    this.status = restLost() ? LOST : status
    this.notify()
  }

  private notify(): void {
    this.listeners.forEach((l) => l())
  }

  /** Free `connection` now if no call is running on it, else when the last one returns. */
  private retire(connection: Connection): void {
    if ((this.inFlight.get(connection) ?? 0) === 0) dispose(connection)
    else this.retired.add(connection)
  }

  /** Run `call` on `connection`, counted so a retired connection is freed only once idle. */
  private track<T>(connection: Connection, call: (sdk: EvoSDK) => T): T {
    this.inFlight.set(connection, (this.inFlight.get(connection) ?? 0) + 1)
    const done = (): void => {
      const left = (this.inFlight.get(connection) ?? 1) - 1
      if (left > 0) {
        this.inFlight.set(connection, left)
        return
      }
      this.inFlight.delete(connection)
      if (this.retired.delete(connection)) dispose(connection)
    }
    let result: T
    try {
      result = call(connection.sdk)
    } catch (e) {
      done()
      throw e
    }
    if (result instanceof Promise) {
      // A device clock off the network's fails every call the same way: noted once for the app
      // shell and the Verification card (QW2-018), and still thrown to the caller.
      void result.then(
        () => {
          done()
          noteClockOk()
        },
        (e: unknown) => {
          done()
          noteClockSkew(e)
        },
      )
    } else done()
    return result
  }

  /** Remember the highest protocol version `sdk` has proved (a new connection may report its floor). */
  private learn(sdk: EvoSDK): number | undefined {
    const v = versionOf(sdk)
    if (v !== undefined && (this.learnedVersion === undefined || v > this.learnedVersion)) this.learnedVersion = v
    return this.learnedVersion
  }

  /** Note the contract a read names (a refresh preloads the recently used ones). */
  private noteContract(id: string | undefined): void {
    if (id !== undefined) this.usedContracts.set(id, this.clock.now())
  }

  /**
   * The handle callers hold. Each property is read from the current connection when it is
   * used; the read methods of the facades go through {@link withRecovery}.
   */
  private makeHandle(): EvoSDK {
    const facades = new Map<string, object>()
    const facade = (name: string): object => {
      let proxy = facades.get(name)
      if (proxy === undefined) {
        proxy = new Proxy(
          {},
          {
            get: (_target, method) => {
              const value = (this.live().sdk as unknown as Facades)[name]?.[method as string]
              if (typeof value !== 'function' || typeof method !== 'string') return value
              const run = (sdk: EvoSDK, args: unknown[]): unknown => (sdk as unknown as Facades)[name]![method]!(...args)
              // A composite query would ask for the same proof again while {@link proveVersion} waits for it.
              const call = (sdk: EvoSDK, args: unknown[]): unknown => {
                const proved = `${name}.${method}` === 'documents.composite' ? this.live().versionProved : undefined
                return proved === undefined ? run(sdk, args) : proved.then(() => run(sdk, args))
              }
              if (!RETRYABLE_READS.has(`${name}.${method}`)) return (...args: unknown[]) => this.track(this.live(), (sdk) => call(sdk, args))
              return (...args: unknown[]) => {
                const contract = name === 'documents' || name === 'contracts' ? contractOf(args) : undefined
                this.noteContract(contract)
                return this.readWithContractRetry((sdk) => call(sdk, args) as Promise<unknown>, contract)
              }
            },
          },
        )
        facades.set(name, proxy)
      }
      return proxy
    }
    return new Proxy({} as EvoSDK, {
      get: (_target, prop) => {
        // Never look like a thenable (the handle is returned from async functions).
        if (prop === 'then' || this.current === null) return undefined
        if (typeof prop === 'string' && FACADE_NAMES.has(prop)) return facade(prop)
        // Never lower than a version a connection proved: a write derives its document id at
        // this version, and Drive refuses an id derived at an older one.
        if (prop === 'version') return () => this.learn(this.live().sdk) ?? this.live().sdk.version()
        const connection = this.current
        const sdk = connection.sdk as unknown as Record<PropertyKey, unknown>
        const value = sdk[prop]
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => this.track(connection, () => (value as AnyFn).apply(sdk, args))
      },
    })
  }
}

async function preload(sdk: EvoSDK, contractIds: readonly string[]): Promise<void> {
  await Promise.all(
    contractIds.map((id) =>
      sdk.contracts.fetch(id).catch(() => {
        // A missing/unreachable contract must not abort the whole warm-up; the caller's
        // first query against it will surface the real error with context.
        return undefined
      }),
    ),
  )
}

/** Once the browser has run what is waiting, without the delay a timer may be given. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = () => {
      port1.close()
      resolve()
    }
    port2.postMessage(null)
  })
}

/**
 * Add the deployment's contract snapshots (`contract-seed.ts`) to the SDK's contract cache,
 * so no page spends a `getDataContract` request on them. `outdated` snapshots (an earlier
 * connection found the network had moved on) and any that fail to decode are skipped:
 * {@link preload} fetches those. The snapshots were serialized at the version the network ran
 * when they were taken (`snapshot-contracts.mjs` reads it from a proved answer), so the network
 * runs at least that one ({@link seedSdkVersion}, {@link learnVersion}).
 */
async function seed(sdk: EvoSDK, snapshots: ContractSnapshots, outdated: ReadonlySet<string>): Promise<Map<string, number>> {
  const seeded = new Map<string, number>()
  const entries = Object.entries(snapshots).filter(([id]) => !outdated.has(id))
  if (entries.length === 0) return seeded
  const { DataContract } = await import('@dashevo/evo-sdk')
  for (const [id, snapshot] of entries) {
    // Each takes a phone a tenth of a second or more: let what was sent meanwhile ({@link proveVersion}) go out.
    await nextTask()
    try {
      const contract = DataContract.fromBase64(snapshot.bytes, false, snapshot.platformVersion)
      if (await sdk.contracts.addKnown(contract)) seeded.set(id, snapshot.version)
    } catch {
      // Fall back to fetching this one.
    }
  }
  return seeded
}

/** wasm-sdk's store of the protocol version it last learned (`protocol_version_store.rs`). */
const SDK_VERSION_KEY_PREFIX = 'dash-sdk.protocol-version.'

/**
 * Start the next SDK for `network` at `floor` at least, before it is built. wasm-sdk seeds a new
 * SDK from its store (`dash-sdk.protocol-version.<network>`, mainnet and testnet only) with
 * auto-detect left on; without a stored value it starts at its built-in floor (rc.8: 13), and a
 * first query the floor does not support (a `timeRange` query below 14) is refused before it is
 * sent. On a link slower than {@link LEARN_VERSION_MS} the warm-up's read cannot teach it in
 * time (#682). The snapshots prove the network runs `floor`, so the store is raised to it;
 * a stored version at or above it is kept, and nothing is ever lowered.
 */
export function seedSdkVersion(network: Network, floor: number): void {
  if ((network !== 'mainnet' && network !== 'testnet') || !Number.isInteger(floor) || floor <= 0) return
  try {
    const key = SDK_VERSION_KEY_PREFIX + network
    const stored = Number((localStorage.getItem(key) ?? '').trim())
    if (Number.isInteger(stored) && stored >= floor) return
    localStorage.setItem(key, String(floor))
  } catch {
    // No storage (blocked site data): learnVersion still teaches the SDK.
  }
}

/** wasm-sdk's store of the contracts it fetched or was given (`contract_store.rs`), by contract id. */
const SDK_CONTRACTS_KEY_PREFIX = 'dash-sdk.contracts.'

/**
 * Take the contracts this page is about to seed (`ids`, {@link seed}) out of wasm-sdk's store
 * before the next SDK is built. `build()` decodes and fully validates every contract stored there
 * on the main thread (about half a second on a desktop for Forge's), only for the seeding to
 * replace each one. The rest of the store (contracts fetched, not bundled) is left as it is, and
 * the seeding stores these again. A store this does not recognize is left alone.
 */
export function unstoreSeeded(network: Network, ids: readonly string[]): void {
  if (network !== 'mainnet' && network !== 'testnet') return
  try {
    const key = SDK_CONTRACTS_KEY_PREFIX + network
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return
    const kept = Object.entries(stored).filter(([id]) => !ids.includes(id))
    if (kept.length === Object.keys(stored).length) return
    if (kept.length === 0) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(Object.fromEntries(kept)))
  } catch {
    // No storage, or not the JSON expected: the SDK loads what it can.
  }
}

/**
 * Ask for one small proved answer (the genesis epoch), the question the SDK asks by itself before its
 * first query of a kind not every node has served forever (a composite, a `timeRange`): only a proved
 * answer of this very SDK tells it the network's version, whatever it was seeded with. Asked as soon as
 * it is connected, it is on its way while the page decodes the bundled contracts. Never rejects: without
 * an answer, the SDK asks again when it needs one.
 */
async function proveVersion(sdk: EvoSDK): Promise<void> {
  try {
    await sdk.epoch.epochsInfo({ startEpoch: 0, count: 1, ascending: true })
  } catch {
    // The reads learn it.
  }
}

/** How long the warm-up waits for {@link learnVersion}'s request before going live without it. */
export const LEARN_VERSION_MS = 5_000

/**
 * Make sure `sdk` knows the network's protocol version before any page queries. A new SDK
 * starts at its built-in floor (rc.8: 13 on testnet) unless wasm-sdk's store in localStorage
 * has a learned one ({@link seedSdkVersion} raises it to the snapshots' version), and learns
 * the real one from the first proved response. With every
 * contract seeded, connecting sends none, so a page's first query is built at the floor, and
 * one the floor does not support (a `timeRange` query below 14) is refused before it is sent.
 * One proved request, only when the SDK is below `floor`, teaches it: the seeded contracts'
 * latest versions, the question {@link revalidateSeeded} asks next, so it is not asked twice
 * (DPNS's, which every network has, when nothing was seeded). A failure, or no answer within
 * {@link LEARN_VERSION_MS}, is left to the reads, which learn the version too: the connect never
 * waits on it longer. Returns the answer, or the read when it is still running then, so the SDK
 * is not freed under it ({@link dispose}).
 */
async function learnVersion(
  sdk: EvoSDK,
  floor: number,
  contractIds: readonly string[],
): Promise<{ readonly latest?: LatestVersions; readonly running?: Promise<unknown> }> {
  if ((versionOf(sdk) ?? 0) >= floor) return {}
  let settled = false
  let latest: LatestVersions | undefined
  const read = sdk.contracts
    .getLatestVersions({ contractIds: [...contractIds] })
    .then((answer) => {
      latest = answer
    })
    .catch(() => undefined)
    .finally(() => {
      settled = true
    })
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    read,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LEARN_VERSION_MS)
    }),
  ])
  clearTimeout(timer)
  // (Wrapped: an async function returning the promise itself would wait for it.)
  if (!settled) return { running: read }
  return latest !== undefined ? { latest } : {}
}

/**
 * Compare the seeded contracts with the network's current versions (one request,
 * `getDataContractsLatestVersions`) and refetch any that moved on, e.g. forge-collab after a
 * contract update. The SDK also refetches on its own once a document carries a newer
 * `$contractVersion`; this catches the update before any such document is read. Runs at
 * most once per {@link SEED_CHECK_MS} per profile while the versions keep matching, and asks
 * nothing when the warm-up already read the versions ({@link learnVersion}).
 *
 * Each refetch is a stale-contract refresh ({@link refreshStale}): the page's first reads run
 * alongside this check, and one that fails on the old contract meanwhile joins the refetch in
 * flight instead of finding the contract no longer seeded and giving up (or fetching it twice).
 */
export async function revalidateSeeded(connection: Connection, deploymentKey: string, replaced: (id: string) => void): Promise<void> {
  const { sdk, seeded } = connection
  if (seeded.size === 0) return
  const versions = JSON.stringify([...seeded].sort())
  if (Date.now() - lastSeedCheck(deploymentKey, versions) < SEED_CHECK_MS) return
  try {
    const latest = connection.latest ?? (await sdk.contracts.getLatestVersions({ contractIds: [...seeded.keys()] }))
    let current = true
    for (const [id, version] of [...seeded]) {
      const now = latest.get(id)?.version
      if (now !== undefined && now !== version) {
        current = false
        await refreshStale(connection, id, 'newerDocument', replaced, now)
      }
    }
    if (current) recordSeedCheck(deploymentKey, versions)
  } catch {
    // A failed check keeps the seeded contracts; the SDK's own staleness check still applies.
  }
}

/** A recent contract refresh for a stale read: when, its outcome, and (once fetched) the version it got. */
interface StaleRefresh {
  readonly at: number
  readonly done: Promise<boolean>
  version?: number
}
/** Each connection's recent contract refreshes for a stale read. */
const staleRefreshes = new WeakMap<Connection, Map<string, StaleRefresh>>()
/** A contract is refreshed for a stale read at most this often; reads in between share it. */
export const STALE_REFRESH_MS = 60_000

/**
 * A read failed against a contract older than the network's ({@link StaleContractCause}): true
 * when the contract was refetched and the read may be retried once. A seeded contract is
 * refreshed ({@link refreshSeeded}) for either cause. One the SDK fetched (or a seeded one
 * already refreshed) is refetched only for a newer document, which proves the network holds a
 * newer version: an in-place update since it was fetched (a tab left open across UPDATE-1).
 * Reads that fail together (a page's parallel panels) share one refresh and all retry, and a
 * contract is refreshed at most once per {@link STALE_REFRESH_MS}, unless the failed read's
 * document (`documentVersion`) is newer than the version that refresh fetched (a second update
 * within the window); a refresh that failed is forgotten, so the next stale read tries again.
 * A seeded contract already at the failed read's document version is left alone.
 */
export function refreshStale(
  connection: Connection,
  id: string,
  cause: StaleContractCause,
  replaced: (id: string) => void,
  documentVersion?: number,
): Promise<boolean> {
  const recent = staleRefreshes.get(connection) ?? new Map<string, StaleRefresh>()
  staleRefreshes.set(connection, recent)
  const held = recent.get(id)
  const outran = documentVersion !== undefined && held?.version !== undefined && documentVersion > held.version
  if (held !== undefined && Date.now() - held.at < STALE_REFRESH_MS && !outran) return held.done
  const seededVersion = connection.seeded.get(id)
  // Not the stale one: a read over several contracts (a composite) names them all.
  if (seededVersion !== undefined && documentVersion !== undefined && seededVersion >= documentVersion) return Promise.resolve(false)
  const seeded = seededVersion !== undefined
  if (!seeded && cause !== 'newerDocument') return Promise.resolve(false)
  const fetched = seeded ? refreshSeeded(connection, id, replaced) : refetchContract(connection.sdk, id)
  const entry: StaleRefresh = { at: Date.now(), done: fetched.then((v) => v !== null) }
  recent.set(id, entry)
  void fetched.then((v) => {
    if (v !== null) entry.version = v
    else if (recent.get(id) === entry) recent.delete(id)
  })
  return entry.done
}

/** Each connection's latest-version lookups in flight, by contract set: reads that fail together share one. */
const latestLookups = new WeakMap<Connection, Map<string, Promise<Map<string, { version?: number } | undefined>>>>()

/**
 * A read of `ids` failed against a contract older than the network's: true when one was
 * refreshed and the read may be retried once. One contract goes to {@link refreshStale}, at no
 * request beyond the refetch. Several (a composite) are placed with one
 * `getDataContractsLatestVersions` request, as the error does not say which is stale and the
 * versions of different contracts do not compare: each is refreshed only when the network's
 * version is past the one held (seeded, or fetched by a recent refresh) and, for a newer
 * document, at least that document's version. One held at no known version (fetched by the
 * SDK) is refreshed only for a newer document. One refreshed within {@link STALE_REFRESH_MS}
 * (by another read, or the seeded-version check) is joined, and refetched only when the network
 * has moved past the version that refresh fetched.
 */
export async function refreshStaleRead(
  connection: Connection,
  ids: readonly string[],
  cause: StaleContractCause,
  replaced: (id: string) => void,
  documentVersion?: number,
): Promise<boolean> {
  const [only] = ids
  if (only === undefined) return false
  if (ids.length === 1) return refreshStale(connection, only, cause, replaced, documentVersion)
  let latest: Map<string, { version?: number } | undefined>
  try {
    const lookups = latestLookups.get(connection) ?? new Map<string, Promise<Map<string, { version?: number } | undefined>>>()
    latestLookups.set(connection, lookups)
    latest = await shareInFlight(lookups, [...ids].sort().join(','), () => connection.sdk.contracts.getLatestVersions({ contractIds: [...ids] }))
  } catch {
    return false
  }
  const recent = staleRefreshes.get(connection)
  const moved = ids.filter((id) => {
    const now = latest.get(id)?.version
    if (now === undefined || (cause === 'newerDocument' && documentVersion !== undefined && now < documentVersion)) return false
    const refresh = recent?.get(id)
    // Refreshed lately (or being refreshed), maybe after this read was sent: join that refresh,
    // which refetches only when the network has moved past it.
    if (refresh !== undefined && Date.now() - refresh.at < STALE_REFRESH_MS) return true
    const held = connection.seeded.get(id) ?? refresh?.version
    return held !== undefined ? now > held : cause === 'newerDocument'
  })
  const refreshed = await Promise.all(moved.map((id) => refreshStale(connection, id, 'newerDocument', replaced, latest.get(id)?.version)))
  return refreshed.includes(true)
}

/** Drop contract `id` from the SDK's cache and fetch the current one: its version, or null when not found. */
async function refetchContract(sdk: EvoSDK, id: string): Promise<number | null> {
  try {
    const { Identifier } = await import('@dashevo/evo-sdk')
    sdk.wasm.removeCachedContract(Identifier.fromBase58(id))
    const contract = await sdk.contracts.fetch(id)
    if (contract === undefined || contract === null) return null
    const version = Number((contract as { version?: unknown }).version)
    return Number.isFinite(version) ? version : 0
  } catch {
    return null
  }
}

/**
 * Drop a seeded contract from the connection's cache and fetch the current one: its version
 * when it was seeded and was refetched (the caller may retry its read once), else null. Used
 * when the versions differ, and when a read against the seeded contract finds it stale
 * ({@link refreshStale}). A refetch that failed leaves it seeded, so the next stale read of
 * either cause tries again.
 */
async function refreshSeeded(connection: Connection, id: string, replaced: (id: string) => void): Promise<number | null> {
  const { sdk, seeded } = connection
  const seededVersion = seeded.get(id)
  if (seededVersion === undefined || !seeded.delete(id)) return null
  replaced(id)
  const version = await refetchContract(sdk, id)
  if (version === null) seeded.set(id, seededVersion)
  return version
}

/** Reject with `what` timed out after `ms`, aborting `controller` so the work stops spending requests. */
export function withTimeout<T>(work: Promise<T>, ms: number, what: string, controller: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error(`${what} timed out after ${Math.round(ms / 1000)} s`))
    }, ms)
  })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

let watchingNodeFaults = false
/** The nodes the page's SDK was last given, by URL origin. */
let pageNodeSet = new Set<string>()
/** The live services, refreshed when a node of theirs leaves the kept set. */
const liveServices = new Set<{ refresh(): Promise<boolean> }>()

/**
 * The addresses the SDK of `network` reads from on this page: in a browser a few kept nodes
 * (`node-set.ts`), the only ones the request gate then fails over to, connected to at once.
 * A node that keeps failing leaves the kept set, and a connection reading from it is replaced
 * (`refresh`), so hung nodes hold a reader no longer than the faults take. Elsewhere (the live
 * tests) the whole recorded list.
 */
function pageNodes(network: Network): Promise<readonly string[]> {
  const config = NETWORKS[network]
  if (typeof window === 'undefined') return Promise.resolve(dapiReadAddresses(config))
  if (!watchingNodeFaults) {
    watchingNodeFaults = true
    dapiBudget.onNodeFault((node) => {
      if (!noteNodeFault(node) || !pageNodeSet.has(originOf(node) ?? node)) return
      for (const service of liveServices) void service.refresh()
    })
  }
  return readNodeSet(config).then((nodes) => {
    pageNodeSet = new Set(nodes.map((n) => originOf(n) ?? n))
    setDapiNodes(nodes)
    preconnectNodes(nodes)
    return nodes
  })
}

/** Build, connect and warm a trusted connection for `config`. */
async function connectTrusted(config: EvoSdkConfig, carry: Carry, signal: AbortSignal): Promise<Connection> {
  // Every DAPI request this page makes goes through the shared request budget (`budget.ts`).
  installDapiFetchGate(dapiReadAddresses(NETWORKS[config.network]))
  // Quorum key requests get a longer deadline than wasm-sdk's ~5 s, and kept keys when they fail.
  installQuorumFetch(() => quorumEndpoint(NETWORKS[config.network]))
  // The few nodes this browser reads from (`node-set.ts`), picked while the wasm downloads.
  const nodes = pageNodes(config.network)
  // In a browser, start the wasm download (a separate asset with its own stall timer,
  // wasm-fetch.ts) next to the SDK's JS chunk rather than after it. Both load on first data
  // need, never in the first-paint bundle. Elsewhere (Node, the live tests) the SDK's own
  // loader brings its wasm.
  if (typeof window !== 'undefined') compileWasm().catch(() => undefined)
  const evo = await import('@dashevo/evo-sdk')
  // In the browser build this is `wasm-shim.ts` (the prefetched module); in Node, evo-sdk's own.
  await evo.ensureInitialized()
  // A slow link may take minutes over the download; the connect itself gets a deadline, so a
  // hung quorum service fails (and is retried) instead of spinning forever. The deadline and
  // a cleanup both abort it, so an abandoned connect stops spending DAPI requests.
  const controller = new AbortController()
  if (signal.aborted) controller.abort()
  else signal.addEventListener('abort', () => controller.abort(), { once: true })
  const work = connectAndWarm(evo.EvoSDK, config, carry, controller.signal, nodes)
  // A connect that finishes after its deadline fired (or after a cleanup) has no taker.
  void work.then((c) => controller.signal.aborted && dispose(c), () => undefined)
  return withTimeout(work, CONNECT_TIMEOUT_MS, 'Connecting to Platform', controller).catch((e: unknown) => {
    // A connect that failed (not one a cleanup abandoned) drops the kept nodes: whatever retries
    // reads from others, so no set of hung nodes can hold a reader for the day it is kept.
    // Not when the quorum service failed: the nodes were never asked.
    if (!signal.aborted && typeof window !== 'undefined' && !isQuorumServiceError(e)) dropNodeSet(NETWORKS[config.network])
    throw e
  })
}

/** Throw if the connect was abandoned during the last step, freeing the SDK it built. */
function step(signal: AbortSignal, sdk: EvoSDK | null, versionProved?: Promise<unknown>): void {
  if (!signal.aborted) return
  if (sdk !== null) dispose({ sdk, seeded: new Map(), versionProved })
  throw new Error('the connect was abandoned')
}

async function connectAndWarm(
  EvoSDKClass: typeof import('@dashevo/evo-sdk').EvoSDK,
  config: EvoSdkConfig,
  carry: Carry,
  signal: AbortSignal,
  nodes: Promise<readonly string[]> = Promise.resolve(dapiReadAddresses(NETWORKS[config.network])),
): Promise<Connection> {
  const snapshots: ContractSnapshots = await loadContractSnapshots(NETWORKS[config.network].key).catch(() => ({}))
  const floor = Math.max(0, ...Object.values(snapshots).map((s) => s.platformVersion))
  seedSdkVersion(config.network, floor)
  unstoreSeeded(config.network, Object.keys(snapshots).filter((id) => !carry.outdated.has(id)))
  step(signal, null)
  // `banFailedAddress: false`: a failed attempt only drops the node from the SDK's sticky
  // rotation and the next attempt goes to another node (rs-dapi-client
  // `update_address_ban_status`); nothing is banned, so a burst of refusals can no longer
  // leave the SDK with "no available addresses" (D-102, D-902). The trade-off: the SDK no
  // longer keeps a node that is really down out for minutes. The gate does that instead, for
  // `DOWN_MS`, from network errors, HTTP 5xx and gRPC `Unavailable`. It also turns off the
  // SDK's DPNS-registration owner failover, which this app does not use (it registers no names).
  //
  // No `version` option: evo-sdk passes it to `withVersion`, which PINS the version and turns
  // auto-detect off (rs-sdk `SdkBuilder::with_version`). wasm-sdk seeds the learned version on
  // its own (`protocol_version_store`), and the service's handle never reports lower.
  // rc.4's trusted factory signatures accept only ConnectionOptions. The constructor's
  // EvoSDKOptions supports addresses AND trusted: true: connect() uses withAddresses then
  // withTrustedContext, retaining quorum verification while replacing the bootstrap list.
  // Mainnet's recorded endpoints are a quorum-key second source, not read endpoints. In a
  // browser the SDK reads from a few kept nodes (`node-set.ts`); empty: its own discovery.
  const addresses = await nodes
  step(signal, null)
  const options = {
    settings: { timeoutMs: config.timeoutMs ?? 8000, banFailedAddress: false },
    ...(addresses.length > 0 ? { addresses: [...addresses] } : {}),
  }
  let sdk: EvoSDK
  // A quorum service the reader chose in Settings (`lib/quorum-url.ts`), in place of the
  // network's. evo-sdk takes it on every network (`prefetch{Mainnet,Testnet,Devnet}WithUrl`).
  const chosen = userQuorumUrl(NETWORKS[config.network].key)
  if (config.network === 'devnet') {
    // A named devnet: trusted quorum keys from `quorums.<name>.networks.dash.org` (or the
    // deployment file's quorumBaseUrl); DAPI from the configured list, else discovered by
    // the trusted context.
    const devnet = NETWORKS.devnet
    if (devnet.devnetName === null) {
      throw new Error('devnet selected without NEXT_PUBLIC_DEVNET_NAME')
    }
    const quorumUrl = chosen ?? devnet.quorumBaseUrl
    sdk = new EvoSDKClass({
      ...options,
      network: 'devnet',
      trusted: true,
      devnetName: devnet.devnetName,
      ...(quorumUrl !== null ? { quorumUrl } : {}),
    })
  } else {
    sdk = new EvoSDKClass({ ...options, network: config.network, trusted: true, ...(chosen !== null ? { quorumUrl: chosen } : {}) })
  }
  await sdk.connect()
  step(signal, sdk)
  const versionProved = proveVersion(sdk)
  // Seed the bundled contracts, then preload what is still missing, BEFORE the connection goes
  // live so callers never see an unwarmed SDK.
  const seeded = await seed(sdk, snapshots, carry.outdated)
  step(signal, sdk, versionProved)
  await preload(sdk, config.contractIds.filter((id) => !seeded.has(id)))
  step(signal, sdk, versionProved)
  const ids = seeded.size > 0 ? [...seeded.keys()] : [NETWORKS[config.network].dpnsContractId]
  const { latest, running } = await learnVersion(sdk, floor, ids)
  const connection: Connection = { sdk, seeded, versionProved, ...(running !== undefined ? { warming: running } : {}), ...(latest !== undefined ? { latest } : {}) }
  if (signal.aborted) {
    dispose(connection)
    throw new Error('the connect was abandoned')
  }
  return connection
}

/** The process-wide evo-sdk service singleton. */
export const evoSdkService = new EvoSdkService()
// Every serialized write (documents, identity key updates) holds the connection.
setWriteHold((write) => evoSdkService.holdForWrite(write))

/** The contracts every connection preloads: DPNS, Forge's contracts, then `extra` (deduplicated). */
export function preloadContractIds(network: Network, extra: readonly string[] = []): string[] {
  const { dpnsContractId, v2 } = NETWORKS[network]
  const ids = [dpnsContractId, ...(v2 ? forgeContractIds(v2) : []), ...extra]
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))]
}

/**
 * The connected SDK for `network`, connecting first if needed (the DPNS and forge-v2
 * contracts preloaded). Flows that start before any page has connected (sign-in) use this.
 */
export async function ensureSdk(network: Network): Promise<EvoSDK> {
  await evoSdkService.initialize({ network, contractIds: preloadContractIds(network), timeoutMs: 15000 })
  return evoSdkService.getSdk()
}
