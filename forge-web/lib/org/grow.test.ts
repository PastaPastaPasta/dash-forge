import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'

import { fakePlatform } from '../user-sync/fake-port'
import { emptyDoc, type LwwDoc } from '../user-sync/lww'
import { getOrCreatePhrase, mergeOrgDocs, orgSlotView, setOrgPointer, withPhrase, type OrgSlotContext } from '../user-sync/org-slot'
import { verify } from './bls'
import { participantKeys, seedFromMnemonic } from './derive'
import { envelopeId, type Envelope } from './envelope'
import { keyChangeRequirements, readChanges, readForgeRoom, reviewIdentityUpdate, rosterOfCeremony, sealChange, sealHello, validChangeBody, type LogEnvelope } from './grow'
import { decodeIdentityUpdate } from './identity-transition'
import { reduce, type Ceremony, type ProposalBody } from './state'

interface Part {
  readonly id: string
  readonly envelope: Envelope
  readonly body: ProposalBody
}
interface Grow {
  readonly change: string
  readonly cid: string
  readonly envelopes: { readonly from: string; readonly envelope: Envelope }[]
  readonly keys: Record<string, { keyId: number; groupPublicKey: string }>
  readonly identityBefore: { revision: string; nonce: string; keyIds: number[]; enabledKeyIds: number[] }
  readonly request: { parts: Part[]; approvals: Record<string, Envelope[]>; combined: Record<string, { signature: string }>[]; signed: Record<string, string> }
}
const F = JSON.parse(readFileSync(resolve(__dirname, '../../../forge-contracts/fixtures/org/grow-v1.json'), 'utf8')) as {
  orgId: string
  room: string
  members: { name: string; mnemonic: string; identity: string; authPub: string }[]
  solo: { envelopes: Record<string, Envelope>; cid: string; keys: Record<string, { keyId: number; groupPublicKey: string }>; identityCreate: { signable: string; pops: Record<string, string> } }
  grow2of2: Grow
  grow2of3: Grow
  slot: { merge: { a: LwwDoc; b: LwwDoc; merged: LwwDoc }; tie: { a: LwwDoc; b: LwwDoc; merged: LwwDoc } }
}
beforeAll(async () => {
  await (await import('@dashevo/evo-sdk')).EvoSDK.getLatestVersionNumber()
})

const [alice, bob, carol] = F.members as [(typeof F.members)[0], (typeof F.members)[0], (typeof F.members)[0]]
const keysOf = (i: number) => participantKeys(seedFromMnemonic(F.members[i]!.mnemonic, ''))

/** The fixture's messages as Platform carries them: each from its sender's identity. */
function carried(upTo: 'solo' | 'grow2of2' | 'grow2of3'): LogEnvelope[] {
  const out: LogEnvelope[] = Object.values(F.solo.envelopes).map((e, i) => ({ envelope: e, ownerId: alice.identity, createdAt: i }))
  const ownerOf = (name: string): string => F.members.find((m) => m.name === name)!.identity
  for (const g of ['grow2of2', 'grow2of3'] as const) {
    if (upTo === 'solo' || (upTo === 'grow2of2' && g === 'grow2of3')) break
    const G = F[g]
    for (const e of G.envelopes) out.push({ envelope: e.envelope, ownerId: ownerOf(e.from), createdAt: out.length })
    for (const p of G.request.parts) out.push({ envelope: p.envelope, ownerId: alice.identity, createdAt: out.length })
    for (const [name, list] of Object.entries(G.request.approvals)) for (const e of list) out.push({ envelope: e, ownerId: ownerOf(name), createdAt: out.length })
  }
  return out
}

