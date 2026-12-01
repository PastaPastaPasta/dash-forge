// forge-contracts/fixtures/org/grow-v1.json: organizations made and grown in Forge
// (docs/design/organizations.md §12), built with forge-web's code (lib/org) on Forge's evo-sdk pin.
// Deterministic: fixed phrases, ids, times, entropy and nonces, so rerunning it gives the same file.
//   npm run grow    (in tools/org-vectors: regenerates the fixture through forge-web's test runner)
// forge-web's lib/org/grow-vectors.test.ts rebuilds it and compares; forge-core reads it to match.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { base58Encode } from '../../../forge-web/lib/auth/base58'
import { deriveAt } from '../../../forge-web/lib/auth/hd'
import { DEPLOYMENTS, forgeV2Ids, type ForgeIds } from '../../../forge-web/lib/deployments'
import { signShare } from '../../../forge-web/lib/org/bls'
import { ceremonyId, keySlots, type KeySlot } from '../../../forge-web/lib/org/ceremony'
import { participantKeys, seedFromMnemonic, type MemberKeys } from '../../../forge-web/lib/org/derive'
import { envelopeId, sealEnvelope, type Envelope } from '../../../forge-web/lib/org/envelope'
import { declaredOrgLink } from '../../../forge-web/lib/org/gate'
import {
  approveAll,
  ceremonyStep,
  configFor,
  identityUpdateBody,
  keyChangeTitle,
  readForgeRoom,
  rosterOfCeremony,
  sealChange,
  sealHello,
  setKeys,
  soloCeremony,
  type ForgeChange,
  type Hello,
  type LogEnvelope,
} from '../../../forge-web/lib/org/grow'
import { buildIdentityCreate, identityIdOfLock, signWithLockKey, signedIdentityUpdate, type LockProof } from '../../../forge-web/lib/org/identity-transition'
import { combine, recoverShares } from '../../../forge-web/lib/org/participant'
import { sealShare, signMemberProof } from '../../../forge-web/lib/org/platform'
import { makeNote } from '../../../forge-web/lib/org/requests'
import { rosterFields } from '../../../forge-web/lib/org/roster-fields'
import { requirementKey, type Ceremony, type ProposalBody, type RoomState } from '../../../forge-web/lib/org/state'
import { buildUnsigned, derivedFor, intentFor, signedTransition, type WriteSpec } from '../../../forge-web/lib/org/transition'
import { canonical, hex, sha256hex, unhex } from '../../../forge-web/lib/org/util'
import { emptyDoc } from '../../../forge-web/lib/user-sync/lww'
import { mergeOrgDocs, orgSlotView, pointerKey, withPhrase, withPointer } from '../../../forge-web/lib/user-sync/org-slot'

export const FIXTURE = fileURLToPath(new URL('../../../forge-contracts/fixtures/org/grow-v1.json', import.meta.url))
const DTI = fileURLToPath(new URL('../../../forge-contracts/fixtures/org/dti-2of3.json', import.meta.url))

const NETWORK = 'testnet'
const forge = forgeV2Ids(DEPLOYMENTS['testnet']) as Required<ForgeIds>
const enc = new TextEncoder()
const sha256 = (b: Uint8Array): Uint8Array => unhex(sha256hex(b))
const id32 = (label: string): string => base58Encode(sha256(enc.encode(`forge org grow vector: ${label}`)))
const fill = (n: number): Uint8Array => new Uint8Array(32).fill(n)
const T0 = Date.UTC(2026, 10, 30, 12, 0, 0)
const at = (s: number): string => new Date(T0 + s * 1000).toISOString()
const createdAt = (s: number): number => T0 + s * 1000

interface Person {
  readonly name: string
  readonly mnemonic: string
  readonly identity: string
  readonly seed: Uint8Array
  readonly keys: MemberKeys
}

const plainBody = (b: ProposalBody): Record<string, unknown> => JSON.parse(JSON.stringify(b)) as Record<string, unknown>

