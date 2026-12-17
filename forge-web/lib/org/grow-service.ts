/**
 * Making and growing organizations inside Forge (docs/design/organizations.md §12) against Platform:
 * reading the current key set and the pending changes from the members' logs (§12.6), creating a
 * 1-of-1 organization (§12.5), inviting and joining (§12.3), the client duties that run a ceremony
 * and its key change to the end (§12.3, §12.4), and an owner action of a 1-of-1 organization,
 * signed and sent at once.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'

import { hexToBytes } from '@noble/hashes/utils.js'

import { ACTIVE_NETWORK, type NetworkConfig } from '../constants'
import type { ForgeIds } from '../deployments'
import { idbGet, idbUpdate } from '../idb'
import { authSdk, type WasmIdentity } from '../sdk/facade'
import { asConsensusRefusal, broadcastPresigned, type WriteAuth } from '../sdk/write'
import { assertWritesAllowed } from '../sdk/write'
import { errorMessage } from '../utils'
import { dgNetworkFlags, shellWord } from '../view/repo-commands'
import type { ChangePart } from './cost'
import { signShare } from './bls'
import { ceremonyId, keySlots, publicShareOf } from './ceremony'
import { participantKeys, seedFromMnemonic, type MemberKeys } from './derive'
import { envelopeId, sealEnvelope, type Envelope } from './envelope'
import { RELAY_ORIGIN, declaredOrgLink, isDeclaredLink } from './gate'
import {
  approveAll,
  ceremonyStep,
  configFor,
  firstKeyId,
  identityUpdateBody,
  identityUpdateLanded,
  keyChangeTitle,
  newChangeId,
  readChanges,
  readForgeRoom,
  reviewIdentityUpdate,
  rosterAllowed,
  rosterOfCeremony,
  sealChange,
  sealHello,
  setKeys,
  soloCeremony,
  type ForgeChange,
  type Hello,
  type IdentityFacts,
  type LogEnvelope,
} from './grow'
import { isNonceTooFar, nonceTip } from '../sdk/nonce'
import { buildIdentityCreate, decodeIdentityUpdate, identityIdOfLock, signWithLockKey, signedIdentityUpdate, type LockProof } from './identity-transition'
import { combine, recoverShares } from './participant'
import { FORGE_MESSAGE_TYPES, encodeMessage, openShare, reassemble, sealShare, signMemberProof, verifyMemberProof, type MemberRow, type MessageRow } from './platform'
import { makeNote, parseNote } from './requests'
import { rosterFields } from './roster-fields'
import { reduce, requirementKey, type Ceremony, type Proposal, type ProposalBody, type RoomState } from './state'
import { saveOrg, type OrgRecord, type Unlocked } from './store'
import { buildUnsigned, decodeUnsigned, derivedFor, intentFor, protectedProfileProblem, reviewDecoded, signedTransition, type DecodedTransition, type WriteSpec } from './transition'
import type { OrgPort } from './transport'
import { assert, hex, sameFields, sha256hex, unhex } from './util'

export interface GrowContext {
  readonly sdk: EvoSDK
  readonly port: OrgPort
  readonly forge: ForgeIds
  /** Forge's network key (`testnet`, `devnet-<name>`): bound into proofs, shares and envelopes. */
  readonly network: string
  /** The signed-in member's identity and its signer: every message is written with it. */
  readonly auth: WriteAuth
}

/** The member's phrase, opened: seed and keys (§12.2). */
export function openPhrase(phrase: string): Unlocked {
  const seed = seedFromMnemonic(phrase, '')
  return { seed, keys: participantKeys(seed) }
}

// --- Reading -------------------------------------------------------------------------------------

export interface OnChainKey {
  readonly keyId: number
  readonly purpose: number
  readonly level: number
  readonly type: number
  readonly publicKey: string
  readonly enabled: boolean
}

export interface OrgIdentityFacts extends IdentityFacts {
  readonly keys: readonly OnChainKey[]
  readonly balance: bigint
}

export async function identityFacts(sdk: EvoSDK, orgId: string): Promise<OrgIdentityFacts | null> {
  const identity = await authSdk(sdk).identities.fetch(orgId)
  if (!identity) return null
  try {
    const keys = keysOf(identity)
    const nonce = (await authSdk(sdk).identities.nonce(orgId)) ?? 0n
    return { revision: BigInt(identity.revision ?? 0n), nonce, keyIds: keys.map((k) => k.keyId), enabledKeyIds: keys.filter((k) => k.enabled).map((k) => k.keyId), keys, balance: identity.balance }
  } finally {
    ;(identity as { free?: () => void }).free?.()
  }
}

function keysOf(identity: WasmIdentity): OnChainKey[] {
  return identity.publicKeys.map((k) => ({
    keyId: k.keyId,
    purpose: k.purposeNumber,
    level: k.securityLevelNumber,
    type: k.keyTypeNumber ?? -1,
    publicKey: (k.data ?? '').toLowerCase(),
    enabled: k.disabledAt === undefined,
  }))
}

const PURPOSE_NUMBER: Record<string, number> = { AUTHENTICATION: 0, TRANSFER: 3 }
const LEVEL_NUMBER: Record<string, number> = { MASTER: 0, CRITICAL: 1, HIGH: 2, MEDIUM: 3 }

/** Whether a completed ceremony's four keys are the identity's enabled keys (§12.6). */
export function keysAreEnabled(c: Ceremony, facts: Pick<OrgIdentityFacts, 'keys'>): boolean {
  if (c.status !== 'complete' || !c.result) return false
  return c.config.keys.every((k) =>
    facts.keys.some((x) => x.keyId === k.keyId && x.enabled && x.type === 1 && x.purpose === PURPOSE_NUMBER[k.purpose] && x.level === LEVEL_NUMBER[k.securityLevel] && x.publicKey === c.result!.keys[k.slot]!.groupPublicKey),
  )
}

export interface ForgeOrgRead {
  readonly orgId: string
  readonly room: string
  readonly identity: OrgIdentityFacts | null
  /** The changes that count (§12.3): by a member of the current set, or any at creation. */
  readonly changes: readonly ForgeChange[]
  readonly state: RoomState
  /** The completed Forge ceremony whose keys are the identity's enabled keys, if any. */
  readonly current: Ceremony | null
  /** Every identity read, with the member keys it bound to the organization. */
  readonly bindings: ReadonlyMap<string, ReadonlySet<string>>
  readonly log: readonly LogEnvelope[]
}

const logCache = new Map<string, MessageRow[]>()

