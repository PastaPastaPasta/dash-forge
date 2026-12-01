/**
 * {@link loadSdkLibrary}'s "Try again": a reader's retry that joins the page's own download, which
 * kept failing while the network was down, must not inherit that download's last failure as the
 * network comes back (e2e signin-resilience s2's flake): it downloads afresh, once.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const sdk = vi.hoisted(() => ({ latest: vi.fn<() => Promise<number>>(), inFlight: 0 }))
vi.mock('@dashevo/evo-sdk', () => ({ EvoSDK: { getLatestVersionNumber: () => sdk.latest() } }))
vi.mock('../sdk/wasm-fetch', () => ({ wasmDownloadInFlight: () => sdk.inFlight }))
vi.mock('../sdk/service', () => ({ QUORUM_BUDGET_MS: 0, ensureSdk: vi.fn(), evoSdkService: {} }))

beforeEach(() => {
  vi.resetModules()
  sdk.latest.mockReset()
  sdk.inFlight = 0
})

async function load(): Promise<typeof import('./connect').loadSdkLibrary> {
  return (await import('./connect')).loadSdkLibrary
}

describe('loadSdkLibrary', () => {
  it('downloads afresh once when the download it joined (started before the call) fails', async () => {
    sdk.inFlight = 3
    sdk.latest.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(15)
    await expect((await load())()).resolves.toBeUndefined()
    expect(sdk.latest).toHaveBeenCalledTimes(2)
  })

  it('a download it started itself fails once, with the named error', async () => {
    sdk.latest.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect((await load())()).rejects.toThrow(/Could not download the Dash Platform library \(Failed to fetch\)/)
    expect(sdk.latest).toHaveBeenCalledTimes(1)
  })

  it('a joined download that fails, then a fresh one that fails too: the error, after two tries', async () => {
    sdk.inFlight = 1
    sdk.latest.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect((await load())()).rejects.toThrow(/Could not download the Dash Platform library/)
    expect(sdk.latest).toHaveBeenCalledTimes(2)
  })
})
