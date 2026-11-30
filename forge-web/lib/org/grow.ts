/**
 * Organizations made and grown inside Forge (docs/design/organizations.md §12): the `change` and
 * `hello` envelopes, reading ceremonies from the members' `orgMessage` logs, a participant's next
 * ceremony step, the key-change request and its review, and the 1-of-1 creation. Pure, apart from
 * building transitions with evo-sdk.
 */

import { base58Decode } from '../auth/base58'
import { signShare } from './bls'
import {
  FORGE_MAX_PARTICIPANTS,
  buildCompletion,
  buildReveal,
  ceremonyId,
  isDtiNetwork,
  keySlots,
  makeConfig,
  participantIndex,
  receiveShares,
  revealDigest,
  validateConfig,
  type CeremonyConfig,
  type KeySlot,
  type Participant,
} from './ceremony'
import type { MemberKeys } from './derive'
import { boxContext, boxEvidence, envelopeId, sealEnvelope, type Envelope } from './envelope'
import { buildIdentityUpdate, type DecodedIdentityUpdate, type IdentityKey } from './identity-transition'
import { makeNote } from './requests'
import { rosterMismatch, type Roster } from './roster-fields'
import { recoverShares } from './participant'
import { reduce, requirementKey, type Ceremony, type ProposalBody, type Requirement, type RoomState } from './state'
import { assert, canonical, getOwn, isHex, isObject, unhex } from './util'

export const CHANGE_ID = /^[0-9a-f]{16}$/
export const CEREMONY_TYPES: ReadonlySet<string> = new Set(['change', 'hello', 'config', 'accept', 'dkg-commit', 'dkg-reveal', 'dkg-complete', 'dkg-complaint'])
const ID = /^[1-9A-HJ-NP-Za-km-z]{42,44}$/

export interface ChangeBody {
  readonly forge: 1
  readonly change: string
  readonly network: string
  readonly label: string
  readonly threshold: number
  readonly members: readonly string[]
  readonly keys: readonly KeySlot[]
}

const isIdentity = (s: unknown): s is string => {
  if (typeof s !== 'string' || !ID.test(s)) return false
  try {
    return base58Decode(s).length === 32
  } catch {
    return false
  }
}

export function validChangeBody(b: unknown): b is ChangeBody {
  if (!isObject(b) || b['forge'] !== 1 || typeof b['change'] !== 'string' || !CHANGE_ID.test(b['change'])) return false
  if (!isDtiNetwork(b['network']) || typeof b['label'] !== 'string' || b['label'].length < 1 || b['label'].length > 120) return false
  const members = b['members']
  if (!Array.isArray(members) || members.length < 1 || members.length > FORGE_MAX_PARTICIPANTS || !members.every(isIdentity) || new Set(members).size !== members.length) return false
  const t = b['threshold']
  if (!Number.isSafeInteger(t) || (t as number) < 1 || (t as number) > members.length) return false
  const keys = b['keys']
  if (!Array.isArray(keys) || keys.length !== 4) return false
  const first = (keys[0] as KeySlot | undefined)?.keyId
  if (!Number.isSafeInteger(first) || (first as number) < 0 || (first as number) > 996) return false
  return canonical(keys) === canonical(keySlots(first as number))
}

export function newChangeId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** The key ids a change gives the new set: 0 at creation, else one above the highest on the identity (§12.3). */
export const firstKeyId = (identityKeyIds: readonly number[]): number => (identityKeyIds.length === 0 ? 0 : Math.max(...identityKeyIds) + 1)

export function sealChange(keys: MemberKeys, room: string, body: Omit<ChangeBody, 'forge'>, at?: string): Envelope {
  const full: ChangeBody = { forge: 1, change: body.change, network: body.network, label: body.label, threshold: body.threshold, members: [...body.members], keys: body.keys.map((k) => ({ ...k })) }
  assert(validChangeBody(full), 'not a valid change')
  return sealEnvelope(keys, room, 'change', full as unknown as Record<string, unknown>, at)
}

export function sealHello(keys: MemberKeys, room: string, name: string, change: string, at?: string): Envelope {
  return sealEnvelope(keys, room, 'hello', { name: name.slice(0, 64), transportPub: keys.transportPub, change }, at)
}

/** One envelope with the Forge identity whose log carried it and when Platform first did. */
export interface LogEnvelope {
  readonly envelope: Envelope
  readonly ownerId: string
  readonly createdAt: number
}

