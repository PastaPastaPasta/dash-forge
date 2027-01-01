// @vitest-environment jsdom
/**
 * What the fork dialog lists and prices (`planFork`) is what a run then writes (`forkRepoV2`), for
 * a new fork and for one that stopped part-way; and one fork has one run at a time.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const PARENT = 'P'.repeat(44)
const FORK = 'F'.repeat(44)
const ME = 'M'.repeat(44)
const OWNER = 'O'.repeat(44)
const s = vi.hoisted(() => ({
  packs: {} as Record<string, unknown[]>,
  refs: {} as Record<string, unknown[]>,
  config: null as unknown,
  maintainer: null as unknown,
  wrote: [] as string[],
  gate: null as Promise<void> | null,
  resumes: false,
}))
vi.mock('./writes', async (orig) => ({ ...(await orig<object>()), createRepo: vi.fn(async () => ({ repoId: 'F'.repeat(44), name: 'proj' })), findMembership: async () => s.maintainer }))
vi.mock('../sdk', async (orig) => ({ ...(await orig<object>()), queryDocumentsWithProof: vi.fn(async () => ({ documents: s.resumes ? [{ $id: 'F'.repeat(44), $ownerId: 'M'.repeat(44), name: 'proj', forkOf: 'P'.repeat(44) }] : [] })) }))
vi.mock('./packs', async (orig) => ({ ...(await orig<object>()), readRepoPackManifests: vi.fn(async (_: unknown, r: { repoId: string }) => s.packs[r.repoId] ?? []) }))
vi.mock('./refs', async (orig) => ({ ...(await orig<object>()), resolveRefByHash: vi.fn(async () => null), readRefs: vi.fn(async (_: unknown, r: { repoId: string }) => s.refs[r.repoId] ?? []) }))
vi.mock('./config', async (orig) => ({ ...(await orig<object>()), readConfigBundle: vi.fn(async () => ({ config: s.config })) }))
vi.mock('./push', async (orig) => ({
  ...(await orig<object>()),
  writePackManifest: vi.fn(async (_s: unknown, _a: unknown, _r: unknown, m: { packHash: string }) => {
    await s.gate
    s.wrote.push(m.packHash)
  }),
  writeRefUpdate: vi.fn(async (_s: unknown, _a: unknown, _r: unknown, i: { refName: string }) => void s.wrote.push(i.refName)),
}))

import type { EvoSDK } from '@dashevo/evo-sdk'
import type { WriteAuth } from '../sdk'
import type { RepoRef } from './contract'
import { forkRepoV2, planFork, watchForkRun } from './fork'

const repo = (repoId: string, ownerId: string): RepoRef => ({ forge: { core: 'C' }, repoId, ownerId, name: 'proj', visibility: 'public' }) as unknown as RepoRef
const parent = repo(PARENT, OWNER)
const fork = repo(FORK, ME)
const auth = { identityId: ME } as unknown as WriteAuth
const sdk = {} as EvoSDK
const hash = (n: number): string => n.toString(16).padStart(2, '0').repeat(32)
const pack = (n: number, uploader: string) => ({
  manifestId: `m${n}`, uploader, ownerRole: 'maintainer', createdAt: n, packHash: hash(n), kind: 0, sizeBytes: 10, objectCount: 3, storage: 1, uris: [`https://x.example/${n}`], supersedes: [],
})
const ref = (refName: string) => ({ refName, state: { state: 'resolved', oid: 'aa', author: 'a', createdAt: 1 } })

const locks = Object.getOwnPropertyDescriptor(navigator, 'locks')
beforeEach(() => {
  s.packs = { [PARENT]: [pack(1, OWNER), pack(2, OWNER), pack(3, OWNER)] }
  s.refs = { [PARENT]: ['refs/heads/main', 'refs/heads/dev', 'refs/tags/v1', 'refs/mirror/pull/7/head'].map(ref) }
  s.config = null
  s.maintainer = null
  s.wrote = []
  s.gate = null
  s.resumes = false
})
afterEach(() => {
  if (locks) Object.defineProperty(navigator, 'locks', locks)
  else delete (navigator as { locks?: unknown }).locks
})

const written = async (): Promise<string[]> => {
  await forkRepoV2(sdk, auth, parent, { name: 'proj', defaultBranch: 'main' })
  return [...s.wrote].sort()
}
const planned = (p: Awaited<ReturnType<typeof planFork>>): string[] => [...p.manifests.map((m) => m.packHash), ...p.refs.map((r) => r.refName)].sort()

describe('planFork', () => {
  it('plans a new fork whole', async () => {
    const plan = await planFork(sdk, parent)
    expect(plan).toMatchObject({ setup: ['repo', 'maintainer', 'config'], forkRefs: [] })
    expect(planned(plan)).toEqual([hash(1), hash(2), hash(3), 'refs/heads/dev', 'refs/heads/main', 'refs/tags/v1'])
    expect(await written()).toEqual(planned(plan))
  })

  it('plans only what a part-written fork lacks, which is what the next run writes', async () => {
    s.packs[FORK] = [pack(1, ME), pack(2, 'S'.repeat(44))]
    s.refs[FORK] = [ref('refs/heads/dev')]
    const plan = await planFork(sdk, parent, fork)
    expect(plan).toMatchObject({ setup: ['maintainer', 'config'], forkRefs: ['refs/heads/dev'] })
    expect(plan.parentRefs.map((r) => r.refName)).toHaveLength(3)
    // A pack someone else recorded is not the owner's own record.
    expect(planned(plan)).toEqual([hash(2), hash(3), 'refs/heads/main', 'refs/tags/v1'])
    expect(await written()).toEqual(planned(plan))
    s.maintainer = {}
    expect((await planFork(sdk, parent, fork)).setup).toEqual(['config'])
    s.config = { defaultBranch: 'main' }
    expect((await planFork(sdk, parent, fork)).setup).toEqual([])
  })
})

describe('a run that cannot see everything it was to copy', () => {
  const expected = { packs: [hash(1), hash(2), hash(3)], refs: ['refs/heads/main'] }
  const run = (extra: object = {}) => forkRepoV2(sdk, auth, parent, { name: 'proj', defaultBranch: 'main', defaultBranchOnly: true, expected, ...extra })
  const settled = async (p: Promise<unknown>): Promise<unknown> => {
    const out = p.then(() => 'done', (e: unknown) => e)
    await vi.advanceTimersByTimeAsync(20_000)
    return out
  }
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('waits for a pack a node behind does not list, then finishes', async () => {
    const whole = s.packs[PARENT]!
    s.packs[PARENT] = whole.slice(0, 2)
    setTimeout(() => (s.packs[PARENT] = whole), 2_000)
    expect(await settled(run())).toBe('done')
    expect(s.wrote).toEqual([hash(1), hash(2), hash(3), 'refs/heads/main'])
  })

  it('never says it is done, nor writes the default branch, without one of its packs', async () => {
    s.packs[PARENT] = s.packs[PARENT]!.slice(0, 2)
    expect(String(await settled(run()))).toMatch(/isn't finished: Platform isn't showing all of proj's code right now\. Wait a minute/)
    expect(s.wrote).toEqual([])
  })

  it('never says it is done without the branch it was to copy', async () => {
    s.refs[PARENT] = [ref('refs/heads/dev')]
    expect(String(await settled(run()))).toMatch(/isn't showing proj's main branch right now/)
    expect(s.wrote).toEqual([hash(1), hash(2), hash(3)])
  })

  it('a fork made with another default branch is finished with that one', async () => {
    s.refs[PARENT]!.push(ref('refs/heads/old'))
    s.config = { defaultBranch: 'old' }
    s.resumes = true
    expect((await planFork(sdk, parent, fork)).defaultBranch).toBe('old')
    expect(await settled(run({ expected: { packs: [], refs: ['refs/heads/old'] } }))).toBe('done')
    expect(s.wrote.at(-1)).toBe('refs/heads/old')
    expect(s.wrote).not.toContain('refs/heads/main')
  })

  it('never copies another branch than the one agreed to', async () => {
    s.refs[PARENT]!.push(ref('refs/heads/old'))
    s.config = { defaultBranch: 'old' }
    s.resumes = true
    expect(String(await settled(run()))).toMatch(/isn't finished: proj's branches changed since this was planned/)
    expect(s.wrote.filter((w) => w.startsWith('refs/'))).toEqual([])
  })

  it('an empty parent still makes an empty fork', async () => {
    s.packs[PARENT] = []
    s.refs[PARENT] = []
    expect(await settled(run({ expected: { packs: [], refs: [] } }))).toBe('done')
  })
})

/** A one-lock stand-in for the Web Locks API, which jsdom lacks. */
function fakeLocks(): void {
  let held: { name: string; ended: Promise<void> } | null = null
  const request = async (name: string, options: { ifAvailable?: boolean }, run: (l: unknown) => unknown): Promise<unknown> => {
    if (held !== null && options.ifAvailable) return run(null)
    if (held !== null) await held.ended
    let end = (): void => undefined
    held = { name, ended: new Promise<void>((r) => (end = r)) }
    try {
      return await run({ name })
    } finally {
      held = null
      end()
    }
  }
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request, query: async () => ({ held: held === null ? [] : [held] }) } })
}

