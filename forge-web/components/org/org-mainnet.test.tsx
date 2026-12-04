// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'

// Mainnet as it is before forge-org's registration: the committed record with any `org` taken out,
// so this stays the "off" proof after the switch (org-mainnet-on.test.tsx is the "on" one).
vi.mock('@/lib/constants', async (orig) => {
  const real = await orig<typeof import('@/lib/constants')>()
  const { org: _org, ...v2 } = real.NETWORKS.mainnet.v2!
  const mainnet = { ...real.NETWORKS.mainnet, v2 }
  return { ...real, DEFAULT_NETWORK: 'mainnet', ACTIVE_NETWORK: mainnet, NETWORKS: { ...real.NETWORKS, mainnet } }
})
const auth = vi.hoisted(() => ({ identity: null as string | null }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: auth.identity, signer: null }) }))
const sdkCalls = vi.hoisted(() => ({ count: 0 }))
vi.mock('@/lib/sdk', async (orig) => {
  const real = await orig<typeof import('@/lib/sdk')>()
  return {
    ...real,
    ensureSdk: async (...args: Parameters<typeof real.ensureSdk>) => {
      sdkCalls.count++
      return real.ensureSdk(...args)
    },
  }
})

const { ORGS_ON, useOrgPoller, useOrgsStore } = await import('@/hooks/use-orgs')
const { OrgClient, ORGS_OFF } = await import('@/app/org/client')
const { NeedsSignature } = await import('./needs-signature')
const { OwnerChip, OrgConnectNote } = await import('./owner-chip')
const { NETWORKS } = await import('@/lib/constants')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function Poller(): null {
  useOrgPoller()
  return null
}

it('on mainnet without forge-org: no organization page, no inbox section, no polling', async () => {
  expect(ORGS_ON).toBe(false)
  localStorage.setItem('forge:orgs:mainnet', JSON.stringify([{ network: 'mainnet', orgId: 'Org1', room: 'm_000102030405060708090a0b0c0d0e0f', relay: 'https://multisig.dashhq.org', authPub: 'a'.repeat(64), label: 'Acme', threshold: 2, members: [] }]))
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() =>
    root.render(
      <>
        <Poller />
        <OrgClient />
        <NeedsSignature />
      </>,
    ),
  )
  await act(async () => Promise.resolve())
  expect(host.textContent).toBe(ORGS_OFF)
  expect(ORGS_OFF).toBe('Organizations are not available on mainnet yet.')
  expect(fetchSpy).not.toHaveBeenCalled()
  expect(useOrgsStore.getState().polling).toBe(false)
  act(() => root.unmount())
  vi.unstubAllGlobals()
})

it('on mainnet without forge-org, signed in: no forge-org contract, no organization reads or writes, and repo pages show no organization chrome', async () => {
  expect(NETWORKS.mainnet.v2?.org).toBeUndefined()
  auth.identity = 'Member1111111111111111111111111111111111111'
  sdkCalls.count = 0
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() =>
    root.render(
      <>
        <Poller />
        <NeedsSignature />
        <OwnerChip ownerId="Org1111111111111111111111111111111111111111" />
        <OrgConnectNote ownerId="Org1111111111111111111111111111111111111111" />
      </>,
    ),
  )
  await act(async () => Promise.resolve())
  expect(host.textContent).toBe('')
  expect(sdkCalls.count).toBe(0)
  // The SDK's own connect (its wasm, and the quorum service's masternode list it picks nodes
  // from, `lib/sdk/node-set.ts`) is not an organization read.
  const connect = (u: string): boolean => u.endsWith('.wasm') || u.startsWith('https://quorums.mainnet.networks.dash.org/')
  expect(fetchSpy.mock.calls.map(([url]) => String(url)).filter((u) => !connect(u))).toEqual([])
  expect(useOrgsStore.getState().views).toEqual({})
  act(() => root.unmount())
  vi.unstubAllGlobals()
  auth.identity = null
})