export interface Hello {
  readonly identity: string
  readonly authPub: string
  readonly name: string
  readonly transportPub: string
  readonly envelope: string
}

export interface ForgeChange {
  readonly id: string
  readonly envelope: string
  readonly author: string
  readonly authorIdentity: string
  readonly createdAt: number
  readonly body: ChangeBody
  /** Each member's hello, in `members` order; null while missing. */
  readonly hellos: readonly (Hello | null)[]
  readonly config: string | null
  readonly cid: string | null
}

const byTime = (a: LogEnvelope, b: LogEnvelope): number => a.createdAt - b.createdAt || (envelopeId(a.envelope) < envelopeId(b.envelope) ? -1 : 1)

export interface ReadChangesOptions {
  readonly room: string
  /** Whether a change by `author` (posted from `identity`) counts: a member of the current set, or anyone at creation. */
  readonly eligible: (author: string, identity: string) => boolean
}

/** The config a change's author must post once every member's hello is visible (§12.3). */
export function configFor(change: Pick<ForgeChange, 'author' | 'body'>, hellos: readonly Hello[], room: string, createdAt: string): CeremonyConfig {
  return makeConfig(
    {
      room,
      network: change.body.network,
      label: change.body.label,
      threshold: change.body.threshold,
      organizer: change.author,
      participants: hellos.map((h) => ({ name: h.name, authPub: h.authPub, transportPub: h.transportPub })),
      keys: change.body.keys,
      createdAt,
    },
    { forge: true },
  )
}

function configMatches(config: CeremonyConfig, change: Omit<ForgeChange, 'config' | 'cid'>, room: string): boolean {
  if (config.room !== room || config.organizer !== change.author || config.network !== change.body.network) return false
  if (config.label !== change.body.label || config.threshold !== change.body.threshold || canonical(config.keys) !== canonical(change.body.keys)) return false
  if (config.participants.length !== change.body.members.length) return false
  return config.participants.every((p: Participant, i) => {
    const h = change.hellos[i]
    return h !== null && h !== undefined && p.index === i + 1 && p.name === h.name && p.authPub === h.authPub && p.transportPub === h.transportPub
  })
}

/**
 * The Forge changes the logs carry, each with its members' hellos and its valid config (§12.3),
 * and the ids of those configs, which `reduce` reads with Forge's bounds.
 */
export function readChanges(log: readonly LogEnvelope[], opts: ReadChangesOptions): { changes: ForgeChange[]; forgeConfigs: Set<string> } {
  const sorted = [...log].filter((e) => e.envelope.room === opts.room).sort(byTime)
  const changes = new Map<string, Omit<ForgeChange, 'config' | 'cid'>>()
  for (const e of sorted) {
    const b = e.envelope.body
    if (e.envelope.type !== 'change' || !validChangeBody(b) || changes.has(b.change) || !opts.eligible(e.envelope.from, e.ownerId)) continue
    if (!b.members.includes(e.ownerId)) continue
    changes.set(b.change, { id: b.change, envelope: envelopeId(e.envelope), author: e.envelope.from, authorIdentity: e.ownerId, createdAt: e.createdAt, body: b, hellos: b.members.map(() => null) })
  }
  for (const e of sorted) {
    const b = e.envelope.body
    if (e.envelope.type !== 'hello' || typeof b['change'] !== 'string') continue
    const c = changes.get(b['change'])
    if (!c || typeof b['name'] !== 'string' || b['name'].length > 64 || !isHex(b['transportPub'], 32)) continue
    const i = c.body.members.indexOf(e.ownerId)
    if (i < 0 || c.hellos[i] !== null) continue
    if (c.hellos.some((h) => h !== null && (h.authPub === e.envelope.from || h.transportPub === b['transportPub']))) continue
    ;(c.hellos as (Hello | null)[])[i] = { identity: e.ownerId, authPub: e.envelope.from, name: b['name'], transportPub: b['transportPub'] as string, envelope: envelopeId(e.envelope) }
  }
  const out: ForgeChange[] = []
  const forgeConfigs = new Set<string>()
  for (const c of changes.values()) {
    let found: { id: string; cid: string } | null = null
    for (const e of sorted) {
      if (found || e.envelope.type !== 'config' || e.envelope.from !== c.author) continue
      try {
        const config = validateConfig(e.envelope.body['config'], { forge: true })
        if (configMatches(config, c, opts.room)) found = { id: envelopeId(e.envelope), cid: ceremonyId(config) }
      } catch {
        /* not this change's config */
      }
    }
    if (found) forgeConfigs.add(found.id)
    out.push({ ...c, config: found?.id ?? null, cid: found?.cid ?? null })
  }
  return { changes: out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)), forgeConfigs }
}

