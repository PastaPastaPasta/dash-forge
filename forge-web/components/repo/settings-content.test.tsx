// @vitest-environment jsdom
/**
 * A private repo's Settings → Collaborators for a member whose tab has not opened the encryption
 * key: after a reload (the tab kept only the signing key) it offers the inline unlock; a browser
 * with no encryption key at all keeps the "add your encryption key" note (D-9).
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepoHome } from '@/lib/view'

const unlockMore = vi.fn(async () => undefined)
const viewer: { id: string | null; locked: string | null } = { id: 'owner', locked: null }
vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({
    identity: viewer.id,
    signer: viewer.id === null ? null : { identityId: viewer.id },
    balance: String(10n ** 10n),
    locked: viewer.locked !== null,
    lockedIdentity: viewer.locked,
    vaults: [{ identityId: viewer.id, methods: ['passphrase'] }],
    controller: { unlockMore },
    isLoading: false,
  }),
}))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'devnet' }) }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ disabledReason: null, check: () => true }) }))
const role: { value: 'maintainer' | 'writer' | null } = { value: 'maintainer' }
vi.mock('@/hooks/use-repo-chrome', () => ({ useViewerRole: () => ({ role: role.value, known: true }) }))
const memberList = vi.hoisted(() => ({ value: [{ identity: 'owner', role: 'maintainer' }] as { identity: string; role: string; createdAt?: number }[] }))
const revokeMember = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@/lib/repo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/repo')>()),
  readMembershipsCached: async () => memberList.value,
  revokeMember,
}))
vi.mock('@/hooks/use-environments', () => ({
  useEnvironments: () => ({ state: { data: { book: { manifests: [] } }, error: null } }),
  useEnvWriter: () => null,
  useRepoPeople: () => null,
}))
vi.mock('@/components/repo/repo-settings-sections', () => ({
  Card: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  GeneralSettings: () => null,
  BranchSettings: () => null,
  DangerZone: () => null,
  Section: ({ id, title, description, children }: { id?: string; title: string; description?: React.ReactNode; children: React.ReactNode }) => (
    <section id={id}>
      <h2>{title}</h2>
      {description !== undefined ? <p>{description}</p> : null}
      {children}
    </section>
  ),
}))
vi.mock('@/components/storage/repo-storage-policy', () => ({
  RepoStoragePolicy: ({ unlockAbove }: { unlockAbove?: boolean }) => <div data-testid="storage-policy" data-unlock-above={String(unlockAbove === true)} />,
}))
/** Whether the identity typed into Add a member accepted (null: still checking). */
const consent: { accepted: boolean | null; error: string | null } = { accepted: true, error: null }
/** An invitee who accepted, as the pending row's "Add as… Write" picks them; the props the page last gave Invitations. */
const PICKED = 'E6XMocAqKbmKBSVYNJ3ofRm3ZvjEDGDhqTfm7FwmPH7Z'
const invitations = vi.hoisted(() => ({ focus: undefined as string | undefined }))
const dpnsNames = vi.hoisted(() => ({ value: {} as Record<string, string> }))
vi.mock('@/hooks/use-dpns-name', async (orig) => ({
  ...(await orig<typeof import('@/hooks/use-dpns-name')>()),
  useDpnsName: (id: string) => dpnsNames.value[id],
}))
vi.mock('@/components/repo/invite-banner', () => ({
  mayAdd: (c: { accepted: boolean | null; error: string | null }) => c.accepted === true || (c.accepted === null && c.error !== null),
  Invitations: ({ focus, onPick }: { focus?: string; onPick: (id: string, role: 'writer') => void }) => {
    invitations.focus = focus
    return (
      <button type="button" data-testid="pick" onClick={() => onPick(PICKED, 'writer')}>
        pick
      </button>
    )
  },
  CopyInviteButton: ({ role }: { role: string }) => (
    <button type="button" data-testid="copy-invite" data-role={role}>
      Copy invite link
    </button>
  ),
  AcceptSelfLink: ({ href }: { href: string }) => (
    <a data-testid="accept-self" href={href}>
      Accept the invitation
    </a>
  ),
  useInviteAccepted: (_repo: unknown, id: string | null) => ({ accepted: id === null ? null : consent.accepted, checking: false, error: id === null ? null : consent.error, recheck: () => undefined }),
  INVITE_PARAM: 'invite',
  ConsentCheck: ({ identity, check, acceptHref }: { identity: string | null; check: { accepted: boolean | null }; acceptHref?: string }) =>
    identity !== null && check.accepted === false ? (
      <p data-testid={acceptHref === undefined ? 'consent-missing' : 'consent-missing-self'} data-accept-href={acceptHref}>
        not accepted
      </p>
    ) : null,
}))
// The query the page was opened with (`add=` from "Ask to be a maintainer").
const query = vi.hoisted(() => ({ params: {} as Record<string, string> }))
vi.mock('@/hooks/use-query-param', async (orig) => ({
  ...(await orig<typeof import('@/hooks/use-query-param')>()),
  useParam: (name: string, fallback = '') => query.params[name] ?? fallback,
}))
// The organization that owns the repo, when the signed-in member connected it (null: a person owns it).
const orgRecord = vi.hoisted(() => ({ value: null as { orgId: string; threshold: number; members: unknown[]; label: string } | null, solo: false }))
const orgSubmit = vi.hoisted(() => vi.fn(async () => true))
vi.mock('@/components/org/use-org-requester', async () => {
  const { orgChangeCost } = await import('@/lib/org/cost')
  return {
    useOrgRequester: () => ({
      record: orgRecord.value,
      dialog: null,
      solo: orgRecord.solo,
      submit: orgSubmit,
      cost: (parts: number, writes: import('@/lib/sdk').CostPreview) => orgChangeCost(orgRecord.solo, parts, writes),
    }),
  }
})
vi.mock('@/components/repo/webhook-settings', () => ({ WebhookSettings: () => null }))
vi.mock('@/components/repo/private-members', () => ({ PrivateMembers: () => <div data-testid="private-members" /> }))
vi.mock('@/components/author', () => ({
  Author: ({ identityId, fallbackName }: { identityId: string; fallbackName?: string | null }) => <span data-testid="author">{fallbackName ? `${fallbackName} ${identityId}` : identityId}</span>,
}))
/** The owning organization's name, read for any viewer (null: a person owns the repo). */
const ownerOrgName: { value: string | null } = { value: null }
vi.mock('@/components/org/owner-name', () => ({
  useOwnerName: () => ({ dpns: null, orgName: ownerOrgName.value, name: ownerOrgName.value }),
}))
vi.mock('@/components/ui/backend-badge', () => ({ BackendBadge: () => null }))
vi.mock('@/components/repo/private-repo-state', () => ({ PrivateRepoState: ({ access }: { access: string }) => <div data-testid="private-repo" data-access={access} /> }))

