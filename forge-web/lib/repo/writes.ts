/**
 * Write paths — the browser signing surface for forge-v2 repos.
 *
 * Every write builds a document whose on-chain encoding matches forge-core byte for byte
 * (identifier fields as raw 32-byte values, `refNameHash = sha256(refName)`, event `kind`
 * integers), signs it through the {@link createDocumentIdempotent} WriteEngine, and returns
 * the estimate shown before signing plus the balance change it caused.
 *
 * `docs/contracts/forge-v2.md`: a repo is three documents in forge-core (`repo`,
 * the owner's `maintainer`, the first `config`), created resumably; members are `maintainer` /
 * `writer` documents the owner creates and deletes; issues, comments, reviews, `event`
 * (members), `authorEvent` (the author's review kinds) and `transition` (state changes) live in
 * forge-collab, and consensus
 * enforces every gate. `star` and `follow` are `indexOnly`: a delete carries the document's
 * values (the SDK's index-only delete). Issue and PR numbers are dense (§6): the contract's `dense`
 * rule requires the next number to be the repo's issue and PR totals plus one.
 *
 * RC1 (`forge-contracts/schema/build.py`): every stamped type carries `vis` ({@link withVis});
 * a member proves membership with `asMember` (= the signer) where a rule needs it (approve and
 * request-changes, posts to a locked thread); a member is added only with their `consent`.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { hexToBytes } from '@noble/hashes/utils.js'

import type { Network } from '../constants'
import type { ForgeIds } from '../deployments'
import { base58Encode, decodeIdentifier } from '../auth/base58'
import { idbDelete, idbEntries, idbGet, idbPut } from '../idb'
import { isGitRefName, type EventKind } from '../rules'
import { ENC_SPECIFIC_PEOPLE, RoleOracle, denseNumber, isAuthorKind, namesDenseRule, normalizeRepoName as normalizeV2RepoName, type Audience, type ClosedAs, type Role, type StateAction, type Visibility } from '../rules/v2'
import { fetchIdentityKeys, heldKeysText, usableEncryptionKey, type EncryptionOps } from '../auth/encryption-key'
import {
  ConsensusRefusal,
  DUPLICATE_UNIQUE_CODE,
  RULE_REFUSED_CODE,
  UnconfirmedWriteError,
  contentHash,
  countDocuments,
  createDocumentIdempotent,
  deleteDocumentIdempotent,
  previewCredits,
  queryAllDocuments,
  queryDocumentsWithProof,
  retryOnStaleContract,
  sumDocumentsGrouped,
  type DeleteResult,
  type PlainDocument,
  type WriteAuth,
  type WriteResult,
} from '../sdk'
import { DOC, asIdentifierString, withVis, type RepoRef } from './contract'
import { defaultProtectedPatterns, isRc1BranchName, isRc1OidHex, isRc1TagName } from '../rules'
import { invalidateMembers, memberDocOf, readMemberships, roleOfMemberDoc } from './members'
import { contractAdmitsBots, contractHasProperty } from './contract-shape'
import { refNameHash, repoContentWritten } from './push'
import type { PrivateDocType } from '../private'
import { AGENT_REQUEST_KIND } from '../rules/agent-request'
import { isSealedKind, privateWriter, sealForRepo, sealPrivatePerObject, sealedIntent, sealedTextUse, PrivateWriteError, type MembersPatch, type PrivateWriter } from './private-writes'
import { MEMBERS_TEXT_LIMIT, audienceFor, childAudience, hasMembersKey, keyedContentKey, knownAudience, madePublicByBundle, membersWriter, noteAudience, sealMembersContent, storedOnce, storedTargetOnce, targetAudience, type MembersWriter } from './members-writes'
import { LetterRefusedError, isLetterWriter, letterContentKey, letterThread, letterWriter, sdkLetterReads, sealLetterContent, type LetterWriter } from './letter-writes'
import { docAudience } from './private-content'
import { LETTER_EVENT_VALUE_TEXT, type LetterAsk } from '../view/audience'
import type { ParentLetter } from '../rules/letters'
import { invalidateRepoFeed } from './issues'
import { refuseIfBanned } from './bans'
import { readNewestManifestOfKind } from './packs'
import { PACK_KIND } from '../constants'
import { longBodyField } from './long-body'
import { createSealedRelease, sealedReleaseEnv, type SealedReleaseOptions, type SealedReleaseWritten } from './sealed-release'
import { noteTargetCreated } from './social'
import { refreshRoleOnRefusal, roleClaim } from './role-claim'
import { AUD, CONTENT_TYPES, EVENT_TARGET_AUD, declares, encVersion, withContentFields } from './mainnet-fields'
import { AUD_LETTER, AUD_MEMBERS, eventFields, type EventTarget } from '../rules/aud'
import { VerdictRefusedError, WRITER_ROLE_CODE, grantableRoles, holdsMembersKey, verdictRefusal } from '../rules/roles'
import { contractOf, repoSource } from './source'
import { MAX_PATTERN_CHARS } from './settings'
import { starShape } from './star-shape'
import { writeLock, writeTransition, type StateTarget } from './transitions'
import { LAG_RETRY_MS, isRuleRefusal, retryAfterLag } from './lag-retry'
import { sleep } from '../sdk/facade'
import { retryWhileMissing } from '../view/retry'
import { noteParticipation } from '../view/participation'
import { errorMessage } from '../utils'

/** The release rule that reads the tag's live total (RC1 O-04). */
const ONE_LIVE_RULE: ReadonlySet<string> = new Set(['oneLive'])

// ---------------------------------------------------------------------------
// event kind name → integer (parity with forge-core `event_kind_to_u64`)
// ---------------------------------------------------------------------------

/** The event kinds a member `event` may carry. Kept for callers that name them. */
export type EventKindName = EventKind

/** `event.kind` integers (forge-v2.md §3), parity with forge-core `event_kind_to_u64`. */
export const EVENT_KIND_CODE: Readonly<Record<EventKind, number>> = {
  close: 1,
  reopen: 2,
  merge: 3,
  labelAdd: 4,
  labelRemove: 5,
  assign: 6,
  unassign: 7,
  retarget: 8,
  draft: 9,
  ready: 10,
  threadResolve: 11,
  threadUnresolve: 12,
  reviewRequest: 13,
  reviewRequestRemove: 14,
  reviewDismiss: 15,
  headUpdate: 16,
  milestoneSet: 17,
  milestoneClear: 18,
  pin: 19,
  unpin: 20,
  lock: 21,
  unlock: 22,
  policyBypass: 23,
  hide: 24,
  unhide: 25,
}

/** Review verdicts (`review.verdict`) a member writes: approve and request changes carry `asMember`. */
export const VERDICT_INT = { approve: 1, requestChanges: 2, comment: 3 } as const
export type VerdictInput = keyof typeof VERDICT_INT

/**
 * A non-member's approve and request-changes (RC1 R-16): recorded, never counted (consensus
 * refuses 1/2 without a membership proof, and 4/5 with one).
 */
export const OUTSIDER_VERDICT_INT = { approve: 4, requestChanges: 5 } as const

/** Where a comment or review is posted from: whether the signer is a member, and whether the thread is locked. */
export interface PostContext {
  /** The signer holds a maintainer or writer document of the repo (as last read). */
  readonly isMember: boolean
  /** The target's conversation is locked (its transition sum is 16 or more). */
  readonly locked?: boolean
  /**
   * The signer's role, as {@link settledPost} reads it for an approve or request changes (which
   * {@link refuseVerdictForRole} refuses from Read or Triage before signing).
   */
  readonly role?: Role | null
}

/**
 * Refuse, before signing, an approve or request changes from a Read or Triage member (DESIGN
 * §3.5, D15): only Write and Maintain give verdicts. Parity: `dg pr review`.
 * @throws VerdictRefusedError
 */
export function refuseVerdictForRole(post: PostContext, verdict: VerdictInput): void {
  const refused = verdictRefusal(post.role, verdict)
  if (refused !== null) throw new VerdictRefusedError(refused)
}

/** Why a PR's author gets no verdict on it (§8.2 row 29; mainnet R-03 `authorNoVerdict` refuses it at consensus). */
export const OWN_VERDICT_REFUSED = "You can't approve or request changes on your own pull request."

/**
 * Refuse, before signing, an approve or request changes on PR `patchId` from its own author
 * (forge-core `Collab::review`): a comment is offered instead. A PR that cannot be read now is
 * left to consensus.
 * @throws VerdictRefusedError
 */
export async function refuseOwnVerdict(sdk: EvoSDK, repo: RepoRef, signer: string, patchId: string, verdict: VerdictInput): Promise<void> {
  if (verdict === 'comment') return
  const patch = await storedOnce(sdk, repo, DOC.patch, patchId)
  if (patch !== null && asIdentifierString(patch['$ownerId']) === signer) throw new VerdictRefusedError(OWN_VERDICT_REFUSED)
}

/** Why a non-member cannot comment on or review a locked thread. */
export const LOCKED_REASON = "This conversation is locked: only the repo's members can comment."

/** A non-member's post to a locked thread: consensus refuses it (`lockGate`). */
export function lockedOut(post: PostContext | undefined): boolean {
  return post?.locked === true && !post.isMember
}

/**
 * The `verdict` and membership proof of a review (RC1 R-15, R-16): a member's approve or request
 * changes proves membership (1/2 + `asMember`), a non-member's is 4/5; a comment verdict proves
 * it only on a locked thread (where consensus refuses a non-member's review).
 */
export function reviewVerdictFields(verdict: VerdictInput, signer: string, post: PostContext): Record<string, unknown> {
  if (verdict === 'comment') return { verdict: VERDICT_INT.comment, ...commentProof(signer, post) }
  if (!post.isMember) return { verdict: OUTSIDER_VERDICT_INT[verdict] }
  return { verdict: VERDICT_INT[verdict], asMember: decodeIdentifier(signer) }
}

/**
 * The membership proof a comment carries (RC1 R-15): a member's post to a locked thread proves it,
 * or consensus refuses it (`lockGate`). A post that needs none carries none: the proof is an
 * extra read at consensus, and a stale membership read would get it refused.
 */
export function commentProof(signer: string, post: PostContext | undefined): Record<string, unknown> {
  return post?.isMember === true && post.locked === true ? { asMember: decodeIdentifier(signer) } : {}
}

/**
 * `post` with its membership settled for a review of `verdict`: a non-member's approve or request
 * changes is recorded as 4/5, which never counts, and a non-member's post to a locked thread is
 * refused, so a "not a member" read (still loading, failed, or cached from before they were
 * added) is read again, uncached, before it decides either. An approve or request changes always
 * reads the signer's role now (`role`), which {@link refuseVerdictForRole} judges: a page's role
 * may be unread or stale.
 */
export async function settledPost(sdk: EvoSDK, repo: RepoRef, signer: string, post: PostContext, verdict: VerdictInput): Promise<PostContext> {
  const verdictGiven = verdict !== 'comment'
  if (!verdictGiven && (post.isMember || post.locked !== true)) return post
  const members = await readMemberships(sdk, repo)
  const role = new RoleOracle(members).currentRole(signer)
  return { ...post, isMember: post.isMember || role !== null, ...(verdictGiven ? { role } : {}) }
}

/** An issue or PR a write refers to: its document id and number. */
export interface WriteTarget {
  readonly id: string
  readonly number: number
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function isDuplicate(e: unknown): boolean {
  return e instanceof ConsensusRefusal && e.code === DUPLICATE_UNIQUE_CODE
}

/** The contract (forge-core, forge-collab or forge-community) a write of `documentType` targets. */
export function contractFor(repo: RepoRef, documentType: string): string {
  return repoSource(repo).repoQuery(documentType).dataContractId
}

/** `data` plus the `repoId` every repo-scoped type carries. */
function scoped(repo: RepoRef, data: Record<string, unknown>): Record<string, unknown> {
  return { repoId: decodeIdentifier(repo.repoId), ...data }
}

/** The document types whose writes can change an open issue or PR count. */
const COUNTED_TYPES: ReadonlySet<string> = new Set([DOC.issue, DOC.patch, DOC.transition])

/**
 * Drop the caches a write of `documentType` to `repo` invalidates, so the next read shows it.
 * Only a write that can change an open count makes the repo header refold its counts; a
 * comment, review or release does not.
 */
function afterWrite(repo: RepoRef, network: Network, documentType: string): void {
  invalidateRepoFeed(repo, { counts: COUNTED_TYPES.has(documentType) })
  invalidateMembers(repo, network)
}

/**
 * The content fields each type encrypts in a private repo (`private-repos.md` §4.3). Written out
 * by hand on purpose, apart from the sealer's `SEALED_FIELDS`: the plaintext guard must not be
 * derived from the code it guards. What gets sealed is {@link sealedTypeOf}.
 */
const CONTENT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  issue: ['title', 'body'],
  patch: ['title', 'body', 'baseRefName', 'sourceRefName'],
  comment: ['body', 'path'],
  review: ['body'],
  refUpdate: ['refName'],
  protectedRefUpdate: ['refName'],
  config: ['defaultBranch', 'protectedPatterns'],
  event: ['value'],
  authorEvent: ['value'],
  // `noPlain`'s fields, and `yanked` / `imported`, which a sealed release never carries (§16.2)
  release: ['name', 'notes', 'assets', 'assetManifest', 'yanked', 'imported'],
}

/**
 * Refuse a write that would put a private repo's content in plaintext on chain (a sealed write
 * carries `enc` and no content field; an event without a value has nothing to seal). Every
 * private write goes through here.
 */
export function assertNoPlaintext(
  repo: RepoRef,
  documentType: string,
  data: Readonly<Record<string, unknown>>,
  /** A public repo's members-only write: sealed, with no content field beside `enc` either. */
  membersOnly = false,
): void {
  const sealed = data['enc'] !== undefined && data['enc'] !== null
  if (repo.visibility !== 'private' && !membersOnly && !sealed) return
  const where = repo.visibility === 'private' ? 'a private repo' : 'members-only content'
  const fields = CONTENT_FIELDS[documentType] ?? []
  const leaked = fields.filter((f) => data[f] !== undefined && data[f] !== null && data[f] !== '')
  if (leaked.length > 0) {
    throw new Error(`refusing to write ${leaked.join(', ')} in plaintext to ${where}`)
  }
  if ((repo.visibility === 'private' || membersOnly) && fields.length > 0 && !sealed && documentType !== DOC.event && documentType !== DOC.authorEvent) {
    throw new Error(`refusing to write an unencrypted ${documentType} to ${where}`)
  }
}

/**
 * The type a private repo's `documentType` write with `data` is sealed as, or null
 * (`docs/security/private-repos.md` §4): an `issue`, `patch`, `comment` or `review` always (in
 * plaintext it would publish its text and be malformed for members), an `event` when it carries
 * a `value`. Labels and releases are plaintext in this release.
 */