describe('Forge ceremonies (§12.1, §12.3)', () => {
  it('reads the 1-of-1 creation only as a Forge ceremony; a relay room keeps dti bounds', () => {
    const solo = Object.values(F.solo.envelopes)
    expect(reduce(solo).ceremonies[F.solo.cid]).toBeUndefined()
    const { changes, state } = readForgeRoom(carried('solo'), { room: F.room, eligible: () => true })
    expect(changes).toHaveLength(1)
    expect(changes[0]!.cid).toBe(F.solo.cid)
    const c = state.ceremonies[F.solo.cid]!
    expect(c.status).toBe('complete')
    for (const [slot, k] of Object.entries(F.solo.keys)) expect(c.result!.keys[slot]!.groupPublicKey).toBe(k.groupPublicKey)
    for (const [keyId, pop] of Object.entries(F.solo.identityCreate.pops)) {
      const slot = Object.entries(F.solo.keys).find(([, k]) => k.keyId === Number(keyId))![0]
      expect(verify(pop, Buffer.from(F.solo.identityCreate.signable, 'hex'), F.solo.keys[slot]!.groupPublicKey)).toBe(true)
    }
  })

  it('completes the 2-of-2 and 2-of-3 ceremonies from the members logs, with the vectors keys', () => {
    for (const g of ['grow2of2', 'grow2of3'] as const) {
      const { changes, state } = readForgeRoom(carried(g), { room: F.room, eligible: () => true })
      const change = changes.find((c) => c.id === F[g].change)!
      expect(change.cid).toBe(F[g].cid)
      expect(change.hellos.every((h) => h !== null)).toBe(true)
      for (const [slot, k] of Object.entries(F[g].keys)) expect(state.ceremonies[F[g].cid]!.result!.keys[slot]!.groupPublicKey).toBe(k.groupPublicKey)
      for (const p of F[g].request.parts) expect(state.proposals[p.id]!.status).toBe('ready')
    }
  })

  it('a change counts only from an eligible author whose identity is in it, and only from that identity', () => {
    const k = keysOf(2)
    const stranger = sealChange(k, F.room, { change: 'ffffffffffffffff', network: 'testnet', label: 'Mine now', threshold: 1, members: [carol.identity], keys: F.grow2of2.envelopes[0]!.envelope.body['keys'] as never })
    const log = [...carried('grow2of2'), { envelope: stranger, ownerId: carol.identity, createdAt: 999 }]
    const members = new Set([alice.authPub, bob.authPub])
    expect(readChanges(log, { room: F.room, eligible: (a) => members.has(a) }).changes.map((c) => c.id)).not.toContain('ffffffffffffffff')
    expect(readChanges(log, { room: F.room, eligible: () => true }).changes.map((c) => c.id)).toContain('ffffffffffffffff')
    const posing = { envelope: stranger, ownerId: alice.identity, createdAt: 999 }
    expect(readChanges([...carried('solo'), posing], { room: F.room, eligible: () => true }).changes.map((c) => c.id)).not.toContain('ffffffffffffffff')
  })

  it('takes the earliest hello per member, and ignores a hello from an identity the change does not name', () => {
    const k = keysOf(2)
    const late = sealHello(k, F.room, 'carol', F.grow2of2.change)
    const log = [...carried('grow2of2'), { envelope: late, ownerId: carol.identity, createdAt: 9999 }]
    const change = readChanges(log, { room: F.room, eligible: () => true }).changes.find((c) => c.id === F.grow2of2.change)!
    expect(change.hellos.map((h) => h?.name)).toEqual(['alice', 'bob'])
  })

  it('validates change bodies: 1 to 16 unique identities, threshold within, four slots from K', () => {
    const body = F.grow2of3.envelopes[0]!.envelope.body
    expect(validChangeBody(body)).toBe(true)
    expect(validChangeBody({ ...body, threshold: 0 })).toBe(false)
    expect(validChangeBody({ ...body, threshold: 4 })).toBe(false)
    expect(validChangeBody({ ...body, members: [alice.identity, alice.identity] })).toBe(false)
    expect(validChangeBody({ ...body, keys: [] })).toBe(false)
    expect(validChangeBody({ ...body, change: 'XYZ' })).toBe(false)
  })
})

