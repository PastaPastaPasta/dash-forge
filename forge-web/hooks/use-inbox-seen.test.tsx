// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const auth = vi.hoisted(() => ({ value: { identity: 'A'.repeat(43) as string | null } }))
const marked = vi.hoisted(() => [] as [string, string, number][])
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => auth.value }))
vi.mock('@/lib/view/inbox', async (orig) => ({
  ...(await orig<typeof import('@/lib/view/inbox')>()),
  markThreadSeen: async (_network: string, me: string, key: string, at: number) => {
    marked.push([me, key, at])
  },
}))

const { useInboxStore, useMarkThreadSeen, useThreadNewsAt } = await import('./use-inbox')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLDivElement
let root: Root
let visibility: DocumentVisibilityState = 'visible'
beforeEach(() => {
  marked.length = 0
  auth.value = { identity: 'A'.repeat(43) }
  visibility = 'visible'
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function Probe({ seenAt }: { seenAt: number | null }): null {
  useMarkThreadSeen('REPO', 'pull', 7, seenAt)
  return null
}
const render = (seenAt: number | null): Promise<void> => act(async () => root.render(<Probe seenAt={seenAt} />))

describe('useMarkThreadSeen', () => {
  it('marks the thread at the time the read showed, not the render time', async () => {
    await render(5_000)
    expect(marked).toEqual([['A'.repeat(43), 'REPO:pull:7', 5_000]])
  })

  it('marks nothing signed out, or before the read showed anything', async () => {
    await render(null)
    auth.value = { identity: null }
    await render(5_000)
    expect(marked).toEqual([])
  })

  it('in a hidden tab, marks once the tab is shown, and once', async () => {
    visibility = 'hidden'
    await render(5_000)
    expect(marked).toEqual([])
    visibility = 'visible'
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(marked.map(([, , at]) => at)).toEqual([5_000])
  })

  it('marks again when a newer read shows more, not on a re-render', async () => {
    await render(5_000)
    await render(5_000)
    await render(6_000)
    expect(marked.map(([, , at]) => at)).toEqual([5_000, 6_000])
  })
})

describe('useThreadNewsAt', () => {
  it("is the time of that thread's newest item, read or not, and null without one", async () => {
    const seen: (number | null)[] = []
    function News(): null {
      seen.push(useThreadNewsAt('REPO', 'pull', 7))
      return null
    }
    const item = (id: string, number: number, at: number, read = false) => ({ id, kind: 'review' as const, repo: { id: 'REPO', ownerId: 'O', name: 'r', private: false }, target: { kind: 'pull' as const, number, title: '' }, what: 'approved', actor: 'B', at, read })
    await act(async () => root.render(<News />))
    expect(seen.at(-1)).toBeNull()
    await act(async () => useInboxStore.setState({ items: [item('a', 7, 5, true), item('b', 7, 9), item('c', 8, 20)] }))
    expect(seen.at(-1)).toBe(9)
    // A post made public is told by a bundle the page never shows as news.
    await act(async () => useInboxStore.setState({ items: [item('b', 7, 9), { ...item('d', 7, 30), kind: 'madePublic' as const }] }))
    expect(seen.at(-1)).toBe(9)
    await act(async () => useInboxStore.setState({ items: [] }))
  })
})
