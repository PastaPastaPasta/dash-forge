import type { EvoSDK } from '@dashevo/evo-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ForgeIds } from '../deployments'
import { DOC, type RepoRef } from './contract'
import { noteRepoDoc, readForkParent, resetForkParents } from './fork-parent'
import type { RepoDoc } from './resolveRepo'

const FORGE = { core: 'CORE', collab: 'COLLAB', community: 'COLLAB', group: 'G' } as unknown as ForgeIds

const doc = (repoId: string, forkOf: string | null, visibility: 'public' | 'private' = 'public'): RepoDoc => ({
  repoId,
  ownerId: `owner-${repoId}`,
  name: repoId.toLowerCase(),
  displayName: '',
  description: '',
  visibility,
  defaultBranch: null,
  topics: [],
  forkOf,
  createdAt: 1,
})

function repoSdk(docs: readonly RepoDoc[]): { sdk: EvoSDK; reads: () => number } {
  const query = vi.fn((q: { documentTypeName: string; where?: readonly (readonly unknown[])[] }): Promise<Map<string, unknown>> => {
    if (q.documentTypeName !== DOC.repo) return Promise.resolve(new Map())
    const id = String((q.where ?? []).find((w) => w[0] === '$id')?.[2])
    const d = docs.find((x) => x.repoId === id)
    if (d === undefined) return Promise.resolve(new Map())
    const raw = { $id: d.repoId, $ownerId: d.ownerId, name: d.name, visibility: d.visibility, ...(d.forkOf ? { forkOf: d.forkOf } : {}) }
    return Promise.resolve(new Map([[id, raw]]))
  })
  return { sdk: { documents: { query } } as unknown as EvoSDK, reads: () => query.mock.calls.length }
}

const fork: RepoRef = { forge: FORGE, repoId: 'FORK', ownerId: 'owner-FORK', name: 'fork', visibility: 'public' }
const parentRef: RepoRef = { forge: FORGE, repoId: 'PARENT', ownerId: 'owner-PARENT', name: 'parent', visibility: 'public' }

describe('readForkParent', () => {
  beforeEach(() => resetForkParents())

  it('reads the fork and its parent when nothing was seen', async () => {
    const { sdk, reads } = repoSdk([doc('FORK', 'PARENT'), doc('PARENT', null)])
    expect(await readForkParent(sdk, fork)).toEqual(parentRef)
    expect(reads()).toBe(2)
  })

  it('reads nothing when the page already read the fork and its public parent', async () => {
    const { sdk, reads } = repoSdk([])
    noteRepoDoc(FORGE, doc('PARENT', null))
    noteRepoDoc(FORGE, doc('FORK', 'PARENT'))
    expect(await readForkParent(sdk, fork)).toEqual(parentRef)
    expect(reads()).toBe(0)
  })

  it('never answers with a parent last seen private', async () => {
    const { sdk, reads } = repoSdk([doc('PARENT', null, 'private')])
    noteRepoDoc(FORGE, doc('PARENT', null))
    noteRepoDoc(FORGE, doc('PARENT', null, 'private'))
    noteRepoDoc(FORGE, doc('FORK', 'PARENT'))
    expect(await readForkParent(sdk, fork)).toBeNull()
    expect(reads()).toBe(1)
  })
})
