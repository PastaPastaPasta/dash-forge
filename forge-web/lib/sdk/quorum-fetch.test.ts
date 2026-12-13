import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  independentQuorumRequest,
  isQuorumKeyRequest,
  onQuorumLag,
  QUORUM_CACHE_MAX_AGE_MS,
  QUORUM_FETCH_TIMEOUT_MS,
  QUORUM_LAG_HOLD_MS,
  QUORUM_REUSE_MS,
  quorumFetch,
  quorumLagSince,
  recentQuorumAnswer,
  resetQuorumFetchState,
  type QuorumStorage,
} from './quorum-fetch'

const BASE = 'https://quorums.testnet.networks.dash.org'
const LIST = JSON.stringify({ success: true, data: [{ quorum_hash: '00ab', key: '88c1' }] })

function memory(): QuorumStorage & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) }
}

/** A fetch that answers after `ms` (or never, with `ms` null), honoring its abort signal. */
function slowFetch(ms: number | null, body = LIST, status = 200): typeof fetch {
  return vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const timer = ms === null ? undefined : setTimeout(() => resolve(new Response(body, { status })), ms)
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(new DOMException('The operation was aborted.', 'AbortError'))
      })
    }),
  ) as unknown as typeof fetch
}

afterEach(() => {
  vi.useRealTimers()
  resetQuorumFetchState()
})

describe('isQuorumKeyRequest', () => {
  it('matches only the key lists of the configured service', () => {
    expect(isQuorumKeyRequest(`${BASE}/quorums`, BASE)).toBe(true)
    expect(isQuorumKeyRequest(`${BASE}/previous`, BASE)).toBe(true)
    expect(isQuorumKeyRequest(`${BASE}/masternodes?x=1`, BASE)).toBe(true)
    expect(isQuorumKeyRequest(`${BASE}/other`, BASE)).toBe(false)
    expect(isQuorumKeyRequest('https://quorums.mainnet.networks.dash.org/quorums', BASE)).toBe(false)
    expect(isQuorumKeyRequest('https://68.67.122.3:1443/org.dash.platform.dapi.v0.Platform/getDocuments', BASE)).toBe(false)
    expect(isQuorumKeyRequest(`${BASE}/quorums`, '')).toBe(false)
  })
})

