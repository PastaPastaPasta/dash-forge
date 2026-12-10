import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { EvoSDK } from '@dashevo/evo-sdk'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetMemoryStores } from '../idb'
import { base58Encode } from '../auth/base58'
import { DEPLOYMENTS, forgeV2Ids, type ForgeIds } from '../deployments'
import type { WriteAuth } from '../sdk/write'
import { verify } from './bls'
import { fakeOrgPort, type FakeOrgPort } from './fake-port'
import { orgDocOf } from './transport'
import { declaredOrgLink } from './gate'
import { changePartCost, messageCredits, type ChangePart } from './cost'
import { advance, changePartOf, keyChangeProfileProblem, createOrganization, discardOrgJournal, readOrgJournal, joinChange, keyChangeViews, openPhrase, readForgeOrg, resetGrowCaches, soloWrites, startChange, type Funding, type GrowContext } from './grow-service'
import { createRequest, loadOrg, resetOrgCaches, signRequest, ceremonyStateOf } from './service'
import { hex } from './util'

vi.mock('../view/dpns', async (orig) => ({ ...(await orig<typeof import('../view/dpns')>()), resolveDpnsName: async () => null }))

const V = JSON.parse(readFileSync(resolve(__dirname, '../../../forge-contracts/fixtures/org/dti-2of3.json'), 'utf8')) as { members: { mnemonic: string }[] }
const forge = forgeV2Ids(DEPLOYMENTS['testnet']) as Required<ForgeIds>

interface ChainKey {
  keyId: number
  purposeNumber: number
  securityLevelNumber: number
  keyTypeNumber: number
  data: string
  disabledAt?: bigint
}
interface ChainIdentity {
  revision: bigint
  nonce: bigint
  keys: ChainKey[]
  contractNonces: Map<string, bigint>
}
const identities = new Map<string, ChainIdentity>()
const docs = new Map<string, { type: string; contractId: string; ownerId: string; revision: bigint; data: Record<string, unknown> }>()
const fees: string[] = []
let latest = 0
/** Transitions to refuse once, by kind or document type: a node that drops one. */
const failOnce = new Set<string>()

const PURPOSE: Record<number, number> = { 0: 0, 3: 3 }

