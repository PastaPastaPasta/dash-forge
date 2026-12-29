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
 * The file is larger than the 25 MiB a Cloudflare Workers static asset may be, so the build
 * splits it into parts (`scripts/split-wasm.mjs`); they download one after another as one stream.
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

/** The wasm's byte size, recorded by `next.config.js` at build time. */
const WASM_BYTES = Number(process.env.FORGE_WASM_SDK_BYTES) || 0

/** How many parts the build split the wasm into (`scripts/wasm-parts.cjs`); 1 is the whole file. */
const WASM_PARTS = Number(process.env.FORGE_WASM_SDK_PARTS) || 1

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
 * Fetch `url` (or each part of a split file, in order, as one stream) and compile it as it
 * streams in, reporting each chunk to `onProgress`. Rejects on an HTTP error, a network error,
 * or `stallMs` without a byte.
 */
export async function fetchAndCompile(
  url: string | URL | readonly (string | URL)[],
  total: number,
  onProgress?: (p: DownloadProgress) => void,
  { fetchImpl = defaultFetch, stallMs = STALL_MS, compile = compileResponse }: FetchWasmOptions = {},
): Promise<WebAssembly.Module> {
  const parts = Array.isArray(url) ? url : [url as string | URL]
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
  // A later part's failure, kept so the rejection names it whatever the compiler reports.
  let partError: unknown = null
  const open = async (part: string | URL): Promise<ReadableStream<Uint8Array>> => {
    const response = await fetchImpl(part, { signal: controller.signal })
    if (!response.ok || response.body === null) {
      throw new Error(`the Platform SDK download failed (HTTP ${response.status})`)
    }
    return response.body
  }
  // Reported before the request, so a server that never answers still shows the download view.
  onProgress?.({ loaded, total })
  try {
    // The first part is opened here, so an HTTP error rejects before anything is compiled.
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = (await open(parts[0]!)).getReader()
    let next = 1
    // Set once the compiler gives up on the stream: no further part is fetched or reported.
    let cancelled = false
    const joined = new ReadableStream<Uint8Array>({
      async pull(out) {
        try {
          for (;;) {
            if (reader === null) {
              if (next >= parts.length) {
                out.close()
                return
              }
              const body = await open(parts[next++]!)
              if (cancelled) {
                await body.cancel()
                return
              }
              reader = body.getReader()
            }
            const { done, value } = await reader.read()
            if (cancelled) return
            if (done) {
              reader = null
              continue
            }
            loaded += value.byteLength
            arm()
            onProgress?.({ loaded, total })
            out.enqueue(value)
            return
          }
        } catch (e) {
          if (cancelled) return
          partError = e
          throw e
        }
      },
      cancel(reason) {
        cancelled = true
        controller.abort()
        return reader?.cancel(reason)
      },
    })
    // Set the type here rather than trusting the host: `compileStreaming` needs application/wasm.
    return await compile(new Response(joined, { headers: { 'content-type': 'application/wasm' } }))
  } catch (e) {
    if (stalled) throw new Error(`the Platform SDK download stalled (nothing received for ${Math.round(stallMs / 1000)} s)`)
    throw partError ?? e
  } finally {
    clearTimeout(timer)
    // Every body is read after a success; after a failure this stops whatever is still downloading.
    controller.abort()
  }
}

/**
 * The URLs of a wasm the build split into `count` parts: `name.0.wasm`, `name.1.wasm`, … As
 * strings: webpack's asset URL is its own relative-URL object, whose `href` is a path.
 */
export function wasmPartUrls(url: URL, count: number): (string | URL)[] {
  if (count <= 1) return [url]
  return Array.from({ length: count }, (_, i) => url.href.replace(/\.wasm$/, `.${i}.wasm`))
}

/** Where a page notes the wasm this browser has downloaded: its first part's URL (content-hashed). */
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
 * Compile the wasm from the browser's HTTP cache, when an earlier visit downloaded these very
 * files: null when they are not (all) there any more, for {@link fetchAndCompile} to download. The
 * parts are joined as blobs, so the compiler reads them natively: streaming 31 MB through the
 * page's own code took the main thread a few tenths of a second while the page was starting. No
 * progress is reported: nothing is downloaded.
 */
export async function compileCached(
  parts: readonly (string | URL)[],
  { fetchImpl = fetch, compile = compileResponse, cachedMs = CACHED_MS }: FetchWasmOptions & { readonly cachedMs?: number } = {},
): Promise<WebAssembly.Module | null> {
  if (seenUrl() !== String(parts[0])) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), cachedMs)
  const type = 'application/wasm'
  try {
    const blobs = await Promise.all(
      parts.map(async (part) => {
        const response = await fetchImpl(part, { cache: 'only-if-cached', mode: 'same-origin', signal: controller.signal })
        if (!response.ok) throw new Error(`not cached (HTTP ${response.status})`)
        return response.blob()
      }),
    )
    return await compile(new Response(new Blob(blobs, { type }), { headers: { 'content-type': type } }))
  } catch {
    // Too slow a disk: not waited for on the next visit too.
    if (controller.signal.aborted) noteSeen(null)
    controller.abort()
    return null
  } finally {
    clearTimeout(timer)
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
  url: string | URL | readonly (string | URL)[],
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

/**
 * The compiled SDK wasm, downloaded once per page. A failed attempt is forgotten, so the next
 * call downloads again.
 */
export function compileWasm(): Promise<WebAssembly.Module> {
  if (compiled === null) {
    // webpack emits the file as a hashed static asset and rewrites this to its URL (a
    // `new URL` specifier is a URL, so the path is relative, not a package name).
    const url = new URL('../../node_modules/@dashevo/wasm-sdk/dist/raw/wasm_sdk_bg.wasm', import.meta.url)
    // Every failure names the download, so the connect's failure copy says what did not arrive.
    const parts = wasmPartUrls(url, WASM_PARTS)
    const download = async (): Promise<WebAssembly.Module> => {
      const first = String(parts[0])
      const tried = seenUrl() === first
      const cached = await compileCached(parts)
      if (cached !== null) return cached
      const wasm = await fetchAndCompileWithRetry(parts, WASM_BYTES, (p) => listeners.forEach((l) => l(p)))
      const slow = tried && seenUrl() === null
      if (!slow) noteSeen(first)
      return wasm
    }
    const run = download().catch((e: unknown) => {
      // A body that is not wasm (a stale deploy) is not a failed download: it keeps its own error.
      if (isDownloadFailure(e) || e instanceof WebAssembly.CompileError) throw e
      throw new Error(`the Platform SDK download failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e })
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