async function rowsOf(port: OrgPort, orgId: string, ownerId: string): Promise<MessageRow[]> {
  const key = `${orgId}|${ownerId}`
  const known = logCache.get(key) ?? []
  const since = known.reduce((m, r) => Math.max(m, r.createdAt), 0)
  const fresh = await port.messagesOf(orgId, ownerId, since)
  const ids = new Set(known.map((r) => r.id))
  const all = [...known, ...fresh.filter((r) => !ids.has(r.id))]
  logCache.set(key, all)
  return all
}

/** The member keys `ownerId` bound to the organization with a valid `orgMember` proof. */
function boundBy(rows: readonly MemberRow[], network: string, orgId: string, ownerId: string): Set<string> {
  return new Set(rows.filter((r) => r.org === orgId && r.ownerId === ownerId && verifyMemberProof(r.authPub, r.proof, network, orgId, ownerId)).map((r) => hex(r.authPub)))
}

/**
 * The organization's Forge room (§12.6): the identities bound by `orgMember` (and `seeds`: the
 * pointer's organizer, a join link's, the viewer), their logs, then the logs of every identity a
 * change names; the current set is the completed ceremony whose keys the identity has enabled.
 * `external` is the current set when it lives elsewhere (an organization made in multisig.dashhq.org).
 */
export async function readForgeOrg(ctx: Pick<GrowContext, 'sdk' | 'port' | 'network'>, orgId: string, room: string, opts: { readonly seeds?: readonly string[]; readonly external?: Ceremony | null } = {}): Promise<ForgeOrgRead> {
  const { port, network } = ctx
  const identity = await identityFacts(ctx.sdk, orgId)
  const rows = await port.membersOfOrg(orgId)
  const bindings = new Map<string, Set<string>>()
  const bind = async (ownerId: string): Promise<void> => {
    if (bindings.has(ownerId)) return
    const own = rows.some((r) => r.ownerId === ownerId) ? rows : await port.membershipsOf(ownerId)
    bindings.set(ownerId, boundBy(own, network, orgId, ownerId))
  }
  for (const r of rows) await bind(r.ownerId)
  for (const s of opts.seeds ?? []) await bind(s)
  const logs = new Map<string, LogEnvelope[]>()
  const readLog = async (ownerId: string): Promise<void> => {
    if (logs.has(ownerId)) return
    const keys = bindings.get(ownerId) ?? new Set<string>()
    if (keys.size === 0) {
      logs.set(ownerId, [])
      return
    }
    const carried = reassemble(await rowsOf(port, orgId, ownerId), room, keys, FORGE_MESSAGE_TYPES)
    logs.set(ownerId, carried.map((c) => ({ envelope: c.envelope, ownerId, createdAt: c.createdAt })))
  }
  await Promise.all([...bindings.keys()].map(readLog))
  const all = (): LogEnvelope[] => [...logs.values()].flat()
  // One more round for the identities the changes name (an invitee before anyone else read it).
  const named = readChanges(all(), { room, eligible: () => true }).changes.flatMap((c) => [c.authorIdentity, ...c.body.members])
  for (const id of named) await bind(id)
  await Promise.all([...new Set(named)].map(readLog))
  const log = all()
  const first = readForgeRoom(log, { room, eligible: () => true })
  const current =
    opts.external ??
    (identity === null
      ? null
      : (Object.values(first.state.ceremonies)
          .filter((c) => keysAreEnabled(c, identity))
          .sort((a, b) => b.configAt.localeCompare(a.configAt))[0] ?? null))
  const eligible = (author: string): boolean => (current === null ? identity === null || identity.keys.length === 0 : current.config.participants.some((p) => p.authPub === author))
  const { changes } = readChanges(log, { room, eligible })
  return { orgId, room, identity, changes, state: first.state, current, bindings, log }
}

// --- Key changes ---------------------------------------------------------------------------------

export type ChangeStage = 'joining' | 'keys' | 'signing' | 'finishing' | 'done' | 'stale'

export interface KeyChangeView {
  readonly change: ForgeChange
  readonly ceremony: Ceremony | null
  readonly parts: readonly Proposal[]
  readonly stage: ChangeStage
  readonly joined: number
  readonly size: number
  readonly threshold: number
  /** Whether every part has the shares it needs. */
  readonly ready: boolean
  /** Part 1 is on Platform. */
  readonly landed: boolean
  readonly problems: readonly string[]
  /** How many parts the request has (its note's `of`); 0 before the ceremony is complete. */
  readonly expectedParts: number
}

function keyChangeParts(read: ForgeOrgRead, change: ForgeChange): Proposal[] {
  const parts = Object.values(read.state.proposals)
    .filter((p) => p.from === change.author && parseNote(p.body.note)?.group === change.id)
    .sort((a, b) => (parseNote(a.body.note)?.seq ?? 0) - (parseNote(b.body.note)?.seq ?? 0) || a.at.localeCompare(b.at))
  const seen = new Set<number>()
  return parts.filter((p) => {
    const seq = parseNote(p.body.note)?.seq ?? -1
    if (seen.has(seq)) return false
    seen.add(seq)
    return true
  })
}

/** Where each pending change stands (§12.7 steps: joined, making keys, signing, done). */
export function keyChangeViews(read: ForgeOrgRead): KeyChangeView[] {
  return read.changes.map((change) => {
    const ceremony = change.cid ? (read.state.ceremonies[change.cid] ?? null) : null
    const parts = keyChangeParts(read, change)
    const joined = change.hellos.filter((h) => h !== null).length
    const landed = ceremony !== null && read.identity !== null && keysAreEnabled(ceremony, read.identity)
    const ready = parts.length > 0 && parts.every((p) => p.status === 'ready' || p.status === 'executed')
    const maxKeyId = read.identity === null || read.identity.keyIds.length === 0 ? -1 : Math.max(...read.identity.keyIds)
    const stale = !landed && change.body.keys[0]!.keyId <= maxKeyId
    const expectedParts = parts.length > 0 ? (parseNote(parts[0]!.body.note)?.of ?? parts.length) : ceremony?.status === 'complete' && change.body.keys[0]!.keyId > 0 ? 1 : 0
    const docsDone = parts.length >= expectedParts && parts.slice(1).every((p) => p.status === 'executed')
    const stage: ChangeStage = landed ? (docsDone ? 'done' : 'finishing') : stale ? 'stale' : ceremony?.status === 'complete' ? (ready ? 'finishing' : 'signing') : change.config ? 'keys' : 'joining'
    return { change, ceremony, parts, stage, joined, size: change.body.members.length, threshold: change.body.threshold, ready: ready && parts.length >= expectedParts, landed, problems: [], expectedParts }
  })
}