/** The logs read together (§10.2 step 4, §12.3): changes, and the room state with their ceremonies. */
export function readForgeRoom(log: readonly LogEnvelope[], opts: ReadChangesOptions & { readonly ceremonies?: readonly Ceremony[] }): { changes: ForgeChange[]; state: RoomState } {
  const { changes, forgeConfigs } = readChanges(log, opts)
  const first = new Map<string, LogEnvelope>()
  for (const e of [...log].sort(byTime)) {
    const id = envelopeId(e.envelope)
    if (!first.has(id)) first.set(id, e)
  }
  const ordered = [...first.entries()]
  const state = reduce(
    ordered.map(([, e]) => e.envelope),
    { room: opts.room, forgeConfigs, carriedAt: new Map(ordered.map(([id, e]) => [id, new Date(e.createdAt).toISOString()])), ...(opts.ceremonies ? { ceremonies: opts.ceremonies } : {}) },
  )
  return { changes, state }
}

export type CeremonyAction = 'commit' | 'wait-commits' | 'reveal' | 'wait-reveals' | 'complete' | 'complain' | 'wait-completes' | 'done'

/**
 * What this participant posts next in ceremony `cid` (§12.3, dti `nextCeremonyStep`): `accept` and
 * `dkg-commit` together once the config is there, `dkg-reveal` once every commit is, `dkg-complete`
 * (or complaints with evidence) once every reveal is. Deterministic from the seed.
 */
export function ceremonyStep(seed: Uint8Array, keys: MemberKeys, room: string, state: RoomState, cid: string, at?: string): { action: CeremonyAction; envelopes: Envelope[] } {
  const c = getOwn(state.ceremonies, cid)
  assert(c, `unknown ceremony ${cid}`)
  const me = participantIndex(c.config, keys.authPub)
  assert(me, 'you are not a participant in this ceremony')
  const n = c.config.participants.length
  const seal = (type: string, body: Record<string, unknown>): Envelope => sealEnvelope(keys, room, type, body, at)
  const commits = c.raw.commits
  const has = (o: Record<number, unknown> | undefined): boolean => o !== undefined && Object.hasOwn(o, me)
  const all = (o: Record<number, unknown[]>): boolean => c.config.participants.every((p) => (o[p.index] ?? []).length > 0)
  if (c.status === 'complete') return { action: 'done', envelopes: [] }
  if (!has(commits)) {
    const reveal = buildReveal(seed, keys, c.config, cid)
    const envelopes = has(c.raw.accepts) ? [] : [seal('accept', { cid })]
    return { action: 'commit', envelopes: [...envelopes, seal('dkg-commit', { cid, digest: revealDigest(reveal) })] }
  }
  if (!all(commits)) return { action: 'wait-commits', envelopes: [] }
  if (!has(c.raw.reveals)) {
    const reveal = buildReveal(seed, keys, c.config, cid)
    assert((commits[me] ?? []).includes(revealDigest(reveal)), 'my reveal no longer matches my commitment (wrong phrase?)')
    return { action: 'reveal', envelopes: [seal('dkg-reveal', { cid, reveal })] }
  }
  const reveals = validRevealsByIndex(c)
  if (Object.keys(reveals).length < n) return { action: 'wait-reveals', envelopes: [] }
  if (!has(c.raw.completes) && !has(c.raw.complaints)) {
    const complaints = complaintsAgainst(seed, keys, c.config, cid, reveals)
    if (complaints.length) return { action: 'complain', envelopes: complaints.map((x) => seal('dkg-complaint', { cid, ...x })) }
    const { shares } = receiveShares(seed, keys, c.config, cid, reveals)
    const digests = Object.fromEntries(Object.entries(reveals).map(([i, r]) => [i, revealDigest(r)]))
    return { action: 'complete', envelopes: [seal('dkg-complete', buildCompletion(c.config, cid, reveals, digests, shares) as unknown as Record<string, unknown>)] }
  }
  return { action: 'wait-completes', envelopes: [] }
}

