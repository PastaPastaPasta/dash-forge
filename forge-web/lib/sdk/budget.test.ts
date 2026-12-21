import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  BURST,
  CALL_DEADLINE_MS,
  DEADLINE_GRACE_MS,
  DOWN_MS,
  FAILOVER_WINDOW_MS,
  HEDGE_AFTER_MS,
  HEDGE_FLOOR,
  HEDGE_GRACE_MS,
  HEDGE_MAX_IN_FLIGHT,
  INTERVAL_MS,
  LOW_WATER,
  READ_ANSWER_MS,
  RequestBudget,
  SHORT_WAIT_MS,
  STALL_MS,
  anyOf,
  dapiNodeOf,
  dapiRequestsInFlight,
  gatedFetch,
  grpcTimeoutMs,
  rateLimitWaitMs,
  subscribeDapiActivity,
  type BudgetChannel,
  type BudgetStorage,
} from './budget'

const NODE = 'https://68.67.122.254:1443'
const OTHER = 'https://68.67.122.207:1443'
const THIRD = 'https://68.67.122.192:1443'
const FOURTH = 'https://68.67.122.194:1443'
/** What the SDK sends: the node address keeps its trailing slash. */
const METHOD = `${NODE}//org.dash.platform.dapi.v0.Platform/getDocuments`

/** In-memory BroadcastChannels: what one posts, the others receive. */
function channelHub(): () => BudgetChannel {
  const members: { listeners: ((e: { data: never }) => void)[] }[] = []
  return () => {
    const self = { listeners: [] as ((e: { data: never }) => void)[] }
    members.push(self)
    return {
      postMessage(message) {
        for (const m of members) if (m !== self) for (const l of m.listeners) l({ data: message as never })
      },
      addEventListener(_type, listener) {
        self.listeners.push(listener as (e: { data: never }) => void)
      },
    }
  }
}

function memoryStorage(initial?: string): BudgetStorage {
  const map = new Map<string, string>()
  if (initial !== undefined) map.set('forge.dapiBudget.v1', initial)
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) }
}

/** Resolves true when `p` settles within the current fake-timer step. */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false
  p.then(
    () => (done = true),
    () => (done = true),
  )
  await vi.advanceTimersByTimeAsync(0)
  return done
}

function grpcReply(headers: Record<string, string>, status = 200): Response {
  return new Response(null, { status, headers: { 'content-type': 'application/grpc-web+proto', ...headers } })
}

/** The gateway's over-limit reply to a grpc-web client (dashmate envoy `local_reply_config`). */
function overLimit(resetS: number): Response {
  return grpcReply({
    'grpc-status': '8',
    'grpc-message': 'rate limited',
    'ratelimit-limit': '150',
    'ratelimit-remaining': '0',
    'ratelimit-reset': String(resetS),
  })
}

/** An ordinary reply: envoy puts the ratelimit headers on every reply. */
function ok(remaining = 120, resetS = 40): Response {
  return grpcReply({ 'grpc-status': '0', 'ratelimit-limit': '150', 'ratelimit-remaining': String(remaining), 'ratelimit-reset': String(resetS) })
}

