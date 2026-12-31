// @vitest-environment jsdom
/**
 * The invite banner after a confirmed accept (D-10): the node the next read reaches may not have
 * indexed the new `consent` yet and answer "none". The banner keeps "You accepted the invitation"
 * through such stale reads, re-reads until a node shows the consent, and still gives way to a
 * read that finds the viewer a member. The owner's pending invitations re-read while Settings is
 * open, so an accept made meanwhile (or one a lagging node hid) shows without a reload.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepoRef } from '@/lib/repo'
import type { Membership } from '@/lib/rules/v2'

const ME = 'CJao2MVHL4x3f2Ko2xTUibnZ8G1t9exTPtvJnCbHAgDH'
const OWNER = 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr'

/** What each `findConsent` answers, in order (then the last one again); `'throw'` fails the read. */
let consentReads: (string | null)[] = []
let consentCalls = 0
let members: Membership[] = []
/** Fresh reads of the members, and when a member's copy of the repo's key was written (null: not yet). */
let freshReads = 0
let shareAt: number | null = null
const CONSENTED_AT = 1_000

vi.mock('next/navigation', () => ({ usePathname: () => '/repo/', useSearchParams: () => new URLSearchParams('owner=o&name=demo&invite=1') }))
const ownerDpns = vi.hoisted(() => ({ name: undefined as string | undefined }))
vi.mock('@/hooks/use-dpns-name', () => ({ useOwnerDpnsName: () => ownerDpns.name }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'devnet' }) }))
/** The viewer's session: signed in as ME unless a test signs out or locks. */
type Auth = { identity: string | null; signer: { identityId: string } | null; locked: boolean; resuming: boolean; vaultsLoaded?: boolean; vaultsError?: string | null; lockedIdentity?: string | null }
let auth: Auth = { identity: ME, signer: { identityId: ME }, locked: false, resuming: false }
const signedOut = (over: Partial<Auth> = {}): Auth => ({ identity: null, signer: null, locked: false, resuming: false, vaultsLoaded: true, vaultsError: null, lockedIdentity: null, ...over })
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => auth }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ disabledReason: null, check: () => true }) }))
vi.mock('@/components/author', () => ({ Author: ({ identityId, fallbackName }: { identityId: string; fallbackName?: string | null }) => <span>{fallbackName ?? identityId.slice(0, 6)}</span> }))
/** The owner's own name (an organization's), as the header's cached reads answer it. */
const owner = vi.hoisted(() => ({ orgName: null as string | null }))
vi.mock('@/components/org/owner-name', () => ({ useOwnerName: () => ({ dpns: null, orgName: owner.orgName, name: owner.orgName }) }))
// The dialog as a plain button that runs the write, as "Sign & accept" does.
vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: ({ open, onConfirm }: { open: boolean; onConfirm: (intent: string) => Promise<void> }) =>
    open ? (
      <button type="button" data-testid="confirm" onClick={() => void onConfirm('intent')}>
        Sign &amp; accept
      </button>
    ) : null,
}))
vi.mock('@/lib/repo', async (orig) => ({
  ...(await orig<typeof import('@/lib/repo')>()),
  repoContractIds: () => [],
  readMembershipsCached: async () => members,
  readMembershipsFresh: async () => {
    freshReads++
    return members
  },
  holdsKeyShareSince: async (_sdk: unknown, _repo: unknown, _id: string, since: number) => shareAt !== null && shareAt >= since,
  findConsent: async () => {
    const answer = consentReads[Math.min(consentCalls++, consentReads.length - 1)] ?? null
    if (answer === 'throw') throw new Error('network: consent read failed')
    return answer
  },
  acceptInvite: async () => ({ documentId: 'consent1', confirmed: true, cost: { credits: 0, dash: 0 }, actualCredits: null }),
  readConsentRows: async () => {
    const rows = (ids: string[]) => ids.map((identity) => ({ identity, createdAt: CONSENTED_AT }))
    const answer = consentLists[Math.min(consentListCalls++, consentLists.length - 1)] ?? []
    if (answer === 'throw') throw new Error('network: consents read failed')
    if (Array.isArray(answer)) return rows(answer)
    await new Promise((r) => setTimeout(r, answer.after))
    return rows(answer.ids)
  },
}))
const opened = vi.hoisted(() => ({ repos: [] as string[], toasts: [] as string[], seen: [] as string[] }))
vi.mock('@/hooks/use-private-home', () => ({ refreshPrivateHome: (r: { repoId: string }) => void opened.repos.push(r.repoId) }))
vi.mock('@/hooks/use-toasts', () => ({ toast: (t: { title: string }) => void opened.toasts.push(t.title) }))
vi.mock('@/lib/view/inbox', () => ({ accessThreadKey: (id: string) => `${id}:access`, markThreadSeen: async (_n: string, _me: string, key: string) => void opened.seen.push(key) }))
/** What the owner handled in this browser (`repoId:identity` → when). */
let marks: Record<string, number> = {}
vi.mock('@/lib/view/home-invites', async (orig) => ({ ...(await orig<typeof import('@/lib/view/home-invites')>()), loadInviteMarks: async () => marks }))