import { SettingsContent } from './settings-content'
import { loadInviteMarks } from '@/lib/view/home-invites'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function repoHome(visibility: 'private' | 'public', access?: 'locked' | 'no-key' | 'member' | 'outsider' | 'signed-out'): RepoHome {
  return {
    repo: { repoId: 'R', name: 'secret', ownerId: 'owner', visibility, forge: { core: 'C', collab: 'L', community: 'M' } },
    backend: { kind: 'platform', uris: [] },
    private: access === undefined ? undefined : access === 'member' ? { access, session: {} } : { access },
  } as unknown as RepoHome
}
const privateHome = (access: 'locked' | 'no-key' | 'member' | 'outsider' | 'signed-out'): RepoHome => repoHome('private', access)

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  unlockMore.mockClear()
  viewer.id = 'owner'
  viewer.locked = null
  role.value = 'maintainer'
  orgRecord.value = null
  ownerOrgName.value = null
  consent.accepted = true
  consent.error = null
  query.params = {}
  orgRecord.value = null
  invitations.focus = undefined
  dpnsNames.value = {}
  memberList.value = [{ identity: 'owner', role: 'maintainer' }]
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

/** Renders the page on the section `hash` names (the page shows one section at a time). */
async function render(home: RepoHome, hash = 'collaborators'): Promise<void> {
  window.location.hash = hash
  await act(async () => {
    root.render(<SettingsContent home={home} reload={() => undefined} />)
  })
}

