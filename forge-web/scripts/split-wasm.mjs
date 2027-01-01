#!/usr/bin/env node
/**
 * Splits the export's Platform SDK wasm (`_next/static/wasm/wasm_sdk_bg.<id>.wasm`) by function into the
 * files the app downloads: `wasm_sdk_bg.<id>.0.wasm`, which a page waits for, and the rest, which it
 * loads afterwards (lib/sdk/wasm-fetch.ts, wasm-rest.ts), and removes the whole file. What goes where
 * is the recorded profile's to say (scripts/sdk-profile.json). Every file is under the 25 MiB a
 * Cloudflare Workers static asset may be. Run it after `next build` and before build-manifest.mjs.
 *
 * Usage: node scripts/split-wasm.mjs <out-dir>
 */

import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const { PROFILE_FILE, splitId, splitSdk } = createRequire(import.meta.url)('./sdk-profile.cjs')

const out = process.argv[2]
if (!out) throw new Error('usage: node scripts/split-wasm.mjs <out-dir>')
const dir = join(out, '_next', 'static', 'wasm')
const found = readdirSync(dir).filter((name) => /^wasm_sdk_bg\.[0-9a-f]+\.wasm$/.test(name))
if (found.length !== 1) throw new Error(`expected one wasm_sdk_bg.<id>.wasm in ${dir}, found ${found.length}`)
const file = join(dir, found[0])
const profile = JSON.parse(readFileSync(PROFILE_FILE, 'utf8'))
if (found[0] !== `wasm_sdk_bg.${splitId(profile)}.wasm`) throw new Error(`${found[0]} was not built for this split`)
const { first, rest } = splitSdk(readFileSync(file), profile)
if (first.length !== profile.firstBytes || rest.length !== profile.restFiles) {
  throw new Error('scripts/sdk-profile.json does not describe the split it makes: record it again (scripts/sdk-profile.mjs)')
}
const files = [first, ...rest]
if (!files.every((bytes) => WebAssembly.validate(bytes))) throw new Error('the split made a module that is not valid')
files.forEach((bytes, i) => writeFileSync(file.replace(/\.wasm$/, `.${i}.wasm`), bytes))
rmSync(file)
console.log(`split-wasm: ${found[0]} as ${files.map((bytes) => bytes.length).join(' + ')} bytes`)
