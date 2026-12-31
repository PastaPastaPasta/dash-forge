// @vitest-environment jsdom
/**
 * QW-075: on a private repo, "Add as writer" on an accepted invitation opens the confirm, as it
 * does on a public repo, once the form has checked their encryption key; it used to only fill the
 * form. An identity with no encryption key gets the form's note, and nothing opens.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepoHome } from '@/lib/view'
import type { PrivateSession } from '@/lib/repo/private-session'

const { keyOk, accepted, planRotation, removePrivateMember, changeMemberRole } = vi.hoisted(() => ({ changeMemberRole: vi.fn(async () => undefined), keyOk: { value: true }, accepted: { value: true }, planRotation: vi.fn(), removePrivateMember: vi.fn(async () => undefined) }))
vi.mock('@/lib/repo/private-members', async (orig) => ({
  ...(await orig<typeof import('@/lib/repo/private-members')>()),
  planRotation,
  removePrivateMember,
  hasUsableEncryptionKey: async () => keyOk.value,
}))
vi.mock('@/lib/repo', async (orig) => ({ ...(await orig<object>()), changeMemberRole }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'devnet' }) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ signer: { identityId: OWNER }, identity: OWNER, balance: '1000000000', keyLimits: null }) }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ check: () => true, failed: (e: unknown) => String(e), disabledReason: null }) }))
vi.mock('@/hooks/use-private-write', () => ({ usePrivateWrite: () => ({ context: { ops: { keyIds: [1] } }, done: () => undefined }) }))
vi.mock('@/hooks/use-dpns-name', () => ({ useDpnsName: (id: string) => (id === INVITEE ? 'invitee.dash' : undefined) }))
vi.mock('@/components/author', () => ({ Author: ({ identityId }: { identityId: string }) => <span>{identityId}</span> }))
vi.mock('@/components/org/owner-author', () => ({ OwnerAuthor: ({ ownerId }: { ownerId: string }) => <span>{ownerId}</span> }))
vi.mock('@/components/repo/invite-banner', () => ({
  mayAdd: (c: { accepted: boolean | null; error: string | null }) => c.accepted === true || (c.accepted === null && c.error !== null),
  useInviteAccepted: (_repo: unknown, id: string | null) => ({ accepted: id === null ? null : accepted.value, checking: false, error: null, recheck: () => undefined }),
  ConsentCheck: ({ identity, check }: { identity: string | null; check: { accepted: boolean | null } }) =>
    identity !== null && check.accepted === false ? <p data-testid="consent-missing">not accepted</p> : null,
  CopyInviteButton: ({ role }: { role: string }) => <button type="button" data-testid="copy-invite" data-role={role}>Copy invite link</button>,
  Invitations: ({ onPick }: { onPick: (id: string, role: 'writer' | 'maintainer') => void }) => (
    <button type="button" data-testid="pick" onClick={() => onPick(INVITEE, 'writer')}>
      Add as writer
    </button>
  ),
}))
vi.mock('@/hooks/use-environments', () => ({
  useEnvironments: () => ({ state: { data: { book: { manifests: [] } }, error: null } }),
  useEnvWriter: () => null,
  useRepoPeople: () => null,
}))

import { base58Encode } from '@/lib/auth/base58'
import { loadInviteMarks } from '@/lib/view/home-invites'
import { PrivateMembers } from './private-members'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OWNER = base58Encode(new Uint8Array(32).fill(1))
const INVITEE = base58Encode(new Uint8Array(32).fill(7))
const home = { repo: { repoId: 'R', name: 'secret', ownerId: OWNER, visibility: 'private', forge: { core: 'C', collab: 'L', community: 'M' } } } as unknown as RepoHome
const session = {
  members: [{ identity: OWNER, role: 'maintainer' }],
  resolution: { currentEpoch: 0, writeEpoch: 0 },
  anchors: new Map(),
} as unknown as PrivateSession

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const openMenu = (member: string, item: string): void => {
  const row = [...host.querySelectorAll('[data-testid="member-row"]')].find((r) => r.textContent?.includes(member))!
  act(() => row.querySelector<HTMLButtonElement>('button[aria-haspopup]')!.click())
  act(() => [...row.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent === item)!.click())
}

const pick = async (): Promise<void> => {
  await act(async () => {
    root.render(<PrivateMembers home={home} session={session} />)
  })
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-testid="pick"]')!.click()
    await new Promise((r) => setTimeout(r, 0))
  })
}

describe('private repo: Add as … on an accepted invitation', () => {
  it('opens the confirm once their encryption key checks out', async () => {
    keyOk.value = true
    await pick()
    expect(host.querySelector('[role="dialog"] h2')?.textContent).toBe('Add with Write access')
    expect(host.querySelector<HTMLInputElement>('#member-id')!.value).toBe(INVITEE)
  })

  it('names them in the confirm by their DPNS name', async () => {
    keyOk.value = true
    await pick()
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Gives invitee.dash Write access and shares the repo's key with them.")
  })

  it("offers the invite link, not a disabled Add, for a typed identity that hasn't accepted (QW4-036)", async () => {
    keyOk.value = true
    accepted.value = false
    await act(async () => {
      root.render(<PrivateMembers home={home} session={session} />)
    })
    const input = host.querySelector<HTMLInputElement>('#member-id')!
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
      setValue?.call(input, INVITEE)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 0))
    })
    expect([...host.querySelectorAll('button')].find((b) => b.textContent === 'Add')).toBeUndefined()
    expect(host.querySelector('[data-testid="copy-invite"]')?.getAttribute('data-role')).toBe('writer')
    expect(host.querySelector('[data-testid="consent-missing"]')).not.toBeNull()
    accepted.value = true
  })

  it('opens nothing for an identity with no encryption key, and the form says why', async () => {
    keyOk.value = false
    await pick()
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(host.querySelector('[data-testid="member-no-key"]')).not.toBeNull()
  })
})

describe('private member removal', () => {
  async function openRemoval(): Promise<HTMLElement> {
    const removing = {
      ...session,
      members: [...session.members, { identity: INVITEE, role: 'maintainer' }, { identity: 'reader', role: 'writer' }],
      anchors: new Map([[1, { epoch: 1, owner: INVITEE, createdAt: 0 }]]),
      wraps: [],
      resolution: { currentEpoch: 1, writeEpoch: 0, keys: new Map([[0, {}]]) },
    } as unknown as PrivateSession
    await act(async () => root.render(<PrivateMembers home={home} session={removing} />))
    openMenu(INVITEE, 'Remove from repo')
    return host.querySelector<HTMLElement>('[role="dialog"]')!
  }

  it('shows the lost history and unreachable member before the owner signs', async () => {
    planRotation.mockReturnValue({ unreachable: ['reader'], recipients: [{ done: false }], bots: [] })
    const dialog = await openRemoval()
    expect(dialog.querySelector('[data-testid="removal-vanishing"]')?.textContent).toContain('becomes unreadable')
    expect(dialog.textContent).toContain("1 remaining member has no encryption key and won't get the new key")
    expect([...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Sign & remove')?.disabled).toBe(false)
  })

  it("marks their standing consent handled, so the home doesn't list them as ready to join", async () => {
    planRotation.mockReturnValue({ unreachable: [], recipients: [{ done: false }], bots: [] })
    const dialog = await openRemoval()
    await act(async () => {
      ;[...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Sign & remove')!.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(removePrivateMember).toHaveBeenCalled()
    expect(Object.keys(await loadInviteMarks('devnet', OWNER))).toEqual([`R:${INVITEE}`])
  })

  it('shows a failed plan in the dialog and blocks signing without quoting a price', async () => {
    planRotation.mockImplementation(() => { throw new Error('Import your current encryption key to plan the removal.') })
    const dialog = await openRemoval()
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Import your current encryption key')
    expect([...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Sign & remove')?.disabled).toBe(true)
    expect(dialog.textContent).not.toMatch(/DASH|action is free/)
  })
})

describe('private member role change', () => {
  const withMember = (role: string): PrivateSession =>
    ({
      ...session,
      members: [...session.members, { identity: INVITEE, role }],
      anchors: new Map(),
      wraps: [],
      resolution: { currentEpoch: 0, writeEpoch: 0, keys: new Map([[0, {}]]) },
    }) as unknown as PrivateSession
  const choose = async (role: string, to: string): Promise<HTMLElement> => {
    await act(async () => root.render(<PrivateMembers home={home} session={withMember(role)} />))
    openMenu(INVITEE, 'Change role')
    act(() => host.querySelector<HTMLButtonElement>(`[data-testid="member-row"] [data-role="${to}"]`)!.click())
    return host.querySelector<HTMLElement>('[role="dialog"]')!
  }

  it('asks once, and keeps the key between Write and Triage', async () => {
    const dialog = await choose('writer', 'triage')
    expect(dialog.textContent).toContain("Changes invitee.dash's access from Write to Triage. They don't need to accept again.")
    expect(dialog.textContent).not.toContain('rotates')
    await act(async () => {
      ;[...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Sign & change')!.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(changeMemberRole).toHaveBeenCalledWith(undefined, undefined, home.repo, INVITEE, 'writer', 'triage', expect.any(String), { keyIds: [1] }, expect.any(Boolean), expect.any(Function))
  })

  it('asks to remove them with the role they hold now, when a change lands under the open dialog', async () => {
    await act(async () => root.render(<PrivateMembers home={home} session={withMember('writer')} />))
    openMenu(INVITEE, 'Remove from repo')
    await act(async () => root.render(<PrivateMembers home={home} session={withMember('triage')} />))
    const dialog = host.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('Remove Triage access')
    expect(dialog.textContent).toContain('rotates the repo key')
  })

  it('says that leaving Maintain rotates the key, and blocks it when that cannot be planned', async () => {
    planRotation.mockImplementation(() => { throw new Error('Import your current encryption key to plan the change.') })
    const dialog = await choose('maintainer', 'writer')
    expect(dialog.textContent).toContain('The repo key rotates')
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Import your current encryption key')
    expect([...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Sign & change')?.disabled).toBe(true)
  })
})