function sealedTypeOf(documentType: string, data: Readonly<Record<string, unknown>>): PrivateDocType | null {
  if (isSealedKind(documentType)) return documentType
  const value = data['value']
  if (typeof value !== 'string' || value === '') return null
  // an author's event value is sealed only where `authorEvent` declares `enc` (mainnet M3):
  // `eventWrite` refuses it before here elsewhere
  return documentType === DOC.event ? 'event' : documentType === DOC.authorEvent ? 'authorEvent' : null
}

/**
 * Refuse a replace of sealed content in a private repo (a replace would publish plaintext next
 * to `enc`); private edits go through `sealEdit` (`private-writes.ts`), and {@link writeRepoDoc}
 * seals creates.
 */
export function refusePlaintextInPrivate(repo: RepoRef, documentType: string): void {
  if (repo.visibility === 'private' && isSealedKind(documentType)) {
    throw new Error(`this ${documentType} would be written in plaintext into a private repo; writing private content from here is not supported yet`)
  }
}

/**
 * Create one repo-scoped document: the right contract, `repoId` set, then drop the caches
 * the write invalidates. In a private repo an issue, PR, comment or review, or an event's
 * value, is sealed first ({@link sealedTypeOf}; `private-writes.ts`: into `enc` under the
 * current epoch), and nothing leaves here with plaintext content ({@link assertNoPlaintext}).
 */
export async function writeRepoDoc(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  documentType: string,
  data: Record<string, unknown>,
  intent?: string,
  /** A private repo's writer for this action (resolved here when not given; see `privateWriter`). */
  writer?: PrivateWriter,
  /**
   * What the action says, for a document the caller sealed itself (a sealed release): the retry
   * cache compares this instead of `data`, which is encrypted afresh on every attempt.
   */
  sealedContentKey?: string,
  options: WriteOptions = {},
): Promise<WriteResult> {
  // What the action says, before sealing: the retry cache compares this (sealed fields are
  // encrypted afresh on every attempt, so the sealed data never matches itself).
  let contentKey: string | undefined = sealedContentKey
  // A review's PR, read before sealing: the inbox follows a PR its reviewer reviewed (QW2-009).
  const patchId = data['patchId']
  const reviewed = documentType !== DOC.review ? '' : patchId instanceof Uint8Array ? base58Encode(patchId) : asIdentifierString(patchId)
  // The claimed role (`r`) of a gated type, and the refusal of a write the signer's role cannot
  // make, before anything is sealed or signed. `r` is plaintext: it goes on beside `enc`.
  const claim = await roleClaim(sdk, auth, repo, documentType, data)
  // Who it is for (DESIGN §3.3): a private repo's everything is members-only; in a public repo
  // what the caller settled (`audience`), and an event's value follows its target, read now,
  // as does its `tAud` where the contract declares it (mainnet M3, M4).
  const event = documentType === DOC.event || documentType === DOC.authorEvent ? await eventWrite(sdk, repo, documentType, data) : null
  const audience = event?.audience ?? (await writeAudience(sdk, repo, documentType, data, options.audience))
  const targetAud = event?.tAud != null ? { [EVENT_TARGET_AUD]: event.tAud } : {}
  const sealedType = audience === 'public' ? null : sealedTypeOf(documentType, data)
  if (sealedType !== null) {
    // The retry cache compares what the action says, kept in this browser: keyed under the
    // epoch's key (as forge-core's journal is), never a plain hash of sealed text, which would be
    // an equality oracle at rest.
    const said = contentHash(documentType, scoped(repo, data))
    if (audience === 'specificPeople') {
      // To specific people (DESIGN §4.2): the action's recipients, else the thread's re-listed.
      const w = options.letter ?? (await threadLetterWriter(sdk, auth, repo, documentType, data, null))
      contentKey = await letterContentKey(w, said, intent)
      data = await sealLetterContent(auth, repo, sealedType, data, w)
    } else if (repo.visibility === 'private') {
      const w = writer ?? (await privateWriter(sdk, auth, repo))
      contentKey = await keyedContentKey(w.keys, said)
      // D38: on the mainnet contract (forge-collab declares `aud`) new content is v0x03, per object
      // (issues, PRs, comments and reviews; of the events only a request to a bot, kind 27, whose
      // `read` letter hands the bot the task's own key: other events gain nothing from one)
      const request = sealedType === 'event' && data['kind'] === AGENT_REQUEST_KIND
      const perObject = (CONTENT_TYPES.has(sealedType) || request) && (await declares(sdk, repo, DOC.issue, AUD))
      data = await sealForRepo(sdk, auth, repo, sealedType, data, w, perObject ? sealPrivatePerObject : undefined)
      // D14: every sealed write by a member carries `asMember`.
      if (w.isMember === true) data = withMemberProof(documentType, data, auth.identityId)
      intent = sealedIntent(intent, w.keys)
    } else {
      const w = options.membersWriter ?? (await membersWriter(sdk, auth, repo))
      contentKey = await keyedContentKey(w.keys, said)
      data = await sealMembersContent(auth, sealedType, data, w, options.membersPatch)
      intent = sealedIntent(intent, w.keys)
    }
  }
  // `aud` and `mRole` where the contract declares them (mainnet L1, L2), from the document as signed
  data = await withContentFields(sdk, auth, repo, documentType, data)
  assertNoPlaintext(repo, documentType, data, sealedType !== null && repo.visibility === 'public')
  let result: WriteResult | undefined
  try {
    const signed = data
    result = await refreshRoleOnRefusal(repo, auth, documentType, () =>
      createDocumentIdempotent(sdk, auth, {
        contractId: contractFor(repo, documentType),
        documentType,
        // The stamp goes on after sealing: it is plaintext on chain, never part of `enc`.
        data: scoped(repo, withVis(repo.visibility, documentType, { ...signed, ...claim, ...targetAud })),
        ...(intent ? { intent } : {}),
        ...(contentKey ? { contentKey } : {}),
      }),
    )
    return result
  } finally {
    // A new issue or PR raises its total's floor BEFORE the caches drop: dropping them tells the
    // repo header to re-read its counts at once, and that read must wait out a node a block
    // behind rather than cache the old total for the new write generation (QW-064).
    if (result?.confirmed && (documentType === DOC.issue || documentType === DOC.patch)) noteTargetCreated(repo, documentType === DOC.issue ? 'issue' : 'patch')
    if (result?.confirmed && reviewed !== '') void noteParticipation(auth.network, auth.identityId, reviewed, 'reviewed')
    // A follow-up write on it (a label right after the create) must not wait on a node that
    // does not show it yet to learn who it is for.
    // (A private repo's audience matters only for a message to specific people, recorded too.)
    if (result?.confirmed && (repo.visibility === 'public' || audience === 'specificPeople') && (documentType === DOC.issue || documentType === DOC.patch || documentType === DOC.comment)) {
      noteAudience(repo, result.documentId, audience)
    }
    afterWrite(repo, auth.network, documentType)
  }
}

/** How {@link writeRepoDoc} writes a public repo's content. */
export interface WriteOptions {
  /**
   * Who an issue, comment or review of a public repo is for, as its writer settled it
   * ({@link childAudience}; default public). An event's value always follows its target.
   */
  readonly audience?: Audience
  /** The action's members key (one fresh read for a review and its comments, a renumbered issue). */
  readonly membersWriter?: MembersWriter
  /**
   * Who a message to specific people goes to (`audience` `specificPeople`): resolved once for the
   * action (a review and its comments, a renumbered issue). Absent: the thread's people re-listed.
   */
  readonly letter?: LetterWriter
  /** A members-only PR: how it names its branches and head (`private-writes.ts` {@link MembersPatch}). */
  readonly membersPatch?: MembersPatch
}

/**
 * The {@link LetterWriter} of a `documentType` write with `data` of `repo`, as `ask` asks (null:
 * the thread's people re-listed; a writer already resolved for the action is used as it is): an
 * issue has no thread; a comment or review sits under its target, the comment it replies to and
 * that thread's root, each opened as the writer.
 */
export async function threadLetterWriter(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  documentType: string,
  data: Readonly<Record<string, unknown>>,
  ask: LetterAsk | LetterWriter | null,
  /** Messages to specific people the composer replies under besides the stored thread (one it forwards), as their writers listed them. */
  extraParents: readonly ParentLetter[] = [],
): Promise<LetterWriter> {
  if (isLetterWriter(ask)) return ask
  const idOf = (field: string): string => {
    const v = data[field]
    return v instanceof Uint8Array ? base58Encode(v) : asIdentifierString(v)
  }
  const targetId = documentType === DOC.review ? idOf('patchId') : documentType === DOC.comment ? idOf('targetId') : ''
  const replyTo = documentType === DOC.comment ? idOf('replyTo') : ''
  const stored =
    targetId === ''
      ? { parents: [], membersOnlyParent: repo.visibility === 'private' }
      : await letterThread(sdk, auth, repo, (type, id) => storedOnce(sdk, repo, type, id), {
          targetId,
          ...(replyTo !== '' ? { replyTo } : {}),
          ...(documentType === DOC.review ? { targetType: 'patch' as const } : {}),
        })
  const thread = extraParents.length === 0 ? stored : { ...stored, parents: [...stored.parents, ...extraParents] }
  return letterWriter(auth, repo, ask, thread, sdkLetterReads(sdk, auth, repo))
}

/** The member types whose writes carry the signer's `asMember` proof (forge-core `MEMBER_PROOF_TYPES`). */
const MEMBER_PROOF_TYPES: ReadonlySet<string> = new Set([DOC.issue, DOC.patch, DOC.comment, DOC.review])

/** `data` with the signer's `asMember` (D14), unless its type carries none or it is a non-member's verdict (4/5). */
function withMemberProof(documentType: string, data: Record<string, unknown>, signer: string): Record<string, unknown> {
  if (!MEMBER_PROOF_TYPES.has(documentType)) return data
  const verdict = data['verdict']
  if (verdict === OUTSIDER_VERDICT_INT.approve || verdict === OUTSIDER_VERDICT_INT.requestChanges) return data
  return { ...data, asMember: decodeIdentifier(signer) }
}

/** The identifier `data[field]` holds, as base58 (it may be bytes or text); '' when it holds none. */
function identifierField(data: Readonly<Record<string, unknown>>, field: string): string {
  const v = data[field]
  return v instanceof Uint8Array ? base58Encode(v) : asIdentifierString(v)
}

/** {@link identifierField}, refused before anything is written when `what` names no `field`: who can read it is unknown. */
function namedIdentifier(data: Readonly<Record<string, unknown>>, field: string, what: string): string {
  const id = identifierField(data, field)
  if (id === '') throw new PrivateWriteError(`this ${what} names no ${field}, so who can read it is unknown; nothing was written`)
  return id
}

/** The `version` byte of the `enc` an audience is written with (the target an event's rules read). */
function encOfAudience(repo: RepoRef, a: Audience): number | null {
  if (a === 'public') return null
  if (a === 'specificPeople') return ENC_SPECIFIC_PEOPLE
  return repo.visibility === 'private' ? 0x01 : 0x03
}

/**
 * Who an `event` or `authorEvent` write's value is for, and the `tAud` it carries (forge-core
 * `Collab::event_fields`; the rule is `rules/aud.ts` `eventFields`): a value follows its target,
 * plaintext on a public one, sealed under the members key on a members-only one (on the mainnet
 * contract also after a maintainer's bundle made the target public: it keeps `aud = 1`), refused
 * before signing on a message to specific people (an event names no recipients), and on an author
 * event where `authorEvent` has no `enc`. `tAud` is the target's stored `aud`, where the contract
 * declares it. On a contract without `tAud` (sakura) the target is read as before, through its
 * audience; with it, from the stored target itself, failing closed.
 */
export async function eventWrite(sdk: EvoSDK, repo: RepoRef, documentType: string, data: Readonly<Record<string, unknown>>): Promise<{ readonly audience: Audience; readonly tAud: number | null }> {
  const value = data['value']
  const hasValue = typeof value === 'string' && value !== ''
  const author = documentType === DOC.authorEvent
  const [tAud, authorEnc] = await Promise.all([declares(sdk, repo, documentType, EVENT_TARGET_AUD), author && hasValue ? declares(sdk, repo, DOC.authorEvent, 'enc') : false])
  const valueless: Audience = repo.visibility === 'private' ? 'members' : 'public'
  if (!hasValue && !tAud) return { audience: valueless, tAud: null }
  const targetId = namedIdentifier(data, 'targetId', 'event')
  const target = tAud ? await storedEventTarget(sdk, repo, targetId, hasValue) : await eventTargetAudience(sdk, repo, targetId)
  const f = eventFields({ tAud, authorEnc }, author, target, hasValue)
  switch (f.value) {
    case 'none':
      return { audience: valueless, tAud: f.tAud }
    case 'plain':
      return { audience: 'public', tAud: f.tAud }
    case 'sealed':
      return { audience: 'members', tAud: f.tAud }
    case 'refused':
      // A value on a message to specific people is refused (decided for 2A): never sealed under
      // the members key, never written in plaintext.
      if (target.aud === AUD_LETTER || target.enc === ENC_SPECIFIC_PEOPLE) throw new LetterRefusedError(LETTER_EVENT_VALUE_TEXT)
      throw new PrivateWriteError(`this is ${repo.visibility === 'private' ? 'in a private repo' : 'members-only'}, so its author can change its base only with write access; ask a member with write access to change it; nothing was written`)
  }
}

/** An event's target as its audience says (the contract has no `tAud`): what the folds always read. */
async function eventTargetAudience(sdk: EvoSDK, repo: RepoRef, targetId: string): Promise<EventTarget> {
  if (repo.visibility === 'private') {
    const known = knownAudience(repo, targetId)
    const stored = known !== undefined ? null : await storedTargetOnce(sdk, repo, targetId)
    const letter = known === 'specificPeople' || (stored !== null && docAudience(stored) === 'specificPeople')
    return { enc: encOfAudience(repo, letter ? 'specificPeople' : 'members') }
  }
  // a maintainer's bundle made it public for everyone: its target reads as public
  return { enc: encOfAudience(repo, await targetAudience(sdk, repo, targetId)) }
}

/** How often an event's target that is not visible yet is read again (a block behind) before the write is refused. */
const EVENT_TARGET_RETRIES = 3

/**
 * An event's target as stored (the contract has `tAud`): its own `aud` and `enc`, read and waited
 * for like a parent; a target this tab just wrote may stand for itself until a node shows it.
 * Whether a maintainer's bundle made it public is read only where it matters: a value on a sealed
 * target that states no `aud`.
 */
