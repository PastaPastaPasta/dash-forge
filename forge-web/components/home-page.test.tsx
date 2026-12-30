// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { InboxItem } from '@/lib/view/inbox'

const { auth, store, actions, repos, sdkState, chain, rows } = vi.hoisted(() => ({
  rows: { states: new Map<string, string>(), readAll: true },
  chain: { consents: {} as Record<string, { identity: string; createdAt: number }[]>, members: {} as Record<string, string[]>, consentReads: 0 },
  auth: { identity: 'ME' as string | null, lockedIdentity: null as string | null, resuming: false, vaultsLoaded: true, vaultsError: null as string | null },
  store: { items: [] as InboxItem[], loaded: true, polling: false, lastPoll: 1_700_000_000_000 as number | null, error: null as string | null },
  actions: { markRead: vi.fn(async () => undefined), pollNow: vi.fn() },
  repos: { owned: [] as unknown[], member: [] as unknown[] },
  sdkState: { sdk: {} as object | null, ready: true, network: 'testnet', status: { phase: 'ready' } as { phase: string }, retry: () => undefined },
}))

vi.mock('next/link', () => ({ default: (props: React.ComponentProps<'a'>) => <a {...props} /> }))
vi.mock('@/components/app-shell', () => ({ AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
vi.mock('@/components/landing-page', () => ({ LandingContent: () => <div data-testid="landing" /> }))
vi.mock('@/components/author', () => ({ Author: ({ identityId }: { identityId: string }) => <span>{identityId}</span> }))
vi.mock('@/components/ui/network-badge', () => ({ isForgeDeployed: () => true }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => auth }))
vi.mock('@/hooks/use-inbox', () => ({ useInboxStore: () => store, useInboxActions: () => actions, checkInbox: () => undefined }))
vi.mock('@/hooks/use-dpns-name', () => ({ useDpnsName: () => 'maint.dash' }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => sdkState }))
vi.mock('@/hooks/use-thread-states', () => ({
  useThreadStatesRead: (threads: readonly { key: string }[]) => ({ states: rows.states, read: new Set(rows.readAll ? threads.map((t) => t.key) : []) }),
}))
vi.mock('@/components/ui/platform-status', () => ({ UnreachableBanner: () => <div data-testid="unreachable" />, DownloadProgressBar: () => null }))
vi.mock('@/lib/view', async (importOriginal) => ({ ...(await importOriginal<object>()), listReposByOwner: vi.fn(async () => repos) }))
vi.mock('@/lib/repo', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readConsentRows: async (_sdk: unknown, repo: { repoId: string }) => {
    chain.consentReads++
    return chain.consents[repo.repoId] ?? []
  },
  readMembershipsCached: async (_sdk: unknown, repo: { repoId: string }) => (chain.members[repo.repoId] ?? []).map((identity) => ({ identity, role: 'writer', createdAt: 1 })),
}))

const { HomePage } = await import('./home-page')
const { HOME_STATE_HOLD_MS } = await import('@/lib/view/home')
const { resetInviteCache, loadInviteMarks } = await import('@/lib/view/home-invites')
const { resetMemoryStores } = await import('@/lib/idb')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const REPO = { id: 'R1', ownerId: 'OTHER', name: 'proj', private: false }
const item = (id: string, num: number, read: boolean, reason?: InboxItem['reason']): InboxItem => ({
  id,
  kind: 'issue',
  repo: REPO,
  actor: 'ALICE',
  what: 'opened an issue',
  target: { kind: 'issue', number: num, title: `Issue ${num}` },
  at: 1_700_000_000_000 + num,
  read,
  ...(reason ? { reason } : {}),
})

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  Object.assign(auth, { identity: 'ME', lockedIdentity: null, resuming: false, vaultsLoaded: true, vaultsError: null })
  Object.assign(sdkState, { sdk: {}, ready: true, status: { phase: 'ready' } })
  Object.assign(store, { items: [], loaded: true, polling: false, lastPoll: 1_700_000_000_000, error: null })
  repos.owned = [{ key: 'K1', ownerId: 'ME', name: 'mine', slug: 'mine', description: '', createdAt: 1, visibility: 'public', pushedAt: null }]
  repos.member = []
  Object.assign(chain, { consents: {}, members: {}, consentReads: 0 })
  resetInviteCache()
  resetMemoryStores()
  actions.markRead.mockClear()
  rows.states = new Map()
  rows.readAll = true
  host = document.createElement('div')
  // jsdom does not navigate: a row's link is followed by the app's router, not here.
  host.addEventListener('click', (e) => e.preventDefault())
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.documentElement.removeAttribute('data-returning')
})

