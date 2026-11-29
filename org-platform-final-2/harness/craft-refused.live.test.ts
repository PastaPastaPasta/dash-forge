import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

import { parseIdentityFileText } from '../auth'
import { DEFAULT_NETWORK, NETWORKS } from '../constants'
import { DOC } from '../repo/contract'
import { contractOf } from '../repo/source'
import { queryDocumentsWithProof } from '../sdk'
import { ensureSdk } from '../sdk/service'
import { createRequest, loadOrg, membershipRecords, orgPortFor } from './service'
import { unlockPhrase } from './store'

type Stored = { revision?: bigint; toObject(): Record<string, unknown> }
const documentsOf = (sdk: unknown) => (sdk as { documents: { get(c: string, t: string, id: string): Promise<Stored | null | undefined> } }).documents
const ORG = '7xmySibLg9RELWNvBcaU4ErgK9w7tyjjb3zjWW1UbPhL'
const env = (k: string): string => process.env[k] ?? ''

it.runIf(env('FORGE_LIVE') === '1' && DEFAULT_NETWORK === 'testnet')('crafted org profile edit that changes pubkeys', async () => {
  const parsed = parseIdentityFileText(readFileSync(env('CRAFT_IDENTITY'), 'utf8'))
  const auth = { identityId: parsed.identityId, network: DEFAULT_NETWORK, getSigningKeyWif: () => parsed.signingKeyWif }
  const forge = NETWORKS[DEFAULT_NETWORK].v2!
  const sdk = await ensureSdk(DEFAULT_NETWORK)
  const port = orgPortFor(sdk, forge)
  const record = (await membershipRecords(port, auth.identityId, DEFAULT_NETWORK)).find((r) => r.orgId === ORG)!
  expect(record).toBeTruthy()
  const unlocked = unlockPhrase(readFileSync(env('CRAFT_PHRASE'), 'utf8').trim(), '', [record.authPub])
  const opts = { network: DEFAULT_NETWORK, forge, auth }
  const view = await loadOrg(sdk, record, opts)
  const profileContract = contractOf(forge, DOC.profile)
  const found = await queryDocumentsWithProof(sdk, { dataContractId: profileContract, documentTypeName: DOC.profile, where: [['$ownerId', '==', ORG]], limit: 1 })
  const profileId = found.documents[0]?.['$id'] as string
  const stored = (await documentsOf(sdk).get(profileContract, DOC.profile, profileId))!
  const props: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(stored.toObject())) if (!k.startsWith('$')) props[k] = v
  const spec = { action: 'replace' as const, contractId: profileContract, documentType: DOC.profile, documentId: profileId, revision: stored.revision ?? 1n, data: { ...props, pubkeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEd8d5Qd2bQq6cUe1o3vXo5f0QaProbeOnlyNotAKey00 qa-probe-2'] } }
  const id = await createRequest(sdk, view.record, unlocked, { title: 'QA probe 2: profile pubkeys', specs: [spec] }, opts)
  console.log(`CRAFTED ${id}`)
}, 300_000)