async function storedEventTarget(sdk: EvoSDK, repo: RepoRef, targetId: string, hasValue: boolean): Promise<EventTarget> {
  const read = async (): Promise<{ type: string; doc: PlainDocument } | null> => {
    for (const type of [DOC.issue, DOC.patch]) {
      const doc = await storedOnce(sdk, repo, type, targetId)
      if (doc !== null) return { type, doc }
    }
    return null
  }
  // one this tab just wrote is not waited for: it stands for itself
  const known = knownAudience(repo, targetId)
  const found = known !== undefined ? await read() : await retryWhileMissing(read, EVENT_TARGET_RETRIES)
  if (found === null) {
    if (known === undefined) throw new PrivateWriteError('the issue or pull request this names was not found, so who can read it is unknown; nothing was written')
    const enc = encOfAudience(repo, known)
    const stated = enc !== null && (await declares(sdk, repo, DOC.issue, AUD))
    return { aud: stated ? (enc === ENC_SPECIFIC_PEOPLE ? AUD_LETTER : AUD_MEMBERS) : null, enc }
  }
  const raw = found.doc[AUD]
  const aud = typeof raw === 'number' ? raw : typeof raw === 'bigint' ? Number(raw) : null
  const enc = encVersion(found.doc['enc'])
  const bundled = hasValue && aud === null && enc !== null && enc !== ENC_SPECIFIC_PEOPLE && repo.visibility === 'public' && (await madePublicByBundle(sdk, repo, found.type, found.doc))
  return { aud, enc, bundled }
}

/**
 * The audience a `documentType` write of `repo` with `data` takes, safe by default: members-only
 * in a private repo; in a public one what the caller settled (`requested`), else what its parents
 * say (DESIGN §3.3), read from the stored documents and failing closed: a comment the narrowest
 * of its target, the comment it replies to and that thread's root; a review its PR's; an event's
 * value its target's. An issue or PR has no parent (public unless requested). A public repo with
 * no members key reads nothing ({@link childAudience} / {@link targetAudience} answer at once).
 */
async function writeAudience(
  sdk: EvoSDK,
  repo: RepoRef,
  documentType: string,
  data: Readonly<Record<string, unknown>>,
  requested: Audience | undefined,
): Promise<Audience> {
  // A comment or review is always checked against its parents, even when the caller asked for
  // an audience: a requested "public" under a members-only parent is refused, never written.
  const asked = requested !== undefined ? { requested } : {}
  if (documentType === DOC.comment) {
    const replyTo = identifierField(data, 'replyTo')
    return childAudience(sdk, repo, { targetId: namedIdentifier(data, 'targetId', 'comment'), ...(replyTo !== '' ? { replyTo } : {}), ...asked })
  }
  if (documentType === DOC.review) return childAudience(sdk, repo, { targetId: namedIdentifier(data, 'patchId', 'review'), ...asked })
  return audienceFor(repo, requested, null)
}

/** A write that found its unique slot already held by the signer: success, nothing spent. */
function alreadyThere(documentId: string | null): WriteResult {
  return { documentId: documentId ?? '', confirmed: true, cost: previewCredits(0), actualCredits: 0 }
}

/** A delete of something already gone. */
const ALREADY_GONE: DeleteResult = { deleted: true, actualCredits: 0 }

/** Run a create; a duplicate-unique refusal (the signer's own earlier write) is success. */
async function createOrExisting(create: () => Promise<WriteResult>, findExisting: () => Promise<string | null> = async () => null): Promise<WriteResult> {
  try {
    return await create()
  } catch (e) {
    if (!isDuplicate(e)) throw e
    return alreadyThere(await findExisting())
  }
}

/** The `$id` of the first row, or null. */
function firstId(documents: readonly Record<string, unknown>[]): string | null {
  const id = documents[0]?.['$id']
  return typeof id === 'string' ? id : null
}

// ---------------------------------------------------------------------------
// Issue numbering (forge-v2.md §6: dense, one sequence for issues and PRs)
// ---------------------------------------------------------------------------

/**
 * The number the next issue or PR of a repo must carry: the proved `issue` and `patch` totals
 * (`perRepo`) plus one (the contract's `dense` rule counts the new document). Null when no u32
 * number is left.
 */
export async function nextNumber(sdk: EvoSDK, repo: RepoRef): Promise<number | null> {
  const source = repoSource(repo)
  const [issues, patches] = await Promise.all([countDocuments(sdk, source.repoQuery(DOC.issue)), countDocuments(sdk, source.repoQuery(DOC.patch))])
  return denseNumber(issues, patches)
}

/** Whether a refusal says the number was not the dense next one (another create landed first). */
function isDenseRefusal(e: unknown): boolean {
  return e instanceof ConsensusRefusal && e.code === RULE_REFUSED_CODE && namesDenseRule(e.message)
}

// ---------------------------------------------------------------------------
// Issues / comments / events / reviews
// ---------------------------------------------------------------------------

/** A created issue: the write result plus the allocated issue number. */
export interface CreateIssueResult extends WriteResult {
  readonly number: number
  /** Who it was written for (a follow-up write on it, a label, takes this instead of a lookup). */
  readonly audience?: Audience
}

/**
 * Create an `issue` (ungated; anyone). The number is the dense next one ({@link nextNumber});
 * when consensus refuses it (another issue or PR landed between the read and the write: a
 * `dense` refusal, or the unique index), the totals are read again and `onRetry` is told, so
 * the UI can say "Someone took #42 a moment ago; retrying as #43" (`ux-dx-spec.md` §1d).
 */
export async function createIssue(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  input: { title: string; body: string; intent?: string; audience?: Audience; letter?: LetterAsk },
  onRetry?: (taken: number, next: number) => void,
): Promise<CreateIssueResult> {
  // A maintainer's ban (UPDATE-1): refused before signing, as `dg` does (E610).
  await refuseIfBanned(sdk, repo, auth.network, auth.identityId)
  // Who it is for: an issue has no parent (public by default; members-only or specific people on request).
  const audience = audienceFor(repo, input.audience, null)
  const data: Record<string, unknown> = { title: input.title }
  if (audience === 'specificPeople') {
    // Who it goes to is fixed now, once for every renumbered attempt; its text has no long-body
    // form (the recipients' slots live in `enc`): too long is refused by the seal.
    const letter = await threadLetterWriter(sdk, auth, repo, DOC.issue, data, input.letter ?? null)
    if (input.body.length > 0) data['body'] = input.body
    return createNumbered(sdk, auth, repo, 'issue', data, input.intent, onRetry, audience, letter)
  }
  // A body longer than its field: its full text stored first (forge-v2.md §6.3), once for
  // every renumbered attempt.
  const body = await longBodyField(sdk, auth, repo, 'issue', input.body, { title: input.title }, input.intent, audience)
  if (body.length > 0) data['body'] = body
  return createNumbered(sdk, auth, repo, 'issue', data, input.intent, onRetry, audience)
}

/** A PR to open (forge-core `PatchInput`). */
export interface PatchInput {
  readonly title: string
  readonly body: string
  /** The branch to merge into, full name (`refs/heads/main`). */
  readonly baseRefName: string
  /** The repo holding the head (this repo, or a fork of it), base58. */
  readonly sourceRepoId: string
  /** The branch the head was pushed to in the source repo, full name. */
  readonly sourceRefName: string
  /** The head commit, hex. */
  readonly headOid: string
  /** Open as a draft (review-parity P6): the patch, then a draft `transition` (kind 14). */
  readonly draft?: boolean
  /**
   * A members-only PR (mixed-visibility DESIGN §4.4) of a public repo: which branches are public,
   * and for a members-only source the real head and the salt its blind ({@link headOid}) was made
   * under (rule C: `headOid` is then the blind copied from the source branch's ref update).
   */
  readonly members?: MembersPatch
}

/**
 * The `patch` document data (without `repoId` and `number`) forge-core `patch_props` writes:
 * `title`, `body` when non-empty, `baseRefNameHash = sha256(baseRefName)`, `baseRefName`,
 * `sourceRepoId`, `sourceRefNameHash = sha256(sourceRefName)`, `sourceRefName`, `headOid`.
 */
export function patchData(input: PatchInput): Record<string, unknown> {
  if (input.title.trim() === '') throw new Error('a title is required')
  for (const name of [input.baseRefName, input.sourceRefName]) {
    if (!isGitRefName(name)) {
      throw new Error(`illegal ref name ${JSON.stringify(name)}`)
    }
  }
  if (!isRc1OidHex(input.headOid)) throw new Error('the PR head must be a 20- or 32-byte oid (SHA-1 or SHA-256)')
  const head = hexToBytes(input.headOid)
  const data: Record<string, unknown> = { title: input.title }
  if (input.body.length > 0) data['body'] = input.body
  data['baseRefNameHash'] = refNameHash(input.baseRefName)
  data['baseRefName'] = input.baseRefName
  data['sourceRepoId'] = decodeIdentifier(input.sourceRepoId)
  data['sourceRefNameHash'] = refNameHash(input.sourceRefName)
  data['sourceRefName'] = input.sourceRefName
  data['headOid'] = head
  return data
}

/**
 * Open a PR (`patch`, ungated), numbered in the issues' sequence. A draft is the patch and then
 * its author's draft `transition`; when that second write fails the PR is open and ready, and the
 * error says so (the author can convert it from the PR page).
 */
export async function createPatch(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  input: PatchInput & { intent?: string },
  onRetry?: (taken: number, next: number) => void,
): Promise<CreateIssueResult> {
  // A maintainer's ban (UPDATE-1): refused before signing, as `dg` does (E610).
  await refuseIfBanned(sdk, repo, auth.network, auth.identityId)
  // A body longer than its field: its full text stored first (forge-v2.md §6.3).
  const others = { title: input.title, baseRefName: input.baseRefName, sourceRefName: input.sourceRefName }
  const audience: Audience = input.members !== undefined ? 'members' : repo.visibility === 'private' ? 'members' : 'public'
  if (input.members !== undefined && repo.visibility !== 'public') throw new Error('members-only pull requests are written in public repos')
  const body = await longBodyField(sdk, auth, repo, 'patch', input.body, others, input.intent, audience)
  const created = await createNumbered(sdk, auth, repo, 'patch', patchData({ ...input, body }), input.intent, onRetry, audience, undefined, input.members)
  if (input.draft !== true) return created
  const target: StateTarget = { id: created.documentId, number: created.number, type: 'patch', author: auth.identityId }
  try {
    await setTargetState(sdk, auth, repo, { target, action: 'draft', isMember: false, ...(input.intent ? { intent: `${input.intent}:draft` } : {}) })
  } catch (e) {
    throw new DraftMarkError(created, e)
  }
  return created
}

/**
 * The PR was opened, but marking it a draft did not confirm: it is open and ready for review, or
 * (an unconfirmed write) may still become a draft. Never create the PR again on this error.
 */
export class DraftMarkError extends Error {
  constructor(
    readonly created: CreateIssueResult,
    readonly cause: unknown,
  ) {
    super(
      cause instanceof UnconfirmedWriteError
        ? `PR #${created.number} was opened; marking it a draft was sent but is not confirmed yet. Check the PR page`
        : `PR #${created.number} was opened, but marking it a draft failed (${cause instanceof Error ? cause.message : String(cause)}); convert it to a draft from the PR page`,
    )
    this.name = 'DraftMarkError'
  }
}

/** Create a numbered `issue` / `patch`, taking the next dense number again when another landed first. */
async function createNumbered(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  type: 'issue' | 'patch',
  fields: Record<string, unknown>,
  intentBase: string | undefined,
  onRetry?: (taken: number, next: number) => void,
  audience: Audience = repo.visibility === 'private' ? 'members' : 'public',
  /** A message to specific people: who it goes to, for every renumbered attempt. */
  letter?: LetterWriter,
  /** A members-only PR: how it names its branches and head. */
  membersPatch?: MembersPatch,
): Promise<CreateIssueResult> {
  const noun = type === 'issue' ? 'issue' : 'PR'
  // A private repo, or members-only content: refuse over-long text before numbering, and seal
  // every renumbered retry under the one writer of this action (the AD binds each new number).
  let writer: PrivateWriter | undefined
  let members: MembersWriter | undefined
  if (audience === 'specificPeople') {
    if (letter === undefined) throw new Error('a message to specific people needs its recipients')
  } else if (repo.visibility === 'private') {
    const { used, limit } = sealedTextUse(type, fields)
    if (limit !== null && used > limit) {
      throw new PrivateWriteError(`the text is too long for a private repo: an encrypted ${type} holds at most ${limit} bytes of text (this one has ${used})`)
    }
    writer = await privateWriter(sdk, auth, repo)
  } else if (audience === 'members') {
    const { used } = sealedTextUse(type, fields)
    if (used > MEMBERS_TEXT_LIMIT[type]) {
      throw new PrivateWriteError(`the text is too long: a members-only ${type} holds at most ${MEMBERS_TEXT_LIMIT[type]} bytes of text (this one has ${used})`)
    }
    members = await membersWriter(sdk, auth, repo)
  }
  const next = (): Promise<number | null> => nextNumber(sdk, repo)
  // A retry of this action first finishes the number its last attempt signed: once that
  // attempt is visible, the totals would give the next number, a new cache key, and a second
  // issue (the pending write under the old number would never be looked at).
  const triedKey = intentBase ? `forge:numbered:${auth.network}:${repo.repoId}:${type}:${intentBase}` : null
  let number = readTriedNumber(triedKey) ?? (await next())
  for (let attempt = 0; attempt < 4; attempt++) {
    if (number === null) throw new Error(`this repo has no ${noun} numbers left`)
    try {
      // Each number is its own write: a renumbered retry must not reuse the earlier bytes.
      const intent = intentBase ? `${intentBase}#${number}` : undefined
      writeTriedNumber(triedKey, number)
      const result = await writeRepoDoc(sdk, auth, repo, DOC[type], { number, tk: type === 'issue' ? 0 : 1, ...fields }, intent, writer, undefined, {
        audience,
        ...(members ? { membersWriter: members } : {}),
        ...(letter ? { letter } : {}),
        ...(membersPatch ? { membersPatch } : {}),
      })
      writeTriedNumber(triedKey, null)
      return { ...result, number, audience }
    } catch (e) {
      // Refused for good (not a numbering race, which is renumbered below): nothing under this
      // number is pending, so the action does not pin it any more. After a SupersededWriteError
      // the number stays pinned on purpose: its intent `base#N` holds the tombstone, so every
      // later retry of this action lands there and is answered the same way, never given a
      // fresh number and posted as a second document.
      const race = isDuplicate(e) || isDenseRefusal(e)
      if (e instanceof ConsensusRefusal && !race) writeTriedNumber(triedKey, null)
      if (e instanceof UnconfirmedWriteError) {
        // Not seen yet. If someone else holds the number, ours was refused: renumber.
        const holder = await numberHolder(sdk, repo, number).catch(() => undefined)
        if (holder === undefined || holder === null || holder === auth.identityId) throw e
      } else if (!race) throw e
      const taken: number = number
      if (isDenseRefusal(e)) {
        // `dense` judges the totals the validating node holds: after about a block they are
        // current, and the fresh read is the number to use (a node a block behind may have
        // refused one that was right, so it is not skipped).
        await sleep(LAG_RETRY_MS[0] as number)
        number = await next()
        // A read from a node further behind still never goes below the refused number.
        if (number !== null && number < taken) number = taken
      } else {
        // The number is held (the unique index): the next one, even if a read still lags.
        number = await next()
        if (number !== null && number <= taken) number = taken + 1
      }
      if (number !== null && number !== taken) onRetry?.(taken, number)
    }
  }
  throw new Error(`could not claim ${type === 'issue' ? 'an issue' : 'a PR'} number after several attempts; try again`)
}

