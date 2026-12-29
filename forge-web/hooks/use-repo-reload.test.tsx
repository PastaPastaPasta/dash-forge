// @vitest-environment jsdom
/**
 * The re-read after a browser merge (DESIGN §13 3C open item: the merge box's "Published." line
 * disappeared once the page re-read). The PR page re-reads the repo home after a merge (L-09);
 * a plain reload also drops a member's members-key session, so while the new one is read the
 * home has no members key, the page's reads are re-keyed (`contentKey`) and the PR page mounts
 * again: the merge box, its steps and its result line are gone, and the merged PR offers no box.
 * A merge changes no members or keys: its reload keeps the session, and the page keeps its key.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepoHome } from '@/lib/view'
import type { RepoAddress } from '@/hooks/use-query-param'

const state = vi.hoisted(() => ({
  homes: 0,
  fails: false,
  /** A read answers "no such repo". */
  missing: false,
  /** How long a read takes (ms), on the clock the cache goes by. */
  takes: 0,
  unreachable: false,
  visibility: 'public',
  /** Reading a private repo through its session fails. */
  privateFails: false,
  /** How many more reads of the viewer's encryption key answer. */
  opsLeft: Infinity,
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
vi.mock('@/lib/auth/encryption-key', () => ({ encryptionOps: async () => {
  if (state.opsLeft-- <= 0) throw new Error('key read timed out')
  return {}
} }))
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
  // Opens a session as `loadPrivateSessionCached` does, and keeps it once `read` is in.
  renewPrivateSession: async (_sdk: unknown, repo: { repoId: string }, _network: string, reader: string, _ops: unknown, read: (s: unknown) => Promise<unknown>) => {
    const s = { id: `lane${++state.read}`, closed: false, resolution: { keys: new Map([[0, {}]]) } }
    const out = await read(s)
    state.sessions.set(`${repo.repoId}:${reader}`, s)
    return out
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
  membersAccessOf: async (o: { session: (ops: unknown) => Promise<unknown> }) => ({ access: 'member', session: await o.session({}) }),
}))
vi.mock('@/lib/repo/converted', () => ({ knownConversion: () => undefined }))
vi.mock('@/lib/repo/letter-session', () => ({ letterSessionFor: async () => null }))
vi.mock('@/lib/repo/source', () => ({ contractOf: () => 'C', repoSource: () => ({ repoQuery: () => ({}) }) }))
vi.mock('@/lib/sdk', () => ({ queryDocuments: async () => [], evoSdkService: { getStatus: () => ({ phase: state.unreachable ? 'error' : 'ready' }) }, isUnreachableError: () => state.unreachable }))
vi.mock('@/lib/view', () => ({
  // Every read is a new home object, as a real re-read is.
  loadRepoHome: async () => {
    state.homes++
    if (state.takes > 0) {
      await Promise.resolve()
      const now = Date.now() + state.takes
      vi.spyOn(Date, 'now').mockReturnValue(now)
    }
    if (state.fails) throw new Error('read timed out')
    if (state.missing) return null
    return { repo: { repoId: 'R', name: 'demo', visibility: state.visibility, forge: {} }, branches: [], tags: [] }
  },
  invalidateBrowseContext: (key: string) => void state.invalidated.push(key),
  isPublicRef: () => true,
  loadBrowseContextCached: async () => null,
  loadPrivateHome: async (_sdk: unknown, h: RepoHome, session: unknown) => {
    if (state.privateFails) throw new Error('session read timed out')
    return { ...h, private: { access: 'member', session } }
  },
  withLetterReader: (h: unknown) => h,
  withMembersRefs: async (_sdk: unknown, h: unknown) => h,
  withMembersSession: (home: RepoHome, session: unknown, access: string) => ({ ...home, repo: { ...home.repo, lane: session }, lane: { access, session } }),
}))
vi.mock('@/lib/view/own-ref-moves', () => ({ awaitingOwnRefMoves: () => false, forgetOwnRefMoves: () => undefined, showsOwnRefMoves: () => true }))
vi.mock('@/lib/view/retry', () => ({ retryUntil: (load: () => Promise<unknown>) => load(), retryWhileMissing: (load: () => Promise<unknown>) => load() }))
vi.mock('@/lib/view/private-nav', () => ({ forgetPrivateNav: () => undefined, sealRepoUrls: () => undefined, sealMembersRefs: () => undefined }))

import { refreshPrivateHome, usePrivateHome } from './use-private-home'
import { useRepoHome, type ReloadHome } from './use-repo'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ADDR = { owner: 'alice', name: 'demo', repoId: '' } as unknown as RepoAddress

let host: HTMLDivElement
let root: Root
/** The members key each rendered home was read with ('' for none): the page's reads key by it. */
let keys: string[] = []
let reload: ReloadHome = async () => true
/** What the page last showed: its error, or the repo it renders. */
let shows = ''
/** What a private repo's page last showed, and everything it showed on the way. */
let member: string[] = []