/** Take `node`'s whole burst, so its next request would wait. */
function drain(budget: RequestBudget, node: string): void {
  for (let i = 0; i < BURST; i++) budget.take(node)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('RequestBudget', () => {
  it('tells its fault listeners of each node found down, until they unsubscribe; a throwing listener is its own', () => {
    const budget = new RequestBudget()
    const seen: string[] = []
    budget.onNodeFault(() => {
      throw new Error('listener bug')
    })
    const off = budget.onNodeFault((node) => seen.push(node))
    budget.markDown(NODE, Date.now() + DOWN_MS)
    off()
    budget.markDown(OTHER, Date.now() + DOWN_MS)
    expect(seen).toEqual([NODE])
  })

  it('fails over only to the nodes set for the page once they are set; a hedge may still go elsewhere', () => {
    const budget = new RequestBudget()
    budget.addNodes([NODE, OTHER, THIRD])
    budget.setNodes([NODE, OTHER])
    // OTHER is down: no pinned node is free, so NODE's wait is not handed off to THIRD.
    budget.markDown(OTHER, Date.now() + DOWN_MS)
    expect(budget.shouldFailOver(NODE)).toBe(false)
    expect(budget.freeNode(NODE)).toBe(THIRD)
    // Pinned, a held node fails over every time while another pinned node is free: the SDK takes
    // its few nodes in turn, so the fail-over budget does not apply.
    budget.setNodes([NODE, OTHER, THIRD])
    budget.hold(NODE, Date.now() + 30_000)
    for (let i = 0; i < 10; i++) {
      expect(budget.shouldFailOver(NODE)).toBe(true)
      budget.failedOver()
    }
    // Unpinned again (an empty set): the budget applies, and those ten spent it.
    budget.setNodes([])
    expect(budget.shouldFailOver(NODE)).toBe(false)
  })

  it('lets a burst through, then paces one request per interval', () => {
    const budget = new RequestBudget()
    for (let i = 0; i < BURST; i++) {
      expect(budget.waitFor(NODE).ms).toBe(0)
      budget.take(NODE)
    }
    expect(budget.waitFor(NODE)).toEqual({ ms: INTERVAL_MS, cause: 'pacing' })
  })

  it('never allows more than 120 requests to one node in any 60 s window', async () => {
    const budget = new RequestBudget()
    const gated = gatedFetch((async () => ok()) as unknown as typeof fetch, budget)
    const sent: number[] = []
    const loop = (async () => {
      for (let i = 0; i < 400; i++) {
        await gated(METHOD, { method: 'POST' })
        sent.push(Date.now())
      }
    })()
    await vi.advanceTimersByTimeAsync(400 * (INTERVAL_MS + 250))
    await loop
    let worst = 0
    for (let i = 0; i < sent.length; i++) {
      const start = sent[i] as number
      let n = 0
      for (let j = i; j < sent.length && (sent[j] as number) < start + 60_000; j++) n++
      worst = Math.max(worst, n)
    }
    expect(worst).toBeLessThanOrEqual(120)
    expect(worst).toBeGreaterThan(90)
  })

  it('keeps a separate bucket per node', () => {
    const budget = new RequestBudget()
    drain(budget, NODE)
    expect(budget.waitFor(OTHER).ms).toBe(0)
  })

  it('reports a rate-limit wait while one is sat out', async () => {
    const budget = new RequestBudget()
    const seen: (string | null)[] = []
    budget.subscribe(() => seen.push(budget.status().cause))
    const waiting = budget.wait(Date.now() + 5000, 'rate-limit')
    expect(await settled(waiting)).toBe(false)
    expect(budget.status()).toEqual({ waitingUntil: 1_005_000, cause: 'rate-limit' })
    await vi.advanceTimersByTimeAsync(5300)
    expect(await settled(waiting)).toBe(true)
    expect(seen).toEqual(['rate-limit', null])
  })

  it('rejects a wait with the signal reason when it aborts', async () => {
    const budget = new RequestBudget()
    const controller = new AbortController()
    const waiting = budget.wait(Date.now() + 60_000, 'rate-limit', controller.signal).catch((e: unknown) => e)
    const reason = new Error('left the page')
    controller.abort(reason)
    expect(await waiting).toBe(reason)
    expect(budget.status().cause).toBeNull()
  })

  it('shares takes and holds across tabs', () => {
    const hub = channelHub()
    const a = new RequestBudget({ channel: hub() })
    const b = new RequestBudget({ channel: hub() })
    drain(a, NODE)
    expect(b.waitFor(NODE).ms).toBeGreaterThan(0)
    a.hold(OTHER, Date.now() + 3000)
    expect(b.waitFor(OTHER)).toEqual({ ms: 3000, cause: 'rate-limit' })
  })

  it('reports how long until most nodes are free of rate-limit holds', () => {
    const budget = new RequestBudget()
    budget.addNodes([NODE, OTHER, THIRD, FOURTH])
    expect(budget.retryAfterMs()).toBe(0)
    budget.hold(NODE, Date.now() + 30_000)
    expect(budget.retryAfterMs()).toBe(0)
    budget.hold(OTHER, Date.now() + 10_000)
    budget.hold(THIRD, Date.now() + 20_000)
    expect(budget.retryAfterMs()).toBe(10_000)
  })

  it('restores the shared state in a new tab from storage', () => {
    const storage = memoryStorage()
    new RequestBudget({ storage }).hold(NODE, Date.now() + 10_000)
    expect(new RequestBudget({ storage }).waitFor(NODE)).toEqual({ ms: 10_000, cause: 'rate-limit' })
  })

  // M1: a clock jump, a bad value from another tab or a hostile storage entry must not wedge a
  // node or produce a timer delay the browser cannot represent.
  it('clamps holds and bucket times that reach implausibly far ahead', () => {
    const hub = channelHub()
    const far = Date.now() + 10 * 365 * 24 * 3600_000
    const storage = memoryStorage(JSON.stringify({ [NODE]: { tat: far, holdUntil: far } }))
    const budget = new RequestBudget({ storage, channel: hub() })
    expect(budget.waitFor(NODE).ms).toBeLessThanOrEqual(120_000)
    budget.hold(OTHER, far)
    expect(budget.waitFor(OTHER).ms).toBeLessThanOrEqual(61_000)
    const peer = hub()
    peer.postMessage({ t: 'hold', node: THIRD, until: far })
    peer.postMessage({ t: 'take', node: FOURTH, at: far })
    peer.postMessage({ t: 'hold', node: FOURTH, until: Number.NaN })
    expect(budget.waitFor(THIRD).ms).toBeLessThanOrEqual(61_000)
    expect(budget.waitFor(FOURTH).ms).toBe(0)
  })
})

describe('rate-limit replies', () => {
  it('reads the gateway over-limit reply and a bare 429', () => {
    expect(rateLimitWaitMs(overLimit(9))).toBe(9000)
    expect(rateLimitWaitMs(grpcReply({ 'ratelimit-reset': '4' }, 429))).toBe(4000)
    expect(rateLimitWaitMs(overLimit(600))).toBe(60_000)
    expect(rateLimitWaitMs(grpcReply({ 'grpc-status': '8', 'grpc-message': 'rate limited', 'ratelimit-reset': '3' }))).toBe(3000)
  })

  // H2: envoy puts ratelimit-* on every reply, and ResourceExhausted also means Drive size
  // limits, a full mempool or too many pending waits.
  it('does not take another ResourceExhausted, or an ordinary reply, for a rate limit', () => {
    expect(rateLimitWaitMs(ok(40, 9))).toBeNull()
    expect(
      rateLimitWaitMs(grpcReply({ 'grpc-status': '8', 'grpc-message': 'too many pending waits', 'ratelimit-remaining': '97', 'ratelimit-reset': '12' })),
    ).toBeNull()
    expect(rateLimitWaitMs(grpcReply({ 'grpc-status': '8' }))).toBeNull()
    expect(rateLimitWaitMs(grpcReply({ 'grpc-status': '8', 'ratelimit-remaining': '0' }))).toBeNull()
  })

  it('recognises DAPI calls by path', () => {
    expect(dapiNodeOf(METHOD)).toBe(NODE)
    expect(dapiNodeOf(`${NODE}/org.dash.platform.dapi.v0.Core/getTransaction`)).toBe(NODE)
    expect(dapiNodeOf('https://quorums.moutai.networks.dash.org/quorums')).toBeNull()
    expect(dapiNodeOf('/_next/static/chunk.js')).toBeNull()
  })
})

describe('gatedFetch', () => {
  function withNodes(): RequestBudget {
    const budget = new RequestBudget()
    budget.addNodes([NODE, OTHER, THIRD, FOURTH])
    return budget
  }

  // A sidebar that reads only once the page's own reads are done waits on this count.
  it('counts the DAPI requests in flight, answered or failed, and tells each start and end', async () => {
    const budget = withNodes()
    const answers: ((r: Response) => void)[] = []
    const base = vi.fn((input: RequestInfo | URL) => ((input instanceof Request ? input.url : String(input)).includes('dapi') ? new Promise<Response>((resolve) => answers.push(resolve)) : Promise.resolve(ok())))
    const gated = gatedFetch(base as unknown as typeof fetch, budget)
    const seen: number[] = []
    const stop = subscribeDapiActivity(() => seen.push(dapiRequestsInFlight()))
    try {
      await gated('https://example.org/app.wasm')
      expect(seen).toEqual([])
      const one = gated(METHOD, { method: 'POST' })
      const two = gated(`${OTHER}//org.dash.platform.dapi.v0.Platform/getDocuments`, { method: 'POST' })
      await vi.waitFor(() => expect(answers).toHaveLength(2))
      expect(dapiRequestsInFlight()).toBe(2)
      answers[0]?.(ok())
      await one
      expect(dapiRequestsInFlight()).toBe(1)
      base.mockImplementationOnce(async () => {
        throw new TypeError('Failed to fetch')
      })
      const three = gated(`${THIRD}//org.dash.platform.dapi.v0.Platform/getDocuments`, { method: 'POST' })
      await expect(three).rejects.toThrow()
      answers[1]?.(ok())
      await two
      expect(dapiRequestsInFlight()).toBe(0)
      expect(seen).toEqual([1, 2, 1, 2, 1, 0])
    } finally {
      stop()
    }
  })

  // H1: a long reset fails over at once instead of stalling the attempt (the wasm transport
  // has no client timeout).
  it('answers a long rate limit at once, so the caller moves to another node', async () => {
    const budget = withNodes()
    const base = vi.fn(async () => overLimit(30))
    const gated = gatedFetch(base as unknown as typeof fetch, budget)
    const pending = gated(METHOD, { method: 'POST' })
    expect(await settled(pending)).toBe(true)
    expect((await pending).headers.get('grpc-status')).toBe('8')
    expect(base).toHaveBeenCalledTimes(1)
    expect(budget.waitFor(NODE).ms).toBeGreaterThanOrEqual(30_000)
  })

  // Each refusal handed back costs the SDK one of its ~5 retries: a run of refusals must turn
  // into a wait, or the read ends in an error (seen live with six refusals in a row).
  it('stops failing over after a burst and waits for the node instead', async () => {
    const budget = withNodes()
    let calls = 0
    const base = vi.fn(async () => (++calls <= 3 ? overLimit(5) : ok()))
    const gated = gatedFetch(base as unknown as typeof fetch, budget)
    // The SDK's attempts, one node after another.
    expect((await gated(METHOD, { method: 'POST' })).headers.get('grpc-status')).toBe('8')
    expect((await gated(`${OTHER}//org.dash.platform.dapi.v0.Platform/getDocuments`, { method: 'POST' })).headers.get('grpc-status')).toBe('8')
    const third = gated(`${THIRD}//org.dash.platform.dapi.v0.Platform/getDocuments`, { method: 'POST' })
    expect(await settled(third)).toBe(false)
    expect(budget.status().cause).toBe('rate-limit')
    await vi.advanceTimersByTimeAsync(7000)
    expect((await third).headers.get('grpc-status')).toBe('0')
    // A good reply does not restore the budget (another read may still be spending its
    // attempts); the window does.
    base.mockImplementationOnce(async () => overLimit(5))
    const fourth = gated(`${FOURTH}//org.dash.platform.dapi.v0.Platform/getDocuments`, { method: 'POST' })
    expect(await settled(fourth)).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    base.mockImplementationOnce(async () => overLimit(5))
    expect((await gated(METHOD, { method: 'POST' })).headers.get('grpc-status')).toBe('8')
  })

  it('keeps waiting through a long run of refusals instead of failing over again after a wait', async () => {
    const budget = withNodes()
    let calls = 0
    // Refusals, with another read's good reply in the middle of the run.
    const base = vi.fn(async (input: RequestInfo | URL) =>
      (input as Request).url.endsWith('getDataContractsLatestVersions') ? ok() : ++calls <= 6 ? overLimit(6) : ok(),
    )
    const gated = gatedFetch(base as unknown as typeof fetch, budget)
    const nodes = [NODE, OTHER, THIRD, FOURTH]
    const replies: (string | null)[] = []
    // Up to 6 SDK attempts, one node after another, as rs-dapi-client makes them.
    for (let attempt = 0; attempt < 6 && replies.at(-1) !== '0'; attempt++) {
      if (attempt === 1) await gated(`${OTHER}//org.dash.platform.dapi.v0.Platform/getDataContractsLatestVersions`, { method: 'POST' })
      const pending = gated(`${nodes[attempt % 4]}//org.dash.platform.dapi.v0.Platform/getDocuments`, { method: 'POST' })
      for (let t = 0; t < 120 && !(await settled(pending)); t++) await vi.advanceTimersByTimeAsync(500)
      replies.push((await pending).headers.get('grpc-status'))
    }
    expect(replies.at(-1), JSON.stringify({ replies, calls })).toBe('0')
    expect(replies.filter((r) => r === '8').length).toBeLessThanOrEqual(2)
  })

  it('refuses a request to a held node without sending it, while other nodes are free', async () => {
    const budget = withNodes()
    budget.hold(NODE, Date.now() + 20_000)
    const base = vi.fn(async () => ok())
    const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST' })
    expect(await settled(pending)).toBe(true)
    expect((await pending).headers.get('grpc-message')).toBe('rate limited')
    expect(base).not.toHaveBeenCalled()
  })

  it('sits out a short reset on the same node, with the same body', async () => {
    const budget = withNodes()
    const bodies: number[][] = []
    const base = vi.fn(async (input: RequestInfo | URL) => {
      bodies.push([...new Uint8Array(await (input as Request).arrayBuffer())])
      return bodies.length === 1 ? overLimit(1) : ok()
    })
    const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST', body: new Uint8Array([0, 0, 0, 0, 5]) })
    await vi.advanceTimersByTimeAsync(0)
    expect(budget.status().cause).toBe('rate-limit')
    await vi.advanceTimersByTimeAsync(2500)
    expect((await pending).headers.get('grpc-status')).toBe('0')
    expect(bodies).toEqual([[0, 0, 0, 0, 5], [0, 0, 0, 0, 5]])
  })

  it('waits for the node when the IP is busy everywhere, within the call deadline', async () => {
    const budget = withNodes()
    for (const n of [OTHER, THIRD, FOURTH]) budget.hold(n, Date.now() + 40_000)
    let calls = 0
    const base = vi.fn(async () => (++calls === 1 ? overLimit(10) : ok()))
    const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST' })
    await vi.advanceTimersByTimeAsync(0)
    expect(budget.status().cause).toBe('rate-limit')
    await vi.advanceTimersByTimeAsync(12_000)
    expect((await pending).headers.get('grpc-status')).toBe('0')
    expect(calls).toBe(2)
  })

  it('gives the refusal back once the call deadline would pass', async () => {
    const budget = new RequestBudget()
    const base = vi.fn(async () => overLimit(60))
    const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST' })
    await vi.advanceTimersByTimeAsync(CALL_DEADLINE_MS + 5000)
    expect((await pending).headers.get('grpc-status')).toBe('8')
    expect(base).toHaveBeenCalledTimes(2)
  })

  it('does not hold a node for a ResourceExhausted that is not a rate limit', async () => {
    const budget = withNodes()
    const base = vi.fn(async () => grpcReply({ 'grpc-status': '8', 'grpc-message': 'mempool is full', 'ratelimit-remaining': '90', 'ratelimit-reset': '30' }))
    await gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST' })
    expect(budget.waitFor(NODE).ms).toBe(0)
  })

  it('pauses a node whose window is nearly spent', async () => {
    const budget = withNodes()
    await gatedFetch((async () => ok(LOW_WATER, 7)) as unknown as typeof fetch, budget)(METHOD, { method: 'POST' })
    const wait = budget.waitFor(NODE)
    expect(wait.cause).toBe('rate-limit')
    expect(wait.ms).toBeGreaterThanOrEqual(7000)
    expect(wait.ms).toBeLessThan(8000)
  })

  it('keeps an unreachable node out of rotation for a short time', async () => {
    const budget = withNodes()
    const base = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    const gated = gatedFetch(base as unknown as typeof fetch, budget)
    await expect(gated(METHOD, { method: 'POST' })).rejects.toThrow('Failed to fetch')
    const next = await gated(METHOD, { method: 'POST' })
    expect(next.headers.get('grpc-status')).toBe('14')
    expect(base).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(DOWN_MS)
    await expect(gated(METHOD, { method: 'POST' })).rejects.toThrow('Failed to fetch')
    expect(base).toHaveBeenCalledTimes(2)
  })

  it('waits briefly for its own pacing instead of failing over', async () => {
    const budget = withNodes()
    drain(budget, NODE)
    const base = vi.fn(async () => ok())
    const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST' })
    expect(await settled(pending)).toBe(false)
    await vi.advanceTimersByTimeAsync(SHORT_WAIT_MS)
    expect((await pending).headers.get('grpc-status')).toBe('0')
  })

  // L-15: one slow node held a cold repo home for 10–39 s while the others were idle.
  describe('a slow document read (hedge)', () => {
    /** A reply from `node` after `ms`, or never. */
    function slowFrom(slowNode: string, ms: number | null, reply: () => Response = ok) {
      return vi.fn(async (req: Request) => {
        const from = new URL(req.url).origin
        if (from !== slowNode) return reply()
        return new Promise<Response>((resolve, reject) => {
          if (ms !== null) setTimeout(() => resolve(ok()), ms)
          req.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        })
      })
    }

    it('asks another free node after HEDGE_AFTER_MS and answers with the first reply', async () => {
      const budget = withNodes()
      const base = slowFrom(NODE, 15_000)
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST', body: new Uint8Array([1, 2, 3]) })
      expect(await settled(pending)).toBe(false)
      await vi.advanceTimersByTimeAsync(HEDGE_AFTER_MS)
      expect(await settled(pending)).toBe(true)
      expect((await pending).headers.get('grpc-status')).toBe('0')
      expect(base).toHaveBeenCalledTimes(2)
      const hedged = base.mock.calls[1]?.[0] as Request
      expect(new URL(hedged.url).origin).not.toBe(NODE)
      expect(new URL(hedged.url).pathname).toBe('//org.dash.platform.dapi.v0.Platform/getDocuments')
      expect(new Uint8Array(await hedged.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
      // The slow request is cancelled once the hedge answered.
      expect((base.mock.calls[0]?.[0] as Request).signal.aborted).toBe(true)
    })

    it('does not hedge a read that answers in time', async () => {
      const budget = withNodes()
      const base = slowFrom(NODE, 500)
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST' })
      await vi.advanceTimersByTimeAsync(500)
      expect((await pending).headers.get('grpc-status')).toBe('0')
      await vi.advanceTimersByTimeAsync(HEDGE_AFTER_MS)
      expect(base).toHaveBeenCalledTimes(1)
    })

    it('never sends a state transition twice', async () => {
      const budget = withNodes()
      const base = slowFrom(NODE, 15_000)
      const broadcast = `${NODE}//org.dash.platform.dapi.v0.Platform/broadcastStateTransition`
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(broadcast, { method: 'POST' })
      await vi.advanceTimersByTimeAsync(HEDGE_AFTER_MS * 2)
      expect(base).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(15_000)
      expect((await pending).headers.get('grpc-status')).toBe('0')
    })

    it('keeps waiting for the slow node when the hedge node refuses, and holds the hedge node', async () => {
      const budget = withNodes()
      const base = slowFrom(NODE, 5000, () => overLimit(30))
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST' })
      await vi.advanceTimersByTimeAsync(HEDGE_AFTER_MS)
      expect(await settled(pending)).toBe(false)
      const hedgeNode = new URL((base.mock.calls[1]?.[0] as Request).url).origin
      expect(budget.waitFor(hedgeNode).ms).toBeGreaterThanOrEqual(29_000)
      await vi.advanceTimersByTimeAsync(5000)
      expect((await pending).headers.get('grpc-status')).toBe('0')
    })

    it('keeps waiting for the slow node when the hedge node answers with its own ResourceExhausted', async () => {
      const budget = withNodes()
      const base = slowFrom(NODE, 5000, () => grpcReply({ 'grpc-status': '8', 'grpc-message': 'too many pending waits' }))
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST' })
      await vi.advanceTimersByTimeAsync(HEDGE_AFTER_MS)
      expect(await settled(pending)).toBe(false)
      await vi.advanceTimersByTimeAsync(5000)
      expect((await pending).headers.get('grpc-status')).toBe('0')
    })

    it('counts a request the node held until the caller gave up against that node, not a quick cancel', async () => {
      const budget = withNodes()
      const faults: string[] = []
      budget.onNodeFault((node) => faults.push(node))
      const hang = vi.fn((req: Request) => new Promise<Response>((_, reject) => req.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))))
      const quick = new AbortController()
      const first = gatedFetch(hang as unknown as typeof fetch, budget)(METHOD, { method: 'POST', signal: quick.signal })
      await vi.advanceTimersByTimeAsync(100)
      quick.abort()
      await expect(first).rejects.toThrow()
      expect(faults).toEqual([])
      const late = new AbortController()
      const second = gatedFetch(hang as unknown as typeof fetch, budget)(METHOD, { method: 'POST', signal: late.signal })
      await vi.advanceTimersByTimeAsync(STALL_MS)
      late.abort()
      await expect(second).rejects.toThrow()
      expect(faults).toEqual([NODE])
    })

    // A streamed reply (DapiCore.watch) is cancelled by aborting the caller's signal after the
    // headers arrived: that must still reach the request the gate sent.
    it('passes the caller’s abort through after the reply has begun, hedged path or not', async () => {
      for (const url of [METHOD, `${NODE}//org.dash.platform.dapi.v0.Core/subscribeToTransactionsWithProofs`]) {
        const budget = withNodes()
        const base = vi.fn(async (_req: Request) => ok())
        const caller = new AbortController()
        await gatedFetch(base as unknown as typeof fetch, budget)(url, { method: 'POST', signal: caller.signal })
        const sent = base.mock.calls[0]?.[0] as unknown as Request
        expect(sent.signal.aborted).toBe(false)
        caller.abort()
        expect(sent.signal.aborted).toBe(true)
      }
    })

    it('books the node’s own refusal that comes back while the hedge serves the read', async () => {
      const budget = withNodes()
      const base = vi.fn(async (req: Request) =>
        new URL(req.url).origin === NODE
          ? new Promise<Response>((resolve) => setTimeout(() => resolve(overLimit(30)), HEDGE_AFTER_MS + 10))
          : new Promise<Response>((resolve) => setTimeout(() => resolve(ok()), 300)),
      )
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST' })
      await vi.advanceTimersByTimeAsync(HEDGE_AFTER_MS + 300)
      expect((await pending).headers.get('grpc-status')).toBe('0')
      expect(budget.waitFor(NODE).ms).toBeGreaterThanOrEqual(29_000)
    })

    it('passes the node’s own refusal back after a short grace when the hedge is still out', async () => {
      const budget = withNodes()
      const base = vi.fn(async (req: Request) =>
        new URL(req.url).origin === NODE
          ? new Promise<Response>((resolve) => setTimeout(() => resolve(overLimit(30)), HEDGE_AFTER_MS + 10))
          : new Promise<Response>((_, reject) => req.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))),
      )
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST' })
      await vi.advanceTimersByTimeAsync(HEDGE_AFTER_MS + 10)
      expect(await settled(pending)).toBe(false)
      await vi.advanceTimersByTimeAsync(HEDGE_GRACE_MS)
      // The refusal fails over (the SDK tries the next node); the hedge is cancelled, not booked.
      expect((await pending).headers.get('grpc-status')).toBe('8')
      const hedgeNode = new URL((base.mock.calls[1]?.[0] as Request).url).origin
      expect((base.mock.calls[1]?.[0] as Request).signal.aborted).toBe(true)
      expect(budget.isDown(hedgeNode)).toBe(false)
    })

    it('neither reply usable: the node’s own is passed back and the hedge node is booked', async () => {
      const budget = withNodes()
      const base = vi.fn(async (req: Request) =>
        new URL(req.url).origin === NODE
          ? new Promise<Response>((resolve) => setTimeout(() => resolve(grpcReply({ 'grpc-status': '14' })), HEDGE_AFTER_MS + 200))
          : grpcReply({ 'grpc-status': '14' }),
      )
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST' })
      await vi.advanceTimersByTimeAsync(HEDGE_AFTER_MS + 200)
      expect((await pending).headers.get('grpc-status')).toBe('14')
      const hedgeNode = new URL((base.mock.calls[1]?.[0] as Request).url).origin
      expect(budget.isDown(hedgeNode)).toBe(true)
      expect(budget.isDown(NODE)).toBe(true)
    })

    it('holds the node that answered when its window is nearly spent', async () => {
      const budget = withNodes()
      const base = vi.fn(async (req: Request) =>
        new URL(req.url).origin === NODE
          ? new Promise<Response>((_, reject) => req.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))
          : ok(LOW_WATER, 7),
      )
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST' })
      await vi.advanceTimersByTimeAsync(HEDGE_AFTER_MS)
      await pending
      const hedgeNode = new URL((base.mock.calls[1]?.[0] as Request).url).origin
      expect(budget.waitFor(hedgeNode).ms).toBeGreaterThanOrEqual(7000)
      expect(budget.waitFor(NODE).cause === 'rate-limit' && budget.waitFor(NODE).ms > 0).toBe(false)
    })

    it('keeps hedges within budget: two in flight, about a tenth of requests, none while nodes are impaired', async () => {
      const budget = withNodes()
      const never = vi.fn(async (_req: Request) => new Promise<Response>(() => undefined))
      const gated = gatedFetch(never as unknown as typeof fetch, budget)
      for (let i = 0; i < 40; i++) void gated(METHOD, { method: 'POST' })
      await vi.advanceTimersByTimeAsync(HEDGE_AFTER_MS)
      const hedged = never.mock.calls.filter((c) => new URL((c[0] as Request).url).origin !== NODE).length
      expect(hedged).toBe(HEDGE_MAX_IN_FLIGHT)

      // Three nodes held or down: the network is impaired, no hedge (FOURTH is free).
      const impaired = withNodes()
      for (let i = 0; i < 20; i++) impaired.noteSent()
      impaired.markDown(OTHER, Date.now() + DOWN_MS)
      impaired.hold(THIRD, Date.now() + 60_000)
      impaired.hold(NODE, Date.now() + 60_000)
      expect(impaired.startHedge(NODE)).toBeNull()
      // A healthy network hedges a cold page's first slow reads (the floor), then about a tenth.
      const hedgesAllowed = (sent: number): number => {
        const b = withNodes()
        for (let i = 0; i < sent; i++) b.noteSent()
        let n = 0
        while (b.startHedge(NODE) !== null && n < 100) {
          b.hedgeDone()
          n++
        }
        return n
      }
      expect(hedgesAllowed(5)).toBe(HEDGE_FLOOR)
      expect(hedgesAllowed(100)).toBe(10)
    })

    it('does not hedge a read the caller aborted during the wait', async () => {
      const budget = withNodes()
      const base = slowFrom(NODE, null)
      const caller = new AbortController()
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST', signal: caller.signal })
      void pending.catch(() => undefined)
      await vi.advanceTimersByTimeAsync(HEDGE_AFTER_MS / 2)
      caller.abort()
      await vi.advanceTimersByTimeAsync(HEDGE_AFTER_MS * 2)
      await expect(pending).rejects.toThrow()
      expect(base).toHaveBeenCalledTimes(1)
    })

    it('does not mark the slow node down when the hedge wins (its cancelled request is not booked)', async () => {
      const budget = withNodes()
      const base = slowFrom(NODE, null)
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST' })
      await vi.advanceTimersByTimeAsync(HEDGE_AFTER_MS)
      expect((await pending).headers.get('grpc-status')).toBe('0')
      await vi.advanceTimersByTimeAsync(0)
      expect((base.mock.calls[0]?.[0] as Request).signal.aborted).toBe(true)
      expect(budget.isDown(NODE)).toBe(false)
    })

    it('keeps the hedge window bounded when requests are noted but none hedge', () => {
      const budget = withNodes()
      for (let i = 0; i < 1000; i++) budget.noteSent(1_000_000 + i * 1000)
      // Without a single hedge the record stays about a window's worth, not all 1000 requests.
      expect((budget as unknown as { sent: number[] }).sent.length).toBeLessThanOrEqual(60 + 65)
      // And only the last minute's requests count: 60 of them, so six hedges, not a hundred.
      let n = 0
      while (budget.startHedge(NODE, 1_000_000 + 999 * 1000) !== null && n < 200) {
        budget.hedgeDone()
        n++
      }
      expect(n).toBe(6)
    })

    it('does not hedge when no other node is free', async () => {
      const budget = withNodes()
      for (const n of [OTHER, THIRD, FOURTH]) budget.hold(n, Date.now() + 60_000)
      const base = slowFrom(NODE, 5000)
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST' })
      await vi.advanceTimersByTimeAsync(5000)
      expect((await pending).headers.get('grpc-status')).toBe('0')
      expect(base).toHaveBeenCalledTimes(1)
    })
  })

  describe('anyOf without AbortSignal.any (Safari before 17.4, Chrome before 116)', () => {
    const native = AbortSignal.any
    beforeEach(() => {
      ;(AbortSignal as unknown as { any?: unknown }).any = undefined
    })
    afterEach(() => {
      ;(AbortSignal as unknown as { any?: unknown }).any = native
    })

    it('aborts when either signal does, with its reason', () => {
      const a = new AbortController()
      const b = new AbortController()
      const both = anyOf(a.signal, b.signal)
      expect(both.aborted).toBe(false)
      b.abort('b went')
      expect(both.aborted).toBe(true)
      expect(both.reason).toBe('b went')
    })

    it('is aborted at once when a signal already is', () => {
      const a = new AbortController()
      a.abort('early')
      expect(anyOf(a.signal, new AbortController().signal).reason).toBe('early')
    })

    it('still passes the caller’s abort to a hedged read', async () => {
      const budget = withNodes()
      const base = vi.fn(async (_req: Request) => ok())
      const caller = new AbortController()
      await gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST', signal: caller.signal })
      const sent = base.mock.calls[0]?.[0] as unknown as Request
      expect(sent.signal.aborted).toBe(false)
      caller.abort()
      expect(sent.signal.aborted).toBe(true)
    })
  })

  // Wave 15: on live mainnet two repo pages went quiet 2.4 s in and never rendered. The wasm
  // transport puts no deadline on an attempt, so a read sent to a node that takes it and never
  // answers waited forever once the hedge budget was spent.
  describe('a node that takes a request and never answers', () => {
    /** A node that never answers; it only stops when the request is aborted. */
    function silent(...nodes: string[]) {
      return vi.fn(async (req: Request) => {
        if (!nodes.includes(new URL(req.url).origin)) return ok()
        return new Promise<Response>((_, reject) => {
          req.signal.addEventListener('abort', () => reject(req.signal.reason ?? new DOMException('aborted', 'AbortError')))
        })
      })
    }
    /** Spend this window's hedges, as a cold page's first slow reads do. */
    function spendHedges(budget: RequestBudget): void {
      for (let i = 0; i < HEDGE_FLOOR; i++) {
        budget.startHedge(NODE)
        budget.hedgeDone()
      }
    }
    const at = (node: string, method = 'getDocuments'): string => `${node}//org.dash.platform.dapi.v0.Platform/${method}`

    it('answers a read with Unavailable after READ_ANSWER_MS and keeps the node out of rotation', async () => {
      const budget = withNodes()
      budget.setNodes([NODE, OTHER, THIRD])
      spendHedges(budget)
      budget.noteReply(89)
      const base = silent(NODE)
      const gated = gatedFetch(base as unknown as typeof fetch, budget)
      const pending = gated(METHOD, { method: 'POST', headers: { 'grpc-timeout': '15000000u' } })
      await vi.advanceTimersByTimeAsync(READ_ANSWER_MS - 1)
      expect(await settled(pending)).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      const reply = await pending
      expect(reply.headers.get('grpc-status')).toBe('14')
      expect((base.mock.calls[0]?.[0] as Request).signal.aborted).toBe(true)
      expect(budget.isDown(NODE)).toBe(true)
      // The SDK's next attempt to that node is refused at once, without a request.
      expect((await gated(METHOD, { method: 'POST' })).headers.get('grpc-status')).toBe('14')
      expect(base).toHaveBeenCalledTimes(1)
    })

    it('replays the wave-14 hang: an SDK read rotating over its nodes finishes on the next node', async () => {
      const budget = withNodes()
      const nodes = [NODE, OTHER, THIRD]
      budget.setNodes(nodes)
      spendHedges(budget)
      const base = silent(NODE)
      const gated = gatedFetch(base as unknown as typeof fetch, budget)
      // The page's earlier reads answered fast (89 ms median on mainnet).
      expect((await gated(at(THIRD), { method: 'POST' })).headers.get('grpc-status')).toBe('0')
      // The SDK's attempts: one node after another until a reply that is not a refusal.
      const read = (async (): Promise<string> => {
        for (const node of nodes) {
          const reply = await gated(at(node), { method: 'POST', headers: { 'grpc-timeout': '15000000u' } })
          if (reply.headers.get('grpc-status') === '0') return node
        }
        throw new Error('no node answered')
      })()
      await vi.advanceTimersByTimeAsync(READ_ANSWER_MS + 10)
      expect(await settled(read)).toBe(true)
      expect(await read).toBe(OTHER)
    })

    it('cuts off a hedged read when both its node and the hedge stay silent', async () => {
      const budget = withNodes()
      budget.noteReply(89)
      const base = silent(NODE, OTHER, THIRD, FOURTH)
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST' })
      await vi.advanceTimersByTimeAsync(HEDGE_AFTER_MS)
      expect(base).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(READ_ANSWER_MS - HEDGE_AFTER_MS + HEDGE_GRACE_MS)
      expect(await settled(pending)).toBe(true)
      expect((await pending).headers.get('grpc-status')).toBe('14')
      for (const call of base.mock.calls) expect((call[0] as Request).signal.aborted).toBe(true)
      expect(budget.isDown(NODE)).toBe(true)
    })

    it('cuts off a body that stops mid-reply at its grpc-timeout plus DEADLINE_GRACE_MS', async () => {
      const budget = withNodes()
      const base = vi.fn(async (req: Request) => {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array([0, 0, 0, 0, 9]))
            req.signal.addEventListener('abort', () => c.error(req.signal.reason))
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'application/grpc-web+proto' } })
      })
      const reply = await gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST', headers: { 'grpc-timeout': '15000000u' } })
      const reading = reply.arrayBuffer()
      reading.catch(() => undefined)
      await vi.advanceTimersByTimeAsync(15_000 + DEADLINE_GRACE_MS - 1)
      expect(await settled(reading)).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await expect(reading).rejects.toThrow('node did not answer in time')
    })

    it('on a link that has not proven fast, waits for the grpc-timeout instead of cutting a read at READ_ANSWER_MS', async () => {
      const budget = withNodes()
      // A slow link: the last fast reply is older than the window.
      budget.noteReply(89)
      await vi.advanceTimersByTimeAsync(FAILOVER_WINDOW_MS + 1)
      budget.noteReply(6500)
      spendHedges(budget)
      const base = silent(NODE)
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST', headers: { 'grpc-timeout': '15000000u' } })
      await vi.advanceTimersByTimeAsync(READ_ANSWER_MS * 2)
      expect(await settled(pending)).toBe(false)
      await vi.advanceTimersByTimeAsync(15_000 + DEADLINE_GRACE_MS - READ_ANSWER_MS * 2)
      expect((await pending).headers.get('grpc-status')).toBe('14')
    })

    it('never fires at once on a grpc-timeout longer than a timer can hold', async () => {
      const budget = withNodes()
      const base = silent(NODE)
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(at(NODE, 'broadcastStateTransition'), { method: 'POST', headers: { 'grpc-timeout': '99999999H' } })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await settled(pending)).toBe(false)
      expect((base.mock.calls[0]?.[0] as Request).signal.aborted).toBe(false)
    })

    it('gives a state transition only its own grpc-timeout, and the read cutoff never', async () => {
      const budget = withNodes()
      const base = silent(NODE)
      const broadcast = at(NODE, 'broadcastStateTransition')
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(broadcast, { method: 'POST', headers: { 'grpc-timeout': '30S' } })
      await vi.advanceTimersByTimeAsync(30_000 + DEADLINE_GRACE_MS - 1)
      expect(await settled(pending)).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect((await pending).headers.get('grpc-status')).toBe('14')
      expect(base).toHaveBeenCalledTimes(1)
    })

    it('leaves a read the SDK gives minutes (a long reply) to its own bound', async () => {
      const budget = withNodes()
      spendHedges(budget)
      const base = silent(NODE)
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(at(NODE, 'getBlocks'), { method: 'POST', headers: { 'grpc-timeout': '5M' } })
      await vi.advanceTimersByTimeAsync(READ_ANSWER_MS * 2)
      expect(await settled(pending)).toBe(false)
      await vi.advanceTimersByTimeAsync(5 * 60_000 + DEADLINE_GRACE_MS)
      expect((await pending).headers.get('grpc-status')).toBe('14')
    })

    it('does not count the caller’s own abort as a node that did not answer', async () => {
      const budget = withNodes()
      spendHedges(budget)
      const base = silent(NODE)
      const caller = new AbortController()
      const pending = gatedFetch(base as unknown as typeof fetch, budget)(METHOD, { method: 'POST', signal: caller.signal })
      pending.catch(() => undefined)
      await vi.advanceTimersByTimeAsync(1000)
      caller.abort()
      await expect(pending).rejects.toThrow()
      expect(budget.isDown(NODE)).toBe(false)
    })

    it('reads grpc-timeout in every unit gRPC allows', () => {
      const h = (v: string): Headers => new Headers({ 'grpc-timeout': v })
      expect(grpcTimeoutMs(h('15000000u'))).toBe(15_000)
      expect(grpcTimeoutMs(h('8000m'))).toBe(8000)
      expect(grpcTimeoutMs(h('30S'))).toBe(30_000)
      expect(grpcTimeoutMs(h('5M'))).toBe(300_000)
      expect(grpcTimeoutMs(h('1H'))).toBe(3_600_000)
      expect(grpcTimeoutMs(h('20000000n'))).toBe(20)
      expect(grpcTimeoutMs(h('123456789S'))).toBeNull()
      expect(grpcTimeoutMs(h('15s'))).toBeNull()
      expect(grpcTimeoutMs(new Headers())).toBeNull()
    })
  })

  it('passes other requests straight through', async () => {
    const budget = withNodes()
    budget.hold(NODE, Date.now() + 60_000)
    const base = vi.fn(async () => new Response('ok'))
    const gated = gatedFetch(base as unknown as typeof fetch, budget)
    expect(await settled(gated(`${NODE}/`))).toBe(true)
    expect(await settled(gated('https://example.com/pack'))).toBe(true)
    expect(base).toHaveBeenCalledTimes(2)
  })
})