describe('private repo Settings for a non-member (QW-079)', () => {
  for (const access of ['outsider', 'signed-out'] as const) {
    it(`shows a ${access} viewer the private-repo state, not settings that claim no branches`, async () => {
      await render(privateHome(access))
      expect(host.querySelector('[data-testid="private-repo"]')?.getAttribute('data-access')).toBe(access)
      expect(host.querySelector('nav[aria-label="Settings sections"]')).toBeNull()
      expect(host.textContent).not.toMatch(/Members/)
    })
  }
})

describe('private repo Settings → Collaborators before this tab opened the encryption key', () => {
  it('offers the inline unlock when the key is in the vault but this tab is signing-only', async () => {
    await render(privateHome('locked'))
    const unlock = host.querySelector('[data-testid="members-unlock"]')
    expect(unlock).not.toBeNull()
    expect(unlock?.textContent).toMatch(/Unlock this tab to add or remove members/)
    expect(host.textContent).not.toMatch(/add your encryption key to this browser/)
    // The passphrase unlocks this tab (the page then re-resolves the repo as a member).
    const input = host.querySelector<HTMLInputElement>('#members-unlock-passphrase')!
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      set.call(input, 'hunter2')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      input.form!.requestSubmit()
    })
    expect(unlockMore).toHaveBeenCalledWith({ passphrase: 'hunter2' })
  })

  it('keeps the "add your encryption key" note when this browser holds none', async () => {
    await render(privateHome('no-key'))
    expect(host.querySelector('[data-testid="members-unlock"]')).toBeNull()
    expect(host.textContent).toMatch(/add your encryption key to this browser/)
  })

  it('offers a locked member who is not the owner the unlock for the key epoch', async () => {
    viewer.id = 'writer'
    await render(privateHome('locked'))
    expect(host.querySelector('[data-testid="members-unlock"]')?.textContent).toMatch(/Unlock this tab to see the repo's key epoch/)
    expect(host.textContent).toMatch(/Only the owner can add or remove members/)
  })

  it('an unlocked member gets the private member view, without the unlock', async () => {
    await render(privateHome('member'))
    expect(host.querySelector('[data-testid="private-members"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="members-unlock"]')).toBeNull()
  })

  it("a public repo's owner still gets the add form", async () => {
    await render(repoHome('public'))
    expect(host.querySelector('#member-id')).not.toBeNull()
    expect(host.querySelector('[data-testid="members-unlock"]')).toBeNull()
  })
})

describe('one unlock per Settings page', () => {
  const unlockAbove = (): string | null | undefined => host.querySelector('[data-testid="storage-policy"]')?.getAttribute('data-unlock-above')

  it('a locked private repo: the Storage section defers to the unlock under Collaborators', async () => {
    await render(privateHome('locked'))
    expect(host.querySelectorAll('[data-testid="members-unlock"]')).toHaveLength(1)
    await render(privateHome('locked'), 'storage')
    expect(host.querySelectorAll('[data-testid="members-unlock"]')).toHaveLength(1)
    expect(unlockAbove()).toBe('true')
  })

  it('anywhere else the Storage section offers its own unlock when it needs one', async () => {
    for (const home of [repoHome('public'), privateHome('member'), privateHome('no-key')]) {
      await render(home, 'storage')
      expect(unlockAbove()).toBe('false')
    }
  })
})