/** Each participant's first reveal that matches its commitment (dti's choice before completion). */
function validRevealsByIndex(c: Ceremony): Record<number, import('./ceremony').Reveal> {
  const out: Record<number, import('./ceremony').Reveal> = {}
  for (const p of c.config.participants) {
    const commits = c.raw.commits[p.index] ?? []
    const r = (c.raw.reveals[p.index] ?? []).find((x) => commits.includes(revealDigest(x)))
    if (r) out[p.index] = r as import('./ceremony').Reveal
  }
  return out
}

function complaintsAgainst(seed: Uint8Array, keys: MemberKeys, config: CeremonyConfig, cid: string, reveals: Readonly<Record<number, import('./ceremony').Reveal>>): Record<string, unknown>[] {
  const { problems } = receiveShares(seed, keys, config, cid, reveals)
  if (!problems.length) return []
  const me = participantIndex(config, keys.authPub) as number
  const out: Record<string, unknown>[] = []
  for (const p of config.participants) {
    if (p.index === me) continue
    for (const { slot } of config.keys) {
      if (!problems.some((x) => x.startsWith(`${slot}:`) && x.includes(` ${p.index} `) || x === `${slot}: no reveal from ${p.index}`)) continue
      const ctx = boxContext({ cid, slot, from: p.index, to: me, fromTransport: p.transportPub, toTransport: keys.transportPub })
      out.push({ against: p.index, slot, reason: 'share does not check out', evidence: boxEvidence(keys.transportSecret, p.transportPub, ctx) })
    }
  }
  return out
}

/** The ceremony's four group keys as identity keys, in slot order. */
export function setKeys(c: Ceremony): IdentityKey[] {
  assert(c.status === 'complete' && c.result, 'the ceremony is not complete')
  return c.config.keys.map((k) => ({ keyId: k.keyId, purpose: k.purpose, securityLevel: k.securityLevel, publicKey: c.result!.keys[k.slot]!.groupPublicKey }))
}

/** The roster (`org` fields) of a completed Forge ceremony: the `high` slot's key and shares. */
export function rosterOfCeremony(orgId: string, c: Ceremony, relay: string | null = null): Roster {
  assert(c.status === 'complete' && c.result, 'the ceremony is not complete')
  const high = c.config.keys.find((k) => k.purpose === 'AUTHENTICATION' && k.securityLevel === 'HIGH')
  assert(high, 'the ceremony has no HIGH authentication key')
  const keys = c.result.keys[high.slot]!
  return {
    source: 'ceremony',
    orgId,
    room: c.config.room,
    relay,
    cid: c.cid,
    keyId: high.keyId,
    slot: high.slot,
    groupKey: keys.groupPublicKey,
    threshold: c.config.threshold,
    members: c.config.participants.map((p) => p.authPub),
    pubShares: c.config.participants.map((p) => keys.publicShares[p.index] as string),
    label: c.config.label,
    names: c.config.participants.map((p) => p.name),
  }
}

/** The key change's requirements (§12.4): the current master, then the new set's four slots. */
export function keyChangeRequirements(current: Ceremony, next: Ceremony): Requirement[] {
  const master = current.config.keys.find((k) => k.purpose === 'AUTHENTICATION' && k.securityLevel === 'MASTER')
  assert(master, 'the current key set has no master key')
  return [{ cid: current.cid, slot: master.slot }, ...next.config.keys.map((k) => ({ cid: next.cid, slot: k.slot }))]
}

export interface IdentityFacts {
  readonly revision: bigint
  readonly nonce: bigint
  /** Every key id on the identity (enabled or not). */
  readonly keyIds: readonly number[]
  readonly enabledKeyIds: readonly number[]
}

export interface KeyChangePart {
  readonly body: ProposalBody
}

