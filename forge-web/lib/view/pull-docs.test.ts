/**
 * A PR's documents by its page's address alone, before the repo is known, against a Drive-shaped
 * mock: the same documents as the read by repo, in one composite, and nothing when the address
 * names no such PR.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const FORGE = vi.hoisted(() => ({ core: 'CORE', collab: 'COLLAB', community: 'COMMUNITY', group: 'GROUP' }))
vi.mock('../constants', async (orig) => {
  const real = await orig<typeof import('../constants')>()
  return { ...real, NETWORKS: { ...real.NETWORKS, devnet: { ...real.NETWORKS.devnet, v2: FORGE } } }
})

import { NETWORKS } from '../constants'
import { mockSdk, newSeen, type Doc, type Seen, type Store } from '../repo/drive-mock'
import { setPlatformVersion } from '../sdk'
import { clearDpnsCache } from './dpns'
import { readPullDocs, readPullDocsAt, type PullDocs } from './pull-docs'

const OWNER = 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr'
const AUTHOR = '7Ej2YTftCL23mVwvhviak8ZJMmpqcsVj7CU5KPxzyy4h'
const REPO = 'C8XSf6R4shR1kqFKUZQnuaEZ5DkW7uoe9qtQYZpS5SRd'
const OTHER = 'Ehyw8VygZh5LjjYHUbKqgyJamgetiVPLFnJewrfmgQUs'
const PR = 'BTJPjCLCnRaJQkqakpcdLYFsaHgFf5XSEBNxFCyYBteH'

const row = ($id: string, at: number, fields: Doc): Doc => ({ $id, $ownerId: AUTHOR, $createdAt: at, repoId: REPO, ...fields })
const store = (): Store => ({
  [NETWORKS.devnet.dpnsContractId]: { domain: [{ $id: 'd', $ownerId: OWNER, $createdAt: 1, label: 'alice', normalizedLabel: 'a11ce', normalizedParentDomainName: 'dash', records: { identity: OWNER } }] },
  CORE: {
    repo: [
      { $id: OTHER, $ownerId: OWNER, $createdAt: 1, name: 'another', visibility: 'public' },
      { $id: REPO, $ownerId: OWNER, $createdAt: 1, name: 'demo', visibility: 'private' },
    ],
    maintainer: [row('m', 2, { memberId: OWNER })],
    writer: [],
    label: [row('l1', 3, { name: 'bug' }), row('l2', 3, { name: 'odd', repoId: OTHER })],
  },
  COLLAB: {
    patch: [row('p2', 9, { number: 2 }), row(PR, 10, { number: 4 })],
    comment: [row('c1', 20, { targetId: PR }), row('c2', 21, { targetId: 'p2' })],
    review: [row('r1', 22, { patchId: PR })],
    transition: [row('t1', 23, { targetId: PR })],
  },
  COMMUNITY: { event: [row('e1', 24, { targetId: PR })], authorEvent: [], policy: [row('y1', 4, {})] },
})
let seen: Seen
beforeAll(() => setPlatformVersion(14))
beforeEach(() => {
  seen = newSeen()
  clearDpnsCache()
})
const read = (addr: { owner: string; name: string; repoId?: string }, number = 4): Promise<PullDocs | null> => readPullDocsAt(mockSdk(store(), seen), 'devnet', addr, number)
const sameButMembers = (docs: PullDocs | null): unknown => ({ ...docs, members: null })

describe('readPullDocsAt', () => {
  it("reads what the read by repo does, by the owner's name or id, in one composite and the labels", async () => {
    const byRepo = sameButMembers(await readPullDocs(mockSdk(store(), newSeen()), { forge: FORGE, repoId: REPO }, 4))
    expect(byRepo).toMatchObject({ repoId: REPO, number: 4, patch: { $id: PR }, comments: [{ $id: 'c1' }], events: [{ $id: 'e1' }], reviews: [{ $id: 'r1' }], transitions: [{ $id: 't1' }], labels: [{ $id: 'l1' }], policies: [{ $id: 'y1' }] })
    for (const owner of ['alice', 'Alice.dash', OWNER]) {
      seen = newSeen()
      clearDpnsCache()
      expect(await read({ owner, name: 'demo' })).toEqual(byRepo)
      expect(seen.composites).toHaveLength(1)
      expect(seen.composites[0]!.subQueries.length).toBeLessThanOrEqual(10)
      expect(seen.queries.filter((q) => q.documentTypeName !== 'domain').map((q) => q.documentTypeName)).toEqual(['label'])
    }
  })

  it('goes straight to a pinned repo', async () => {
    expect(await read({ owner: 'whoever', name: 'renamed', repoId: REPO })).toMatchObject({ repoId: REPO, patch: { $id: PR } })
    expect(await read({ owner: 'alice', name: 'demo', repoId: 'not an id' })).toBeNull()
  })

  it('finds nothing for a number, repo or name that is not there', async () => {
    expect(await read({ owner: 'alice', name: 'demo' }, 3)).toBeNull()
    expect(await read({ owner: 'alice', name: 'demo' }, 5)).toBeNull()
    expect(await read({ owner: 'alice', name: 'dem' })).toBeNull()
    expect(await read({ owner: 'nobody', name: 'demo' })).toBeNull()
  })
})
