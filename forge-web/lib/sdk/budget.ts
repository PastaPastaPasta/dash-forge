/**
 * The DAPI request budget: a token bucket per DAPI node, shared by every tab of this browser
 * profile, plus the rate-limit and down-node holds that steer requests to other nodes.
 *
 * Why per node. Each masternode's gateway (Envoy with its own ratelimit service, dashmate
 * `platform/gateway/rate_limiter`) counts requests per client IP in fixed 60 s windows: 150
 * per window on moutai (`ratelimit-limit: 150`). The count is kept per node: two nodes answer
 * the same client with different `ratelimit-remaining` in the same second.
 *
 * The bucket (GCRA form): {@link BURST} requests at once, then one per {@link INTERVAL_MS}.
 * No 60 s window holds more than `BURST + 60 s / INTERVAL_MS` = 120 requests to one node, well
 * under the 150 the gateway allows, leaving room for a `dg` command or a runner on the same IP.
 *
 * How a request is routed ({@link gatedFetch}):
 *  - The node is free: take a token and send.
 *  - The node is held or its bucket is empty for at most {@link SHORT_WAIT_MS}: wait, then send.
 *  - Longer, and another node is free: answer at once with a synthetic refusal (gRPC
 *    `ResourceExhausted`, or `Unavailable` for a down node). The SDK runs with
 *    `banFailedAddress: false`, so it only drops that node from its rotation and sends the
 *    request to the next one. The wasm transport has no client timeout, so waiting here would
 *    stall the SDK attempt for as long as the hold lasts.
 *  - Longer, but the IP looks busy everywhere ({@link FAILOVER_MAX_HELD} nodes held, e.g. a
 *    `dg` import runs next to the tab), or {@link FAILOVER_BURST} fail-overs were handed out
 *    in the last {@link FAILOVER_WINDOW_MS}, or no other node is known: wait for this node,
 *    within {@link CALL_DEADLINE_MS}. The "Platform is busy — waiting Ns" status shows that.
 *    The fail-over budget matters because every refusal handed back costs the SDK one of its
 *    few attempts (measured live: a read gives up after 4 refused attempts); spending them all
 *    ends the read with an error. A good reply does not restore it: other reads answer while
 *    one read is still spending its attempts. Two fail-overs a minute are enough, because the
 *    SDK takes a refused node out of its rotation and does not pick it again soon.
 *
 * A reply is a rate limit only when it is the gateway's over-limit reply: gRPC
 * `ResourceExhausted` with `ratelimit-remaining: 0` or `grpc-message: rate limited` (dashmate
 * envoy `local_reply_config`), or an HTTP 429, carrying `ratelimit-reset`. Envoy puts the
 * `ratelimit-*` headers on every reply, and `ResourceExhausted` also means a Drive size limit,
 * a full mempool or too many pending waits; none of those is a rate limit. The node is held
 * until the reset (plus jitter); a reset of {@link SHORT_RETRY_RESET_MS} or less is waited out
 * and retried on the same node, a longer one fails over.
 *
 * A node the browser could not reach (a network error, HTTP 5xx, gRPC `Unavailable`) is kept
 * out of rotation for {@link DOWN_MS}. With banning off this is the only down-node tracking.
 *
 * Takes and rate-limit holds are broadcast on a `BroadcastChannel` and mirrored to
 * `localStorage`, so every tab and a reloaded page share one budget.
 *
 * API for P-2, P-3 and the rest (keep it small):
 *  - {@link installDapiFetchGate}: route every DAPI gRPC-web `fetch` of the page through the
 *    budget. Idempotent. The app calls it at start (`providers.tsx`, `service.ts`).
 *  - {@link dapiBudget}: `status()` / `subscribe(fn)` report what is waiting, until when and
 *    why; `hold(node, untilMs)` holds a node, for a caller that learns of a limit elsewhere;
 *    `retryAfterMs()` says how long until most nodes are free again (for reconnect logic).
 *
 * Never wrap SDK calls in a budget wait of your own: the SDK retries internally and each
 * attempt already passes the gate. Issue the reads; the gate paces them.
 */

/** Requests one node may take at once. */
export const BURST = 60
/** Sustained pace per node after the burst: one request per second. */
export const INTERVAL_MS = 1000
/** A wait up to this long is sat out on the chosen node; a longer one fails over. */
export const SHORT_WAIT_MS = 2000
/** A rate limit that resets within this is retried on the same node. */
export const SHORT_RETRY_RESET_MS = 1000
/** With this many nodes held, the IP is busy everywhere: wait instead of failing over. */
export const FAILOVER_MAX_HELD = 3
/** At most this many fail-overs per {@link FAILOVER_WINDOW_MS}; then wait instead. */
export const FAILOVER_BURST = 2
export const FAILOVER_WINDOW_MS = 60_000
/** The longest one gated call waits in total before it answers with a refusal. */
export const CALL_DEADLINE_MS = 70_000
/** Stop sending to a node when its gateway reports this few requests left in the window. */
export const LOW_WATER = 5
/** Random extra hold after a reset, so tabs do not all come back in the same instant. */
export const RESET_JITTER_MS = 1000
/** Random extra wait per waiter, so held requests do not all go out at once. */
export const WAITER_JITTER_MS = 250
/** How long an unreachable node stays out of rotation. */
export const DOWN_MS = 15_000
/** A request held this long and then given up on by its caller counts against the node. */
export const STALL_MS = 5_000
/**
 * A document read not answering within this long is also sent to another free node, and the
 * first good answer is used (L-15). On mainnet (797 reads, 2026-12-12) a read answers in 89 ms at
 * the median, 450 ms at p90 and 740 ms at p95, and 2.5% take over a second (up to 3 s), so most
 * bursts of 25 reads have one: the whole burst, and every read waiting on it, waits for that one.
 * The SDK only retries elsewhere after its own 15 s timeout. Every answer is proof-checked by the
 * SDK, so which node served it does not matter.
 */