describe('one run per fork', () => {
  it('refuses a second run while one is going, and tells a page when it ends', async () => {
    fakeLocks()
    let go = (): void => undefined
    s.gate = new Promise<void>((r) => (go = r))
    const first = forkRepoV2(sdk, auth, parent, { name: 'proj', defaultBranch: 'main' })
    await expect(forkRepoV2(sdk, auth, parent, { name: 'Proj', defaultBranch: 'main' })).rejects.toThrow(/still being copied in another tab/)
    const seen: boolean[] = []
    watchForkRun(fork, (on) => seen.push(on))
    await vi.waitFor(() => expect(seen).toEqual([true]))
    go()
    await first
    await vi.waitFor(() => expect(seen).toEqual([true, false]))
    expect(s.wrote).toHaveLength(6)
  })

  it('tells of a run that starts while the page is open, and nothing once the page is gone', async () => {
    vi.useFakeTimers()
    try {
      fakeLocks()
      const seen: boolean[] = []
      const stop = watchForkRun(fork, (on) => seen.push(on))
      await vi.advanceTimersByTimeAsync(10)
      let go = (): void => undefined
      s.gate = new Promise<void>((r) => (go = r))
      const run = forkRepoV2(sdk, auth, parent, { name: 'proj', defaultBranch: 'main' })
      await vi.advanceTimersByTimeAsync(6_000)
      expect(seen).toEqual([true])
      go()
      await run
      await vi.advanceTimersByTimeAsync(10)
      expect(seen).toEqual([true, false])
      stop()
      const again = forkRepoV2(sdk, auth, parent, { name: 'proj', defaultBranch: 'main' })
      await vi.advanceTimersByTimeAsync(12_000)
      await again
      expect(seen).toEqual([true, false])
    } finally {
      vi.useRealTimers()
    }
  })

  it('has nothing to tell when no run is going', async () => {
    fakeLocks()
    const seen = vi.fn()
    watchForkRun(fork, seen)
    await new Promise((r) => setTimeout(r, 10))
    expect(seen).not.toHaveBeenCalled()
  })
})
