#!/usr/bin/env node
/**
 * Splits the export's Platform SDK wasm (`_next/static/wasm/wasm_sdk_bg.<hash>.wasm`) into the
 * parts the app downloads (`wasm_sdk_bg.<hash>.<i>.wasm`, lib/sdk/wasm-fetch.ts), and removes the
 * whole file. The part count comes from scripts/wasm-parts.cjs, as it did for `next build`. Run
 * it after `next build` and before build-manifest.mjs.
 *
 * Usage: node scripts/split-wasm.mjs <out-dir>
 */

import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const { partRanges, wasmParts } = createRequire(import.meta.url)('./wasm-parts.cjs')

const out = process.argv[2]
if (!out) throw new Error('usage: node scripts/split-wasm.mjs <out-dir>')
const dir = join(out, '_next', 'static', 'wasm')
const found = readdirSync(dir).filter((name) => /^wasm_sdk_bg\.[0-9a-f]+\.wasm$/.test(name))
if (found.length !== 1) throw new Error(`expected one wasm_sdk_bg.<hash>.wasm in ${dir}, found ${found.length}`)
const file = join(dir, found[0])
const bytes = readFileSync(file)
const parts = wasmParts(bytes.length)
if (parts > 1) {
  partRanges(bytes.length, parts).forEach(([start, end], i) => {
    writeFileSync(file.replace(/\.wasm$/, `.${i}.wasm`), bytes.subarray(start, end))
  })
  rmSync(file)
}
console.log(`split-wasm: ${found[0]} (${bytes.length} bytes) as ${parts} part${parts === 1 ? '' : 's'}`)
