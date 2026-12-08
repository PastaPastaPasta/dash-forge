// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { cardState } from '@/lib/org/requests'
import type { OrgView, RequestView } from '@/lib/org/service'
import { forgetOrg, type OrgRecord } from '@/lib/org/store'

const ME = 'a'.repeat(64)
const record: OrgRecord = {
  network: 'testnet',
  orgId: 'Org1111111111111111111111111111111111111111',
  room: 't_000102030405060708090a0b0c0d0e0f',
  relay: 'https://multisig.dashhq.org',
  authPub: ME,
  label: 'Acme',
  threshold: 2,
  members: [
    { index: 1, name: 'p1', authPub: ME },
    { index: 2, name: 'p2', authPub: 'b'.repeat(64) },
  ],
}

function request(id: string): RequestView {
  return {
    request: { id, title: 'x', forge: true, proposals: [], from: 'b'.repeat(64), at: new Date().toISOString(), malformed: false },
    status: 'invalid',
    card: cardState('invalid', 1, 2, false, ['the nonce was already used'], 2),
    proposals: [{ id: 'p', decoded: null, problems: [], sentence: 'Give alice.dash Write access to Acme/widgets', done: false, gone: false, nonceUnread: false, superseded: false }],
    collected: 1,
    needed: 2,
    proposer: 'p2',
    viewerAsked: false,
    signers: ['p2'],
    decliners: [],
    viewerSigned: false,
    viewerDeclined: false,
  }
}

const page = vi.hoisted(() => ({
  params: new URLSearchParams(),
  view: null as unknown,
  viewError: null as string | null,
  forgeRead: null as unknown,
  forgeError: null as string | null,
  records: [] as unknown[],
  sdkReady: false,
  showStubs: false,
  listRepos: vi.fn(async () => ({ owned: [] as unknown[] })),
}))
vi.mock('next/navigation', async (orig) => ({ ...(await orig<typeof import('next/navigation')>()), useSearchParams: () => page.params, usePathname: () => '/org/', useRouter: () => ({ push: () => undefined, replace: () => undefined, prefetch: () => undefined }) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: null, signer: null }) }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => (page.sdkReady ? { sdk: {}, ready: true } : { sdk: null, ready: false }) }))
vi.mock('@/lib/view', async (orig) => ({ ...(await orig<typeof import('@/lib/view')>()), listReposByOwner: page.listRepos }))
vi.mock('@/components/org/publish-org', () => ({ PublishOrg: () => (page.showStubs ? <div data-testid="stub-publish-org" /> : null) }))
vi.mock('@/components/org/org-profile-editor', () => ({ OrgProfileEditor: () => (page.showStubs ? <div data-testid="stub-org-profile-editor" /> : null) }))
vi.mock('@/hooks/use-forge-org', () => ({ useForgeOrg: () => ({ read: page.forgeRead, changes: [], error: page.forgeError, working: false, reload: () => undefined }) }))
vi.mock('@/hooks/use-orgs', async (orig) => ({
  ...(await orig<typeof import('@/hooks/use-orgs')>()),
  ORGS_ON: true,
  useOrgRecords: () => page.records,
  useOrgView: () => ({ view: page.view, error: page.viewError, polling: false, reload: () => undefined }),
}))

const { OrgClient, OrgNextStep, turnedDone } = await import('./client')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  page.records = [record]
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  forgetOrg('testnet', record.orgId)
  localStorage.clear()
  page.sdkReady = false
  page.view = null
  page.viewError = null
  page.forgeRead = null
  page.forgeError = null
  page.showStubs = false
  page.listRepos.mockClear()
})

it("Dismiss on a request's own link hides it there too, with the way back to the organization", () => {
  const linked = request('0123456789abcdef')
  page.view = { record, roster: {} as OrgView['roster'], state: {} as OrgView['state'], members: [], requests: [linked, request('fedcba9876543210')], unreadLogs: 0, reconnect: false } satisfies OrgView
  page.params = new URLSearchParams({ id: record.orgId, request: '0123', sent: '1' })
  act(() => root.render(<OrgClient />))
  expect(host.querySelectorAll('[data-testid="org-request"]')).toHaveLength(2)
  expect(host.querySelector('[data-testid="org-dismissed"]')).toBeNull()
  expect(host.querySelector('[data-testid="org-send"]')).not.toBeNull()

  act(() => (host.querySelector('[data-testid="org-dismiss"]') as HTMLButtonElement).click())
  expect(host.querySelectorAll('[data-testid="org-request"]')).toHaveLength(1)
  expect(host.querySelector('[data-testid="org-request"]')!.textContent).toContain('fedcba98')
  expect(host.querySelector('[data-testid="org-send"]')).toBeNull()
  const done = host.querySelector('[data-testid="org-dismissed"]')!
  expect(done.textContent).toBe('Dismissed · Back to Acme')
  expect(done.querySelector('a')!.getAttribute('href')).toMatch(new RegExp(`^/org/?\\?id=${record.orgId}$`))
  expect(host.textContent).not.toContain('Nothing waiting.')
})