export const HEDGE_AFTER_MS = 1000
/** Hedges in flight at once, so a slow network cannot double the load. */
export const HEDGE_MAX_IN_FLIGHT = 2
/** Hedges as a share of this tab's gated requests over {@link FAILOVER_WINDOW_MS}, beyond {@link HEDGE_FLOOR}. */
export const HEDGE_SHARE = 0.1
/**
 * Hedges a window allows whatever the share: a cold page makes its first reads before the share
 * has anything to go on, and those are the ones a slow node holds up (L-15).
 */
export const HEDGE_FLOOR = 3
/**
 * Once the node's own reply came back unusable (a rate limit, an unavailable node) while the
 * hedge is still out, how long the hedge gets before that reply is passed on, so the SDK's
 * fail-over is not held up by a hedge that is slow too.
 */
export const HEDGE_GRACE_MS = 500
/**
 * A Platform read (`Platform/get…`) with no reply from its node after this long is cut off and
 * answered with a refusal, so the SDK sends its next attempt to another node. The wasm transport
 * puts no deadline of its own on an attempt (rs-dapi-client bounds attempts with
 * `tokio::time::timeout` off wasm only), so a node that takes the request and never answers held
 * the read, and the page, forever once the hedge budget was spent: seen live on mainnet
 * (2026-12-12), two repo pages went quiet 2.4 s in and never rendered. On mainnet a read answers
 * in 89 ms at the median and none of 797 took over 3 s.
 */
export const READ_ANSWER_MS = 6000
/**
 * The {@link READ_ANSWER_MS} cutoff applies only while this tab has had a reply this fast within
 * {@link FAILOVER_WINDOW_MS}: on a link where every request takes seconds (a slow mobile link, a
 * cold TLS handshake on each node), a quiet node is the link, not the node, and only the
 * `grpc-timeout` bound below applies.
 */
export const FAST_REPLY_MS = 1500
/**
 * Every DAPI request is also cut off this long after the `grpc-timeout` the SDK sent with it
 * (15 s for page reads, minutes for a stream), body included: the bound native rs-dapi-client
 * puts on each attempt, which the node itself only applies until its reply starts.
 */
export const DEADLINE_GRACE_MS = 2000

/** The gateway's window: no reset is longer. */
const MAX_RESET_MS = 60_000
/** No hold reaches further ahead than the longest reset plus its jitter. */
const MAX_HOLD_AHEAD_MS = MAX_RESET_MS + RESET_JITTER_MS
/** Burst tolerance of the GCRA bucket: `BURST - 1` intervals. */
const TOLERANCE_MS = (BURST - 1) * INTERVAL_MS
/** No bucket queues more than a window beyond its burst. */
const MAX_TAT_AHEAD_MS = TOLERANCE_MS + MAX_RESET_MS

const STORAGE_KEY = 'forge.dapiBudget.v1'
const CHANNEL_NAME = 'forge-dapi-budget'

/** What is waiting on the budget right now. */
export interface BudgetStatus {
  /** Epoch ms when the longest current wait ends, or null when nothing waits. */
  readonly waitingUntil: number | null
  /** `rate-limit`: nodes asked us to wait. `pacing`: our own bucket is empty. */
  readonly cause: 'rate-limit' | 'pacing' | null
}

export const IDLE: BudgetStatus = { waitingUntil: null, cause: null }

/** The budget as the rest of the app uses it. */
export interface DapiBudget {
  /** Send nothing to `node` (a URL origin) before `untilMs`, in every tab of the profile. */
  hold(node: string, untilMs: number): void
  /** What is waiting now; the same object until it changes. */
  status(): BudgetStatus
  /** Call `listener` whenever {@link status} changes. Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void
  /**
   * How long until at least half of the known nodes are free of rate-limit holds; 0 when they
   * already are. For callers that would otherwise hit busy nodes again (e.g. a reconnect after
   * "no available addresses": wait this long first).
   */
  retryAfterMs(): number
  /**
   * Call `listener` with each node (a URL origin) found down, or that kept a request until the
   * caller gave up on it ({@link STALL_MS}). Returns the unsubscribe function.
   */
  onNodeFault(listener: (node: string) => void): () => void
}

/** One node's state: GCRA theoretical arrival time, rate-limit hold, and down-until. */
interface NodeState {
  tat: number
  holdUntil: number
  downUntil: number
}

type BudgetMessage =
  | { readonly t: 'take'; readonly node: string; readonly at: number }
  | { readonly t: 'hold'; readonly node: string; readonly until: number }

/** The part of `BroadcastChannel` the budget uses (tests pass a fake). */
export interface BudgetChannel {
  postMessage(message: BudgetMessage): void
  addEventListener(type: 'message', listener: (event: { data: BudgetMessage }) => void): void
}