/** How long a remembered number is kept: as long as the pending-write cache it points into. */
const TRIED_NUMBER_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** The number the last attempt of a numbered action signed (null when none is pending). */
function readTriedNumber(key: string | null): number | null {
  if (key === null || typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === null) return null
    const { n, at } = JSON.parse(raw) as { n?: unknown; at?: unknown }
    if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0 || typeof at !== 'number' || Date.now() - at > TRIED_NUMBER_MAX_AGE_MS) {
      window.localStorage.removeItem(key)
      return null
    }
    return n
  } catch {
    return null
  }
}

function writeTriedNumber(key: string | null, number: number | null): void {
  if (key === null || typeof window === 'undefined') return
  try {
    if (number === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, JSON.stringify({ n: number, at: Date.now() }))
  } catch {
    // Best effort, like the pending-write cache it points into.
  }
}

/** Who holds `number` (its `$ownerId`) among the repo's issues and PRs (one sequence), or null. */
async function numberHolder(sdk: EvoSDK, repo: RepoRef, number: number): Promise<string | null> {
  const source = repoSource(repo)
  const held = await Promise.all(
    [DOC.issue, DOC.patch].map((t) => queryDocumentsWithProof(sdk, source.repoQuery(t, { where: [['number', '==', number]], limit: 1 }))),
  )
  const owner = held.flatMap((r) => r.documents)[0]?.['$ownerId']
  return typeof owner === 'string' ? owner : null
}

/**
 * Create a `comment` on an issue or PR (ungated; author-owned). `replyTo` must name a thread's
 * root comment (RC1 R-14: consensus refuses a reply to a reply). On a locked thread only a
 * member can post, with the proof ({@link commentProof}); a non-member is refused here.
 */
export async function createComment(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  input: {
    targetId: string
    body: string
    replyTo?: string
    intent?: string
    post?: PostContext
    audience?: Audience
    letter?: LetterAsk | LetterWriter
    /** A forwarded message to specific people this comment answers (DESIGN D26): its people can't be left out. */
    letterParents?: readonly ParentLetter[]
  },
): Promise<WriteResult> {
  // A maintainer's ban (UPDATE-1): refused before signing, as `dg` does (E610).
  await refuseIfBanned(sdk, repo, auth.network, auth.identityId)
  if (lockedOut(input.post)) throw new Error(LOCKED_REASON)
  // Who it is for (DESIGN §3.3): the narrowest of the issue or PR, the comment it replies to and
  // that thread's root, unless the writer asked for a narrower one; read before anything is stored.
  const audience = await childAudience(sdk, repo, { targetId: input.targetId, ...(input.replyTo ? { replyTo: input.replyTo } : {}), ...(input.audience ? { requested: input.audience } : {}) })
  const data: Record<string, unknown> = { targetId: decodeIdentifier(input.targetId) }
  if (input.replyTo) data['replyTo'] = decodeIdentifier(input.replyTo)
  if (audience === 'specificPeople') {
    // To specific people: no long-body form (too long is refused by the seal).
    const letter = await threadLetterWriter(sdk, auth, repo, DOC.comment, data, input.letter ?? null, input.letterParents)
    return writeRepoDoc(sdk, auth, repo, DOC.comment, { ...data, body: input.body, ...commentProof(auth.identityId, input.post) }, input.intent, undefined, undefined, { audience, letter })
  }
  // A body longer than its field: its full text stored first (forge-v2.md §6.3).
  data['body'] = await longBodyField(sdk, auth, repo, 'comment', input.body, {}, input.intent, audience)
  return writeRepoDoc(sdk, auth, repo, DOC.comment, { ...data, ...commentProof(auth.identityId, input.post) }, input.intent, undefined, undefined, { audience })
}

/**
 * The event kinds RC1 refuses as a member `event` (`kind` ≥ 4, `noState`): close, reopen and
 * merge, draft and ready, lock and unlock are transitions.
 */
export const TRANSITION_EVENT_KINDS: ReadonlySet<EventKindName> = new Set<EventKindName>(['close', 'reopen', 'merge', 'draft', 'ready', 'lock', 'unlock'])

/** The document data of an event on `target`. */
function eventData(
  target: WriteTarget,
  kind: EventKindName,
  extra: { value?: string; oidHex?: string } = {},
): Record<string, unknown> {
  if (TRANSITION_EVENT_KINDS.has(kind)) throw new Error(`${kind} is a transition, not an event`)
  const data: Record<string, unknown> = {
    targetId: decodeIdentifier(target.id),
    targetNumber: target.number,
    kind: EVENT_KIND_CODE[kind],
  }
  if (extra.value !== undefined && extra.value.length > 0) data['value'] = extra.value
  if (extra.oidHex !== undefined && extra.oidHex.length > 0) data['oid'] = hexToBytes(extra.oidHex)
  return data
}

/**
 * Append a member `event` (a label, an assignee, a milestone, a pin, …). Consensus admits it only
 * from a current maintainer or writer (40120 otherwise).
 */
export async function addEvent(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  input: { target: WriteTarget; kind: EventKindName; value?: string; oidHex?: string; intent?: string },
): Promise<WriteResult> {
  return writeRepoDoc(sdk, auth, repo, DOC.event, eventData(input.target, input.kind, input), input.intent)
}

/**
 * Which document an event of `kind` by the viewer must be: a member's `event` (every kind),
 * else the author's `authorEvent` for an author kind, else null (no gate admits it). Parity:
 * forge-core `kind_route`.
 */
export function eventRoute(params: {
  readonly viewer: string
  readonly author: string
  readonly isMember: boolean
  readonly kind: EventKind
}): 'event' | 'authorEvent' | null {
  // A member's event is cheaper and needs no authorship; the author path needs no membership.
  if (params.isMember) return 'event'
  return params.viewer === params.author && isAuthorKind(params.kind) ? 'authorEvent' : null
}

/**
 * Close, reopen, merge, draft or ready an issue or PR: one `transition`, the legal move from its
 * current state, by a member or by its author ({@link writeTransition}).
 */
export async function setTargetState(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  input: { target: StateTarget; action: StateAction; isMember: boolean; oidHex?: string; intent?: string; closed?: ClosedAs; closedByPr?: number },
): Promise<WriteResult> {
  return writeTransition(sdk, auth, repo, (type, data, intent) => writeRepoDoc(sdk, auth, repo, type, data, intent), input)
}

/**
 * Lock or unlock the conversation on an issue or PR: one member `transition` (kinds 3/4 or 18/19;
 * {@link writeLock}). Once locked, consensus refuses comments and reviews from non-members.
 */
export async function setLock(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  input: { target: StateTarget; lock: boolean; isMember: boolean; intent?: string },
): Promise<WriteResult> {
  return writeLock(sdk, auth, repo, (type, data, intent) => writeRepoDoc(sdk, auth, repo, type, data, intent), input)
}

/**
 * Submit a PR review: a verdict on `commitOid` (the head it was made against). A member's approve
 * or request changes proves membership; a non-member's is recorded as 4/5
 * ({@link reviewVerdictFields}); on a locked PR a non-member is refused here.
 */
export async function createReview(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  input: {
    patchId: string
    verdict: VerdictInput
    commitOid: string
    body?: string
    intent?: string
    post: PostContext
    audience?: Audience
    letter?: LetterAsk | LetterWriter
    /** A forwarded message to specific people the review's text answers: its people can't be left out. */
    letterParents?: readonly ParentLetter[]
  },
): Promise<WriteResult> {
  // A maintainer's ban (UPDATE-1): refused before signing, as `dg` does (E610).
  await refuseIfBanned(sdk, repo, auth.network, auth.identityId)
  if (!isRc1OidHex(input.commitOid)) throw new Error('a review names a 20- or 32-byte commit')
  const post = await settledPost(sdk, repo, auth.identityId, input.post, input.verdict)
  refuseVerdictForRole(post, input.verdict)
  await refuseOwnVerdict(sdk, repo, auth.identityId, input.patchId, input.verdict)
  if (lockedOut(post)) throw new Error(LOCKED_REASON)
  // Who its text is for (its verdict is always public, D15): the PR's, unless asked narrower.
  const audience = await childAudience(sdk, repo, { targetId: input.patchId, ...(input.audience ? { requested: input.audience } : {}) })
  const data: Record<string, unknown> = {
    patchId: decodeIdentifier(input.patchId),
    ...reviewVerdictFields(input.verdict, auth.identityId, post),
    commitOid: hexToBytes(input.commitOid),
  }
  if (audience === 'specificPeople') {
    // To specific people: no long-body form (too long is refused by the seal).
    if (input.body && input.body.length > 0) data['body'] = input.body
    const letter = await threadLetterWriter(sdk, auth, repo, DOC.review, data, input.letter ?? null, input.letterParents)
    return writeRepoDoc(sdk, auth, repo, DOC.review, data, input.intent, undefined, undefined, { audience, letter })
  }
  // A body longer than its field: its full text stored first (forge-v2.md §6.3).
  if (input.body && input.body.length > 0) data['body'] = await longBodyField(sdk, auth, repo, 'review', input.body, {}, input.intent, audience)
  return writeRepoDoc(sdk, auth, repo, DOC.review, data, input.intent, undefined, undefined, { audience })
}

// ---------------------------------------------------------------------------
// Releases (maintainer-only)
// ---------------------------------------------------------------------------

/** A release asset (hash-verified download; stored as a JSON string). */
export interface ReleaseAsset {
  readonly name: string
  /** Hex SHA-256 of the file. */
  readonly sha256: string
  readonly sizeBytes: number
  /** Where it can be downloaded (≤ 4): public https first. The CLI's shape (`collab::ReleaseAsset`). */
  readonly uris: readonly string[]
}

/** The `assets` field's byte limit (the `release` schema's `maxBytes`). */
export const RELEASE_ASSETS_MAX_BYTES = 4096

/**
 * The live-release total of `tagName` (`release.perTag`, summable `delta`): 1 when a release of the
 * tag is published, 0 when none is (never published, or unpublished).
 */
export async function readTagLive(sdk: EvoSDK, repo: RepoRef, tagName: string): Promise<number> {
  const sums = await sumDocumentsGrouped(
    sdk,
    { ...repoSource(repo).repoQuery(DOC.release, { where: [['tagName', 'in', [tagName]]], orderBy: [['tagName', 'asc']] }), groupBy: ['tagName'] },
    'delta',
  )
  return [...sums.values()].reduce((a, b) => a + b, 0)
}

/**
 * The `release.delta` of a publish, an edit or a yank (RC1 O-04 `oneLive`): +1 when the tag has no
 * live release, 0 when it has one (the new document supersedes it). Releases are never deleted;
 * {@link unpublishRelease} writes -1 to take a live public release down.
 */
export function publishDelta(live: number): 1 | 0 {
  return live >= 1 ? 0 : 1
}

/**
 * The document fields of a public release unpublish (`delta: -1`), carrying the tag's newest
 * revision forward verbatim (parity with forge-core `unpublish_props`). Keeping `assets` as its
 * raw JSON string preserves any extra keys a round-trip parse would drop.
 */
export function unpublishReleaseProps(tagName: string, newest: PlainDocument): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    tagName,
    yanked: newest['yanked'] === true,
    delta: -1,
  }
  if (typeof newest['name'] === 'string' && newest['name'].length > 0) fields['name'] = newest['name']
  if (typeof newest['notes'] === 'string' && newest['notes'].length > 0) fields['notes'] = newest['notes']
  if (typeof newest['assets'] === 'string' && newest['assets'].length > 0) fields['assets'] = newest['assets']
  return fields
}

/**
 * Unpublish a live public release: writes a revision of `tagName` with `delta` −1 carrying its
 * newest revision's fields verbatim (parity with forge-core `Collab::unpublish_release`).
 * Maintainer-only at consensus; refused before signing when the tag is not currently live.
 */
export async function unpublishRelease(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  input: {
    readonly tagName: string
    readonly intent?: string
    /** Exact props captured before an unconfirmed write so a retry finishes the same signed write. */
    readonly storedProps?: Readonly<Record<string, unknown>>
    readonly onProps?: (props: Record<string, unknown>) => void
  },
): Promise<{ readonly release: WriteResult; readonly props: Record<string, unknown> }> {
  if (repo.visibility === 'private') {
    throw new Error("unpublishRelease is for a public repo's release; private repos use createRelease with unpublished: true")
  }
  if (!isRc1TagName(input.tagName)) throw new Error(`${JSON.stringify(input.tagName)} is not a tag name git accepts`)
  let props: Record<string, unknown>
  if (input.storedProps !== undefined) {
    props = { ...input.storedProps }
  } else {
    const docs = await queryAllDocuments(
      sdk,
      repoSource(repo).repoQuery(DOC.release, { where: [['tagName', '==', input.tagName]], orderBy: [['$createdAt', 'asc']] }),
    )
    const plain = docs.filter((d) => d['enc'] == null)
    const live = plain.reduce((sum, d) => sum + (typeof d['delta'] === 'number' ? d['delta'] : 0), 0)
    if (live < 1 || plain.length === 0) throw new Error(`release ${input.tagName} is not published`)
    const newest = [...plain].sort((a, b) => {
      const ac = typeof a['$createdAt'] === 'number' ? a['$createdAt'] : 0
      const bc = typeof b['$createdAt'] === 'number' ? b['$createdAt'] : 0
      if (bc !== ac) return bc - ac
      const aid = typeof a['$id'] === 'string' ? a['$id'] : ''
      const bid = typeof b['$id'] === 'string' ? b['$id'] : ''
      return aid < bid ? 1 : aid > bid ? -1 : 0
    })[0]!
    props = unpublishReleaseProps(input.tagName, newest)
  }
  input.onProps?.(props)
  try {
    const release = await writeRepoDoc(sdk, auth, repo, DOC.release, props, input.intent)
    return { release, props }
  } catch (e) {
    if (isRuleRefusal(e, ONE_LIVE_RULE)) throw new Error(`release ${input.tagName} is not published`)
    throw e
  } finally {
    repoContentWritten(repo)
  }
}