/** Part 1 of the key change (§12.4): the IdentityUpdate as a proposal body. */
export async function identityUpdateBody(p: {
  readonly orgId: string
  readonly network: string
  readonly change: ForgeChange
  readonly current: Ceremony
  readonly next: Ceremony
  readonly identity: IdentityFacts
  readonly of: number
}): Promise<ProposalBody> {
  const master = p.current.config.keys.find((k) => k.securityLevel === 'MASTER' && k.purpose === 'AUTHENTICATION')
  assert(master, 'the current key set has no master key')
  const addKeys = setKeys(p.next)
  const disableKeyIds = [...p.identity.enabledKeyIds].sort((a, b) => a - b)
  const revision = p.identity.revision + 1n
  const nonce = p.identity.nonce + 1n
  const built = await buildIdentityUpdate({ identityId: p.orgId, revision, nonce, addKeys, disableKeyIds, signerKeyId: master.keyId })
  const slotOf = (keyId: number): string => p.next.config.keys.find((k) => k.keyId === keyId)!.slot
  return {
    network: p.network,
    unsigned: built.unsigned,
    signable: built.signable,
    requirements: keyChangeRequirements(p.current, p.next),
    intent: {
      type: 'identity-update',
      userFeeIncrease: 0,
      identityId: p.orgId,
      revision: revision.toString(),
      nonce: nonce.toString(),
      addKeys: addKeys.map((k) => ({ cid: p.next.cid, slot: slotOf(k.keyId), keyId: k.keyId, purpose: k.purpose, securityLevel: k.securityLevel, publicKey: k.publicKey })),
      disableKeyIds,
      signer: { keyId: master.keyId, cid: p.current.cid, slot: master.slot },
    },
    derived: {},
    note: makeNote({ group: p.change.id, seq: 0, of: p.of, title: keyChangeTitle(p.next) }),
  }
}

export const keyChangeTitle = (next: Ceremony): string => `Change signers to ${next.config.threshold} of ${next.config.participants.length}`

/** Whether the new set may publish an `org` roster: the contract needs 2 ≤ t and 2 ≤ n (§12.4 part 2). */
export const rosterAllowed = (c: Pick<Ceremony, 'config'>): boolean => c.config.threshold >= 2 && c.config.participants.length >= 2

export interface KeyChangeReview {
  readonly orgId: string
  readonly change: ForgeChange
  readonly current: Ceremony
  readonly next: Ceremony
  readonly identity: IdentityFacts
  /** The current master key as the identity holds it (enabled), or null. */
  readonly masterOnChain: { readonly keyId: number; readonly publicKey: string } | null
}

/** What review finds wrong with part 1 of a key change (§12.4 Review), in words both clients share. */
export function reviewIdentityUpdate(d: DecodedIdentityUpdate | null, body: ProposalBody, ctx: KeyChangeReview): string[] {
  if (d === null) return ['it is not an identity update']
  const problems: string[] = []
  const master = ctx.current.config.keys.find((k) => k.securityLevel === 'MASTER' && k.purpose === 'AUTHENTICATION')
  if (!d.canonical) problems.push('its bytes do not re-encode to themselves')
  if (d.identityId !== ctx.orgId) problems.push('it changes another identity, not the organization')
  if (d.userFeeIncrease !== 0) problems.push('it raises the fee')
  if (!d.signatureEmpty || d.addKeys.some((k) => k.signed)) problems.push('it already carries a signature')
  if (d.signable !== body.signable) problems.push("the bytes to sign are not the transition's")
  const currentMaster = master && ctx.current.result?.keys[master.slot]?.groupPublicKey
  if (!master || d.signaturePublicKeyId !== master.keyId || ctx.masterOnChain === null || ctx.masterOnChain.keyId !== master.keyId || ctx.masterOnChain.publicKey !== currentMaster) {
    problems.push("it is not signed with the organization's current master key")
  }
  if (d.revision !== ctx.identity.revision + 1n) problems.push("its revision is not the identity's next")
  if (d.nonce !== ctx.identity.nonce + 1n) problems.push("its nonce is not the identity's next")
  let want: IdentityKey[] = []
  try {
    want = setKeys(ctx.next)
  } catch {
    problems.push('its new keys are not from a finished key ceremony')
  }
  const got = d.addKeys.map((k) => ({ keyId: k.keyId, purpose: k.purpose, securityLevel: k.securityLevel, publicKey: k.publicKey }))
  if (canonical(got) !== canonical(want) || d.addKeys.some((k) => k.keyType !== 1 || k.readOnly || k.bounded) || canonical(ctx.change.body.keys.map((k) => k.keyId)) !== canonical(got.map((k) => k.keyId))) {
    problems.push("its new keys are not the new key set's")
  }
  const enabled = [...ctx.identity.enabledKeyIds].sort((a, b) => a - b)
  if (canonical([...d.disableKeyIds].sort((a, b) => a - b)) !== canonical(enabled)) problems.push("it does not disable exactly the identity's enabled keys")
  if (canonical(body.requirements) !== canonical(keyChangeRequirements(ctx.current, ctx.next))) problems.push('it asks for signatures from other keys than the key change needs')
  return problems
}