/** The part of `Storage` the budget uses. */
export interface BudgetStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface BudgetOptions {
  readonly channel?: BudgetChannel
  readonly storage?: BudgetStorage
}

/** How long to wait before a request may go to a node, and why. */
interface Wait {
  readonly ms: number
  readonly cause: 'rate-limit' | 'pacing'
}

function finite(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n)
}

/** A sleep that rejects with the signal's reason when it aborts. */
function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const reason = (): unknown => signal?.reason ?? new DOMException('cancelled', 'AbortError')
    if (signal?.aborted) {
      reject(reason())
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(reason())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class RequestBudget implements DapiBudget {
  private readonly nodes = new Map<string, NodeState>()
  private readonly known = new Set<string>()
  /** The nodes {@link setNodes} named: only they are fail-over targets (a hedge may go anywhere). */
  private pinned: Set<string> | null = null
  private readonly waits = new Map<symbol, { until: number; cause: 'rate-limit' | 'pacing' }>()
  private readonly listeners = new Set<() => void>()
  private readonly faultListeners = new Set<(node: string) => void>()
  /** When this tab handed out fail-overs (refusals the caller retries elsewhere). */
  private failovers: number[] = []
  private current: BudgetStatus = IDLE
  private readonly channel: BudgetChannel | undefined
  private readonly storage: BudgetStorage | undefined

  constructor(options: BudgetOptions = {}) {
    this.channel = options.channel
    this.storage = options.storage
    this.restore()
    this.channel?.addEventListener('message', (event) => this.apply(event.data))
  }

  hold(node: string, untilMs: number): void {
    if (!this.holdLocal(node, untilMs)) return
    this.persist()
    this.publish({ t: 'hold', node, until: this.state(node).holdUntil })
  }

  readonly status = (): BudgetStatus => this.current

  readonly retryAfterMs = (now = Date.now()): number => {
    const holds = [...new Set([...this.known, ...this.nodes.keys()])]
      .map((node) => Math.max(0, this.state(node, now).holdUntil - now))
      .sort((a, b) => a - b)
    if (holds.length === 0) return 0
    return holds[Math.floor((holds.length - 1) / 2)] ?? 0
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  readonly onNodeFault = (listener: (node: string) => void): (() => void) => {
    this.faultListeners.add(listener)
    return () => {
      this.faultListeners.delete(listener)
    }
  }

  // ---- internal: used by the gate and the tests, not by app code -------------------------

  /** @internal The DAPI nodes of the network, so a node without traffic yet counts as free. */
  addNodes(nodes: readonly string[]): void {
    for (const node of nodes) this.known.add(node)
  }

  /** @internal How long before a request may go to `node`; 0 when it may go now. */
  waitFor(node: string, now = Date.now()): Wait {
    const state = this.state(node, now)
    const held = state.holdUntil - now
    const paced = state.tat - TOLERANCE_MS - now
    return { ms: Math.max(0, held, paced), cause: held >= paced ? 'rate-limit' : 'pacing' }
  }

  /** @internal Whether `node` failed to answer recently. */
  isDown(node: string, now = Date.now()): boolean {
    return this.state(node, now).downUntil > now
  }

  /** @internal Keep `node` out of rotation until `untilMs` (this tab only). */
  markDown(node: string, untilMs: number): void {
    const state = this.state(node)
    state.downUntil = Math.max(state.downUntil, Math.min(untilMs, Date.now() + DOWN_MS))
    this.noteFault(node)
  }

  /** @internal Tell the fault listeners `node` failed a request (down, or stalled until abandoned). */
  noteFault(node: string): void {
    for (const listener of this.faultListeners) {
      try {
        listener(node)
      } catch {
        // A listener's failure is its own.
      }
    }
  }

  /**
   * @internal The nodes the page's SDK reads from (`setDapiNodes`): once set, a fail-over goes to
   * one of them only (the SDK can retry on no other). Empty: no longer pinned.
   */
  setNodes(nodes: readonly string[]): void {
    this.pinned = nodes.length > 0 ? new Set(nodes) : null
    for (const node of nodes) this.known.add(node)
  }

  /** The nodes a request may fail over to. */
  private candidates(): Set<string> {
    return this.pinned ?? new Set([...this.known, ...this.nodes.keys()])
  }

  /**
   * @internal Whether a request that cannot go to `node` soon should go to another node: some
   * other node is free (up, and within {@link SHORT_WAIT_MS}), fewer than
   * {@link FAILOVER_MAX_HELD} nodes are rate-limited, and the fail-over budget is not spent.
   */
  shouldFailOver(node: string, now = Date.now()): boolean {
    this.failovers = this.failovers.filter((t) => t > now - FAILOVER_WINDOW_MS && t <= now)
    // The budget guards the SDK's few attempts against refusals sent while it would pick from a
    // large list. Pinned to the page's few nodes, it takes them in turn, so a read spends at most
    // one refusal per held node before a free one answers: no budget then.
    if (this.pinned === null && this.failovers.length >= FAILOVER_BURST) return false
    let held = 0
    let free = false
    for (const other of this.candidates()) {
      const state = this.state(other, now)
      if (state.holdUntil > now) held++
      if (other !== node && state.downUntil <= now && this.waitFor(other, now).ms <= SHORT_WAIT_MS) free = true
    }
    return free && held < FAILOVER_MAX_HELD
  }

  /** @internal A node other than `node` that is up and may take a request now (random among them), or null. */
  freeNode(node: string, now = Date.now()): string | null {
    const free = [...new Set([...this.known, ...this.nodes.keys()])].filter(
      (other) => other !== node && this.state(other, now).downUntil <= now && this.waitFor(other, now).ms === 0,
    )
    return free[Math.floor(Math.random() * free.length)] ?? null
  }

  /** When this tab sent gated requests, and hedges, in the last {@link FAILOVER_WINDOW_MS}. */
  private sent: number[] = []
  private hedges: number[] = []
  private hedgesInFlight = 0

  /** @internal Count one gated request sent (the base of the hedge share). */
  noteSent(now = Date.now()): void {
    this.sent.push(now)
    // Kept to the window here too, so a tab that reads a lot but never hedges stays bounded.
    if (this.sent.length > 64 && (this.sent[0] as number) <= now - FAILOVER_WINDOW_MS) this.trimHedgeWindow(now)
  }

  private trimHedgeWindow(now: number): void {
    const since = now - FAILOVER_WINDOW_MS
    this.sent = this.sent.filter((t) => t > since && t <= now)
    this.hedges = this.hedges.filter((t) => t > since && t <= now)
  }

  /**
   * @internal A node to hedge a slow read to, taking one hedge from the budget, or null: at most
   * {@link HEDGE_MAX_IN_FLIGHT} at once; per window, {@link HEDGE_FLOOR} or {@link HEDGE_SHARE} of
   * the requests sent, whichever is more; and none while {@link FAILOVER_MAX_HELD} or more nodes
   * are held or down (a busy or failing network is not helped by more requests). Pair with
   * {@link hedgeDone}.
   */
  startHedge(node: string, now = Date.now()): string | null {
    this.trimHedgeWindow(now)
    if (this.hedgesInFlight >= HEDGE_MAX_IN_FLIGHT) return null
    if (this.hedges.length >= Math.max(HEDGE_FLOOR, Math.floor(this.sent.length * HEDGE_SHARE))) return null
    let impaired = 0
    for (const n of new Set([...this.known, ...this.nodes.keys()])) {
      const state = this.state(n, now)
      if (state.holdUntil > now || state.downUntil > now) impaired++
    }
    if (impaired >= FAILOVER_MAX_HELD) return null
    const other = this.freeNode(node, now)
    if (other === null) return null
    this.hedges.push(now)
    this.hedgesInFlight++
    this.take(other, now)
    return other
  }

  /** When this tab last had a reply within {@link FAST_REPLY_MS} of sending. */
  private fastAt = -Infinity

  /** @internal A reply came `latencyMs` after its request was sent. */
  noteReply(latencyMs: number, now = Date.now()): void {
    if (latencyMs <= FAST_REPLY_MS) this.fastAt = now
  }

  /** @internal Whether this tab's link has proven fast lately ({@link FAST_REPLY_MS}). */
  linkFast(now = Date.now()): boolean {
    return now - this.fastAt <= FAILOVER_WINDOW_MS
  }

  /** @internal A hedge from {@link startHedge} settled. */
  hedgeDone(): void {
    this.hedgesInFlight = Math.max(0, this.hedgesInFlight - 1)
  }

  /** @internal Record a fail-over handed to the caller. */
  failedOver(now = Date.now()): void {
    this.failovers.push(now)
  }

  /** @internal Take `node`'s token for a request sent at `at`. */
  take(node: string, at = Date.now()): void {
    this.takeLocal(node, at)
    this.persist()
    this.publish({ t: 'take', node, at })
  }

  /** @internal Wait until `until` (plus per-waiter jitter), reported in {@link status}. */
  async wait(until: number, cause: 'rate-limit' | 'pacing', signal?: AbortSignal | null): Promise<void> {
    const key = Symbol('wait')
    this.waits.set(key, { until, cause })
    this.refresh()
    try {
      const ms = Math.min(Math.max(0, until - Date.now()), MAX_HOLD_AHEAD_MS)
      await sleep(ms + Math.floor(Math.random() * WAITER_JITTER_MS), signal)
    } finally {
      this.waits.delete(key)
      this.refresh()
    }
  }

  /** A node's state, with anything further ahead than a clock jump could explain cut back. */
  private state(node: string, now = Date.now()): NodeState {
    let state = this.nodes.get(node)
    if (state === undefined) {
      state = { tat: 0, holdUntil: 0, downUntil: 0 }
      this.nodes.set(node, state)
    }
    state.tat = Math.min(state.tat, now + MAX_TAT_AHEAD_MS)
    state.holdUntil = Math.min(state.holdUntil, now + MAX_HOLD_AHEAD_MS)
    state.downUntil = Math.min(state.downUntil, now + DOWN_MS)
    return state
  }

  private takeLocal(node: string, at: number): void {
    if (!finite(at)) return
    const now = Date.now()
    const state = this.state(node, now)
    state.tat = Math.min(Math.max(state.tat, Math.min(at, now)) + INTERVAL_MS, now + MAX_TAT_AHEAD_MS)
  }

  /** Extend the node's hold to `until` (clamped); false when it already lasts that long. */
  private holdLocal(node: string, until: number): boolean {
    if (!finite(until)) return false
    const now = Date.now()
    const state = this.state(node, now)
    const clamped = Math.min(until, now + MAX_HOLD_AHEAD_MS)
    if (clamped <= state.holdUntil) return false
    state.holdUntil = clamped
    return true
  }

  /** A take or hold from another tab (that tab persists it). */
  private apply(message: BudgetMessage): void {
    if (message?.t === 'take') this.takeLocal(message.node, message.at)
    else if (message?.t === 'hold') this.holdLocal(message.node, message.until)
  }

  private publish(message: BudgetMessage): void {
    try {
      this.channel?.postMessage(message)
    } catch {
      // A closed channel only loses cross-tab sharing; this tab's budget still holds.
    }
  }

  private persist(): void {
    if (this.storage === undefined) return
    const now = Date.now()
    const live: Record<string, { tat: number; holdUntil: number }> = {}
    for (const [node, { tat, holdUntil }] of this.nodes) {
      if (tat > now || holdUntil > now) live[node] = { tat, holdUntil }
    }
    try {
      this.storage.setItem(STORAGE_KEY, JSON.stringify(live))
    } catch {
      // Storage full or blocked: the in-memory budget still holds for this tab.
    }
  }

  private restore(): void {
    let saved: unknown
    try {
      saved = JSON.parse(this.storage?.getItem(STORAGE_KEY) ?? 'null')
    } catch {
      return
    }
    if (saved === null || typeof saved !== 'object') return
    for (const [node, value] of Object.entries(saved as Record<string, unknown>)) {
      const { tat, holdUntil } = (value ?? {}) as Partial<NodeState>
      if (!finite(tat) || !finite(holdUntil)) continue
      const state = this.state(node)
      state.tat = tat
      state.holdUntil = holdUntil
      this.state(node) // clamp what was read
    }
  }

  private refresh(): void {
    let next: BudgetStatus = IDLE
    for (const { until, cause } of this.waits.values()) {
      // A node's rate limit is the more important thing to report; within a cause, the longest wait.
      const outranks =
        next.cause === null ||
        (cause === 'rate-limit' && next.cause === 'pacing') ||
        (cause === next.cause && until > (next.waitingUntil ?? 0))
      if (outranks) next = { waitingUntil: until, cause }
    }
    if (next.waitingUntil === this.current.waitingUntil && next.cause === this.current.cause) return
    this.current = next
    for (const listener of this.listeners) listener()
  }
}

// ---------------------------------------------------------------------------
// The fetch gate
// ---------------------------------------------------------------------------

/**
 * Path of every DAPI gRPC-web method (Platform and Core services). The SDK joins the node
 * address (`https://host:1443/`) and the method path (`/org.dash…`), so its paths start `//`.
 */
const DAPI_PATH = /^\/+org\.dash\.platform\.dapi\.v0\./

/** The DAPI node (URL origin) a request goes to, or null when it is not a DAPI call. */
export function dapiNodeOf(url: string): string | null {
  try {
    const parsed = new URL(url)
    return DAPI_PATH.test(parsed.pathname) ? parsed.origin : null
  } catch {
    return null
  }
}

function resetMs(response: Response): number | null {
  const seconds = Number(response.headers.get('ratelimit-reset'))
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, MAX_RESET_MS) : null
}

/**
 * How long `response` asks the client to wait, when it is the gateway's over-limit reply:
 * gRPC `ResourceExhausted` (HTTP 200 + `grpc-status: 8`) with `ratelimit-remaining: 0` or
 * `grpc-message: rate limited`, or an HTTP 429, carrying `ratelimit-reset`. Null otherwise:
 * other `ResourceExhausted` replies (size limits, a full mempool) are not rate limits.
 */
export function rateLimitWaitMs(response: Response): number | null {
  const headers = response.headers
  const overLimit =
    response.status === 429 ||
    (headers.get('grpc-status') === '8' &&
      (headers.get('ratelimit-remaining') === '0' || headers.get('grpc-message') === 'rate limited'))
  return overLimit ? resetMs(response) : null
}

/** Whether `response` says the node could not serve (HTTP 5xx or gRPC `Unavailable`). */
function nodeUnavailable(response: Response): boolean {
  return response.status >= 500 || response.headers.get('grpc-status') === '14'
}

/** Until when the node that sent `response` should get nothing more, when its window is nearly spent. */
function lowWaterUntil(response: Response, now: number): number | null {
  const remaining = response.headers.get('ratelimit-remaining')
  if (remaining === null || Number(remaining) > LOW_WATER) return null
  const wait = resetMs(response)
  return wait === null ? null : now + wait + Math.floor(Math.random() * RESET_JITTER_MS)
}

/**
 * A gRPC-web error reply made here, never sent: tells the caller to try another node. The SDK
 * (with banning off) and the hand-written DAPI clients move on to the next node on either code.
 */
function refusal(code: 8 | 14, message: string): Response {
  return new Response(new Uint8Array(0), {
    status: 200,
    headers: { 'content-type': 'application/grpc-web+proto', 'grpc-status': String(code), 'grpc-message': message },
  })
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  return input instanceof URL ? input.href : input.url
}

function isAbort(e: unknown): boolean {
  return e instanceof DOMException && e.name === 'AbortError'
}

/** The reason a request is cut off with when its node does not answer in time ({@link READ_ANSWER_MS}). */
const NO_ANSWER = 'node did not answer in time'

function isNoAnswer(e: unknown): boolean {
  return e instanceof DOMException && e.name === 'TimeoutError' && e.message === NO_ANSWER
}

/** Platform reads: idempotent queries, safe to cut off and send elsewhere. */
const READ_PATH = /\/org\.dash\.platform\.dapi\.v0\.Platform\/get[A-Za-z]+$/

/** A read sent with a `grpc-timeout` longer than this expects a long reply: no {@link READ_ANSWER_MS} cutoff. */
const LONG_READ_MS = 60_000
/** The longest delay `setTimeout` keeps (a longer one fires at once). */
const MAX_TIMER_MS = 2_147_483_647

const GRPC_TIMEOUT_UNIT_MS: Readonly<Record<string, number>> = { H: 3_600_000, M: 60_000, S: 1000, m: 1, u: 1e-3, n: 1e-6 }

/** The `grpc-timeout` header in ms (gRPC over HTTP2: up to 8 digits and a unit), or null. */
export function grpcTimeoutMs(headers: Headers): number | null {
  const m = /^(\d{1,8})([HMSmun])$/.exec(headers.get('grpc-timeout')?.trim() ?? '')
  return m === null ? null : Number(m[1]) * (GRPC_TIMEOUT_UNIT_MS[m[2] as string] as number)
}

/**
 * A signal that aborts with a `TimeoutError` when `request`'s node has not answered in time: a
 * Platform read with no reply after {@link READ_ANSWER_MS} while the link has proven fast
 * ({@link RequestBudget.linkFast}), any request (body included) after its `grpc-timeout` plus
 * {@link DEADLINE_GRACE_MS}. `answered()` stops the first clock once the reply has begun. Null
 * when neither applies (no `grpc-timeout` and not a read).
 */
function noAnswerDeadline(budget: RequestBudget, request: Request): { readonly signal: AbortSignal; readonly answered: () => void } | null {
  const grpc = grpcTimeoutMs(request.headers)
  // A read the SDK gives minutes (one whose reply runs to megabytes) keeps only its own bound.
  const read = READ_PATH.test(new URL(request.url).pathname) && (grpc === null || grpc <= LONG_READ_MS)
  const whole = grpc === null || grpc + DEADLINE_GRACE_MS > MAX_TIMER_MS ? null : grpc + DEADLINE_GRACE_MS
  if (!read && whole === null) return null
  const controller = new AbortController()
  const cut = (): void => controller.abort(new DOMException(NO_ANSWER, 'TimeoutError'))
  const first = read ? setTimeout(() => budget.linkFast() && cut(), READ_ANSWER_MS) : undefined
  // Left to run after the reply: aborting a request whose body was read changes nothing.
  if (whole !== null) setTimeout(cut, whole)
  return { signal: controller.signal, answered: () => clearTimeout(first) }
}

/**
 * Send what `build` makes, given the signal it must carry: `signal` with `request`'s answer
 * deadline ({@link noAnswerDeadline}) on top. The request is built once, with its body as bytes
 * (see {@link gatedFetch}), never copied from another Request.
 */
function sendBounded(
  base: typeof fetch,
  budget: RequestBudget,
  request: Request,
  signal: AbortSignal,
  build: (signal: AbortSignal) => Request,
): Promise<Response> {
  const sentAt = Date.now()
  const deadline = noAnswerDeadline(budget, request)
  return base(build(deadline === null ? signal : anyOf(signal, deadline.signal))).then(
    (response) => {
      deadline?.answered()
      budget.noteReply(Date.now() - sentAt)
      return response
    },
    (e: unknown) => {
      deadline?.answered()
      // Cut off: say so, whatever the fetch rejected with.
      throw deadline !== null && deadline.signal.aborted && !signal.aborted ? deadline.signal.reason : e
    },
  )
}

/** The reads {@link sendHedged} may send twice: proof-verified document queries (idempotent). */
const HEDGED_PATH = /\/org\.dash\.platform\.dapi\.v0\.Platform\/getDocuments$/

/** A reply the caller can use as is: not an unavailable node and no `ResourceExhausted` (a rate limit or that node's own limit). */
function usable(response: Response): boolean {
  return !nodeUnavailable(response) && rateLimitWaitMs(response) === null && response.headers.get('grpc-status') !== '8'
}

interface Outcome {
  readonly from: string
  readonly response?: Response
  readonly error?: unknown
}

/** A reply and the node it came from. */
interface Answer {
  readonly response: Response
  readonly from: string
}

function unwrap(o: Outcome): Answer {
  if (o.response === undefined) throw o.error
  return { response: o.response, from: o.from }
}

/** Book an unusable reply (or a failure) against the node that sent it, like the gate does. */
function book(budget: RequestBudget, o: Outcome): void {
  const now = Date.now()
  const limit = o.response === undefined ? null : rateLimitWaitMs(o.response)
  if (limit !== null) budget.hold(o.from, now + limit + Math.floor(Math.random() * RESET_JITTER_MS))
  else if (o.response === undefined ? !isAbort(o.error) : nodeUnavailable(o.response)) budget.markDown(o.from, now + DOWN_MS)
}

function delay<T>(ms: number, value: T): { readonly promise: Promise<T>; readonly cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  const promise = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(value), ms)
  })
  return { promise, cancel: () => clearTimeout(timer) }
}