/** The fields of a release revision a writer states (the sealed-only ones on a private repo). */
export interface ReleaseInput {
  readonly tagName: string
  readonly name?: string | null
  readonly notes?: string | null
  /** A public release states it (absent: false); a sealed revision carries it when absent. */
  readonly yanked?: boolean
  /** A public release's asset list; a private repo's assets are sealed files ({@link SealedReleaseOptions}). */
  readonly assets?: readonly ReleaseAsset[]
  readonly intent?: string
  /** Sealed only (§16.2): absent carries the tag's newest revision's flag. */
  readonly prerelease?: boolean
  /** Sealed only (§16.2): absent carries the tag's newest revision's flag. */
  readonly draft?: boolean
  /** Sealed only (§16.3): this revision unpublishes the tag. */
  readonly unpublished?: boolean
  /**
   * Public only: the tag's tip as the writer read it (hex), recorded as `targetOid` where the
   * contract has the field (UPDATE-1). Release provenance checks the tag's history against it.
   */
  readonly targetOid?: string
}

/**
 * Create a `release`: newest per tag wins. Maintainers only (consensus-gated). Refused before
 * signing for a tag name the contract refuses. A public release's `delta` is read from the tag's
 * live total ({@link publishDelta}); a private repo's is a sealed revision
 * ({@link createSealedRelease}: `delta` 0, its files and asset list sealed and stored first).
 */
export async function createRelease(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  input: ReleaseInput,
  sealed: SealedReleaseOptions = {},
): Promise<WriteResult & { readonly sealed?: SealedReleaseWritten }> {
  if (repo.visibility === 'private') {
    if (input.assets !== undefined && input.assets.length > 0) throw new Error("a private repo's assets are sealed files, never plaintext entries")
    const env = sealed.env ?? sealedReleaseEnv(sdk, auth, repo, sealed.storage ?? null)
    const written = await createSealedRelease(sdk, auth, repo, { ...input, files: sealed.files, resolved: sealed.resolved }, env, sealed.onEvent)
    return { ...written.release, sealed: written }
  }
  if (input.prerelease !== undefined || input.draft !== undefined || input.unpublished === true || sealed.files !== undefined) {
    throw new Error("draft, pre-release, unpublish and sealed files are for a private repo's sealed release")
  }
  if (!isRc1TagName(input.tagName)) throw new Error(`${JSON.stringify(input.tagName)} is not a tag name git accepts`)
  const fields: Record<string, unknown> = { tagName: input.tagName, yanked: input.yanked ?? false }
  if (input.name && input.name.length > 0) fields['name'] = input.name
  if (input.notes && input.notes.length > 0) fields['notes'] = input.notes
  if (input.assets && input.assets.length > 0) fields['assets'] = releaseAssetsJson(input.assets)
  if (input.targetOid !== undefined) {
    if (!isRc1OidHex(input.targetOid)) throw new Error(`${JSON.stringify(input.targetOid)} is not a commit id, so the release cannot record it`)
    if (await contractHasProperty(sdk, repo.forge.core, DOC.release, 'targetOid')) fields['targetOid'] = hexToBytes(input.targetOid)
  }
  const attempt = async (): Promise<WriteResult> =>
    writeRepoDoc(sdk, auth, repo, DOC.release, { ...fields, delta: publishDelta(await readTagLive(sdk, repo, input.tagName)) }, input.intent)
  try {
    // The live total was read from (or judged by) a node a block behind a publish that just
    // landed: `oneLive` refuses the delta and nothing is stored. Read it again after about a
    // block and retry, bounded.
    return await retryAfterLag(attempt, ONE_LIVE_RULE, LAG_RETRY_MS.slice(0, 2))
  } finally {
    // A release names a tag just pushed, often from another client: browse it afresh.
    repoContentWritten(repo)
  }
}

/** The `assets` field for `assets`, refusing a list the document cannot hold (4096 bytes). */
export function releaseAssetsJson(assets: readonly ReleaseAsset[]): string {
  const json = JSON.stringify(assets)
  const bytes = new TextEncoder().encode(json).length
  if (bytes > RELEASE_ASSETS_MAX_BYTES) {
    throw new Error(`the asset list takes ${bytes} bytes and a release holds ${RELEASE_ASSETS_MAX_BYTES}: use fewer assets, or shorter names and URLs`)
  }
  return json
}

// ---------------------------------------------------------------------------
// Social: star / follow (indexOnly)
// ---------------------------------------------------------------------------

/** The indexOnly types a viewer writes one of per target: `repoId` for all but `follow`. */
type IndexOnlyType = 'star' | 'follow' | 'starBeat' | 'watch'

/** The property an indexOnly type's target is in. */
const targetField = (type: IndexOnlyType): 'repoId' | 'identityId' => (type === 'follow' ? 'identityId' : 'repoId')

interface RawDocumentsFacade {
  query(q: unknown): Promise<Map<string, unknown>>
}

/**
 * The viewer's own `star` / `follow` document for `targetId` as the wasm `Document` the query
 * returned — an index-only delete needs its values, not just an id. Null when there is none.
 * The `byOwner` index ends in the target, so `($ownerId, target)` selects at most one.
 */
async function findOwnIndexOnly(
  sdk: EvoSDK,
  forge: ForgeIds,
  type: IndexOnlyType,
  ownerId: string,
  targetId: string,
): Promise<unknown | null> {
  const field = targetField(type)
  const contractId = contractOf(forge, type)
  const rows = await retryOnStaleContract(contractId, () =>
    (sdk as unknown as { documents: RawDocumentsFacade }).documents.query({
      dataContractId: contractId,
      documentTypeName: type,
      where: [
        ['$ownerId', '==', ownerId],
        [field, '==', targetId],
      ],
      orderBy: [['$ownerId', 'asc']],
      limit: 1,
    }),
  )
  for (const doc of rows.values()) if (doc) return doc
  return null
}

/** Whether `ownerId` stars `repoId` now (its `star` on `byOwner`; Trending's owner check reads it too). */
export async function hasStar(sdk: EvoSDK, forge: ForgeIds, ownerId: string, repoId: string): Promise<boolean> {
  return (await findOwnIndexOnly(sdk, forge, 'star', ownerId, repoId)) !== null
}

/** Create the signer's `star` / `follow` (indexOnly), with `payload` besides the target. Idempotent: a duplicate is success. */
function createIndexOnly(sdk: EvoSDK, auth: WriteAuth, forge: ForgeIds, type: IndexOnlyType, targetId: string, payload: Record<string, unknown> = {}): Promise<WriteResult> {
  const field = targetField(type)
  return createOrExisting(() =>
    createDocumentIdempotent(sdk, auth, {
      contractId: contractOf(forge, type),
      documentType: type,
      data: { [field]: decodeIdentifier(targetId), ...payload },
      probe: async () => (await findOwnIndexOnly(sdk, forge, type, auth.identityId, targetId)) !== null,
    }),
  )
}

/** Delete the signer's `star` / `follow`: an index-only delete carrying its values. */
async function deleteIndexOnly(sdk: EvoSDK, auth: WriteAuth, forge: ForgeIds, type: IndexOnlyType, targetId: string): Promise<DeleteResult> {
  const own = await findOwnIndexOnly(sdk, forge, type, auth.identityId, targetId)
  if (own === null) return ALREADY_GONE
  return deleteDocumentIdempotent(sdk, auth, {
    contractId: contractOf(forge, type),
    documentType: type,
    documentId: targetId,
    repo: targetField(type) === 'repoId' ? targetId : null,
    document: own,
    probeGone: async () => (await findOwnIndexOnly(sdk, forge, type, auth.identityId, targetId)) === null,
  })
}

/** An on/off relation the viewer holds (a star, a follow), in the shape `useRelationToggle` drives. */
export interface Relation {
  read(): Promise<boolean>
  add(): Promise<boolean>
  remove(): Promise<boolean>
}

/**
 * Whether the signer may write a `starBeat` for `repo` (RC1 O-08): only on a public repo, and
 * never on their own (`repoOwner` must differ from the signer, `distinctFrom`).
 */
export function beatAllowed(repo: RepoRef, signer: string): boolean {
  return repo.visibility === 'public' && repo.ownerId !== signer
}

/**
 * Write the signer's `starBeat` for `repo` (trending, platform-parity-spec §4.3) unless one
 * exists: one per identity and repo, ever, carrying `{repoId, vis: "public", repoOwner}`.
 * Nothing is written where consensus would refuse it ({@link beatAllowed}).
 */
export async function writeStarBeat(sdk: EvoSDK, auth: WriteAuth, repo: RepoRef): Promise<void> {
  if (!beatAllowed(repo, auth.identityId)) return
  if ((await findOwnIndexOnly(sdk, repo.forge, 'starBeat', auth.identityId, repo.repoId)) !== null) return
  await createIndexOnly(sdk, auth, repo.forge, 'starBeat', repo.repoId, { vis: 'public', repoOwner: decodeIdentifier(repo.ownerId) })
}

/**
 * The viewer's star on a repo (forge-community `star`). With `trending` (the viewer's "Count my
 * stars toward Trending", on by default), a new star also writes its `starBeat`. On a fused-star
 * contract ({@link starShape}, RC2 C1) the star is its own Trending entry: no beat, whatever
 * `trending` says.
 */
export function starRelation(sdk: EvoSDK, auth: WriteAuth | null, viewer: string, repo: RepoRef, trending = false): Relation {
  return {
    read: () => hasStar(sdk, repo.forge, viewer, repo.repoId),
    add: async () => {
      requirePublicFor(repo, 'starred')
      const a = need(auth)
      const confirmed = (await createIndexOnly(sdk, a, repo.forge, 'star', repo.repoId)).confirmed
      if (confirmed && trending) {
        // Best effort: the star stands without its beat, which only feeds a ranking.
        const beat = async (): Promise<void> => {
          if ((await starShape(sdk, repo.forge)) === 'beat') await writeStarBeat(sdk, a, repo)
        }
        // eslint-disable-next-line no-console
        await beat().catch((e: unknown) => console.warn('the star landed; its Trending beat did not', e))
      }
      return confirmed
    },
    remove: async () => (await deleteIndexOnly(sdk, need(auth), repo.forge, 'star', repo.repoId)).deleted,
  }
}

/**
 * Refuse, before signing, a star or a watch (`what`: "starred", "watched") of a private repo: both
 * are public signals, for public repos only (owner decision on R-12; the mainnet contract refuses
 * them too). Removing one stays possible. Parity: forge-core `collab::v2::require_public_for`.
 */
export function requirePublicFor(repo: RepoRef, what: 'starred' | 'watched'): void {
  if (repo.visibility === 'private') throw new Error(`Private repositories can't be ${what}.`)
}

/** The viewer's watch of a repo (forge-community `watch`, C-1): the inbox follows it on every device. */
export function watchRelation(sdk: EvoSDK, auth: WriteAuth | null, viewer: string, repo: RepoRef): Relation {
  return {
    read: async () => (await findOwnIndexOnly(sdk, repo.forge, 'watch', viewer, repo.repoId)) !== null,
    add: async () => {
      requirePublicFor(repo, 'watched')
      return (await createIndexOnly(sdk, need(auth), repo.forge, 'watch', repo.repoId)).confirmed
    },
    remove: async () => (await deleteIndexOnly(sdk, need(auth), repo.forge, 'watch', repo.repoId)).deleted,
  }
}

/**
 * The viewer's follow of `target` (forge-community `follow`). `forge` null (not deployed): every
 * call refuses, so a caller can build the relation unconditionally and gate on deployment.
 */
export function followRelation(sdk: EvoSDK, auth: WriteAuth | null, viewer: string, forge: ForgeIds | null, target: string): Relation {
  const f = (): ForgeIds => {
    if (forge === null) throw new Error("Dash Forge isn't available on this network yet")
    return forge
  }
  return {
    read: async () => (await findOwnIndexOnly(sdk, f(), 'follow', viewer, target)) !== null,
    add: async () => (await createIndexOnly(sdk, need(auth), f(), 'follow', target)).confirmed,
    remove: async () => (await deleteIndexOnly(sdk, need(auth), f(), 'follow', target)).deleted,
  }
}

function need(auth: WriteAuth | null): WriteAuth {
  if (auth === null) throw new Error('sign in first')
  return auth
}

// ---------------------------------------------------------------------------
// Membership (owner-only)
// ---------------------------------------------------------------------------

/**
 * The membership document `(repoId, memberId)` of the type that holds `role` (a `writer` document
 * for writer, triage and reader), with the role it grants, or null.
 */
export async function findMembership(sdk: EvoSDK, repo: RepoRef, role: Role, memberId: string): Promise<{ readonly id: string; readonly role: Role | null } | null> {
  const type = memberDocOf(role)
  const { documents } = await queryDocumentsWithProof(
    sdk,
    repoSource(repo).repoQuery(type, { where: [['memberId', '==', memberId]], limit: 1 }),
  )
  const id = firstId(documents)
  return id === null ? null : { id, role: roleOfMemberDoc(type, documents[0] as PlainDocument) }
}

/**
 * A member already holds a `writer` document of another role. A `writer` document is immutable:
 * a role change is a removal and a new add (their consent still stands; {@link changeMemberRole}).
 */
export class MemberRoleTakenError extends Error {
  constructor(
    readonly memberId: string,
    readonly held: Role | null,
  ) {
    super(`they are already a ${held ?? 'member'} here: change their role in Settings → Members`)
    this.name = 'MemberRoleTakenError'
  }
}

/**
 * The refusal of a Bot grant where the registered contract has no Bot role (sakura's live set),
 * before anything is signed. Parity: forge-core `members::no_bot_role`.
 */
export class NoBotRoleError extends Error {
  constructor() {
    super("This repo can't have bots as members yet: this network's contracts have no Bot role. Until then a bot can post publicly and report checks as a CI runner. Nothing was written.")
    this.name = 'NoBotRoleError'
  }
}

/** Refuse a role the owner cannot grant on `repo` ({@link grantableRoles}; a bot only where the contract admits it). */
async function assertGrantable(sdk: EvoSDK, repo: RepoRef, role: Role): Promise<void> {
  if (role === 'bot') {
    if (!(await contractAdmitsBots(sdk, repo.forge.core))) throw new NoBotRoleError()
    return
  }
  if (!grantableRoles(repo.visibility).includes(role)) throw new Error(`the ${role} role can't be granted on this repo`)
}

/**
 * The `role` a `writer` document of `role` carries, where the registered forge-core declares it
 * (RC2 member roles); a contract without it has writers only, so a triage or reader grant is
 * refused there before signing.
 */
async function writerRoleData(sdk: EvoSDK, repo: RepoRef, role: Role): Promise<Record<string, unknown>> {
  if (role === 'maintainer') return {}
  if (await contractHasProperty(sdk, repo.forge.core, DOC.writer, 'role')) return { role: WRITER_ROLE_CODE[role] }
  if (role !== 'writer') throw new Error(`this network's forge-core predates member roles: it has no ${role} role, only writers and maintainers`)
  return {}
}

/**
 * A private repo's membership changes only through `lib/repo/private-members.ts`
 * (`addPrivateMember` / `removePrivateMember`): an add must hand out the key and a removal must
 * re-anchor and rotate (`private-repos.md` §5.3, §5.5). The plain writers refuse it.
 */
