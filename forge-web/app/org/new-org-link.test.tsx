// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { NEW_ORG_HREF } from '@/lib/org/gate'

const page = vi.hoisted(() => ({ params: new URLSearchParams(), records: [] as unknown[] }))
vi.mock('next/navigation', async (orig) => ({ ...(await orig<typeof import('next/navigation')>()), useSearchParams: () => page.params, usePathname: () => '/org/', useRouter: () => ({ push: () => undefined, replace: () => undefined, prefetch: () => undefined }) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: 'Me11111111111111111111111111111111111111111', locked: false, resuming: false, signer: null }) }))
vi.mock('@/components/org/grow', async (orig) => ({ ...(await orig<typeof import('@/components/org/grow')>()), NewOrganization: () => <p data-testid="new-org-form">form</p> }))
vi.mock('@/components/org/connect-flow', () => ({ ConnectFlow: () => null }))
vi.mock('@/hooks/use-orgs', async (orig) => ({ ...(await orig<typeof import('@/hooks/use-orgs')>()), ORGS_ON: true, useOrgRecords: () => page.records }))

const { OrgClient } = await import('./client')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const record = { network: 'testnet', orgId: 'Org1111111111111111111111111111111111111111', room: 'Org1111111111111111111111111111111111111111', relay: 'https://multisig.dashhq.org', authPub: 'a'.repeat(64), label: 'Acme', threshold: 1, members: [] }

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  page.records = []
  page.params = new URLSearchParams()
})

const more = (): HTMLDetailsElement => host.querySelector('[data-testid="org-new-more"]') as HTMLDetailsElement

it("the New ▾ link opens New organization even when it is collapsed behind the member's organizations", () => {
  const seen = vi.fn()
  Element.prototype.scrollIntoView = seen
  page.records = [record]
  act(() => root.render(<OrgClient />))
  expect(more().open).toBe(false)
  expect(seen).not.toHaveBeenCalled()

  page.params = new URL(NEW_ORG_HREF, 'https://forge.invalid').searchParams
  act(() => root.render(<OrgClient />))
  expect(more().open).toBe(true)
  expect(more().querySelector('[data-testid="new-org-form"]')).not.toBeNull()
  expect(seen).toHaveBeenCalledTimes(1)
})

it('with no organizations yet, the form is the page, link or not', () => {
  page.params = new URL(NEW_ORG_HREF, 'https://forge.invalid').searchParams
  act(() => root.render(<OrgClient />))
  expect(more()).toBeNull()
  expect(host.querySelector('[data-testid="new-org-form"]')).not.toBeNull()
})
