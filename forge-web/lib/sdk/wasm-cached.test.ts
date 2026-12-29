/** A repeat visit compiles the wasm from the HTTP cache, and falls back to the download when it cannot. */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { compileCached } from './wasm-fetch'

const PARTS = ['/x.0.wasm', '/x.1.wasm']
const SEEN = 'forge.sdkDownloaded.v1'
const compile = async (r: Response): Promise<WebAssembly.Module> =>
  ({ bytes: [...new Uint8Array(await r.arrayBuffer())], type: r.headers.get('content-type') }) as unknown as WebAssembly.Module
const part = async (u: string | URL | Request): Promise<Response> => new Response(new Uint8Array(String(u).endsWith('.0.wasm') ? [1, 2] : [3]))
const kept = new Map<string, string>()
vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) })
beforeEach(() => {
  kept.clear()
  kept.set(SEEN, PARTS[0]!)
})

describe('compileCached', () => {
  it('joins the cached parts in order, asking only the cache', async () => {
    const fetchImpl = vi.fn(part)
    expect(await compileCached(PARTS, { fetchImpl, compile })).toEqual({ bytes: [1, 2, 3], type: 'application/wasm' })
    for (const [, init] of fetchImpl.mock.calls as unknown as [unknown, RequestInit][]) expect(init).toMatchObject({ cache: 'only-if-cached', mode: 'same-origin' })
  })

  it('asks for nothing on a first visit, or after a release changed the wasm', async () => {
    const fetchImpl = vi.fn(part)
    kept.set(SEEN, '/old.0.wasm')
    expect(await compileCached(PARTS, { fetchImpl, compile })).toBeNull()
    kept.clear()
    expect(await compileCached(PARTS, { fetchImpl, compile })).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('is null when a part is gone, the read stalls, or it does not compile', async () => {
    const gone = vi.fn(async (u: string | URL | Request) => (String(u).endsWith('.1.wasm') ? new Response(null, { status: 504 }) : part(u)))
    expect(await compileCached(PARTS, { fetchImpl: gone, compile })).toBeNull()
    expect(kept.get(SEEN)).toBe(PARTS[0])
    const stalls = vi.fn((_u: unknown, init?: RequestInit) => new Promise<Response>((_, no) => init!.signal!.addEventListener('abort', () => no(new Error('aborted')))))
    expect(await compileCached(PARTS, { fetchImpl: stalls as unknown as typeof fetch, compile, cachedMs: 5 })).toBeNull()
    // Not waited for on the next visit too.
    expect(kept.has(SEEN)).toBe(false)
    kept.set(SEEN, PARTS[0]!)
    const bad = async (): Promise<WebAssembly.Module> => { throw new WebAssembly.CompileError('bad magic') }
    expect(await compileCached(PARTS, { fetchImpl: part, compile: bad })).toBeNull()
  })
})
