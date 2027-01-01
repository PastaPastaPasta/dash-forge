#!/usr/bin/env node
/**
 * Records which of the Platform SDK's functions reading uses, for the split in scripts/wasm-split.cjs,
 * and writes scripts/sdk-profile.json. Run it after every SDK bump: `next build` refuses a profile made
 * for another wasm.
 *
 * It opens the pages of a served build of this app (any network, signed out) in Chromium with the SDK
 * replaced by a copy whose functions note that they ran, and reads the notes back. Functions are only
 * ever added to those of the earlier sites and runs of the same SDK, so a function one run missed stays
 * in once another ran it. Nothing is signed or sent: the pages only read.
 *
 * `--faults` answers every other Platform request with one of the failures nodes give (refused, cut off,
 * an error status, a proof that does not check), so that what the SDK does about them is in the first
 * file too: a page on a bad connection is the last one to hold for a download.
 *
 * `--identity` adds the reads a page makes for someone signed in (their identity, keys, balance and
 * nonces), all public, made here in Node for any identity of that network.
 *
 * Usage: node scripts/sdk-profile.mjs [--faults] [--identity <mainnet|testnet>:<id>]... [<site-url> <path>...]
 *   e.g. node scripts/sdk-profile.mjs https://testnet-forge.dashhq.org / /explore/ '/repo/?owner=…&name=…'
 * The site must run the SDK version installed here.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { gzipSync } from 'node:zlib'

import { chromium } from '@playwright/test'

const require = createRequire(import.meta.url)
const { instrument } = require('./wasm-split.cjs')
const { PROFILE_FILE, readProfile, splitSdk } = require('./sdk-profile.cjs')

const WASM = fileURLToPath(new URL('../node_modules/@dashevo/wasm-sdk/dist/raw/wasm_sdk_bg.wasm', import.meta.url))
/** How long each page gets to read all it reads, and how many are open at once. */
const PAGE_MS = 15_000
const PAGES = 8

const grpc = (status, message = '') => ({ status: 200, headers: { 'content-type': 'application/grpc-web+proto', 'grpc-status': String(status), 'grpc-message': message }, body: '' })
/** What `--faults` answers with, in turn; `real` is the node's own answer. */
const FAULTS = [
  (route) => route.abort('connectionrefused'),
  (route) => route.fulfill({ status: 503, contentType: 'text/html', body: '<h1>503</h1>' }),
  (route) => route.fulfill({ status: 429, headers: { 'retry-after': '1' }, body: '' }),
  (route) => route.fulfill(grpc(14, 'unavailable')),
  (route) => route.fulfill(grpc(4, 'deadline exceeded')),
  (route) => route.fulfill(grpc(8, 'resource exhausted')),
  (route) => route.fulfill(grpc(13, 'internal error')),
  (route) => route.fulfill(grpc(12, 'unimplemented')),
  (route) => route.fulfill(grpc(3, 'invalid argument')),
  (route) => route.fulfill(grpc(5, 'not found')),
  (route) => route.fulfill({ status: 200, contentType: 'application/grpc-web+proto', body: '' }),
  (route, real) => route.fulfill({ response: real, body: real.bytes.subarray(0, real.bytes.length >> 1) }),
  (route, real) => route.fulfill({ response: real, body: altered(real.bytes, 0.3) }),
  (route, real) => route.fulfill({ response: real, body: altered(real.bytes, 0.6) }),
  (route, real) => route.fulfill({ response: real, body: altered(real.bytes, 0.95) }),
]
/** `bytes` with one of them changed, `at` of the way in. */
function altered(bytes, at) {
  const copy = Buffer.from(bytes)
  copy[Math.floor(copy.length * at)] ^= 0x55
  return copy
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: { faults: { type: 'boolean', default: false }, identity: { type: 'string', multiple: true, default: [] } } })
const [site, ...paths] = positionals
const visits = paths.map((path) => site.replace(/\/$/, '') + path)
if (visits.length + values.identity.length === 0) {
  throw new Error('usage: node scripts/sdk-profile.mjs [--faults] [--identity <mainnet|testnet>:<id>]... [<site-url> <path>...]')
}

const wasm = readFileSync(WASM)
const sha256 = createHash('sha256').update(wasm).digest('hex')
const { module, base, imported, functions } = instrument(wasm)
const kept = new Set()
if (existsSync(PROFILE_FILE)) {
  const earlier = JSON.parse(readFileSync(PROFILE_FILE, 'utf8'))
  if (earlier.sha256 === sha256) for (const index of readProfile(earlier, wasm)) kept.add(index)
}

/** Keep the functions `memory` says ran. */
function note(memory, what) {
  const before = kept.size
  memory.forEach((ran, i) => ran === 1 && kept.add(imported + i))
  console.log(`${memory.reduce((n, ran) => n + (ran === 1 ? 1 : 0), 0)} functions, ${kept.size - before} new: ${what}`)
}