/**
 * What is left of `me`'s part in a change, for its cost (§12.3 duties): what `joinChange` and
 * `advance` would still write from this member's tab. `recorded`: this browser's record of the
 * organization is the new set already. An upper bound where the read can't tell: its ceremony
 * messages count whole until the ceremony completes, and any member's tab may be the one that
 * finishes the change.
 */
export function changePartOf(view: KeyChangeView, read: ForgeOrgRead, me: string, recorded: boolean): ChangePart {
  const { change } = view
  const members = change.body.members.length
  const mine = change.body.members.indexOf(me)
  const author = change.authorIdentity === me
  const keys = read.bindings.get(me) ?? new Set<string>()
  // Before part 1 is posted, the view's own count is a placeholder: the parts follow from the new set.
  const count = view.parts.length > 0 ? view.expectedParts : change.body.threshold >= 2 && members >= 2 ? 3 : 2
  const parts = Array.from({ length: count }, (_, i) => i)
  // Each part's kind for its size: the identity update, the roster (only with one), the profile.
  const kind = (i: number): number => (count === 2 && i === 1 ? 2 : i)
  const signed = (i: number): boolean => Object.keys(view.parts[i]?.approvals ?? {}).some((k) => keys.has(k))
  // Done: only keeping its share of the new keys is left.
  if (view.stage === 'done') return { members, bind: false, hello: false, config: false, ceremony: false, proposals: [], approvals: [], broadcasts: 0, keep: !recorded }
  return {
    members,
    bind: keys.size === 0,
    hello: mine >= 0 && change.hellos[mine] === null,
    config: author && change.config === null,
    ceremony: view.ceremony?.status !== 'complete',
    proposals: author && !view.landed ? parts.filter((i) => i >= view.parts.length).map(kind) : [],
    approvals: view.landed ? [] : parts.filter((i) => !signed(i)).map(kind),
    broadcasts: parts.filter((i) => view.parts[i]?.status !== 'executed').length,
    keep: !recorded,
  }
}

// --- Posting -------------------------------------------------------------------------------------

async function postEnvelopes(ctx: GrowContext, orgId: string, envelopes: readonly Envelope[], intent?: string): Promise<void> {
  const posted = new Set((logCache.get(`${orgId}|${ctx.auth.identityId}`) ?? []).map((r) => `${hex(r.digest)}:${r.part}`))
  for (const e of envelopes) {
    const parts = encodeMessage(e).filter((p) => !posted.has(`${hex(p.digest)}:${p.part}`))
    if (parts.length > 0) await ctx.port.writeMessage(ctx.auth, orgId, parts, intent)
  }
}

/** The signed-in identity's `orgMember` for this member key, written when it has none (§10.1). */
export async function ensureBound(ctx: GrowContext, orgId: string, room: string, keys: MemberKeys): Promise<void> {
  const mine = await ctx.port.membershipsOf(ctx.auth.identityId)
  if (mine.some((r) => r.org === orgId && hex(r.authPub) === keys.authPub)) return
  const proof = signMemberProof(keys.authSecret, ctx.network, orgId, ctx.auth.identityId)
  await ctx.port.writeMember(ctx.auth, { org: orgId, room, authPub: unhex(keys.authPub), proof })
}

/** The signed-in identity's sealed `high` share of ceremony `cid`, written when it has none (§10.5 checks first). */
async function ensureShare(ctx: GrowContext, orgId: string, unlocked: Unlocked, state: RoomState, cid: string): Promise<void> {
  if ((await ctx.port.shareOf(orgId, ctx.auth.identityId, cid)) !== null) return
  const c = state.ceremonies[cid]
  assert(c?.status === 'complete' && c.result, 'the key ceremony is not complete')
  const { index, shares } = recoverShares(unlocked.seed, unlocked.keys, state, cid)
  const share = shares['high']
  assert(share !== undefined, 'the ceremony has no high key')
  const sealed = sealShare(unlocked.seed, ctx.network, orgId, cid, share)
  if (openShare(unlocked.seed, ctx.network, orgId, cid, sealed) !== share || publicShareOf(share) !== c.result.keys['high']!.publicShares[index]) {
    throw new Error("Your share of the organization's key doesn't check out against its published keys, so Forge wrote nothing.")
  }
  await ctx.port.writeShare(ctx.auth, { org: orgId, cid: unhex(cid), sealed })
}

// --- Creating (§12.5) ----------------------------------------------------------------------------

export type CreateStep = 'key' | 'funding' | 'keys' | 'identity' | 'profile' | 'done'

/** A creation in progress: public facts only, so a closed tab resumes it (IndexedDB, as identity creation does). */
export interface OrgJournal {
  readonly network: string
  readonly creator: string
  readonly label: string
  /** The creator's name in the ceremony: part of its config, so a resumed run must use the same one. */
  readonly name?: string
  readonly change: string
  /** When the creation started (ms): the ceremony envelopes are dated from it, so a resumed run makes the same ones. */
  readonly startedAt: number
  readonly lockIndex: number
  readonly depositAddress: string
  readonly startHeight?: number | null
  /** When an earlier, discarded setup at this address began (ms): its deposit still counts. */
  readonly depositSince?: number
  readonly lockTxid?: string | null
  readonly lockRaw?: string | null
  readonly orgId?: string | null
  readonly step?: CreateStep
}

const journalKey = (network: string, creator: string): string => `org-create:${network}:${creator}`

export const readOrgJournal = (network: string, creator: string): Promise<OrgJournal | undefined> => idbGet<OrgJournal>('journal', journalKey(network, creator))

export const canDiscardOrg = (j: OrgJournal): boolean => !j.lockTxid && !j.lockRaw && !j.orgId && (!j.step || j.step === 'funding')

/** Where a discarded setup watched for its deposit: the next one at that address watches from there, so DASH already sent counts. */
interface DiscardedDeposit {
  readonly depositAddress: string
  readonly startHeight: number | null
  readonly startedAt: number
}

const discardedKey = (network: string, creator: string): string => `org-create-from:${network}:${creator}`

const depositStart = (j: Pick<OrgJournal, 'depositAddress' | 'startHeight' | 'startedAt' | 'depositSince'>): DiscardedDeposit => ({ depositAddress: j.depositAddress, startHeight: j.startHeight ?? null, startedAt: j.depositSince ?? j.startedAt })

export async function discardOrgJournal(pending: OrgJournal): Promise<void> {
  const key = journalKey(pending.network, pending.creator)
  const from = discardedKey(pending.network, pending.creator)
  await idbUpdate<OrgJournal>('journal', key, (current) => {
    if (current === undefined) return []
    if (current.change !== pending.change || !canDiscardOrg(current)) {
      throw new Error('Creation has moved on. Check the saved progress before continuing.')
    }
    return [[key, undefined], [from, depositStart(current)]]
  })
}