/** What each `readConsents` answers, in order (then the last one again); `after` answers that much later. */
let consentLists: (string[] | 'throw' | { after: number; ids: string[] })[] = []
let consentListCalls = 0

import { POLL_FIRST_MS as INVITES_POLL_MS, POLL_MAX_MS as INVITES_POLL_MAX_MS } from '@/hooks/use-poll-while-visible'
import { ConsentCheck, CopyInviteButton, InviteBanner, Invitations, invitedRole, useInviteAccepted } from './invite-banner'
import { useUiStore } from '@/hooks/use-ui-store'
import { withRoleChange } from '@/lib/view/role-changes'
import { resetMemoryStores } from '@/lib/idb'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const repo = { forge: {}, repoId: 'R', ownerId: OWNER, name: 'demo', visibility: 'public' } as unknown as RepoRef
let host: HTMLDivElement
let root: Root

const q = (id: string): Element | null => host.querySelector(`[data-testid="${id}"]`)
const flush = async (ms = 0): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

async function accept(): Promise<void> {
  await act(async () => (q('invite-accept') as HTMLButtonElement).click())
  await act(async () => (q('confirm') as HTMLButtonElement).click())
  await flush()
}

beforeEach(async () => {
  vi.useFakeTimers()
  auth = { identity: ME, signer: { identityId: ME }, locked: false, resuming: false }
  consentCalls = 0
  members = []
  freshReads = 0
  shareAt = null
  marks = {}
  resetMemoryStores()
  Object.assign(opened, { repos: [], toasts: [], seen: [] })
  owner.orgName = null
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

async function render(): Promise<void> {
  act(() => root.render(<InviteBanner repo={repo} />))
  await flush()
}

describe('an invitation from an organization', () => {
  it("names the organization, not its id, signed in or out", async () => {
    owner.orgName = 'Acme'
    consentReads = [null]
    await render()
    expect(q('invite-banner')?.textContent).toMatch(/^Acme invited you to collaborate on this repo/)
    auth = signedOut()
    await render()
    expect(q('invite-banner-signed-out')?.textContent).toMatch(/^Acme invited you to collaborate on this repo/)
  })
})

describe('the invite link, signed out (QW2-012)', () => {
  it('shows the invitation with Sign in to accept, which opens the sheet over this page', async () => {
    auth = signedOut()
    await render()
    expect(q('invite-banner-signed-out')?.textContent).toMatch(/invited you to collaborate on this repo\. Sign in to accept/)
    await act(async () => (q('invite-sign-in') as HTMLButtonElement).click())
    expect(useUiStore.getState().loginOpen).toBe(true)
    expect(useUiStore.getState().loginIntent?.action).toBe('accept this invitation')
    expect(useUiStore.getState().loginIntent?.privateRepo).toBeUndefined()
    // a private repo's sheet keeps the encryption key by default, as the button it replaces did
    act(() => root.render(<InviteBanner repo={{ ...repo, visibility: 'private' }} />))
    await flush()
    await act(async () => (q('invite-sign-in') as HTMLButtonElement).click())
    expect(useUiStore.getState().loginIntent?.privateRepo).toBe(true)
    act(() => useUiStore.getState().closeLogin())
  })

  it('says Unlock to accept for a locked session, and nothing while the session is picked up', async () => {
    auth = signedOut({ locked: true, lockedIdentity: ME })
    await render()
    expect(q('invite-sign-in')?.textContent).toBe('Unlock to accept')
    // the one highlighted button: the header's steps back while the banner asks
    expect(useUiStore.getState().pageSignIn).toBe(true)
    // unlocking needs no word on which key to sign in with, in a private repo either
    act(() => root.render(<InviteBanner repo={{ ...repo, visibility: 'private' }} />))
    await flush()
    await act(async () => (q('invite-sign-in') as HTMLButtonElement).click())
    expect(useUiStore.getState().loginIntent?.action).toBe('accept this invitation')
    expect(useUiStore.getState().loginIntent?.privateRepo).toBeUndefined()
    act(() => useUiStore.getState().closeLogin())
    auth = signedOut({ resuming: true })
    await render()
    expect(q('invite-banner-signed-out')).toBeNull()
    // Not before the key list is read (Sign in would flip to Unlock), nor to the owner's own locked session.
    auth = signedOut({ vaultsLoaded: false })
    await render()
    expect(q('invite-banner-signed-out')).toBeNull()
    auth = signedOut({ locked: true, lockedIdentity: OWNER })
    await render()
    expect(q('invite-banner-signed-out')).toBeNull()
    expect(useUiStore.getState().pageSignIn).toBe(false)
  })
})

describe('the invite banner after a confirmed accept', () => {
  it('stays accepted while every node still answers "no consent"', async () => {
    consentReads = [null]
    await render()
    expect(q('invite-accept')).not.toBeNull()
    await accept()
    expect(q('invite-accepted')).not.toBeNull()
    expect(q('invite-accept')).toBeNull()
    // Every re-read (1.5 s apart) is stale: the banner never reverts.
    for (let i = 0; i < 10; i++) {
      await flush(1500)
      expect(q('invite-accepted')).not.toBeNull()
      expect(q('invite-accept')).toBeNull()
    }
    // One cold read, then the bounded read-after-write retries (one read and 8 more).
    expect(consentCalls).toBe(1 + 9)
  })

  it('re-reads until a node shows the consent, then stops', async () => {
    consentReads = [null, null, null, 'consent1']
    await render()
    await accept()
    await flush(1500 * 5)
    expect(q('invite-accepted')).not.toBeNull()
    expect(consentCalls).toBe(4)
  })

  it('a re-read that fails after the accept does not bring back the button either', async () => {
    consentReads = [null, 'throw']
    await render()
    await accept()
    expect(q('invite-accepted')).not.toBeNull()
    expect(q('invite-error')).toBeNull()
    expect(q('invite-accept')).toBeNull()
  })

  it('gives way to a read that finds the viewer a member', async () => {
    consentReads = [null]
    await render()
    await accept()
    members = [{ identity: ME, role: 'writer', createdAt: 1 }]
    await flush(1500)
    expect(q('invite-banner')).toBeNull()
  })
})

describe('waiting to be added after accepting', () => {
  const priv = { ...repo, visibility: 'private' } as RepoRef
  const renderOf = async (r: RepoRef): Promise<void> => {
    act(() => root.render(<InviteBanner repo={r} />))
    await flush()
  }

  it('says who it waits for, looks for the add by itself, and opens a private repo once its key is shared', async () => {
    consentReads = ['consent1']
    await renderOf(priv)
    expect(q('invite-accepted')?.textContent).toMatch(/^You accepted\. Waiting for HwhCv9 to add you\./)
    await flush(INVITES_POLL_MS)
    expect(freshReads).toBe(1)
    expect(opened.repos).toEqual([])
    members = [{ identity: ME, role: 'writer', createdAt: 5_000 }]
    // An old share, from before they were removed and added again, is not the one it waits for.
    shareAt = 4_000
    await flush(INVITES_POLL_MS * 2)
    expect(q('invite-accepted')?.textContent).toBe('You were added. Opening the repo…')
    expect(opened.repos).toEqual([])
    shareAt = 5_001
    await flush(1_500)
    expect(opened).toEqual({ repos: ['R'], toasts: ['You have Write access to demo now'], seen: ['R:access'] })
    expect(q('invite-banner')).toBeNull()
  })

  it('opens the repo anyway when the key never shows', async () => {
    consentReads = ['consent1']
    members = []
    await renderOf(priv)
    members = [{ identity: ME, role: 'writer', createdAt: 5_000 }]
    await flush(INVITES_POLL_MS)
    await flush(1_500 * 8)
    expect(opened.repos).toEqual(['R'])
    // It arrives later: the repo opens again, once.
    await flush(INVITES_POLL_MS)
    expect(opened.repos).toEqual(['R'])
    shareAt = 5_001
    await flush(INVITES_POLL_MS * 2)
    expect(opened.repos).toEqual(['R', 'R'])
    await flush(INVITES_POLL_MAX_MS * 2)
    expect(opened.repos).toEqual(['R', 'R'])
  })

  it('says nothing and marks nothing once the page is left while it waits for the key', async () => {
    consentReads = ['consent1']
    await renderOf(priv)
    members = [{ identity: ME, role: 'writer', createdAt: 5_000 }]
    await flush(INVITES_POLL_MS)
    expect(q('invite-accepted')?.textContent).toBe('You were added. Opening the repo…')
    act(() => root.render(<></>))
    await flush(1_500 * 10)
    expect(opened).toEqual({ repos: [], toasts: [], seen: [] })
  })

  it('starts over for another account, which is not told it was added', async () => {
    consentReads = ['consent1']
    await renderOf(priv)
    members = [{ identity: ME, role: 'writer', createdAt: 5_000 }]
    await flush(INVITES_POLL_MS)
    expect(q('invite-accepted')?.textContent).toBe('You were added. Opening the repo…')
    auth = { identity: 'B', signer: { identityId: 'B' }, locked: false, resuming: false }
    await renderOf(priv)
    await flush(1_500 * 10)
    expect(q('invite-accepted')?.textContent).toMatch(/^You accepted\. Waiting for/)
    expect(opened).toEqual({ repos: [], toasts: [], seen: [] })
    const before = freshReads
    await flush(INVITES_POLL_MAX_MS)
    expect(freshReads).toBeGreaterThan(before)
  })

  it('stops looking once the page closes, and never looks before they accept', async () => {
    consentReads = [null]
    await renderOf(priv)
    await flush(INVITES_POLL_MAX_MS * 2)
    expect(freshReads).toBe(0)
    act(() => root.render(<></>))
    await flush(INVITES_POLL_MAX_MS)
    expect(freshReads).toBe(0)
  })
})

describe("the owner's pending invitations while Settings is open", () => {
  const INVITEE = 'EA8HsynH63cw1i8xQLoARwk43sDf74HrKut1D4RV3L35'
  const OTHER = 'DBL7NnqGZjyVHwo2jp3K1QD9oRBcbFZnSnB9kQ8bmoYu'
  const ownerRepo = { ...repo } as RepoRef
  const pending = (): string => q('pending-invites')?.textContent ?? ''
  const lists = (id: string): boolean => pending().includes(id.slice(0, 6))
  let visibility: DocumentVisibilityState = 'visible'
  const setVisibility = (v: DocumentVisibilityState): void => {
    visibility = v
    document.dispatchEvent(new Event('visibilitychange'))
  }
  beforeEach(() => {
    consentListCalls = 0
    visibility = 'visible'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
  })
  afterEach(() => {
    delete (document as { visibilityState?: unknown }).visibilityState
  })
  async function renderInvitations(memberIds: string[] | null = []): Promise<void> {
    act(() => root.render(<Invitations repo={ownerRepo} members={memberIds?.map((identity) => ({ identity, createdAt: Date.now() + 60_000 })) ?? null} awaiting={null} disabled={false} role="writer" onPick={() => undefined} />))
    await flush()
  }

  it('shows an accept made after the page read, without a reload', async () => {
    consentLists = [[], [], [INVITEE]]
    await renderInvitations()
    expect(q('pending-invites')).toBeNull()
    await flush(INVITES_POLL_MS)
    expect(q('pending-invites')).toBeNull()
    await flush(INVITES_POLL_MS * 2)
    expect(lists(INVITEE)).toBe(true)
  })

  it('keeps a shown accept through a lagging node and a failed re-read', async () => {
    consentLists = [[INVITEE], [], 'throw', []]
    await renderInvitations()
    for (let i = 0; i < 4; i++) {
      expect(lists(INVITEE)).toBe(true)
      await flush(INVITES_POLL_MAX_MS)
    }
    expect(consentListCalls).toBeGreaterThanOrEqual(4)
    expect(lists(INVITEE)).toBe(true)
    expect(host.textContent).not.toMatch(/Couldn.t read the invitations/)
  })

  it("keeps a fresh node's answer when a lagging read that started earlier lands after it", async () => {
    // Read 2 (a lagging node) starts first and answers last; read 3 (a fresh node) sees OTHER.
    // Then another lagging node: what the page keeps must still hold OTHER.
    consentLists = [[INVITEE], { after: 3000, ids: [INVITEE] }, { after: 500, ids: [INVITEE, OTHER] }, [INVITEE]]
    await renderInvitations()
    await act(async () => setVisibility('visible'))
    await flush(100)
    await act(async () => setVisibility('visible'))
    await flush(4000)
    expect(consentListCalls).toBe(3)
    expect(lists(OTHER)).toBe(true)
    await flush(INVITES_POLL_MAX_MS)
    expect(consentListCalls).toBe(4)
    expect(lists(OTHER)).toBe(true)
  })

  it('reports a first read that fails, and a later read clears it', async () => {
    consentLists = ['throw', [INVITEE]]
    await renderInvitations()
    expect(host.textContent).toMatch(/Couldn.t read the invitations/)
    await flush(INVITES_POLL_MS)
    expect(host.textContent).not.toMatch(/Couldn.t read the invitations/)
    expect(lists(INVITEE)).toBe(true)
  })

  it('lists nobody as pending until the members are read, and drops one once they are a member', async () => {
    consentLists = [[INVITEE, OTHER]]
    await renderInvitations(null)
    expect(q('pending-invites')).toBeNull()
    await renderInvitations([])
    expect(lists(INVITEE) && lists(OTHER)).toBe(true)
    // The owner adds INVITEE; a lagging node then answers only INVITEE's consent: OTHER stays.
    consentLists = [[INVITEE]]
    await renderInvitations([INVITEE])
    await flush(INVITES_POLL_MAX_MS)
    expect(lists(INVITEE)).toBe(false)
    expect(lists(OTHER)).toBe(true)
  })

  it('keeps someone removed or dismissed apart, unless the page was opened for them', async () => {
    consentLists = [[INVITEE, OTHER]]
    marks = { [`R:${INVITEE}`]: CONSENTED_AT + 1 }
    await renderInvitations([])
    expect(lists(INVITEE)).toBe(false)
    expect(lists(OTHER)).toBe(true)
    expect(q('handled-invites')?.textContent).toContain('Removed or dismissed (1)')
    expect(q('handled-invites')?.querySelector('[data-testid="pending-invite"]')?.getAttribute('data-identity')).toBe(INVITEE)
    act(() => root.render(<Invitations repo={ownerRepo} members={[]} awaiting={null} disabled={false} role="writer" focus={INVITEE} onPick={() => undefined} />))
    await flush()
    expect(lists(INVITEE)).toBe(true)
    expect(q('handled-invites')).toBeNull()
    const row = host.querySelector(`[data-testid="pending-invites"] [data-identity="${INVITEE}"]`)
    await act(async () => [...row!.querySelectorAll('button')].find((b) => b.textContent?.includes('Dismiss'))!.click())
    await flush()
    expect(lists(INVITEE)).toBe(false)
    expect(q('handled-invites')?.textContent).toContain('Removed or dismissed (1)')
  })

  it('offers to finish a role change that stopped midway, or to leave them removed', async () => {
    consentLists = [[INVITEE, OTHER]]
    marks = { [`R:${INVITEE}`]: CONSENTED_AT + 1 }
    await withRoleChange('devnet', ME, 'R', INVITEE, 'reader', 'triage', async (removing) => {
      await removing()
      throw new Error('the tab closed')
    }).catch(() => undefined)
    const picked: string[][] = []
    act(() => root.render(<Invitations repo={ownerRepo} members={[]} awaiting={null} disabled={false} role="writer" onPick={(id, r) => picked.push([id, r])} />))
    await flush()
    expect(q('unfinished-role-change')?.getAttribute('data-identity')).toBe(INVITEE)
    expect(q('unfinished-role-change')?.textContent).toContain('Read to Triage')
    expect(q('handled-invites')).toBeNull()
    expect(lists(INVITEE)).toBe(false)
    await act(async () => (q('finish-role-change') as HTMLButtonElement).click())
    expect(picked).toEqual([[INVITEE, 'triage']])
    await act(async () => (q('leave-removed') as HTMLButtonElement).click())
    await flush()
    expect(q('unfinished-role-changes')).toBeNull()
    expect(q('handled-invites')?.textContent).toContain('Removed or dismissed (1)')
  })

  it('lets a finished role change go, so a later removal elsewhere reads as one', async () => {
    consentLists = [[INVITEE]]
    await withRoleChange('devnet', ME, 'R', INVITEE, 'reader', 'triage', async (removing) => {
      await removing()
      throw new Error('the tab closed')
    }).catch(() => undefined)
    // added back, with nobody else waiting
    await renderInvitations([INVITEE])
    marks = { [`R:${INVITEE}`]: CONSENTED_AT + 1 }
    await renderInvitations([])
    expect(q('unfinished-role-changes')).toBeNull()
    expect(q('handled-invites')?.textContent).toContain('Removed or dismissed (1)')
  })

  it('dismisses someone ready to add, signing nothing', async () => {
    consentLists = [[INVITEE]]
    await renderInvitations([])
    expect(lists(INVITEE)).toBe(true)
    marks = { [`R:${INVITEE}`]: CONSENTED_AT + 1 }
    await act(async () => (q('dismiss-invite') as HTMLButtonElement).click())
    await flush()
    expect(q('pending-invites')).toBeNull()
    expect(q('handled-invites')?.textContent).toContain('Removed or dismissed (1)')
  })

  it('backs off while nothing new turns up, and starts over when something does', async () => {
    consentLists = [[], [], [], [], [INVITEE], []]
    await renderInvitations()
    const at: number[] = []
    for (let t = 1; t <= 200; t++) {
      const before = consentListCalls
      await flush(1000)
      if (consentListCalls > before) at.push(t)
    }
    // 10 s, then 20, 40, 60 (the cap); the new consent at 130 s starts over at 10 s.
    expect(at.slice(0, 6)).toEqual([10, 30, 70, 130, 140, 160])
  })

  it('re-reads only while the page is visible, and at once when it is shown again', async () => {
    consentLists = [[]]
    await renderInvitations()
    expect(consentListCalls).toBe(1)
    setVisibility('hidden')
    await flush(INVITES_POLL_MS * 3)
    expect(consentListCalls).toBe(1)
    await act(async () => setVisibility('visible'))
    await flush()
    expect(consentListCalls).toBe(2)
    await flush(INVITES_POLL_MS)
    expect(consentListCalls).toBe(3)
  })

  it('stops re-reading when the page closes', async () => {
    consentLists = [[]]
    await renderInvitations()
    act(() => root.render(<></>))
    await flush(INVITES_POLL_MAX_MS * 3)
    expect(consentListCalls).toBe(1)
  })
})

describe('invitedRole: the role an invite link suggests', () => {
  it('names a role the owner could grant here (a reader on public and private repos)', () => {
    expect(invitedRole('triage', 'public')).toBe('triage')
    expect(invitedRole('reader', 'public')).toBe('reader')
    expect(invitedRole('reader', 'private')).toBe('reader')
    expect(invitedRole('1', 'private')).toBeNull()
    expect(invitedRole(null, 'public')).toBeNull()
  })
})

describe('a pending invitation picks its own role (QW4-034)', () => {
  const INVITEE = 'EA8HsynH63cw1i8xQLoARwk43sDf74HrKut1D4RV3L35'
  const OTHER = 'DBL7NnqGZjyVHwo2jp3K1QD9oRBcbFZnSnB9kQ8bmoYu'

  it('offers "Add as…" with every role and no preselected one, even when the page picker says writer', async () => {
    consentLists = [[INVITEE]]
    consentListCalls = 0
    const picks: [string, string][] = []
    act(() =>
      root.render(<Invitations repo={repo} members={[]} awaiting={null} disabled={false} role="writer" onPick={(id, r) => picks.push([id, r])} />),
    )
    await flush()
    expect(q('pending-invites')?.querySelector('h5')?.textContent).toBe('Ready to add')
    const row = q('pending-invite')!
    const trigger = row.querySelector<HTMLButtonElement>('button[aria-haspopup]')!
    expect(trigger.textContent).toBe('Add as…')
    expect(trigger.disabled).toBe(false)
    expect(row.querySelector('select')).toBeNull()
    expect(row.querySelector('[role="menu"]')).toBeNull()
    await act(async () => trigger.click())
    const items = [...row.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    expect(items.map((i) => i.textContent)).toEqual(['Read', 'Triage', 'Write', 'Maintain'])
    expect(picks).toEqual([])
    await act(async () => items[1]!.click())
    expect(picks).toEqual([[INVITEE, 'triage']])
  })

  it('brings the row the page was opened for into view', async () => {
    consentLists = [[INVITEE, OTHER]]
    consentListCalls = 0
    const scrolled: string[] = []
    const proto = HTMLElement.prototype as { scrollIntoView?: unknown }
    const had = proto.scrollIntoView
    proto.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.getAttribute('data-identity') ?? '')
    }
    try {
      act(() => root.render(<Invitations repo={repo} members={[]} awaiting={null} disabled={false} role="writer" onPick={() => undefined} focus={OTHER} />))
      await flush()
      const rows = [...host.querySelectorAll('[data-testid="pending-invite"]')]
      expect(rows.map((r) => r.getAttribute('data-focused'))).toEqual([null, 'true'])
      expect(scrolled).toEqual([OTHER])
    } finally {
      proto.scrollIntoView = had
    }
  })
})

describe('useInviteAccepted: Add knows before it prices anything (QW4-036)', () => {
  const INVITEE = 'EA8HsynH63cw1i8xQLoARwk43sDf74HrKut1D4RV3L35'
  function Probe({ id }: { id: string | null }): JSX.Element {
    const check = useInviteAccepted(repo, id)
    return (
      <div data-testid="probe" data-accepted={String(check.accepted)}>
        <ConsentCheck identity={id} check={check} />
      </div>
    )
  }
  const accepted = (): string | null | undefined => q('probe')?.getAttribute('data-accepted')

  it("says an identity hasn't accepted, and Check again finds an accept made since", async () => {
    consentReads = [null, null, null, 'consent1']
    act(() => root.render(<Probe id={INVITEE} />))
    await flush()
    // Still re-reading a "none" (a node behind a fresh accept): nothing known yet.
    expect(accepted()).toBe('null')
    expect(q('consent-checking')).not.toBeNull()
    await flush(3000)
    expect(consentCalls).toBe(3)
    expect(accepted()).toBe('false')
    expect(q('consent-missing')?.textContent).toMatch(/hasn.t accepted your invitation yet\. Send them the invite link; you can add them once they accept\./)
    await act(async () => (q('consent-missing')!.querySelector('button') as HTMLButtonElement).click())
    await flush()
    expect(accepted()).toBe('true')
    expect(q('consent-missing')).toBeNull()
  })

  it('keeps "not accepted" while Check again reads, so the form keeps its invite action', async () => {
    consentReads = [null]
    act(() => root.render(<Probe id={INVITEE} />))
    await flush(3000)
    expect(accepted()).toBe('false')
    await act(async () => (q('consent-missing')!.querySelector('button') as HTMLButtonElement).click())
    await flush(100)
    expect(accepted()).toBe('false')
    expect((q('consent-missing')!.querySelector('button') as HTMLButtonElement).disabled).toBe(true)
    await flush(3000)
    expect(accepted()).toBe('false')
    expect((q('consent-missing')!.querySelector('button') as HTMLButtonElement).disabled).toBe(false)
  })

  it('finds an accept a lagging node missed on its first read', async () => {
    consentReads = [null, 'consent1']
    act(() => root.render(<Probe id={INVITEE} />))
    await flush(1500)
    expect(accepted()).toBe('true')
  })

  it('needs no acceptance from the owner, and reads nothing for no identity', async () => {
    act(() => root.render(<Probe id={OWNER} />))
    await flush()
    expect(accepted()).toBe('true')
    act(() => root.render(<Probe id={null} />))
    await flush()
    expect(accepted()).toBe('null')
    expect(consentCalls).toBe(0)
  })

  it('reports a failed read with a retry', async () => {
    consentReads = ['throw']
    act(() => root.render(<Probe id={INVITEE} />))
    await flush()
    expect(accepted()).toBe('null')
    expect(q('consent-check-error')?.textContent).toMatch(/consent read failed/)
  })
})

describe('ConsentCheck for the signed-in member adding themselves', () => {
  const missing = { accepted: false, checking: false, error: null, recheck: () => undefined }
  it('tells them to accept the invitation themselves (the form offers it), not to send an invite link', () => {
    act(() => root.render(<ConsentCheck identity={ME} check={missing} acceptHref="/repo/settings/?owner=o&name=demo&invite=maintainer#collaborators" />))
    const note = q('consent-missing-self')
    expect(note?.textContent).toContain('You need to accept the invitation before you can be added.')
    expect(note?.textContent).not.toMatch(/invite link/)
    expect(q('consent-missing')).toBeNull()
  })
  it('keeps the invite-link wording for anyone else', () => {
    act(() => root.render(<ConsentCheck identity={ME} check={missing} />))
    expect(q('consent-missing')?.textContent).toContain("hasn't accepted your invitation yet")
    expect(q('consent-missing-self')).toBeNull()
  })
})

describe('CopyInviteButton: the add form\'s action for someone who has not accepted', () => {
  it('copies the invite link with the role picked in the form', async () => {
    const writes: string[] = []
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => void writes.push(t) } })
    try {
      act(() => root.render(<CopyInviteButton repo={repo} role="triage" />))
      const button = q('copy-invite') as HTMLButtonElement
      expect(button.textContent).toBe('Copy invite link')
      await act(async () => button.click())
      expect(writes).toHaveLength(1)
      const url = new URL(writes[0]!)
      expect(url.pathname).toBe('/repo/')
      expect(url.searchParams.get('owner')).toBe(OWNER)
      expect(url.searchParams.get('invite')).toBe('triage')
      expect(button.textContent).toBe('Copied')
    } finally {
      delete (navigator as { clipboard?: unknown }).clipboard
    }
  })
})