describe('quorumFetch', () => {
  it('a 6 s answer arrives even though the SDK aborts its request at 5 s (the "never loads" repro)', async () => {
    vi.useFakeTimers()
    const storage = memory()
    const f = quorumFetch(slowFetch(6_000), () => BASE, { storage: () => storage, now: () => Date.now() })
    const sdkAbort = new AbortController()
    const answer = f(new Request(`${BASE}/quorums`, { signal: sdkAbort.signal }))
    await vi.advanceTimersByTimeAsync(5_000)
    sdkAbort.abort()
    await vi.advanceTimersByTimeAsync(1_000)
    const response = await answer
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(LIST)
    // kept for the next connect
    expect(storage.map.size).toBe(1)
  })

  it('gives up after QUORUM_FETCH_TIMEOUT_MS when nothing is kept, with a timeout the UI recognizes', async () => {
    vi.useFakeTimers()
    const f = quorumFetch(slowFetch(null), () => BASE, { storage: () => memory(), now: () => Date.now() })
    const answer = f(`${BASE}/quorums`)
    const settled = expect(answer).rejects.toThrow(`timed out after ${QUORUM_FETCH_TIMEOUT_MS / 1000} s`)
    await vi.advanceTimersByTimeAsync(QUORUM_FETCH_TIMEOUT_MS)
    await settled
  })

  it('falls back to the kept keys when the service is too slow or fails, while they are young enough', async () => {
    vi.useFakeTimers()
    const storage = memory()
    let now = 1_000_000
    const onCached = vi.fn()
    const first = quorumFetch(slowFetch(10), () => BASE, { storage: () => storage, now: () => now })(`${BASE}/previous`)
    await vi.advanceTimersByTimeAsync(10)
    await first
    const hung = quorumFetch(slowFetch(null), () => BASE, { storage: () => storage, now: () => now, onCached })
    now += 60_000
    const late = hung(`${BASE}/previous`)
    await vi.advanceTimersByTimeAsync(QUORUM_FETCH_TIMEOUT_MS)
    const kept = await late
    expect(await kept.text()).toBe(LIST)
    // wasm-sdk parses the response's URL; an empty one fails the connect ("url parse").
    expect(kept.url).toBe(`${BASE}/previous`)
    expect(onCached).toHaveBeenCalledWith(1_000_000)

    const failing = quorumFetch(slowFetch(10, 'busy', 503), () => BASE, { storage: () => storage, now: () => now })
    const busy = failing(`${BASE}/previous`)
    await vi.advanceTimersByTimeAsync(10)
    expect(await (await busy).text()).toBe(LIST)

    now += QUORUM_CACHE_MAX_AGE_MS
    const stale = failing(`${BASE}/previous`)
    await vi.advanceTimersByTimeAsync(10)
    const r = await stale
    expect(r.status).toBe(503)
  })

  it("holds the service's own answer for a caller that would fetch it again, never a kept copy", async () => {
    const storage = memory()
    const url = `${BASE}/quorums?fresh`
    let now = 1_000_000
    const ok = quorumFetch(slowFetch(0), () => BASE, { storage: () => storage, now: () => now })
    await ok(url)
    expect(recentQuorumAnswer(url, 60_000, now + 60_000)).toBe(LIST)
    expect(recentQuorumAnswer(url, 60_000, now + 60_001)).toBeNull()
    // A failed request answered from the kept copy leaves the held answer as it was.
    const other = `${BASE}/previous?fresh`
    storage.setItem(`forge.quorumKeys.${other}`, JSON.stringify({ at: now, body: LIST }))
    now += 1
    const failing = quorumFetch(slowFetch(0, 'down', 503), () => BASE, { storage: () => storage, now: () => now })
    expect(await (await failing(other)).text()).toBe(LIST)
    expect(recentQuorumAnswer(other, 60_000, now)).toBeNull()
  })

  it('keeps /previous, whose data is an object ({height, quorums}), not a list', async () => {
    const storage = memory()
    const previous = JSON.stringify({ success: true, data: { height: 1597491, quorums: [{ quorum_hash: '00cd', key: '8566' }] } })
    await quorumFetch(slowFetch(0, previous), () => BASE, { storage: () => storage, now: () => 1 })(`${BASE}/previous`)
    expect(storage.map.get(`forge.quorumKeys.${BASE}/previous`)).toContain('1597491')
  })

  it('never keeps an empty list, and ignores an entry dated in the future', async () => {
    const storage = memory()
    await quorumFetch(slowFetch(0, '{"success":true,"data":[]}'), () => BASE, { storage: () => storage, now: () => 1 })(`${BASE}/quorums`)
    expect(storage.map.size).toBe(0)
    storage.map.set(`forge.quorumKeys.${BASE}/quorums`, JSON.stringify({ at: 10 * 60_000, body: LIST }))
    const failing = quorumFetch(slowFetch(0, 'busy', 503), () => BASE, { storage: () => storage, now: () => 1 })
    expect((await failing(`${BASE}/quorums`)).status).toBe(503)
  })

  it('never keeps an answer that is not a key list, and passes other requests through untouched', async () => {
    const storage = memory()
    const base = slowFetch(0, '{"success":false}')
    const f = quorumFetch(base, () => BASE, { storage: () => storage, now: () => 1 })
    await f(`${BASE}/quorums`)
    expect(storage.map.size).toBe(0)
    const init = { method: 'POST', body: 'x' }
    await f('https://68.67.122.3:1443/org.dash.platform.dapi.v0.Platform/getDocuments', init)
    expect(base).toHaveBeenLastCalledWith('https://68.67.122.3:1443/org.dash.platform.dapi.v0.Platform/getDocuments', init)
  })
})

