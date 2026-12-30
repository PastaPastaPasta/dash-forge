// @vitest-environment jsdom
/** A repeat visit reads the repo under the owner its name last resolved to, while the name is asked again. */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ALICE = 'Amc7FjA3CJLae4stwztokTumqCX8KfDCkA3zNwVVYRZB'
const BUYER = 'AyvEsSQfK5qBotCsi2gZpePa7DcniqWzZ281TaNsJGv7'
const FORGE = { core: 'core', collab: 'collab', community: 'community', group: 'group' }
const state = vi.hoisted(() => ({ owner: '' as string | null, answer: null as ((id: string | null) => void) | null, reads: [] as string[], led: null as string | null }))
const chromeOf = (ownerId: string, name: string): object => ({
  repo: { forge: FORGE, repoId: `repo-of-${ownerId}`, ownerId, name, visibility: 'private' },
  doc: { repoId: `repo-of-${ownerId}`, ownerId, name, displayName: '', description: '', visibility: 'private', defaultBranch: 'main', topics: [], forkOf: null, createdAt: 1 },
  read: null, starCount: 0, ownerDomains: [],
})
vi.mock('../constants', async (orig) => {
  const real = await orig<typeof import('../constants')>()
  return { ...real, NETWORKS: { ...real.NETWORKS, testnet: { ...real.NETWORKS.testnet, v2: FORGE } } }
})
vi.mock('../repo', async (orig) => ({
  ...(await orig<typeof import('../repo')>()),
  resolveOwner: () => new Promise((r) => void (state.answer = r)),
  readRepoChrome: async (_sdk: unknown, _forge: unknown, ownerId: string, name: string) => {
    state.reads.push(ownerId)
    return chromeOf(ownerId, name)
  },
  readRepoChromeByLabel: async (_sdk: unknown, _forge: unknown, _label: string, name: string) => (state.led === null ? null : chromeOf(state.led, name)),
  readConfigBundle: async () => ({ config: null, history: [] }),
  readRefs: async () => [],
  readStarCount: async () => 0,
}))
const { loadRepoHome } = await import('./repo-view')

const visit = async (resolvesTo: string | null): Promise<{ owner: string | undefined; before: string[]; all: string[] }> => {
  state.reads = []
  const home = loadRepoHome({} as EvoSDK, { network: 'testnet', owner: 'Alice', name: 'thing' })
  await new Promise((r) => setTimeout(r, 0))
  const before = [...state.reads]
  state.answer!(resolvesTo)
  return { owner: (await home)?.repo.ownerId, before, all: [...state.reads] }
}
beforeEach(() => {
  localStorage.clear()
  state.led = null
})

describe('loadRepoHome on a first visit by name', () => {
  it('uses the repo its name led to, with no read of its own', async () => {
    state.led = ALICE
    expect(await visit(ALICE)).toEqual({ owner: ALICE, before: [], all: [] })
  })

  it('reads the repo itself when the name resolves to someone else', async () => {
    state.led = BUYER
    expect(await visit(ALICE)).toEqual({ owner: ALICE, before: [], all: [ALICE] })
  })
})

describe('loadRepoHome under a remembered owner', () => {
  it('waits for the name on a first visit, and reads ahead of it, once, on the next', async () => {
    expect(await visit(ALICE)).toEqual({ owner: ALICE, before: [], all: [ALICE] })
    expect(await visit(ALICE)).toEqual({ owner: ALICE, before: [ALICE], all: [ALICE] })
  })

  it("never shows the old owner's repo once the name names someone else", async () => {
    await visit(ALICE)
    expect(await visit(BUYER)).toEqual({ owner: BUYER, before: [ALICE], all: [ALICE, BUYER] })
    expect((await visit(BUYER)).before).toEqual([BUYER])
  })

  it('is not found when the name names no one any more', async () => {
    await visit(ALICE)
    expect((await visit(null)).owner).toBeUndefined()
    expect((await visit(ALICE)).before).toEqual([])
  })
})
