/**
 * The Platform SDK's WebAssembly, fetched on its own (D-025).
 *
 * The published `@dashevo/evo-sdk` bundle inlines the 23 MB wasm as a base64 gzip string, so
 * the whole SDK was one ~8 MB (gzipped) JS chunk: webpack's chunk-load timeout killed it on a
 * slow link, it could not report progress, and a failed load could not be retried.
 * `next.config.js` builds the SDK from its unbundled modules instead, with `wasm-shim.ts` in
 * place of its wasm loader, and this module fetches the `.wasm` as a separate static asset: a
 * plain `fetch` (no chunk timeout), counted as it streams in (progress), compiled while it
 * downloads (`compileStreaming`), content-hashed and cacheable, and fetched again by the next
 * call after a failure.
 *
 * The hosted builds split it by function (`scripts/split-wasm.mjs`): this fetches the first file, all a
 * page needs to read, and `wasm-rest.ts` loads the others afterwards.
 */

import { isClientErrorDownload, isDownloadFailure } from './unreachable'

/** Download progress in bytes of wasm received (after any transfer encoding is undone). */
export interface DownloadProgress {
  readonly loaded: number
  /** The wasm's size, recorded at build time; 0 when unknown. */
  readonly total: number
}

/** A download that receives nothing for this long is abandoned (the next call starts over). */
const STALL_MS = 60_000

/** The byte size of what a page waits for (the first file), recorded by `next.config.js` at build time. */
const WASM_BYTES = Number(process.env.FORGE_WASM_SDK_BYTES) || 0

/** How many files the build split the wasm into (`scripts/sdk-profile.cjs`); 1 is the whole SDK. */
const WASM_FILES = Number(process.env.FORGE_WASM_SDK_FILES) || 1

export interface FetchWasmOptions {
  readonly fetchImpl?: typeof fetch
  readonly stallMs?: number
  readonly compile?: (response: Response) => Promise<WebAssembly.Module>
}

/**
 * `fetch`, except that a `file:` URL is read from disk. Outside webpack (vitest in Node, which
 * runs the live tests) `new URL(…, import.meta.url)` stays a `file:` URL, and Node's `fetch`
 * does not implement that scheme. The browser only ever sees the http(s) asset URL.
 */
const defaultFetch: typeof fetch = async (input, init) => {
  // Only an explicit file: URL goes to disk; a relative or http(s) URL is always fetched.
  const href = input instanceof Request ? input.url : String(input)
  if (!href.startsWith('file:')) return fetch(input, init)
  const { readFile } = await import(/* webpackIgnore: true */ 'node:fs/promises')
  return new Response(await readFile(new URL(href)))
}

async function compileResponse(response: Response): Promise<WebAssembly.Module> {
  if (typeof WebAssembly.compileStreaming === 'function') return WebAssembly.compileStreaming(response)
  return WebAssembly.compile(await response.arrayBuffer())
}

/**
 * Fetch `url` and compile it as it streams in, reporting each chunk to `onProgress`. Rejects on an
 * HTTP error, a network error, or `stallMs` without a byte.
 */
export async function fetchAndCompile(
  url: string | URL,
  total: number,
  onProgress?: (p: DownloadProgress) => void,
  { fetchImpl = defaultFetch, stallMs = STALL_MS, compile = compileResponse }: FetchWasmOptions = {},
): Promise<WebAssembly.Module> {
  const controller = new AbortController()
  let stalled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      stalled = true
      controller.abort()
    }, stallMs)
  }
  arm()
  let loaded = 0
  // Reported before the request, so a server that never answers still shows the download view.
  onProgress?.({ loaded, total })
  try {
    const response = await fetchImpl(url, { signal: controller.signal })
    if (!response.ok || response.body === null) {
      throw new Error(`the Platform SDK download failed (HTTP ${response.status})`)
    }
    const counted = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, out) {
          loaded += chunk.byteLength
          arm()
          onProgress?.({ loaded, total })
          out.enqueue(chunk)
        },
      }),
    )
    // Set the type here rather than trusting the host: `compileStreaming` needs application/wasm.
    return await compile(new Response(counted, { headers: { 'content-type': 'application/wasm' } }))
  } catch (e) {
    if (stalled) throw new Error(`the Platform SDK download stalled (nothing received for ${Math.round(stallMs / 1000)} s)`)
    throw e
  } finally {
    clearTimeout(timer)
    // The body is read after a success; after a failure this stops whatever is still downloading.
    controller.abort()
  }
}

