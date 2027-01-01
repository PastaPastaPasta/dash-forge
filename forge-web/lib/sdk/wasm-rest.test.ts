/** The part of a split SDK a page does not wait for: loaded when asked, when quiet, or on the spot. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { noteRead } from '../page-reads'
import { attachRest, canLoadNow, loadRest, loadRestWhenQuiet, onRestLost, restLost } from './wasm-rest'

/** The smallest valid module. */
const EMPTY = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])
const URLS = ['/sdk.1.wasm', '/sdk.2.wasm']

const firstFile = () => {
  const table = new WebAssembly.Table({ element: 'anyfunc', initial: 3 })
  const ready = [0, 1].map(() => new WebAssembly.Global({ value: 'i32', mutable: true }, 0))
  return { table, ready: () => ready.map((g) => g.value), exports: { 'forge:split': table, 'forge:ready0': ready[0], 'forge:ready1': ready[1] } }
}
/** What the stub of a function in file `k` does. */
const callStub = (table: WebAssembly.Table, k = 0): void => (table.get(k) as () => void)()

let asked: string[] = []
/** What the next requests answer; then 200. */
let statuses: number[] = []
beforeEach(() => {
  asked = []
  statuses = []
  vi.stubGlobal('XMLHttpRequest', class {
    status = 0
    responseText = ''
    open(_method: string, url: string, async: boolean) {
      expect(async).toBe(false)
      asked.push(url)
    }
    overrideMimeType() {}
    send() {
      this.status = statuses.shift() ?? 200
      // As the x-user-defined charset gives it: bytes past 0x7f come back in a private range.
      this.responseText = Array.from(EMPTY, (b) => String.fromCharCode(b > 0x7f ? 0xf700 + b : b)).join('')
    }
  })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.restoreAllMocks()
  if (restLost()) return
  await attachRest(firstFile().exports, [])
  vi.stubGlobal('fetch', vi.fn())
  await loadRest()
  vi.unstubAllGlobals()
})

describe('loadRest', () => {
  it('downloads every file once, and then says the rest is in', async () => {
    const { ready, exports } = firstFile()
    const fetched = vi.fn(async () => new Response(EMPTY))
    vi.stubGlobal('fetch', fetched)
    await attachRest(exports, URLS)
    expect(ready()).toEqual([0, 0])
    await Promise.all([loadRest(), loadRest()])
    await loadRest()
    expect(ready()).toEqual([1, 1])
    expect(fetched.mock.calls.map(([url]: unknown[]) => url)).toEqual(URLS)
  })

  it('tries a failed download again past the cache, and lets a later call start over', async () => {
    vi.useFakeTimers()
    const { ready, exports } = firstFile()
    // A host may answer a missing file with a page, which a cache then keeps under its name.
    const fetched = vi.fn(async (_url: string, _init: RequestInit) => new Response('<html>', { status: 404 }))
    vi.stubGlobal('fetch', fetched)
    await attachRest(exports, ['/sdk.1.wasm'])
    const failed = expect(loadRest()).rejects.toThrow('the Platform SDK download failed (HTTP 404)')
    await vi.advanceTimersByTimeAsync(10_000)
    await failed
    expect(fetched.mock.calls.map(([, init]) => init.cache)).toEqual(['force-cache', 'reload', 'reload'])
    vi.useRealTimers()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(EMPTY)))
    await loadRest()
    expect(ready()).toEqual([1, 0])
  })

  it('gives up a download that stops, and tries it again', async () => {
    vi.useFakeTimers()
    const { ready, exports } = firstFile()
    const fetched = vi
      .fn(async () => new Response(EMPTY))
      .mockImplementationOnce(((_url: string, init: RequestInit) =>
        new Promise((_, no) => init.signal!.addEventListener('abort', () => no(new DOMException('aborted', 'AbortError'))))) as never)
    vi.stubGlobal('fetch', fetched)
    await attachRest(exports, ['/sdk.1.wasm'])
    const loading = loadRest()
    await vi.advanceTimersByTimeAsync(63_000)
    vi.useRealTimers()
    await loading
    expect(ready()).toEqual([1, 0])
  })

  it('has nothing to do for an SDK that is one file', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('asked'))))
    await attachRest({ memory: {} }, [])
    await expect(loadRest()).resolves.toBeUndefined()
  })
})