describe('the key-change request (§12.4)', () => {
  const ctxFor = (g: 'grow2of2' | 'grow2of3', current: Ceremony, next: Ceremony, change: ReturnType<typeof readChanges>['changes'][number]) => {
    const b = F[g].identityBefore
    const master = current.config.keys.find((k) => k.slot === 'master')!
    return {
      orgId: F.orgId,
      change,
      current,
      next,
      identity: { revision: BigInt(b.revision), nonce: BigInt(b.nonce), keyIds: b.keyIds, enabledKeyIds: b.enabledKeyIds },
      masterOnChain: { keyId: master.keyId, publicKey: current.result!.keys['master']!.groupPublicKey },
    }
  }

  it('part 1 passes review against the identity, and names exactly the master and the new slots', async () => {
    const { changes, state } = readForgeRoom(carried('grow2of3'), { room: F.room, eligible: () => true })
    for (const [g, prev] of [['grow2of2', F.solo.cid], ['grow2of3', F.grow2of2.cid]] as const) {
      const change = changes.find((c) => c.id === F[g].change)!
      const current = state.ceremonies[prev]!
      const next = state.ceremonies[F[g].cid]!
      const part = F[g].request.parts[0]!
      const d = await decodeIdentityUpdate(part.body.unsigned)
      const ctx = ctxFor(g, current, next, change)
      expect(reviewIdentityUpdate(d, part.body, ctx)).toEqual([])
      expect(part.body.requirements).toEqual(keyChangeRequirements(current, next))
      expect(reviewIdentityUpdate(d, part.body, { ...ctx, identity: { ...ctx.identity, revision: ctx.identity.revision + 1n } })).toContain("its revision is not the identity's next")
      expect(reviewIdentityUpdate(d, part.body, { ...ctx, identity: { ...ctx.identity, enabledKeyIds: [0] } })).toContain("it does not disable exactly the identity's enabled keys")
      expect(reviewIdentityUpdate(d, part.body, { ...ctx, masterOnChain: null })).toContain("it is not signed with the organization's current master key")
      expect(reviewIdentityUpdate(d, { ...part.body, signable: '00' }, ctx)).toContain("the bytes to sign are not the transition's")
      expect(rosterOfCeremony(F.orgId, next).threshold).toBe(2)
    }
  })

  it('the combined signatures verify under the group keys', () => {
    for (const g of ['grow2of2', 'grow2of3'] as const) {
      const part = F[g].request.parts[0]!
      for (const [key, v] of Object.entries(F[g].request.combined[0]!)) {
        const [cid, slot] = key.split('/') as [string, string]
        const groupKey = cid === F[g].cid ? F[g].keys[slot]!.groupPublicKey : g === 'grow2of2' ? F.solo.keys[slot]!.groupPublicKey : F.grow2of2.keys[slot]!.groupPublicKey
        expect(verify(v.signature, Buffer.from(part.body.signable, 'hex'), groupKey)).toBe(true)
      }
    }
    expect(envelopeId(F.grow2of2.request.parts[0]!.envelope)).toBe(F.grow2of2.request.parts[0]!.id)
  })
})

describe('the org slot (§12.2)', () => {
  it('merges phrase first writer wins and pointers last writer wins, in any order', () => {
    expect(mergeOrgDocs(F.slot.merge.a, F.slot.merge.b)).toEqual(F.slot.merge.merged)
    expect(orgSlotView(mergeOrgDocs(F.slot.merge.b, F.slot.merge.a)).phrase).toBe(alice.mnemonic)
    expect(orgSlotView(mergeOrgDocs(F.slot.tie.a, F.slot.tie.b)).phrase).toBe(orgSlotView(F.slot.tie.merged).phrase)
    expect(withPhrase(F.slot.merge.a, 'other', 1)).toBe(F.slot.merge.a)
  })

  it('creates a phrase once, reads it back, and a second device gets the same one', async () => {
    const p = fakePlatform()
    const id = alice.identity
    const ctx = (): OrgSlotContext => ({ port: p.port(id), identityId: id, keyId: 9, E: new Uint8Array(32).fill(4), networkKey: 'testnet' })
    let made = 0
    const gen = async () => `phrase-${++made}`
    expect(await getOrCreatePhrase(ctx(), gen)).toBe('phrase-1')
    expect(await getOrCreatePhrase(ctx(), gen)).toBe('phrase-1')
    expect(made).toBe(1)
    await setOrgPointer(ctx(), F.orgId, { room: F.room, cid: F.grow2of3.cid, organizer: alice.identity, label: 'Acme' })
    const read = await getOrCreatePhrase(ctx(), gen)
    expect(read).toBe('phrase-1')
    expect(orgSlotView(emptyDoc('org')).phrase).toBeNull()
  })
})