/** The registration key path of a member phrase (`dti`): `m/44'/<coin>'/17492'/1'/<i>'`. */
export const registrationPath = (network: string, index: number): string => `m/44'/${network === 'mainnet' ? 5 : 1}'/17492'/1'/${index}'`

/** What creating an organization needs from Core: the deposit, the lock, its proof (`lib/auth/asset-lock`). */
export interface Funding {
  /** The deposit address and the key of registration index `index`. */
  key(index: number): Promise<{ readonly address: string; readonly wif: string; readonly privateKey: Uint8Array }>
  startHeight(): Promise<number | null>
  /** Resolves once the address holds enough; returns the signed asset lock (hex) and its txid. */
  lock(address: string, privateKey: Uint8Array, from: number | { readonly startedAt: number }, onSeen?: (duffs: number) => void): Promise<{ readonly txid: string; readonly raw: string }>
  prove(lock: { readonly txid: string; readonly raw: string }, onStatus?: (s: string) => void): Promise<LockProof>
}

export interface CreateOptions {
  readonly expectedChange?: string | null
  readonly label: string
  /** The member's name in the ceremony (their DPNS name or short id). */
  readonly name: string
  /** The member phrase from the `org` slot (§12.2), read back. */
  readonly phrase: string
  readonly lockIndex: number
  readonly funding: Funding
  readonly onStep?: (step: CreateStep, detail?: string) => void
  readonly onDeposit?: (address: string, duffs: number) => void
  /** Records the pointer in the `org` slot once the organization exists. */
  readonly pointer?: (orgId: string, pointer: { room: string; cid: string; organizer: string; label: string }) => Promise<void>
  readonly now?: () => number
}

/**
 * Create a 1-of-1 organization (§12.5): fund an asset lock to the phrase's registration key, post
 * the creator's binding and the 1-of-1 ceremony, register the identity with the four keys (each
 * signs itself), then the creator's sealed share, the profile with `#org=1of1` and the pointer.
 * Journaled: a run that stops resumes from where it was, with the same lock and envelopes.
 */
export async function createOrganization(ctx: GrowContext, opts: CreateOptions): Promise<OrgRecord> {
  assertWritesAllowed()
  const now = opts.now ?? Date.now
  const unlocked = openPhrase(opts.phrase)
  const step = (s: CreateStep, detail?: string): void => opts.onStep?.(s, detail)
  let saved = await readOrgJournal(ctx.network, ctx.auth.identityId)
  if (opts.expectedChange !== undefined && opts.expectedChange !== (saved?.change ?? null)) {
    throw new Error('Creation changed in another tab. Check the saved progress before continuing.')
  }
  const storageKey = journalKey(ctx.network, ctx.auth.identityId)
  const key = await opts.funding.key(saved?.lockIndex ?? opts.lockIndex)
  if (saved && saved.depositAddress !== key.address) {
    throw new Error('Your organization key changed since this setup started, so its deposit address no longer matches. Sign in with the key you started with to continue.')
  }
  const fromKey = discardedKey(ctx.network, ctx.auth.identityId)
  const earlier = saved ? undefined : await idbGet<DiscardedDeposit>('journal', fromKey)
  const resumed = earlier?.depositAddress === key.address ? earlier : undefined
  let journal: OrgJournal = saved ?? {
    network: ctx.network,
    creator: ctx.auth.identityId,
    label: opts.label,
    name: opts.name.slice(0, 64),
    change: newChangeId(),
    startedAt: now(),
    lockIndex: opts.lockIndex,
    depositAddress: key.address,
    startHeight: resumed ? resumed.startHeight : await opts.funding.startHeight().catch(() => null),
    ...(resumed ? { depositSince: resumed.startedAt } : {}),
    step: 'funding',
  }
  const save = async (patch: Partial<OrgJournal>): Promise<void> => {
    const next = { ...journal, ...patch }
    await idbUpdate<OrgJournal>('journal', storageKey, (current) => {
      if (current?.change !== saved?.change || current?.lockTxid !== saved?.lockTxid) {
        throw new Error('Creation changed in another tab. Check the saved progress before continuing.')
      }
      return [[storageKey, next]]
    })
    saved = next
    journal = next
  }
  await save({})
  if (!journal.lockTxid || !journal.lockRaw) {
    step('funding')
    opts.onDeposit?.(key.address, 0)
    const lock = await opts.funding.lock(key.address, key.privateKey, journal.startHeight ?? { startedAt: journal.depositSince ?? journal.startedAt }, (d) => opts.onDeposit?.(key.address, d))
    await save({ lockTxid: lock.txid, lockRaw: lock.raw })
  }
  step('funding', 'Proving the deposit…')
  const proof = await opts.funding.prove({ txid: journal.lockTxid as string, raw: journal.lockRaw as string }, (s) => step('funding', s))
  const orgId = await identityIdOfLock(proof)
  await save({ orgId, step: 'keys' })
  const room = orgId

  step('keys')
  await ensureBound(ctx, orgId, room, unlocked.keys)
  const label = journal.label
  const t0 = journal.startedAt
  const name = journal.name ?? opts.name
  const solo = soloCeremony({ seed: unlocked.seed, keys: unlocked.keys, room, network: ctx.network, label, name, creator: ctx.auth.identityId, change: journal.change, at: (i) => new Date(t0 + i * 1000).toISOString() })
  await postEnvelopes(ctx, orgId, solo.envelopes, `org-create:${journal.change}`)
  const c = solo.state.ceremonies[solo.cid] as Ceremony
  const keys = setKeys(c)

  step('identity')
  let facts = await identityFacts(ctx.sdk, orgId)
  if (facts === null) {
    const unsigned = await buildIdentityCreate(proof, keys)
    const pops = Object.fromEntries(c.config.keys.map((k) => [k.keyId, signShare(solo.secrets[k.slot] as bigint, unhex(unsigned.signable))]))
    const built = await buildIdentityCreate(proof, keys, pops)
    assert(built.signable === unsigned.signable && built.identityId === orgId, 'the identity create drifted')
    await signWithLockKey(built.st, key.privateKey, ctx.network)
    await broadcastIdentity(ctx.sdk, built.st, async () => (await identityFacts(ctx.sdk, orgId)) !== null)
    facts = await identityFacts(ctx.sdk, orgId)
  }
  assert(facts !== null && keysAreEnabled(c, facts), "the new organization's keys are not the ones its ceremony made")

  step('profile')
  await ensureShare(ctx, orgId, unlocked, solo.state, solo.cid)
  await soloWrites(ctx, orgId, solo.state, solo.cid, unlocked, [{ action: 'create', contractId: profileContract(ctx.forge), documentType: 'profile', data: { displayName: label, links: [declaredOrgLink(ctx.network, 1, 1)] } }], { skipIfProfile: true })
  await opts.pointer?.(orgId, { room, cid: solo.cid, organizer: ctx.auth.identityId, label })
  const record: OrgRecord = { network: ctx.network, orgId, room, relay: RELAY_ORIGIN, authPub: unlocked.keys.authPub, label, threshold: 1, members: [{ index: 1, name, authPub: unlocked.keys.authPub }], identityId: ctx.auth.identityId, boundKeys: [unlocked.keys.authPub] }
  saveOrg(record)
  await idbUpdate<OrgJournal>('journal', storageKey, (current) => current?.change === journal.change ? [[storageKey, undefined], [fromKey, undefined]] : [])
  step('done')
  return record
}