/** What the scaffold does: the plain home, then the viewer's home over it. */
function Page(): null {
  const home = useRepoHome(ADDR)
  const priv = usePrivateHome(home.data ?? null, ADDR)
  reload = (options) => home.reload({ ...options, prepare: async (next) => priv?.renew(next) })
  shows = home.error ?? home.data?.repo.repoId ?? ''
  if (priv !== null) member.push(priv.error ?? (priv.pending ? 'checking' : priv.home.private?.access === 'member' ? priv.home.private.session.id : 'sealed'))
  if (priv !== null && !priv.pending) keys.push(priv.home.repo.lane?.id ?? '')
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
  state.invalidated = []
  state.fails = false
  state.missing = false
  state.takes = 0
  state.unreachable = false
  state.visibility = 'public'
  state.privateFails = false
  state.opsLeft = Infinity
  keys = []
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

async function memberPage(): Promise<string> {
  act(() => root.render(<Page />))
  await flush()
  const lane = keys.at(-1) as string
  expect(lane).toMatch(/^lane/)
  keys = []
  return lane
}

describe("a member's page re-read after a merge", () => {
  it('keeps the members-key session: every render reads with the same key, so the page is not mounted again', async () => {
    const lane = await memberPage()
    const before = state.homes
    act(() => void reload({ keepSession: true }))
    await flush()
    // the home was read again and its browse context dropped
    expect(state.homes).toBeGreaterThan(before)
    expect(state.invalidated).toContain('R')
    expect(keys.length).toBeGreaterThan(0)
    expect(new Set(keys)).toEqual(new Set([lane]))
  })

  it('a plain reload (a write that may change members or keys) reads a new session, the page re-keyed meanwhile', async () => {
    const lane = await memberPage()
    act(() => void reload())
    await flush()
    // without a members key while the new session is read (''), then the new one
    expect(keys).toContain('')
    expect(keys.at(-1)).not.toBe(lane)
    expect(keys.at(-1)).toMatch(/^lane/)
  })
})

describe('a quiet re-read (the first push arrived)', () => {
  it('keeps the page when the read fails, says so, and shows the new home once one is in', async () => {
    await memberPage()
    state.fails = true
    let read: Promise<boolean> = Promise.resolve(true)
    act(() => void (read = reload({ quiet: true })))
    await flush()
    expect(await read).toBe(false)
    expect(shows).toBe('R')
    // The home read before is still what the next page of this repo takes.
    const before = state.homes
    act(() => root.unmount())
    root = createRoot(host)
    act(() => root.render(<Page />))
    await flush()
    expect(shows).toBe('R')
    expect(state.homes).toBe(before)
    state.fails = false
    act(() => void (read = reload({ quiet: true })))
    await flush()
    expect(await read).toBe(true)
    expect(state.homes).toBe(before + 1)
    expect(shows).toBe('R')
  })

  it('takes a slow read as it is, without a second one', async () => {
    await memberPage()
    const before = state.homes
    state.takes = 45_000
    let read: Promise<boolean> = Promise.resolve(false)
    act(() => void (read = reload({ quiet: true })))
    await flush()
    expect(await read).toBe(true)
    expect(state.homes).toBe(before + 1)
  })

  it('a re-read that finds no repo is not kept over the one shown', async () => {
    await memberPage()
    state.missing = true
    let read: Promise<boolean> = Promise.resolve(true)
    act(() => void (read = reload({ quiet: true })))
    await flush()
    expect(await read).toBe(false)
    expect(shows).toBe('R')
    // An outage then falls back to the last home this tab read.
    state.fails = state.unreachable = true
    act(() => void reload())
    await flush()
    expect(shows).toBe('R')
  })

  it('a press of Retry still shows the error', async () => {
    await memberPage()
    state.fails = true
    act(() => void reload())
    await flush()
    expect(shows).toBe('read timed out')
  })

  // Last: the private home stays in this file's module caches.
  it('keeps a private repo’s page and its session until the new home is in', async () => {
    state.visibility = 'private'
    act(() => root.render(<Page />))
    await flush()
    const first = member.at(-1)!
    expect(first).toMatch(/^lane/)
    let read: Promise<boolean> = Promise.resolve(true)
    for (const fails of [true, true, false]) {
      state.privateFails = fails
      member = []
      act(() => void (read = reload({ quiet: true })))
      await flush()
      expect(await read).toBe(!fails)
      if (fails) expect(new Set(member)).toEqual(new Set())
      else expect([member[0], member.at(-1) === first]).toEqual([first, false])
      expect(member).not.toContain('checking')
    }
    // Nothing is read again once the new home is in, so nothing can fail then.
    state.opsLeft = 1
    act(() => void (read = reload({ quiet: true })))
    await flush()
    expect(await read).toBe(true)
    expect(member.at(-1)).toMatch(/^lane/)
    state.opsLeft = Infinity
    // A member change then opens the repo afresh.
    const renewed = member.at(-1)
    act(() => refreshPrivateHome({ repoId: 'R' } as RepoHome['repo']))
    await flush()
    expect(member.at(-1)).toMatch(/^lane/)
    expect(member.at(-1)).not.toBe(renewed)
    // A reload that comes in between is the one shown.
    act(() => {
      void (read = reload({ quiet: true }))
      void reload()
    })
    await flush()
    expect(await read).toBe(false)
    // Leaving meanwhile: the next visit reads for itself, and shows its failure.
    act(() => void (read = reload({ quiet: true })))
    act(() => root.unmount())
    await flush()
    expect(await read).toBe(true)
    state.privateFails = true
    root = createRoot(host)
    act(() => root.render(<Page />))
    await flush()
    expect(member.at(-1)).toBe('session read timed out')
  })
})
