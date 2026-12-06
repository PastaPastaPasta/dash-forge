// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { OwnerKind } from '@/lib/org/identity'
import type { OrgRecord } from '@/lib/org/store'

const ORG = 'Org1111111111111111111111111111111111111111'
const s = vi.hoisted(() => ({ identity: null as string | null, kind: null as unknown, records: [] as unknown[] }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: s.identity }) }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true }) }))
vi.mock('@/hooks/use-async', () => ({ useAsync: () => ({ data: s.kind, error: null, loading: false, settled: true, reload: () => undefined }) }))
vi.mock('@/hooks/use-orgs', async (orig) => ({ ...(await orig<typeof import('@/hooks/use-orgs')>()), ORGS_ON: true, useOrgRecords: () => s.records }))

const { OrgConnectNote, orgOwnerName, useOwnerKind } = await import('./owner-chip')
const { shortIdentity } = await import('@/lib/view/format')
const { shortId } = await import('@/lib/utils')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  s.identity = 'A'.repeat(43)
  s.records = []
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const org = (forgeMade: boolean): OwnerKind => ({ kind: 'org', threshold: 2, size: 3, name: 'Acme', forgeMade })
const note = (): string | null => host.querySelector('[data-testid="org-connect-note"]')?.textContent ?? null

it("the repo page's connect hint: only a signed-in visitor of a multisig-made organization gets it", () => {
  s.kind = org(false)
  act(() => root.render(<OrgConnectNote ownerId={ORG} />))
  expect(note()).toContain('Member? Connect it')

  s.kind = org(true)
  act(() => root.render(<OrgConnectNote key="forge" ownerId={ORG} />))
  expect(note()).toBeNull()

  s.kind = { kind: 'multisig', name: null } satisfies OwnerKind
  act(() => root.render(<OrgConnectNote key="multisig" ownerId={ORG} />))
  expect(note()).toContain('Member? Connect it')

  s.identity = null
  act(() => root.render(<OrgConnectNote key="out" ownerId={ORG} />))
  expect(note()).toBeNull()
})

it("useOwnerKind names the organization: a connected record's label, else its profile's name", () => {
  let seen: ReturnType<typeof useOwnerKind> | null = null
  function Probe(): null {
    seen = useOwnerKind(ORG)
    return null
  }
  s.kind = org(true)
  act(() => root.render(<Probe />))
  expect(seen).toMatchObject({ text: 'Organization · 2 of 3 signers needed', name: 'Acme', forgeMade: true, connected: false })

  const record: OrgRecord = { network: 'testnet', orgId: ORG, room: ORG, relay: 'https://multisig.dashhq.org', authPub: 'a'.repeat(64), label: 'Acme Inc', threshold: 1, members: [{ index: 1, name: 'me', authPub: 'a'.repeat(64) }] }
  s.records = [record]
  act(() => root.render(<Probe key="connected" />))
  expect(seen).toMatchObject({ text: 'Organization · 1 signer', name: 'Acme Inc', forgeMade: true, connected: true })
})

it("orgOwnerName: the organization's name for the repo's owner pill, never its id again", () => {
  const id = '7xmySibCHkYB2mUzx3NcGTzEmTuP1Na1FTDF5yiGa1aB'
  expect(orgOwnerName('Acme', id)).toBe('Acme')
  expect(orgOwnerName('  Acme  ', id)).toBe('Acme')
  expect(orgOwnerName(null, id)).toBeNull()
  expect(orgOwnerName(' ', id)).toBeNull()
  expect(orgOwnerName(id, id)).toBeNull()
  expect(orgOwnerName(shortIdentity(id), id)).toBeNull()
  expect(orgOwnerName(shortId(id), id)).toBeNull()
})