const profileContract = (forge: ForgeIds): string => forge.meta ?? forge.core

/** Broadcast an identity transition signed here, and wait until `landed` reads true (safe to run again). */
export async function broadcastIdentity(sdk: EvoSDK, st: import('@dashevo/evo-sdk').StateTransition, landed: () => Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  if (await landed().catch(() => false)) return
  let failure: unknown = null
  try {
    await (sdk as unknown as { stateTransitions: { broadcastStateTransition(st: unknown): Promise<unknown> } }).stateTransitions.broadcastStateTransition(st)
  } catch (e) {
    failure = e
  }
  // Refused outright: a short look in case an earlier attempt landed; unanswered: the full wait.
  const until = Date.now() + (failure !== null && asConsensusRefusal(failure) !== null ? Math.min(timeoutMs, 6_000) : timeoutMs)
  while (Date.now() < until) {
    if (await landed().catch(() => false)) return
    await new Promise((r) => setTimeout(r, 2000))
  }
  throw new Error(failure ? `It didn't go through: ${errorMessage(failure)}` : 'Platform did not show it in time; try again (you will not pay twice)')
}

// --- 1-of-1 actions --------------------------------------------------------------------------------

/**
 * An owner action of a 1-of-1 organization (§12.5): every write signed with the member's `high`
 * key (t = 1: the share is the key) and sent at once, in order; no proposals. A create already on
 * Platform (a resumed run) is not sent again.
 */
export async function soloWrites(
  ctx: GrowContext,
  orgId: string,
  state: RoomState,
  cid: string,
  unlocked: Unlocked,
  specs: readonly (WriteSpec | ((ids: readonly string[]) => WriteSpec))[],
  opts: { readonly skipIfProfile?: boolean; readonly before?: (spec: WriteSpec, ids: readonly string[]) => Promise<void>; readonly held?: ReadonlyMap<string, ReadonlySet<bigint>> } = {},
): Promise<string[]> {
  const c = state.ceremonies[cid]
  assert(c?.status === 'complete' && c.config.threshold === 1, 'only a 1-of-1 organization signs at once')
  const high = c.config.keys.find((k) => k.slot === 'high')!
  const share = recoverShares(unlocked.seed, unlocked.keys, state, cid).shares['high'] as bigint
  const ids: string[] = []
  const nonces = new Map<string, bigint>()
  for (const raw of specs) {
    const spec = typeof raw === 'function' ? raw(ids) : raw
    await opts.before?.(spec, ids)
    if (opts.skipIfProfile && spec.documentType === 'profile' && spec.action === 'create' && (await hasProfile(ctx, orgId))) {
      ids.push('')
      continue
    }
    let nonce = (nonces.get(spec.contractId) ?? ((await facadesOf(ctx.sdk).identities.contractNonce(orgId, spec.contractId)) ?? 0n)) + 1n
    while (opts.held?.get(spec.contractId)?.has(nonce)) nonce += 1n
    nonces.set(spec.contractId, nonce)
    const built = await buildUnsigned(spec, { ownerId: orgId, keyId: high.keyId, nonce, platformVersion: ctx.sdk.version() })
    const decoded = await decodeUnsigned(built.unsigned)
    const problems = reviewDecoded(decoded, built, { orgId, keyId: high.keyId, forge: ctx.forge, currentNonce: () => undefined, orgContract: ctx.forge.org ?? null, network: ctx.network })
    if (spec.documentType === 'profile') {
      const stored = spec.action === 'create' ? null : await profileDoc(ctx, orgId)
      const problem = protectedProfileProblem(decoded, stored?.data ?? null)
      if (problem) problems.push(problem)
    }
    if (problems.length > 0) throw new Error(`Forge won't sign this: ${problems.join('; ')}`)
    const st = await signedTransition(built.unsigned, signShare(share, unhex(built.signable)))
    await broadcastPresigned(ctx.sdk, st, {
      identityId: orgId,
      contractId: spec.contractId,
      documentType: spec.documentType,
      documentId: built.documentId,
      action: spec.action,
      ...(spec.action === 'replace' ? { revision: spec.revision + 1n, data: spec.data } : {}),
      nonce,
    })
    ids.push(built.documentId)
  }
  return ids
}

interface Facades {
  identities: { contractNonce(identityId: string, contractId: string): Promise<bigint | undefined> }
  documents: { query(q: unknown): Promise<Map<string, unknown>>; get(c: string, t: string, id: string): Promise<{ revision?: bigint; toObject(): Record<string, unknown> } | null | undefined> }
}
const facadesOf = (sdk: EvoSDK): Facades => sdk as unknown as Facades

async function hasProfile(ctx: GrowContext, orgId: string): Promise<boolean> {
  const found = await facadesOf(ctx.sdk).documents.query({ dataContractId: profileContract(ctx.forge), documentTypeName: 'profile', where: [['$ownerId', '==', orgId]], limit: 1 })
  return found.size > 0
}

async function profileDoc(ctx: GrowContext, orgId: string): Promise<{ id: string; revision: bigint; data: Record<string, unknown> } | null> {
  const found = await facadesOf(ctx.sdk).documents.query({ dataContractId: profileContract(ctx.forge), documentTypeName: 'profile', where: [['$ownerId', '==', orgId]], limit: 1 })
  const id = [...found.keys()][0]
  if (id === undefined) return null
  const doc = await facadesOf(ctx.sdk).documents.get(profileContract(ctx.forge), 'profile', id)
  if (!doc) return null
  const data: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(doc.toObject())) if (!k.startsWith('$')) data[k] = v
  return { id, revision: doc.revision ?? 1n, data }
}

// --- Inviting and joining (§12.3, §12.7) ------------------------------------------------------------

/** The link a new member opens to join (§12.7). */
export function joinLink(orgId: string, change: string, organizer: string): string {
  return `/org/?id=${encodeURIComponent(orgId)}&join=${change}&from=${encodeURIComponent(organizer)}`
}