/**
 * The URLs of a wasm the build split into `count` files: `name.0.wasm`, `name.1.wasm`, … As
 * strings: webpack's asset URL is its own relative-URL object, whose `href` is a path.
 */
export function wasmFileUrls(url: URL, count: number): (string | URL)[] {
  if (count <= 1) return [url]
  return Array.from({ length: count }, (_, i) => url.href.replace(/\.wasm$/, `.${i}.wasm`))
}

/** Where a page notes the wasm this browser has downloaded: its first file's URL (content-hashed). */
const SEEN_KEY = 'forge.sdkDownloaded.v1'
/** A cached wasm is read well within this; past it the cache no longer holds it all. */
const CACHED_MS = 2_500

function seenUrl(): string | null {
  try {
    return localStorage.getItem(SEEN_KEY)
  } catch {
    return null
  }
}

function noteSeen(url: string | null): void {
  try {
    if (url === null) localStorage.removeItem(SEEN_KEY)
    else localStorage.setItem(SEEN_KEY, url)
  } catch {
    // No storage: the next visit reads it as a first one does.
  }
}

/**
 * Compile the wasm from the browser's HTTP cache, when an earlier visit downloaded this very file: null
 * when it is not there any more, for {@link fetchAndCompile} to download. The compiler reads the cached
 * response natively: streaming it through the page's own code held the main thread while the page was
 * starting. No progress is reported: nothing is downloaded.
 */
export async function compileCached(
  url: string | URL,
  { fetchImpl = fetch, compile = compileResponse, cachedMs = CACHED_MS }: FetchWasmOptions & { readonly cachedMs?: number } = {},
): Promise<WebAssembly.Module | null> {
  if (seenUrl() !== String(url)) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), cachedMs)
  const type = 'application/wasm'
  try {
    const response = await fetchImpl(url, { cache: 'only-if-cached', mode: 'same-origin', signal: controller.signal })
    if (!response.ok) throw new Error(`not cached (HTTP ${response.status})`)
    return await compile(new Response(await response.blob(), { headers: { 'content-type': type } }))
  } catch {
    // Too slow a disk: not waited for on the next visit too.
    if (controller.signal.aborted) noteSeen(null)
    controller.abort()
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * What the script in the page's head left (`scripts/preload-sdk.mjs` `earlyStart`): the wasm, compiling
 * as it downloads since before the page's own code ran.
 */
export interface EarlyStart {
  readonly url: string
  readonly module: Promise<WebAssembly.Module>
  /** A second reading of the same download, for its progress. */
  readonly copy: Promise<Response>
  readonly abort: () => void
}

/** How often a download that reports no end is looked at for a stall. */
const STALL_CHECK_MS = 1_000
/** A download over sooner than this (the browser had it) is not shown. */
const SHOWN_AFTER_MS = 400

/** The early start of `url`, once: a later attempt downloads it itself. */
function takeEarly(url: string | URL): EarlyStart | null {
  const page = globalThis as { __forgeSdk?: EarlyStart }
  const early = page.__forgeSdk
  delete page.__forgeSdk
  return early?.url === String(url) ? early : null
}

/**
 * The module the page's head started, with the download's progress: null when it started none, or when
 * that failed or stalled, for {@link fetchAndCompile} to download.
 */
export async function compileEarly(
  early: EarlyStart | null,
  total: number,
  onProgress?: (p: DownloadProgress) => void,
  { stallMs = STALL_MS }: Pick<FetchWasmOptions, 'stallMs'> = {},
): Promise<WebAssembly.Module | null> {
  if (early === null) return null
  let loaded = 0
  let heard = Date.now()
  let over = false
  let shown = false
  const report = (): void => onProgress?.({ loaded, total })
  const show = setTimeout(() => {
    shown = true
    report()
  }, SHOWN_AFTER_MS)
  const watch = setInterval(() => {
    if (Date.now() - heard > stallMs) early.abort()
  }, Math.min(STALL_CHECK_MS, stallMs))
  const count = async (): Promise<void> => {
    const reader = (await early.copy).body?.getReader()
    if (reader === undefined) return
    while (!over) {
      const { done, value } = await reader.read()
      if (done) return
      loaded += value.byteLength
      heard = Date.now()
      if (shown && !over) report()
    }
    await reader.cancel()
  }
  count().catch(() => undefined)
  try {
    const compiled = await early.module
    // The download is over, whatever was counted of it.
    if (shown) onProgress?.({ loaded: total, total })
    return compiled
  } catch {
    return null
  } finally {
    over = true
    clearTimeout(show)
    clearInterval(watch)
  }
}

/** Waits before each automatic retry of a failed download (L-19). */
export const DOWNLOAD_RETRY_MS: readonly number[] = [1_000, 3_000]

/**
 * {@link fetchAndCompile}, retried after a transient failure: a reset connection or a stream
 * that errors mid-body ("Failed to read from a ReadableStream", a QUIC reset on a cold profile)
 * usually succeeds at once on a second try. An HTTP 4xx is not transient and is not retried.
 */
export async function fetchAndCompileWithRetry(
  url: string | URL,
  total: number,
  onProgress?: (p: DownloadProgress) => void,
  options: FetchWasmOptions & { readonly retryMs?: readonly number[] } = {},
): Promise<WebAssembly.Module> {
  const waits = options.retryMs ?? DOWNLOAD_RETRY_MS
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetchAndCompile(url, total, onProgress, options)
    } catch (e) {
      // Not worth another download: a client error (except timeout / too many requests), or a
      // body that is not wasm (a stale deploy serving HTML), which fails the same way again.
      const permanent =
        (typeof WebAssembly !== 'undefined' && e instanceof WebAssembly.CompileError) ||
        isClientErrorDownload(e)
      const wait = waits[attempt]
      if (permanent || wait === undefined) throw e
      await new Promise((r) => setTimeout(r, wait))
    }
  }
}

