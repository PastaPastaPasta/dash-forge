#!/usr/bin/env node
/**
 * Start the Platform SDK download with the page instead of after it. Every page connects to
 * Platform, and the SDK's wasm (about 11 MB gzipped) and its JS chunk were only requested once the
 * page's own chunks had loaded and run; the SDK then fetched the network's quorum keys only once
 * its wasm was running. This adds, right after the layout's CSP <meta> (so the policy covers
 * them), a `<link rel="preload">` for each to every exported page, so the browser fetches them all
 * alongside the page's chunks (the wasm and the chunk at low priority, behind the page's own
 * code). The wasm link is `as="fetch" crossorigin="anonymous"`, the mode and
 * credentials lib/sdk/wasm-fetch.ts fetches it with, so that fetch takes the preloaded response;
 * the quorum links are the same, the way the SDK's trusted context fetches its network's default
 * quorum service (mainnet also its masternode list, as no read addresses are given there,
 * lib/constants.ts `dapiReadAddresses`). A reader who set another quorum service in Settings
 * leaves those two small answers unused. The chunk link matches the plain `<script>` webpack
 * loads it with.
 *
 * The Pages builds only: the IPFS variant finds its base path at run time, and the dash.site variant
 * fetches the wasm from an npm CDN (dash-site-postbuild.mjs), so a fixed URL would be a
 * second download. Run it after `next build` and split-wasm, and before csp-hashes and build-manifest.
 * Deterministic: the same build gives the same pages.
 *
 * Usage: node scripts/preload-sdk.mjs [out-dir]
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const LAYOUT_CSP = /<meta http-equiv="Content-Security-Policy" content="[^"]*"\/?>/
const MARK = 'data-forge-preload'

/** The one file in `dir` whose name matches `pattern`; the build fails on none or several. */
function only(dir, pattern) {
  const found = readdirSync(dir).filter((f) => pattern.test(f))
  if (found.length !== 1) throw new Error(`preload-sdk: expected one ${pattern} in ${dir}, found ${found.length}`)
  return found[0]
}

/**
 * The wasm's files in `dir`, in download order: the whole file, or the parts scripts/split-wasm.mjs
 * wrote (`name.0.wasm`, `name.1.wasm`, …), which lib/sdk/wasm-fetch.ts fetches one after another
 * (preloaded, they download side by side).
 */
export function wasmFiles(dir) {
  const names = readdirSync(dir).filter((f) => /^wasm_sdk_bg\.[0-9a-f]+(\.\d+)?\.wasm$/.test(f))
  const whole = names.filter((f) => /^wasm_sdk_bg\.[0-9a-f]+\.wasm$/.test(f))
  const index = (f) => Number(f.split('.').at(-2))
  const parts = names.filter((f) => !whole.includes(f)).sort((a, b) => index(a) - index(b))
  if (whole.length === 1 && parts.length === 0) return whole
  const oneFile = new Set(parts.map((f) => f.split('.')[1])).size === 1
  if (whole.length === 0 && parts.length > 0 && oneFile && parts.every((f, i) => index(f) === i)) return parts
  throw new Error(`preload-sdk: expected one wasm, or its parts 0..n, in ${dir}; found ${names.join(', ') || 'none'}`)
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

const fetchLink = (href, low = false) => `<link rel="preload" href="${href}" as="fetch" crossorigin="anonymous"${low ? ' fetchpriority="low"' : ''} ${MARK}=""/>`

/** The preload links for an export in `dir` of `network`, served under `basePath` ('' at a site's root). */
export function preloadLinks(dir, network, basePath = '') {
  const wasm = wasmFiles(join(dir, '_next', 'static', 'wasm'))
  const chunk = only(join(dir, '_next', 'static', 'chunks'), /^evo-sdk\.[0-9a-f]+\.js$/)
  return (
    wasm.map((f) => fetchLink(`${basePath}/_next/static/wasm/${f}`, true)).join('') +
    `<link rel="preload" href="${basePath}/_next/static/chunks/${chunk}" as="script" fetchpriority="low" ${MARK}=""/>` +
    quorumUrls(network).map((url) => fetchLink(url)).join('')
  )
}

/** `html` with `links` after its layout CSP <meta>. Refuses a page without one, or already done. */
export function addPreload(html, links, file = 'page') {
  if (html.includes(MARK)) throw new Error(`${file}: already has the SDK preload`)
  const csp = LAYOUT_CSP.exec(html)
  if (csp === null) throw new Error(`${file}: no layout CSP <meta> to put the SDK preload after`)
  const at = csp.index + csp[0].length
  return html.slice(0, at) + links + html.slice(at)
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
  const links = preloadLinks(dir, network, basePath)
  const files = pages(dir)
  for (const file of files) {
    const path = join(dir, file)
    writeFileSync(path, addPreload(readFileSync(path, 'utf8'), links, file))
  }
  return files.length
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.env.FORGE_IPFS_BUILD === '1') throw new Error('preload-sdk: not for the IPFS variant (its base path is only known at run time)')
  const dir = process.argv[2] ?? 'out'
  const n = preloadSdk(dir, buildNetwork(process.env), process.env.NEXT_PUBLIC_BASE_PATH || '')
  console.log(`preload-sdk: ${n} pages`)
}
