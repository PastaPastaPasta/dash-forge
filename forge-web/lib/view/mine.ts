/**
 * Cross-repo "mine" reads (`ux-dx-spec.md` §5.10, §5.11): what one identity authored, starred
 * or belongs to, across every forge-v2 repo. Only what an index proves is read:
 *
 * - issues / PRs I opened: `issue.author` / `patch.author` = `($ownerId, repoId, number)`, so
 *   `$ownerId ==` alone walks every repo (index prefix), ordered `(repoId, number)`;
 * - threads I commented on: `comment.author` = `($ownerId, $createdAt)`, newest first;
 * - stars: `star.byOwner` (`indexOnly`, no `$createdAt`: index order, no star time);
 * - repo rows for all of these: `repo` by `$id in` (one query per 100 ids).
 *
 * Not indexable and so never claimed complete: releases across repos (`release` indexes lead
 * with `repoId`), assignments (an `event` with kind assign and a value, indexed by repo and
 * target, not by assignee) and mentions (free text). {@link scanAssignedAndMentions} computes
 * those over a bounded set of repos the caller already watches.
 *
 * Documents are parsed with zod here, at the trust boundary; nothing downstream casts.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { mentions } from '../repo/issue-index'
import { z } from 'zod'

import type { ForgeIds } from '../deployments'
import type { Network } from '../constants'
import { DOC, EVENT_KIND_BY_INT, asIdentifierString, type RepoRef } from '../repo/contract'
import { readBanState } from '../repo/bans'
import { readMembershipsCached } from '../repo/members'
import { contractHasProperty } from '../repo/contract-shape'
import { EVENT_AS_MAINTAINER } from '../repo/moderation-fold'
import { hiddenItems } from '../rules/moderation'
import { contractOf } from '../repo/source'
import { queryDocumentsWithProof, type DocumentQuery, type PlainDocument } from '../sdk'
import type { DiscoveredRepo } from './discovery'
import { mapPooled } from './pool'
import { compareStrings } from '../rules'
import { membersOnlyTitle } from './audience'
import { LETTER_TITLE, bytesField, docAudience } from '../repo/private-content'

/** A base58 identifier field (identifiers come back base58 or base64; both normalize). */
export const ident = z.unknown().transform(asIdentifierString).pipe(z.string().min(1))
/** A content integer (number from `toJSON`, bigint from `toObject`). */
export const int = z.union([z.number(), z.bigint()]).transform(Number)
const text = z.string().optional().catch(undefined)

/** The fields of a forge document every reader here needs. */
export const baseDoc = z.object({ $id: z.string().min(1), $ownerId: z.string().min(1), $createdAt: z.number() })

/** An `issue` or `patch` row (`asMember`: a member's proof, which a message to specific people needs to notify). */
export const targetDoc = baseDoc.extend({
  repoId: ident,
  number: int,
  title: text,
  body: text,
  enc: z.unknown().optional(),
  vis: text,
  asMember: ident.optional().catch(undefined),
})
export type TargetDoc = z.infer<typeof targetDoc>

/** A `repo` row. */
const repoDoc = baseDoc.extend({ name: z.string().min(1), visibility: z.string().optional() })

/** Parse every document that fits `schema`; drop (never cast) the rest. */
export function parseDocs<T>(schema: z.ZodType<T, unknown>, docs: readonly PlainDocument[]): T[] {
  const out: T[] = []
  for (const d of docs) {
    const r = schema.safeParse(d)
    if (r.success) out.push(r.data)
  }
  return out
}

async function read(sdk: EvoSDK, q: DocumentQuery): Promise<PlainDocument[]> {
  return (await queryDocumentsWithProof(sdk, q)).documents
}

/** A repo as the cross-repo lists link to it. */
export interface RepoLite {
  readonly id: string
  readonly ownerId: string
  readonly name: string
  readonly private: boolean
}

/** A discovery row as the cross-repo lists link to it. */
export function repoLite(r: DiscoveredRepo): RepoLite {
  return { id: r.key, ownerId: r.ownerId, name: r.slug, private: r.visibility === 'private' }
}