it("a request's link highlights it on an organization made in Forge", () => {
  const forgeRecord = { ...record, room: record.orgId }
  page.records = [forgeRecord]
  const asked = { ...request('0123456789abcdef'), status: 'collecting' as const }
  const other = { ...request('fedcba9876543210'), status: 'collecting' as const }
  page.view = { record: forgeRecord, roster: { threshold: 2, members: record.members } as unknown as OrgView['roster'], state: {} as OrgView['state'], members: [], requests: [asked, other], unreadLogs: 0, reconnect: false } satisfies OrgView
  page.params = new URLSearchParams({ id: record.orgId, request: '0123' })
  act(() => root.render(<OrgClient />))
  const cards = [...host.querySelectorAll('[data-testid="org-request"]')]
  expect(cards).toHaveLength(2)
  expect(cards.map((c) => c.className.includes('border-forge-500'))).toEqual([true, false])

  page.view = { ...(page.view as OrgView), requests: [{ ...asked, status: 'done' as const }, other] }
  act(() => root.render(<OrgClient />))
  const after = [...host.querySelectorAll('[data-testid="org-request"]')]
  expect(after).toHaveLength(2)
  expect(after[0]!.className).toContain('border-forge-500')
  expect(after[0]!.textContent).toContain('0123456789abcdef'.slice(0, 8))
})

it('an organization with no repositories: New repository is the primary action and Add a member is visible beside it', () => {
  act(() => root.render(<OrgNextStep orgId="Org1" noRepos>{() => <p data-testid="add-form">form</p>}</OrgNextStep>))
  expect(host.querySelector('[data-testid="org-primary-new-repo"]')).not.toBeNull()
  expect(host.querySelector('[data-testid="org-primary-add-member"]')).toBeNull()
  const add = host.querySelector('[data-testid="org-add-member-open"]') as HTMLButtonElement
  expect(add.textContent).toBe('Add a member')
  expect(host.querySelector('[data-testid="add-form"]')).toBeNull()
  const newRepo = () => host.querySelector('[data-testid="org-primary-new-repo"]')!
  expect(newRepo().tagName).toBe('A')
  expect(newRepo().querySelector('button')).toBeNull()
  expect(newRepo().className).toContain('bg-forge-700')
  act(() => add.click())
  expect(host.querySelector('[data-testid="add-form"]')).not.toBeNull()
  expect(host.querySelector('[data-testid="org-add-member-open"]')).toBeNull()
  // the form's Invite is now the one primary button: New repository steps down to outline
  expect(newRepo().className).not.toContain('bg-forge-700')
  act(() => (host.querySelector('[data-testid="org-add-member-cancel"]') as HTMLButtonElement).click())
  expect(host.querySelector('[data-testid="add-form"]')).toBeNull()
  expect(newRepo().className).toContain('bg-forge-700')
  expect(host.querySelector('[data-testid="org-add-member-open"]')).not.toBeNull()
})

it('an organization with repositories: Add a member is the one primary action, and closes after inviting', () => {
  act(() => root.render(<OrgNextStep orgId="Org1" noRepos={false}>{(close) => <button data-testid="invited" onClick={close}>x</button>}</OrgNextStep>))
  expect(host.querySelector('[data-testid="org-primary-new-repo"]')).toBeNull()
  act(() => (host.querySelector('[data-testid="org-primary-add-member"]') as HTMLButtonElement).click())
  expect(host.querySelector('[data-testid="org-primary-add-member"]')).toBeNull()
  act(() => (host.querySelector('[data-testid="invited"]') as HTMLButtonElement).click())
  expect(host.querySelector('[data-testid="org-primary-add-member"]')).not.toBeNull()
})