export class PrivateMembershipError extends Error {
  constructor(action: 'add' | 'remove' | 'change') {
    const [done, why] = action === 'add' ? ['added', 'it hands them the key'] : action === 'remove' ? ['removed', 'it rotates the key'] : ['given another role', 'it may rotate the key']
    super(`members of a private repo can only be ${done} through the private-repo flow (${why}); add your encryption key to this browser to manage members`)
    this.name = 'PrivateMembershipError'
  }
}

/**
 * A public repo with members-only content: its membership changes share and rotate the members
 * key (`private-repos.md` §17, DESIGN §4.1 "Lane membership"), which needs the owner's encryption
 * key unlocked in this tab. Without it nothing is written: an add would leave a member with no
 * key, a removal a removed member reading new members-only content.
 */
export class MembersKeyMembershipError extends Error {
  constructor() {
    super("This repo has members-only content, so adding or removing a member shares or changes its key. Unlock your encryption key in this tab to manage members.")
    this.name = 'MembersKeyMembershipError'
  }
}

export { hasMembersKey }

/**
 * The key-aware context of a membership change of `repo` (stream 1F), or null when it has no
 * members key (a bare document write, as always; a private repo always has one). With a key and no
 * unlocked encryption key (`ops`), refused before anything is written
 * ({@link MembersKeyMembershipError}, or {@link PrivateMembershipError}).
 */
async function membersKeyContext(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  ops: EncryptionOps | null | undefined,
  environmentsPlanned = false,
): Promise<{ readonly c: import('./private-members').PrivateWriteContext; readonly flows: typeof import('./private-members') } | null> {
  if (!(await hasMembersKey(sdk, repo))) return null
  if (ops === null || ops === undefined) throw repo.visibility === 'private' ? new PrivateMembershipError('change') : new MembersKeyMembershipError()
  // Loaded on use: `private-members.ts` imports this module.
  const flows = await import('./private-members')
  return { c: { sdk, auth, repo, network: auth.network, ops, environmentsPlanned }, flows }
}

/** What a key-aware membership change returns in place of its several writes. */
function keyedResult(keyShared = true): MembershipResult {
  return { documentId: '', confirmed: true, cost: previewCredits(0), actualCredits: null, keyShared }
}

/**
 * A membership change's outcome. `keyShared` false: a public repo with members-only content added
 * someone with no encryption key yet, who can't read members-only content until they add one and
 * a maintainer runs the repair check.
 */
/**
 * A repo with environment snapshots (kind 8): every environment is a letter to the people its
 * audience covered when it was saved, so any member change (adding, removing, promoting or
 * demoting anyone) leaves some environment saved for the wrong people, and a maintainer change
 * also changes whose snapshots count (D24). The web plans those saves and makes them around the
 * change (`lib/env/member-change.ts`, as `dg collab add|remove` does); a change made without that
 * plan is refused before anything is signed.
 */
export class EnvironmentsMembershipError extends Error {
  constructor() {
    super('This repo has environments: a member change saves them again for the people they cover, so it has to be planned with them first. Nothing was changed.')
    this.name = 'EnvironmentsMembershipError'
  }
}

/**
 * Refuse a member change (any grant, revoke or role change) in a repo that has environments
 * ({@link EnvironmentsMembershipError}) unless the caller `planned` their saves, before anything
 * is written. Public repos check it here; the key-aware flows in `private-members.ts` (private
 * repos, and public ones with a members key) check it again first. Accepting an invitation is not
 * a member change and is never refused.
 */
export async function refuseMemberChangeWithEnvironments(sdk: EvoSDK, repo: RepoRef, planned = false): Promise<void> {
  if (planned) return
  if ((await readNewestManifestOfKind(sdk, repo, PACK_KIND.ENV_SNAPSHOT)) !== null) throw new EnvironmentsMembershipError()
}

export interface MembershipResult extends WriteResult {
  readonly keyShared?: boolean
}

// ---------------------------------------------------------------------------
// Consent (RC1 R-06: nobody is made a member without their own `consent`)
// ---------------------------------------------------------------------------

/**
 * The member has not accepted yet: consensus refuses a `maintainer` or `writer` document without
 * the member's `consent` for the repo. Nothing was written; the invite is pending on them.
 */
export class ConsentMissingError extends Error {
  constructor(readonly memberId: string) {
    super("they haven't accepted the invitation yet: send them this repo's invite link (Settings → Members) to accept, then add them")
    this.name = 'ConsentMissingError'
  }
}

/** The signer's `consent` document for `repo` (`byRepoOwner`, unique), or null. */
export async function findConsent(sdk: EvoSDK, repo: RepoRef, identityId: string): Promise<string | null> {
  const { documents } = await queryDocumentsWithProof(
    sdk,
    repoSource(repo).repoQuery(DOC.consent, { where: [['$ownerId', '==', identityId]], orderBy: [['$ownerId', 'asc']], limit: 1 }),
  )
  return firstId(documents)
}

/**
 * How many more times an add re-reads a consent it did not find (1.5 s apart) before refusing:
 * the member may have accepted moments ago, on a node the owner's has not caught up with (D-10).
 */
export const CONSENT_LAG_RETRIES = 2

/**
 * Every identity that consented to join `repo` (their `consent` documents), in id order: the
 * owner's pending invitations are the consents of identities that are not members yet.
 */
export async function readConsents(sdk: EvoSDK, repo: RepoRef): Promise<string[]> {
  return (await readConsentRows(sdk, repo)).map((c) => c.identity)
}

/** A `consent` document: who accepted, and when. */
export interface ConsentRow {
  readonly identity: string
  readonly createdAt: number
}

/** {@link readConsents} with each consent's `$createdAt` (0 when a node leaves it out). */
export async function readConsentRows(sdk: EvoSDK, repo: RepoRef): Promise<ConsentRow[]> {
  const docs = await queryAllDocuments(sdk, repoSource(repo).repoQuery(DOC.consent, { orderBy: [['$ownerId', 'asc']] }))
  return docs.flatMap(consentRow)
}

function consentRow(d: PlainDocument): ConsentRow[] {
  const identity = d['$ownerId']
  const at = d['$createdAt']
  return typeof identity === 'string' ? [{ identity, createdAt: typeof at === 'number' && Number.isFinite(at) ? at : 0 }] : []
}

/** Rows one query returns at most. */
const CONSENTS_PAGE = 100

/**
 * {@link readConsentRows} of several repos of one forge by one query, by repo id; null when they
 * don't fit in its page (each repo is then read on its own).
 */
export async function readConsentRowsOfRepos(sdk: EvoSDK, forge: ForgeIds, repoIds: readonly string[]): Promise<Map<string, ConsentRow[]> | null> {
  const { documents } = await queryDocumentsWithProof(sdk, {
    dataContractId: forge.core,
    documentTypeName: DOC.consent,
    where: [['repoId', 'in', [...repoIds].sort()]],
    orderBy: [
      ['repoId', 'asc'],
      ['$ownerId', 'asc'],
    ],
    limit: CONSENTS_PAGE,
  })
  if (documents.length >= CONSENTS_PAGE) return null
  const out = new Map<string, ConsentRow[]>(repoIds.map((id) => [id, []]))
  for (const d of documents) out.get(asIdentifierString(d['repoId']))?.push(...consentRow(d))
  return out
}

/**
 * Accept an invitation to collaborate on `repo`: the signer's `consent` document, which lets the
 * owner make them a maintainer or writer. Idempotent: an existing consent is success. A consent
 * stands until deleted, so a later re-add needs no new one.
 */
export async function acceptInvite(sdk: EvoSDK, auth: WriteAuth, repo: RepoRef, intent?: string): Promise<WriteResult> {
  if (auth.identityId === repo.ownerId) throw new Error('the owner is a member already')
  const existing = await findConsent(sdk, repo, auth.identityId)
  if (existing !== null) return alreadyThere(existing)
  return createOrExisting(
    () => createDocumentIdempotent(sdk, auth, { contractId: repo.forge.core, documentType: DOC.consent, data: { repoId: decodeIdentifier(repo.repoId) }, ...(intent ? { intent } : {}) }),
    () => findConsent(sdk, repo, auth.identityId),
  )
}

/**
 * The `maintainer` / `writer` document data (RC1): the repo's `vis`, and `consentBy` = the member
 * (their `consent` document must exist) unless the owner enrols itself; `extra` adds a writer's
 * `role` (RC2).
 */
export function membershipData(repo: RepoRef, memberId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const member = decodeIdentifier(memberId)
  return {
    repoId: decodeIdentifier(repo.repoId),
    memberId: member,
    vis: repo.visibility,
    ...(memberId === repo.ownerId ? {} : { consentBy: member }),
    ...extra,
  }
}

/**
 * What would refuse a member change of public `repo` after its first signature, checked before
 * any: on a repo with members-only content, a promotion to maintainer whose earlier key would
 * take over an epoch (`dg collab add` checks it before its prompt). Nothing to check otherwise.
 */
export async function precheckMemberChange(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  memberId: string,
  role: Role,
  ops?: EncryptionOps | null,
): Promise<void> {
  if (repo.visibility === 'private') return
  const keyed = await membersKeyContext(sdk, auth, repo, ops, true)
  if (keyed !== null) await keyed.flows.precheckAdd(keyed.c, memberId, role)
}

/**
 * Grant `memberId` a role on a public repo: the owner creates a `maintainer` or `writer`
 * document (consensus refuses anyone else). Idempotent: an existing membership is success.
 * Refused on a private repo ({@link PrivateMembershipError}), and while the member has not
 * accepted ({@link ConsentMissingError}). A public repo with members-only content goes through
 * the key-aware add (`addPrivateMember`: the document, then the key shared with them; one with
 * no encryption key yet is added and shared with by a later repair), with the owner's unlocked
 * encryption `ops` ({@link MembersKeyMembershipError} without them).
 */
export async function grantMember(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  memberId: string,
  role: Role,
  intent?: string,
  ops?: EncryptionOps | null,
  /** The caller planned and makes the environment saves this change needs ({@link refuseMemberChangeWithEnvironments}). */
  environmentsPlanned = false,
): Promise<MembershipResult> {
  if (repo.visibility === 'private') throw new PrivateMembershipError('add')
  await refuseMemberChangeWithEnvironments(sdk, repo, environmentsPlanned)
  const keyed = await membersKeyContext(sdk, auth, repo, ops, environmentsPlanned)
  if (keyed === null) return grantMembershipDoc(sdk, auth, repo, memberId, role, intent)
  const added = await keyed.flows.addPrivateMember(keyed.c, memberId, role, intent ?? `members:add:${memberId}:${role}`)
  return keyedResult(added.shared)
}

/**
 * The membership document write alone, for any repo. Only `private-members.ts` calls it for a
 * private repo, inside the add flow (after its checks, before the key wrap). Throws
 * {@link ConsentMissingError} before signing when the member has not accepted.
 */
export async function grantMembershipDoc(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  memberId: string,
  role: Role,
  intent?: string,
): Promise<WriteResult> {
  if (auth.identityId !== repo.ownerId) throw new Error('only the repo owner can add members')
  const plan = await planMemberGrant(sdk, repo, memberId, role)
  if (plan.heldId !== null) return alreadyThere(plan.heldId)
  const result = await createOrExisting(
    () =>
      createDocumentIdempotent(sdk, auth, {
        contractId: repo.forge.core,
        documentType: plan.documentType,
        data: plan.data,
        ...(intent ? { intent } : {}),
      }),
    () => standingMembership(sdk, repo, memberId, role),
  )
  invalidateMembers(repo, auth.network)
  // Membership decides which rows a private repo shows (a stranger's ciphertext is hidden).
  invalidateRepoFeed(repo)
  return result
}

/**
 * The membership that refused an add as a duplicate, once the list shows it with `role`: an earlier
 * try of this same add. Any other role there is not what was asked for, and a list that shows none
 * says nothing yet, so neither is an add that worked.
 */
async function standingMembership(sdk: EvoSDK, repo: RepoRef, memberId: string, role: Role): Promise<string> {
  let seen: Awaited<ReturnType<typeof findMembership>> = null
  const standing = await retryWhileMissing(async () => {
    const held = await findMembership(sdk, repo, role, memberId)
    seen = held ?? seen
    return held?.role === role ? held : null
  }, CONSENT_LAG_RETRIES + 2)
  if (standing !== null) return standing.id
  const other = seen as Awaited<ReturnType<typeof findMembership>>
  if (other !== null) throw new MemberRoleTakenError(memberId, other.role)
  throw new UnconfirmedWriteError('', `Their ${role} role isn't visible on Platform yet. Wait a minute, then reload the members to check.`)
}

/**
 * The membership document a grant of `role` to `memberId` writes, after every check that would
 * refuse it (the role is grantable, nobody holds another role's document, their consent stands).
 * `heldId`: the membership they already hold of exactly this role (nothing to write).
 */
export async function planMemberGrant(
  sdk: EvoSDK,
  repo: RepoRef,
  memberId: string,
  role: Role,
): Promise<{ readonly documentType: string; readonly data: Record<string, unknown>; readonly heldId: string | null }> {
  await assertGrantable(sdk, repo, role)
  const roleData = await writerRoleData(sdk, repo, role)
  const documentType = memberDocOf(role)
  const held = await findMembership(sdk, repo, role, memberId)
  if (held !== null) {
    if (held.role === role) return { documentType, data: {}, heldId: held.id }
    throw new MemberRoleTakenError(memberId, held.role)
  }
  if (memberId !== repo.ownerId && (await retryWhileMissing(() => findConsent(sdk, repo, memberId), CONSENT_LAG_RETRIES)) === null) {
    throw new ConsentMissingError(memberId)
  }
  return { documentType, data: membershipData(repo, memberId, roleData), heldId: null }
}

/** The membership document a removal of `memberId`'s `role` deletes, or null when there is none. */
export async function planMemberRevoke(sdk: EvoSDK, repo: RepoRef, memberId: string, role: Role): Promise<{ readonly documentType: string; readonly documentId: string } | null> {
  refuseOwnerRow(repo, memberId, role)
  const existing = await findMembership(sdk, repo, role, memberId)
  return existing === null ? null : { documentType: memberDocOf(role), documentId: existing.id }
}

/**
 * The two documents a role change of a public repo member writes (a delete of the `from`
 * membership, then the `to` one), after the checks {@link changeMemberRole} makes before its
 * delete. For an owner that signs both at once (an organization).
 */