/** The `$id in` batch size: Platform caps an `in` list and a page at 100. */
const IN_MAX = 100

function chunks<T>(xs: readonly T[], n: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n))
  return out
}

/** `repo` rows by id (missing ids are simply absent from the map). */
export async function readReposByIds(sdk: EvoSDK, forge: ForgeIds, ids: readonly string[]): Promise<Map<string, RepoLite>> {
  const unique = [...new Set(ids.filter((id) => id !== ''))]
  const out = new Map<string, RepoLite>()
  for (const batch of chunks(unique, IN_MAX)) {
    const docs = await read(sdk, {
      dataContractId: forge.core,
      documentTypeName: DOC.repo,
      where: [['$id', 'in', batch]],
      limit: batch.length,
    })
    for (const d of parseDocs(repoDoc, docs)) {
      out.set(d.$id, { id: d.$id, ownerId: d.$ownerId, name: d.name, private: d.visibility === 'private' })
    }
  }
  return out
}

/** An issue or PR, with its repo when that resolved. */
export interface TargetRow {
  readonly id: string
  readonly kind: 'issue' | 'pull'
  readonly repoId: string
  readonly number: number
  readonly title: string
  readonly author: string
  readonly createdAt: number
  readonly repo: RepoLite | null
  /** Its title and body are sealed (`enc`): a private repo's, or a members-only one in a public repo. */
  readonly sealed?: boolean
}

/** What stands for a private issue's or PR's title where it is not decrypted. */
export function privateThreadTitle(kind: 'issue' | 'pull'): string {
  return kind === 'pull' ? 'Private pull request' : 'Private issue'
}

/** Whether `title` stands for one that is not decrypted, as this build or an earlier one stored it. */
export function isPrivateThreadTitle(title: string): boolean {
  return SEALED_TITLES.has(title)
}

const SEALED_TITLES: ReadonlySet<string> = new Set(['Private pull request', 'Private issue', 'Read private pull request', 'Read private issue', 'Encrypted (not readable here)'])

/**
 * A row's title; an encrypted one says what it is rather than showing nothing: a public repo's
 * members-only issue or PR by name (DESIGN D14), a private repo's as encrypted.
 */
export function titleOf(d: TargetDoc, kind: 'issue' | 'pull' = 'issue'): string {
  if (d.title) return d.title
  if (d.enc == null) return '(untitled)'
  // A specific-people document (v0x04) is not members-only: named by its public recipient count.
  if (docAudience(d as unknown as PlainDocument) === 'specificPeople') {
    const n = bytesField(d as unknown as PlainDocument, 'enc')?.[1]
    return n === undefined || n < 1 ? LETTER_TITLE : membersOnlyTitle(kind === 'pull' ? 'patch' : 'issue', 'specificPeople', n)
  }
  if (d.vis === 'public') return membersOnlyTitle(kind === 'pull' ? 'patch' : 'issue')
  return privateThreadTitle(kind)
}

/** A page that may have been cut short: `more` says a full page came back. */
export interface Page<T> {
  readonly rows: T[]
  readonly more: boolean
}

/** How many of my issues (or PRs) are read at most; past it the list says it is partial. */
export const MY_TARGETS_MAX = 500

/**
 * Issues (`kind: 'issue'`) or PRs I opened, in every repo, newest first. The `author` index
 * (`$ownerId` prefix) is ordered by `(repoId, number)`, not by time, so "newest first" needs
 * all of them: it is paged (`startAfter`) up to `max`. `more` is true when that cap was hit,
 * so the caller says the list is partial instead of implying completeness.
 */
