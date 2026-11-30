/**
 * How many parts the Platform SDK's wasm is split into, shared by `next.config.js` (which tells
 * the app, lib/sdk/wasm-fetch.ts) and `scripts/split-wasm.mjs` (which writes them).
 *
 * A Cloudflare Workers static asset may be at most 25 MiB, and the wasm is larger, so the hosted
 * builds serve it as parts of at most PART_MAX_BYTES each. The dash.site build stores none of
 * it (it maps the whole file to an npm CDN, scripts/dash-site-postbuild.mjs), so it sets
 * FORGE_WASM_WHOLE=1 and keeps one file.
 */

const PART_MAX_BYTES = 20 * 1024 * 1024

function wasmParts(size, env = process.env) {
  if (env.FORGE_WASM_WHOLE === '1') return 1
  return Math.max(1, Math.ceil(size / PART_MAX_BYTES))
}

/** The byte ranges [start, end) of each part: equal sizes, the last one shorter by the rest. */
function partRanges(size, parts) {
  const each = Math.ceil(size / parts)
  return Array.from({ length: parts }, (_, i) => [i * each, Math.min(size, (i + 1) * each)])
}

module.exports = { PART_MAX_BYTES, partRanges, wasmParts }
