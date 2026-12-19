// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { FeedsRead, InboxItem, Subscriptions } from '@/lib/view/inbox'

const { store, actions } = vi.hoisted(() => ({
  store: {
    items: [] as InboxItem[],
    subs: null as Subscriptions | null,
    prefs: { stars: true, pushes: false },
    polling: false,
    lastPoll: 1_700_000_000_000 as number | null,
    lastFeeds: null as FeedsRead | null,
    error: null as string | null,
  },
  actions: {
    markRead: vi.fn(async () => undefined),
    markAllRead: vi.fn(async () => undefined),
    setPrefs: vi.fn(async () => undefined),
    pollNow: vi.fn(),
  },
}))

vi.mock('next/link', () => ({ default: (props: React.ComponentProps<'a'>) => <a {...props} /> }))
vi.mock('@/components/app-shell', () => ({ AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
vi.mock('@/components/org/needs-signature', () => ({ NeedsSignature: () => null }))
vi.mock('@/components/author', () => ({ Author: ({ identityId }: { identityId: string }) => <span>{identityId}</span> }))
vi.mock('@/components/ui/network-badge', () => ({ isForgeDeployed: () => true, NotDeployedState: () => null }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: 'ME', locked: false }) }))
vi.mock('@/hooks/use-inbox', () => ({ useInboxStore: () => store, useInboxActions: () => actions }))
vi.mock('@/hooks/use-thread-states', () => ({ useThreadStates: () => new Map([['R1:issue:1', 'done']]) }))

const { default: NotificationsPage } = await import('./page')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const REPO = { id: 'R1', ownerId: 'OWNER', name: 'proj', private: false }
const mkItem = (id: string, num: number): InboxItem => ({
  id,
  kind: 'issue',
  repo: REPO,
  actor: 'ALICE',
  what: 'opened',
  target: { kind: 'issue', number: num, title: `Issue #${num}` },
  at: 1_700_000_000_000 + num,
  read: false,
})

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  store.items = [mkItem('i-assigned', 1), mkItem('i-mentioned', 2)]
  store.subs = {
    at: 1_700_000_000_000,
    repos: [],
    threads: [
      { id: 't1', kind: 'issue', number: 1, title: 'Issue #1', repo: REPO, reason: 'assigned', reasons: ['assigned'], since: 1 },
      { id: 't2', kind: 'issue', number: 2, title: 'Issue #2', repo: REPO, reason: 'mentioned', reasons: ['mentioned'], since: 1 },
    ],
    droppedRepos: 0,
    droppedThreads: 0,
  }
  store.error = null
  store.polling = false
  store.lastFeeds = null
  actions.markRead.mockReset()
  actions.markAllRead.mockReset()
  actions.pollNow.mockReset()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('NotificationsPage', () => {
  it('scopes Mark read to the active reason filter and marks all only when unfiltered', () => {
    act(() => root.render(<NotificationsPage />))

    // Unfiltered: calls markAllRead
    const markBtn = () => host.querySelector<HTMLButtonElement>('[data-testid="inbox-mark-read"]')!
    expect(markBtn().textContent).toContain('Mark all read')
    act(() => markBtn().click())
    expect(actions.markAllRead).toHaveBeenCalledTimes(1)
    expect(actions.markRead).not.toHaveBeenCalled()

    // Select Assigned filter: button labels itself Mark shown read and only marks assigned items
    const assignedBtn = host.querySelector<HTMLButtonElement>('[data-reason="assigned"]')!
    act(() => assignedBtn.click())
    expect(markBtn().textContent).toContain('Mark shown read')
    act(() => markBtn().click())
    expect(actions.markAllRead).toHaveBeenCalledTimes(1)
    expect(actions.markRead).toHaveBeenCalledWith(['i-assigned'])
  })

  it('surfaces refresh errors inline even when cached items are already shown', () => {
    store.error = 'DAPI timeout'
    act(() => root.render(<NotificationsPage />))

    const alert = host.querySelector('[data-testid="inbox-refresh-error"]')
    expect(alert).not.toBeNull()
    expect(alert?.textContent).toContain('DAPI timeout')
    expect(host.querySelector('[data-testid="inbox-list"]')).not.toBeNull()
    act(() => alert?.querySelector('button')?.click())
    expect(actions.pollNow).toHaveBeenCalledTimes(1)
  })

  it('draws a read state on its row, and the new chip on the All tab only', () => {
    act(() => root.render(<NotificationsPage />))
    const rows = () => [...host.querySelectorAll('[data-testid="inbox-thread"]')]
    const closed = rows().find((r) => r.textContent?.includes('Issue #1'))!
    expect(closed.querySelector('[data-testid="thread-state"]')?.getAttribute('data-state')).toBe('done')
    expect(closed.textContent).toContain('Closed issue')
    expect(rows().find((r) => r.textContent?.includes('Issue #2'))!.querySelector('[data-testid="thread-state"]')).toBeNull()
    expect(host.querySelector('[data-testid="inbox-new"]')).toBeNull()
    const all = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Show"] button')].find((b) => b.textContent?.startsWith('All'))!
    act(() => all.click())
    expect(rows().every((r) => r.querySelector('[data-testid="inbox-new"]') !== null)).toBe(true)
  })

  it('heads a PR row with the review that requested changes, not the inline comment after it', () => {
    const pr = { kind: 'pull' as const, number: 15, title: 'Add mul' }
    const at = 1_700_000_000_000
    store.items = [
      { id: 'rv', kind: 'review', repo: REPO, actor: 'MAINT', what: 'requested changes', target: pr, at, read: false },
      { id: 'cm', kind: 'comment', repo: REPO, actor: 'MAINT', what: 'commented', target: pr, at: at + 60_000, read: false },
    ]
    act(() => root.render(<NotificationsPage />))
    const row = [...host.querySelectorAll('[data-testid="inbox-thread"]')].find((r) => r.textContent?.includes('Add mul'))!
    expect(row.textContent).toContain('requested changes')
    expect(row.textContent).not.toContain('commented')
    expect(row.textContent).toContain('1 other event')
  })

  it('says how fresh the inbox is instead of a round count', () => {
    store.lastFeeds = { read: 12, total: 34, failed: 0, priority: { feeds: 2, repos: 1, of: 1, reviews: false }, polls: 4 }
    act(() => root.render(<NotificationsPage />))
    expect(host.textContent).toContain('This tab reads 34 feeds: new issues and pull requests in your repos every minute, the other 32 in turn, each about every 4 minutes. Check now reads all of them.')
    expect(host.textContent).not.toContain('this round')
  })
})