export async function listMyTargets(
  sdk: EvoSDK,
  forge: ForgeIds,
  me: string,
  kind: 'issue' | 'pull',
  max = MY_TARGETS_MAX,
): Promise<Page<TargetRow>> {
  const raw: PlainDocument[] = []
  let startAfter: string | undefined
  let more = false
  while (raw.length < max) {
    const page = await read(sdk, {
      dataContractId: forge.collab,
      documentTypeName: kind === 'issue' ? DOC.issue : DOC.patch,
      where: [['$ownerId', '==', me]],
      orderBy: [
        ['repoId', 'asc'],
        ['number', 'asc'],
      ],
      limit: IN_MAX,
      ...(startAfter === undefined ? {} : { startAfter }),
    })
    raw.push(...page)
    const last = page[page.length - 1]?.['$id']
    if (page.length < IN_MAX || typeof last !== 'string') break
    startAfter = last
    more = raw.length >= max
  }
  const docs = parseDocs(targetDoc, raw)
  const repos = await readReposByIds(sdk, forge, docs.map((d) => d.repoId))
  const rows = docs
    .map((d) => ({
      id: d.$id,
      kind,
      repoId: d.repoId,
      number: d.number,
      title: titleOf(d, kind),
      author: d.$ownerId,
      createdAt: d.$createdAt,
      repo: repos.get(d.repoId) ?? null,
      sealed: d.enc != null,
    }))
    .sort((a, b) => b.createdAt - a.createdAt)
  return { rows, more }
}

const commentDoc = baseDoc.extend({ repoId: ident, targetId: ident })

/** A thread I commented on: the target, its repo, and my first comment there (in the page). */
export interface CommentedTarget {
  readonly targetId: string
  readonly repoId: string
  readonly firstAt: number
  /** My newest comment there. */
  readonly lastAt: number
}

/** The threads of my newest comments (`comment.author`, `$createdAt` descending). */
export async function listMyCommentTargets(sdk: EvoSDK, forge: ForgeIds, me: string, limit = IN_MAX): Promise<CommentedTarget[]> {
  const docs = parseDocs(
    commentDoc,
    await read(sdk, {
      dataContractId: forge.collab,
      documentTypeName: DOC.comment,
      where: [['$ownerId', '==', me]],
      orderBy: [['$createdAt', 'desc']],
      limit,
    }),
  )
  const byTarget = new Map<string, CommentedTarget>()
  for (const d of docs) {
    const prev = byTarget.get(d.targetId)
    const [firstAt, lastAt] = [Math.min(prev?.firstAt ?? d.$createdAt, d.$createdAt), Math.max(prev?.lastAt ?? d.$createdAt, d.$createdAt)]
    byTarget.set(d.targetId, { targetId: d.targetId, repoId: d.repoId, firstAt, lastAt })
  }
  return [...byTarget.values()]
}

const reviewTargetDoc = baseDoc.extend({ patchId: ident })

/** A PR I reviewed, and my first review there (in the page). */
export interface ReviewedTarget {
  readonly targetId: string
  readonly firstAt: number
}

/**
 * The PRs I reviewed, newest reviews first (`limit` of them), each with my first review there in
 * the page: through the RC2 S3 `review.author` index (`$ownerId`, `$createdAt`), so a review made
 * on another device counts too (QW2-009). Only where the registered forge-collab has that index:
 * the caller checks (`contractHasIndex`), and Drive refuses the query otherwise.
 */
export async function listMyReviewTargets(sdk: EvoSDK, forge: ForgeIds, me: string, limit = IN_MAX): Promise<ReviewedTarget[]> {
  const docs = parseDocs(
    reviewTargetDoc,
    await read(sdk, {
      dataContractId: forge.collab,
      documentTypeName: DOC.review,
      where: [['$ownerId', '==', me]],
      orderBy: [['$createdAt', 'desc']],
      limit,
    }),
  )
  const byTarget = new Map<string, ReviewedTarget>()
  for (const d of docs) {
    const prev = byTarget.get(d.patchId)
    if (prev === undefined || d.$createdAt < prev.firstAt) byTarget.set(d.patchId, { targetId: d.patchId, firstAt: d.$createdAt })
  }
  return [...byTarget.values()]
}