/**
 * A signal that aborts when either does: `AbortSignal.any` where the browser has it (Safari 17.4,
 * Chrome 116, Firefox 124), else a controller that follows both. The fallback's listeners stay on
 * `a` until it aborts or is collected; it only serves DAPI requests on older browsers.
 */
export function anyOf(a: AbortSignal, b: AbortSignal): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([a, b])
  const c = new AbortController()
  for (const s of [a, b]) {
    if (s.aborted) {
      c.abort(s.reason)
      break
    }
    s.addEventListener('abort', () => c.abort(s.reason), { once: true })
  }
  return c.signal
}

/**
 * Send `request` to `node`. A document read with no answer after {@link HEDGE_AFTER_MS} also goes
 * to one other free node, within the hedge budget ({@link RequestBudget.startHedge}), and the
 * first usable answer wins (the other is aborted). Resolves with that answer and the node it came
 * from. When neither is usable, `node`'s own answer (or error) is what the caller gets, so its
 * rate-limit and down-node handling sees what that node said. Once a hedge is out, whichever reply
 * is not passed back is booked here.
 *
 * Every request carries the caller's signal, so an abort reaches it for as long as it runs,
 * streamed replies included. A non-hedged request is sent exactly as the gate sent it before.
 */
async function sendHedged(
  base: typeof fetch,
  budget: RequestBudget,
  request: Request,
  body: ArrayBuffer | undefined,
  node: string,
): Promise<Answer> {
  const url = new URL(request.url)
  if (!HEDGED_PATH.test(url.pathname)) {
    return { response: await sendBounded(base, budget, request, request.signal, (signal) => new Request(request, { body, signal })), from: node }
  }

  const send = (to: string): { readonly outcome: Promise<Outcome>; readonly controller: AbortController } => {
    const controller = new AbortController()
    const build = (signal: AbortSignal): Request =>
      to === node
        ? new Request(request, { body, signal })
        : new Request(`${to}${url.pathname}${url.search}`, {
            method: request.method,
            headers: request.headers,
            mode: request.mode,
            credentials: request.credentials,
            body,
            signal,
          })
    const outcome = sendBounded(base, budget, request, anyOf(request.signal, controller.signal), build).then(
      (response): Outcome => ({ from: to, response }),
      (error: unknown): Outcome => ({ from: to, error }),
    )
    return { outcome, controller }
  }

  const own = send(node)
  const slow = delay(HEDGE_AFTER_MS, null)
  const early = await Promise.race([own.outcome, slow.promise])
  slow.cancel()
  if (early !== null || request.signal.aborted) return unwrap(early ?? (await own.outcome))
  const other = budget.startHedge(node)
  if (other === null) return unwrap(await own.outcome)
  const hedge = send(other)
  void hedge.outcome.finally(() => budget.hedgeDone())

  const isUsable = (o: Outcome): boolean => o.response !== undefined && usable(o.response)
  // The reply that is not passed back: book it (unless it was cancelled) and drop its body.
  const discard = (sent: typeof own, o: Outcome): void => {
    if (!sent.controller.signal.aborted && !request.signal.aborted) book(budget, o)
    void o.response?.body?.cancel().catch(() => undefined)
  }
  const first = await Promise.race([own.outcome, hedge.outcome])
  if (isUsable(first)) {
    const loser = first.from === node ? hedge : own
    loser.controller.abort()
    void loser.outcome.then((o) => discard(loser, o))
    return unwrap(first)
  }
  if (first.from !== node) {
    // The hedge could not serve: book it now and wait for the node's own reply.
    discard(hedge, first)
    return unwrap(await own.outcome)
  }
  // The node's own reply is unusable: the hedge gets a short grace, then the node's reply goes
  // back so the SDK fails over at once.
  const grace = delay(HEDGE_GRACE_MS, null)
  const second = await Promise.race([hedge.outcome, grace.promise])
  grace.cancel()
  if (second !== null && isUsable(second)) {
    discard(own, first)
    return unwrap(second)
  }
  if (second !== null) discard(hedge, second)
  else {
    // Still out after the grace: cancel it (a cancelled request is not booked).
    hedge.controller.abort()
    void hedge.outcome.then((o) => discard(hedge, o))
  }
  return unwrap(first)
}

