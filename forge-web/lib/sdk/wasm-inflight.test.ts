/**
 * {@link wasmDownloadInFlight}: which download a caller of `compileWasm` would join now — only one
 * still running, never one that has finished.
 */

import { describe, expect, it } from 'vitest'

import { compileWasm, wasmDownloadInFlight } from './wasm-fetch'

describe('wasmDownloadInFlight', () => {
  it('names the running download, and none once it has finished', async () => {
    expect(wasmDownloadInFlight()).toBe(0)
    const run = compileWasm()
    expect(wasmDownloadInFlight()).toBeGreaterThan(0)
    await run
    expect(wasmDownloadInFlight()).toBe(0)
    // The compiled module is kept: a later call joins nothing in flight.
    await compileWasm()
    expect(wasmDownloadInFlight()).toBe(0)
  }, 60_000)
})