async function apply(st: { toBytes(): Uint8Array; getSignableBytes(): Uint8Array; signature?: Uint8Array; signaturePublicKeyId?: number }): Promise<void> {
  const m = await import('@dashevo/evo-sdk')
  const parsed = m.StateTransition.fromBytes(st.toBytes())
  const kind = String(parsed.actionType)
  const signable = parsed.getSignableBytes()
  fees.push(kind)
  if (failOnce.delete(kind)) throw new Error(`DAPI unavailable (${kind})`)
  if (kind === 'IdentityCreate') {
    const t = m.IdentityCreateTransition.fromStateTransition(parsed)
    const o = t.toObject() as unknown as { publicKeys: { id: number; type: number; purpose: number; securityLevel: number; data: Uint8Array; signature: Uint8Array }[] }
    for (const k of o.publicKeys) if (!verify(hex(k.signature), signable, hex(k.data))) throw new Error(`bad proof of possession for key ${k.id}`)
    const id = t.identityId.toBase58()
    if (identities.has(id)) throw new Error('identity already exists')
    identities.set(id, { revision: 0n, nonce: 0n, contractNonces: new Map(), keys: o.publicKeys.map((k) => ({ keyId: k.id, purposeNumber: PURPOSE[k.purpose] ?? k.purpose, securityLevelNumber: k.securityLevel, keyTypeNumber: k.type, data: hex(k.data) })) })
    return
  }
  if (kind === 'IdentityUpdate') {
    const o = m.IdentityUpdateTransition.fromStateTransition(parsed).toObject() as unknown as { identityId: Uint8Array; revision: bigint; nonce: bigint; addPublicKeys: { id: number; type: number; purpose: number; securityLevel: number; data: Uint8Array; signature: Uint8Array }[]; disablePublicKeys: number[] }
    const id = base58Encode(o.identityId)
    const who = identities.get(id)!
    const signer = who.keys.find((k) => k.keyId === parsed.signaturePublicKeyId && k.disabledAt === undefined && k.securityLevelNumber === 0)
    if (!signer || !verify(hex(parsed.signature ?? new Uint8Array()), signable, signer.data)) throw new Error('bad master signature')
    if (BigInt(o.revision) !== who.revision + 1n || BigInt(o.nonce) !== who.nonce + 1n) throw new Error('bad revision or nonce')
    for (const k of o.addPublicKeys) if (!verify(hex(k.signature), signable, hex(k.data))) throw new Error(`bad proof of possession for key ${k.id}`)
    for (const k of who.keys) if ([...o.disablePublicKeys].includes(k.keyId)) k.disabledAt = 1n
    who.keys.push(...o.addPublicKeys.map((k) => ({ keyId: k.id, purposeNumber: k.purpose, securityLevelNumber: k.securityLevel, keyTypeNumber: k.type, data: hex(k.data) })))
    who.revision += 1n
    who.nonce += 1n
    return
  }
  const batch = m.BatchTransition.fromStateTransition(parsed).toObject() as unknown as { ownerId: Uint8Array; transitions: Record<string, unknown>[] }
  const owner = base58Encode(batch.ownerId)
  const who = identities.get(owner)
  const key = who?.keys.find((k) => k.keyId === parsed.signaturePublicKeyId && k.disabledAt === undefined)
  if (!key || !verify(hex(parsed.signature ?? new Uint8Array()), signable, key.data)) throw new Error(`bad document signature (key ${parsed.signaturePublicKeyId})`)
  const t = batch.transitions[0]!
  if (failOnce.delete(String(t['$type']))) throw new Error(`DAPI unavailable (${String(t['$type'])})`)
  const contractId = base58Encode(t['$dataContractId'] as Uint8Array)
  const nonce = BigInt(t['$identityContractNonce'] as bigint)
  if (nonce <= (who!.contractNonces.get(contractId) ?? 0n)) throw new Error('nonce already used')
  who!.contractNonces.set(contractId, nonce)
  const data: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(t)) if (!k.startsWith('$')) data[k] = v
  const id = base58Encode(t['$id'] as Uint8Array)
  docs.set(id, { type: String(t['$type']), contractId, ownerId: owner, revision: t['$revision'] === undefined ? 1n : BigInt(t['$revision'] as bigint), data })
}

const sdk = {
  version: () => latest,
  identities: {
    fetch: async (id: string) => {
      const i = identities.get(id)
      return i ? { id: { toBase58: () => id }, revision: i.revision, balance: 10n ** 10n, publicKeys: i.keys.map((k) => ({ ...k })) } : undefined
    },
    nonce: async (id: string) => identities.get(id)?.nonce,
    contractNonce: async (id: string, c: string) => identities.get(id)?.contractNonces.get(c) ?? 0n,
    byPublicKeyHash: async () => undefined,
    balance: async (id: string) => (identities.has(id) ? 10n ** 10n : undefined),
  },
  documents: {
    get: async (_c: string, _t: string, id: string) => {
      const d = docs.get(id)
      return d ? { revision: d.revision, toObject: () => ({ ...d.data, $id: id, $ownerId: d.ownerId }) } : undefined
    },
    query: async (q: { documentTypeName: string; where?: [string, string, unknown][] }) => {
      const out = new Map<string, unknown>()
      for (const [id, d] of docs) {
        if (d.type !== q.documentTypeName) continue
        if (!(q.where ?? []).every(([f, op, v]) => op !== '==' || (f === '$ownerId' ? d.ownerId === v : d.data[f] === v))) continue
        out.set(id, { $id: id, $ownerId: d.ownerId, $revision: d.revision, ...d.data })
      }
      return out
    },
  },
  stateTransitions: {
    broadcastStateTransition: apply,
    waitForResponse: async () => undefined,
    waitForAffectedState: async () => undefined,
  },
} as unknown as EvoSDK

const people = ['alice', 'bob', 'carol'].map((name, i) => {
  const phrase = V.members[i]!.mnemonic
  const identityId = base58Encode(new Uint8Array(32).fill(60 + i))
  const auth: WriteAuth = { identityId, network: 'testnet', getSigningKeyWif: () => 'unused' }
  return { name, phrase, auth, unlocked: openPhrase(phrase) }
})
const [alice, bob, carol] = people as [(typeof people)[0], (typeof people)[0], (typeof people)[0]]