it("reads the repositories again once when a shown request turns done through another member's signature", async () => {
  page.sdkReady = true
  const asked = { ...request('0123456789abcdef'), status: 'collecting' as const }
  const base = { record, roster: {} as OrgView['roster'], state: {} as OrgView['state'], members: [], unreadLogs: 0, reconnect: false }
  page.view = { ...base, requests: [asked] } satisfies OrgView
  page.params = new URLSearchParams({ id: record.orgId })
  await act(async () => root.render(<OrgClient />))
  expect(page.listRepos).toHaveBeenCalledTimes(1)

  page.view = { ...base, requests: [{ ...asked, status: 'done' as const }] } satisfies OrgView
  await act(async () => root.render(<OrgClient />))
  expect(page.listRepos).toHaveBeenCalledTimes(2)

  page.view = { ...base, requests: [{ ...asked, status: 'done' as const }] } satisfies OrgView
  await act(async () => root.render(<OrgClient />))
  expect(page.listRepos).toHaveBeenCalledTimes(2)
})

it('reads the repositories once per change on an organization made in Forge too', async () => {
  page.sdkReady = true
  const forgeRecord = { ...record, room: record.orgId }
  page.records = [forgeRecord]
  const asked = { ...request('0123456789abcdef'), status: 'collecting' as const }
  const base = { record: forgeRecord, roster: { threshold: 2, members: record.members } as unknown as OrgView['roster'], state: {} as OrgView['state'], members: [], unreadLogs: 0, reconnect: false }
  page.view = { ...base, requests: [asked] } satisfies OrgView
  page.params = new URLSearchParams({ id: record.orgId })
  await act(async () => root.render(<OrgClient />))
  expect(page.listRepos).toHaveBeenCalledTimes(1)
  page.view = { ...base, requests: [{ ...asked, status: 'done' as const }] } satisfies OrgView
  await act(async () => root.render(<OrgClient />))
  expect(page.listRepos).toHaveBeenCalledTimes(2)
})

it('turnedDone: only a transition seen on this page, and not for requests this tab finished itself', () => {
  const r = (id: string, status: RequestView['status']): RequestView => ({ ...request(id), status })
  const before = new Map<string, RequestView['status']>([['a', 'collecting'], ['b', 'done']])
  expect(turnedDone(before, [r('a', 'done')], new Set())).toBe(true)
  expect(turnedDone(before, [r('a', 'done')], new Set(['a']))).toBe(false)
  expect(turnedDone(before, [r('b', 'done'), r('c', 'done')], new Set())).toBe(false)
  expect(turnedDone(before, [r('a', 'ready')], new Set())).toBe(false)
})

it('ForgeOrgPage shows sent banner, dismiss, OrgProfileEditor (without PublishOrg), earlier requests, and unreadLogs', () => {
  const forgeRecord = { ...record, room: record.orgId }
  page.records = [forgeRecord]
  page.showStubs = true
  const linked = request('0123456789abcdef')
  const earlierDone = { ...request('aaaa1111bbbb2222'), status: 'done' as const }
  page.view = {
    record: forgeRecord,
    roster: { threshold: 2, members: record.members } as unknown as OrgView['roster'],
    state: {} as OrgView['state'],
    members: [],
    requests: [linked, earlierDone],
    unreadLogs: 1,
    reconnect: false,
  } satisfies OrgView
  page.params = new URLSearchParams({ id: record.orgId, request: '0123', sent: '1' })
  act(() => root.render(<OrgClient />))

  expect(host.querySelector('[data-testid="org-send"]')).not.toBeNull()
  expect(host.querySelector('[data-testid="stub-publish-org"]')).toBeNull()
  expect(host.querySelector('[data-testid="stub-org-profile-editor"]')).not.toBeNull()
  expect(host.querySelector('[data-testid="org-unread-logs"]')?.textContent).toContain("One member's messages")
  expect(host.textContent).toContain('Earlier requests (1)')

  // Dismiss hides the linked request and sent banner and shows the dismissed notice.
  act(() => (host.querySelector('[data-testid="org-dismiss"]') as HTMLButtonElement).click())
  expect(host.querySelector('[data-testid="org-send"]')).toBeNull()
  expect(host.querySelector('[data-testid="org-dismissed"]')?.textContent).toBe('Dismissed · Back to Acme')
})

it('ForgeOrgPage shows a loading state while requests load and surfaces request-load errors even when the org read succeeded', () => {
  const forgeRecord = { ...record, room: record.orgId }
  page.records = [forgeRecord]
  page.forgeRead = { current: null }
  page.view = null
  page.viewError = null
  page.params = new URLSearchParams({ id: record.orgId })
  act(() => root.render(<OrgClient />))
  expect(host.textContent).toContain("Reading the organization's requests")

  page.viewError = 'Could not read requests from Platform'
  act(() => root.render(<OrgClient />))
  expect(host.textContent).toContain('Could not read requests from Platform')
})