/**
 * `base` with every DAPI request routed through `budget` (see the module comment for the
 * rules). Other requests pass straight through.
 */
export function gatedFetch(base: typeof fetch, budget: RequestBudget): typeof fetch {
  return async (input, init) => {
    const node = dapiNodeOf(urlOf(input))
    if (node === null) return base(input, init)
    noteDapiActivity(1)
    try {
      return await gatedSend(base, budget, node, input, init)
    } finally {
      noteDapiActivity(-1)
    }
  }
}

/** The page's DAPI requests in flight, kept on the global like {@link GATED}: the installed gate outlives a module reload (HMR). */
const ACTIVITY = Symbol.for('forge.dapiActivity')

function activity(): { count: number; readonly listeners: Set<() => void> } {
  const scope = globalThis as typeof globalThis & { [ACTIVITY]?: { count: number; readonly listeners: Set<() => void> } }
  return (scope[ACTIVITY] ??= { count: 0, listeners: new Set() })
}

function noteDapiActivity(delta: 1 | -1): void {
  const a = activity()
  a.count = Math.max(0, a.count + delta)
  for (const l of a.listeners) {
    try {
      l()
    } catch {
      // a listener's fault never fails the request
    }
  }
}

/** How many DAPI requests of this page are in flight through the gate now. */
export function dapiRequestsInFlight(): number {
  return activity().count
}