let port: FakeOrgPort
/** Every change approved in this tab, as a member who pressed Join or Approve. */
const ALL = { approved: () => true }
const ctxOf = (p: typeof alice): GrowContext => ({ sdk, port, forge, network: 'testnet', auth: p.auth })

const funding: Funding = {
  key: async () => ({ address: 'yFakeDepositAddress', wif: 'unused', privateKey: new Uint8Array(32).fill(7) }),
  startHeight: async () => 1000,
  lock: async () => ({ txid: 'ab'.repeat(32), raw: '00' }),
  prove: async () => ({ type: 'chain', height: 1_100_000, txid: 'cd'.repeat(32), vout: 0 }),
}

/** Every member runs its duties until the change is done (or nothing moves). */
async function runUntilDone(orgId: string, members: readonly (typeof alice)[], change: string): Promise<void> {
  for (let round = 0; round < 30; round++) {
    let moved = false
    for (const m of members) {
      const read = await readForgeOrg(ctxOf(m), orgId, orgId, { seeds: [m.auth.identityId] })
      if (keyChangeViews(read).find((v) => v.change.id === change)?.stage === 'done') {
        await advance(ctxOf(m), read, m.unlocked, ALL)
        continue
      }
      moved = (await advance(ctxOf(m), read, m.unlocked, ALL)) || moved
    }
    const read = await readForgeOrg(ctxOf(alice), orgId, orgId)
    const v = keyChangeViews(read).find((x) => x.change.id === change)
    if (v?.stage === 'done') {
      for (const m of members) await advance(ctxOf(m), await readForgeOrg(ctxOf(m), orgId, orgId, { seeds: [m.auth.identityId] }), m.unlocked, ALL)
      return
    }
    if (!moved && round > 3) throw new Error(`stuck at ${v?.stage}`)
  }
  throw new Error('did not finish')
}

beforeAll(async () => {
  const evo = await import('@dashevo/evo-sdk')
  latest = await evo.EvoSDK.getLatestVersionNumber()
})
beforeEach(() => {
  port = fakeOrgPort()
  // As Platform: the roster is the `org` document the organization wrote.
  port.orgDoc = async (orgId) => {
    const [id, d] = [...docs.entries()].find(([, x]) => x.type === 'org' && x.ownerId === orgId) ?? []
    return id && d ? orgDocOf({ $id: id, $ownerId: orgId, $revision: d.revision, ...d.data }, orgId) : null
  }
  identities.clear()
  docs.clear()
  resetMemoryStores()
  fees.length = 0
  failOnce.clear()
  resetGrowCaches()
  resetOrgCaches()
})

const profileOf = (orgId: string) => [...docs.values()].find((d) => d.type === 'profile' && d.ownerId === orgId)

