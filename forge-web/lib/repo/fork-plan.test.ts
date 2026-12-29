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
  wrote: [] as string[],
  gate: null as Promise<void> | null,
}))
vi.mock('./writes', async (orig) => ({ ...(await orig<object>()), createRepo: vi.fn(async () => ({ repoId: 'F'.repeat(44), name: 'proj' })) }))
vi.mock('../sdk', async (orig) => ({ ...(await orig<object>()), queryDocumentsWithProof: vi.fn(async () => ({ documents: [] })) }))
vi.mock('./packs', async (orig) => ({ ...(await orig<object>()), readRepoPackManifests: vi.fn(async (_: unknown, r: { repoId: string }) => s.packs[r.repoId] ?? []) }))
vi.mock('./refs', async (orig) => ({ ...(await orig<object>()), readRefs: vi.fn(async (_: unknown, r: { repoId: string }) => s.refs[r.repoId] ?? []) }))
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
  s.wrote = []
  s.gate = null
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
    expect(plan).toMatchObject({ created: false, forkRefs: [] })
    expect(planned(plan)).toEqual([hash(1), hash(2), hash(3), 'refs/heads/dev', 'refs/heads/main', 'refs/tags/v1'])
    expect(await written()).toEqual(planned(plan))
  })

  it('plans only what a part-written fork lacks, which is what the next run writes', async () => {
    s.packs[FORK] = [pack(1, ME), pack(2, 'S'.repeat(44))]
    s.refs[FORK] = [ref('refs/heads/dev')]
    const plan = await planFork(sdk, parent, fork)
    expect(plan).toMatchObject({ created: false, forkRefs: ['refs/heads/dev'] })
    expect(plan.parentRefs.map((r) => r.refName)).toHaveLength(3)
    // A pack someone else recorded is not the owner's own record.
    expect(planned(plan)).toEqual([hash(2), hash(3), 'refs/heads/main', 'refs/tags/v1'])
    expect(await written()).toEqual(planned(plan))
    s.config = { defaultBranch: 'main' }
    expect((await planFork(sdk, parent, fork)).created).toBe(true)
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

  it('has nothing to tell when no run is going', async () => {
    fakeLocks()
    const seen = vi.fn()
    watchForkRun(fork, seen)
    await new Promise((r) => setTimeout(r, 10))
    expect(seen).not.toHaveBeenCalled()
  })
})
