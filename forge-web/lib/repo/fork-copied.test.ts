/** A fork's branches that are only its parent's, as the copy put them: never offered as a pull request. */

import { sha256 } from '@noble/hashes/sha2.js'
import { expect, it } from 'vitest'

import { bytesToBase64, hexToBase64 } from '../sdk'
import type { RepoRef } from './contract'
import { mockSdk, newSeen, type Doc } from './drive-mock'
import { copiedFromParent } from './fork'

const PARENT: RepoRef = { forge: { core: 'CORE', collab: 'COLLAB', community: 'COMMUNITY', group: 'GROUP' }, repoId: 'C8XSf6R4shR1kqFKUZQnuaEZ5DkW7uoe9qtQYZpS5SRd', ownerId: 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr', name: 'proj', visibility: 'public' }
const [A, B, MINE] = ['aa', 'bb', 'cc'].map((x) => x.repeat(20)) as [string, string, string]
let t = 0
const push = (refName: string, oid: string): Doc => ({
  $id: `u${++t}`,
  $ownerId: PARENT.ownerId,
  $createdAt: t,
  repoId: PARENT.repoId,
  refName,
  refNameHash: bytesToBase64(sha256(new TextEncoder().encode(refName))),
  newOid: hexToBase64(oid),
})

it('names the branches whose tip is, or once was, the parent’s', async () => {
  const sdk = mockSdk({ CORE: { refUpdate: [push('refs/heads/dev', A), push('refs/heads/dev', B), push('refs/heads/fix', A)], protectedRefUpdate: [] } }, newSeen())
  const pushes = [
    { refName: 'refs/heads/dev', tip: A.toUpperCase() },
    { refName: 'refs/heads/fix', tip: MINE },
    { refName: 'refs/heads/mine', tip: A },
  ]
  expect([...(await copiedFromParent(sdk, PARENT, pushes))]).toEqual(['refs/heads/dev'])
})

it('does not count an update the parent never took: a plain push to its protected branch', async () => {
  const config = { $id: 'cfg', $ownerId: PARENT.ownerId, $createdAt: 0, repoId: PARENT.repoId, defaultBranch: 'main', protectedPatterns: ['refs/heads/dev'] }
  const sdk = mockSdk({ CORE: { config: [config], refUpdate: [push('refs/heads/dev', A)], protectedRefUpdate: [push('refs/heads/dev', B)] } }, newSeen())
  const at = (tip: string) => copiedFromParent(sdk, PARENT, [{ refName: 'refs/heads/dev', tip }]).then((s) => s.size)
  expect(await at(A)).toBe(0)
  expect(await at(B)).toBe(1)
})
