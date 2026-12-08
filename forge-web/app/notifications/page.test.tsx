// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { InboxItem, Subscriptions } from '@/lib/view/inbox'

const { store, actions } = vi.hoisted(() => ({
  store: {
    items: [] as InboxItem[],
    subs: null as Subscriptions | null,
    prefs: { stars: true, pushes: false },
    polling: false,
    lastPoll: 1_700_000_000_000 as number | null,
    lastFeeds: null,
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
})