/** `issue` / `patch` rows by id, each tagged with the type it was found in (`kinds`: the types read). */
export async function readTargetsByIds(
  sdk: EvoSDK,
  forge: ForgeIds,
  ids: readonly string[],
  kinds: readonly ('issue' | 'pull')[] = ['issue', 'pull'],
): Promise<Map<string, TargetRow>> {
  const out = new Map<string, TargetRow>()
  const unique = [...new Set(ids)]
  for (const kind of kinds) {
    for (const batch of chunks(unique.filter((id) => !out.has(id)), IN_MAX)) {
      const docs = parseDocs(
        targetDoc,
        await read(sdk, {
          dataContractId: forge.collab,
          documentTypeName: kind === 'issue' ? DOC.issue : DOC.patch,
          where: [['$id', 'in', batch]],
          limit: batch.length,
        }),
      )
      for (const d of docs) {
        out.set(d.$id, {
          id: d.$id,
          kind,
          repoId: d.repoId,
          number: d.number,
          title: titleOf(d, kind),
          author: d.$ownerId,
          createdAt: d.$createdAt,
          repo: null,
          sealed: d.enc != null,
        })
      }
    }
  }
  return out
}

const repoIdDoc = z.object({ repoId: ident })

/** The repos `me` holds a `star` or `watch` of (`byOwner`: index order; neither records a time). */
async function ownRepoIds(sdk: EvoSDK, forge: ForgeIds, type: 'star' | 'watch', me: string, limit: number): Promise<Page<string>> {
  const docs = await read(sdk, { dataContractId: forge.community, documentTypeName: type, where: [['$ownerId', '==', me]], limit })
  return { rows: parseDocs(repoIdDoc, docs).map((d) => d.repoId), more: docs.length >= limit }
}

/** The repos I starred (`star.byOwner`). */
export function listStarredRepoIds(sdk: EvoSDK, forge: ForgeIds, me: string, limit = IN_MAX): Promise<Page<string>> {
  return ownRepoIds(sdk, forge, 'star', me, limit)
}

/** The repos I watch (`watch.byOwner`, C-1): the inbox follows them on every device. */
export function listWatchedRepoIds(sdk: EvoSDK, forge: ForgeIds, me: string, limit = IN_MAX): Promise<Page<string>> {
  return ownRepoIds(sdk, forge, 'watch', me, limit)
}

/** A release, for the Explore "Recently released" row. */
export interface ReleaseRow {
  readonly repo: RepoLite
  readonly tagName: string
  readonly name: string
  readonly createdAt: number
}

const releaseDoc = baseDoc.extend({ tagName: z.string().min(1), name: text })

/** A scan over several repos: what it found, and how many repos could not be read. */
export interface Scan<T> {
  readonly rows: T[]
  /** Repos whose read failed: the rows cover the others only. */
  readonly failed: number
  readonly total: number
}

/**
 * Read `fn` for every repo, `concurrency` at a time, counting failures instead of turning them
 * into empty answers. Every repo failing (with at least one repo) is an error.
 */
async function perRepo<T>(repos: readonly RepoLite[], concurrency: number, fn: (repo: RepoLite) => Promise<T>): Promise<{ ok: T[]; failed: number }> {
  let lastError: unknown = null
  const results = await mapPooled(repos, concurrency, (repo) =>
    fn(repo).then(
      (v) => ({ v }),
      (e: unknown) => {
        lastError = e
        return null
      },
    ),
  )
  const ok = results.filter((r): r is { v: Awaited<T> } => r !== null).map((r) => r.v)
  const failed = results.length - ok.length
  if (repos.length > 0 && ok.length === 0) throw lastError instanceof Error ? lastError : new Error('no repo could be read')
  return { ok, failed }
}

/**
 * The newest release of each of `repos` (`release.created` = `(repoId, $createdAt)`, one query
 * per repo, 4 at a time), newest first. There is no cross-repo release index, so this only
 * sees the repos passed in; the caller says so, and says how many could not be read.
 */
export async function latestReleases(sdk: EvoSDK, forge: ForgeIds, repos: readonly RepoLite[]): Promise<Scan<ReleaseRow>> {
  const { ok, failed } = await perRepo(repos, 4, async (repo) => {
    const docs = await read(sdk, {
      dataContractId: forge.core,
      documentTypeName: DOC.release,
      where: [['repoId', '==', repo.id]],
      orderBy: [['$createdAt', 'desc']],
      limit: 1,
    })
    // A revision carrying `enc` is a sealed one (`private-repos.md` §16.2): never shown by its
    // keyed `tagName`, even on a repo stamped public.
    const d = parseDocs(releaseDoc, docs.filter((doc) => doc['enc'] == null))[0]
    return d ? { repo, tagName: d.tagName, name: d.name ?? '', createdAt: d.$createdAt } : null
  })
  const rows = ok.filter((r): r is ReleaseRow => r !== null).sort((a, b) => b.createdAt - a.createdAt)
  return { rows, failed, total: repos.length }
}