describe('a non-maintainer on Settings (QW3-055)', () => {
  it('says the page is read-only and never asks an outsider to unlock storage for a repo they cannot push to', async () => {
    viewer.id = 'outsider'
    role.value = null
    await render(repoHome('public'), 'storage')
    expect(host.querySelector('[data-testid="settings-read-only"]')?.textContent).toMatch(/read-only: only its maintainers can change them/)
    expect(host.querySelector('[data-testid="storage-policy"]')).toBeNull()
  })

  it('tells a writer the same, and keeps their own push storage', async () => {
    viewer.id = 'writer'
    role.value = 'writer'
    await render(repoHome('public'), 'storage')
    expect(host.querySelector('[data-testid="settings-read-only"]')?.textContent).toMatch(/You're a writer here/)
    expect(host.querySelector('[data-testid="storage-policy"]')).not.toBeNull()
  })

  it('a maintainer gets no read-only note', async () => {
    await render(repoHome('public'))
    expect(host.querySelector('[data-testid="settings-read-only"]')).toBeNull()
  })
})

describe("a member of the organization that owns the repo, on its Settings", () => {
  const authors = (): (string | null)[] => [...host.querySelectorAll('[data-testid="member-row"] [data-testid="author"]')].map((a) => a.textContent)

  beforeEach(() => {
    viewer.id = 'member'
    role.value = null
    orgRecord.value = { orgId: 'owner', threshold: 2, members: ['member', 'b', 'c'], label: 'Acme' }
    ownerOrgName.value = 'Acme'
  })

  it('reads on General that changes become requests the organization signs, not that the page is read-only', async () => {
    await render(repoHome('public'), 'general')
    expect(host.querySelector('[data-testid="settings-read-only"]')).toBeNull()
    expect(host.querySelector('[data-testid="settings-org-requests"]')?.textContent).toBe('Changes you make here become requests the organization signs.')
    expect(host.textContent).not.toMatch(/read-only/)
  })

  it('gets the add form on Members under its own requests line, with no second note and no "immediately"', async () => {
    await render(repoHome('public'))
    expect(host.querySelector('[data-testid="settings-read-only"]')).toBeNull()
    expect(host.querySelector('[data-testid="settings-org-requests"]')).toBeNull()
    expect(host.querySelector('#member-id')).not.toBeNull()
    expect(host.textContent).not.toMatch(/read-only|takes effect immediately/)
  })

  it("keeps the maintainers' read-only note on a pane the organization's requests don't cover", async () => {
    await render(repoHome('public'), 'branches')
    expect(host.querySelector('[data-testid="settings-org-requests"]')).toBeNull()
    expect(host.querySelector('[data-testid="settings-read-only"]')?.textContent).toMatch(/only its maintainers can change them/)
  })

  it('names the organization in its own member row, beside its id', async () => {
    await render(repoHome('public'))
    expect(authors()).toEqual(['Acme owner'])
  })

  it('names it for an outsider too, who keeps the read-only note', async () => {
    orgRecord.value = null
    viewer.id = 'outsider'
    await render(repoHome('public'))
    expect(authors()).toEqual(['Acme owner'])
    expect(host.querySelector('[data-testid="settings-org-requests"]')).toBeNull()
    expect(host.querySelector('[data-testid="settings-read-only"]')?.textContent).toMatch(/read-only: only its maintainers can change them/)
  })

  it('leaves the owner row unnamed when a person owns the repo', async () => {
    orgRecord.value = null
    ownerOrgName.value = null
    await render(repoHome('public'))
    expect(authors()).toEqual(['owner'])
  })
})

describe('a viewer whose session is locked, or who is signed out, on Settings (QW4-035)', () => {
  const note = (): Element | null => host.querySelector('[data-testid="settings-read-only"]')

  it('tells a locked owner to unlock, not to sign in as a maintainer', async () => {
    viewer.id = null
    viewer.locked = 'owner'
    role.value = null
    await render(repoHome('public'))
    expect(note()?.textContent).toMatch(/Your session is locked, so these settings are read-only for now\. Unlock to change them\./)
    expect(note()?.textContent).not.toMatch(/Sign in as one of its maintainers/)
    expect(host.querySelector('[data-testid="settings-read-only-sign-in"]')?.textContent).toBe('Unlock')
  })

  it("tells a locked viewer who isn't the owner to unlock if they maintain it", async () => {
    viewer.id = null
    viewer.locked = 'someone'
    role.value = null
    await render(repoHome('public'))
    expect(note()?.textContent).toMatch(/Unlock to change them if you're one of its maintainers/)
  })

  it('asks a signed-out viewer to sign in as a maintainer', async () => {
    viewer.id = null
    role.value = null
    await render(repoHome('public'))
    expect(note()?.textContent).toMatch(/Sign in as one of its maintainers to change them/)
    expect(host.querySelector('[data-testid="settings-read-only-sign-in"]')?.textContent).toBe('Sign in')
  })
})

describe('Add a member checks the acceptance before pricing the add (QW4-036)', () => {
  const ID = 'EA8HsynH63cw1i8xQLoARwk43sDf74HrKut1D4RV3L35'
  const add = (): HTMLButtonElement => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Add') as HTMLButtonElement
  async function type(value: string): Promise<void> {
    const input = host.querySelector<HTMLInputElement>('#member-id')!
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
      setValue?.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  it("offers the invite link, not a disabled Add, when they haven't accepted", async () => {
    consent.accepted = false
    await render(repoHome('public'))
    await type(ID)
    expect(add()).toBeUndefined()
    expect(host.querySelector('[data-testid="copy-invite"]')?.getAttribute('data-role')).toBe('writer')
    expect(host.querySelector('[data-testid="consent-missing"]')).not.toBeNull()
  })

  it('offers the invite link before anyone is typed', async () => {
    await render(repoHome('public'))
    expect(add()).toBeUndefined()
    expect(host.querySelector('[data-testid="copy-invite"]')).not.toBeNull()
  })

  it('turns Add on once they have', async () => {
    await render(repoHome('public'))
    await type(ID)
    expect(add().disabled).toBe(false)
    expect(host.querySelector('[data-testid="consent-missing"]')).toBeNull()
  })

  it('keeps Add off while the check is still running', async () => {
    consent.accepted = null
    await render(repoHome('public'))
    await type(ID)
    expect(add().disabled).toBe(true)
  })

  it('leaves it to the add when the check could not be read (the add checks before signing)', async () => {
    consent.accepted = null
    consent.error = 'network down'
    await render(repoHome('public'))
    await type(ID)
    expect(add().disabled).toBe(false)
  })
})

describe('one section at a time, picked by the URL hash', () => {
  const heading = (): string | null | undefined => host.querySelector('[data-settings-pane]:not([hidden]) section h2')?.textContent

  it('opens the section an old bookmark names, keeping the others mounted but hidden', async () => {
    await render(repoHome('public'), 'storage')
    expect(heading()).toBe('Storage')
    expect(host.querySelector('[data-settings-pane="collaborators"]')?.hasAttribute('hidden')).toBe(true)
    expect(host.querySelector('#member-id')).not.toBeNull()
    expect(host.querySelector('nav[aria-label="Settings sections"] [aria-current="page"]')?.getAttribute('href')).toBe('#storage')
  })

  it('opens Members for its unlock anchor', async () => {
    await render(privateHome('locked'), 'members-unlock')
    expect(heading()).toBe('Members')
  })

  it('follows the hash as the nav changes it', async () => {
    await render(repoHome('public'), 'collaborators')
    expect(heading()).toBe('Members')
    await act(async () => {
      window.location.hash = 'storage'
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(heading()).toBe('Storage')
  })

  it('keeps the section on a hash that names none (the skip link) and on a malformed one', async () => {
    await render(repoHome('public'), 'storage')
    for (const hash of ['main', '%']) {
      await act(async () => {
        window.location.hash = hash
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      })
      expect(heading()).toBe('Storage')
    }
  })

  it('follows a click on a link to this page before the router changes the URL', async () => {
    await render(repoHome('public'), 'collaborators')
    const link = document.createElement('a')
    link.href = `${window.location.pathname}${window.location.search}#storage`
    link.addEventListener('click', (e) => e.preventDefault())
    document.body.appendChild(link)
    await act(async () => {
      link.click()
    })
    expect(heading()).toBe('Storage')
    expect(window.location.hash).toBe('#collaborators')
    link.remove()
  })

  it('stays put when a link to this page opens in another tab', async () => {
    await render(repoHome('public'), 'collaborators')
    const link = document.createElement('a')
    link.href = `${window.location.pathname}${window.location.search}#storage`
    link.addEventListener('click', (e) => e.preventDefault())
    document.body.appendChild(link)
    await act(async () => {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))
    })
    expect(heading()).toBe('Members')
    link.target = '_blank'
    await act(async () => {
      link.click()
    })
    expect(heading()).toBe('Members')
    link.remove()
  })

  it('goes back to the default section when the hash is cleared', async () => {
    await render(repoHome('public'), 'storage')
    await act(async () => {
      history.pushState(null, '', `${window.location.pathname}${window.location.search}`)
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(host.querySelector('[data-settings-pane="general"]')?.hasAttribute('hidden')).toBe(false)
    expect(host.querySelector('[data-settings-pane="storage"]')?.hasAttribute('hidden')).toBe(true)
  })

  it("keeps a writer out of the Danger zone a link names, on their default section", async () => {
    viewer.id = 'writer'
    role.value = 'writer'
    await render(repoHome('public'), 'danger')
    expect(heading()).toBe('Members')
    expect(host.querySelector('nav a[href="#danger"]')).toBeNull()
  })
})

describe('Add a member on a repo an organization owns: an org member adding themselves starts on Maintain', () => {
  const ME = 'CJao2MVHL4x3f2Ko2xTUibnZ8G1t9exTPtvJnCbHAgDH'
  const OTHER = 'EA8HsynH63cw1i8xQLoARwk43sDf74HrKut1D4RV3L35'
  const checked = (): string | null | undefined =>
    host.querySelector('[data-testid="role-picker"]:not([aria-label="Change role to"]) [aria-checked="true"]')?.getAttribute('data-role')
  const input = (): HTMLInputElement => host.querySelector<HTMLInputElement>('#member-id')!
  async function type(value: string): Promise<void> {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
      setValue?.call(input(), value)
      input().dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  beforeEach(() => {
    viewer.id = ME
    role.value = null
    orgRecord.value = { orgId: 'owner', threshold: 2, members: [{}, {}, {}], label: 'Acme' }
    orgRecord.solo = false
  })

  it('preselects Maintain for themselves and keeps Write for anyone else', async () => {
    await render(repoHome('public'))
    expect(checked()).toBe('writer')
    await type(ME)
    expect(checked()).toBe('maintainer')
    await type(OTHER)
    expect(checked()).toBe('writer')
  })

  it('Add asks the organization for Maintain access for them', async () => {
    await render(repoHome('public'))
    await type(ME)
    const add = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Add') as HTMLButtonElement
    await act(async () => add.click())
    expect(document.body.textContent).toContain('Add with Maintain access')
    expect(document.body.textContent).toContain('once 2 of 3 members of Acme sign')
    expect(document.body.textContent).toContain('Sign & ask co-signers')
    // A request: the member pays its proposal and signature.
    expect(host.ownerDocument.querySelector('[data-testid="cost-preview"]')!.textContent).toMatch(/^You pay~0\.00113 DASH.*The organization pays for the change\.$/)
  })

  it('a 1-of-1 organization adds them at once, with no signer count', async () => {
    orgRecord.value = { orgId: 'owner', threshold: 1, members: [{}], label: 'Acme' }
    orgRecord.solo = true
    await render(repoHome('public'))
    expect(document.body.textContent).toContain('Acme makes changes here at once and pays the fee.')
    await type(OTHER)
    const add = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Add') as HTMLButtonElement
    await act(async () => add.click())
    expect(document.body.textContent).toContain('Acme makes the change now and pays the fee.')
    expect(document.body.textContent).toContain('Sign & add')
    expect(document.body.textContent).not.toMatch(/1 of 1|co-signers/)
    // The organization pays the grant itself; the member nothing (2026-12-06 re-walk: "You pay ~0.00113").
    const box = host.ownerDocument.querySelector('[data-testid="cost-preview"]')!.textContent
    expect(box).toMatch(/^The organization pays~0\.000\d+ DASH.*You pay nothing\.$/)
    expect(box).not.toContain('0.00113')
    const sign = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Sign & add') as HTMLButtonElement
    await act(async () => sign.click())
    const passed = orgSubmit.mock.calls.at(-1) as unknown as [unknown, string, { member: { credits: number }; org: { credits: number } | null }]
    expect(passed[2].member.credits).toBe(0)
    expect(passed[2].org!.credits).toBeGreaterThan(0)
  })

  it('keeps the role they pick over the default', async () => {
    await render(repoHome('public'))
    await type(ME)
    const write = host.querySelector<HTMLButtonElement>('[data-testid="role-picker"] [data-role="writer"]')!
    await act(async () => write.click())
    expect(checked()).toBe('writer')
  })

  it('keeps Write when a person owns the repo, even for themselves', async () => {
    orgRecord.value = null
    viewer.id = 'owner'
    await render(repoHome('public'))
    await type(ME)
    expect(checked()).toBe('writer')
  })

  it('opens from "Ask to be a maintainer" with them in the form, on Maintain', async () => {
    query.params = { add: ME }
    await render(repoHome('public'))
    expect(input().value).toBe(ME)
    expect(checked()).toBe('maintainer')
  })

  it('fills in nobody but the signed-in member', async () => {
    query.params = { add: OTHER }
    await render(repoHome('public'))
    expect(input().value).toBe('')
  })

  it('points a member who never accepted to the invitation for themselves', async () => {
    consent.accepted = false
    await render(repoHome('public'))
    await type(ME)
    const note = host.querySelector('[data-testid="consent-missing-self"]')
    const url = new URL(note?.getAttribute('data-accept-href') ?? '', 'https://forge.example')
    expect(url.searchParams.get('invite')).toBe('maintainer')
    expect(url.searchParams.get('add')).toBe(ME)
    expect(url.hash).toBe('#collaborators')
    // Accepting is their action, in Add's place.
    expect(host.querySelector('[data-testid="accept-self"]')?.getAttribute('href')).toBe(note?.getAttribute('data-accept-href'))
    expect([...host.querySelectorAll('button')].find((b) => b.textContent === 'Add')).toBeUndefined()
    await type(OTHER)
    expect(host.querySelector('[data-testid="consent-missing"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="accept-self"]')).toBeNull()
    expect(host.querySelector('[data-testid="copy-invite"]')).not.toBeNull()
  })
})

describe('a pending invitation on Settings → Members', () => {
  it('brings the invitee the home linked to into view', async () => {
    query.params = { invitee: PICKED }
    await render(repoHome('public'))
    expect(invitations.focus).toBe(PICKED)
  })

  it('names them in the add confirm by their DPNS name, not a short id', async () => {
    dpnsNames.value = { [PICKED]: 'w18contrib.dash' }
    await render(repoHome('public'))
    await act(async () => (host.querySelector('[data-testid="pick"]') as HTMLButtonElement).click())
    expect(document.body.textContent).toContain('Gives w18contrib.dash Write access.')
    expect(document.body.textContent).not.toContain('E6XMocA')
  })

  it('keeps the short id while no name is known', async () => {
    await render(repoHome('public'))
    await act(async () => (host.querySelector('[data-testid="pick"]') as HTMLButtonElement).click())
    expect(document.body.textContent).toContain('Gives E6XMocA…mPH7Z Write access.')
  })
})

describe('removing a member', () => {
  it("marks their standing consent handled, so the home doesn't list them as ready to join", async () => {
    memberList.value = [
      { identity: 'owner', role: 'maintainer' },
      { identity: PICKED, role: 'writer', createdAt: 1 },
    ]
    await render(repoHome('public'))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    await act(async () => (host.querySelector(`[aria-label="Actions for E6XMocA…mPH7Z"]`) as HTMLButtonElement).click())
    await act(async () => ([...host.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'Remove from repo') as HTMLButtonElement).click())
    await act(async () => {
      ;([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Sign & remove') as HTMLButtonElement).click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(revokeMember).toHaveBeenCalled()
    expect(Object.keys(await loadInviteMarks('devnet', 'owner'))).toEqual([`R:${PICKED}`])
  })

  it('never says it is done while the list still shows them, and offers to check again', async () => {
    memberList.value = [
      { identity: 'owner', role: 'maintainer' },
      { identity: PICKED, role: 'writer', createdAt: 1 },
    ]
    await render(repoHome('public'))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    await act(async () => (host.querySelector(`[aria-label="Actions for E6XMocA…mPH7Z"]`) as HTMLButtonElement).click())
    await act(async () => ([...host.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'Remove from repo') as HTMLButtonElement).click())
    vi.useFakeTimers()
    try {
      let done = false
      const seen = new MutationObserver(() => (done ||= [...document.querySelectorAll('[role="dialog"] button')].some((b) => b.textContent === 'Done')))
      seen.observe(document.body, { childList: true, subtree: true, characterData: true })
      await act(async () => {
        ;([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Sign & remove') as HTMLButtonElement).click()
      })
      // A step at a time: the dialog paints between steps, so a "Done" it showed for a moment is seen.
      for (let i = 0; i < 120; i++) await act(async () => void (await vi.advanceTimersByTimeAsync(300)))
      seen.disconnect()
      expect(done).toBe(false)
      expect(document.querySelector('[role="dialog"]')).toBeNull()
      const notice = (): Element | null => host.querySelector('[data-testid="member-unlisted"]')
      expect(notice()?.textContent).toContain("this list doesn't show it yet")
      memberList.value = [{ identity: 'owner', role: 'maintainer' }]
      await act(async () => {
        ;(notice()?.querySelector('button') as HTMLButtonElement).click()
        await vi.advanceTimersByTimeAsync(1_000)
      })
      expect(notice()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
