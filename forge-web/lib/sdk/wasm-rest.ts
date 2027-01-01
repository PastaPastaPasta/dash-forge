/**
 * The rest of the Platform SDK's WebAssembly.
 *
 * The hosted builds split the SDK by function (`scripts/wasm-split.cjs`): a page waits only for the
 * functions reading runs, and this loads the others, in a few files. That happens once the page is quiet
 * ({@link loadRestWhenQuiet}), or at once for a caller about to need them (signing in, every write:
 * {@link loadRest}).
 *
 * A function called before its file is in is not an error: its stub calls {@link loadNow}, which loads
 * that file on the spot, holding the page while it downloads. The stub's caller never sees a
 * difference, unless that download fails. Nothing can be told through the SDK's own code, so the SDK is
 * then given up until the page is loaded again ({@link onRestLost}). A browser that cannot compile that
 * much on the spot is given the whole SDK before its first read instead ({@link canLoadNow}), as every
 * browser was before the split.
 */

import { pageReading } from '../page-reads'
import { downloadFailure, fetchAndCompile } from './wasm-fetch'

/** One file of the rest: where it is, and the SDK's note that it is in. */
interface RestFile {
  readonly url: string
  readonly ready: WebAssembly.Global
}

interface Rest {
  readonly imports: WebAssembly.Imports
  readonly files: readonly RestFile[]
}

/** How long the network must be quiet before the rest starts downloading, and the longest it is put off. */
const QUIET_MS = 2_000
const QUIET_MAX_MS = 15_000
/** The longest it waits for a page that is still reading what it shows ({@link pageReading}). */
const READS_MAX_MS = 60_000
/** Waits before each new try of a failed download. */
const RETRY_MS: readonly number[] = [2_000, 8_000]

/**
 * `(module (import "l" "l" (func)) (export "l" (func 0)))`: a table only takes functions that came out
 * of a wasm module, so the loader goes through this one.
 */
const LOADER_MODULE = new Uint8Array([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 2, 7, 1, 1, 0x6c, 1, 0x6c, 0, 0, 7, 5, 1, 1, 0x6c, 0, 0,
])

let rest: Rest | null = null
let loading: Promise<void> | null = null

const isIn = (file: RestFile): boolean => file.ready.value === 1
const loaded = (): boolean => rest === null || rest.files.every(isIn)

/**
 * Chrome before 114 compiles at most 4 KB on the spot on the main thread. A module a little larger than
 * that, and otherwise empty, tells.
 */
export function canLoadNow(): boolean {
  if (typeof XMLHttpRequest === 'undefined') return false
  const size = 5_000
  const padded = new Uint8Array(8 + 3 + size)
  padded.set([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0, (size & 0x7f) | 0x80, size >> 7])
  try {
    return new WebAssembly.Module(padded) instanceof WebAssembly.Module
  } catch {
    return false
  }
}

/** `url`'s bytes, holding the page until they are in. */
function bytesNow(url: string): Uint8Array {
  const request = new XMLHttpRequest()
  request.open('GET', url, false)
  request.overrideMimeType('text/plain; charset=x-user-defined')
  request.send()
  if (request.status !== 200) throw new Error(`the Platform SDK download failed (HTTP ${request.status})`)
  const text = request.responseText
  const bytes = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff
  return bytes
}

/** What stopped an SDK that is {@link restLost}. */
export const REST_LOST = 'the Platform SDK download failed part way'

let lost = false
let whenLost: () => void = () => undefined

/** Whether the SDK stopped for good because a function it needed could not be downloaded. */
export const restLost = (): boolean => lost

/** `listener` is told when {@link restLost} turns true. */
export function onRestLost(listener: () => void): void {
  whenLost = listener
}

/** Load one file on the spot: what a stub calls. */
function loadNow(held: Rest, file: RestFile): void {
  if (isIn(file)) return
  performance.mark('forge:sdk-on-the-spot')
  // While the rest is downloading, not its own URL: the browser would hold a second request for the same
  // one. Nor the one that just failed, whose answer it may have kept.
  const tries = [loading === null ? file.url : `${file.url}?now`, `${file.url}?again`]
  for (const [i, url] of tries.entries()) {
    try {
      new WebAssembly.Instance(new WebAssembly.Module(bytesNow(url) as BufferSource), held.imports)
      file.ready.value = 1
      return
    } catch (e) {
      if (i < tries.length - 1) continue
      // This leaves the SDK's code half way through a call, and what it was asked for never answers.
      lost = true
      whenLost()
      throw e
    }
  }
}