export { mentions }

/** An `event` / `authorEvent` row (`value` only on label / assign kinds). */
export const eventDoc = baseDoc.extend({ targetId: ident, kind: int, value: z.string().optional().catch(undefined) })
/** An `event` row with the item it is about (`refId`: a hide of one comment, not the thread). */
const moderationEventDoc = eventDoc.extend({ refId: ident.optional().catch(undefined) })

/** Assign (6) and unassign (7): `event.kind` codes (data-contracts §2.3). */
const ASSIGN = 6
const UNASSIGN = 7

/**
 * Fold assign / unassign events (oldest first) into the targets `me` is assigned to now.
 * Pure; the events must be the complete window being judged.
 */
export function assignedTargets(
  events: readonly { $id: string; targetId: string; kind: number; value?: string; $createdAt: number }[],
  me: string,
  /** A private repo: its assignees are sealed (or, in plaintext, unchecked), so none count here. */
  isPrivate = false,
): Set<string> {
  const assigned = new Set<string>()
  if (isPrivate) return assigned
  // The fold order is ($createdAt, $id), by code point (forge-v2.md §3), as the issue fold.
  const ordered = [...events].sort((a, b) => a.$createdAt - b.$createdAt || compareStrings(a.$id, b.$id))
  for (const e of ordered) {
    if (e.value !== me) continue
    if (e.kind === ASSIGN) assigned.add(e.targetId)
    else if (e.kind === UNASSIGN) assigned.delete(e.targetId)
  }
  return assigned
}

/** Review request (13) and its removal (14): `event.kind` codes; the reviewer is `refId`. */
const REVIEW_REQUEST = 13
const REVIEW_REQUEST_REMOVE = 14

/** A thread whose events name `me` as their addressee, for one reason: assigned, or asked for a review. */
export interface AddressedTarget {
  readonly targetId: string
  readonly reason: 'assigned' | 'review-requested'
  /** The first event of this reason (ms). */
  readonly firstAt: number
  /** Some of them are the thread author's `authorEvent`s (a non-member PR author's review request). */
  readonly viaAuthor: boolean
}

/** How many addressed events are read per document type (newest first). */
export const ADDRESSED_MAX = 100

/**
 * The newest {@link ADDRESSED_MAX} events of `type` naming `me` as their addressee (`refId`), in
 * any repo: the sparse `addressee (refId, $createdAt)` index both `event` and `authorEvent` have.
 */
function readAddressed(sdk: EvoSDK, forge: ForgeIds, me: string, type: typeof DOC.event | typeof DOC.authorEvent): Promise<PlainDocument[]> {
  return read(sdk, {
    dataContractId: contractOf(forge, type),
    documentTypeName: type,
    where: [['refId', '==', me]],
    orderBy: [['refId', 'desc'], ['$createdAt', 'desc']],
    limit: ADDRESSED_MAX,
  })
}

/**
 * The threads that assigned `me` or asked `me` for a review, in any repo (QW2-009), from the
 * sparse `addressee (refId, $createdAt)` indexes: an assign names the assignee in `refId` (since
 * F-1), a review request the reviewer. A member's request is an `event`; a PR author who is not a
 * member asks with an `authorEvent` (`forge-v2.md` §3), so both are read, in parallel, newest
 * {@link ADDRESSED_MAX} of each; when one read fails the other's threads are still returned (and
 * `partial` says so), and only both failing is an error. One entry per thread and reason, the
 * assignments first (an assignment wins over a review request as a thread's reason). A thread
 * stays followed after an unassign, as GitHub keeps the subscription. Whether a review request
 * is on a PR is for the caller, which reads the thread, to check.
 */