/** Whether a key change's part 1 is on Platform (§12.4 Done): the revision reached and the four keys enabled with the group keys. */
export function identityUpdateLanded(next: Ceremony, onChain: { readonly revision: bigint; readonly keys: readonly { readonly keyId: number; readonly publicKey: string; readonly enabled: boolean }[] }, revision: bigint): boolean {
  if (onChain.revision < revision) return false
  try {
    return setKeys(next).every((k) => onChain.keys.some((x) => x.keyId === k.keyId && x.enabled && x.publicKey === k.publicKey))
  } catch {
    return false
  }
}

/** The roster check of part 2 against the new set (§10.5, §12.4). */
export function rosterProblem(next: Roster, data: Readonly<Record<string, unknown>>): string | null {
  return rosterMismatch(next, data)
}

/**
 * The approve envelope for one proposal: a share for every requirement whose ceremony this member is
 * in (old master and new slots alike), from the full transcripts in `state` (§12.4 Signing).
 */
export function approveAll(seed: Uint8Array, keys: MemberKeys, room: string, state: RoomState, proposalId: string, body: ProposalBody, at?: string): Envelope {
  const message = unhex(body.signable)
  const shares: Record<string, { index: number; share: string }> = {}
  const recovered = new Map<string, { index: number; shares: Record<string, bigint> }>()
  for (const r of body.requirements) {
    const c = getOwn(state.ceremonies, r.cid)
    if (!c || !participantIndex(c.config, keys.authPub)) continue
    let mine = recovered.get(r.cid)
    if (!mine) {
      mine = recoverShares(seed, keys, state, r.cid)
      recovered.set(r.cid, mine)
    }
    const share = mine.shares[r.slot]
    assert(share !== undefined, `slot ${r.slot} not in ceremony ${r.cid.slice(0, 12)}`)
    shares[requirementKey(r)] = { index: mine.index, share: signShare(share, message) }
  }
  assert(Object.keys(shares).length, 'you hold no share for any key this proposal needs')
  return sealEnvelope(keys, room, 'approve', { proposalId, shares }, at)
}

export interface SoloCreation {
  readonly envelopes: readonly Envelope[]
  readonly cid: string
  readonly state: RoomState
  /** The member's secret key of each slot (t = 1: the share is the key). */
  readonly secrets: Readonly<Record<string, bigint>>
}

/**
 * The 1-of-1 ceremony of a new organization (§12.5 step 3), computed locally: change, hello, config,
 * accept, commit, reveal, complete. `at(i)` dates the i-th envelope.
 */
export function soloCeremony(p: {
  readonly seed: Uint8Array
  readonly keys: MemberKeys
  readonly room: string
  readonly network: string
  readonly label: string
  readonly name: string
  readonly creator: string
  readonly change: string
  readonly at: (i: number) => string
}): SoloCreation {
  const change = sealChange(p.keys, p.room, { change: p.change, network: p.network, label: p.label, threshold: 1, members: [p.creator], keys: keySlots(0) }, p.at(0))
  const hello = sealHello(p.keys, p.room, p.name, p.change, p.at(1))
  const config = configFor({ author: p.keys.authPub, body: change.body as unknown as ChangeBody }, [{ identity: p.creator, authPub: p.keys.authPub, name: p.name.slice(0, 64), transportPub: p.keys.transportPub, envelope: '' }], p.room, p.at(2))
  const envelopes: Envelope[] = [change, hello, sealEnvelope(p.keys, p.room, 'config', { config }, p.at(2))]
  const cid = ceremonyId(config)
  const forgeConfigs = new Set([envelopeId(envelopes[2] as Envelope)])
  let state = reduce(envelopes, { room: p.room, forgeConfigs })
  for (let step = 3; state.ceremonies[cid]?.status !== 'complete'; step++) {
    const next = ceremonyStep(p.seed, p.keys, p.room, state, cid, p.at(step))
    assert(next.envelopes.length > 0, `the ceremony stopped at ${next.action}`)
    envelopes.push(...next.envelopes)
    state = reduce(envelopes, { room: p.room, forgeConfigs })
  }
  const { shares } = recoverShares(p.seed, p.keys, state, cid)
  return { envelopes, cid, state, secrets: shares }
}

export type { DecodedIdentityUpdate }
