// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ME = 'A'.repeat(43)
const polls = vi.hoisted(() => [] as { full?: boolean; refreshSubs?: boolean }[])
const hold = vi.hoisted(() => ({ gate: null as Promise<void> | null }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: ME }) }))
vi.mock('@/lib/sdk', () => ({ ensureSdk: async () => ({}) }))
vi.mock('@/lib/view/dpns', () => ({ resolveDpnsName: async () => null }))
vi.mock('@/lib/repo/bans', () => ({ readStandingBans: async () => new Map() }))
vi.mock('@/lib/view/inbox', async (orig) => ({
  ...(await orig<typeof import('@/lib/view/inbox')>()),
  pollOnce: async (_sdk: unknown, _network: string, _forge: unknown, _me: string, opts: { full?: boolean; refreshSubs?: boolean }) => {
    polls.push({ full: opts.full, refreshSubs: opts.refreshSubs })
    if (hold.gate !== null) await hold.gate
    const subs = { at: 0, repos: [], threads: [], droppedRepos: 0, droppedThreads: 0 }
    return { added: 0, feedsRead: opts.full ? 30 : 12, feedsTotal: 30, failed: 0, subs, priority: { feeds: 2, repos: 1, of: 1, reviews: false }, polls: 3, all: opts.full === true }
  },
}))

const { InboxPoller, useInboxActions, useInboxStore } = await import('./use-inbox')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLDivElement
let root: Root
let pollNow: () => void = () => undefined
beforeEach(() => {
  polls.length = 0
  hold.gate = null
  window.history.replaceState(null, '', '/notifications/')
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function Probe(): null {
  pollNow = useInboxActions().pollNow
  return null
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await act(async () => new Promise((r) => setTimeout(r, 0)))
}

describe('Check now', () => {
  it('reads every feed; the page’s own first check reads one round', async () => {
    await act(async () =>
      root.render(
        <>
          <InboxPoller />
          <Probe />
        </>,
      ),
    )
    await settle()
    expect(polls).toEqual([{ full: false, refreshSubs: false }])
    expect(useInboxStore.getState().lastFeeds).toMatchObject({ read: 12, total: 30, polls: 3, all: false })
    await act(async () => pollNow())
    await settle()
    expect(polls[1]).toEqual({ full: true, refreshSubs: true })
    expect(useInboxStore.getState().lastFeeds).toMatchObject({ read: 30, total: 30, all: true, priority: { feeds: 2, repos: 1, of: 1, reviews: false } })
  })

  it('asked while a check runs: reads every feed right after it', async () => {
    let release = (): void => undefined
    hold.gate = new Promise((r) => (release = r))
    await act(async () =>
      root.render(
        <>
          <InboxPoller />
          <Probe />
        </>,
      ),
    )
    await settle()
    expect(polls).toEqual([{ full: false, refreshSubs: false }])
    await act(async () => pollNow())
    expect(polls).toHaveLength(1)
    hold.gate = null
    release()
    await settle()
    expect(polls[1]).toEqual({ full: true, refreshSubs: true })
  })
})