export async function listAddressedTargets(sdk: EvoSDK, forge: ForgeIds, me: string): Promise<{ readonly targets: AddressedTarget[]; readonly partial: boolean }> {
  const [events, authorEvents] = await Promise.allSettled([readAddressed(sdk, forge, me, DOC.event), readAddressed(sdk, forge, me, DOC.authorEvent)])
  if (events.status === 'rejected' && authorEvents.status === 'rejected') throw events.reason
  const docsOf = (r: PromiseSettledResult<PlainDocument[]>, viaAuthor: boolean) => (r.status === 'fulfilled' ? parseDocs(eventDoc, r.value).map((e) => ({ e, viaAuthor })) : [])
  const out = new Map<string, AddressedTarget>()
  for (const { e, viaAuthor } of [...docsOf(events, false), ...docsOf(authorEvents, true)]) {
    const reason = e.kind === ASSIGN || e.kind === UNASSIGN ? 'assigned' : e.kind === REVIEW_REQUEST || e.kind === REVIEW_REQUEST_REMOVE ? 'review-requested' : null
    if (reason === null) continue
    const key = `${reason}:${e.targetId}`
    const prev = out.get(key)
    out.set(key, {
      targetId: e.targetId,
      reason,
      firstAt: Math.min(prev?.firstAt ?? e.$createdAt, e.$createdAt),
      viaAuthor: (prev?.viaAuthor ?? false) || viaAuthor,
    })
  }
  const targets = [...out.values()].sort((a, b) => (a.reason === b.reason ? 0 : a.reason === 'assigned' ? -1 : 1))
  return { targets, partial: events.status === 'rejected' || authorEvents.status === 'rejected' }
}

/**
 * `rows` of one repo without what a maintainer hid and what a banned identity wrote, as the
 * inbox and the repo's own lists leave it out (`withoutBanned`, `visibleItems`). Hides are folded
 * from `events`, the repo's newest events the caller already read, so a hide older than those is
 * not seen; bans cost one read per repo, kept a while and shared with the inbox. A failed ban read
 * filters nothing: the filter is a courtesy of the reader, and the thread page still collapses it.
 */
async function withoutModerated(
  sdk: EvoSDK,
  forge: ForgeIds,
  network: Network,
  repo: RepoLite,
  rows: readonly TargetRow[],
  events: readonly PlainDocument[],
): Promise<TargetRow[]> {
  if (rows.length === 0) return []
  const ref: RepoRef = { forge, repoId: repo.id, ownerId: repo.ownerId, name: repo.name, visibility: repo.private ? 'private' : 'public' }
  const hides = parseDocs(moderationEventDoc, events).flatMap((d) => {
    const kind = EVENT_KIND_BY_INT[d.kind]
    return kind === 'hide' || kind === 'unhide' ? [{ id: d.$id, targetId: d.targetId, kind, actor: d.$ownerId, refId: d.refId ?? null, value: d.value ?? null, createdAt: d.$createdAt }] : []
  })
  const proved = hides.length > 0 ? await contractHasProperty(sdk, forge.community, DOC.event, EVENT_AS_MAINTAINER).catch(() => false) : false
  // Without the contract's proof a maintainer's hide counts only if the hider is a current
  // maintainer, so the members are read (once, kept a while) when there is a hide to judge. The
  // ban read takes them along, and reads them itself only when the repo has bans.
  const members = hides.length > 0 && !proved ? await readMembershipsCached(sdk, ref, network).catch(() => undefined) : undefined
  const state = await readBanState(sdk, ref, network, members).catch(() => null)
  const maintainers = (state?.members ?? members ?? []).filter((m) => m.role === 'maintainer').map((m) => m.identity)
  return rows.filter((r) => {
    if (state?.standing.has(r.author) === true) return false
    return hiddenItems(hides, { threadId: r.id, threadAuthor: r.author, owner: repo.ownerId, maintainers, proved }, [], []).thread === null
  })
}

/** What {@link scanAssignedAndMentions} found, and over how much it looked. */
export interface AssignedScan {
  readonly assigned: TargetRow[]
  readonly mentioned: TargetRow[]
  readonly reposScanned: number
  /** Repos whose activity could not be read. */
  readonly failed: number
}

