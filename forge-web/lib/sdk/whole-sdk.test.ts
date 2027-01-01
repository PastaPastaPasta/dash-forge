/** What needs the rest of the SDK (`wasm-rest.ts`) has it before it starts, and is told when it cannot be had. */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const rest = vi.hoisted(() => ({ load: vi.fn<() => Promise<void>>(), lost: false, tell: () => undefined as void }))
vi.mock('./wasm-rest', () => ({
  loadRest: () => rest.load(),
  loadRestWhenQuiet: () => undefined,
  REST_LOST: 'the Platform SDK download failed part way',
  onRestLost: (l: () => void) => { rest.tell = l },
  restLost: () => rest.lost,
}))
vi.mock('./wasm-fetch', () => ({
  compileWasm: () => Promise.resolve({}),
  onWasmProgress: () => () => undefined,
  wasmDownloadInFlight: () => 0,
}))
vi.mock('@dashevo/evo-sdk', () => ({ EvoSDK: { getLatestVersionNumber: async () => 15 } }))

import { connectPlatform, loadSdkLibrary } from '../auth/connect'
import { EvoSdkService, evoSdkService, type Connection } from './service'
import { wholeSdk } from './whole-sdk'

let arrived: () => void = () => undefined
beforeEach(() => {
  rest.lost = false
  rest.load = vi.fn(() => new Promise<void>((resolve) => { arrived = resolve }))
})

describe('the rest of the SDK is in before', () => {
  const held: readonly [string, (done: () => void) => Promise<unknown>][] = [
    ['a write', (done) => new EvoSdkService(vi.fn()).holdForWrite(async () => done())],
    ['signing in', (done) => loadSdkLibrary().then(done)],
    ['keys and sealed content', (done) => wholeSdk().then(done)],
  ]
  it.each(held)('%s', async (_name, start) => {
    const done = vi.fn()
    const run = start(done)
    await vi.waitFor(() => expect(rest.load).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 0))
    expect(done).not.toHaveBeenCalled()
    arrived()
    await run
    expect(done).toHaveBeenCalledTimes(1)
  })

  it('a write that cannot have it does not start', async () => {
    rest.load = vi.fn(() => Promise.reject(new Error('the Platform SDK download failed')))
    const write = vi.fn(async () => undefined)
    await expect(new EvoSdkService(vi.fn()).holdForWrite(write)).rejects.toThrow('download failed')
    expect(write).not.toHaveBeenCalled()
  })
})

describe('an SDK that stopped half way', () => {
  const LOST = { phase: 'error', message: 'the Platform SDK download failed part way', retryAt: null, stopped: true }
  const lose = (): void => {
    rest.lost = true
    rest.tell()
  }

  it('says so whatever a connect still running ends with, and connects no more', async () => {
    let fails: (e: Error) => void = () => undefined
    const connector = vi.fn(() => new Promise<Connection>((_, no) => { fails = no }))
    const service = new EvoSdkService(connector)
    const first = service.initialize({ network: 'testnet', contractIds: [], timeoutMs: 1_000 }).catch((e: Error) => e.message)
    lose()
    expect(service.getStatus()).toEqual(LOST)
    fails(new Error('timed out'))
    expect(await first).toBe('timed out')
    expect(service.getStatus()).toEqual(LOST)
    service.retryNow()
    expect(connector).toHaveBeenCalledTimes(1)
  })

  it('does not load the page again by itself when signing in meets it', async () => {
    const reload = vi.fn()
    vi.stubGlobal('window', { location: { reload } })
    vi.spyOn(evoSdkService, 'initialize').mockRejectedValue(new Error('gone'))
    rest.load = vi.fn(async () => undefined)
    rest.lost = true
    await expect(connectPlatform('testnet')).rejects.toThrow('Could not connect')
    expect(reload).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})
