#!/usr/bin/env node
/**
 * Start the Platform SDK with the page instead of after it. Every page connects to Platform, and the
 * SDK's wasm, its JS chunk and the network's quorum keys were only requested once the page's own
 * chunks had loaded and run. This adds to every exported page:
 *
 *  - First in its <head>, before the stylesheet (which an inline script after it would wait for), a
 *    script that downloads the wasm the page waits for (of a split SDK, its first file) and compiles
 *    it as it arrives, off the page's thread, so it is ready about when the last byte is in. It leaves
 *    both under `window.__forgeSdk` for lib/sdk/wasm-fetch.ts `compileEarly`, which downloads it
 *    itself when this did not work. Low priority: behind the page's own code.
 *  - Right after the layout's CSP <meta> (so the policy covers them), a `<link rel="preload">` for the
 *    SDK's JS chunk (the plain `<script>` webpack loads it with, low priority) and one for each quorum
 *    answer, `as="fetch" crossorigin="anonymous"`, the mode and credentials the SDK's trusted context
 *    fetches its network's default quorum service with (mainnet also its masternode list, as no read
 *    addresses are given there, lib/constants.ts `dapiReadAddresses`). A reader who set another quorum
 *    service in Settings leaves those small answers unused.
 *
 * The Pages builds only: the IPFS variant finds its base path at run time, and the dash.site variant
 * fetches the wasm from an npm CDN (dash-site-postbuild.mjs), so a fixed URL would be a
 * second download. Run it after `next build` and split-wasm, and before csp-hashes (which allows the
 * script by its hash) and build-manifest. Deterministic: the same build gives the same pages.
 *
 * Usage: node scripts/preload-sdk.mjs [out-dir]
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const LAYOUT_CSP = /<meta http-equiv="Content-Security-Policy" content="[^"]*"\/?>/
const MARK = 'data-forge-preload'
const HEAD_START = '<head><meta charSet="utf-8"/>'

/** The one file in `dir` whose name matches `pattern`; the build fails on none or several. */
function only(dir, pattern) {
  const found = readdirSync(dir).filter((f) => pattern.test(f))
  if (found.length !== 1) throw new Error(`preload-sdk: expected one ${pattern} in ${dir}, found ${found.length}`)
  return found[0]
}

/**
 * The wasm file a page waits for, in `dir`: the whole SDK, or the first of the files
 * scripts/split-wasm.mjs wrote (`name.0.wasm`; the page loads the others once it has read).
 */
export function wasmFile(dir) {
  return only(dir, /^wasm_sdk_bg\.[0-9a-f]+(\.0)?\.wasm$/)
}

/**
 * What the SDK's trusted context fetches first on `network` from its default quorum service
 * (wasm-sdk `WasmTrustedContext.prefetch{Testnet,Mainnet}`); nothing for a devnet, whose service
 * is configured per build.
 */
export function quorumUrls(network) {
  if (network === 'testnet') return ['https://quorums.testnet.networks.dash.org/quorums', 'https://quorums.testnet.networks.dash.org/previous']
  if (network === 'mainnet') return ['quorums', 'previous', 'masternodes'].map((p) => `https://quorums.mainnet.networks.dash.org/${p}`)
  return []
}

/** The network a build targets, read as lib/constants.ts `resolveNetworks` reads it. */
export function buildNetwork(env) {
  const set = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null)
  return (set(env.NEXT_PUBLIC_NETWORK) ?? (set(env.NEXT_PUBLIC_DEVNET_NAME) ? 'devnet' : 'testnet')).toLowerCase()
}

/**
 * The script that starts the wasm at `url`. `force-cache`: the name holds the content's hash, so a
 * return visit takes its copy without asking. `copy` is a second reading of the same download, for its
 * progress. Plain ES5 but for what compiling as it streams needs: where that is missing, or anything
 * fails, the page starts over itself.
 */
export function earlyStart(url) {
  return (
    `<script ${MARK}="">(function(u){try{if(!WebAssembly.compileStreaming)return;var c=new AbortController(),` +
    `s=fetch(u,{cache:"force-cache",priority:"low",signal:c.signal}).then(function(r){if(!r.ok)throw new Error("HTTP "+r.status);` +
    `var d=r.clone();return{copy:d,module:WebAssembly.compileStreaming(r)}}),m=s.then(function(x){return x.module});` +
    `m.catch(function(){});window.__forgeSdk={url:u,abort:function(){c.abort()},copy:s.then(function(x){return x.copy}),module:m};` +
    `window.__forgeSdk.copy.catch(function(){})}catch(e){}})(${JSON.stringify(url)})</script>`
  )
}

/** What a page of the export in `dir` of `network`, served under `basePath` ('' at a site's root), gets. */
export function preloadTags(dir, network, basePath = '') {
  const wasm = wasmFile(join(dir, '_next', 'static', 'wasm'))
  const chunk = only(join(dir, '_next', 'static', 'chunks'), /^evo-sdk\.[0-9a-f]+\.js$/)
  return {
    start: earlyStart(`${basePath}/_next/static/wasm/${wasm}`),
    links:
      `<link rel="preload" href="${basePath}/_next/static/chunks/${chunk}" as="script" fetchpriority="low" ${MARK}=""/>` +
      quorumUrls(network)
        .map((url) => `<link rel="preload" href="${url}" as="fetch" crossorigin="anonymous" ${MARK}=""/>`)
        .join(''),
  }
}

/** `html` with `start` first in its <head>, and `links` after its layout CSP <meta>. Refuses a page without either, or already done. */
export function addPreload(html, { start, links }, file = 'page') {
  if (html.includes(MARK)) throw new Error(`${file}: already has the SDK preload`)
  const csp = LAYOUT_CSP.exec(html)
  if (csp === null) throw new Error(`${file}: no layout CSP <meta> to put the SDK preload after`)
  const head = html.indexOf(HEAD_START)
  if (head < 0 || head > csp.index) throw new Error(`${file}: no <head> start to put the SDK's early start in`)
  const top = head + HEAD_START.length
  const at = csp.index + csp[0].length
  return html.slice(0, top) + start + html.slice(top, at) + links + html.slice(at)
}

function pages(dir, rel = '') {
  return readdirSync(join(dir, rel))
    .sort()
    .flatMap((name) => {
      const path = join(rel, name)
      if (statSync(join(dir, path)).isDirectory()) return path === '_next' ? [] : pages(dir, path)
      return name.endsWith('.html') ? [path] : []
    })
}

/** Add the SDK preload to every page of the export in `dir`; returns how many pages. */
export function preloadSdk(dir, network, basePath = '') {
  const tags = preloadTags(dir, network, basePath)
  const files = pages(dir)
  for (const file of files) {
    const path = join(dir, file)
    writeFileSync(path, addPreload(readFileSync(path, 'utf8'), tags, file))
  }
  return files.length
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.env.FORGE_IPFS_BUILD === '1') throw new Error('preload-sdk: not for the IPFS variant (its base path is only known at run time)')
  const dir = process.argv[2] ?? 'out'
  const n = preloadSdk(dir, buildNetwork(process.env), process.env.NEXT_PUBLIC_BASE_PATH || '')
  console.log(`preload-sdk: ${n} pages`)
}