/**
 * Issues and PRs assigned to me or mentioning me, **within the newest activity of `repos`**
 * only: per repo, the newest 100 member `event`s and the newest 30 issues and 30 PRs. Mentions
 * are looked for in issue and PR descriptions only, not in comments. Neither question has an
 * index, so this is a bounded scan the caller must present as one. A mention in a thread a
 * maintainer hid, or one a banned identity wrote, is left out ({@link withoutModerated}).
 */
export async function scanAssignedAndMentions(
  sdk: EvoSDK,
  forge: ForgeIds,
  network: Network,
  me: string,
  name: string | null,
  repos: readonly RepoLite[],
): Promise<AssignedScan> {
  const { ok: scanned, failed } = await perRepo(repos, 3, async (repo) => {
    const feed = (type: string, limit: number): Promise<PlainDocument[]> =>
      read(sdk, {
        dataContractId: contractOf(forge, type),
        documentTypeName: type,
        where: [['repoId', '==', repo.id]],
        orderBy: [['$createdAt', 'desc']],
        limit,
      })
    const [events, issues, patches] = await Promise.all([feed(DOC.event, 100), feed(DOC.issue, 30), feed(DOC.patch, 30)])
    const mentioned = (docs: PlainDocument[], kind: 'issue' | 'pull'): TargetRow[] =>
      parseDocs(targetDoc, docs)
        .filter((d) => d.$ownerId !== me && mentions(d.body, me, name))
        .map((d) => ({ id: d.$id, kind, repoId: repo.id, number: d.number, title: titleOf(d, kind), author: d.$ownerId, createdAt: d.$createdAt, repo }))
    return {
      assignedIds: [...assignedTargets(parseDocs(eventDoc, events), me, repo.private)],
      // The ban and hide reads happen only for a repo with a mention to show.
      mentioned: await withoutModerated(sdk, forge, network, repo, [...mentioned(issues, 'issue'), ...mentioned(patches, 'pull')], events),
      repo,
    }
  })
  const repoOf = new Map(repos.map((repo) => [repo.id, repo]))
  // Assignments in ANY repo, from the sparse `event.addressee (refId, $createdAt)` index: an
  // assign names the assignee in `refId` since F-1 (platform-parity-spec §1.2). Only member
  // events can be assign kinds, and only those carrying `refId` are indexed. Newest first, so
  // past 100 addressed events the newest 100 are the ones read. (An `authorEvent` is never an
  // assign kind, so its addressee index is not read here.)
  const addressed = await readAddressed(sdk, forge, me, DOC.event).catch(() => [] as PlainDocument[])
  const indexed = parseDocs(eventDoc, addressed).filter((e) => e.kind === ASSIGN || e.kind === UNASSIGN)
  const fromIndex = assignedTargets(indexed, me)
  // The per-repo scan also sees older assigns written without `refId`. A target the index
  // folds as unassigned was unassigned by a newer, indexed event: drop it from the scan's set.
  const unassigned = new Set(indexed.map((e) => e.targetId).filter((t) => !fromIndex.has(t)))
  const scannedIds = scanned.flatMap((r) => r.assignedIds).filter((t) => !unassigned.has(t))
  const assignedRows = await readTargetsByIds(sdk, forge, [...new Set([...scannedIds, ...fromIndex])])
  const missing = [...assignedRows.values()].map((row) => row.repoId).filter((id) => !repoOf.has(id))
  for (const [id, repo] of await readReposByIds(sdk, forge, missing).catch(() => new Map<string, RepoLite>())) repoOf.set(id, repo)
  const newestFirst = (a: TargetRow, b: TargetRow): number => b.createdAt - a.createdAt
  return {
    assigned: [...assignedRows.values()].map((t) => ({ ...t, repo: repoOf.get(t.repoId) ?? null })).sort(newestFirst),
    mentioned: scanned.flatMap((r) => r.mentioned).sort(newestFirst),
    reposScanned: repos.length,
    failed,
  }
}