/** The dg line that joins the same change as {@link joinLink}, for a new member who uses dg. */
export function dgJoinCommand(orgId: string, change: string, config: NetworkConfig = ACTIVE_NETWORK): string {
  return `dg org join ${shellWord(orgId)} ${shellWord(change)} ${dgNetworkFlags(config)}`
}

/** The dg line that turns settings sync on, which `dg org join` needs first: it keeps the new organization key there. */
export function dgSyncOnCommand(config: NetworkConfig = ACTIVE_NETWORK): string {
  return `dg storage sync add-key ${dgNetworkFlags(config)}`
}

/**
 * Start a change (§12.3): the new set is the current members plus `add`, minus `remove`, with
 * threshold `threshold`; the author posts the change and its own hello. Returns the change id.
 */
export async function startChange(
  ctx: GrowContext,
  read: ForgeOrgRead,
  unlocked: Unlocked,
  p: { readonly members: readonly string[]; readonly threshold: number; readonly label: string; readonly name: string },
): Promise<string> {
  assert(read.identity !== null, "the organization's identity could not be read")
  assert(read.current !== null && read.current.config.participants.some((x) => x.authPub === unlocked.keys.authPub), "you aren't one of the organization's signers")
  assert(p.members.includes(ctx.auth.identityId), 'you stay one of the signers of a change you make')
  assert(p.threshold >= 1 && p.threshold <= p.members.length, `signatures needed must be between 1 and ${p.members.length}`)
  const change = newChangeId()
  await ensureBound(ctx, read.orgId, read.room, unlocked.keys)
  await postEnvelopes(ctx, read.orgId, [
    sealChange(unlocked.keys, read.room, { change, network: ctx.network, label: p.label, threshold: p.threshold, members: p.members, keys: keySlots(firstKeyId(read.identity.keyIds)) }),
    sealHello(unlocked.keys, read.room, p.name, change),
  ])
  return change
}

/** Join (or approve, for a current member) a change: bind the member key and post `hello`, the member's consent (§12.3). */
export async function joinChange(ctx: GrowContext, read: ForgeOrgRead, unlocked: Unlocked, changeId: string, name: string): Promise<void> {
  const change = read.changes.find((c) => c.id === changeId)
  assert(change, 'this invitation is not there, or it is no longer valid')
  assert(change.body.members.includes(ctx.auth.identityId), "this invitation doesn't name your Forge identity")
  await ensureBound(ctx, read.orgId, read.room, unlocked.keys)
  if (change.hellos[change.body.members.indexOf(ctx.auth.identityId)] !== null) return
  await postEnvelopes(ctx, read.orgId, [sealHello(unlocked.keys, read.room, name, changeId)])
}

// --- Client duties (§12.3, §12.4) ---------------------------------------------------------------

export interface AdvanceOptions {
  /** The changes this member approved in this tab: only their steps are taken (each spends). */
  readonly approved: (change: string) => boolean
  /** Records the pointer in the `org` slot once a change is done. */
  readonly pointer?: (orgId: string, pointer: { room: string; cid: string; organizer: string; label: string }) => Promise<void>
  readonly onRecord?: (record: OrgRecord) => void
  /** Sign a key change this member is not part of the new set of (being removed): only by hand. */
  readonly signRemoval?: boolean
}

/**
 * One round of this member's duties for every pending change: the author posts the config once
 * every hello is there; each member who said hello posts its next ceremony step; the author posts
 * the key-change request; members sign it (review first) and the one whose share completes it
 * finishes it; then each member keeps its sealed share and pointer for the new set. Returns
 * whether it posted or sent anything (the caller reads again and repeats).
 */
export async function advance(ctx: GrowContext, read: ForgeOrgRead, unlocked: Unlocked, opts: AdvanceOptions): Promise<boolean> {
  let acted = false
  for (const view of keyChangeViews(read)) {
    const { change } = view
    if (!opts.approved(change.id)) continue
    const mine = change.body.members.indexOf(ctx.auth.identityId)
    const myHello = mine >= 0 ? (change.hellos[mine] ?? null) : null
    const isAuthor = change.author === unlocked.keys.authPub && change.authorIdentity === ctx.auth.identityId
    if (view.stage === 'stale') continue
    if (view.stage === 'done') {
      if (myHello && myHello.authPub === unlocked.keys.authPub && view.ceremony) acted = (await settle(ctx, read, unlocked, change, view.ceremony, opts)) || acted
      continue
    }
    if (isAuthor && change.config === null && change.hellos.every((h) => h !== null)) {
      const config = configFor(change, change.hellos as Hello[], read.room, new Date().toISOString())
      await postEnvelopes(ctx, read.orgId, [sealEnvelope(unlocked.keys, read.room, 'config', { config })])
      return true
    }
    const c = view.ceremony
    if (c && myHello && myHello.authPub === unlocked.keys.authPub && c.status !== 'complete') {
      const next = ceremonyStep(unlocked.seed, unlocked.keys, read.room, read.state, c.cid)
      if (next.envelopes.length > 0) {
        await postEnvelopes(ctx, read.orgId, next.envelopes)
        acted = true
      }
      continue
    }
    if (!c || c.status !== 'complete' || read.current === null || read.identity === null) continue
    const consented = myHello !== null && myHello.authPub === unlocked.keys.authPub
    if (view.landed) {
      // Part 1 is on Platform (the new set is current): only the roster and profile are left.
      if (view.ready && (consented || opts.signRemoval) && (await reviewKeyChange(ctx, read, change, c, view.parts, { landed: true })).length === 0) {
        acted = (await finishKeyChange(ctx, read, unlocked, change, c, view.parts)) || acted
      }
      continue
    }
    if (isAuthor && view.parts.length < view.expectedParts) {
      await postKeyChange(ctx, read, unlocked, change, c)
      return true
    }
    if (view.parts.length === 0) continue
    if (consented || opts.signRemoval) {
      const problems = await reviewKeyChange(ctx, read, change, c, view.parts)
      if (problems.length > 0) continue
      const pending = view.parts.filter((p) => !Object.hasOwn(p.approvals, unlocked.keys.authPub) && holdsAny(read.state, p.body, unlocked.keys.authPub))
      if (pending.length > 0) {
        await postEnvelopes(
          ctx,
          read.orgId,
          pending.map((p) => approveAll(unlocked.seed, unlocked.keys, read.room, read.state, p.id, p.body)),
        )
        return true
      }
    }
    if (view.ready && (consented || opts.signRemoval)) {
      acted = (await finishKeyChange(ctx, read, unlocked, change, c, view.parts)) || acted
    }
  }
  return acted
}

