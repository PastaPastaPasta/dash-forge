// @vitest-environment jsdom
/**
 * An issue or PR list starts its reads before the default branch's history is read (#950): its
 * home is shown without refs (`refsPending`) once the config is in, and the full home of the same
 * read replaces it without re-keying the page's reads (`contentKey`) or reading the viewer's
 * members access again.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepoHome } from '@/lib/view'
import type { RepoAddress } from '@/hooks/use-query-param'

const state = vi.hoisted(() => ({
  homes: 0,
  access: 0,
  retries: 0,
  release: (): void => undefined,
  fail: (() => undefined) as () => void,
  /** The members-key sessions read, by cache key: one is read again only once it is dropped. */
  sessions: new Map<string, { id: string; closed: boolean; resolution: { keys: Map<number, unknown> } }>(),
  read: 0,
  invalidated: [] as string[],
}))

vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({ identity: 'bob', lockedIdentity: null, resuming: false, unlockScope: 'full', controller: { unlockScope: () => 'full' } }),
}))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'devnet', status: { phase: 'ready' }, recoveries: 0 }) }))
vi.mock('@/hooks/use-query-param', () => ({ useParam: () => '' }))
vi.mock('@/lib/auth/encryption-key', () => ({ encryptionOps: async () => ({}) }))
vi.mock('@/lib/repo', () => ({
  readMembershipsCached: async () => [{ identity: 'bob', role: 'writer', createdAt: 0 }],
  repoContractIds: () => [],
  onRepoContentWritten: () => undefined,
  repoKey: (r: { repoId: string; lane?: { id: string } }) => (r.lane === undefined ? r.repoId : `${r.repoId}#${r.lane.id}`),
}))
vi.mock('@/lib/repo/private-session', () => ({
  invalidatePrivateSession: (repo: { repoId: string }) => {
    for (const k of [...state.sessions.keys()]) if (k.startsWith(repo.repoId)) state.sessions.delete(k)
  },
  loadPrivateSessionCached: async (_sdk: unknown, repo: { repoId: string }, _network: string, reader: string) => {
    const key = `${repo.repoId}:${reader}`
    let s = state.sessions.get(key)
    if (s === undefined) {
      s = { id: `lane${++state.read}`, closed: false, resolution: { keys: new Map([[0, {}]]) } }
      state.sessions.set(key, s)
    }
    return s
  },
  loadPublishedSessionCached: async () => null,
  onPrivateSessionsClosed: () => () => undefined,
  privateSessionGeneration: () => 0,
  peekPublishedSession: () => undefined,
  sessionUnwrapper: () => null,
}))
vi.mock('@/lib/repo/writes', () => ({ hasMembersKey: async () => true }))
vi.mock('@/lib/repo/members-writes', () => ({ repoHasMembersKey: async () => true }))
vi.mock('@/lib/repo/members-access', () => ({
  membersAccessOf: async (o: { session: (ops: unknown) => Promise<unknown> }) => {
    state.access++
    return { access: 'member', session: await o.session({}) }
  },
}))
vi.mock('@/lib/repo/converted', () => ({ knownConversion: () => undefined }))
vi.mock('@/lib/repo/letter-session', () => ({ letterSessionFor: async () => null }))
vi.mock('@/lib/repo/source', () => ({ contractOf: () => 'C', repoSource: () => ({ repoQuery: () => ({}) }) }))
vi.mock('@/lib/sdk', () => ({ queryDocuments: async () => [], evoSdkService: { getStatus: () => ({ phase: 'ready' }) }, isUnreachableError: () => false }))
vi.mock('@/lib/view', () => ({
  // A list page's read: its early home (no refs) once the config is in, then, when the test lets the
  // default branch's read finish, the full home of the same read (the same repo and config objects).
  loadRepoHome: async (_sdk: unknown, _params: unknown, _found: unknown, opts: { early?: (h: unknown) => void } = {}) => {
    state.homes++
    const repo = { repoId: 'R', name: 'demo', visibility: 'public', forge: {} }
    const config = { defaultBranch: 'main' }
    const base = { repo, config, defaultBranch: 'main', branches: [], tags: [], refsPartial: true }
    await Promise.resolve()
    opts.early?.({ ...base, refsPending: true })
    await new Promise<void>((resolve, reject) => {
      state.release = resolve
      state.fail = () => reject(new Error('no node answered'))
    })
    return { ...base, branches: [{ refName: 'refs/heads/main', state: { state: 'resolved', oid: 'a'.repeat(40) } }] }
  },
  invalidateBrowseContext: (key: string) => void state.invalidated.push(key),
  isPublicRef: () => true,
  loadBrowseContextCached: async () => null,
  loadPrivateHome: async () => null,
  withLetterReader: (h: unknown) => h,
  withMembersRefs: async (_sdk: unknown, h: unknown) => h,
  withMembersSession: (home: RepoHome, session: unknown, access: string) => ({ ...home, repo: { ...home.repo, lane: session }, lane: { access, session } }),
}))
vi.mock('@/lib/view/own-ref-moves', () => ({ awaitingOwnRefMoves: () => false, forgetOwnRefMoves: () => undefined, showsOwnRefMoves: () => true }))
vi.mock('@/lib/view/retry', () => ({
  // A re-read for this tab's own ref move: the same address read again, `state.retries` more times.
  retryUntil: async (load: () => Promise<unknown>) => {
    let home = await load()
    for (let i = 0; i < state.retries; i++) home = await load()
    return home
  },
  retryWhileMissing: (load: () => Promise<unknown>) => load() }))
