/** The first-push read against the Drive-shaped mock: either ref update type counts, another repo's never does. */

import { describe, expect, it } from 'vitest'

import type { ForgeIds } from '../deployments'
import type { RepoRef } from './contract'
import { mockSdk, newSeen, type Doc } from './drive-mock'
import { hasAnyPush } from './first-push'

const FORGE: ForgeIds = { core: 'CORE', collab: 'COLLAB', community: 'COMMUNITY', group: 'GROUP' }
const REPO = 'C8XSf6R4shR1kqFKUZQnuaEZ5DkW7uoe9qtQYZpS5SRd'
const OTHER = 'CJao2MVHL4x3f2Ko2xTUibnZ8G1t9exTPtvJnCbHAgDH'
const repo: RepoRef = { forge: FORGE, repoId: REPO, ownerId: 'owner', name: 'demo', visibility: 'public' }
const row = (repoId: string): Doc => ({ $id: `u-${repoId}`, $ownerId: 'owner', $createdAt: 1, repoId, refName: 'refs/heads/main', refNameHash: 'aa' })

describe('hasAnyPush', () => {
  it('sees a push to a plain or a protected ref, and only this repo’s', async () => {
    expect(await hasAnyPush(mockSdk({}, newSeen()), repo)).toBe(false)
    expect(await hasAnyPush(mockSdk({ CORE: { refUpdate: [row(OTHER)], protectedRefUpdate: [row(OTHER)] } }, newSeen()), repo)).toBe(false)
    expect(await hasAnyPush(mockSdk({ CORE: { refUpdate: [row(REPO)] } }, newSeen()), repo)).toBe(true)
    expect(await hasAnyPush(mockSdk({ CORE: { protectedRefUpdate: [row(REPO)] } }, newSeen()), repo)).toBe(true)
  })
})