const holdsAny = (state: RoomState, body: ProposalBody, authPub: string): boolean =>
  body.requirements.some((r) => state.ceremonies[r.cid]?.config.participants.some((p) => p.authPub === authPub) === true)

async function postKeyChange(ctx: GrowContext, read: ForgeOrgRead, unlocked: Unlocked, change: ForgeChange, next: Ceremony): Promise<void> {
  const current = read.current as Ceremony
  const identity = read.identity as OrgIdentityFacts
  const roster = rosterOfCeremony(read.orgId, next)
  const high = next.config.keys.find((k) => k.slot === 'high')!
  const signer = { keyId: high.keyId, cid: next.cid, slot: 'high' }
  const specs: WriteSpec[] = []
  if (rosterAllowed(next)) {
    const doc = await ctx.port.orgDoc(read.orgId)
    const data = { ...rosterFields(roster) }
    const orgContract = ctx.forge.org as string
    specs.push(doc === null ? { action: 'create', contractId: orgContract, documentType: 'org', data } : { action: 'replace', contractId: orgContract, documentType: 'org', documentId: doc.id, revision: doc.revision, data })
  }
  const profile = await profileDoc(ctx, read.orgId)
  const link = declaredOrgLink(ctx.network, next.config.threshold, next.config.participants.length)
  const keepLinks = ((profile?.data['links'] as unknown[] | undefined) ?? []).filter((l) => !isDeclaredLink(l))
  const profileData = { ...(profile?.data ?? { displayName: change.body.label }), links: [...keepLinks, link] }
  specs.push(profile === null ? { action: 'create', contractId: profileContract(ctx.forge), documentType: 'profile', data: profileData } : { action: 'replace', contractId: profileContract(ctx.forge), documentType: 'profile', documentId: profile.id, revision: profile.revision, data: profileData })
  const of = 1 + specs.length
  const bodies: ProposalBody[] = [await identityUpdateBody({ orgId: read.orgId, network: ctx.network, change, current, next, identity, of })]
  const contracts = specs.map((x) => x.contractId)
  const tips = new Map<string, bigint>()
  for (const c of new Set(contracts)) tips.set(c, (await facadesOf(ctx.sdk).identities.contractNonce(read.orgId, c)) ?? 0n)
  const nonces = freeNonces(contracts, (c) => tips.get(c), await heldNonces(read, change.id))
  for (const [i, spec] of specs.entries()) {
    const nonce = nonces[i] as bigint
    // Entropy from the change, so a retry of a request cut short makes the same parts.
    const entropy = unhex(sha256hex(`dash-forge/org-key-change/1\n${read.orgId}\n${change.id}\n${i + 1}`))
    const built = await buildUnsigned(spec, { ownerId: read.orgId, keyId: high.keyId, nonce, platformVersion: ctx.sdk.version(), entropy })
    bodies.push({
      network: ctx.network,
      unsigned: built.unsigned,
      signable: built.signable,
      requirements: [{ cid: next.cid, slot: 'high' }],
      intent: intentFor(spec, built, { ownerId: read.orgId, nonce, signer }) as ProposalBody['intent'],
      derived: derivedFor(spec, built),
      note: makeNote({ group: change.id, seq: i + 1, of, title: keyChangeTitle(next) }),
    })
  }
  const at = (i: number): string => new Date(change.createdAt + 1000 * (i + 1)).toISOString()
  const have = new Set(keyChangeParts(read, change).map((p) => parseNote(p.body.note)?.seq))
  const proposals = bodies.map((b, i) => sealEnvelope(unlocked.keys, read.room, 'proposal', b as unknown as Record<string, unknown>, at(i))).filter((_, i) => !have.has(i))
  if (proposals.length === 0) return
  const state = reduce([...read.log.map((e) => e.envelope), ...proposals], { room: read.room, forgeConfigs: forgeConfigIds(read) })
  const approvals = proposals.map((p) => approveAll(unlocked.seed, unlocked.keys, read.room, state, envelopeId(p), p.body as unknown as ProposalBody))
  await postEnvelopes(ctx, read.orgId, [...proposals, ...approvals])
}

const forgeConfigIds = (read: ForgeOrgRead): Set<string> => new Set(read.changes.flatMap((c) => (c.config ? [c.config] : [])).concat(Object.values(read.state.ceremonies).map((c) => c.configMessage)))

/** Review of a key change's parts (§12.4): part 1 against the identity, the others against the new set. */
export async function reviewKeyChange(
  ctx: Pick<GrowContext, 'forge' | 'network'> & { readonly sdk?: EvoSDK },
  read: ForgeOrgRead,
  change: ForgeChange,
  next: Ceremony,
  parts: readonly Proposal[],
  opts: { readonly landed?: boolean } = {},
): Promise<string[]> {
  if (read.current === null || read.identity === null) return ["the organization's current keys could not be read"]
  const [first, ...rest] = parts
  if (!first) return ['the request has no parts']
  const roster = rosterOfCeremony(read.orgId, next)
  const problems: string[] = opts.landed ? [] : await reviewFirst(read, change, next, first)
  const stored = ctx.sdk ? await profileDoc(ctx as GrowContext, read.orgId).catch(() => undefined) : undefined
  for (const p of rest) {
    const d = await decodeUnsigned(p.body.unsigned).catch(() => null)
    if (d === null) {
      problems.push('a part cannot be read')
      continue
    }
    if (d.documentType !== 'org' && d.documentType !== 'profile') problems.push(`a key change does not write ${d.documentType}`)
    if (d.documentType === 'org' && !rosterAllowed(next)) problems.push('the new set is too small for a roster')
    if (d.documentType === 'profile' && p.status !== 'executed') {
      const problem = stored === undefined ? 'its profile could not be read to check what it changes; try again' : keyChangeProfileProblem(d, stored, change, next, ctx.network)
      if (problem) problems.push(problem)
    }
    problems.push(...reviewDecoded(d, p.body, { orgId: read.orgId, keyId: roster.keyId, forge: ctx.forge, currentNonce: () => undefined, orgContract: ctx.forge.org ?? null, roster, network: ctx.network }))
  }
  return problems
}

/**
 * A key change's profile part may only set the declared link (§12.4 part 3): a replace keeps every
 * other field of the stored profile (its keys and claims included) and every other link; a create
 * is exactly `{displayName: <label>, links: [<link>]}`.
 */