/** Everything `value` answers about itself. */
function readAll(value) {
  for (const [name, { get }] of Object.entries(Object.getOwnPropertyDescriptors(Object.getPrototypeOf(value)))) if (get) value[name]
  value.toJSON()
}

async function readIdentities(identities) {
  const sdkModule = await import('../node_modules/@dashevo/wasm-sdk/dist/raw/wasm_sdk.js')
  const { memory } = sdkModule.initSync({ module: new WebAssembly.Module(module) })
  for (const [network, id] of identities.map((x) => x.split(':'))) {
    const name = network === 'mainnet' ? 'Mainnet' : 'Testnet'
    const sdk = sdkModule.WasmSdkBuilder[network]().withTrustedContext(await sdkModule.WasmTrustedContext[`prefetch${name}`](true)).build()
    const { v2 } = JSON.parse(readFileSync(new URL(`../../forge-contracts/deployments/${network}.json`, import.meta.url), 'utf8'))
    const contract = v2.forgeCore.contractId
    const identity = await sdk.getIdentity(id)
    for (const key of identity.getPublicKeys?.() ?? identity.publicKeys) readAll(key)
    identity.toObject()
    identity.toJSON()
    const absent = Buffer.alloc(32, 7)
    await Promise.all([
      sdk.getIdentity(new sdkModule.Identifier(absent)),
      sdk.getIdentityKeys({ identityId: id, request: { type: 'all' } }),
      sdk.getIdentityBalance(id),
      sdk.getIdentityNonce(id),
      sdk.getIdentityContractNonce(id, contract),
      sdk.getIdentityKeysRemainingBudgets(id, [0]),
    ])
    note(new Uint8Array(memory.buffer, base, functions), `${network} identity ${id}`)
  }
}
if (values.identity.length > 0) await readIdentities(values.identity)

const browser = await chromium.launch({ channel: 'chromium' })
/** Platform requests `--faults` has seen, over all pages. */
let asked = 0
async function visit(url) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true })
  const page = await context.newPage()
  await page.addInitScript(() => {
    const real = WebAssembly.instantiate
    WebAssembly.instantiate = async (...args) => {
      const made = await real(...args)
      const instance = made instanceof WebAssembly.Instance ? made : made.instance
      if (instance.exports.memory) window.__sdkMemory = instance.exports.memory
      return made
    }
  })
  await page.route(/\/wasm_sdk_bg\.[0-9a-f]+(\.\d+)?\.wasm/, (route) =>
    /\.(?:[1-9]\d*)\.wasm/.test(route.request().url())
      ? route.fulfill({ status: 200, contentType: 'application/wasm', body: '' })
      : route.fulfill({ status: 200, contentType: 'application/wasm', body: module }),
  )
  if (values.faults) {
    await page.route('**/org.dash.platform.dapi.v0.*/**', async (route) => {
      if (route.request().method() === 'OPTIONS' || asked++ % 2 === 1) return route.continue()
      const fault = FAULTS[(asked >> 1) % FAULTS.length]
      if (fault.length === 1) return fault(route)
      const real = await route.fetch().catch(() => null)
      if (real === null) return route.abort()
      real.bytes = await real.body()
      return fault(route, real)
    })
  }
  // Twice: a return visit reads what the first one stored.
  for (const visit of ['', ' (again)']) {
    await (visit === '' ? page.goto(url) : page.reload())
    await page.waitForFunction(() => window.__sdkMemory !== undefined, undefined, { timeout: 30_000 })
    await page.waitForTimeout(PAGE_MS)
    note(await page.evaluate(([from, n]) => [...new Uint8Array(window.__sdkMemory.buffer, from, n)], [base, functions]), url + visit)
  }
  await context.close()
}
let next = 0
const failed = []
await Promise.all(
  Array.from({ length: PAGES }, async () => {
    while (next < visits.length) {
      const url = visits[next++]
      await visit(url).catch((e) => failed.push(`${url}: ${e.message.split('\n')[0]}`))
    }
  }),
)
await browser.close()

const bits = Buffer.alloc(Math.ceil(functions / 8))
for (const index of kept) bits[(index - imported) >> 3] |= 1 << ((index - imported) & 7)
const { version } = JSON.parse(readFileSync(new URL('../node_modules/@dashevo/wasm-sdk/package.json', import.meta.url), 'utf8'))
const profile = { version, sha256, functions: bits.toString('base64') }
const { first, rest } = splitSdk(wasm, profile)
writeFileSync(PROFILE_FILE, `${JSON.stringify({ version, sha256, firstBytes: first.length, restFiles: rest.length, functions: profile.functions }, null, 2)}\n`)
console.log(`${kept.size} of ${functions} functions; first ${first.length} bytes (${gzipSync(first).length} gzipped), rest ${rest.reduce((n, r) => n + r.length, 0)} bytes in ${rest.length}`)
if (failed.length > 0) {
  console.error(`not visited:\n${failed.join('\n')}`)
  process.exitCode = 1
}
