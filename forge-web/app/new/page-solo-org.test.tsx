// @vitest-environment jsdom
/**
 * A 1-of-1 organization's New repository confirm: the member is shown its own part (the consent its
 * Maintain grant needs) and the organization's part; the dialog's precheck and the write guard
 * admit that same part plus the margin, not a co-signer request.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CostPreview } from '@/lib/sdk'

const ORG = 'O'.repeat(43)
const record = { orgId: ORG, label: 'Anvil Guild', threshold: 1, members: ['me'], room: 'forge' }
const dialog = vi.hoisted(() => ({ props: null as null | { description: string; cost: CostPreview; orgCost?: CostPreview; toast?: unknown; onConfirm: (intent?: string) => Promise<void> } }))
const requester = vi.hoisted(() => ({ submit: vi.fn(async () => true) }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }))
vi.mock('@/components/app-shell', () => ({ AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
vi.mock('@/components/ui/network-badge', () => ({ isForgeDeployed: () => true, NotDeployedState: () => null }))
vi.mock('@/components/sign-in-button', () => ({ SignInButton: () => null }))
vi.mock('@/components/auth/unlock-more', () => ({ UnlockMore: () => null }))
vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: (p: { open: boolean; description: string; cost: CostPreview; orgCost?: CostPreview; toast?: unknown; onConfirm: (intent?: string) => Promise<void> }) => {
    if (p.open) dialog.props = p
    return null
  },
}))
vi.mock('@/lib/constants', async (orig) => ({
  ...(await orig<typeof import('@/lib/constants')>()),
  ACTIVE_NETWORK: { v2: { core: 'CORE', collab: 'COLLAB', community: 'COMMUNITY', group: 'GROUP' } },
  DEFAULT_NETWORK: 'devnet',
  networkName: () => 'devnet',
}))
const auth = vi.hoisted(() => ({ identity: 'me' as string | null }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: auth.identity, signer: auth.identity && { identityId: auth.identity }, unlockScope: 'full' }) }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true }) }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ disabledReason: null, check: () => true }) }))
vi.mock('@/lib/auth/encryption-key', () => ({ encryptionOps: async () => ({}) }))
vi.mock('@/hooks/use-toasts', () => ({ toast: vi.fn() }))
vi.mock('@/lib/auth/vault', () => ({ onEncryptionKeyChange: () => () => undefined, onSyncKeyChange: () => () => undefined, onVaultLock: () => () => undefined, heldSyncKeyId: async () => null, withSyncKey: async () => null }))
vi.mock('@/hooks/use-orgs', () => ({ useOrgRecords: () => [record] }))
vi.mock('@/components/org/use-org-requester', async () => {
  const { newRequestCost } = await import('@/lib/org/cost')
  return { useOrgRequester: (owner: string | null) => (owner === ORG ? { record, dialog: null, submit: requester.submit, solo: true, cost: (n: number) => ({ member: newRequestCost(n), org: null }) } : { record: null, dialog: null, submit: vi.fn(), solo: false, cost: (n: number) => ({ member: newRequestCost(n), org: null }) }) }
})
const steady = { contract: false, author: false, member: false }
vi.mock('@/lib/repo', async (orig) => ({
  ...(await orig<typeof import('@/lib/repo')>()),
  pendingRepoCreations: async () => [],
  // The member has written forge-core and holds a maintainer; the organization has a repo already.
  repoCreationFirsts: async () => ({ first: steady, rest: steady }),
}))

import NewRepoPage from './page'
import { newRequestCost } from '@/lib/org/cost'
import { previewSoloRepoCreate } from '@/lib/repo'
import { shownCredits } from '@/lib/sdk/cost'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  auth.identity = 'me'
  dialog.props = null
  requester.submit.mockClear()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const flush = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) await act(async () => new Promise((r) => setTimeout(r, 0)))
}

describe('/new for a 1-of-1 organization', () => {
  it('asks a signed-out visitor to sign in even with a remembered organization', async () => {
    auth.identity = null
    act(() => root.render(<NewRepoPage />))
    await flush()
    expect(host.textContent).toContain('Sign in to create a repo')
    expect(host.querySelector('#repo-name')).toBeNull()
  })

  it("shows the member's consent and the organization's part, and checks that same part", async () => {
    act(() => root.render(<NewRepoPage />))
    await flush()
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="visibility-private"]')!.click())
    const orgRadio = [...host.querySelectorAll<HTMLInputElement>('input[name="repo-owner"]')][1]!
    act(() => orgRadio.click())
    const name = host.querySelector('#repo-name') as HTMLInputElement
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'anvil')
      name.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flush()
    const create = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Create repository')!
    expect(create.disabled).toBe(true)
    expect(host.querySelector('[data-testid="visibility-private"]')?.getAttribute('aria-checked')).toBe('true')
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="visibility-public"]')!.click())
    expect(create.disabled).toBe(false)
    expect(host.querySelector('[data-testid="new-org-note"]')?.textContent).toContain('You pay')
    act(() => create.click())
    await flush()
    const expected = previewSoloRepoCreate({ name: 'anvil', protect: true }, { first: steady, rest: steady }, { first: steady, rest: steady })
    expect(dialog.props).not.toBeNull()
    expect(dialog.props!.description).toContain('public repo')
    expect(dialog.props!.cost).toEqual(expected.member)
    expect(dialog.props!.cost.admit.balance).toBeLessThan(newRequestCost(4).admit.balance)
    expect(shownCredits(dialog.props!.orgCost!)).toBe(shownCredits(expected.org))
    expect(dialog.props!.toast).toEqual({ done: 'Repository created', title: 'Repository created', running: 'Creating the repository…' })
    expect(host.querySelector('[data-testid="new-owner"]')!.textContent).not.toMatch(/\d of \d/)
    await act(async () => dialog.props!.onConfirm('intent-1'))
    expect(requester.submit).toHaveBeenCalledWith(expect.any(Function), 'intent-1', expected)
  })
})