describe('a stub called before the rest is in', () => {
  it('loads the file it is in on the spot, once, and no other', async () => {
    const { table, ready, exports } = firstFile()
    await attachRest(exports, URLS)
    callStub(table, 1)
    expect(ready()).toEqual([0, 1])
    callStub(table, 1)
    expect(asked).toEqual(['/sdk.2.wasm'])
    const fetched = vi.fn(async () => new Response(EMPTY))
    vi.stubGlobal('fetch', fetched)
    await loadRest()
    expect(ready()).toEqual([1, 1])
    expect(fetched.mock.calls.map(([url]: unknown[]) => url)).toEqual(['/sdk.1.wasm'])
  })

  it('does not wait behind the download already running', async () => {
    const { table, ready, exports } = firstFile()
    let answer: (r: Response) => void = () => undefined
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((r) => { answer = r })))
    await attachRest(exports, ['/sdk.1.wasm'])
    const loading = loadRest()
    callStub(table)
    expect(asked).toEqual(['/sdk.1.wasm?now'])
    answer(new Response(EMPTY))
    await loading
    expect(ready()).toEqual([1, 0])
  })

  it('tries again past the answer it got', async () => {
    const { table, ready, exports } = firstFile()
    await attachRest(exports, ['/sdk.1.wasm'])
    statuses = [404]
    callStub(table)
    expect(asked).toEqual(['/sdk.1.wasm', '/sdk.1.wasm?again'])
    expect(ready()).toEqual([1, 0])
    expect(restLost()).toBe(false)
  })

  it('is never met in a browser that cannot compile on the spot: it waits for everything first', async () => {
    const { ready, exports } = firstFile()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(EMPTY)))
    vi.stubGlobal('XMLHttpRequest', undefined)
    expect(canLoadNow()).toBe(false)
    await attachRest(exports, URLS)
    expect(ready()).toEqual([1, 1])
  })
})

describe('loadRestWhenQuiet', () => {
  let finished: () => void = () => undefined
  const page = (saveData = false) => {
    vi.useFakeTimers()
    const fetched = vi.fn(async () => new Response(EMPTY))
    vi.stubGlobal('fetch', fetched)
    vi.stubGlobal('window', {})
    vi.stubGlobal('navigator', { connection: { saveData } })
    vi.stubGlobal('PerformanceObserver', class {
      constructor(report: () => void) { finished = report }
      observe() {}
      disconnect() {}
    })
    return fetched
  }

  it('waits for two seconds without a finished request', async () => {
    const fetched = page()
    await attachRest(firstFile().exports, URLS)
    loadRestWhenQuiet()
    await vi.advanceTimersByTimeAsync(1_500)
    finished()
    await vi.advanceTimersByTimeAsync(1_500)
    expect(fetched).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(600)
    expect(fetched).toHaveBeenCalledTimes(2)
  })

  it('is put off for fifteen seconds at most', async () => {
    const fetched = page()
    await attachRest(firstFile().exports, URLS)
    loadRestWhenQuiet()
    for (let i = 0; i < 14; i++) {
      await vi.advanceTimersByTimeAsync(1_000)
      finished()
    }
    expect(fetched).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_100)
    expect(fetched).toHaveBeenCalledTimes(2)
  })

  it('waits for a page that is still reading what it shows, a minute at most', async () => {
    const fetched = page()
    await attachRest(firstFile().exports, URLS)
    const ended = noteRead('content')
    loadRestWhenQuiet()
    await vi.advanceTimersByTimeAsync(40_000)
    expect(fetched).not.toHaveBeenCalled()
    ended()
    await vi.advanceTimersByTimeAsync(2_100)
    expect(fetched).toHaveBeenCalledTimes(2)
  })

  it('does not wait for ever on a read that never ends', async () => {
    const fetched = page()
    await attachRest(firstFile().exports, URLS)
    const ended = noteRead('content')
    loadRestWhenQuiet()
    await vi.advanceTimersByTimeAsync(62_100)
    expect(fetched).toHaveBeenCalledTimes(2)
    ended()
  })

  it('leaves it until it is needed when the reader asked to save data', async () => {
    const fetched = page(true)
    await attachRest(firstFile().exports, URLS)
    loadRestWhenQuiet()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(fetched).not.toHaveBeenCalled()
  })
})

it('says so when a file it needs cannot be downloaded: the call it stopped never answers', async () => {
  const { table, exports } = firstFile()
  await attachRest(exports, ['/sdk.1.wasm'])
  const told = vi.fn()
  onRestLost(told)
  statuses = [404, 404]
  expect(() => callStub(table)).toThrow('HTTP 404')
  expect(told).toHaveBeenCalledTimes(1)
  expect(restLost()).toBe(true)
  await expect(loadRest()).rejects.toThrow('part way')
})