export async function planRoleChange(
  sdk: EvoSDK,
  repo: RepoRef,
  memberId: string,
  from: Role,
  to: Role,
): Promise<{ readonly revoke: { readonly documentType: string; readonly documentId: string }; readonly grant: { readonly documentType: string; readonly data: Record<string, unknown> } }> {
  if (repo.visibility === 'private') throw new PrivateMembershipError('remove')
  if (memberId === repo.ownerId) throw new Error("the owner's own role does not change")
  if (from === to) throw new Error(`they are already a ${to}`)
  await assertGrantable(sdk, repo, to)
  const roleData = await writerRoleData(sdk, repo, to)
  if (memberDocOf(from) !== memberDocOf(to)) {
    const other = await findMembership(sdk, repo, to, memberId)
    if (other !== null) throw new MemberRoleTakenError(memberId, other.role)
  }
  if ((await findConsent(sdk, repo, memberId)) === null) throw new ConsentMissingError(memberId)
  const current = await findMembership(sdk, repo, from, memberId)
  if (current === null || current.role !== from) {
    throw new Error(`they are no longer a ${from} here (their role changed meanwhile); reload the members and try again`)
  }
  return {
    revoke: { documentType: memberDocOf(from), documentId: current.id },
    grant: { documentType: memberDocOf(to), data: membershipData(repo, memberId, roleData) },
  }
}

/** Why the owner's own maintainer document stays (mainnet R-08 `ownerRowStays` refuses its delete, 40147). */
export const OWNER_ROW_STAYS = "The owner's own Maintain access can't be removed."

/**
 * Refuse, before any write, removing the repo owner's own maintainer document: the owner always
 * keeps Maintain access. Parity: forge-core `members::owner_row_refusal`.
 */
export function refuseOwnerRow(repo: RepoRef, memberId: string, role: Role): void {
  if (role === 'maintainer' && memberId === repo.ownerId) throw new Error(OWNER_ROW_STAYS)
}

/**
 * Revoke a role on a public repo: the owner deletes the membership document. No-op when there
 * is none. Refused on a private repo ({@link PrivateMembershipError}). A public repo with
 * members-only content goes through the key-aware removal (`removePrivateMember`: a maintainer's
 * epochs re-anchored first, then the delete, then the key rotated so they cannot read what is
 * written after), with the owner's unlocked encryption `ops`.
 */
export async function revokeMember(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  memberId: string,
  role: Role,
  intent?: string,
  ops?: EncryptionOps | null,
  /** The caller planned and makes the environment saves this change needs. */
  environmentsPlanned = false,
): Promise<DeleteResult> {
  if (repo.visibility === 'private') throw new PrivateMembershipError('remove')
  refuseOwnerRow(repo, memberId, role)
  await refuseMemberChangeWithEnvironments(sdk, repo, environmentsPlanned)
  const keyed = await membersKeyContext(sdk, auth, repo, ops, environmentsPlanned)
  if (keyed === null) return revokeMembership(sdk, auth, repo, memberId, role)
  await keyed.flows.removePrivateMember(keyed.c, memberId, role, intent ?? `members:remove:${memberId}:${role}`)
  return { deleted: true, actualCredits: null }
}

/**
 * Change a member's role `from` → `to` (RC2: a `writer` document is immutable, so a
 * change is the owner deleting the membership and adding the new one; the member's `consent`
 * still stands). Everything that would refuse the add is checked before the delete: the role is
 * grantable here, the contract has it, their consent is present, and they hold no other document
 * of the new role's type.
 *
 * A private repo, or a public one with members-only content (with the owner's unlocked `ops`): a change
 * between roles that hold the members key keeps it (`holdsMembersKey`; parity: `dg collab add`
 * `add_plan`); one to a role that does not rotates it away from them; a maintainer leaving that
 * role goes through the key-aware removal of it (their epochs are re-anchored, then the key
 * rotates: what they handed out as a maintainer stops counting); a new maintainer through the
 * key-aware add (its anchor checks).
 */
export async function changeMemberRole(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  memberId: string,
  from: Role,
  to: Role,
  intent?: string,
  ops?: EncryptionOps | null,
  /** The caller planned and makes the environment saves this change needs. */
  environmentsPlanned = false,
  /** Called just before the old role is removed, when the new one is only added after it. */
  removing?: () => Promise<void>,
): Promise<MembershipResult> {
  await refuseMemberChangeWithEnvironments(sdk, repo, environmentsPlanned)
  const keyed = await membersKeyContext(sdk, auth, repo, ops, environmentsPlanned)
  if (auth.identityId !== repo.ownerId) throw new Error('only the repo owner can change roles')
  if (memberId === repo.ownerId) throw new Error("the owner's own role does not change")
  if (from === to) throw new Error(`they are already a ${to}`)
  await assertGrantable(sdk, repo, to)
  await writerRoleData(sdk, repo, to)
  let resuming = false
  if (memberDocOf(from) !== memberDocOf(to)) {
    const other = await findMembership(sdk, repo, to, memberId)
    // On a repo with members-only content a maintainer's demotion and a promotion to maintainer
    // both write the new role first: one that stands already is an interrupted change resuming,
    // and goes on (to the removal of the maintainer role, or of the writer document).
    resuming = keyed !== null && (from === 'maintainer' || to === 'maintainer') && other?.role === to
    if (other !== null && !resuming) throw new MemberRoleTakenError(memberId, other.role)
  }
  if ((await findConsent(sdk, repo, memberId)) === null) throw new ConsentMissingError(memberId)
  // The document being replaced must still hold `from` (another tab may have changed it already).
  const current = await findMembership(sdk, repo, from, memberId)
  // An earlier try of this change landed: they have the new role.
  if (keyed === null && current !== null && current.role === to) return alreadyThere(current.id)
  // One whose old role is gone while the new one stands is a change that stopped before its last
  // step: it goes on to it. So does one to a role without the key, for its key change.
  const keyChangeLeft = keyed !== null && holdsMembersKey(from) && !holdsMembersKey(to) && current?.role === to
  if (current === null ? !resuming : current.role !== from && !keyChangeLeft) {
    const changed = `they are no longer a ${from} here (their role changed meanwhile)`
    if (current === null && keyed !== null && holdsMembersKey(from)) {
      throw new Error(`${changed}. If this change was interrupted, the key they held may not have changed. ${keyed.flows.rotateByHand(repo)}. Then reload the members and try again`)
    }
    throw new Error(`${changed}; reload the members and try again`)
  }
  // As the add refuses them: in a private repo a role without the key reads nothing.
  if (keyed !== null && !holdsMembersKey(from) && holdsMembersKey(to)) {
    if (repo.visibility === 'private') await keyed.flows.requireEncryptionKey(sdk, repo, memberId)
    await keyed.flows.precheckAdd(keyed.c, memberId, to)
  }
  if (keyed !== null && (from === 'maintainer' || to === 'maintainer')) {
    const base = intent ?? `members:role:${memberId}:${from}:${to}`
    if (to === 'maintainer') {
      // The new maintainer document through the key-aware add (its anchor checks), then the old
      // writer document goes: they stay a maintainer, so the key does not change.
      const added = await keyed.flows.addPrivateMember(keyed.c, memberId, to, `${base}:add`)
      await revokeMembership(sdk, auth, repo, memberId, from)
      return keyedResult(added.shared)
    }
    // The new role first, so they never stop being a member; then, once the member list shows
    // it (the removal plans its rotation from that list, which must still hold them), the
    // maintainer role goes through the key-aware removal (re-anchors, then a rotation they are
    // part of).
    await grantMembershipDoc(sdk, auth, repo, memberId, to, `${base}:add`)
    await keyed.flows.waitForMembers(keyed.c, (rows) => keyed.flows.holds(rows, memberId, to))
    let sent = false
    await keyed.flows.removePrivateMember(keyed.c, memberId, from, `${base}:remove`, (s) => {
      if (s.kind === 'postKeys' && s.sent.sent.includes(memberId)) sent = true
    })
    // a maintainer made a bot: the rotation sends every Bot row its post key; a rotation that did
    // not reach them (or none ran) leaves it to the missing-keys path
    if (to === 'bot' && !sent) await keyed.flows.givePostKey(keyed.c, memberId, `${base}:post-key`)
    return keyedResult()
  }
  let granted: WriteResult = keyedResult()
  if (!keyChangeLeft) {
    await removing?.()
    await revokeMembership(sdk, auth, repo, memberId, from, current?.id)
    let replaced = false
    try {
      // A node a block behind may still list the deleted document: wait until it is gone before the
      // add, which would otherwise read it as a membership they already hold.
      if (memberDocOf(from) === memberDocOf(to)) {
        await retryWhileMissing(async () => {
          const held = await findMembership(sdk, repo, to, memberId)
          // The old role under another id is one the removal above took, on a node behind.
          if (held !== null && (held.id === current?.id || held.role === from)) return null
          replaced = held !== null && held.role !== to
          return true
        }, CONSENT_LAG_RETRIES + 2)
        if (replaced) throw new Error(`they are no longer a ${from} here (their role changed meanwhile); reload the members and try again`)
      }
      granted = await grantMembershipDoc(sdk, auth, repo, memberId, to, intent)
    } catch (e) {
      // Another tab set this role: they are still a member, and keep what they hold.
      if (replaced) throw e
      const reason = keyed?.flows.reasonOf(e) ?? (e instanceof Error ? e.message : String(e))
      // They are no member now, yet hold its current key.
      // It is rotated away from them at once; never left with them silently.
      if (keyed !== null && holdsMembersKey(from)) {
        const key = repo.visibility === 'private' ? "the repo's key" : 'the members-only key'
        const rotated = await keyed.flows
          .rotateRepoKey(keyed.c, [memberId], `${intent ?? `members:role:${memberId}`}:rotate-after-failed-add`)
          .then(() => `${key} was changed so they cannot read what is posted next`)
          .catch((r: unknown) => `they may still hold ${key}: its change isn't confirmed (${keyed.flows.reasonOf(r)}). ${keyed.flows.rotateByHand(repo)}`)
        throw new keyed.flows.PrivateMembersError(`their ${from} role was removed, but adding them as ${to} failed (${reason}); ${rotated}. Add them again as ${to} below; they don't need a new invite`)
      }
      if (e instanceof UnconfirmedWriteError) {
        throw new Error(`their ${from} role was removed, but their new one (${to}) isn't confirmed yet. Reload the members in a minute. If they aren't listed, add them again as ${to}; they don't need a new invite`)
      }
      throw new Error(`their ${from} role was removed, but adding them as ${to} failed (${reason}); add them again as ${to} below, they don't need a new invite`)
    }
  }
  if (keyed !== null) {
    const base = intent ?? `members:role:${memberId}`
    const held = holdsMembersKey(from)
    const holdsNow = holdsMembersKey(to)
    // Between roles that hold the members key, they keep it; to one that does not (Bot), it
    // rotates away from them; to one that does from one that did not, it is shared with them. A new bot gets its key for members-only posts instead: from the
    // rotation when it sees their Bot row, else from the missing-keys path (never a second letter).
    let sent = false
    if (held && !holdsNow) {
      await keyed.flows.rotateRepoKey(keyed.c, [memberId], `${base}:rotate`, (s) => {
        if (s.kind === 'postKeys' && s.sent.sent.includes(memberId)) sent = true
      }, [{ identity: memberId, role: from }]).catch((e: unknown) => {
        // another maintainer's key won, and says what came of it
        if (e instanceof keyed.flows.PrivateMembersError && e.outcome === 'lost') {
          throw new keyed.flows.PrivateMembersError(`their role was changed to ${to}, but ${e.message}`, e.code, e.outcome)
        }
        throw new keyed.flows.PrivateMembersError(`their role was changed to ${to}, but the change of the key they held isn't confirmed (${keyed.flows.reasonOf(e)}), so they may still read what is written next. ${keyed.flows.rotateByHand(repo)}.`)
      })
    }
    if (!held && holdsNow && !(await keyed.flows.shareKeyWith(keyed.c, memberId, to, `${base}:share`))) return { ...granted, keyShared: false }
    if (to === 'bot' && !sent) await keyed.flows.givePostKey(keyed.c, memberId, `${base}:post-key`)
  }
  return granted
}

/**
 * The membership document delete alone, for any repo. Only `private-members.ts` calls it for a
 * private repo, inside the removal flow (after the re-anchors, before the rotation).
 */
export async function revokeMembershipDoc(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  memberId: string,
  role: Role,
  /** Delete this document only: another one they hold by now is left alone. */
  only?: string,
): Promise<DeleteResult> {
  if (auth.identityId !== repo.ownerId) throw new Error('only the repo owner can remove members')
  // A writer-document role (writer, triage, reader) deletes the member's `writer` document,
  // whichever of them it grants: a member holds at most one.
  const existing = await planMemberRevoke(sdk, repo, memberId, role)
  if (existing === null || (only !== undefined && existing.documentId !== only)) return ALREADY_GONE
  const result = await deleteDocumentIdempotent(sdk, auth, {
    contractId: repo.forge.core,
    documentType: existing.documentType,
    documentId: existing.documentId,
    repo: repo.repoId,
  })
  invalidateMembers(repo, auth.network)
  // Membership decides which rows a private repo shows (a stranger's ciphertext is hidden).
  invalidateRepoFeed(repo)
  return result
}

/** Extra reads (1.5 s apart) before a membership one node does not list counts as gone. */
const GONE_CHECKS = 3
/** Deletes tried when nodes disagree on whether there is anything to delete. */
const REVOKE_TRIES = 3

/**
 * {@link revokeMembershipDoc}, never done on one node's word: a node behind answers that there is no
 * such membership (it may have been added a moment ago) and nothing is sent. The list then has to say
 * so several times in a row; while any read still shows the role, the delete is tried again, on the
 * document that read showed: one of another role set meanwhile stands.
 */
async function revokeMembership(sdk: EvoSDK, auth: WriteAuth, repo: RepoRef, memberId: string, role: Role, only?: string): Promise<DeleteResult> {
  let target = only
  for (let i = 0; i < REVOKE_TRIES; i++) {
    const result = await revokeMembershipDoc(sdk, auth, repo, memberId, role, target)
    if (result.actualCredits !== 0) return result
    const listed = await retryWhileMissing(async () => {
      const held = await findMembership(sdk, repo, role, memberId)
      return held?.role === role ? held : null
    }, GONE_CHECKS)
    invalidateMembers(repo, auth.network)
    if (listed === null) return result
    target = listed.id
  }
  throw new UnconfirmedWriteError('', `They still have the ${role} role: Platform's nodes don't agree yet. Try again in a minute.`)
}

// ---------------------------------------------------------------------------
// forge-v2 repo creation (three documents, resumable)
// ---------------------------------------------------------------------------

/** Options for {@link createRepo}. */
export interface CreateRepoInput {
  readonly name: string
  readonly description?: string
  readonly defaultBranch?: string
  /** The parent repo's id (`repo.forkOf`, immutable) when this is a fork. */
  readonly forkOf?: string
  /** Set at creation only (immutable). A private repo needs the owner's encryption key. */
  readonly visibility?: Visibility
  /**
   * Protect the default branch and every tag from the first config on
   * ({@link defaultProtectedPatterns}): the New repository form's default. A fork leaves it off.
   */
  readonly protect?: boolean
  /**
   * Turn members-only content on right after the config (a public repo; DESIGN §11 Q3): the New
   * repository form's default. Forks and mirrors leave it off, as they copy a public repo.
   */
  readonly membersOnly?: boolean
}