export function keyChangeProfileProblem(d: DecodedTransition, stored: { readonly data: Record<string, unknown> } | null, change: ForgeChange, next: Ceremony, network: string): string | null {
  const link = declaredOrgLink(network, next.config.threshold, next.config.participants.length)
  const want: Record<string, unknown> =
    stored === null
      ? { displayName: change.body.label, links: [link] }
      : { ...stored.data, links: [...((stored.data['links'] as unknown[] | undefined) ?? []).filter((l) => !isDeclaredLink(l)), link] }
  if (d.action !== (stored === null ? 'create' : 'replace') || !sameFields(want, d.data)) return 'its profile part changes more than the declared link'
  return null
}

async function reviewFirst(read: ForgeOrgRead, change: ForgeChange, next: Ceremony, first: Proposal): Promise<string[]> {
  const current = read.current as Ceremony
  const identity = read.identity as OrgIdentityFacts
  const master = current.config.keys.find((k) => k.securityLevel === 'MASTER' && k.purpose === 'AUTHENTICATION')
  const onChainMaster = master ? identity.keys.find((k) => k.keyId === master.keyId && k.enabled) : undefined
  return reviewIdentityUpdate(await decodeIdentityUpdate(first.body.unsigned).catch(() => null), first.body, {
    orgId: read.orgId,
    change,
    current,
    next,
    identity,
    masterOnChain: onChainMaster ? { keyId: onChainMaster.keyId, publicKey: onChainMaster.publicKey } : null,
  })
}

/** Finish a ready key change (§12.4): part 1 (master signature, four proofs of possession), then the roster and profile. */
async function finishKeyChange(ctx: GrowContext, read: ForgeOrgRead, unlocked: Unlocked, change: ForgeChange, next: Ceremony, parts: readonly Proposal[]): Promise<boolean> {
  const [first, ...rest] = parts as [Proposal, ...Proposal[]]
  const identityBefore = read.identity as OrgIdentityFacts
  const d1 = await decodeIdentityUpdate(first.body.unsigned)
  assert(d1 !== null, 'part 1 is not an identity update')
  let acted = false
  const landed = async (): Promise<boolean> => {
    const f = await identityFacts(ctx.sdk, read.orgId)
    return f !== null && identityUpdateLanded(next, { revision: f.revision, keys: f.keys.map((k) => ({ keyId: k.keyId, publicKey: k.publicKey, enabled: k.enabled })) }, d1.revision)
  }
  if (!(await landed())) {
    const sigs = combine(read.state, first.id)
    const master = first.body.requirements[0]!
    const pops = Object.fromEntries(next.config.keys.map((k) => [k.keyId, sigs[requirementKey({ cid: next.cid, slot: k.slot })]!.signature]))
    const st = await signedIdentityUpdate(first.body.unsigned, sigs[requirementKey(master)]!.signature, pops)
    void identityBefore
    await broadcastIdentity(ctx.sdk, st, landed)
    await postEnvelopes(ctx, read.orgId, [sealEnvelope(unlocked.keys, read.room, 'broadcast', { proposalId: first.id, result: { ok: true, confirmed: true } })])
    acted = true
  }
  for (const p of rest) {
    if (p.status === 'executed') continue
    const d = await decodeUnsigned(p.body.unsigned)
    const sig = combine(read.state, p.id)[requirementKey({ cid: next.cid, slot: 'high' })]
    assert(sig, 'the shares do not combine')
    const st = await signedTransition(p.body.unsigned, sig.signature)
    await broadcastPresigned(ctx.sdk, st, {
      identityId: read.orgId,
      contractId: d.contractId,
      documentType: d.documentType,
      documentId: d.documentId,
      action: d.action as 'create' | 'replace',
      ...(d.revision !== null ? { revision: d.revision, data: d.data } : {}),
      nonce: d.nonce,
    })
    await postEnvelopes(ctx, read.orgId, [sealEnvelope(unlocked.keys, read.room, 'broadcast', { proposalId: p.id, result: { ok: true, confirmed: true } })])
    acted = true
  }
  return acted
}

const settled = new Set<string>()

/** After a change is done: this member's sealed share of the new set, its pointer and its record (§12.3 duties). */
async function settle(ctx: GrowContext, read: ForgeOrgRead, unlocked: Unlocked, change: ForgeChange, next: Ceremony, opts: AdvanceOptions): Promise<boolean> {
  const key = `${read.orgId}|${ctx.auth.identityId}|${next.cid}`
  if (settled.has(key)) return false
  await ensureShare(ctx, read.orgId, unlocked, read.state, next.cid)
  await opts.pointer?.(read.orgId, { room: read.room, cid: next.cid, organizer: change.authorIdentity, label: change.body.label })
  const record: OrgRecord = {
    network: ctx.network,
    orgId: read.orgId,
    room: read.room,
    relay: RELAY_ORIGIN,
    authPub: unlocked.keys.authPub,
    label: change.body.label,
    threshold: next.config.threshold,
    members: next.config.participants.map((p) => ({ index: p.index, name: p.name, authPub: p.authPub })),
    identityId: ctx.auth.identityId,
    boundKeys: [unlocked.keys.authPub],
  }
  saveOrg(record)
  opts.onRecord?.(record)
  settled.add(key)
  return false
}

/** Forget what this tab read. */
export function resetGrowCaches(): void {
  logCache.clear()
  settled.clear()
}

export { ceremonyId, hexToBytes }

/**
 * The nonces per contract that the room's proposals hold (§4), except those of change `except`:
 * every document write as the organization that a proposal in its members' logs carries. A landed
 * one is at or below the tip, so holding it costs nothing.
 */
export async function heldNonces(read: ForgeOrgRead, except?: string): Promise<Map<string, Set<bigint>>> {
  const held = new Map<string, Set<bigint>>()
  for (const p of Object.values(read.state.proposals)) {
    if (except !== undefined && parseNote(p.body.note)?.group === except) continue
    const d = await decodeUnsigned(p.body.unsigned).catch(() => null)
    if (d === null || !d.kind.startsWith('DocumentsBatch') || d.ownerId !== read.orgId) continue
    held.set(d.contractId, (held.get(d.contractId) ?? new Set<bigint>()).add(d.nonce))
  }
  return held
}

/** The lowest nonces above each contract's tip that `held` does not hold, one per write (as service.ts's freeNonces). */
function freeNonces(contracts: readonly string[], current: (contractId: string) => bigint | undefined, held: ReadonlyMap<string, ReadonlySet<bigint>>): bigint[] {
  const last = new Map<string, bigint>()
  return contracts.map((contractId) => {
    const c = current(contractId)
    if (c === undefined) throw new Error("the organization's nonce could not be read; try again")
    let n = (last.get(contractId) ?? nonceTip(c)) + 1n
    while (held.get(contractId)?.has(n)) n += 1n
    if (isNonceTooFar(c, n)) throw new Error("the organization's open requests hold every nonce Platform accepts: finish some first")
    last.set(contractId, n)
    return n
  })
}
