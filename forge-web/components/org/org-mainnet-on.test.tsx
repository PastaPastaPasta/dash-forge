// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'

// Mainnet after the switch: the committed record plus a registered forge-org in Forge's group (the
// one change docs/launch/orgs-mainnet-runbook.md makes). org-mainnet.test.tsx is the "off" proof.
const ORG_CONTRACT = 'OrgContract1111111111111111111111111111111111'
vi.mock('@/lib/constants', async (orig) => {
  const real = await orig<typeof import('@/lib/constants')>()
  const { forgeV2Ids, DEPLOYMENTS } = await import('@/lib/deployments')
  const file = DEPLOYMENTS.mainnet!
  const v2 = forgeV2Ids({ ...file, org: { contractId: ORG_CONTRACT, ownerId: file.v2?.forgeCore?.ownerId ?? null, contractGroupId: file.v2?.contractGroupId ?? null, status: 'registered' } })
  const mainnet = { ...real.NETWORKS.mainnet, v2 }
  return { ...real, DEFAULT_NETWORK: 'mainnet', ACTIVE_NETWORK: mainnet, NETWORKS: { ...real.NETWORKS, mainnet } }
})
vi.mock('next/navigation', async (orig) => ({ ...(await orig<typeof import('next/navigation')>()), useSearchParams: () => new URLSearchParams(), usePathname: () => '/org/', useRouter: () => ({ push: () => undefined, replace: () => undefined, prefetch: () => undefined }) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: null, signer: null, locked: false, resuming: false, vaultsLoaded: true, vaultsError: null, vaultsSlow: false }) }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: null, ready: false }) }))

const { ORGS_ON } = await import('@/hooks/use-orgs')
const { OrgClient } = await import('@/app/org/client')
const { NETWORKS } = await import('@/lib/constants')
const { multisigAppUrl, orgNetworkName } = await import('@/lib/org/gate')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('on mainnet with a registered forge-org: organizations are on, with mainnet names and links', () => {
  expect(NETWORKS.mainnet.v2?.org).toBe(ORG_CONTRACT)
  expect(ORGS_ON).toBe(true)
  expect(orgNetworkName()).toBe('mainnet')
  expect(multisigAppUrl()).toBe('https://multisig.dashhq.org/?network=mainnet')
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(<OrgClient />))
  expect(host.querySelector('[data-testid="org-off"]')).toBeNull()
  expect(host.querySelector('[data-testid="org-signed-out"]')).not.toBeNull()
  act(() => root.unmount())
  host.remove()
})