const listeners = new Set<(p: DownloadProgress) => void>()

/** Follow the SDK download's progress. Returns the unsubscribe. */
export function onWasmProgress(listener: (p: DownloadProgress) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

let compiled: Promise<WebAssembly.Module> | null = null
/**
 * `e` named as a failed download, so the connect's failure copy says what did not arrive. A body that is
 * not wasm (a stale deploy) is not one: it keeps its own error.
 */
export function downloadFailure(e: unknown): unknown {
  if (isDownloadFailure(e) || e instanceof WebAssembly.CompileError) return e
  return new Error(`the Platform SDK download failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e })
}

/** A counter bumped for each download {@link compileWasm} starts. */
let runs = 0
/** The download {@link compileWasm} last started is still running. */
let running = false

/**
 * Which download a call to {@link compileWasm} now would join: the one in flight (its number), or
 * 0 when none is and the call starts a new one. A caller that joined a download started before the
 * reader asked (the page's own, retrying with backoff while the network was down) can tell its
 * failure from one of its own and start a fresh download ({@link loadSdkLibrary}).
 */
export function wasmDownloadInFlight(): number {
  return running ? runs : 0
}

/** The SDK's files, the one a page waits for first. */
function sdkFiles(): (string | URL)[] {
  // webpack emits the file as a hashed static asset and rewrites this to its URL (a
  // `new URL` specifier is a URL, so the path is relative, not a package name).
  return wasmFileUrls(new URL('../../node_modules/@dashevo/wasm-sdk/dist/raw/wasm_sdk_bg.wasm', import.meta.url), WASM_FILES)
}

/** The files the page does not wait for ({@link attachRest}); none when the SDK is one file. */
export function restOfSdk(): (string | URL)[] {
  return sdkFiles().slice(1)
}

/**
 * The compiled SDK wasm, downloaded once per page. A failed attempt is forgotten, so the next
 * call downloads again.
 */
export function compileWasm(): Promise<WebAssembly.Module> {
  if (compiled === null) {
    const url = sdkFiles()[0]!
    const download = async (): Promise<WebAssembly.Module> => {
      const report = (p: DownloadProgress): void => listeners.forEach((l) => l(p))
      const early = await compileEarly(takeEarly(url), WASM_BYTES, report)
      if (early !== null) {
        noteSeen(String(url))
        return early
      }
      const tried = seenUrl() === String(url)
      const cached = await compileCached(url)
      if (cached !== null) return cached
      const wasm = await fetchAndCompileWithRetry(url, WASM_BYTES, report)
      const slow = tried && seenUrl() === null
      if (!slow) noteSeen(String(url))
      return wasm
    }
    const run = download().catch((e: unknown) => {
      throw downloadFailure(e)
    })
    compiled = run
    runs += 1
    running = true
    const settled = (): void => {
      if (compiled === run) running = false
    }
    run.then(settled, settled)
    run.catch(() => {
      if (compiled === run) compiled = null
    })
  }
  return compiled
}