vi.mock('@/lib/view/private-nav', () => ({ forgetPrivateNav: () => undefined, sealRepoUrls: () => undefined, sealMembersRefs: () => undefined }))

import { usePrivateHome } from './use-private-home'
import { useRepoHome } from './use-repo'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ADDR = { owner: 'alice', name: 'demo', repoId: '' } as unknown as RepoAddress

let host: HTMLDivElement
let root: Root
/** Each render's state: whether the page body would render, its members key, and its branches. */
let renders: { settled: boolean; lane: string; branches: number; pending: boolean; failed: boolean }[] = []
let reload: () => void = () => undefined

function Page({ addr = ADDR, refs = 'default' }: { addr?: RepoAddress; refs?: 'default' | 'first' | 'all' }): null {
  const home = useRepoHome(addr, { refs })
  const priv = usePrivateHome(home.data ?? null, addr)
  reload = () => void home.reload()
  if (priv !== null && !priv.pending) {
    renders.push({ settled: home.settled, lane: priv.home.repo.lane?.id ?? '', branches: priv.home.branches.length, pending: priv.home.refsPending === true, failed: priv.home.refsFailed === true })
  }
  return null
}
const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
  }
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  state.sessions.clear()
  state.access = 0
  state.retries = 0
  renders = []
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('a list page before its default branch is read', () => {
  it('renders the early home, then the full one under the same members key, reading access once', async () => {
    act(() => root.render(<Page />))
    await flush()
    // The early home renders (the page body's reads start) while the branch is still read.
    expect(renders.length).toBeGreaterThan(0)
    expect(renders.every((r) => r.settled && r.pending && r.branches === 0)).toBe(true)
    const lane = renders.at(-1)?.lane as string
    expect(lane).toMatch(/^lane/)
    renders = []
    await act(async () => state.release())
    await flush()
    // The full home's refs, laid over what was resolved: no render without the key, no second access read.
    expect(renders.at(-1)).toEqual({ settled: true, lane, branches: 1, pending: false, failed: false })
    expect(new Set(renders.map((r) => r.lane))).toEqual(new Set([lane]))
    expect(state.access).toBe(1)
  })

  it('keeps the first early home and the members key through re-reads for an own ref move', async () => {
    state.retries = 2
    // Another address: the first test's home is still cached under its own.
    act(() => root.render(<Page addr={{ ...ADDR, name: 'demo2' }} />))
    await flush()
    const lane = renders.at(-1)?.lane as string
    expect(lane).toMatch(/^lane/)
    renders = []
    for (let i = 0; i < 3; i++) {
      await act(async () => state.release())
      await flush()
    }
    expect(renders.at(-1)).toEqual({ settled: true, lane, branches: 1, pending: false, failed: false })
    expect(new Set(renders.map((r) => r.lane))).toEqual(new Set([lane]))
    expect(state.access).toBe(1)
  })
})

describe("the repo home's read, before the other refs are in", () => {
  it('shows its default branch to the home and to an issue list, never to a page that lists refs', async () => {
    const addr = { ...ADDR, name: 'demo3' }
    act(() => root.render(<Page addr={addr} refs="first" />))
    await flush()
    expect(renders.at(-1)).toMatchObject({ settled: true, pending: true })
    const homes = state.homes
    // The two other pages join the same read.
    renders = []
    act(() => root.render(<Page key="list" addr={addr} refs="default" />))
    await flush()
    expect(renders.at(-1)).toMatchObject({ settled: true, pending: true })
    renders = []
    act(() => root.render(<Page key="tree" addr={addr} refs="all" />))
    await flush()
    expect(renders).toEqual([])
    expect(state.homes).toBe(homes)
    await act(async () => state.release())
    await flush()
    expect(renders.at(-1)).toMatchObject({ settled: true, pending: false, branches: 1 })
  })

  it('is not kept by a page that turns to another ref meanwhile', async () => {
    const addr = { ...ADDR, name: 'demo4' }
    act(() => root.render(<Page addr={addr} refs="first" />))
    await flush()
    expect(renders.at(-1)).toMatchObject({ settled: true, pending: true })
    renders = []
    act(() => root.render(<Page addr={addr} refs="all" />))
    await flush()
    expect(renders).toEqual([])
    await act(async () => state.release())
    await flush()
    expect(renders.at(-1)).toMatchObject({ pending: false, branches: 1 })
  })

  it('stays when the other refs cannot be read, says so, and is completed by a retry', async () => {
    const addr = { ...ADDR, name: 'demo5' }
    act(() => root.render(<Page addr={addr} refs="first" />))
    await flush()
    await act(async () => state.fail())
    await flush()
    expect(renders.at(-1)).toMatchObject({ settled: true, pending: true, failed: true })
    state.invalidated = []
    await act(async () => reload())
    await flush()
    expect(state.invalidated).toContain('R')
    expect(renders.at(-1)).toMatchObject({ settled: true, pending: true, failed: false })
    await act(async () => state.release())
    await flush()
    expect(renders.at(-1)).toMatchObject({ settled: true, pending: false, failed: false, branches: 1 })
  })
})
