/**
 * A `?repo=` pin (every in-app link carries one) is resolved by the one-request chrome read when
 * that read finds the pinned repo under the URL's name, and by id otherwise.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const OWNER = 'Amc7FjA3CJLae4stwztokTumqCX8KfDCkA3zNwVVYRZB'
const REPO_ID = 'Hynz8VtPiEBXn7VcMLCLCPgNo4uVK2KKveGn5P4CvinW'
const OTHER_ID = '4baSDfDa9Bn1uMVTMkqyKHTmKx8ChBiXSQhsWEjN8zNd'
const FORGE = { core: 'core', collab: 'collab', community: 'community', group: 'group' }
const docOf = (repoId: string) => ({ repoId, ownerId: OWNER, name: 'thing', displayName: '', description: '', visibility: 'private', defaultBranch: 'trunk', topics: [], forkOf: null, createdAt: 1 })
const repoOf = (repoId: string) => ({ forge: FORGE, repoId, ownerId: OWNER, name: 'thing', visibility: 'private' })

const state = vi.hoisted(() => ({ chromeId: '' as string | null, chrome: 0, byId: 0, chromeFails: false }))
vi.mock('../constants', async (orig) => {
  const real = await orig<typeof import('../constants')>()
  return { ...real, NETWORKS: { ...real.NETWORKS, testnet: { ...real.NETWORKS.testnet, v2: FORGE } } }
})
vi.mock('../repo', async (orig) => {
  const real = await orig<typeof import('../repo')>()
  return {
    ...real,
    resolveOwner: async () => OWNER,
    readRepoChrome: async () => {
      state.chrome++
      if (state.chromeFails) throw new Error('count refused')
      return state.chromeId === null ? null : { repo: repoOf(state.chromeId), doc: docOf(state.chromeId), read: null, starCount: 3, ownerDomains: [] }
    },
    resolveAnyRepo: async (_sdk: unknown, params: { repoId?: string }) => {
      state.byId++
      return params.repoId === REPO_ID ? { repo: repoOf(REPO_ID), doc: docOf(REPO_ID) } : null
    },
    readConfigBundle: async () => ({ config: null, history: [] }),
    readRefs: async () => [],
    readStarCount: async () => 3,
  }
})

const { loadRepoHome } = await import('./repo-view')
const sdk = {} as EvoSDK
const pinned = { network: 'testnet', owner: OWNER, name: 'thing', repoId: REPO_ID } as const

beforeEach(() => {
  state.chrome = state.byId = 0
  state.chromeFails = false
})

describe('loadRepoHome with a ?repo= pin', () => {
  it('takes the chrome read when it found the pinned repo, with no read by id', async () => {
    state.chromeId = REPO_ID
    const home = await loadRepoHome(sdk, pinned)
    expect(home?.repo.repoId).toBe(REPO_ID)
    expect(home?.starCount).toBe(3)
    expect(state).toMatchObject({ chrome: 1, byId: 0 })
  })

  it('resolves by id when the name now names another repo', async () => {
    state.chromeId = OTHER_ID
    const home = await loadRepoHome(sdk, pinned)
    expect(home?.repo.repoId).toBe(REPO_ID)
    expect(state).toMatchObject({ chrome: 1, byId: 1 })
  })

  it('resolves by id when no repo has the name (renamed)', async () => {
    state.chromeId = null
    expect((await loadRepoHome(sdk, pinned))?.repo.repoId).toBe(REPO_ID)
    expect(state.byId).toBe(1)
  })

  it('resolves by id when the chrome read fails; without a pin the failure is the result', async () => {
    state.chromeFails = true
    expect((await loadRepoHome(sdk, pinned))?.repo.repoId).toBe(REPO_ID)
    expect(state.byId).toBe(1)
    await expect(loadRepoHome(sdk, { network: 'testnet', owner: OWNER, name: 'thing' })).rejects.toThrow('count refused')
  })

  it('never answers a pin with another repo', async () => {
    state.chromeId = OTHER_ID
    expect(await loadRepoHome(sdk, { ...pinned, repoId: '11111111111111111111111111111111' })).toBeNull()
  })

  it('without a pin, a name nobody uses resolves to nothing, with no read by id', async () => {
    state.chromeId = null
    expect(await loadRepoHome(sdk, { network: 'testnet', owner: OWNER, name: 'thing' })).toBeNull()
    expect(state.byId).toBe(0)
  })
})