// Wave 15: after a quorum rotation the mainnet quorum service (behind a CDN that keeps each list
// about 30 s, with no Cache-Control) kept answering the old list; wasm-sdk asked for both lists
// again about once a second (19 pairs in 28 s) and the page showed nothing but a spinner.
describe('a stale quorum list after a rotation', () => {
  const STALE = JSON.stringify({ success: true, data: [{ quorum_hash: '00ab', key: '88c1' }] })
  const CAUGHT_UP = JSON.stringify({ success: true, data: [{ quorum_hash: '00cd', key: '99d2' }, { quorum_hash: '00ab', key: '88c1' }] })
  let n = 0
  /** A service of its own per test: the answers this page got are kept per URL. */
  const service = (): string => `https://quorums-${++n}.example.org`
  /** The CDN's copy: the same stale list, every time. */
  function cdn(body: () => string = () => STALE) {
    return vi.fn(async () => new Response(body(), { status: 200, headers: { 'content-type': 'application/json', 'x-cache': 'Hit from cloudfront' } }))
  }
  const deps = { storage: () => memory(), now: () => Date.now() }

  it('answers a list asked for again at once from the answer just received, without a request', async () => {
    vi.useFakeTimers()
    const base = service()
    const net = cdn()
    const f = quorumFetch(net as unknown as typeof fetch, () => base, deps)
    expect(await (await f(`${base}/quorums`)).text()).toBe(STALE)
    await vi.advanceTimersByTimeAsync(1000)
    const again = await f(`${base}/quorums`)
    expect(await again.text()).toBe(STALE)
    expect(again.url).toBe(`${base}/quorums`)
    expect(net).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(QUORUM_REUSE_MS)
    await f(`${base}/quorums`)
    expect(net).toHaveBeenCalledTimes(2)
  })

  it('says the page waits for the new quorum from the SDK’s first repeat ask, until the list changes', async () => {
    vi.useFakeTimers()
    const base = service()
    let body = STALE
    const f = quorumFetch(cdn(() => body) as unknown as typeof fetch, () => base, deps)
    const changes = vi.fn()
    const off = onQuorumLag(changes)
    await f(`${base}/quorums`)
    expect(quorumLagSince()).toBeNull()
    await vi.advanceTimersByTimeAsync(1000)
    const since = Date.now()
    await f(`${base}/quorums`)
    expect(quorumLagSince()).toBe(since)
    expect(changes).toHaveBeenCalledTimes(1)
    // Still asking: still waiting, since the first ask.
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(1000)
      await f(`${base}/quorums`)
    }
    expect(quorumLagSince()).toBe(since)
    // The service caught up: the status ends with the new list.
    body = CAUGHT_UP
    await vi.advanceTimersByTimeAsync(QUORUM_REUSE_MS)
    expect(await (await f(`${base}/quorums`)).text()).toBe(CAUGHT_UP)
    expect(quorumLagSince()).toBeNull()
    expect(changes).toHaveBeenCalledTimes(2)
    off()
  })

  it('ends the status QUORUM_LAG_HOLD_MS after the SDK stopped asking', async () => {
    vi.useFakeTimers()
    const base = service()
    const f = quorumFetch(cdn() as unknown as typeof fetch, () => base, deps)
    await f(`${base}/quorums`)
    await vi.advanceTimersByTimeAsync(500)
    await f(`${base}/quorums`)
    expect(quorumLagSince()).not.toBeNull()
    await vi.advanceTimersByTimeAsync(QUORUM_LAG_HOLD_MS - 1)
    expect(quorumLagSince()).not.toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(quorumLagSince()).toBeNull()
  })

  it('is not set by the app’s own re-read of the list (the quorum cross-check)', async () => {
    vi.useFakeTimers()
    const base = service()
    const f = quorumFetch(cdn() as unknown as typeof fetch, () => base, deps)
    await f(`${base}/quorums`)
    await vi.advanceTimersByTimeAsync(2000)
    await f(`${base}/quorums`, { signal: independentQuorumRequest(new AbortController().signal) })
    expect(quorumLagSince()).toBeNull()
  })

  it('is not set by a reconnect or by the other lists', async () => {
    vi.useFakeTimers()
    const base = service()
    const f = quorumFetch(cdn() as unknown as typeof fetch, () => base, deps)
    await f(`${base}/quorums`)
    await f(`${base}/previous`)
    await vi.advanceTimersByTimeAsync(1000)
    await f(`${base}/previous`)
    await f(`${base}/masternodes`)
    expect(quorumLagSince()).toBeNull()
    // A reconnect comes 15 s or more after the last one.
    await vi.advanceTimersByTimeAsync(15_000)
    await f(`${base}/quorums`)
    expect(quorumLagSince()).toBeNull()
  })

  it('replays the live loop: 28 s of asks once a second send far fewer requests and show the wait throughout', async () => {
    vi.useFakeTimers()
    const base = service()
    const net = cdn()
    const f = quorumFetch(net as unknown as typeof fetch, () => base, deps)
    await f(`${base}/quorums`)
    await f(`${base}/previous`)
    const seen: (number | null)[] = []
    for (let s = 1; s <= 28; s++) {
      await vi.advanceTimersByTimeAsync(1000)
      await Promise.all([f(`${base}/quorums`), f(`${base}/previous`)])
      seen.push(quorumLagSince())
    }
    // Live: 19 pairs in 28 s, every one the same copy. Now about one pair every QUORUM_REUSE_MS.
    expect(net.mock.calls.length).toBeLessThanOrEqual(2 * (1 + Math.ceil(28_000 / QUORUM_REUSE_MS)))
    expect(seen.every((t) => t !== null && t === seen[0])).toBe(true)
  })
})
