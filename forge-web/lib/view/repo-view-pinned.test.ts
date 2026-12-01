/**
 * A `?repo=` pin (every in-app link carries one) is resolved by the one-request chrome read keyed
 * by the pinned id, whatever the repo is called now; an address without a pin, by its name.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const OWNER = 'Amc7FjA3CJLae4stwztokTumqCX8KfDCkA3zNwVVYRZB'
const REPO_ID = 'Hynz8VtPiEBXn7VcMLCLCPgNo4uVK2KKveGn5P4CvinW'
const FORGE = { core: 'core', collab: 'collab', community: 'community', group: 'group' }
const docOf = (repoId: string, name = 'thing') => ({ repoId, ownerId: OWNER, name, displayName: '', description: '', visibility: 'private', defaultBranch: 'trunk', topics: [], forkOf: null, createdAt: 1 })
const repoOf = (repoId: string, name = 'thing') => ({ forge: FORGE, repoId, ownerId: OWNER, name, visibility: 'private' })
const chromeOf = (repoId: string, name = 'thing') => ({ repo: repoOf(repoId, name), doc: docOf(repoId, name), read: null, starCount: 3, ownerDomains: [] })

const state = vi.hoisted(() => ({ byName: 0, byIdChrome: 0, byId: 0, idFails: false, nameFails: false, currentName: 'thing' as string | null }))
vi.mock('../constants', async (orig) => {
  const real = await orig<typeof import('../constants')>()
  return { ...real, NETWORKS: { ...real.NETWORKS, testnet: { ...real.NETWORKS.testnet, v2: FORGE } } }
})
vi.mock('../repo', async (orig) => {
  const real = await orig<typeof import('../repo')>()
  return {
    ...real,
    resolveOwner: async () => OWNER,
    readRepoChrome: async (_sdk: unknown, _forge: unknown, _owner: string, name: string) => {
      state.byName++
      if (state.nameFails) throw new Error('count refused')
      return state.currentName === name ? chromeOf(REPO_ID, name) : null
    },
    readRepoChromeById: async (_sdk: unknown, _forge: unknown, owner: string, repoId: string) => {
      state.byIdChrome++
      if (state.idFails) throw new Error('count refused')
      return owner === OWNER && repoId === REPO_ID && state.currentName !== null ? chromeOf(REPO_ID, state.currentName) : null
    },
    resolveAnyRepo: async (_sdk: unknown, params: { repoId?: string }) => {
      state.byId++
      return params.repoId === REPO_ID && state.currentName !== null ? { repo: repoOf(REPO_ID, state.currentName), doc: docOf(REPO_ID, state.currentName) } : null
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
  state.byName = state.byIdChrome = state.byId = 0
  state.idFails = state.nameFails = false
  state.currentName = 'thing'
})

describe('loadRepoHome with a ?repo= pin', () => {
  it('reads the pinned repo by id in one chrome read, and nothing by name', async () => {
    const home = await loadRepoHome(sdk, pinned)
    expect(home?.repo.repoId).toBe(REPO_ID)
    expect(home?.starCount).toBe(3)
    expect(state).toMatchObject({ byIdChrome: 1, byName: 0, byId: 0 })
  })

  it('a link to a repo since renamed resolves in that same one read, under its new name', async () => {
    state.currentName = 'renamed'
    const home = await loadRepoHome(sdk, pinned)
    expect(home?.repo.repoId).toBe(REPO_ID)
    expect(home?.repo.name).toBe('renamed')
    expect(state).toMatchObject({ byIdChrome: 1, byName: 0, byId: 0 })
  })

  it('reads by id the plain way when the chrome read fails; without a pin the failure is the result', async () => {
    state.idFails = true
    expect((await loadRepoHome(sdk, pinned))?.repo.repoId).toBe(REPO_ID)
    expect(state.byId).toBe(1)
    state.nameFails = true
    await expect(loadRepoHome(sdk, { network: 'testnet', owner: OWNER, name: 'thing' })).rejects.toThrow('count refused')
  })

  it('a pin no repo has (or another owner’s) resolves to nothing, never to the repo the name names', async () => {
    expect(await loadRepoHome(sdk, { ...pinned, repoId: '11111111111111111111111111111111' })).toBeNull()
    expect(state).toMatchObject({ byName: 0, byId: 0 })
  })

  it('without a pin, the name is read; a name nobody uses resolves to nothing, with no read by id', async () => {
    expect((await loadRepoHome(sdk, { network: 'testnet', owner: OWNER, name: 'thing' }))?.repo.repoId).toBe(REPO_ID)
    state.currentName = null
    expect(await loadRepoHome(sdk, { network: 'testnet', owner: OWNER, name: 'thing' })).toBeNull()
    expect(state).toMatchObject({ byName: 2, byIdChrome: 0, byId: 0 })
  })
})