/** The protected patterns a create's first config carries: none, or the default set. */
export function createPatterns(input: CreateRepoInput): string[] {
  return input.protect === true ? defaultProtectedPatterns(input.defaultBranch ?? 'main') : []
}

/** The steps of a repo creation, in order (`members` only when the input asks for it). */
export type CreateRepoStep = 'repo' | 'maintainer' | 'config' | 'members'

/** How many steps a creation of `input` has. */
export function createStepCount(input: CreateRepoInput): number {
  return input.visibility !== 'private' && input.membersOnly === true ? 4 : 3
}

/**
 * What a private create (`private-repos.md` §5.3) needs to write its epoch 0: the vault's
 * encryption operations, and the writer of the key and anchor (`private-members.ts`
 * `createEpochZero`, passed in so this module stays below the key-rotation code). A public
 * create that turns members-only content on needs the same operations and `membersOnly`
 * (`private-members.ts` `enableMembersContent`).
 */
export interface PrivateCreate {
  readonly ops: EncryptionOps
  readonly epochZero: (
    c: { sdk: EvoSDK; auth: WriteAuth; repo: RepoRef; network: Network; ops: EncryptionOps },
    defaultBranch: string,
    intent: string,
    protectedPatterns: readonly string[],
  ) => Promise<boolean>
  readonly membersOnly?: (c: { sdk: EvoSDK; auth: WriteAuth; repo: RepoRef; network: Network; ops: EncryptionOps }, intent: string) => Promise<boolean>
}

/**
 * A repo creation's journal entry (IndexedDB), kept until all three documents exist and, when
 * asked for, members-only content was turned on (or turning it on failed).
 */
export interface RepoCreationJournal {
  readonly network: Network
  readonly ownerId: string
  readonly input: CreateRepoInput
  readonly repoId: string | null
  readonly done: readonly CreateRepoStep[]
  readonly startedAt: number
}

/** A created (or completed) repo. What each step cost reaches the ledger through `onSpend`. */
export interface CreateRepoResult {
  readonly repoId: string
  readonly name: string
  /**
   * Members-only content, when the input asked for it: `on`, or why it is not (the repo stands
   * without it, and Turn on members-only content turns it on). Absent when not asked for, or
   * when this run adopted a repo that already existed.
   */
  readonly membersOnly?: { readonly on: true } | { readonly on: false; readonly error: string }
}

/** The byte limits the `repo` schema sets (maxBytes counts UTF-8 bytes, not characters). */
export const REPO_LIMITS = { description: 1000, defaultBranch: 255 } as const

/** Refuse input the contract would refuse, with a readable reason, before anything is signed. */
export function checkRepoInput(input: CreateRepoInput): void {
  const bytes = (s: string | undefined): number => (s ? new TextEncoder().encode(s).length : 0)
  if (bytes(input.description) > REPO_LIMITS.description) {
    throw new Error(`The description is ${bytes(input.description)} bytes; the limit is ${REPO_LIMITS.description} (accented letters and emoji take more than one byte).`)
  }
  if (bytes(input.defaultBranch) > REPO_LIMITS.defaultBranch) throw new Error('The default branch name is too long.')
  if (input.defaultBranch !== undefined && input.defaultBranch !== '' && !isRc1BranchName(input.defaultBranch)) {
    throw new Error(`${JSON.stringify(input.defaultBranch)} is not a branch name git accepts.`)
  }
  if (input.visibility === 'private' && input.forkOf !== undefined) throw new Error('a fork is public: a private repository cannot be a fork')
  // The first config's patterns, checked before the repo and its maintainer are written:
  // `refs/heads/<branch>` can outgrow a pattern's 100 characters.
  if (createPatterns(input).some((p) => [...p].length > MAX_PATTERN_CHARS)) {
    throw new Error(`The default branch name is too long to protect (a protected pattern is at most ${MAX_PATTERN_CHARS} characters). Choose a shorter one, or create the repository unprotected.`)
  }
}

function journalKey(network: Network, ownerId: string, name: string): string {
  return `create-repo:${network}:${ownerId}:${name}`
}

/** Unfinished repo creations of `ownerId` (a tab closed mid-way), oldest first. */
export async function pendingRepoCreations(network: Network, ownerId: string): Promise<RepoCreationJournal[]> {
  const rows = await idbEntries<RepoCreationJournal>('journal', `create-repo:${network}:${ownerId}:`)
  return rows.map(([, v]) => v).sort((a, b) => a.startedAt - b.startedAt)
}

/** Forget an unfinished creation (the user abandoned it). */
export function discardRepoCreation(network: Network, ownerId: string, name: string): Promise<void> {
  return idbDelete('journal', journalKey(network, ownerId, name))
}

/**
 * The name a typed repo name becomes, as GitHub converts one ("QA3 Bad Name!" → `qa3-bad-name`):
 * lowercased, each run of characters a name cannot hold made one `-`, then trimmed to start with
 * a letter or digit, end without a dash, and fit 63 characters. Null when nothing valid is left
 * (QW3-036: the form answered with the parser's own message instead).
 */
export function suggestRepoName(input: string): string | null {
  const exact = normalizeV2RepoName(input.trim())
  if (exact !== null) return exact
  const converted = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 63)
    .replace(/-+$/, '')
  return normalizeV2RepoName(converted)
}

/** Sentence-case: why a repo name is refused (what a name can hold). */
export const REPO_NAME_RULE = "A repository name uses a–z, 0–9, '.', '_' and '-' (up to 63 characters) and starts with a letter or digit."

/** A valid forge-v2 repo name for `input` (ASCII lowercased), or an error saying why not. */
export function normalizeRepoName(input: string): string {
  const name = normalizeV2RepoName(input.trim())
  if (name === null) {
    throw new Error(`"${input.trim()}" is not a valid repository name. ${REPO_NAME_RULE}`)
  }
  return name
}

/** The `repo` document a creation of `name` writes. */
export function repoCreateData(name: string, input: CreateRepoInput, visibility: Visibility): Record<string, unknown> {
  const data: Record<string, unknown> = { name, visibility }
  if (input.description) data['description'] = input.description
  // A private repo's default branch lives only in its sealed config (§7).
  if (input.defaultBranch && visibility === 'public') data['defaultBranch'] = input.defaultBranch
  if (input.forkOf) data['forkOf'] = decodeIdentifier(input.forkOf)
  return data
}

/** A public repo's first `config` document. */
export function firstConfigData(repoId: Uint8Array, visibility: Visibility, input: CreateRepoInput): Record<string, unknown> {
  const patterns = createPatterns(input)
  return withVis(visibility, DOC.config, {
    repoId,
    defaultBranch: input.defaultBranch ?? 'main',
    backend: { mode: 0 },
    // An empty list is the same as none, and omitting it keeps the document small.
    ...(patterns.length > 0 ? { protectedPatterns: patterns } : {}),
  })
}

/**
 * Create a forge-v2 repository: its `repo` document, the owner's `maintainer` document (the
 * owner self-enrols, `forge-v2.md` §6, or nobody could push) and its first `config`. Each step
 * checks the chain first, so a rerun after an interruption completes what is missing instead
 * of failing on the unique `($ownerId, name)` index; the IndexedDB journal lets the UI offer
 * that rerun. `onStep` reports progress.
 */
export async function createRepo(
  sdk: EvoSDK,
  auth: WriteAuth,
  forge: ForgeIds,
  input: CreateRepoInput,
  onStep?: (step: CreateRepoStep, state: 'start' | 'done') => void,
  /** Required for a private repo (its epoch-0 key and anchor). */
  privateCreate?: PrivateCreate,
): Promise<CreateRepoResult> {
  const name = normalizeRepoName(input.name)
  const ownerId = auth.identityId
  const key = journalKey(auth.network, ownerId, name)
  checkRepoInput(input)
  const visibility: Visibility = input.visibility ?? 'public'
  // Refused before anything is written: a private repo nobody can hold a key for, or whose
  // epoch-0 key would be wrapped to a key this browser does not hold (§5.2: writers use the
  // identity's highest usable encryption key). A resumed create is settled by its epoch-0
  // step instead (it resumes with its own standing self-wrap, whatever key that went to).
  const resumed = (await idbGet<RepoCreationJournal>('journal', key))?.repoId != null
  if (visibility === 'private') {
    if (privateCreate === undefined) throw new Error('cannot create a private repository: add your encryption key to this browser first (Settings → Members-only and private content)')
  }
  if (visibility === 'private' && !resumed && privateCreate !== undefined) {
    const current = usableEncryptionKey((await fetchIdentityKeys(sdk, ownerId)) ?? [], forge.core, forge.user)
    if (current === null) throw new Error('cannot create a private repository: your identity has no encryption key')
    if (!privateCreate.ops.keyIds.includes(current.keyId)) {
      throw new Error(
        `cannot create a private repository: your identity's current encryption key is key ${current.keyId}, but this browser holds ${heldKeysText(privateCreate.ops.keyIds)}; add key ${current.keyId} here (Settings → Members-only and private content)`,
      )
    }
  }
  // A resumed creation keeps the values it started with, so the repo and config documents
  // agree (the form may have been edited since; the page warns about that).
  const previous = await idbGet<RepoCreationJournal>('journal', key)
  // A fork and a plain repo of the same name are different creations: resuming one as the
  // other would write (or drop) `forkOf`, and a fork's packs and refs would land in a repo
  // that is not a fork of their parent. Refuse rather than guess.
  if (previous && (previous.input.visibility ?? 'public') !== visibility) {
    throw new Error(`an unfinished ${previous.input.visibility ?? 'public'} repository named ${name} is pending in this browser; finish or dismiss it on the New repository page first (visibility is immutable)`)
  }
  if (previous && (previous.input.forkOf ?? null) !== (input.forkOf ?? null)) {
    throw new Error(
      previous.input.forkOf
        ? `an unfinished fork named ${name} is pending in this browser; finish it (Fork again) or dismiss it on the New repository page`
        : `an unfinished repository named ${name} is pending in this browser; finish or dismiss it on the New repository page first`,
    )
  }
  const journal: { -readonly [K in keyof RepoCreationJournal]: RepoCreationJournal[K] } = previous
    ? { ...previous }
    : { network: auth.network, ownerId, input: { ...input, name }, repoId: null, done: [], startedAt: Date.now() }
  input = journal.input
  const save = (): Promise<void> => idbPut('journal', key, journal)
  await save()
  const step = async (s: CreateRepoStep, run: () => Promise<void>): Promise<void> => {
    onStep?.(s, 'start')
    await run()
    journal.done = [...journal.done, s]
    await save()
    onStep?.(s, 'done')
  }

  // 1. repo (unique per owner + name)
  const existingRepo = async (): Promise<string | null> => {
    const { documents } = await queryDocumentsWithProof(sdk, {
      dataContractId: forge.core,
      documentTypeName: DOC.repo,
      where: [
        ['$ownerId', '==', ownerId],
        ['name', '==', name],
      ],
      limit: 1,
    })
    // A repo of this name exists: resume only one of the same visibility (it is immutable; a
    // document without one is not a repo this client made, so it is never adopted).
    if (documents[0] !== undefined) {
      const existing = documents[0]['visibility']
      if (existing !== 'public' && existing !== 'private') throw new Error(`${name} already exists without a readable visibility; pick another name`)
      if (existing !== visibility) throw new Error(`${name} already exists with the other visibility (visibility is immutable)`)
    }
    return firstId(documents)
  }
  let repoId = await existingRepo()
  // Members-only content is turned on only for a repo this creation makes or finishes (or an
  // interrupted one made): typing the name of a repo that already stands writes nothing new. As
  // `dg`: any document this run writes, or a journal it resumes, counts.
  let wrote = previous !== undefined || repoId === null
  await step('repo', async () => {
    if (repoId !== null) return
    const data = repoCreateData(name, input, visibility)
    try {
      const r = await createDocumentIdempotent(sdk, auth, { contractId: forge.core, documentType: DOC.repo, data, intent: `${key}:repo` })
      repoId = r.documentId
    } catch (e) {
      if (!isDuplicate(e)) throw e
      repoId = await existingRepo()
      if (repoId === null) throw e
    }
  })
  if (repoId === null) throw new Error("the repo wasn't created; try again")
  journal.repoId = repoId
  await save()
  const R = decodeIdentifier(repoId)
  const repo: RepoRef = { forge, repoId, ownerId, name, visibility }

  // 2. the owner's maintainer document (unique per repo + member)
  await step('maintainer', async () => {
    if ((await findMembership(sdk, repo, 'maintainer', ownerId)) !== null) return
    wrote = true
    try {
      await createDocumentIdempotent(sdk, auth, {
        contractId: forge.core,
        documentType: DOC.maintainer,
        data: membershipData(repo, ownerId),
        intent: `${key}:maintainer`,
      })
    } catch (e) {
      if (!isDuplicate(e)) throw e
    }
  })

  // 3. the first config (append-only; one is enough). A private repo's is its epoch-0 anchor,
  // after the owner's self-wrap of a fresh key (§5.3).
  await step('config', async () => {
    if (visibility === 'private') {
      const p = privateCreate as PrivateCreate
      await p.epochZero({ sdk, auth, repo, network: auth.network, ops: p.ops }, input.defaultBranch ?? 'main', key, createPatterns(input))
      return
    }
    const { documents } = await queryDocumentsWithProof(sdk, repoSource(repo).repoQuery(DOC.config, { limit: 1 }))
    if (documents.length > 0) return
    wrote = true
    await createDocumentIdempotent(sdk, auth, {
      contractId: forge.core,
      documentType: DOC.config,
      data: firstConfigData(R, visibility, input),
      intent: `${key}:config`,
    })
  })

  // 4. members-only content (DESIGN §11 Q3): the owner's epoch-0 key and the settings-free
  // anchor. Its failure is not the create's: the repo stands without it and the page says how to
  // turn it on. A closed tab keeps the journal, so "Finish creating" runs it again, reusing a
  // self-wrap that landed.
  let membersOnly: CreateRepoResult['membersOnly']
  if (wrote && createStepCount(input) === 4) {
    try {
      await step('members', async () => {
        const enable = privateCreate?.membersOnly
        if (privateCreate === undefined || enable === undefined) throw new Error('your encryption key is not available in this browser')
        // A node a block behind would read the owner as no maintainer yet.
        await retryWhileMissing(() => findMembership(sdk, repo, 'maintainer', ownerId), 5)
        await enable({ sdk, auth, repo, network: auth.network, ops: privateCreate.ops }, key)
      })
      membersOnly = { on: true }
    } catch (e) {
      membersOnly = { on: false, error: errorMessage(e, 'it could not be turned on') }
    }
  }

  await idbDelete('journal', key)
  invalidateMembers(repo, auth.network)
  return { repoId, name, ...(membersOnly !== undefined ? { membersOnly } : {}) }
}
