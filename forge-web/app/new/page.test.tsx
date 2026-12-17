// @vitest-environment jsdom
/**
 * The New repository form's "Turn on members-only content now" (DESIGN §11 Q3, §10 "Creating a
 * repo"): ticked by default for a public repo with its measured cost; unticking creates without
 * it; no encryption key in this browser turns it off with the way to set one up; a locked tab keeps
 * Create usable and unlocks inside the confirmation; a create whose members-only step failed opens the repo
 * with the notice that offers to turn it on.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const push = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }))
vi.mock('@/components/app-shell', () => ({ AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
vi.mock('@/components/ui/network-badge', () => ({ isForgeDeployed: () => true, NotDeployedState: () => null }))
vi.mock('@/components/sign-in-button', () => ({ SignInButton: () => null }))
vi.mock('@/components/auth/unlock-more', () => ({ UnlockMore: ({ title, testId }: { title: string; testId: string }) => <div data-testid={testId}>{title}</div> }))
vi.mock('@/components/encryption-key-panel', () => ({
  EncryptionKeyPanel: ({ inline }: { inline: { title: string; testId: string; unlockTestId: string } }) => (
    <div data-testid={inline.testId} data-inline-title={inline.title} data-unlock-testid={inline.unlockTestId} />
  ),
}))
vi.mock('@/components/ui/cost-preview', () => ({ CostPreview: ({ cost }: { cost: { credits: number } }) => <div data-testid="cost">{cost.credits}</div> }))
vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: ({ open, description, blocked, confirmLabel, onConfirm }: { open: boolean; description: string; blocked?: React.ReactNode; confirmLabel: string; onConfirm: () => Promise<void> }) =>
    open ? (
      <div data-testid="confirm">
        <p>{description}</p>
        {blocked}
        <button type="button" data-testid="sign" aria-label={confirmLabel} disabled={blocked != null} onClick={() => void onConfirm()}>
          Sign
        </button>
      </div>
    ) : null,
}))
vi.mock('@/lib/constants', async (orig) => ({
  ...(await orig<typeof import('@/lib/constants')>()),
  ACTIVE_NETWORK: { v2: { core: 'CORE', collab: 'COLLAB', community: 'COMMUNITY', group: 'GROUP' } },
  DEFAULT_NETWORK: 'devnet',
  networkName: () => 'devnet',
}))
let unlockScope: 'full' | 'signing' = 'full'
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: 'me', signer: { identityId: 'me' }, unlockScope }) }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true }) }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ disabledReason: null, check: () => true }) }))
const ops = { keyId: 4, keyIds: [4] }
let held: typeof ops | null | Error | Promise<typeof ops | null> = ops
vi.mock('@/lib/auth/encryption-key', () => ({
  encryptionOps: async () => {
    if (held instanceof Error) throw held
    return held
  },
}))
const toast = vi.fn()
vi.mock('@/hooks/use-toasts', () => ({ toast: (t: unknown) => toast(t) }))
vi.mock('@/lib/auth/vault', () => ({ onEncryptionKeyChange: () => () => undefined, onSyncKeyChange: () => () => undefined, onVaultLock: () => () => undefined, heldSyncKeyId: async () => null, withSyncKey: async () => null }))
const createRepo = vi.fn()
let pending: unknown[] = []
vi.mock('@/lib/repo', async (orig) => ({
  ...(await orig<typeof import('@/lib/repo')>()),
  createRepo: (...args: unknown[]) => createRepo(...args),
  pendingRepoCreations: async () => pending,
  repoCreationFirsts: async () => ({ first: {}, rest: {} }),
}))

import NewRepoPage from './page'
import { aboutDash, enableEstimate } from '@/lib/view/audience'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  held = ops
  unlockScope = 'full'
  pending = []
  push.mockReset()
  toast.mockReset()
  createRepo.mockReset()
  createRepo.mockResolvedValue({ repoId: 'R', name: 'demo', membersOnly: { on: true } })
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const q = (id: string): HTMLElement | null => host.querySelector(`[data-testid="${id}"]`)
const box = (): HTMLInputElement => q('repo-members-only') as HTMLInputElement
const createButton = (): HTMLButtonElement => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Create repository') as HTMLButtonElement
const flush = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
  }
}
async function render(): Promise<void> {
  act(() => root.render(<NewRepoPage />))
  await flush()
  const name = host.querySelector('#repo-name') as HTMLInputElement
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'demo')
    name.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await flush()
}
async function createIt(): Promise<void> {
  act(() => createButton().click())
  await flush()
  act(() => q('sign')!.click())
  await flush()
}

describe('/new: members-only content at creation', () => {
  it('is ticked by default for a public repo, with the Turn on sheet’s cost, and the create turns it on', async () => {
    await render()
    expect(box().checked).toBe(true)
    expect(box().disabled).toBe(false)
    const details = q('new-members-details') as HTMLDetailsElement
    expect(details.open).toBe(false)
    expect(details.querySelector('summary')?.textContent).toBe('Members-only content (on)')
    expect((host.querySelector('#repo-name') as HTMLInputElement).placeholder).toBe('my-project')
    expect(q('members-only-create')?.textContent).toContain(`Turn on members-only content now (about ${aboutDash(enableEstimate(1))})`)
    const withIt = Number(q('cost')?.textContent)
    act(() => box().click())
    expect(box().checked).toBe(false)
    expect(Number(q('cost')?.textContent)).toBe(withIt - enableEstimate(1))
    act(() => box().click())
    act(() => createButton().click())
    await flush()
    expect(q('confirm')?.textContent).toContain('Members-only content will be on')
    act(() => q('sign')!.click())
    await flush()
    const [, , , input, , privateCreate] = createRepo.mock.calls[0] as unknown[]
    expect(input).toMatchObject({ name: 'demo', membersOnly: true })
    expect(typeof (privateCreate as { membersOnly?: unknown }).membersOnly).toBe('function')
    expect(push.mock.calls[0]?.[0]).not.toContain('membersOnly=failed')
  })

  it('unticked: the create leaves it off', async () => {
    await render()
    act(() => box().click())
    expect(q('new-members-details')?.querySelector('summary')?.textContent).toBe('Members-only content (off)')
    await createIt()
    const input = createRepo.mock.calls[0]?.[3] as Record<string, unknown>
    expect(input['membersOnly']).toBeUndefined()
  })

  it('is off for a private repo (always members-only) and absent from the form', async () => {
    await render()
    act(() => q('visibility-private')!.click())
    await flush()
    expect(q('repo-members-only')).toBeNull()
  })

  it('without an encryption key in this browser: off, disabled, with the way to set one up', async () => {
    held = null
    await render()
    expect(box().checked).toBe(false)
    expect(box().disabled).toBe(true)
    expect(q('new-members-details')?.querySelector('summary')?.textContent).toBe('Members-only content (off: needs your encryption key)')
    expect(q('members-only-create')?.querySelector('a')?.textContent).toBe('Set up your encryption key')
    expect(createButton().disabled).toBe(false)
  })

  it('a locked tab keeps Create usable: the confirmation unlocks first, then signs with members-only content on', async () => {
    unlockScope = 'signing'
    await render()
    expect(box().checked).toBe(true)
    expect(q('new-members-details')?.querySelector('summary')?.textContent).toBe('Members-only content (on)')
    expect((q('new-members-details') as HTMLDetailsElement).open).toBe(false)
    expect(q('new-members-unlock')).toBeNull()
    expect(q('new-unlock')).toBeNull()
    expect(createButton().disabled).toBe(false)
    expect(q('new-repo-blocked')).toBeNull()
    act(() => createButton().click())
    await flush()
    expect(q('confirm')?.textContent).toContain('Members-only content will be on')
    expect(q('new-unlock')?.textContent).toBe('Unlock to turn on members-only content')
    const sign = q('sign') as HTMLButtonElement
    expect(sign.getAttribute('aria-label')).toBe('Sign & create')
    expect(sign.disabled).toBe(true)
    unlockScope = 'full'
    act(() => root.render(<NewRepoPage />))
    await flush()
    expect(q('new-unlock')).toBeNull()
    expect((q('sign') as HTMLButtonElement).disabled).toBe(false)
    act(() => q('sign')!.click())
    await flush()
    expect(createRepo.mock.calls[0]?.[3]).toMatchObject({ name: 'demo', membersOnly: true })
  })

  it('a locked tab with members-only content unticked creates without asking for an unlock', async () => {
    unlockScope = 'signing'
    await render()
    act(() => box().click())
    act(() => createButton().click())
    await flush()
    expect(q('new-unlock')).toBeNull()
    act(() => q('sign')!.click())
    await flush()
    expect((createRepo.mock.calls[0]?.[3] as Record<string, unknown>)['membersOnly']).toBeUndefined()
  })

  it('a locked tab keeps a private create usable: the confirmation unlocks first', async () => {
    unlockScope = 'signing'
    await render()
    act(() => q('visibility-private')!.click())
    await flush()
    expect(q('new-private-unlock')).toBeNull()
    expect(createButton().disabled).toBe(false)
    act(() => createButton().click())
    await flush()
    expect(q('new-unlock')?.textContent).toBe('Unlock to create a private repo')
    expect((q('sign') as HTMLButtonElement).disabled).toBe(true)
    unlockScope = 'full'
    act(() => root.render(<NewRepoPage />))
    await flush()
    expect((q('sign') as HTMLButtonElement).disabled).toBe(false)
    act(() => q('sign')!.click())
    await flush()
    expect(createRepo.mock.calls[0]?.[3]).toMatchObject({ name: 'demo', visibility: 'private' })
  })

  it('a locked tab finishing an unfinished private creation unlocks in the confirmation first', async () => {
    unlockScope = 'signing'
    pending = [{ input: { name: 'half', visibility: 'private' }, done: ['repo'] }]
    await render()
    const finish = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Finish creating half') as HTMLButtonElement
    act(() => finish.click())
    await flush()
    expect(q('new-unlock')?.textContent).toBe('Unlock to create a private repo')
    expect((q('sign') as HTMLButtonElement).disabled).toBe(true)
    unlockScope = 'full'
    act(() => root.render(<NewRepoPage />))
    await flush()
    act(() => q('sign')!.click())
    await flush()
    expect(createRepo.mock.calls[0]?.[3]).toEqual({ name: 'half', visibility: 'private' })
  })

  it('an unlocked tab asks for no unlock in the confirmation', async () => {
    await render()
    act(() => createButton().click())
    await flush()
    expect(q('new-unlock')).toBeNull()
    expect((q('sign') as HTMLButtonElement).disabled).toBe(false)
  })

  it('a locked tab that turns out to hold no encryption key: the box stays closed and says so', async () => {
    unlockScope = 'signing'
    held = null
    await render()
    const details = q('new-members-details') as HTMLDetailsElement
    expect(details.querySelector('summary')?.textContent).toBe('Members-only content (off: needs your encryption key)')
    expect(details.open).toBe(false)
  })

  it('shows no "(on)" while the key check runs: the label keeps its place unseen until it settles', async () => {
    let settle: (v: typeof ops | null) => void = () => undefined
    held = new Promise<typeof ops | null>((r) => (settle = r))
    await render()
    const label = (q('new-members-details') as HTMLDetailsElement).querySelector('summary span')!
    expect(label.className).toContain('invisible')
    expect(label.getAttribute('aria-hidden')).toBe('true')
    await act(async () => settle(null))
    await flush()
    expect(label.className).not.toContain('invisible')
    expect(label.hasAttribute('aria-hidden')).toBe(false)
    expect(label.textContent).toBe('(off: needs your encryption key)')
  })

  it('shows "(on)" once a pending key check finds the key', async () => {
    let settle: (v: typeof ops | null) => void = () => undefined
    held = new Promise<typeof ops | null>((r) => (settle = r))
    await render()
    const label = (q('new-members-details') as HTMLDetailsElement).querySelector('summary span')!
    expect(label.className).toContain('invisible')
    await act(async () => settle(ops))
    await flush()
    expect(label.className).not.toContain('invisible')
    expect(label.textContent).toBe('(on)')
  })

  it('a key read that fails opens the box to say so, and unticking inside it keeps it open', async () => {
    held = new Error('forge-collab could not be read')
    await render()
    expect((q('new-members-details') as HTMLDetailsElement).open).toBe(true)
    act(() => box().click())
    expect((q('new-members-details') as HTMLDetailsElement).open).toBe(true)
  })

  it('a locked tab with no encryption key stored: a private create sets the key up in place, not in Settings', async () => {
    unlockScope = 'signing'
    held = null
    await render()
    act(() => q('visibility-private')!.click())
    await flush()
    const setup = q('private-no-key')!
    expect(setup.dataset.inlineTitle).toBe('Unlock to create a private repo')
    expect(setup.dataset.unlockTestid).toBe('new-private-unlock')
    expect(q('private-facts')!.textContent).not.toMatch(/Settings/)
    expect(q('private-facts')!.querySelector('a[href^="/settings"]')).toBeNull()
    expect(createButton().disabled).toBe(true)
    expect(createButton().title).toMatch(/Add your encryption key/)
    expect(createButton().title).not.toMatch(/Settings/)
  })

  it('a failed members-only step says why and opens the repo with the notice', async () => {
    createRepo.mockResolvedValue({ repoId: 'R', name: 'demo', membersOnly: { on: false, error: 'quorum not found' } })
    await render()
    await createIt()
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ detail: 'quorum not found', tone: 'warn' }))
    expect(push.mock.calls[0]?.[0]).toContain('&membersOnly=failed')
  })

  it('a key read that fails never holds up a public create', async () => {
    held = new Error('forge-collab could not be read')
    await render()
    expect(box().checked).toBe(true)
    expect(q('members-key-error')?.textContent).toContain('forge-collab could not be read')
    expect(createButton().disabled).toBe(false)
  })

  it('shows, as the name is typed, what it will be created as and why a name is refused (Q5-C)', async () => {
    await render()
    const type = async (text: string): Promise<void> => {
      const name = host.querySelector('#repo-name') as HTMLInputElement
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, text)
        name.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await flush()
    }
    await type('My Repo')
    expect(q('repo-name-converted')?.textContent).toBe('Your new repository will be created as my-repo.')
    await type('.hidden')
    expect(q('repo-name-converted')?.textContent).toContain('hidden.')
    await type('my-repo')
    expect(q('repo-name-converted')).toBeNull()
    await type('!!!')
    expect(q('repo-name-converted')).toBeNull()
    expect(host.textContent).toContain('A repository name uses a–z')
    expect(createButton().disabled).toBe(true)
    expect(q('new-repo-blocked')?.textContent).toContain('A repository name uses a–z')
  })

  it('branch disclosure stays open while typing past a transient branch error', async () => {
    await render()
    const details = q('new-branch-details') as HTMLDetailsElement
    const branch = host.querySelector('#repo-branch') as HTMLInputElement
    expect(details.open).toBe(false)
    const setBranch = async (text: string): Promise<void> => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(branch, text)
        branch.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await flush()
    }
    await setBranch('feature/')
    expect(details.open).toBe(true)
    expect(host.querySelector('#repo-branch-error')).not.toBeNull()
    await setBranch('feature/l')
    expect(host.querySelector('#repo-branch-error')).toBeNull()
    expect(details.open).toBe(true)
  })
})
