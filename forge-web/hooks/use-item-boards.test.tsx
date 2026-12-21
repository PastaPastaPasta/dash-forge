// @vitest-environment jsdom
/**
 * `useItemBoards` (`docs/design/boards.md` §5.6): nothing read until `read`; the item's last read
 * this session shows at once on its next visit (while it is read again), but never a private
 * repository's or a sealed board's, nor one a board write since may have changed.
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { defaultSpec, type BoardItem } from '@/lib/rules/boards'
import type { BoardView, ItemBoard, RepoRef } from '@/lib/repo'

const HOME = 'H'.repeat(44)
const NOW = Date.UTC(2026, 11, 21)
const SPEC = defaultSpec(HOME, NOW)
const ITEM: BoardItem = { id: 'I'.repeat(44), number: 1, repoId: HOME, kind: 'issue', state: 'open', createdAt: NOW - 1000, closedAt: null, title: 'One', labels: [], assignees: [], milestone: null, author: 'me' }

const state = vi.hoisted(() => ({
  reads: 0,
  pending: [] as ((v: unknown) => void)[],
  sdk: {},
  signer: { identityId: 'me', network: 'devnet', getSigningKeyWif: () => 'W' },
}))
vi.mock('./use-sdk', () => ({ useSdk: () => ({ sdk: state.sdk, ready: true, network: 'devnet' }) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ signer: state.signer }) }))
vi.mock('./use-repo-chrome', () => ({ useViewerRole: () => ({ role: 'triage', known: true, failed: false, retry: () => undefined }) }))
vi.mock('@/lib/repo', async (load) => ({
  ...(await load<typeof import('@/lib/repo')>()),
  readItemCards: () => {
    state.reads++
    return new Promise((resolve) => state.pending.push(resolve))
  },
}))

const { forgetItemBoards, useItemBoards } = await import('./use-board')
const { noteBoardWrite } = await import('@/lib/repo')
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PUBLIC: RepoRef = { forge: { core: 'C', collab: 'L', community: 'M', meta: 'T', group: 'G' }, repoId: HOME, ownerId: 'me', name: 'repo', visibility: 'public' }
const board = (sealed = false): BoardView => ({ key: 5, repoId: HOME, state: 'open', name: 'Roadmap', spec: SPEC, specError: null, sealed, newest: { id: 'b', ownerId: 'me', updatedAt: 1 }, revisions: [] })
const entry = (sealed = false): ItemBoard => {
  const card = { id: 'c1', ownerId: 'me', updatedAt: 100, item: ITEM.id, col: 2, rank: null, f: null, state: 0 }
  return { home: PUBLIC, board: board(sealed), cards: [card], card }
}

let host: HTMLDivElement
let root: Root
let view: ReturnType<typeof useItemBoards>
function Probe({ repo, read }: { repo: RepoRef; read: boolean }) {
  view = useItemBoards(repo, ITEM, { read })
  return null
}
const mount = (repo: RepoRef, read: boolean) => act(() => root.render(<Probe repo={repo} read={read} />))
const answer = async (entries: ItemBoard[]) => {
  await act(async () => state.pending.shift()?.(entries))
}
/** One visit to the item's page: mounted unread, then read and answered with `entries`. */
async function visit(repo: RepoRef, entries: ItemBoard[]): Promise<void> {
  mount(repo, false)
  mount(repo, true)
  await answer(entries)
  act(() => root.unmount())
  root = createRoot(host)
}

beforeEach(() => {
  state.reads = 0
  state.pending = []
  forgetItemBoards()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('useItemBoards', () => {
  it('reads nothing until `read`, then reads once', async () => {
    mount(PUBLIC, false)
    expect(state.reads).toBe(0)
    expect(view.data).toBeNull()
    mount(PUBLIC, true)
    expect(state.reads).toBe(1)
    await answer([entry()])
    expect(view.data?.map((e) => [e.board.key, e.placement?.col])).toEqual([[5, 2]])
    expect(view.fresh).toBe(true)
  })

  it("shows the item's last read this session at once on its next visit, then reads it again", async () => {
    await visit(PUBLIC, [entry()])
    mount(PUBLIC, false)
    expect(view.data?.map((e) => [e.board.key, e.placement?.col])).toEqual([[5, 2]])
    expect(view.fresh).toBe(false)
    expect(state.reads).toBe(1)
    mount(PUBLIC, true)
    expect(state.reads).toBe(2)
    await answer([])
    expect(view.data).toEqual([])
    expect(view.fresh).toBe(true)
  })

  it('keeps nothing of a private repository, nor a read holding a sealed board', async () => {
    const PRIVATE: RepoRef = { ...PUBLIC, visibility: 'private' }
    await visit(PRIVATE, [entry()])
    mount(PRIVATE, false)
    expect(view.data).toBeNull()
    act(() => root.unmount())
    root = createRoot(host)
    await visit(PUBLIC, [entry(true)])
    mount(PUBLIC, false)
    expect(view.data).toBeNull()
  })

  it('shows no kept read once a board write may have changed it', async () => {
    await visit(PUBLIC, [entry()])
    act(() => noteBoardWrite({ repoId: 'X'.repeat(44) }))
    mount(PUBLIC, false)
    expect(view.data).toBeNull()
  })
})
