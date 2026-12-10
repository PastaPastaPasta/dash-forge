// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { useUiStore } from '@/hooks/use-ui-store'
import type { OwnerKindView } from '@/components/org/owner-chip'

const ORG = 'Org1111111111111111111111111111111111111111'
const SIGNED_OUT = { identity: null, signer: null, locked: false, resuming: false, vaultsLoaded: true, vaultsError: null, vaultsSlow: false }

const page = vi.hoisted(() => ({
  params: new URLSearchParams(),
  auth: {} as Record<string, unknown>,
  owner: null as unknown,
  dpns: undefined as string | undefined,
}))
vi.mock('next/navigation', async (orig) => ({ ...(await orig<typeof import('next/navigation')>()), useSearchParams: () => page.params, usePathname: () => '/org/', useRouter: () => ({ push: () => undefined, replace: () => undefined, prefetch: () => undefined }) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => page.auth }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: null, ready: false }) }))
vi.mock('@/hooks/use-dpns-name', () => ({ useDpnsName: () => page.dpns }))
vi.mock('@/components/org/connect-flow', () => ({ ConnectFlow: () => <div data-testid="org-connect" /> }))
vi.mock('@/components/org/grow', async (orig) => ({ ...(await orig<typeof import('@/components/org/grow')>()), NewOrganization: () => <div data-testid="org-new" /> }))
vi.mock('@/components/org/owner-chip', async (orig) => ({
  ...(await orig<typeof import('@/components/org/owner-chip')>()),
  useOwnerKind: () => page.owner,
  OwnerChip: () => <span data-testid="owner-chip">{(page.owner as OwnerKindView).text}</span>,
}))
vi.mock('@/hooks/use-orgs', async (orig) => ({ ...(await orig<typeof import('@/hooks/use-orgs')>()), ORGS_ON: true, useOrgRecords: () => [] }))

const { OrgClient } = await import('./client')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const forgeOrg: OwnerKindView = { text: 'Organization · 2 of 3 signers needed', connected: false, isOrg: true, name: 'Grow Final 1130', forgeMade: true }

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  page.auth = SIGNED_OUT
  page.owner = forgeOrg
  page.dpns = undefined
  useUiStore.setState({ loginOpen: false })
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const $ = (id: string): Element | null => host.querySelector(`[data-testid="${id}"]`)

it('/org signed out: one line and Sign in, which opens the sign-in sheet; no New organization form', () => {
  page.params = new URLSearchParams()
  act(() => root.render(<OrgClient />))
  expect($('org-new')).toBeNull()
  expect($('org-connect-more')).toBeNull()
  const out = $('org-signed-out')!
  expect(out.textContent).toContain('Sign in to make an organization or open yours.')
  const button = out.querySelector('button')!
  expect(button.textContent).toBe('Sign in')
  act(() => button.click())
  expect(useUiStore.getState().loginOpen).toBe(true)
})

it('/org while the session resumes shows no Sign in line; locked says Unlock; an invite says what signing in is for', () => {
  page.params = new URLSearchParams()
  page.auth = { ...SIGNED_OUT, resuming: true }
  act(() => root.render(<OrgClient />))
  expect($('org-signed-out')).toBeNull()

  page.auth = { ...SIGNED_OUT, locked: true }
  act(() => root.render(<OrgClient key="locked" />))
  expect($('org-signed-out')!.textContent).toBe('Unlock to make an organization. Unlock')

  page.auth = SIGNED_OUT
  page.params = new URLSearchParams({ invite: 'https://multisig.dashhq.org/#x' })
  act(() => root.render(<OrgClient key="invite" />))
  expect($('org-signed-out')!.textContent).toContain('Sign in to connect the organization you were invited to.')
})

it('/org signed in: the New organization form, connect collapsed', () => {
  page.auth = { ...SIGNED_OUT, identity: 'A'.repeat(43), signer: { identityId: 'A'.repeat(43) } }
  page.params = new URLSearchParams()
  act(() => root.render(<OrgClient />))
  expect($('org-signed-out')).toBeNull()
  expect($('org-new')).not.toBeNull()
  expect(($('org-connect-more') as HTMLDetailsElement).open).toBe(false)
})

it("a visitor on a Forge-made organization's page: its name, the chip and its repositories, nothing to connect", () => {
  page.params = new URLSearchParams({ id: ORG })
  act(() => root.render(<OrgClient />))
  expect(host.querySelector(`a[href$="?id=${ORG}"]`)?.textContent).toBe('View public profile')
  expect($('org-title')!.textContent).toBe('Grow Final 1130 Organization · 2 of 3 signers needed')
  expect($('org-connect')).toBeNull()
  expect($('org-connect-more')).toBeNull()
  expect(host.textContent).not.toContain('connect it here')
  expect(host.querySelector('[aria-label="Repositories"]')).not.toBeNull()
})

it('signed in, not a member: a Forge-made organization still offers no connect', () => {
  page.auth = { ...SIGNED_OUT, identity: 'A'.repeat(43), signer: { identityId: 'A'.repeat(43) } }
  page.params = new URLSearchParams({ id: ORG })
  act(() => root.render(<OrgClient />))
  expect($('org-connect-more')).toBeNull()
})

it('a multisig-made organization: connect only for a signed-in user, collapsed', () => {
  page.owner = { ...forgeOrg, forgeMade: false }
  page.params = new URLSearchParams({ id: ORG })
  act(() => root.render(<OrgClient />))
  expect($('org-connect-more')).toBeNull()

  page.auth = { ...SIGNED_OUT, identity: 'A'.repeat(43), signer: { identityId: 'A'.repeat(43) } }
  act(() => root.render(<OrgClient key="in" />))
  const more = $('org-connect-more') as HTMLDetailsElement
  expect(more.open).toBe(false)
  expect(more.querySelector('summary')!.textContent).toBe('One of its members? Connect it')
})

it('the name falls back to its DPNS name, then to its short id', () => {
  page.owner = { ...forgeOrg, name: null }
  page.dpns = 'growfinal.dash'
  page.params = new URLSearchParams({ id: ORG })
  act(() => root.render(<OrgClient />))
  expect($('org-title')!.textContent).toBe('growfinal.dash Organization · 2 of 3 signers needed')

  page.dpns = undefined
  act(() => root.render(<OrgClient key="none" />))
  expect($('org-title')!.textContent).toBe('Org111…111111 Organization · 2 of 3 signers needed')
})