async function load(held: Rest, file: RestFile): Promise<void> {
  for (let attempt = 0; !isIn(file); attempt++) {
    try {
      // Content-hashed, so a cached copy is never stale, but it can be another answer kept under this name.
      // Low: behind whatever the page is reading.
      const options = { cache: attempt === 0 ? 'force-cache' : 'reload', priority: 'low' } as RequestInit
      const compiled = await fetchAndCompile(file.url, 0, undefined, { fetchImpl: (url, init) => fetch(url, { ...init, ...options }) })
      if (isIn(file)) return
      await WebAssembly.instantiate(compiled, held.imports)
      file.ready.value = 1
    } catch (e) {
      if (isIn(file)) return
      const wait = RETRY_MS[attempt]
      if (wait === undefined) throw downloadFailure(e)
      await new Promise((r) => setTimeout(r, wait))
    }
  }
}

/** Load the rest of the SDK now, without holding the page; at once when there is none, or it is in. */
export function loadRest(): Promise<void> {
  // A write on an SDK that stopped half way could hang with the nonce it took.
  if (lost) return Promise.reject(new Error(REST_LOST))
  if (loaded()) return Promise.resolve()
  if (loading === null) {
    const held = rest!
    const run = Promise.all(held.files.map((file) => load(held, file))).then(() => {
      if (lost) throw new Error(REST_LOST)
    })
    loading = run
    run.catch(() => {
      if (loading === run) loading = null
    })
  }
  return loading
}

/**
 * The first module is running: put the loaders where its stubs look for them. `exports` are that module's,
 * and `urls` the rest. Nothing to do for an SDK that was not split.
 */
export async function attachRest(exports: object, urls: readonly (string | URL)[]): Promise<void> {
  const split = exports as Readonly<Record<string, unknown>>
  const table = split['forge:split']
  if (!(table instanceof WebAssembly.Table)) return
  const files = urls.map((url, k): RestFile => ({ url: String(url), ready: split[`forge:ready${k}`] as WebAssembly.Global }))
  const held: Rest = { imports: { sdk: split as WebAssembly.ModuleImports }, files }
  rest = held
  loading = null
  const loader = new WebAssembly.Module(LOADER_MODULE)
  files.forEach((file, k) => {
    const { l } = new WebAssembly.Instance(loader, { l: { l: () => loadNow(held, file) } }).exports
    table.set(k, l as unknown as never)
  })
  if (!canLoadNow()) await loadRest()
}

/**
 * Load the rest once no request has finished for {@link QUIET_MS}, or after {@link QUIET_MAX_MS}, and not
 * while the page is still reading what it shows: the download must not compete with the page's own. Left alone on a connection asked to save data, where
 * it loads when it is needed.
 */
export function loadRestWhenQuiet(): void {
  if (loaded() || typeof window === 'undefined' || typeof PerformanceObserver === 'undefined') return
  const connection = (navigator as { connection?: { saveData?: boolean } }).connection
  if (connection?.saveData === true) return
  const began = Date.now()
  const putOff = (): boolean => pageReading() && Date.now() - began < READS_MAX_MS
  let timer: ReturnType<typeof setTimeout> | undefined
  let latest: ReturnType<typeof setTimeout> | undefined
  const start = (): void => {
    clearTimeout(timer)
    clearTimeout(latest)
    observer.disconnect()
    loadRest().catch(() => undefined)
  }
  const arm = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => (putOff() ? arm() : start()), QUIET_MS)
  }
  const armLatest = (): void => {
    latest = setTimeout(() => (putOff() ? armLatest() : start()), QUIET_MAX_MS)
  }
  armLatest()
  const observer = new PerformanceObserver(arm)
  observer.observe({ type: 'resource' })
  arm()
}