async function render(): Promise<void> {
  await act(async () => {
    root.render(<HomePage />)
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

const q = (id: string): Element | null => host.querySelector(`[data-testid="${id}"]`)

describe('HomePage', () => {
  it('shows a signed-out visitor the landing, and stops hiding it once the session is known', async () => {
    Object.assign(auth, { identity: null })
    document.documentElement.setAttribute('data-returning', '')
    await render()
    expect(q('landing')).not.toBeNull()
    expect(q('home')).toBeNull()
    expect(document.documentElement.hasAttribute('data-returning')).toBe(false)
  })

  it('keeps the landing hidden while the session is still being read', async () => {
    Object.assign(auth, { identity: null, resuming: true })
    document.documentElement.setAttribute('data-returning', '')
    await render()
    expect(q('home')).toBeNull()
    expect(document.documentElement.hasAttribute('data-returning')).toBe(true)
  })

  it('greets a signed-in user with what needs them, their repos, and one primary action', async () => {
    store.items = [item('a', 11, false, 'mention'), item('b', 9, true)]
    await render()
    expect(q('landing')).toBeNull()
    expect(host.querySelector('h1')?.textContent).toBe('Welcome, maint.dash')
    const needs = q('home-needs-you')
    expect(needs?.textContent).toContain('#11')
    expect(needs?.textContent).toContain('mention')
    expect(q('home-recent')?.textContent).toContain('#9')
    expect(q('home-primary')?.textContent).toContain('1 new notification')
    expect(host.querySelectorAll('[data-testid="home-repo"]')).toHaveLength(1)
    // Opening a row from the home marks it read, as the inbox does.
    await act(async () => {
      ;(needs?.querySelector('a') as HTMLAnchorElement).click()
    })
    expect(actions.markRead).toHaveBeenCalledWith(['a'])
  })

  it('moves a merged or closed thread out of Needs you, keeping the unread count and the way to mark it read', async () => {
    store.items = [item('a', 11, false), item('b', 9, true), item('c', 7, false)]
    rows.states = new Map([['R1:issue:11', 'done']])
    await render()
    expect(q('home-needs-you')?.textContent).not.toContain('#11')
    expect(q('home-needs-you')?.textContent).toContain('#7')
    expect([...(q('home-recent')?.querySelectorAll('[data-testid="home-thread"]') ?? [])].map((r) => r.textContent?.match(/#\d+/)?.[0])).toEqual(['#11', '#9'])
    expect(q('home-primary')?.textContent).toContain('2 new notifications')
    await act(async () => {
      ;(q('home-recent')?.querySelector('a') as HTMLAnchorElement).click()
    })
    expect(actions.markRead).toHaveBeenCalledWith(['a'])

    rows.states = new Map([
      ['R1:issue:11', 'done'],
      ['R1:issue:7', 'done'],
    ])
    await render()
    expect(q('home-needs-you')).toBeNull()
    expect(q('home-caught-up')?.textContent).toContain('Nothing is waiting on you.')
  })

  it('holds the lists until the unread threads are read, a short while at most, and never again once shown', async () => {
    vi.useFakeTimers()
    try {
      store.items = [item('a', 11, false), item('b', 9, true)]
      rows.readAll = false
      await act(async () => {
        root.render(<HomePage />)
      })
      expect(host.textContent).toContain('Checking for activity')
      expect(q('home-needs-you')).toBeNull()
      expect(q('home-recent')).toBeNull()
      await act(async () => {
        vi.advanceTimersByTime(HOME_STATE_HOLD_MS)
      })
      expect(q('home-needs-you')?.textContent).toContain('#11')
      expect(q('home-recent')?.textContent).toContain('#9')
      store.items = [item('c', 12, false), ...store.items]
      await act(async () => {
        root.render(<HomePage />)
      })
      expect(q('home-needs-you')?.textContent).toContain('#12')
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts the wait only once the first activity is known', async () => {
    vi.useFakeTimers()
    try {
      store.lastPoll = null
      rows.readAll = false
      await act(async () => {
        root.render(<HomePage />)
      })
      await act(async () => {
        vi.advanceTimersByTime(HOME_STATE_HOLD_MS * 2)
      })
      store.items = [item('a', 11, false)]
      store.lastPoll = 1_700_000_000_000
      await act(async () => {
        root.render(<HomePage />)
      })
      expect(q('home-needs-you')).toBeNull()
      expect(host.textContent).toContain('Checking for activity')
      await act(async () => {
        vi.advanceTimersByTime(HOME_STATE_HOLD_MS)
      })
      expect(q('home-needs-you')?.textContent).toContain('#11')
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts the wait at unlock, not while locked', async () => {
    vi.useFakeTimers()
    try {
      Object.assign(auth, { identity: null, lockedIdentity: 'ME' })
      store.items = [item('a', 11, false)]
      rows.readAll = false
      await act(async () => {
        root.render(<HomePage />)
      })
      await act(async () => {
        vi.advanceTimersByTime(HOME_STATE_HOLD_MS * 2)
      })
      Object.assign(auth, { identity: 'ME', lockedIdentity: null })
      await act(async () => {
        root.render(<HomePage />)
      })
      expect(q('home-needs-you')).toBeNull()
      expect(host.textContent).toContain('Checking for activity')
      rows.readAll = true
      await act(async () => {
        root.render(<HomePage />)
      })
      expect(q('home-needs-you')?.textContent).toContain('#11')
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows the lists as soon as the states are read', async () => {
    store.items = [item('a', 11, false)]
    rows.readAll = false
    await render()
    expect(q('home-needs-you')).toBeNull()
    rows.readAll = true
    await render()
    expect(q('home-needs-you')?.textContent).toContain('#11')
  })

  it('says all caught up and offers a new repo when nothing is unread', async () => {
    store.items = [item('b', 9, true)]
    await render()
    expect(q('home-caught-up')?.textContent).toContain('all caught up')
    expect(q('home-primary')?.textContent).toContain('New repository')
  })

  it('waits for the first check rather than claiming nothing is new', async () => {
    store.lastPoll = null
    await render()
    expect(q('home-caught-up')).toBeNull()
    expect(host.textContent).toContain('Checking for activity')
  })

  it('points a user with no repo at creating or mirroring one', async () => {
    repos.owned = []
    await render()
    expect([...(q('home-no-repos')?.querySelectorAll('a') ?? [])].map((a) => a.getAttribute('href'))).toEqual(['/new/', '/mirror/'])
  })

  it("is not all caught up before this browser's stored notifications are read", async () => {
    store.loaded = false
    await render()
    expect(q('home-caught-up')).toBeNull()
    expect(q('home-primary')).toBeNull()
    expect(host.textContent).toContain('Checking for activity')
  })

  it('says Platform is unreachable instead of loading the repos forever', async () => {
    Object.assign(sdkState, { sdk: null, ready: false, status: { phase: 'error' } })
    await render()
    expect(q('unreachable')).not.toBeNull()
  })

  it("gives a locked session its home, leaving the header's Unlock as the one action", async () => {
    Object.assign(auth, { identity: null, lockedIdentity: 'ME' })
    await render()
    expect(q('home')).not.toBeNull()
    expect(q('home-primary')).toBeNull()
    expect(q('home-all-mine')).toBeNull()
    expect(host.textContent).toContain('Unlock to check')
  })
})

describe('HomePage: invitations accepted in my repos', () => {
  const HOUR = 3_600_000
  const accepted = (identity: string, ago = HOUR) => ({ identity, createdAt: Date.now() - ago })
  const rows = (): Element[] => [...host.querySelectorAll('[data-testid="home-invite"]')]

  it('lists who accepted and is not a member yet, with one action to Settings → Members on their row', async () => {
    store.items = [item('b', 9, true)]
    chain.consents = { K1: [accepted('ALICE'), accepted('BOB', 2 * HOUR), accepted('ME')] }
    chain.members = { K1: ['BOB'] }
    await render()
    expect(rows()).toHaveLength(1)
    expect(rows()[0]?.textContent).toMatch(/^ALICE is ready to join mine1h ago/)
    const add = rows()[0]?.querySelector('[data-testid="home-invite-add"]')
    expect(add?.textContent).toBe('Add as member')
    const href = new URL(add?.getAttribute('href') ?? '', 'https://forge.example')
    expect(href.pathname).toBe('/repo/settings/')
    expect(href.searchParams.get('owner')).toBe('ME')
    expect(href.searchParams.get('name')).toBe('mine')
    expect(href.searchParams.get('invitee')).toBe('ALICE')
    expect(href.hash).toBe('#collaborators')
    // Something to do: not "all caught up" beside it.
    expect(q('home-caught-up')).toBeNull()
  })

  it('reads only repos I own, the most recent ones, and members only where a consent is new', async () => {
    repos.owned = Array.from({ length: 12 }, (_, i) => ({ key: `K${i}`, ownerId: 'ME', name: `r${i}`, slug: `r${i}`, description: '', createdAt: i, visibility: 'public', pushedAt: null }))
    repos.member = [{ key: 'M1', ownerId: 'OTHER', name: 'theirs', slug: 'theirs', description: '', createdAt: 99, visibility: 'public', pushedAt: null, role: 'maintainer' }]
    chain.consents = { M1: [accepted('ALICE')], K0: [accepted('CAROL')], K11: [accepted('DAVE')] }
    await render()
    expect(chain.consentReads).toBe(8)
    expect(rows().map((r) => r.textContent)).toEqual([expect.stringContaining('DAVE is ready to join r11')])
  })

  it('leaves out an acceptance older than a month', async () => {
    chain.consents = { K1: [accepted('ALICE', 31 * 24 * HOUR)] }
    await render()
    expect(rows()).toHaveLength(0)
  })

  it('Dismiss hides it for good in this browser, until they accept again', async () => {
    chain.consents = { K1: [accepted('ALICE', 2 * HOUR)] }
    await render()
    await act(async () => (host.querySelector('[data-testid="home-invite-dismiss"]') as HTMLButtonElement).click())
    expect(rows()).toHaveLength(0)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(Object.keys(await loadInviteMarks('testnet', 'ME'))).toEqual(['K1:ALICE'])
    act(() => root.unmount())
    root = createRoot(host)
    await render()
    expect(rows()).toHaveLength(0)
    // Withdrawn and accepted again (a new consent, made after the dismiss): news again.
    resetInviteCache()
    chain.consents = { K1: [accepted('ALICE', -60_000)] }
    act(() => root.unmount())
    root = createRoot(host)
    await render()
    expect(rows()).toHaveLength(1)
  })

  it('shows nothing to a locked session', async () => {
    Object.assign(auth, { identity: null, lockedIdentity: 'ME' })
    chain.consents = { K1: [accepted('ALICE')] }
    await render()
    expect(rows()).toHaveLength(0)
    expect(chain.consentReads).toBe(0)
  })
})
