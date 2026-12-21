// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { declaredOrgLink } from '@/lib/org/gate'
import type { OrgView } from '@/lib/org/service'
import type { OrgRecord } from '@/lib/org/store'

const DECLARED = declaredOrgLink('testnet', 2, 3)
const record: OrgRecord = {
  network: 'testnet',
  orgId: 'Org1111111111111111111111111111111111111111',
  room: 't_000102030405060708090a0b0c0d0e0f',
  relay: 'https://multisig.dashhq.org',
  authPub: 'a'.repeat(64),
  label: 'Acme',
  threshold: 2,
  members: [
    { index: 1, name: 'p1', authPub: 'a'.repeat(64) },
    { index: 2, name: 'p2', authPub: 'b'.repeat(64) },
    { index: 3, name: 'p3', authPub: 'c'.repeat(64) },
  ],
}

const org = vi.hoisted(() => ({ submit: vi.fn(async () => true) }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true }) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: null, signer: null }) }))
vi.mock('@/lib/repo/profile', async (orig) => ({
  ...(await orig<typeof import('@/lib/repo/profile')>()),
  readProfile: async () => ({ id: 'p', owner: record.orgId, revision: 1, fields: { displayName: 'Acme', links: ['https://acme.dev', DECLARED] }, pubkeys: [] }),
}))
vi.mock('./use-org-guard', () => ({ useOrgWriteGuard: () => () => true }))
vi.mock('./use-org-requester', async () => {
  const { newRequestCost } = await import('@/lib/org/cost')
  return { useOrgRequester: () => ({ record, dialog: null, submit: org.submit, cost: (parts: number) => ({ member: newRequestCost(parts, false), org: null }) }) }
})

const { OrgProfileEditor, NOTHING_TO_SEND } = await import('./org-profile-editor')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const view = (requests: OrgView['requests'] = []): OrgView => ({ record, roster: {} as OrgView['roster'], state: {} as OrgView['state'], members: [], requests, unreadLogs: 0, reconnect: false })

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
  org.submit.mockClear()
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await act(async () => await Promise.resolve())
}
const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

it('a member edits the profile in the normal form, without its declared link, and asks the co-signers', async () => {
  act(() => root.render(<OrgProfileEditor view={view()} />))
  await settle()
  act(() => (host.querySelector('[data-testid="org-profile-edit"]') as HTMLButtonElement).click())
  const links = [...host.querySelectorAll<HTMLInputElement>('input[aria-label^="Link "]')]
  expect(links.map((l) => l.value)).toEqual(['https://acme.dev', ''])
  expect(host.textContent).toContain('Up to 3, https only.')
  act(() => (host.querySelector('[data-testid="profile-add-link"]') as HTMLButtonElement).click())
  expect(host.querySelectorAll('input[aria-label^="Link "]')).toHaveLength(3)
  expect(host.querySelector('[data-testid="profile-add-link"]')).toBeNull()
  expect((host.querySelector('[data-testid="org-profile-save"]') as HTMLButtonElement).disabled).toBe(false)
  act(() => (host.querySelector('[data-testid="org-profile-save"]') as HTMLButtonElement).click())
  expect(host.querySelector('[data-testid="org-profile-save-note"]')?.textContent).toBe('Nothing changed.')
  expect([...document.querySelectorAll('button')].some((b) => b.textContent === 'Sign & ask co-signers')).toBe(false)
  act(() => type(host.querySelector('#profile-bio') as HTMLTextAreaElement, 'We build tools'))
  expect(host.querySelector('[data-testid="org-profile-save-note"]')?.textContent).toBe('')
  expect(host.textContent).toMatch(/DASH/)
  act(() => (host.querySelector('[data-testid="org-profile-save"]') as HTMLButtonElement).click())
  const confirm = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Sign & ask co-signers')!
  await act(async () => confirm.click())
  await settle()
  expect(org.submit).toHaveBeenCalledTimes(1)
  expect(host.querySelector('[data-testid="org-profile-form"]')).toBeNull()
})

it('an edit that would write nothing says so, and the form stays', async () => {
  org.submit.mockImplementationOnce(async () => false)
  act(() => root.render(<OrgProfileEditor view={view()} />))
  await settle()
  act(() => (host.querySelector('[data-testid="org-profile-edit"]') as HTMLButtonElement).click())
  act(() => type(host.querySelector('#profile-bio') as HTMLTextAreaElement, 'We build tools'))
  act(() => (host.querySelector('[data-testid="org-profile-save"]') as HTMLButtonElement).click())
  await act(async () => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Sign & ask co-signers')!.click())
  await settle()
  expect(document.body.textContent).toContain(NOTHING_TO_SEND)
  expect(host.querySelector('[data-testid="org-profile-form"]')).not.toBeNull()
})

it('a field that breaks the rule shows its error, and Save focuses it instead of asking to sign', async () => {
  act(() => root.render(<OrgProfileEditor view={view()} />))
  await settle()
  act(() => (host.querySelector('[data-testid="org-profile-edit"]') as HTMLButtonElement).click())
  act(() => (host.querySelector('[data-testid="org-profile-save"]') as HTMLButtonElement).click())
  expect(host.querySelector('[data-testid="org-profile-save-note"]')?.textContent).toBe('Nothing changed.')
  act(() => type(host.querySelector('#profile-location') as HTMLInputElement, 'x'.repeat(200)))
  expect(host.querySelector('[data-testid="org-profile-save-note"]')?.textContent).toBe('')
  expect(host.querySelector('[data-testid="profile-error-location"]')).not.toBeNull()
  act(() => (host.querySelector('[data-testid="org-profile-save"]') as HTMLButtonElement).click())
  expect(document.activeElement?.id).toBe('profile-location')
  expect(host.textContent).not.toContain('Nothing changed.')
  expect([...document.querySelectorAll('button')].some((b) => b.textContent === 'Sign & ask co-signers')).toBe(false)
})

it('while a profile change waits for signatures, Edit profile is unavailable and says why', async () => {
  const waiting = { status: 'collecting', proposals: [{ decoded: { documentType: 'profile' } }] } as unknown as OrgView['requests'][number]
  act(() => root.render(<OrgProfileEditor view={view([waiting])} />))
  await settle()
  expect((host.querySelector('[data-testid="org-profile-edit"]') as HTMLButtonElement).disabled).toBe(true)
  expect(host.textContent).toContain('A profile change is waiting for signatures.')
})

it('a profile request that opens while the form is open closes the form, so an old draft is never sent', async () => {
  act(() => root.render(<OrgProfileEditor view={view()} />))
  await settle()
  act(() => (host.querySelector('[data-testid="org-profile-edit"]') as HTMLButtonElement).click())
  expect(host.querySelector('[data-testid="org-profile-form"]')).not.toBeNull()
  const waiting = { status: 'collecting', proposals: [{ decoded: { documentType: 'profile' } }] } as unknown as OrgView['requests'][number]
  act(() => root.render(<OrgProfileEditor view={view([waiting])} />))
  await settle()
  act(() => root.render(<OrgProfileEditor view={view([{ ...waiting, status: 'done' } as OrgView['requests'][number]])} />))
  await settle()
  expect(host.querySelector('[data-testid="org-profile-form"]')).toBeNull()
  expect(host.querySelector('[data-testid="org-profile-edit"]')).not.toBeNull()
})
