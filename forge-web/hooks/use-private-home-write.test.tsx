// @vitest-environment jsdom
/**
 * A browser merge in a private repo (w11 S2): the page re-reads its plain home with the member's
 * session kept, and must show the new tip with no reload, without dropping to the loading state
 * (which would unmount the PR page and the merge box's result). Another page of the repo opened
 * afterwards reads the new tip too.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepoHome } from '@/lib/view'
import type { RepoAddress } from '@/hooks/use-query-param'

const OLD = 'a'.repeat(40)
const NEW = 'b'.repeat(40)

const state = vi.hoisted(() => ({
  written: new Set<(repo: { repoId: string }) => void>(),
  forgotten: [] as string[],
  /** The tip the session's refs read gives, and whether the session re-read them since. */
  chainTip: '',
  sessionTip: null as string | null,
}))

vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({ identity: 'bob', lockedIdentity: null, resuming: false, unlockScope: 'full', controller: { unlockScope: () => 'full' } }),
}))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'devnet' }) }))
vi.mock('@/lib/auth/encryption-key', () => ({ encryptionOps: async () => ({}) }))
vi.mock('@/lib/repo', () => ({
  readMembershipsCached: async () => [{ identity: 'bob', role: 'writer', createdAt: 0 }],
  repoContractIds: () => [],
  onRepoContentWritten: (l: (repo: { repoId: string }) => void) => {
    state.written.add(l)
    return () => state.written.delete(l)
  },
}))
vi.mock('@/lib/repo/writes', () => ({ hasMembersKey: async () => true }))
vi.mock('@/lib/repo/members-writes', () => ({ repoHasMembersKey: async () => true }))
vi.mock('@/lib/repo/letter-session', () => ({ letterSessionFor: async () => null }))
vi.mock('@/lib/sdk', () => ({ queryDocuments: async () => [] }))
vi.mock('@/lib/view/private-nav', () => ({ forgetPrivateNav: () => undefined, sealRepoUrls: () => undefined, sealMembersRefs: () => undefined }))
vi.mock('@/lib/repo/private-session', () => ({
  forgetPrivateRefs: (repo: { repoId: string }) => {
    state.forgotten.push(repo.repoId)
    state.sessionTip = null
  },
  invalidatePrivateSession: () => undefined,
  loadPrivateSessionCached: async () => ({ id: 's1', closed: false }),
  loadPublishedSessionCached: async () => null,
  onPrivateSessionsClosed: () => () => undefined,
  peekPublishedSession: () => undefined,
  privateSessionGeneration: () => 0,
  sessionUnwrapper: () => null,
}))
vi.mock('@/lib/view', () => ({
  // The session's ref copy: read once, kept until forgetPrivateRefs.
  loadPrivateHome: async (_sdk: unknown, base: RepoHome, session: unknown) => {
    state.sessionTip ??= state.chainTip
    return {
      ...base,
      branches: [{ refName: 'refs/heads/main', state: { state: 'resolved', oid: state.sessionTip } }],
      tags: [],
      private: { access: 'member', session },
    }
  },
  withLetterReader: (h: RepoHome) => h,
  withMembersRefs: async (h: RepoHome) => h,
  withMembersSession: (h: RepoHome) => h,
}))

import { usePrivateHome, type PrivateHomeState } from './use-private-home'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const repo = { forge: { core: 'C', collab: 'C', community: 'C', group: 'G' }, repoId: 'R', ownerId: 'alice', name: 'demo', visibility: 'private' } as const
const ADDR = { owner: 'alice', name: 'demo' } as unknown as RepoAddress
const plain = (): RepoHome => ({ repo, branches: [], tags: [] }) as unknown as RepoHome

let host: HTMLDivElement
let root: Root
const seen: PrivateHomeState[] = []

function Probe({ home }: { home: RepoHome }): null {
  const s = usePrivateHome(home, ADDR)
  if (s !== null) seen.push(s)
  return null
}
const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
  }
}
const tipOf = (s: PrivateHomeState | undefined): string | null => {
  const b = s?.home.branches[0]
  return b?.state.state === 'resolved' ? b.state.oid : null
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  seen.length = 0
  state.forgotten.length = 0
  state.chainTip = OLD
  state.sessionTip = null
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe("a private repo's member view after this tab's merge", () => {
  it('shows the new tip once the plain home is re-read with the session kept, never dropping to loading', async () => {
    act(() => root.render(<Probe home={plain()} />))
    await flush()
    expect(tipOf(seen.at(-1))).toBe(OLD)

    // The merge's ref update lands: the chain has the new tip and this tab hears of the write.
    state.chainTip = NEW
    for (const l of state.written) l({ repoId: 'R' })
    expect(state.forgotten).toEqual(['R'])

    // onMerged → reloadHome({ keepSession: true }): a new plain home object.
    seen.length = 0
    act(() => root.render(<Probe home={plain()} />))
    await flush()
    expect(seen.some((s) => s.pending)).toBe(false)
    expect(tipOf(seen.at(-1))).toBe(NEW)
  })

  it('another page of the repo opened after the merge reads the new tip', async () => {
    act(() => root.render(<Probe home={plain()} />))
    await flush()
    state.chainTip = NEW
    for (const l of state.written) l({ repoId: 'R' })
    act(() => root.unmount())

    // The Code tab: a new mount seeds from this tab's warm home, then reads it again.
    root = createRoot(host)
    seen.length = 0
    act(() => root.render(<Probe home={plain()} />))
    await flush()
    expect(tipOf(seen.at(-1))).toBe(NEW)
  })
})
