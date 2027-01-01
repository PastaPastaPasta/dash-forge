/**
 * The split SDK (scripts/wasm-split.cjs) gives the answers the published one gives, whether the rest is
 * loaded before it is needed or by the first function that misses it. Runs on the installed SDK.
 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

import { beforeAll, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { instrument, parse, splitModule } = require('./wasm-split.cjs') as {
  instrument: (bytes: Buffer) => { module: Buffer; base: number; imported: number; functions: number }
  parse: (bytes: Buffer) => { imported: number; bodies: Buffer[]; sections: { id: number; start: number; end: number }[] }
  splitModule: (bytes: Buffer, kept: ReadonlySet<number>, id: string) => { first: Buffer; rest: Buffer[]; moved: number }
}
const raw = join(__dirname, '..', 'node_modules', '@dashevo', 'wasm-sdk', 'dist', 'raw')
const wasm = readFileSync(join(raw, 'wasm_sdk_bg.wasm'))

type Glue = Record<string, never> & { initSync: (m: { module: WebAssembly.Module }) => WebAssembly.Exports }
let copies = 0
/** A fresh copy of the SDK's JS, which holds one instance, running `module`. */
async function glue(module: Buffer): Promise<{ sdk: Glue; exports: WebAssembly.Exports }> {
  const sdk = (await import(/* @vite-ignore */ `${join(raw, 'wasm_sdk.js')}?copy=${copies++}`)) as Glue
  return { sdk, exports: sdk.initSync({ module: new WebAssembly.Module(module as BufferSource) }) }
}

/** Keys, signatures, a transition's bytes and an error: work that reading a page never does. */
function answers(sdk: Glue): unknown[] {
  const s = sdk as unknown as Record<string, { [k: string]: (...args: unknown[]) => never }>
  const key = s.PrivateKey!.fromHex!('11'.repeat(32), 'testnet') as unknown as { toWIF(): string; getPublicKey(): { toHex?: () => string; toBase58?: () => string } }
  let refused = ''
  try {
    s.PrivateKey!.fromWIF!('not a key')
  } catch (e) {
    refused = String((e as { message?: string }).message ?? e)
  }
  const pub = key.getPublicKey()
  return [key.toWIF(), pub.toHex?.() ?? pub.toBase58?.(), refused]
}

/** What the SDK runs when it starts and in `use`, by function index. */
async function functionsOf(use: (sdk: Glue) => void): Promise<Set<number>> {
  const { module, base, imported, functions } = instrument(wasm)
  const { sdk, exports } = await glue(module)
  use(sdk)
  const ran = new Uint8Array((exports.memory as WebAssembly.Memory).buffer, base, functions)
  const kept = new Set<number>()
  ran.forEach((b, i) => b === 1 && kept.add(imported + i))
  return kept
}

describe('the split SDK', () => {
  let atStart: Set<number>
  let split: ReturnType<typeof splitModule>
  let published: unknown[]
  beforeAll(async () => {
    atStart = await functionsOf(() => undefined)
    split = splitModule(wasm, atStart, 'test')
    published = answers((await glue(wasm)).sdk)
  }, 60_000)

  const linkOne = (exports: WebAssembly.Exports, k: number): void => {
    new WebAssembly.Instance(new WebAssembly.Module(split.rest[k] as BufferSource), { sdk: exports as WebAssembly.ModuleImports })
    ;(exports[`forge:ready${k}`] as WebAssembly.Global).value = 1
  }
  const link = (exports: WebAssembly.Exports): void => {
    split.rest.forEach((_, k) => linkOne(exports, k))
  }

  it('answers as the published one does once the rest is in', async () => {
    expect(published[0]).toMatch(/^c[A-Za-z0-9]{51}$/)
    expect(published[2]).not.toBe('')
    const { sdk, exports } = await glue(split.first)
    link(exports)
    expect(answers(sdk)).toEqual(published)
  }, 60_000)

  it('loads the files it needs, each once, when a function that is not in is called', async () => {
    const { sdk, exports } = await glue(split.first)
    const loads: number[] = []
    const loader = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 2, 7, 1, 1, 0x6c, 1, 0x6c, 0, 0, 7, 5, 1, 1, 0x6c, 0, 0])
    split.rest.forEach((_, k) => {
      const load = (): void => {
        loads.push(k)
        linkOne(exports, k)
      }
      ;(exports['forge:split:test'] as WebAssembly.Table).set(k, new WebAssembly.Instance(new WebAssembly.Module(loader), { l: { l: load } }).exports.l)
    })
    expect(answers(sdk)).toEqual(published)
    expect(new Set(loads).size).toBe(loads.length)
    expect(loads.length).toBeGreaterThan(0)
  }, 60_000)

  it('keeps every data segment, and every kept function, as published', () => {
    const before = parse(wasm)
    const after = parse(split.first)
    const data = (m: typeof before, bytes: Buffer): Buffer => {
      const s = m.sections.find((x) => x.id === 11)!
      return bytes.subarray(s.start, s.end)
    }
    expect(data(after, split.first).equals(data(before, wasm))).toBe(true)
    expect(after.bodies).toHaveLength(before.bodies.length)
    expect([...atStart].every((i) => after.bodies[i - before.imported]!.equals(before.bodies[i - before.imported]!))).toBe(true)
    expect(split.first.length).toBeLessThan(wasm.length / 3)
  })

  it('makes files only this split links, each small enough to compile on the spot', async () => {
    expect(split.rest.every((bytes) => bytes.length < 8 * 1024 * 1024)).toBe(true)
    const other = splitModule(wasm, atStart, 'other')
    const { exports } = await glue(other.first)
    expect(() => link(exports)).toThrow(WebAssembly.LinkError)
  }, 60_000)

  it('is the same every time', () => {
    const again = splitModule(wasm, atStart, 'test')
    expect(again.first.equals(split.first)).toBe(true)
    expect(again.rest.every((bytes, i) => bytes.equals(split.rest[i]!))).toBe(true)
  }, 60_000)
})