describe('organizations made and grown in Forge', () => {
  it('creates 1 of 1, makes a repository at once, grows to 2 of 2, then to 2 of 3; the identity and its repository stay', async () => {
    const steps: string[] = []
    const record = await createOrganization(ctxOf(alice), { label: 'Acme', name: 'alice', phrase: alice.phrase, lockIndex: 0, funding, onStep: (s) => steps.push(s) })
    const orgId = record.orgId
    expect(steps).toEqual(expect.arrayContaining(['funding', 'keys', 'identity', 'profile', 'done']))
    expect(identities.get(orgId)!.keys.map((k) => k.keyId)).toEqual([0, 1, 2, 3])
    expect(profileOf(orgId)!.data['links']).toEqual([declaredOrgLink('testnet', 1, 1)])
    expect(port.members.map((m) => m.ownerId)).toEqual([alice.auth.identityId])
    expect(port.shares).toHaveLength(1)
    expect(await readOrgJournal('testnet', alice.auth.identityId)).toBeUndefined()

    // 1 of 1: an owner action is signed and sent at once.
    const view1 = await loadOrg(sdk, record, { network: 'testnet', forge, port })
    expect(view1.roster.threshold).toBe(1)
    expect(view1.roster.members).toEqual([alice.unlocked.keys.authPub])
    const state1 = ceremonyStateOf(orgId)!
    const [repoId] = await soloWrites(ctxOf(alice), orgId, state1, view1.roster.cid, alice.unlocked, [
      { action: 'create', contractId: forge.core, documentType: 'repo', data: { name: 'widgets', visibility: 'public', defaultBranch: 'main' } },
    ])
    expect(docs.get(repoId!)?.ownerId).toBe(orgId)
    const before = port.messages.length

    // 1 of 1 → 2 of 2.
    let read = await readForgeOrg(ctxOf(alice), orgId, orgId)
    expect(read.current?.cid).toBe(view1.roster.cid)
    const c2 = await startChange(ctxOf(alice), read, alice.unlocked, { members: [alice.auth.identityId, bob.auth.identityId], threshold: 2, label: 'Acme', name: 'alice' })
    read = await readForgeOrg(ctxOf(bob), orgId, orgId, { seeds: [alice.auth.identityId] })
    expect(keyChangeViews(read).find((v) => v.change.id === c2)?.stage).toBe('joining')
    await joinChange(ctxOf(bob), read, bob.unlocked, c2, 'bob')
    await runUntilDone(orgId, [alice, bob], c2)
    const id2 = identities.get(orgId)!
    expect(id2.revision).toBe(1n)
    expect(id2.keys.filter((k) => k.disabledAt === undefined).map((k) => k.keyId)).toEqual([4, 5, 6, 7])
    expect(port.messages.length).toBeGreaterThan(before)
    expect(profileOf(orgId)!.data['links']).toEqual([declaredOrgLink('testnet', 2, 2)])
    const roster2 = [...docs.values()].find((d) => d.type === 'org')
    expect(Number(roster2!.data['threshold'])).toBe(2)
    expect(port.shares.filter((s) => s.ownerId === bob.auth.identityId)).toHaveLength(1)

    // Requests work as before on the grown organization.
    resetOrgCaches()
    const view2 = await loadOrg(sdk, { ...record, threshold: 2 }, { network: 'testnet', forge, port })
    expect(view2.roster.threshold).toBe(2)
    expect(view2.roster.members).toHaveLength(2)
    expect(view2.requests).toHaveLength(0)
    const reqId = await createRequest(sdk, view2.record, alice.unlocked, { title: 'Edit listing', specs: [{ action: 'replace', contractId: forge.core, documentType: 'repo', documentId: repoId!, revision: 1n, data: { name: 'widgets', visibility: 'public', defaultBranch: 'main', description: 'Widgets' } }] }, { network: 'testnet', forge, port, auth: alice.auth })
    const bobRecord = { ...view2.record, authPub: bob.unlocked.keys.authPub, identityId: bob.auth.identityId }
    const bobView = await loadOrg(sdk, bobRecord, { network: 'testnet', forge, port })
    const req = bobView.requests.find((r) => r.request.id === reqId)!
    expect(req.card).toEqual({ kind: 'sign', collected: 1, needed: 2 })
    const done = await signRequest(sdk, bobView, req, bob.unlocked, { network: 'testnet', forge, port, auth: bob.auth })
    expect(done?.status).toBe('done')
    expect(docs.get(repoId!)!.data['description']).toBe('Widgets')

    // 2 of 2 → 2 of 3: bob approves by saying hello, carol joins.
    read = await readForgeOrg(ctxOf(alice), orgId, orgId)
    const c3 = await startChange(ctxOf(alice), read, alice.unlocked, { members: [alice.auth.identityId, bob.auth.identityId, carol.auth.identityId], threshold: 2, label: 'Acme', name: 'alice' })
    read = await readForgeOrg(ctxOf(bob), orgId, orgId, { seeds: [alice.auth.identityId] })
    await joinChange(ctxOf(bob), read, bob.unlocked, c3, 'bob')
    read = await readForgeOrg(ctxOf(carol), orgId, orgId, { seeds: [alice.auth.identityId] })
    await joinChange(ctxOf(carol), read, carol.unlocked, c3, 'carol')
    await runUntilDone(orgId, [alice, bob, carol], c3)
    const id3 = identities.get(orgId)!
    expect(id3.revision).toBe(2n)
    expect(id3.keys.filter((k) => k.disabledAt === undefined).map((k) => k.keyId)).toEqual([8, 9, 10, 11])
    expect(profileOf(orgId)!.data['links']).toEqual([declaredOrgLink('testnet', 2, 3)])
    expect([...docs.values()].filter((d) => d.type === 'org')).toHaveLength(1)
    expect(Number([...docs.values()].find((d) => d.type === 'org')!.data['threshold'])).toBe(2)
    expect(docs.get(repoId!)?.ownerId).toBe(orgId)
    resetOrgCaches()
    const view3 = await loadOrg(sdk, { ...record, threshold: 2 }, { network: 'testnet', forge, port })
    expect(view3.roster.members).toHaveLength(3)
    expect(view3.requests.filter((r) => r.status !== 'done')).toHaveLength(0)
  }, 120_000)

  it('a key change whose roster write failed after the identity update landed is finished later', async () => {
    const record = await createOrganization(ctxOf(alice), { label: 'Acme', name: 'alice', phrase: alice.phrase, lockIndex: 0, funding })
    const orgId = record.orgId
    let read = await readForgeOrg(ctxOf(alice), orgId, orgId)
    const c2 = await startChange(ctxOf(alice), read, alice.unlocked, { members: [alice.auth.identityId, bob.auth.identityId], threshold: 2, label: 'Acme', name: 'alice' })
    read = await readForgeOrg(ctxOf(bob), orgId, orgId, { seeds: [alice.auth.identityId] })
    await joinChange(ctxOf(bob), read, bob.unlocked, c2, 'bob')
    failOnce.add('org')
    const errors: string[] = []
    for (let round = 0; round < 30; round++) {
      for (const m of [alice, bob]) {
        try {
          await advance(ctxOf(m), await readForgeOrg(ctxOf(m), orgId, orgId, { seeds: [m.auth.identityId] }), m.unlocked, ALL)
        } catch (e) {
          errors.push(String(e))
        }
      }
      if (keyChangeViews(await readForgeOrg(ctxOf(alice), orgId, orgId)).find((v) => v.change.id === c2)?.stage === 'done') break
    }
    expect(errors.some((e) => /DAPI unavailable \(org\)/.test(e))).toBe(true)
    expect(keyChangeViews(await readForgeOrg(ctxOf(alice), orgId, orgId)).find((v) => v.change.id === c2)?.stage).toBe('done')
    expect([...docs.values()].filter((d) => d.type === 'org')).toHaveLength(1)
    expect(profileOf(orgId)!.data['links']).toEqual([declaredOrgLink('testnet', 2, 2)])
  }, 120_000)

  it("members don't sign a key change whose profile part changes more than the declared link", async () => {
    const record = await createOrganization(ctxOf(alice), { label: 'Acme', name: 'alice', phrase: alice.phrase, lockIndex: 0, funding })
    const read = await readForgeOrg(ctxOf(alice), record.orgId, record.orgId)
    const next = read.current!
    const stored = { data: { displayName: 'Acme', links: [declaredOrgLink('testnet', 1, 1)] } }
    const change = read.changes[0]!
    const d = (data: Record<string, unknown>) => ({ action: 'replace', data }) as unknown as Parameters<typeof keyChangeProfileProblem>[0]
    expect(keyChangeProfileProblem(d({ displayName: 'Acme', links: [declaredOrgLink('testnet', 1, 1)] }), stored, change, next, 'testnet')).toBeNull()
    expect(keyChangeProfileProblem(d({ displayName: 'Acme', links: [declaredOrgLink('testnet', 1, 1)], pubkeys: [new Uint8Array(33)] }), stored, change, next, 'testnet')).toMatch(/more than the declared link/)
    expect(keyChangeProfileProblem(d({ displayName: 'Mine', links: [declaredOrgLink('testnet', 1, 1)] }), stored, change, next, 'testnet')).toMatch(/more than the declared link/)
  }, 60_000)

  it('a discarded creation cannot save or broadcast a lock after a deposit arrives in another tab', async () => {
    const delayed: Funding = {
      ...funding,
      async lock(...args) {
        const pending = (await readOrgJournal('testnet', alice.auth.identityId))!
        await discardOrgJournal(pending)
        return funding.lock(...args)
      },
      prove: vi.fn(funding.prove),
    }
    await expect(createOrganization(ctxOf(alice), { label: 'Acme', name: 'alice', phrase: alice.phrase, lockIndex: 0, funding: delayed })).rejects.toThrow(/changed in another tab/)
    expect(delayed.prove).not.toHaveBeenCalled()
    expect(await readOrgJournal('testnet', alice.auth.identityId)).toBeUndefined()
  })

  it('a deposit sent before a discard still counts: the next creation watches from where the discarded one began', async () => {
    const seen: unknown[] = []
    let height = 100
    const watching: Funding = {
      ...funding,
      startHeight: async () => height,
      async lock(address, key, from, onDeposit) {
        seen.push(from)
        if (seen.length === 1) {
          await discardOrgJournal((await readOrgJournal('testnet', alice.auth.identityId))!)
        }
        return funding.lock(address, key, from, onDeposit)
      },
    }
    await expect(createOrganization(ctxOf(alice), { label: 'Typo', name: 'alice', phrase: alice.phrase, lockIndex: 0, funding: watching })).rejects.toThrow(/changed in another tab/)
    height = 250
    const record = await createOrganization(ctxOf(alice), { label: 'Acme', name: 'alice', phrase: alice.phrase, lockIndex: 0, funding: watching })
    expect(seen).toEqual([100, 100])
    expect(identities.has(record.orgId)).toBe(true)
    height = 400
    failOnce.add('IdentityCreate')
    await expect(createOrganization(ctxOf(alice), { label: 'Next', name: 'alice', phrase: alice.phrase, lockIndex: 0, funding: watching })).rejects.toThrow()
    expect((await readOrgJournal('testnet', alice.auth.identityId))!.startHeight).toBe(400)
  }, 150_000)

  it('a creation resumed after its ceremony was posted keeps the name it started with', async () => {
    failOnce.add('IdentityCreate')
    await expect(createOrganization(ctxOf(alice), { label: 'Acme', name: 'alice', phrase: alice.phrase, lockIndex: 0, funding })).rejects.toThrow()
    const record = await createOrganization(ctxOf(alice), { label: 'Acme', name: 'alice.dash', phrase: alice.phrase, lockIndex: 0, funding })
    expect(record.members[0]!.name).toBe('alice')
    expect((await readForgeOrg(ctxOf(alice), record.orgId, record.orgId)).current).not.toBeNull()
  }, 150_000)

  it('a resumed creation uses the same lock and envelopes, and posts nothing twice', async () => {
    let calls = 0
    const flaky: Funding = { ...funding, prove: async (lock) => (calls++ === 0 ? Promise.reject(new Error('DAPI unavailable')) : funding.prove(lock)) }
    await expect(createOrganization(ctxOf(alice), { label: 'Acme', name: 'alice', phrase: alice.phrase, lockIndex: 0, funding: flaky })).rejects.toThrow(/DAPI/)
    const saved = (await readOrgJournal('testnet', alice.auth.identityId))!
    expect(saved.lockTxid).toBeTruthy()
    await expect(discardOrgJournal(saved)).rejects.toThrow(/moved on/)
    const record = await createOrganization(ctxOf(alice), { label: 'Acme', name: 'alice', phrase: alice.phrase, lockIndex: 0, funding: flaky })
    expect(identities.has(record.orgId)).toBe(true)
    expect(port.messages.filter((m) => m.ownerId === alice.auth.identityId).length).toBe(new Set(port.messages.map((m) => hex(m.digest))).size)
  }, 60_000)
  it("Join's and Approve's previews cover what each member's tab then writes, at every point of the change", async () => {
    const record = await createOrganization(ctxOf(alice), { label: 'Acme', name: 'alice', phrase: alice.phrase, lockIndex: 0, funding })
    const orgId = record.orgId
    let read = await readForgeOrg(ctxOf(alice), orgId, orgId)
    const c2 = await startChange(ctxOf(alice), read, alice.unlocked, { members: [alice.auth.identityId, bob.auth.identityId], threshold: 2, label: 'Acme', name: 'alice' })
    const mark = { messages: port.messages.length, members: port.members.length, shares: port.shares.length }

    // What a tab wrote since the change started, priced by the same per-write model as the
    // estimate (each message by its bytes; an orgMember; a sealed share with the pointer the page
    // writes beside it): this checks the counts and sizes; the live walk checks the prices.
    const none: ChangePart = { members: 2, bind: false, hello: false, config: false, ceremony: false, proposals: [], approvals: [], broadcasts: 0, keep: false }
    const wrote = (id: string): number =>
      port.messages.slice(mark.messages).filter((m) => m.ownerId === id).reduce((n, m) => n + messageCredits(m.body.length), 0) +
      port.members.slice(mark.members).filter((m) => m.ownerId === id).length * changePartCost({ ...none, bind: true }).credits +
      port.shares.slice(mark.shares).filter((m) => m.ownerId === id).length * changePartCost({ ...none, keep: true }).credits
    const samples: { who: typeof alice; shown: number; before: number }[] = []
    const sample = async (who: typeof alice): Promise<void> => {
      const r = await readForgeOrg(ctxOf(who), orgId, orgId, { seeds: [alice.auth.identityId, bob.auth.identityId] })
      const v = keyChangeViews(r).find((x) => x.change.id === c2)
      if (v && v.stage !== 'done') samples.push({ who, shown: changePartCost(changePartOf(v, r, who.auth.identityId, false)).credits, before: wrote(who.auth.identityId) })
    }

    read = await readForgeOrg(ctxOf(bob), orgId, orgId, { seeds: [alice.auth.identityId] })
    expect(changePartOf(keyChangeViews(read).find((v) => v.change.id === c2)!, read, bob.auth.identityId, false)).toMatchObject({ bind: true, hello: true, config: false, ceremony: true, proposals: [], approvals: [0, 1, 2], broadcasts: 3, keep: true })
    await sample(bob)
    await joinChange(ctxOf(bob), read, bob.unlocked, c2, 'bob')
    read = await readForgeOrg(ctxOf(alice), orgId, orgId, { seeds: [bob.auth.identityId] })
    // A tab whose member has not approved the change takes no step of it.
    const before = port.writes.length
    expect(await advance(ctxOf(alice), read, alice.unlocked, { approved: () => false })).toBe(false)
    expect(port.writes.length).toBe(before)
    expect(changePartOf(keyChangeViews(read).find((v) => v.change.id === c2)!, read, alice.auth.identityId, false)).toMatchObject({ bind: false, hello: false, config: true, ceremony: true, proposals: [0, 1, 2], approvals: [0, 1, 2], broadcasts: 3, keep: true })

    // One step at a time, each tab's preview of the rest sampled before it moves.
    for (let round = 0; round < 30; round++) {
      let moved = false
      for (const m of [alice, bob]) {
        await sample(m)
        moved = (await advance(ctxOf(m), await readForgeOrg(ctxOf(m), orgId, orgId, { seeds: [m.auth.identityId] }), m.unlocked, ALL)) || moved
      }
      if (keyChangeViews(await readForgeOrg(ctxOf(alice), orgId, orgId)).find((v) => v.change.id === c2)?.stage === 'done') break
      expect(moved || round < 4).toBe(true)
    }
    for (const m of [alice, bob]) await advance(ctxOf(m), await readForgeOrg(ctxOf(m), orgId, orgId, { seeds: [m.auth.identityId] }), m.unlocked, ALL)
    expect(keyChangeViews(await readForgeOrg(ctxOf(alice), orgId, orgId)).find((v) => v.change.id === c2)?.stage).toBe('done')

    expect(samples.length).toBeGreaterThan(6)
    for (const { who, shown, before: done } of samples) {
      const rest = wrote(who.auth.identityId) - done
      expect(shown, `${who.name} with ${rest} left`).toBeGreaterThanOrEqual(rest * 0.95)
    }
    // At the start, the preview is close to the whole part, not a loose bound.
    for (const who of [alice, bob]) {
      const first = samples.find((x) => x.who === who && x.shown > 0)!
      expect(first.shown).toBeLessThanOrEqual((wrote(who.auth.identityId) - first.before) * 1.35)
    }
  }, 180_000)
})
