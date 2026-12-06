// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'

vi.mock('@/lib/constants', async (orig) => {
  const real = await orig<typeof import('@/lib/constants')>()
  return { ...real, DEFAULT_NETWORK: 'mainnet', ACTIVE_NETWORK: real.NETWORKS.mainnet }
})
const sites = vi.hoisted(() => ({ testnet: null as string | null }))
vi.mock('@/lib/network-sites', async (orig) => {
  const real = await orig<typeof import('@/lib/network-sites')>()
  return { ...real, otherNetworkSite: () => (sites.testnet === null ? null : { key: 'testnet', url: sites.testnet, host: new URL(sites.testnet).host }) }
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
const { OrgClient, NOT_ON_MAINNET } = await import('@/app/org/client')
const { NeedsSignature } = await import('./needs-signature')
const { OwnerChip, OrgConnectNote } = await import('./owner-chip')
const { NETWORKS } = await import('@/lib/constants')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function Poller(): null {
  useOrgPoller()
  return null
}

it('on mainnet: no organization page, no inbox section, no polling', async () => {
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
  expect(host.querySelector('h1')?.textContent).toBe('Organizations')
  expect(host.textContent).toContain(NOT_ON_MAINNET)
  const next = host.querySelectorAll('[data-testid="org-off-next"]')
  expect(next).toHaveLength(1)
  expect(next[0]?.getAttribute('href')).toMatch(/^\/explore\/?$/)
  expect(fetchSpy).not.toHaveBeenCalled()
  expect(useOrgsStore.getState().polling).toBe(false)
  act(() => root.unmount())
  vi.unstubAllGlobals()
})

it('on mainnet: the organization page sends you to testnet organizations when that site is known', () => {
  sites.testnet = 'https://testnet-forge.dashhq.org'
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(<OrgClient />))
  const next = host.querySelectorAll('[data-testid="org-off-next"]')
  expect(next).toHaveLength(1)
  expect(next[0]?.getAttribute('href')).toBe('https://testnet-forge.dashhq.org/org/')
  expect(next[0]?.textContent).toBe('Open Organizations on testnet')
  act(() => root.unmount())
  sites.testnet = null
})

it('on mainnet, signed in: no forge-org contract, no organization reads or writes, and repo pages show no organization chrome', async () => {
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
