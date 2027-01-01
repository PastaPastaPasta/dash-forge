// @vitest-environment jsdom
/**
 * Members-only ref sealing in `usePrivateHome`:
 * - A successful `withMembersRefs` read seals members-only refs/tips and passes public tips to unseal.
 * - A transient `withMembersRefs` failure leaves prior sealed registrations intact (fail closed).
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepoHome } from '@/lib/view'
import type { RepoAddress } from '@/hooks/use-query-param'

const state = vi.hoisted(() => ({
  withMembersRefs: null as null | ((sdk: unknown, home: RepoHome) => Promise<RepoHome>),
  generation: 0,
  sealed: [] as Array<{ addr: unknown; refs: string[]; oids: string[]; publicOids: string[]; publicRefs: string[] }>,
}))

vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({ identity: 'bob', lockedIdentity: null, resuming: false, unlockScope: 'full', controller: { unlockScope: () => 'full' } }),
}))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'devnet' }) }))
vi.mock('@/lib/auth/encryption-key', () => ({ encryptionOps: async () => ({}) }))
vi.mock('@/lib/repo', () => ({
  readMembershipsCached: async () => [{ identity: 'bob', role: 'writer', createdAt: 0 }],
  repoContractIds: () => [],
  onRepoContentWritten: () => () => undefined,
}))
vi.mock('@/lib/repo/private-session', () => ({
  forgetPrivateRefs: () => undefined,
  invalidatePrivateSession: () => undefined,
  loadPrivateSessionCached: async () => ({ id: 'lane1', closed: false, resolution: { keys: new Map([[0, {}]]) } }),
  loadPublishedSessionCached: async () => null,
  onPrivateSessionsClosed: () => () => undefined,
  privateSessionGeneration: () => state.generation,
  peekPublishedSession: () => undefined,
  sessionUnwrapper: () => null,
}))
vi.mock('@/lib/repo/writes', () => ({ hasMembersKey: async () => true }))
vi.mock('@/lib/repo/members-writes', () => ({ repoHasMembersKey: async () => true }))
vi.mock('@/lib/repo/members-access', () => ({
  membersAccessOf: async (o: { session: (ops: unknown) => Promise<unknown> }) => ({ access: 'member', session: await o.session({}) }),
}))
vi.mock('@/lib/repo/converted', () => ({ knownConversion: () => undefined }))
vi.mock('@/lib/repo/letter-session', () => ({ letterSessionFor: async () => null }))
vi.mock('@/lib/repo/source', () => ({ contractOf: () => 'C', repoSource: () => ({ repoQuery: () => ({}) }) }))
vi.mock('@/lib/sdk', () => ({ queryDocuments: async () => [] }))
vi.mock('@/lib/view', () => ({
  isPublicRef: (r: { audience?: { kind?: string } }) => r.audience === undefined || r.audience.kind === 'public',
  loadPrivateHome: async () => null,
  withLetterReader: (h: unknown) => h,
  withMembersRefs: async (sdk: unknown, h: RepoHome) => (state.withMembersRefs ? state.withMembersRefs(sdk, h) : h),
  withMembersSession: (home: RepoHome, session: unknown, access: string) => ({ ...home, repo: { ...home.repo, lane: session }, lane: { access, session } }),
}))
vi.mock('@/lib/view/own-ref-moves', () => ({ awaitingOwnRefMoves: () => false, forgetOwnRefMoves: () => undefined, OWN_MOVE_ATTEMPTS: 6, showsOwnRefMoves: () => true }))
vi.mock('@/lib/view/retry', () => ({ retryUntil: (load: () => Promise<unknown>) => load() }))
vi.mock('@/lib/view/private-nav', () => ({
  forgetPrivateNav: () => undefined,
  sealRepoUrls: () => undefined,
  sealMembersRefs: (addr: unknown, refs: string[], oids: string[], publicOids: string[], publicRefs: string[] = []) => {
    state.sealed.push({ addr, refs, oids, publicOids, publicRefs })
  },
}))

import { usePrivateHome } from './use-private-home'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PUB_OID = 'a'.repeat(40)
const SEC_OID = 'b'.repeat(40)
const ADDR = { owner: 'alice', name: 'demo' } as unknown as RepoAddress

let host: HTMLDivElement
let root: Root

function Probe({ home, addr = ADDR }: { home: RepoHome; addr?: RepoAddress }): null {
  usePrivateHome(home, addr)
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
  state.withMembersRefs = null
  state.generation = 0
  state.sealed = []
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('usePrivateHome members-only ref sealing', () => {
  it('separates members-only tips from public tips on a successful read', async () => {
    const base = {
      repo: { repoId: 'R-ok', ownerId: 'alice', name: 'demo', visibility: 'public', forge: {} },
      branches: [{ refName: 'refs/heads/main', state: { state: 'resolved', oid: PUB_OID } }],
      tags: [],
    } as unknown as RepoHome
    state.withMembersRefs = async (_sdk, h) => ({
      ...h,
      branches: [
        ...h.branches,
        {
          refName: 'refs/heads/secret-fix',
          audience: { kind: 'members' },
          state: { state: 'resolved', oid: SEC_OID },
        } as unknown as RepoHome['branches'][number],
      ],
    })
    act(() => root.render(<Probe home={base} />))
    await flush()
    expect(state.sealed.length).toBeGreaterThanOrEqual(1)
    expect(state.sealed[0]?.refs).toEqual(['refs/heads/secret-fix'])
    expect(state.sealed[0]?.oids).toEqual([SEC_OID])
    expect(state.sealed[0]?.publicOids).toEqual([PUB_OID])
    expect(state.sealed[0]?.publicRefs).toEqual(['refs/heads/main'])
  })

  it('seals them from a home whose other public refs are still read, which may list them already', async () => {
    const base = {
      repo: { repoId: 'R-early', ownerId: 'alice', name: 'demo', visibility: 'public', forge: {} },
      branches: [{ refName: 'refs/heads/main', state: { state: 'resolved', oid: PUB_OID } }],
      tags: [],
      refsPartial: true,
      refsPending: true,
    } as unknown as RepoHome
    const secret = { refName: 'refs/heads/secret-fix', audience: { kind: 'members' }, state: { state: 'resolved', oid: SEC_OID } } as unknown as RepoHome['branches'][number]
    state.withMembersRefs = async (_sdk, h) => ({ ...h, branches: [...h.branches, secret] })
    act(() => root.render(<Probe home={base} />))
    await flush()
    expect(state.sealed.at(-1)?.refs).toEqual(['refs/heads/secret-fix'])
  })

  it('rejects stale withMembersRefs results if the vault locked in flight', async () => {
    const base = {
      repo: { repoId: 'R-lock', ownerId: 'alice', name: 'demo', visibility: 'public', forge: {} },
      branches: [{ refName: 'refs/heads/main', state: { state: 'resolved', oid: PUB_OID } }],
      tags: [],
    } as unknown as RepoHome
    state.withMembersRefs = async (_sdk, h) => {
      state.generation += 1
      return {
        ...h,
        branches: [
          ...h.branches,
          {
            refName: 'refs/heads/secret-fix',
            audience: { kind: 'members' },
            state: { state: 'resolved', oid: SEC_OID },
          } as unknown as RepoHome['branches'][number],
        ],
      }
    }
    act(() => root.render(<Probe home={base} />))
    await flush()
    expect(state.sealed).toHaveLength(0)
  })

  it('synchronously seals warm-cache hits under a new address form (e.g. with ?repo=)', async () => {
    const base = {
      repo: { repoId: 'R-warm', ownerId: 'alice', name: 'demo', visibility: 'public', forge: {} },
      branches: [{ refName: 'refs/heads/main', state: { state: 'resolved', oid: PUB_OID } }],
      tags: [],
    } as unknown as RepoHome
    state.withMembersRefs = async (_sdk, h) => ({
      ...h,
      branches: [
        ...h.branches,
        {
          refName: 'refs/heads/secret-fix',
          audience: { kind: 'members' },
          state: { state: 'resolved', oid: SEC_OID },
        } as unknown as RepoHome['branches'][number],
      ],
    })
    act(() => root.render(<Probe home={base} addr={ADDR} />))
    await flush()
    state.sealed = []
    // Remount the same repo under a different address form (`?repo=R-warm`): warm seed returns
    // synchronously on first render and must seal the new address before any link renders.
    const pinnedAddr = { owner: 'alice', name: 'demo', repoId: 'R-warm' } as unknown as RepoAddress
    act(() => root.unmount())
    root = createRoot(host)
    act(() => root.render(<Probe home={base} addr={pinnedAddr} />))
    expect(state.sealed.some((s) => (s.addr as RepoAddress).repoId === 'R-warm' && s.refs.includes('refs/heads/secret-fix'))).toBe(true)
  })

  it('does not clear sealed registrations when withMembersRefs fails transiently', async () => {
    const base = {
      repo: { repoId: 'R-fail', ownerId: 'alice', name: 'demo', visibility: 'public', forge: {} },
      branches: [{ refName: 'refs/heads/main', state: { state: 'resolved', oid: PUB_OID } }],
      tags: [],
    } as unknown as RepoHome
    state.withMembersRefs = async () => {
      throw new Error('transient DAPI error')
    }
    act(() => root.render(<Probe home={base} />))
    await flush()
    expect(state.sealed).toHaveLength(0)
  })
})