export async function growVectors(platformVersion: number): Promise<Record<string, unknown>> {
  const dti = JSON.parse(readFileSync(DTI, 'utf8')) as { members: { mnemonic: string }[] }
  const people: Person[] = ['alice', 'bob', 'carol'].map((name, i) => {
    const mnemonic = dti.members[i]!.mnemonic
    const seed = seedFromMnemonic(mnemonic, '')
    return { name, mnemonic, identity: id32(`${name} forge identity`), seed, keys: participantKeys(seed) }
  })
  const [alice, bob, carol] = people as [Person, Person, Person]

  // --- (a) 1 of 1 -------------------------------------------------------------------------------
  const lockProof: LockProof = { type: 'chain', height: 1_200_000, txid: hex(sha256(enc.encode('forge org grow vector: asset lock'))), vout: 0 }
  const orgId = await identityIdOfLock(lockProof)
  const room = orgId
  const lockPath = "m/44'/1'/17492'/1'/0'"
  const lockKey = await deriveAt(alice.mnemonic, lockPath, 'testnet' as never)
  const solo = soloCeremony({ seed: alice.seed, keys: alice.keys, room, network: NETWORK, label: 'Acme', name: alice.name, creator: alice.identity, change: '00000000000000a1', at: (i) => at(i) })
  const c1 = solo.state.ceremonies[solo.cid] as Ceremony
  const keys1 = setKeys(c1)
  const unsignedCreate = await buildIdentityCreate(lockProof, keys1)
  const slotOfKey = (c: Ceremony, keyId: number): string => c.config.keys.find((k) => k.keyId === keyId)!.slot
  const createPops = Object.fromEntries(keys1.map((k) => [k.keyId, signShare(solo.secrets[slotOfKey(c1, k.keyId)] as bigint, Buffer.from(unsignedCreate.signable, 'hex'))]))
  const signedCreate = await buildIdentityCreate(lockProof, keys1, createPops)
  if (signedCreate.signable !== unsignedCreate.signable || signedCreate.identityId !== orgId) throw new Error('identity create drifted')
  const wifKey = await wifToBytes(lockKey.wif)
  await signWithLockKey(signedCreate.st, wifKey, NETWORK)
  const profileLink1 = declaredOrgLink(NETWORK, 1, 1)
  const profileCreate: WriteSpec = { action: 'create', contractId: forge.meta, documentType: 'profile', data: { displayName: 'Acme', links: [profileLink1] } }
  const profileBuilt = await buildUnsigned(profileCreate, { ownerId: orgId, keyId: 2, nonce: 1n, platformVersion, entropy: fill(0x51) })
  const profileSigned = await signedTransition(profileBuilt.unsigned, signShare(solo.secrets['high'] as bigint, Buffer.from(profileBuilt.signable, 'hex')))
  const proofOf = (p: Person): string => hex(signMemberProof(p.keys.authSecret, NETWORK, orgId, p.identity))
  const shareNonce = Uint8Array.from({ length: 24 }, (_, i) => i)
  const sealedOf = (p: Person, cid: string, share: bigint): string => hex(sealShare(p.seed, NETWORK, orgId, cid, share, shareNonce))
  const names = ['change', 'hello', 'config', 'accept', 'dkg-commit', 'dkg-reveal', 'dkg-complete']
  const soloOut = {
    change: '00000000000000a1',
    envelopes: Object.fromEntries(solo.envelopes.map((e, i) => [names[i] ?? `extra${i}`, e])),
    envelopeIds: solo.envelopes.map(envelopeId),
    cid: solo.cid,
    keys: keyTable(c1),
    orgMember: { ownerId: alice.identity, authPub: alice.keys.authPub, proof: proofOf(alice) },
    orgShare: { cid: solo.cid, nonce: hex(shareNonce), sealed: sealedOf(alice, solo.cid, solo.secrets['high'] as bigint) },
    identityCreate: {
      assetLockProof: lockProof,
      lockKeyPath: lockPath,
      lockPublicKey: lockKey.publicKeyHex,
      identityId: orgId,
      unsigned: unsignedCreate.unsigned,
      signable: unsignedCreate.signable,
      pops: createPops,
      signed: hex(signedCreate.st.toBytes()),
    },
    profile: { spec: plainSpec(profileCreate), entropy: hex(fill(0x51)), nonce: '1', keyId: 2, documentId: profileBuilt.documentId, unsigned: profileBuilt.unsigned, signable: profileBuilt.signable, signed: hex(profileSigned.toBytes()) },
  }

  // The log so far: the creator's messages, carried by Platform in order.
  const log: LogEnvelope[] = solo.envelopes.map((e, i) => ({ envelope: e, ownerId: alice.identity, createdAt: createdAt(i) }))
  let clock = 100

  // --- (b) 1 of 1 → 2 of 2 (alice, bob) and (c) 2 of 2 → 2 of 3 (+ carol) --------------------
  const grow = async (p: {
    readonly change: string
    readonly author: Person
    readonly members: readonly Person[]
    readonly threshold: number
    readonly current: Ceremony
    readonly currentSigners: readonly Person[]
    readonly firstKeyId: number
    readonly identity: { revision: bigint; nonce: bigint; keyIds: number[]; enabledKeyIds: number[] }
    readonly roster: { readonly action: 'create' } | { readonly action: 'replace'; readonly documentId: string; readonly revision: bigint }
    readonly rosterNonce: bigint
    readonly profile: { readonly documentId: string; readonly revision: bigint; readonly data: Record<string, unknown> }
    readonly profileNonce: bigint
    readonly entropy: number
  }) => {
    const out: Record<string, unknown> = {}
    const post = (who: Person, e: Envelope): Envelope => {
      log.push({ envelope: e, ownerId: who.identity, createdAt: createdAt(clock++) })
      return e
    }
    const envelopes: { readonly from: string; readonly envelope: Envelope }[] = []
    const keep = (who: Person, e: Envelope): void => {
      post(who, e)
      envelopes.push({ from: who.name, envelope: e })
    }
    const room0 = room
    keep(p.author, sealChange(p.author.keys, room0, { change: p.change, network: NETWORK, label: 'Acme', threshold: p.threshold, members: p.members.map((m) => m.identity), keys: keySlots(p.firstKeyId) }, at(clock)))
    for (const m of p.members) keep(m, sealHello(m.keys, room0, m.name, p.change, at(clock)))
    const eligible = (author: string): boolean => p.current.config.participants.some((x) => x.authPub === author)
    let read = readForgeRoom(log, { room: room0, eligible })
    let change = read.changes.find((c) => c.id === p.change) as ForgeChange
    const hellos = change.hellos as Hello[]
    if (hellos.some((h) => h === null)) throw new Error('a hello is missing')
    const config = configFor(change, hellos, room0, at(clock))
    keep(p.author, sealEnvelope(p.author.keys, room0, 'config', { config }, at(clock)))
    const cid = ceremonyId(config)
    read = readForgeRoom(log, { room: room0, eligible })
    for (let round = 0; read.state.ceremonies[cid]?.status !== 'complete'; round++) {
      if (round > 10) throw new Error('the ceremony did not finish')
      for (const m of p.members) {
        const step = ceremonyStep(m.seed, m.keys, room0, read.state, cid, at(clock))
        for (const e of step.envelopes) keep(m, e)
        read = readForgeRoom(log, { room: room0, eligible })
      }
    }
    change = read.changes.find((c) => c.id === p.change) as ForgeChange
    const next = read.state.ceremonies[cid] as Ceremony
    out['change'] = p.change
    out['envelopes'] = envelopes
    out['cid'] = cid
    out['keys'] = keyTable(next)
    out['pubShares'] = Object.fromEntries(next.config.keys.map((k) => [k.slot, next.config.participants.map((x) => next.result!.keys[k.slot]!.publicShares[x.index])]))
    out['identityBefore'] = { revision: p.identity.revision.toString(), nonce: p.identity.nonce.toString(), keyIds: p.identity.keyIds, enabledKeyIds: p.identity.enabledKeyIds }

    // The key-change request: identity update, roster, profile (§12.4).
    const of = 3
    const part1 = await identityUpdateBody({ orgId, network: NETWORK, change, current: p.current, next, identity: p.identity, of })
    const roster = rosterOfCeremony(orgId, next)
    const high = next.config.keys.find((k) => k.slot === 'high')!
    const signer = { keyId: high.keyId, cid, slot: 'high' }
    const docPart = async (spec: WriteSpec, nonce: bigint, seq: number, entropy?: Uint8Array): Promise<ProposalBody> => {
      const built = await buildUnsigned(spec, { ownerId: orgId, keyId: high.keyId, nonce, platformVersion, ...(entropy ? { entropy } : {}) })
      return {
        network: NETWORK,
        unsigned: built.unsigned,
        signable: built.signable,
        requirements: [{ cid, slot: 'high' }],
        intent: intentFor(spec, built, { ownerId: orgId, nonce, signer }) as ProposalBody['intent'],
        derived: derivedFor(spec, built),
        note: makeNote({ group: p.change, seq, of, title: keyChangeTitle(next) }),
      }
    }
    const rosterData = { ...rosterFields(roster) }
    const rosterSpec: WriteSpec =
      p.roster.action === 'create'
        ? { action: 'create', contractId: forge.org, documentType: 'org', data: rosterData }
        : { action: 'replace', contractId: forge.org, documentType: 'org', documentId: p.roster.documentId, revision: p.roster.revision, data: rosterData }
    const profileData = { ...p.profile.data, links: [declaredOrgLink(NETWORK, next.config.threshold, next.config.participants.length)] }
    const profileSpec: WriteSpec = { action: 'replace', contractId: forge.meta, documentType: 'profile', documentId: p.profile.documentId, revision: p.profile.revision, data: profileData }
    const bodies = [part1, await docPart(rosterSpec, p.rosterNonce, 1, fill(p.entropy)), await docPart(profileSpec, p.profileNonce, 2)]
    const proposals = bodies.map((b, i) => sealEnvelope(p.author.keys, room0, 'proposal', b as unknown as Record<string, unknown>, at(clock + i)))
    clock += proposals.length
    for (const e of proposals) post(p.author, e)
    let s: RoomState = readForgeRoom(log, { room: room0, eligible }).state
    const approvals: Record<string, Envelope[]> = {}
    const signers = [...new Set([p.author, ...p.members, ...p.currentSigners])]
    for (const who of signers) {
      const mine: Envelope[] = []
      for (const [i, e] of proposals.entries()) {
        const body = bodies[i]!
        const holds = body.requirements.some((r) => s.ceremonies[r.cid]?.config.participants.some((x) => x.authPub === who.keys.authPub))
        if (!holds) continue
        const a = approveAll(who.seed, who.keys, room0, s, envelopeId(e), body, at(clock))
        mine.push(post(who, a))
      }
      clock++
      if (mine.length) approvals[who.name] = mine
      s = readForgeRoom(log, { room: room0, eligible }).state
    }
    const statuses = proposals.map((e) => s.proposals[envelopeId(e)]!.status)
    if (statuses.some((x) => x !== 'ready')) throw new Error(`key change not ready: ${statuses.join(',')}`)
    const combined = proposals.map((e) => Object.fromEntries(Object.entries(combine(s, envelopeId(e))).map(([k, v]) => [k, { signature: v.signature, signers: v.signers }])))
    const masterKey = requirementKey(part1.requirements[0]!)
    const pops = Object.fromEntries(next.config.keys.map((k) => [k.keyId, combined[0]![requirementKey({ cid, slot: k.slot })]!.signature]))
    const signedUpdate = await signedIdentityUpdate(part1.unsigned, combined[0]![masterKey]!.signature, pops)
    const signedDocs = await Promise.all([1, 2].map(async (i) => hex((await signedTransition(bodies[i]!.unsigned, combined[i]![requirementKey({ cid, slot: 'high' })]!.signature)).toBytes())))
    out['request'] = {
      title: keyChangeTitle(next),
      parts: proposals.map((e, i) => ({ id: envelopeId(e), envelope: e, body: plainBody(bodies[i]!) })),
      approvals,
      combined,
      pops,
      signed: { identityUpdate: hex(signedUpdate.toBytes()), roster: signedDocs[0], profile: signedDocs[1] },
      roster: { spec: plainSpec(rosterSpec), nonce: p.rosterNonce.toString(), entropy: p.roster.action === 'create' ? hex(fill(p.entropy)) : null, documentId: (bodies[1]!.derived as { documentId: string }).documentId },
      profile: { spec: plainSpec(profileSpec), nonce: p.profileNonce.toString() },
    }
    out['orgShares'] = Object.fromEntries(
      p.members.map((m) => {
        const share = recoverShares(m.seed, m.keys, s, cid).shares['high'] as bigint
        return [m.name, { cid, nonce: hex(shareNonce), sealed: sealedOf(m, cid, share) }]
      }),
    )
    return { out, next, rosterDoc: (bodies[1]!.derived as { documentId: string }).documentId, profileData }
  }

  const g2 = await grow({
    change: '00000000000000b2',
    author: alice,
    members: [alice, bob],
    threshold: 2,
    current: c1,
    currentSigners: [alice],
    firstKeyId: 4,
    identity: { revision: 0n, nonce: 0n, keyIds: [0, 1, 2, 3], enabledKeyIds: [0, 1, 2, 3] },
    roster: { action: 'create' },
    rosterNonce: 1n,
    profile: { documentId: profileBuilt.documentId, revision: 1n, data: { displayName: 'Acme', links: [profileLink1] } },
    profileNonce: 2n,
    entropy: 0x52,
  })
  const g3 = await grow({
    change: '00000000000000c3',
    author: alice,
    members: [alice, bob, carol],
    threshold: 2,
    current: g2.next,
    currentSigners: [alice, bob],
    firstKeyId: 8,
    identity: { revision: 1n, nonce: 1n, keyIds: [0, 1, 2, 3, 4, 5, 6, 7], enabledKeyIds: [4, 5, 6, 7] },
    roster: { action: 'replace', documentId: g2.rosterDoc, revision: 1n },
    rosterNonce: 2n,
    profile: { documentId: profileBuilt.documentId, revision: 2n, data: g2.profileData },
    profileNonce: 3n,
    entropy: 0x53,
  })

  // --- (d) the forge-user `org` slot ----------------------------------------------------------
  const pointer = { room, cid: g3.next.cid, organizer: alice.identity, label: 'Acme' }
  const slot = withPointer(withPhrase(emptyDoc('org'), alice.mnemonic, createdAt(1)), orgId, pointer, createdAt(2))
  const deviceA = withPhrase(emptyDoc('org'), alice.mnemonic, createdAt(10))
  const deviceB = withPointer(withPhrase(emptyDoc('org'), bob.mnemonic, createdAt(11)), orgId, pointer, createdAt(12))
  const merged = mergeOrgDocs(deviceA, deviceB)
  if (orgSlotView(merged).phrase !== alice.mnemonic || canonicalOf(mergeOrgDocs(deviceB, deviceA)) !== canonicalOf(merged)) throw new Error('first writer did not win')
  const tie = { a: withPhrase(emptyDoc('org'), bob.mnemonic, createdAt(20)), b: withPhrase(emptyDoc('org'), alice.mnemonic, createdAt(20)) }

  return {
    description: 'Organizations made and grown in Forge (docs/design/organizations.md §12): a 1-of-1 creation, 1 of 1 → 2 of 2, 2 of 2 → 2 of 3, and the forge-user org slot. Generated by tools/org-vectors/grow/vectors.ts with forge-web/lib/org; deterministic.',
    network: NETWORK,
    platformVersion,
    contracts: { core: forge.core, meta: forge.meta, org: forge.org },
    orgId,
    room,
    members: people.map((p) => ({ name: p.name, mnemonic: p.mnemonic, passphrase: '', identity: p.identity, authPub: p.keys.authPub, transportPub: p.keys.transportPub, memberProof: proofOf(p) })),
    times: { first: at(0), stepSeconds: 1, note: 'envelope i of the creation is at first + i s; growth envelopes continue at first + 100 s, one second per posting round' },
    solo: soloOut,
    grow2of2: g2.out,
    grow2of3: g3.out,
    slot: {
      plaintext: slot,
      pointerKey: pointerKey(orgId),
      merge: { a: deviceA, b: deviceB, merged, rule: 'phrase: lowest at wins (ties: lower value); other entries: highest at wins' },
      tie: { ...tie, merged: mergeOrgDocs(tie.a, tie.b) },
    },
  }
}

function keyTable(c: Ceremony): Record<string, KeySlot & { groupPublicKey: string }> {
  return Object.fromEntries(c.config.keys.map((k) => [k.slot, { ...k, groupPublicKey: c.result!.keys[k.slot]!.groupPublicKey }]))
}

function plainSpec(spec: WriteSpec): unknown {
  const plain = (v: unknown): unknown =>
    v instanceof Uint8Array ? hex(v) : typeof v === 'bigint' ? v.toString() : Array.isArray(v) ? v.map(plain) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v
  return plain(spec)
}

const canonicalOf = canonical

async function wifToBytes(wif: string): Promise<Uint8Array> {
  const { wifBytes } = await import('../../../forge-web/lib/auth/asset-lock')
  return wifBytes(wif)
}