/** Call `listener` whenever a DAPI request of this page starts or ends. Returns the unsubscribe. */
export function subscribeDapiActivity(listener: () => void): () => void {
  const { listeners } = activity()
  listeners.add(listener)
  return () => listeners.delete(listener)
}

async function gatedSend(base: typeof fetch, budget: RequestBudget, node: string, input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]): Promise<Response> {
  // A Request can be sent once. Each attempt sends a copy with the body as bytes: a cloned
  // Request would carry a stream body, which the browser uploads differently.
  const request = new Request(input, init)
  const body = request.body === null ? undefined : await request.arrayBuffer()
  const deadline = Date.now() + CALL_DEADLINE_MS
  for (;;) {
    const now = Date.now()
    if (budget.isDown(node, now) && budget.shouldFailOver(node, now)) {
      budget.failedOver(now)
      return refusal(14, 'node unreachable a moment ago')
    }
    const wait = budget.waitFor(node, now)
    if (wait.ms > 0) {
      if (wait.ms > SHORT_WAIT_MS && budget.shouldFailOver(node, now)) {
        budget.failedOver(now)
        return refusal(8, 'rate limited')
      }
      if (now + wait.ms > deadline) return refusal(8, 'rate limited')
      await budget.wait(now + wait.ms, wait.cause, request.signal)
      continue
    }
    budget.take(node, now)
    budget.noteSent(now)
    let response: Response
    let from: string
    try {
      ;({ response, from } = await sendHedged(base, budget, request, body, node))
    } catch (e) {
      if (!request.signal.aborted && !isAbort(e)) budget.markDown(node, Date.now() + DOWN_MS)
      // The caller gave up on a request the node held past STALL_MS (the SDK's timeout).
      else if (Date.now() - now >= STALL_MS) budget.noteFault(node)
      // Cut off unanswered: the SDK moves to its next node at once on an Unavailable.
      if (isNoAnswer(e) && !request.signal.aborted) return refusal(14, NO_ANSWER)
      throw e
    }
    const after = Date.now()
    if (nodeUnavailable(response)) budget.markDown(node, after + DOWN_MS)
    const limit = rateLimitWaitMs(response)
    if (limit === null) {
      // The node that answered: a hedge's reply reports that node's window.
      const until = lowWaterUntil(response, after)
      if (until !== null) budget.hold(from, until)
      return response
    }
    budget.hold(node, after + limit + Math.floor(Math.random() * RESET_JITTER_MS))
    // A long reset fails over: the SDK sends the next attempt to another node. When it
    // cannot (every node busy), the loop waits for this node instead.
    if (limit > SHORT_RETRY_RESET_MS && budget.shouldFailOver(node, after)) {
      budget.failedOver(after)
      return response
    }
    if (after + limit > deadline) return response
    await response.body?.cancel().catch(() => undefined)
  }
}

