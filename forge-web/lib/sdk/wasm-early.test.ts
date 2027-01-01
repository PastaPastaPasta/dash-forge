/** The wasm the page's head started: taken once, with its progress, and never the last word. */

import { afterEach, describe, expect, it, vi } from 'vitest'

import { compileEarly, type DownloadProgress, type EarlyStart } from './wasm-fetch'

const MODULE = { early: true } as unknown as WebAssembly.Module
const noStall = { stallMs: 60_000 }

/** An early start whose download gives `chunks`, and whose module settles as `module` does. */
function early(chunks: number[], module: Promise<WebAssembly.Module>, over: Partial<EarlyStart> = {}): EarlyStart {
  module.catch(() => undefined)
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const n of chunks) c.enqueue(new Uint8Array(n))
      c.close()
    },
  })
  return { url: '/x.0.wasm', module, copy: Promise.resolve(new Response(body)), abort: vi.fn(), ...over }
}

afterEach(() => vi.useRealTimers())

describe('compileEarly', () => {
  it('gives the module, and shows a download that takes a while, to its end', async () => {
    vi.useFakeTimers()
    const seen: DownloadProgress[] = []
    let compiled: (m: WebAssembly.Module) => void = () => undefined
    let more: (n: number) => void = () => undefined
    const body = new ReadableStream<Uint8Array>({ start(c) { more = (n) => c.enqueue(new Uint8Array(n)) } })
    const run = compileEarly(early([], new Promise((r) => { compiled = r }), { copy: Promise.resolve(new Response(body)) }), 12, (p) => seen.push(p), noStall)
    more(3)
    await vi.advanceTimersByTimeAsync(100)
    expect(seen).toEqual([])
    await vi.advanceTimersByTimeAsync(400)
    more(4)
    await vi.advanceTimersByTimeAsync(0)
    expect(seen.map((p) => p.loaded)).toEqual([3, 7])
    compiled(MODULE)
    expect(await run).toBe(MODULE)
    // The end, though not every byte was counted: the connect follows it.
    expect(seen.at(-1)).toEqual({ loaded: 12, total: 12 })
  })

  it('shows a server that never answers', async () => {
    vi.useFakeTimers()
    const seen: DownloadProgress[] = []
    void compileEarly(early([], new Promise(() => undefined), { copy: new Promise(() => undefined) }), 12, (p) => seen.push(p), noStall)
    await vi.advanceTimersByTimeAsync(500)
    expect(seen).toEqual([{ loaded: 0, total: 12 }])
  })

  it('shows no download when the browser had it', async () => {
    vi.useFakeTimers()
    const seen: DownloadProgress[] = []
    expect(await compileEarly(early([3, 4, 5], Promise.resolve(MODULE)), 12, (p) => seen.push(p), noStall)).toBe(MODULE)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(seen).toEqual([])
  })

  it('is null when the head started nothing, or its download failed', async () => {
    expect(await compileEarly(null, 1)).toBeNull()
    const failed = Promise.reject(new TypeError('Failed to fetch'))
    const copy = Promise.reject(new TypeError('Failed to fetch'))
    expect(await compileEarly(early([], failed, { copy }), 1, undefined, noStall)).toBeNull()
  })

  it('gives up a download that stops', async () => {
    vi.useFakeTimers()
    let fail: (e: Error) => void = () => undefined
    const stuck = new Promise<WebAssembly.Module>((_, no) => { fail = no })
    const abort = vi.fn(() => fail(new DOMException('aborted', 'AbortError')))
    const run = compileEarly(early([], stuck, { copy: new Promise(() => undefined), abort }), 1, undefined, { stallMs: 5_000 })
    await vi.advanceTimersByTimeAsync(4_500)
    expect(abort).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(abort).toHaveBeenCalled()
    expect(await run).toBeNull()
  })
})