describe('CopyInviteButton: the owner by name (w23)', () => {
  it("writes a named owner's public repo link by name, pinned to the repo id", async () => {
    const writes: string[] = []
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => void writes.push(t) } })
    ownerDpns.name = 'alice.dash'
    try {
      act(() => root.render(<CopyInviteButton repo={repo} role="writer" />))
      await act(async () => (q('copy-invite') as HTMLButtonElement).click())
      const url = new URL(writes[0]!)
      expect(url.pathname).toBe('/alice/demo')
      expect(url.searchParams.get('repo')).toBe('R')
      expect(url.searchParams.get('invite')).toBe('writer')
      expect(url.toString()).not.toContain(OWNER)
    } finally {
      ownerDpns.name = undefined
      delete (navigator as { clipboard?: unknown }).clipboard
    }
  })

  it("keeps a private repo's link by identity id", async () => {
    const writes: string[] = []
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => void writes.push(t) } })
    ownerDpns.name = 'alice.dash'
    try {
      act(() => root.render(<CopyInviteButton repo={{ ...repo, visibility: 'private' } as RepoRef} role="writer" />))
      await act(async () => (q('copy-invite') as HTMLButtonElement).click())
      expect(new URL(writes[0]!).searchParams.get('owner')).toBe(OWNER)
    } finally {
      ownerDpns.name = undefined
      delete (navigator as { clipboard?: unknown }).clipboard
    }
  })
})

describe('Invitations link on IPFS subpath gateways', () => {
  it('preserves the /ipfs/<cid> prefix in the generated invite URL', async () => {
    const cid = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    window.history.replaceState(null, '', `/ipfs/${cid}/repo/settings/?owner=${OWNER}&name=demo`)
    consentLists = [[]]
    consentListCalls = 0
    try {
      act(() => root.render(<Invitations repo={repo} members={[]} awaiting={null} disabled={false} role="writer" onPick={() => undefined} />))
      await flush()
      const linkText = q('invite-link')?.textContent ?? ''
      expect(linkText).toContain(`/ipfs/${cid}/repo/?owner=${OWNER}&name=demo&invite=writer`)
    } finally {
      window.history.replaceState(null, '', '/')
    }
  })
})
