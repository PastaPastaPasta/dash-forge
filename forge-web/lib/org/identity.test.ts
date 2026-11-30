import { beforeEach, expect, it, vi } from 'vitest'

import type { EvoSDK } from '@dashevo/evo-sdk'
import type { ForgeIds } from '../deployments'

const ORG = 'Org1111111111111111111111111111111111111111'
const s = vi.hoisted(() => ({
  profile: null as unknown,
  roster: null as unknown,
  rosterFails: false,
}))
vi.mock('../sdk/facade', () => ({
  authSdk: () => ({ identities: { fetch: async () => ({ publicKeys: [{ purposeNumber: 0, keyTypeNumber: 1 }] }) } }),
}))
vi.mock('../repo/profile', () => ({ readProfile: async () => s.profile }))
vi.mock('./transport', () => ({
  orgContractOf: (forge: ForgeIds) => forge.org ?? null,
  platformOrgPort: () => ({
    orgDoc: async () => {
      if (s.rosterFails) throw new Error('node down')
      return s.roster
    },
  }),
}))

const { detectOwnerKind } = await import('./identity')

const sdk = {} as EvoSDK
const forge = { org: 'OrgContract' } as unknown as ForgeIds
const declared = { fields: { displayName: ' Acme ', links: ['https://multisig.dashhq.org/?network=testnet#org=2of3'] } }

beforeEach(() => {
  s.profile = declared
  s.roster = null
  s.rosterFails = false
})

it("an organization Forge made: no roster yet, or a roster whose room is the organization's id", async () => {
  expect(await detectOwnerKind(sdk, forge, ORG, 'testnet')).toEqual({ kind: 'org', threshold: 2, size: 3, name: 'Acme', forgeMade: true })
  s.roster = { id: 'r', revision: 1n, fields: { room: ORG } }
  expect(await detectOwnerKind(sdk, forge, ORG, 'testnet')).toMatchObject({ kind: 'org', forgeMade: true })
})

it('a multisig-made organization: its roster names a multisig room', async () => {
  s.roster = { id: 'r', revision: 1n, fields: { room: 't_000102030405060708090a0b0c0d0e0f' } }
  expect(await detectOwnerKind(sdk, forge, ORG, 'testnet')).toMatchObject({ kind: 'org', forgeMade: false })
})

it('unknown when the roster cannot be read; not Forge-made without the org contract', async () => {
  s.rosterFails = true
  expect(await detectOwnerKind(sdk, forge, ORG, 'testnet')).toMatchObject({ kind: 'org', forgeMade: null })
  expect(await detectOwnerKind(sdk, {} as ForgeIds, ORG, 'testnet')).toMatchObject({ kind: 'org', forgeMade: false })
})

it('an undeclared multisig identity keeps its profile name', async () => {
  s.profile = { fields: { displayName: 'Group' } }
  expect(await detectOwnerKind(sdk, forge, ORG, 'testnet')).toEqual({ kind: 'multisig', name: 'Group' })
  s.profile = null
  expect(await detectOwnerKind(sdk, forge, ORG, 'testnet')).toEqual({ kind: 'multisig', name: null })
})
