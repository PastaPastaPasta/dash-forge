// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepoRef } from '@/lib/repo/contract'
import type { InboxThread, Subscriptions } from '@/lib/view/inbox'
import type { RepoWants, RowState } from '@/lib/view/thread-state'

const { reads } = vi.hoisted(() => ({ reads: [] as { wants: RepoWants; resolve: (m: Map<string, RowState>) => void }[] }))

vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'testnet' }) }))
vi.mock('@/lib/view/thread-state', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readRowStates: vi.fn((_sdk: unknown, _forge: unknown, wants: RepoWants) => new Promise<Map<string, RowState>>((resolve) => reads.push({ wants, resolve }))),
}))

const { useThreadStates, useThreadStatesRead } = await import('./use-thread-states')
const { invalidateRepoFeed } = await import('@/lib/repo/issues')
const { STATE_RECHECK_MS } = await import('@/lib/view/thread-state')
const { NETWORKS } = await import('@/lib/constants')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const thread = (repoId: string): InboxThread => {
  const repo = { id: repoId, ownerId: 'O', name: 'r', private: false }
  const target = { kind: 'pull' as const, number: 4, title: 't' }
  return { key: `${repoId}:pull:4`, repo, target, unread: 0, items: [{ id: `P-${repoId}`, kind: 'pull', repo, target, what: 'opened a pull request', actor: 'A', at: 1, read: true }] }
}
const refOf = (repoId: string): RepoRef => ({ forge: NETWORKS.testnet.v2!, repoId, ownerId: 'O', name: 'r', visibility: 'public' })

let host: HTMLDivElement
let root: Root
let seen: ReadonlyMap<string, RowState> = new Map()
function Probe({ threads, subs }: { threads: InboxThread[]; subs: Subscriptions | null }): null {
  seen = useThreadStates(threads, subs)
  return null
}
const render = (threads: InboxThread[], subs: Subscriptions | null = null): void => act(() => root.render(<Probe threads={threads} subs={subs} />))
const settle = async (i: number, state: RowState, key: string): Promise<void> => {
  await act(async () => reads[i]!.resolve(new Map([[key, state]])))
}

beforeEach(() => {
  vi.useFakeTimers()
  reads.length = 0
  host = document.createElement('div')
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
})

describe('useThreadStates', () => {
  it('reads once, never twice while in flight, and again once after a write to the repo', async () => {
    const t = thread('RA')
    render([t])
    expect(reads).toHaveLength(1)
    // Re-renders, a new subscriptions object with the same threads: the read in flight answers.
    render([t], { threads: [] } as unknown as Subscriptions)
    render([t])
    expect(reads).toHaveLength(1)
    await settle(0, 'open', t.key)
    expect(seen.get(t.key)).toBe('open')
    render([t])
    expect(reads).toHaveLength(1)

    // Advance past the first read's recheck window, so the write below is the only trigger.
    await act(async () => vi.advanceTimersByTime(60_000))
    expect(reads).toHaveLength(1)
    await act(async () => invalidateRepoFeed(refOf('RA')))
    expect(reads).toHaveLength(2)
    await settle(1, 'done', t.key)
    expect(seen.get(t.key)).toBe('done')
  })

  it('reads a state again soon when its read came right after a write (the node may lag it)', async () => {
    const t = thread('RB')
    render([t])
    await settle(0, 'open', t.key)
    await act(async () => vi.advanceTimersByTime(60_000))
    await act(async () => invalidateRepoFeed(refOf('RB')))
    expect(reads).toHaveLength(2)
    // A lagging node still answers open.
    await settle(1, 'open', t.key)
    expect(reads).toHaveLength(2)
    await act(async () => vi.advanceTimersByTime(STATE_RECHECK_MS + 1))
    expect(reads).toHaveLength(3)
    await settle(2, 'done', t.key)
    expect(seen.get(t.key)).toBe('done')
  })

  it('names the threads whose read came back, with a state or none', async () => {
    const a = thread('RC')
    const b = thread('RD')
    let got: ReadonlySet<string> = new Set()
    function ReadProbe(): null {
      got = useThreadStatesRead([a, b], null).read
      return null
    }
    act(() => root.render(<ReadProbe />))
    expect(got.size).toBe(0)
    await act(async () => reads[0]!.resolve(new Map([[a.key, 'open']])))
    expect([...got]).toEqual([a.key])
    await act(async () => reads[1]!.resolve(new Map()))
    expect([...got].sort()).toEqual([a.key, b.key].sort())
  })
})