// Browser only: Node has a global BroadcastChannel too, and an open one would keep the static
// build (which imports this module) from exiting.
const inBrowser = typeof window !== 'undefined'

function browserChannel(): BudgetChannel | undefined {
  if (!inBrowser || typeof BroadcastChannel === 'undefined') return undefined
  return new BroadcastChannel(CHANNEL_NAME) as unknown as BudgetChannel
}

function browserStorage(): BudgetStorage | undefined {
  try {
    return !inBrowser || typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    // Some browsers throw on access when site storage is blocked.
    return undefined
  }
}

const budget = new RequestBudget({ channel: browserChannel(), storage: browserStorage() })

/** The profile-wide DAPI budget of this page. */
export const dapiBudget: DapiBudget = budget

/** Marks the page's `fetch` as gated; survives module reloads (HMR), unlike a module flag. */
const GATED = Symbol.for('forge.dapiFetchGate')

/**
 * Route every DAPI `fetch` of this page through {@link dapiBudget}. `nodes` are the network's
 * configured DAPI addresses, so nodes without traffic yet count as free for failover.
 * Idempotent; browser only.
 */
/**
 * The DAPI nodes the page's SDK reads from, in place of those the gate knew: a fail-over or a
 * hedge then goes to one of them, never to a node the SDK does not use (`node-set.ts`).
 */
export function setDapiNodes(nodes: readonly string[]): void {
  budget.setNodes(nodes.map((n) => dapiNodeOf(`${n.replace(/\/+$/, '')}/org.dash.platform.dapi.v0.`)).filter((n): n is string => n !== null))
}

export function installDapiFetchGate(nodes: readonly string[] = []): void {
  budget.addNodes(nodes.map((n) => dapiNodeOf(`${n.replace(/\/+$/, '')}/org.dash.platform.dapi.v0.`)).filter((n): n is string => n !== null))
  const scope = globalThis as typeof globalThis & { [GATED]?: true }
  if (!inBrowser || scope[GATED] || typeof scope.fetch !== 'function') return
  scope[GATED] = true
  scope.fetch = gatedFetch(scope.fetch.bind(scope), budget)
}
