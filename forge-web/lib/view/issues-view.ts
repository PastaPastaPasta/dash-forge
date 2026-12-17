/**
 * Issue/PR thread composition (view glue) — read comments and interleave them with the event
 * and transition logs into a single chronological timeline for the detail view.
 *
 * State (open, closed, merged, draft) is the target's `transition` sum; labels and assignees
 * the fold of its member events (`issueStateV2` / `prStateV2`, via `issueViewOf` / `readPull`).
 * This module adds the human thread (comments + rendered events, state changes and reviews) and
 * the PR's counted approvals (`countApprovals`, `forge-v2.md` §6).
 */

import { originOf, type Origin } from '../repo/provenance'
import type { EvoSDK } from '@dashevo/evo-sdk'

import {
  DOC,
  baseRefReaders,
  asIdentifierString,
  byteFieldToHex,
  issueViewOf,
  revisionOf,
  membersGeneration,
  membershipsFromDocs,
  newestLabels,
  num,
  readLabels,
  readMembershipsCached,
  policyFromDocs,
  readPolicy,
  readPull,
  readableReviews,
  seedMemberships,
  sharedIssueCloses,
  sharedRepoCounts,
  toLog,
  updatedAtOf,
  readTargetLog,
  readTransitions,
  repoSource,
  str,
  titleOf,
  type IssueView,
  type PullView,
  type LabelDef,
  type RepoRef,
  type ReviewView,
  type TargetLog,
  type TransitionView,
} from '../repo'
import { sortTransitions, transitionOf } from '../repo/transitions'
import { readMemberVerdictDocs, readProvedVerdicts, type ProvedVerdicts } from '../repo/verdicts'
import { dedupeById } from '../repo/refs'
import { eventMarkOf, type EventMark } from '../repo/head-probe'
import { closeReasonOf, currentCloseReason, isLocked, stateCode, statusOfCode, type ClosedAs } from '../rules/transition'
import { DEFAULT_NETWORK, type Network } from '../constants'
import { compositeOf, docsAt, queryComposite, siblingOf } from '../sdk/composite'
import { prefetchDpnsNames } from './dpns'
import { readUntil } from './retry'
import { withLongBodies, withLongBody, type LongBodyState } from './long-body'
import type { Membership } from '../rules/v2'
import type { RerunRequest } from '../rules/ci-rerun'
import type { AgentRequest } from '../rules/agent-request'
import { embargoCounts, embargoOf, type Embargo } from '../rules/embargo'
import { contentGate } from '../repo/made-public'
import { HiddenTally, admitAll, placeholderShown, publicationMarks, viewAudience, type BundleAlert, type ContentGate, type PublicationMarks, type HiddenCounts, type LetterFacts, type MembersOnlyItem } from '../repo/private-content'
import { IncompleteReadError, queryAllDocuments, type DocumentQuery, type PlainDocument } from '../sdk'
import { compareKey, type Event } from '../rules'
import { foldThreadMetaV2, type ThreadMeta } from '../rules/parity'
import type { HiddenItems } from '../rules/moderation'
import { hidesProved } from '../repo/moderation'
import { foldModeration, hasHides, moderationInput, type ModerationInput } from '../repo/moderation-fold'
import { reviewTextCarriers } from '../rules/make-public'
import { anchorOf, countApprovals, foldPrReviewV2, groupReviewComments, meetsPolicy, RoleOracle, type Anchor, type Approvals, type Policy, type PolicyStatus, type PrReviewState, type Review, type Role } from '../rules/v2'
import { reviewerRows, sinceYourReview, summarizeReviews, type ReviewerCardRow, type ReviewSummary, type SinceYourReview } from './review-fold'

/** One comment on an issue/PR. */
export interface CommentView extends PublicationMarks {
  readonly id: string
  /**
   * Who it was written for (a public repo's members-only comment reads as `members`; one written
   * to specific people, in any repo, as `specificPeople`). Absent: public.
   */
  readonly audience?: 'members' | 'specificPeople'
  /** Who an opened specific-people comment went to, as its writer listed them. */
  readonly letter?: LetterFacts
  readonly author: string
  /** The text to show: a long body's full text once read (`long`, `forge-v2.md` §6.3). */
  readonly body: string
  /** A body longer than its field: its state (`./long-body`). Absent otherwise. */
  readonly long?: LongBodyState
  readonly createdAt: number
  /** The parent comment of a threaded reply (`replyTo`), or null. */
  readonly replyTo: string | null
  /**
   * Where an inline comment points (`anchorOf` over the `path`/`line`/`startLine`/`side`/
   * `commitOid` fields), or null for a general comment (a malformed anchor is null too).
   */
  readonly anchor: Anchor | null
  /** The review this comment was submitted with (`reviewId`), or null. */
  readonly reviewId: string | null
  /** The last edit's time; equal to `createdAt` when never edited ("edited" marker). */
  readonly updatedAt?: number
  /** The document revision: an edit names it, so a concurrent edit is refused, not overwritten. */
  readonly revision?: number
  /** An imported comment's provenance as read, for re-sealing an edit. */
  readonly importedRaw?: Readonly<Record<string, unknown>> | null
  /** Copied from another forge (`imported` provenance present). */
  readonly imported: boolean
  /** See `IssueView.origin`. */
  readonly origin?: Origin | null
  /** It carries a membership proof (`asMember`, RC1): consensus re-checks it on every edit. */
  readonly proved?: boolean
  /**
   * A mirrored review comment's source diff hunk (QW2-010, `diffHunk`): only on an imported comment
   * on a file. Untrusted text: shown as text, and only when its provenance is trusted
   * (`trustedOrigin`), which the component decides.
   */
  readonly diffHunk?: string | null
  /**
   * The line and commit of a comment that names them with no file: an inline comment made public
   * keeps no `path` on this network (DESIGN §4.6), so `anchor` is null. Absent otherwise.
   */
  readonly bareAnchor?: { readonly line: number | null; readonly commitOid: string | null }
}

/**
 * What an edit of `comment` must remove so consensus takes the replace (RC1): `replyTo` when the
 * comment it replies to is gone (a replace re-validates the reference; only when every comment of
 * the thread was readable, so a hidden parent is never taken for a deleted one), and the
 * membership proof when the editor is no longer a member (an imported comment keeps it: its
 * provenance needs it, so such an edit is refused).
 */
export function commentEditDrops(
  comment: CommentView,
  thread: readonly CommentView[],
  opts: { readonly isMember: boolean; readonly allReadable: boolean },
): { dropReplyTo?: true; dropProof?: true } {
  const parentGone = comment.replyTo !== null && opts.allReadable && !thread.some((c) => c.id === comment.replyTo)
  const proofStale = comment.proved === true && !opts.isMember && !comment.imported
  return { ...(parentGone ? { dropReplyTo: true } : {}), ...(proofStale ? { dropProof: true } : {}) }
}

/** A comment document as a {@link CommentView}. */
export function toCommentView(d: PlainDocument): CommentView {
  const n = (f: string): number | null => {
    const v = d[f]
    return typeof v === 'number' ? v : null
  }
  const id = (f: string): string | null => asIdentifierString(d[f]) || null
  return {
    id: str(d, '$id'),
    ...viewAudience(d),
    ...publicationMarks(d),
    author: str(d, '$ownerId'),
    body: str(d, 'body'),
    createdAt: num(d, '$createdAt'),
    replyTo: id('replyTo'),
    anchor: anchorOf({
      path: typeof d['path'] === 'string' ? d['path'] : null,
      line: n('line'),
      startLine: n('startLine'),
      side: n('side'),
      commitOid: byteFieldToHex(d, 'commitOid'),
    }),
    reviewId: id('reviewId'),
    updatedAt: updatedAtOf(d),
    revision: revisionOf(d),
    importedRaw: typeof d['imported'] === 'object' && d['imported'] !== null ? (d['imported'] as Readonly<Record<string, unknown>>) : null,
    imported: typeof d['imported'] === 'object' && d['imported'] !== null,
    origin: originOf(d),
    proved: asIdentifierString(d['asMember']) !== '',
    diffHunk: hunkOf(d),
    ...bareAnchorOf(d),
  }
}

/** `bareAnchor` of a comment with a line or commit and no file (a made-public inline comment). */
function bareAnchorOf(d: PlainDocument): { bareAnchor?: { line: number | null; commitOid: string | null } } {
  if (typeof d['path'] === 'string' && d['path'] !== '') return {}
  const line = typeof d['line'] === 'number' ? d['line'] : null
  const commitOid = byteFieldToHex(d, 'commitOid') || null
  return line === null && commitOid === null ? {} : { bareAnchor: { line, commitOid } }
}

/**
 * Each members-only review whose author made its text public, shown with that text (DESIGN §4.6):
 * the public comment attached to it (`reviewTextCarriers`) replaces its text, or its placeholder
 * for a reader who cannot open it, and is not shown again on its own. `shown`: the reviews this
 * reader reads; `counted`: those plus the members-only ones it counts but cannot open.
 */
export function withReviewTexts(
  shown: readonly ReviewView[],
  counted: readonly ReviewView[],
  comments: readonly CommentView[],
  hidden: (commentId: string) => boolean = () => false,
): { readonly reviews: ReviewView[]; readonly comments: CommentView[]; readonly carried: ReadonlySet<string> } {
  const all = new Map<string, ReviewView>()
  for (const r of [...counted, ...shown]) all.set(r.id, r)
  const carriers = reviewTextCarriers(
    [...all.values()].map((r) => ({ id: r.id, reviewer: r.reviewer, sealed: r.audience === 'members' || r.membersOnly === true })),
    comments.filter((c) => !hidden(c.id)).map((c) => ({
      id: c.id,
      owner: c.author,
      reviewId: c.reviewId,
      replyTo: c.replyTo,
      path: c.anchor?.path ?? null,
      line: c.anchor?.line ?? c.bareAnchor?.line ?? null,
      commitOid: c.anchor?.commitOid || c.bareAnchor?.commitOid || null,
      sealed: c.audience === 'members',
      createdAt: c.createdAt,
    })),
  )
  const carried = new Set(Object.keys(carriers))
  if (carried.size === 0) return { reviews: [...shown], comments: [...comments], carried }
  const byId = new Map(comments.map((c) => [c.id, c]))
  const madePublic = (r: ReviewView): ReviewView => {
    const c = byId.get(carriers[r.id] as string)
    const { membersOnly: _m, audience: _a, long: _l, ...rest } = r
    return { ...rest, body: c?.body ?? '', ...(c?.long ? { long: c.long } : {}), madePublic: true }
  }
  const reviews = [...all.values()]
    .filter((r) => shown.some((x) => x.id === r.id) || carried.has(r.id))
    .map((r) => (carried.has(r.id) ? madePublic(r) : r))
    .sort((a, b) => compareKey({ id: a.id, createdAt: a.createdAt }, { id: b.id, createdAt: b.createdAt }))
  const used = new Set(Object.values(carriers))
  return { reviews, comments: comments.filter((c) => !used.has(c.id)), carried }
}

/** A comment's `diffHunk` when it may be shown: an imported comment on a file (QW2-010). */
function hunkOf(d: PlainDocument): string | null {
  const h = d['diffHunk']
  const imported = typeof d['imported'] === 'object' && d['imported'] !== null
  return typeof h === 'string' && h !== '' && imported && typeof d['path'] === 'string' ? h : null
}


/**
 * Read **every** comment on a target (issue/PR), oldest first.
 *
 * Paged rather than capped: `readThread` interleaves these with the event log, which is
 * itself read to completion, and a thread that silently stopped at comment 100 would show a
 * materially different conversation than any paging client — with no marker saying so.
 */
export async function readComments(
  sdk: EvoSDK,
  repo: RepoRef,
  targetId: string,
  tally: HiddenTally = new HiddenTally(),
): Promise<CommentView[]> {
  const documents = await queryAllDocuments(
    sdk,
    repoSource(repo).targetQuery(DOC.comment, {
      where: [['targetId', '==', targetId]],
      orderBy: [
        ['targetId', 'asc'],
        ['$createdAt', 'asc'],
      ],
    }),
  )
  // Through the repo's gate, per document: a private repo's comments that open with the reader's
  // keys, a public repo's plaintext ones and the members-only ones the reader's members key opens
  // (decrypted, §8). Anything else (malformed, a stranger's ciphertext, members-only without the
  // key) is counted, never shown as a blank comment.
  const { docs } = await admitAll(contentGate(sdk, repo), 'comment', documents, tally)
  return docs.map(toCommentView)
}

/** A merged timeline item: a comment or a state event. */
export type TimelineItem =
  | {
      readonly kind: 'comment'
      readonly at: number
      readonly comment: CommentView
      /**
       * It replies to a comment that is not shown: `'deleted'` when every comment was read (its
       * author deleted it), `'hidden'` when some could not be opened here (a private repo).
       */
      readonly orphaned?: 'deleted' | 'hidden'
    }
  | {
      /** A state change (`transition`): closed, reopened, merged, draft, ready. */
      readonly kind: 'transition'
      readonly at: number
      readonly transition: TransitionView
    }
  | {
      readonly kind: 'event'
      readonly at: number
      readonly event: Event
      /** An `authorEvent`: the author's own close/reopen (`forge-v2.md` §3). */
      readonly byAuthor?: boolean
    }
  | {
      readonly kind: 'review'
      readonly at: number
      readonly review: ReviewView
      /**
       * The comments submitted with the review (`groupReviewComments`: its `reviewId`, by its
       * reviewer), oldest first. They show under the review, not on their own.
       */
      readonly comments: readonly CommentView[]
      /** How many the review announced (`commentCount`, 0 when absent). */
      readonly expected: number
    }

/**
 * Something on a thread this reader cannot open, shown as DESIGN D14 says (a comment or review
 * written by a member, `asMember`): who and when, never what. A review's verdict is public and
 * counts (D15), so it is shown too.
 */
export interface MembersOnlyEntry {
  readonly item: MembersOnlyItem
  /** A members-only review's public verdict. */
  readonly verdict?: ReviewView['verdict']
}

/**
 * An issue or PR this reader cannot open (a public repo's members-only one): its row and page say
 * "#N · members-only" with what is public about it (author, time, state, how many comments),
 * never "not found" (DESIGN D14, D19).
 */
export interface MembersOnlyTarget {
  readonly placeholder: MembersOnlyItem
  readonly number: number
  readonly open: boolean
  readonly merged: boolean
  /** When its newest state change (a transition `open`/`merged` fold in) was written, if any. */
  readonly stateAt?: number
  /** Comments on it (their text is members-only too): at most a page of them, see `moreComments`. */
  readonly comments: number
  /** The comment read came back full: there may be more than `comments` ("100+ comments"). */
  readonly moreComments?: true
  /**
   * The comments this reader can read, oldest first: a thread written while its repository (made
   * public since) was private takes public replies (DESIGN §4.10, L3), which everyone reads. From
   * the same page of comments `comments` counts.
   */
  readonly timeline?: readonly TimelineItem[]
  /** Its members-only comments this reader cannot open, shown as placeholders (D14). */
  readonly membersOnly?: readonly MembersOnlyEntry[]
  /** Comments left out as unreadable, by reason (the placeholders among them included). */
  readonly hidden?: HiddenCounts
  /** What maintainers hid of `timeline` (RC2 MOD), as the thread page folds it. */
  readonly moderation?: HiddenItems
  /** What the reader rule read, for the page's bans (`useThreadModeration`). */
  readonly moderationInput?: ModerationInput
  /** The conversation is locked (RC1 R-15): consensus refuses a comment from a non-member. */
  readonly locked?: boolean
  /**
   * It was written while its repository (made public since) was private (its own `vis` is
   * `"private"`): it takes public replies from anyone (DESIGN §4.10, L3).
   */
  readonly writtenWhilePrivate?: true
}

/** Whether a thread read found a members-only issue or PR this reader cannot open. */
export function isMembersOnlyTarget(t: unknown): t is MembersOnlyTarget {
  return typeof t === 'object' && t !== null && 'placeholder' in t
}

/** The placeholders a thread shows (D14) from what its read could not open: comments, plus `reviews` this reader counts but cannot open. */
function membersOnlyEntries(tally: HiddenTally, reviews: readonly ReviewView[]): MembersOnlyEntry[] {
  const verdicts = new Map(reviews.filter((r) => r.membersOnly === true).map((r) => [r.id, r.verdict]))
  return tally.placeholders
    .filter((p) => placeholderShown(p) && (p.type === 'comment' || p.type === 'review'))
    .map((item) => (item.type === 'review' && verdicts.has(item.id) ? { item, verdict: verdicts.get(item.id) as ReviewView['verdict'] } : { item }))
    .sort((a, b) => a.item.createdAt - b.item.createdAt)
}

/** The comment sub-query's page size on a thread read: a full page may not be all of them. */
const COMMENT_PAGE = 100

/** The event sub-queries' page size on a thread read. */
const EVENT_PAGE = 100

/** What the members-only target page shows under a thread's row: its replies ({@link membersOnlyReplies}) and how it takes new ones. */
type TargetReplies = Pick<MembersOnlyTarget, 'timeline' | 'membersOnly' | 'hidden' | 'moderation' | 'moderationInput' | 'locked' | 'writtenWhilePrivate'>

/** The members-only target page of `placeholder` (a well-formed sealed issue or PR this reader cannot open). */
function membersOnlyTarget(placeholder: MembersOnlyItem, number: number, transitions: readonly TransitionView[], read: TargetRead): MembersOnlyTarget {
  const status = statusOfCode(stateCode(transitions))
  const stateAt = transitions.length > 0 ? Math.max(...transitions.map((t) => t.createdAt)) : undefined
  return { placeholder, number, open: status.open, merged: status.merged, ...(stateAt !== undefined ? { stateAt } : {}), comments: read.comments, ...(read.more ? { moreComments: true as const } : {}), ...read.replies }
}

/**
 * What {@link membersOnlyReplies} read: the thread's `comments` read, whether there may be `more`
 * of them than that (a full page not completed: nothing in it could be read, and the thread takes
 * no public reply), and the `replies` shown.
 */
interface TargetRead {
  readonly replies: TargetReplies
  readonly comments: number
  readonly more: boolean
}

/** A target's rows of `type` in full, oldest first: the continuation of a full first page of a thread read. */
function readTargetRows(sdk: EvoSDK, repo: RepoRef, type: string, id: string): Promise<PlainDocument[]> {
  return queryAllDocuments(sdk, repoSource(repo).targetQuery(type, { where: [['targetId', '==', id]], orderBy: [['targetId', 'asc'], ['$createdAt', 'asc']] }))
}

/**
 * The replies a reader who cannot open a thread still reads (DESIGN §4.10 L3, D14): its comments
 * the gate admits (public ones: plaintext), and its members-only ones as placeholders, folded as
 * the thread page folds them (long bodies, maintainers' hides; the page applies the repo's bans).
 * From the rows the thread's one composite read already holds: its first page of comments, its
 * events and the repo's members (read on their own only past a page of members, as the thread page
 * does). A thread with no comment this reader can read reads nothing more.
 */
async function membersOnlyReplies(
  sdk: EvoSDK,
  repo: RepoRef,
  gate: ContentGate,
  raw: PlainDocument,
  rows: { readonly comments: readonly PlainDocument[]; readonly events: readonly PlainDocument[]; readonly authorEvents: readonly PlainDocument[]; readonly memberships: readonly Membership[] | null },
  transitions: readonly TransitionView[],
  network: Network,
): Promise<TargetRead> {
  const byTime = (a: PlainDocument, b: PlainDocument) => num(a, '$createdAt') - num(b, '$createdAt')
  const thread = { id: str(raw, '$id'), author: str(raw, '$ownerId') }
  // Its own `vis` stamp, in the clear: no key is needed to tell an old thread (§4.10).
  const writtenWhilePrivate = repo.visibility === 'public' && str(raw, 'vis') === 'private'
  let commentDocs = rows.comments
  let tally = new HiddenTally()
  let admitted = (await admitAll(gate, 'comment', [...commentDocs].sort(byTime), tally)).docs.map(toCommentView)
  // A full first page may not be all of them: a thread with replies to show, or one that takes
  // public ones (a later page may hold what this one lacks), is read to the end, as it is when opened.
  const full = commentDocs.length >= COMMENT_PAGE
  const completing = full && (admitted.length > 0 || writtenWhilePrivate)
  if (completing) {
    commentDocs = await readTargetRows(sdk, repo, DOC.comment, thread.id)
    tally = new HiddenTally()
    admitted = (await admitAll(gate, 'comment', [...commentDocs].sort(byTime), tally)).docs.map(toCommentView)
  }
  const base: TargetReplies = {
    membersOnly: membersOnlyEntries(tally, []),
    hidden: tally.value,
    locked: isLocked(transitions),
    ...(writtenWhilePrivate ? { writtenWhilePrivate: true as const } : {}),
  }
  const read = (replies: TargetReplies): TargetRead => ({ replies, comments: commentDocs.length, more: full && !completing })
  const shownIds = [...admitted.map((c) => c.author), ...(base.membersOnly ?? []).map((e) => e.item.author)]
  if (admitted.length === 0) {
    if (shownIds.length > 0) await prefetchDpnsNames(sdk, shownIds, network).catch(() => undefined)
    return read({ ...base, timeline: [] })
  }
  // The events (and a PR's author events) fold the moderation of what is shown: complete too.
  const more = async (page: readonly PlainDocument[], type: string): Promise<readonly PlainDocument[]> => (page.length >= EVENT_PAGE ? readTargetRows(sdk, repo, type, thread.id) : page)
  const [events, authorEvents] = await Promise.all([more(rows.events, DOC.event), more(rows.authorEvents, DOC.authorEvent)])
  const log = await toLog(repo, [...events].sort(byTime), [...authorEvents].sort(byTime))
  const [comments, members] = await Promise.all([
    withLongBodies(sdk, repo, admitted),
    rows.memberships ?? readMembershipsCached(sdk, repo, network).catch(() => null),
    prefetchDpnsNames(sdk, shownIds, network).catch(() => undefined),
  ])
  const proved = hasHides(log.events) ? await hidesProved(sdk, repo).catch(() => false) : false
  const modInput = moderationInput({ events: log.events, thread, owner: repo.ownerId, members: members ?? [], proved, comments, membersUnread: members === null })
  return read({ ...base, timeline: mergeTimeline(comments, [], [], [], tally.total > 0), moderation: foldModeration(modInput), moderationInput: modInput })
}

/** Whether a members-only target's read already shows comment `id` (a reply this page posted, L-77). */
export function targetShowsComment(t: MembersOnlyTarget, id: string): boolean {
  return (t.timeline ?? []).some((x) => x.kind === 'comment' && x.comment.id === id)
}

/**
 * The members-only target `first`, re-read by `load` until it shows every reply `ids` this page
 * posted (L-77: a node a block behind answers without it), or opens as a thread. A re-read that
 * fails keeps the target just read. Bounded as {@link readUntil}.
 */
export async function readTargetUntil<T>(
  first: MembersOnlyTarget,
  load: () => Promise<T | MembersOnlyTarget | null>,
  ids: readonly string[],
  signal: { readonly aborted: boolean },
): Promise<T | MembersOnlyTarget | null> {
  if (ids.length === 0) return first
  // A read that says there are more comments than it shows (a full page it did not complete)
  // cannot show the reply: no point reading it again.
  const want = ids.map((id) => (t: T | MembersOnlyTarget) => !isMembersOnlyTarget(t) || t.moreComments === true || targetShowsComment(t, id))
  return readUntil<T | MembersOnlyTarget>(() => load().catch(() => first), want, { signal, first })
}

/** The replies of `ids` a read `t` does not show yet (none once the thread opens). */
export function repliesNotShown(t: unknown, ids: readonly string[]): string[] {
  return isMembersOnlyTarget(t) ? ids.filter((id) => !targetShowsComment(t, id)) : []
}

/** A full issue detail: the folded issue + its merged timeline. */
export interface IssueThread {
  readonly issue: IssueView
  readonly timeline: TimelineItem[]
  /** Comments (and reviews) left out as unreadable, by reason (private repos). */
  readonly hidden: HiddenCounts
  /** Members-only comments this reader cannot open, shown as placeholders (D14). */
  readonly membersOnly: readonly MembersOnlyEntry[]
  /** Maintainers' make-public entries that don't match the post they name: ignored, said once (`made-public.ts`). */
  readonly bundleAlerts?: readonly BundleAlert[]
  /** The repo's label definitions (newest per name). */
  readonly labels: readonly LabelDef[]
  /** The repo's current members (the assignee picker's choices). */
  readonly members: readonly Membership[]
  /** Private repos: the target's event values not readable here, and those not encrypted. */
  readonly eventValues: EventValueCounts
  /** Requests to bots on this issue (event kind 27), oldest first: each a timeline line. */
  readonly agentRequests?: readonly AgentRequest[]
  /**
   * Milestone and pinned (the member events, folded: kinds 17-20), and locked: the lock bit of the
   * issue's transitions (RC1 R-15; sum ≥ 16), which consensus enforces on every comment.
   */
  readonly meta: ThreadMeta
  /** Why it is closed (QW-069; `currentCloseReason`), null while open or for a plain close. */
  readonly closedAs?: ClosedAs | null
  /**
   * The canonical issues its duplicate closes name that are issues of this repo, by number (with
   * their titles; '' when unreadable): only these link. Any other `dupNumber` shows unlinked.
   */
  readonly duplicates?: ReadonlyMap<number, { readonly number: number; readonly title: string }>
  /** What maintainers hid (RC2 MOD; `hiddenItems`): collapsed rows, or the whole issue. */
  readonly moderation?: HiddenItems
  /** Its publication date (event kind 28), when members set one this reader can open (DESIGN §4.7). */
  readonly embargo?: Embargo | null
  /** What the reader rule read, for a maintainer's Hide / Unhide (`moderationBlocked`). */
  readonly moderationInput?: ModerationInput
}

/** A write the issue page made, for {@link issueWriteShows}. */
export type IssueWrite =
  | { readonly kind: 'comment'; readonly id: string }
  | { readonly kind: 'state'; readonly open: boolean }
  | { readonly kind: 'label'; readonly label: string; readonly remove: boolean }
  | { readonly kind: 'assign'; readonly who: string; readonly remove: boolean }
  | { readonly kind: 'flag'; readonly flag: 'pin' | 'lock'; readonly on: boolean }
  | { readonly kind: 'milestone'; readonly title: string | null }
  | { readonly kind: 'defineLabel'; readonly name: string; readonly apply: boolean }
  | { readonly kind: 'editIssue'; readonly title: string; readonly body: string }
  | { readonly kind: 'editComment'; readonly id: string; readonly body: string }
  | { readonly kind: 'deleteComment'; readonly id: string }
  | { readonly kind: 'hide'; readonly item: string | null; readonly hide: boolean }
  /** The author made the issue (`id` null) or their comment `id` public (DESIGN §4.6). */
  | { readonly kind: 'makePublic'; readonly id: string | null }

/**
 * Whether a read of the thread already shows `w`: the page re-reads after a write until it does,
 * so a node a block behind cannot hide the write it just made (L-77, as on the PR page).
 */
export function issueWriteShows(t: IssueThread, w: IssueWrite): boolean {
  const comment = (id: string): CommentView | undefined => {
    for (const it of t.timeline) if (it.kind === 'comment' && it.comment.id === id) return it.comment
    return undefined
  }
  const { state } = t.issue
  switch (w.kind) {
    case 'comment':
      return comment(w.id) !== undefined
    case 'state':
      return state.open === w.open
    case 'label':
      return state.labels.includes(w.label) !== w.remove
    case 'assign':
      return state.assignees.includes(w.who) !== w.remove
    case 'flag':
      return (w.flag === 'pin' ? t.meta.pinned : t.meta.locked) === w.on
    case 'milestone':
      return t.meta.milestone === w.title
    case 'defineLabel':
      return t.labels.some((l) => l.name === w.name) && (!w.apply || state.labels.includes(w.name))
    case 'editIssue':
      return t.issue.title === w.title && t.issue.body === w.body
    case 'editComment':
      return comment(w.id)?.body === w.body
    case 'deleteComment':
      return comment(w.id) === undefined
    case 'hide':
      return isHiddenByHide(t.moderation, w.item) === w.hide
    case 'makePublic':
      return w.id === null ? t.issue.audience !== 'members' : comment(w.id)?.audience !== 'members'
  }
}

/**
 * Whether a maintainer's hide (a hide event, or an inline comment's review's) covers `item` (null:
 * the thread). A writer's ban also collapses an item (the collapse readers see) but is not a hide: the
 * hide and unhide controls follow this, so an unhide is never offered, or waited for, on an item
 * only a ban collapses.
 */
export function isHiddenByHide(m: HiddenItems | undefined, item: string | null): boolean {
  if (m === undefined) return false
  const h = item === null ? m.thread : m.items[item]
  return h !== null && h !== undefined && h.via !== 'ban'
}

/** How a private repo's event values were read ({@link TargetLog}). */
export interface EventValueCounts {
  readonly hidden: number
  readonly plaintext: number
}

function eventValues(log: TargetLog): EventValueCounts {
  return { hidden: log.hiddenValues ?? 0, plaintext: log.plaintextValues ?? 0 }
}

/**
 * Load an issue (folded state) + its comment/event timeline by number, in ONE composite read
 * (`platform-parity-spec.md` §3.3): the issue by `(repoId, number)`, its comments, events and
 * author events (bound `$id → targetId`), and the repo's label definitions and members
 * (siblings); then one batched DPNS read for every name shown. A target with more than 100
 * comments or events continues with complete paged reads of that type only. The issue and
 * comments pass the repo's content gate (a private repo's decrypt with the session keys).
 * Null if not found.
 */
export async function loadIssueThread(sdk: EvoSDK, repo: RepoRef, number: number, network: Network = DEFAULT_NETWORK): Promise<IssueThread | null> {
  const t = await loadIssueOrMembersOnly(sdk, repo, number, network)
  return isMembersOnlyTarget(t) ? null : t
}

/**
 * {@link loadIssueThread}, or the {@link MembersOnlyTarget} of a public repo's members-only issue
 * this reader cannot open (the issue page shows it, never "not found").
 */
export async function loadIssueOrMembersOnly(sdk: EvoSDK, repo: RepoRef, number: number, network: Network = DEFAULT_NETWORK): Promise<IssueThread | MembersOnlyTarget | null> {
  const source = repoSource(repo)
  const page = source.repoQuery(DOC.issue, { where: [['number', '==', number]] })
  const bound = { sourceProperty: '$id', field: 'targetId' }
  const labelQuery = source.repoQuery(DOC.label, { orderBy: [['name', 'asc'], ['$createdAt', 'asc']] })
  const memberQuery = (type: string) => source.repoQuery(type, { orderBy: [['memberId', 'asc']] })
  const membersAtStart = membersGeneration()
  const res = await queryComposite(
    sdk,
    compositeOf(page, 1, [
      { documentType: DOC.comment, bind: bound, limit: COMMENT_PAGE },
      { documentType: DOC.event, dataContractId: repo.forge.community, bind: bound, limit: 100 },
      { documentType: DOC.transition, bind: bound, limit: 100 },
      siblingOf(labelQuery),
      siblingOf(memberQuery(DOC.maintainer)),
      siblingOf(memberQuery(DOC.writer)),
    ]),
  )
  const raw = res.page[0]
  if (raw === undefined) return null
  // A private repo's issue opens with the reader's session keys (the gate decrypts it); a public
  // repo's members-only one a maintainer made public opens for everyone (`made-public.ts`).
  const gate = contentGate(sdk, repo, { history: true })
  const admitted = await gate.admit('issue', raw)
  if (!admitted.ok) {
    // A public repo's members-only issue this reader cannot open: its public facts (D14, D19).
    if (admitted.placeholder === undefined) return null
    const rows = docsAt(res, 2)
    const transitions = sortTransitions(rows.length < 100 ? rows.map(transitionOf) : await readTransitions(sdk, repo, str(raw, '$id')))
    const memberships = membershipsFromDocs(docsAt(res, 4).length < 100 ? docsAt(res, 4) : null, docsAt(res, 5).length < 100 ? docsAt(res, 5) : null)
    if (memberships !== null) seedMemberships(repo, network, memberships, membersAtStart)
    const replies = await membersOnlyReplies(sdk, repo, gate, raw, { comments: docsAt(res, 0), events: docsAt(res, 1), authorEvents: [], memberships }, transitions, network)
    return membersOnlyTarget(admitted.placeholder, number, transitions, replies)
  }
  const doc = admitted.doc
  const id = str(doc, '$id')
  const docs = (i: number): PlainDocument[] => docsAt(res, i)
  // A full sub-result page may have more rows: finish that type with a complete read.
  const complete = async (i: number, type: string): Promise<PlainDocument[]> =>
    docs(i).length < 100
      ? docs(i)
      : queryAllDocuments(sdk, source.targetQuery(type, { where: [['targetId', '==', id]], orderBy: [['targetId', 'asc'], ['$createdAt', 'asc']] }))
  // `transition` is indexed by `targetId` alone (`perTarget`): its continuation cannot order by time.
  const completeTransitions = async (i: number): Promise<TransitionView[]> =>
    docs(i).length < 100 ? docs(i).map(transitionOf) : readTransitions(sdk, repo, id)
  const [commentDocs, eventDocs, transitionRows] = await Promise.all([
    complete(0, DOC.comment),
    complete(1, DOC.event),
    completeTransitions(2),
  ])
  const byTime = (a: PlainDocument, b: PlainDocument) => num(a, '$createdAt') - num(b, '$createdAt')
  // A private repo's member events are read through `readableEvents` (values opened, counted).
  const log = await toLog(repo, [...eventDocs].sort(byTime), [])
  const transitions = sortTransitions(transitionRows)

  // Members: complete when both sibling pages were short; recorded for the permission checks.
  const memberships = membershipsFromDocs(docs(4).length < 100 ? docs(4) : null, docs(5).length < 100 ? docs(5) : null)
  if (memberships !== null) seedMemberships(repo, network, memberships, membersAtStart)
  // Every name the page shows (the author, commenters, event actors, assignees, members) in one
  // batched DPNS read. Two bound DPNS lookups in the composite would walk the same index path,
  // which the node refuses when either carries a limit (verified on moutai).
  const shownIds = [
    str(doc, '$ownerId'),
    ...commentDocs.map((c) => str(c, '$ownerId')),
    ...[...log.events, ...log.authorEvents].flatMap((e) => [e.actor, ...(e.kind === 'assign' || e.kind === 'unassign' ? [e.value ?? ''] : []), e.refId ?? '']),
    ...transitions.map((t) => t.actor),
    ...(memberships ?? []).map((m) => m.identity),
  ]
  await prefetchDpnsNames(sdk, shownIds.filter((id) => id !== ''), network)

  // Private repo: only comments that open with the reader's keys (§8); the rest are counted.
  const tally = new HiddenTally()
  tally.alert(admitted.alerts)
  const admittedComments = (await admitAll(gate, 'comment', [...commentDocs].sort(byTime), tally)).docs.map(toCommentView)
  // Long bodies (forge-v2.md §6.3): each full text read beside the rest; none read nothing.
  const [issue, comments] = await Promise.all([
    withLongBody(sdk, repo, issueViewOf(doc, log, stateCode(transitions))),
    withLongBodies(sdk, repo, admittedComments),
  ])
  const labels = docs(3).length < 100 ? newestLabels(docs(3)) : await readLabels(sdk, repo)
  const issueNumber = num(doc, 'number')
  // A duplicate's canonical, for its link only: a failed read shows it unlinked, never fails the page.
  const duplicates = await readDuplicateTargets(sdk, repo, transitions.flatMap((t) => closeReasonOf(t, issueNumber)?.duplicateOf ?? [])).catch(
    () => new Map<number, { readonly number: number; readonly title: string }>(),
  )
  // RC2 MOD: the contract's proof is read only when the issue has a hide, beside the members (a
  // failed read counts the owner's and current maintainers' hides alone, the stricter rule).
  // The repo's bans are not read here: the page applies them when they land (`withBans`).
  const [members, proved] = await Promise.all([
    memberships ?? readMembershipsCached(sdk, repo, network),
    hasHides(log.events) ? hidesProved(sdk, repo).catch(() => false) : Promise.resolve(false),
  ])
  const modInput = moderationInput({ events: log.events, thread: { id, author: str(doc, '$ownerId') }, owner: repo.ownerId, members, proved, comments })
  return {
    closedAs: currentCloseReason(transitions, issueNumber),
    duplicates,
    moderation: foldModeration(modInput),
    moderationInput: modInput,
    issue,
    timeline: mergeTimeline(comments, log.events, log.authorEvents, [], tally.total > 0, transitions),
    hidden: tally.value,
    membersOnly: membersOnlyEntries(tally, []),
    ...(tally.alerts.length > 0 ? { bundleAlerts: tally.alerts } : {}),
    eventValues: eventValues(log),
    ...(log.agentRequests !== undefined ? { agentRequests: log.agentRequests } : {}),
    labels,
    members,
    embargo: embargoOfLog(repo, id, log, members),
    // The lock is a transition since RC1 (kinds 3/4); the retired lock events 21/22 are refused.
    meta: { ...foldThreadMetaV2(log.events), locked: isLocked(transitions) },
  }
}

/**
 * The issues of `repo` among `numbers` (a duplicate close's canonicals), with their titles: one
 * read per distinct number (an issue rarely names more than one). A number that holds a PR, or
 * nothing, is absent: a reader links a duplicate only to an issue of the repo.
 */
export async function readDuplicateTargets(
  sdk: EvoSDK,
  repo: RepoRef,
  numbers: readonly number[],
): Promise<Map<number, { readonly number: number; readonly title: string }>> {
  const out = new Map<number, { readonly number: number; readonly title: string }>()
  const gate = contentGate(sdk, repo)
  await Promise.all(
    [...new Set(numbers)].map(async (n) => {
      const [doc] = await queryAllDocuments(sdk, repoSource(repo).repoQuery(DOC.issue, { where: [['number', '==', n]] }))
      if (doc === undefined) return
      const admitted = await gate.admit('issue', doc)
      out.set(n, { number: n, title: admitted.ok ? titleOf(admitted.doc) : '' })
    }),
  )
  return out
}

/** Pages of the repo's issue closes an issue page reads for its duplicates' back-references. */
export const DUPLICATE_SCAN_PAGES = 2

/** How near its duplicate's own creation a mirror's duplicate close counts as the import's (ms). */
export const IMPORT_WINDOW_MS = 30 * 60_000

/** Another issue closed as a duplicate of this one: the close, and the duplicate's number and title. */
export interface DuplicateOf {
  readonly id: string
  readonly actor: string
  readonly createdAt: number
  readonly number: number
  readonly title: string
  /**
   * The close was recorded by an import, not done here: the duplicate is an imported issue its
   * signer (the close's actor) created within {@link IMPORT_WINDOW_MS} of the close. Shown as the
   * source's when that signer may mirror (QW4-006).
   */
  readonly imported: boolean
}

/**
 * The issues whose newest close marks them a duplicate of issue #`number` (QW4-024): GitHub's "bob
 * marked #2 as a duplicate of this issue" on the canonical. No index finds a close by the issue it
 * names (only the duplicate's `transition` records `dupNumber`), so this reads the repo's issue
 * closes once per write generation (`sharedIssueCloses`), and only when the proved counts (the
 * repo header's, already read) say they can fit in {@link DUPLICATE_SCAN_PAGES} pages; a larger
 * repo shows no back-references rather than walking every close. Null when not read.
 */
export async function readDuplicatesOf(sdk: EvoSDK, repo: RepoRef, number: number): Promise<DuplicateOf[] | null> {
  // Closes less reopens: a lower bound on the close documents (the page cap catches reopen cycles).
  const counts = await sharedRepoCounts(sdk, repo)
  if (counts.issuesClosed >= DUPLICATE_SCAN_PAGES * 100) return null
  const closes = await sharedIssueCloses(sdk, repo, DUPLICATE_SCAN_PAGES)
  if (closes === null) return null
  // Each issue's newest close, then those that name this issue.
  const newest = new Map<number, (typeof closes)[number]>()
  for (const c of closes) {
    const seen = newest.get(c.targetNumber)
    if (seen === undefined || compareKey(c, seen) > 0) newest.set(c.targetNumber, c)
  }
  const marking = [...newest.values()].filter((c) => c.targetNumber !== number && closeReasonOf(c, c.targetNumber)?.duplicateOf === number)
  if (marking.length === 0) return []
  const gate = contentGate(sdk, repo)
  const out = await Promise.all(
    marking.map(async (c): Promise<DuplicateOf | null> => {
      const [doc] = await queryAllDocuments(sdk, repoSource(repo).repoQuery(DOC.issue, { where: [['number', '==', c.targetNumber]] }))
      if (doc === undefined) return null
      const admitted = await gate.admit('issue', doc)
      const imported = originOf(doc) !== null && str(doc, '$ownerId') === c.actor && Math.abs(c.createdAt - num(doc, '$createdAt')) <= IMPORT_WINDOW_MS
      return { id: c.id, actor: c.actor, createdAt: c.createdAt, number: c.targetNumber, title: admitted.ok ? titleOf(admitted.doc) : '', imported }
    }),
  )
  return out.filter((d): d is DuplicateOf => d !== null).sort((a, b) => a.createdAt - b.createdAt)
}

/** The counted approvals of a PR, and what each reviewer's role is now. */
export interface PullApprovals extends Approvals {
  /** Each counted reviewer's current role (null once revoked — then they do not count). */
  readonly roles: ReadonlyMap<string, Role | null>
  /** Every reviewer's standing, counted or not, for the header (`summarizeReviews`). */
  readonly summary: ReviewSummary
  /**
   * The branch policy in force (null: none; `'unknown'`: it could not be read), and how these
   * approvals stand against it.
   */
  readonly policy: Policy | null | 'unknown'
  readonly policyStatus: PolicyStatus | null | 'unknown'
}

/** A full PR detail: the folded pull + its merged timeline. */
export interface PullThread {
  readonly pull: PullView
  readonly timeline: TimelineItem[]
  /** Every comment, for placing inline threads on the diff. */
  readonly comments: readonly CommentView[]
  /** Every readable review, oldest first (see {@link reviewsIncomplete}). */
  readonly reviews: readonly ReviewView[]
  /**
   * The PR has more reviews than a page reads ({@link REVIEW_LIST_PAGES}): {@link reviews} is one
   * page of them plus every member verdict on the head, which is all {@link approvals} counts.
   * Absent: the list is complete.
   */
  readonly reviewsIncomplete?: true
  /**
   * The review fold with thread resolution (`foldPrReviewV2` over the PR's root comments):
   * head updates, requested reviewers, resolved threads, dismissals.
   */
  readonly review: PrReviewState
  /**
   * The reviews that count on the current head (`countApprovals`). Null when the membership
   * could not be read.
   */
  readonly approvals: PullApprovals | null
  /**
   * The member approvals and change requests on the head as consensus proves them (RC1 R-16, one
   * grouped count): shown in the merge box beside the fold, never a merge gate (`approvals` is).
   * Null when it could not be read or the PR records no head.
   */
  readonly verdicts: ProvedVerdicts | null
  /** The Reviewers card (requested reviewers and everyone who reviewed); empty when members are unknown. */
  readonly reviewers: readonly ReviewerCardRow[]
  /** The repo's current members (the reviewer and assignee pickers). */
  readonly members: readonly Membership[]
  /** The repo's label definitions (newest per name). */
  readonly labels: readonly LabelDef[]
  /** Comments and reviews left out as unreadable, by reason (private repos). */
  readonly hidden: HiddenCounts
  /** Members-only comments and reviews this reader cannot open, shown as placeholders (D14). */
  readonly membersOnly: readonly MembersOnlyEntry[]
  /** Maintainers' make-public entries that don't match the post they name: ignored, said once (`made-public.ts`). */
  readonly bundleAlerts?: readonly BundleAlert[]
  /** Private repos: the PR's event values not readable here, and those not encrypted. */
  readonly eventValues: EventValueCounts
  /** The PR's CI re-run requests (event kind 26), oldest first, counted or not (`rerunCounts` judges). */
  readonly ciReruns: readonly RerunRequest[]
  /** Requests to bots on this PR (event kind 27), oldest first: each a timeline line. */
  readonly agentRequests?: readonly AgentRequest[]
  /** Its publication date (event kind 28), when members set one this reader can open (DESIGN §4.7). */
  readonly embargo?: Embargo | null
  /**
   * The conversation is locked (RC1 R-15: the PR's transition sum is 16 or more): consensus
   * refuses a comment or review from anyone who does not prove membership.
   */
  readonly locked: boolean
  /**
   * What maintainers hid (RC2 MOD; `hiddenItems`). Display only: a hidden review's verdict still
   * counts in `approvals` until it is dismissed.
   */
  readonly moderation?: HiddenItems
  /** What the reader rule read, for a maintainer's Hide / Unhide (`moderationBlocked`). */
  readonly moderationInput?: ModerationInput
  /**
   * The newest of the PR's `event` and `authorEvent` documents this read holds (#453): the open
   * page's head probe asks only for newer ones (`lib/repo/head-probe.ts`). Absent: not probed.
   */
  readonly eventMark?: EventMark
}

/**
 * Load a PR (folded state) + its timeline by number, in ONE composite read
 * (`platform-parity-spec.md` §3.3, review-parity §3.10): the patch by `(repoId, number)`; its
 * comments, events and author events (bound `$id → targetId`) and reviews (`$id → patchId`);
 * the repo's labels, members and branch policies (siblings). A type past 100 rows continues
 * with a complete paged read of that type only. The base ref's history is read by `readPull`.
 * Null if not found.
 *
 * A PR's timeline includes its `review` documents: an approve or a request for changes is a
 * paid-for record the contributor must see.
 */
export async function loadPullThread(
  sdk: EvoSDK,
  repo: RepoRef,
  number: number,
  network: Network = DEFAULT_NETWORK,
  /** A re-read after this page's own write: the base ref's history is read afresh (a delta), not the chrome's. */
  options: { readonly fresh?: boolean } = {},
): Promise<PullThread | null> {
  const t = await loadPullOrMembersOnly(sdk, repo, number, network, options)
  return isMembersOnlyTarget(t) ? null : t
}

/**
 * {@link loadPullThread}, or the {@link MembersOnlyTarget} of a public repo's members-only PR this
 * reader cannot open (the PR page shows it, never "not found").
 */
export async function loadPullOrMembersOnly(
  sdk: EvoSDK,
  repo: RepoRef,
  number: number,
  network: Network = DEFAULT_NETWORK,
  { fresh = false }: { readonly fresh?: boolean } = {},
): Promise<PullThread | MembersOnlyTarget | null> {
  const source = repoSource(repo)
  const page = source.repoQuery(DOC.patch, { where: [['number', '==', number]] })
  const toTarget = { sourceProperty: '$id', field: 'targetId' }
  const memberQuery = (type: string) => source.repoQuery(type, { orderBy: [['memberId', 'asc']] })
  const membersAtStart = membersGeneration()
  const res = await queryComposite(
    sdk,
    compositeOf(page, 1, [
      { documentType: DOC.comment, bind: toTarget, limit: COMMENT_PAGE },
      { documentType: DOC.event, dataContractId: repo.forge.community, bind: toTarget, limit: 100 },
      { documentType: DOC.authorEvent, dataContractId: repo.forge.community, bind: toTarget, limit: 100 },
      { documentType: DOC.review, bind: { sourceProperty: '$id', field: 'patchId' }, limit: 100 },
      siblingOf(source.repoQuery(DOC.label, { orderBy: [['name', 'asc'], ['$createdAt', 'asc']] })),
      siblingOf(memberQuery(DOC.maintainer)),
      siblingOf(memberQuery(DOC.writer)),
      siblingOf(source.repoQuery(DOC.policy, { orderBy: [['$createdAt', 'asc']] })),
      { documentType: DOC.transition, bind: toTarget, limit: 100 },
    ]),
  )
  const raw = res.page[0]
  if (raw === undefined) return null
  const gate = contentGate(sdk, repo)
  const admitted = await gate.admit('patch', raw)
  if (!admitted.ok) {
    // A public repo's members-only PR this reader cannot open: its public facts (D14, D19).
    if (admitted.placeholder === undefined) return null
    const rows = docsAt(res, 8)
    const transitions = sortTransitions(rows.length < 100 ? rows.map(transitionOf) : await readTransitions(sdk, repo, str(raw, '$id')))
    const memberships = membershipsFromDocs(docsAt(res, 5).length < 100 ? docsAt(res, 5) : null, docsAt(res, 6).length < 100 ? docsAt(res, 6) : null)
    if (memberships !== null) seedMemberships(repo, network, memberships, membersAtStart)
    const replies = await membersOnlyReplies(sdk, repo, gate, raw, { comments: docsAt(res, 0), events: docsAt(res, 1), authorEvents: docsAt(res, 2), memberships }, transitions, network)
    return membersOnlyTarget(admitted.placeholder, number, transitions, replies)
  }
  const doc = admitted.doc
  const id = str(doc, '$id')
  const docs = (i: number): PlainDocument[] => docsAt(res, i)
  const complete = async (i: number, type: string, field: 'targetId' | 'patchId' = 'targetId'): Promise<PlainDocument[]> =>
    docs(i).length < 100
      ? docs(i)
      : queryAllDocuments(sdk, source.targetQuery(type, { where: [[field, '==', id]], orderBy: [[field, 'asc'], ['$createdAt', 'asc']] }))
  const byTime = (a: PlainDocument, b: PlainDocument) => num(a, '$createdAt') - num(b, '$createdAt')
  const [commentDocs, eventDocs, authorEventDocs, reviewList, transitionRows] = await Promise.all([
    complete(0, DOC.comment),
    complete(1, DOC.event),
    complete(2, DOC.authorEvent),
    docs(3).length < 100 ? { docs: docs(3), complete: true } : readReviewList(sdk, source.targetQuery(DOC.review, { where: [['patchId', '==', id]], orderBy: [['patchId', 'asc'], ['$createdAt', 'asc']] }), docs(3)),
    docs(8).length < 100 ? Promise.resolve(docs(8).map(transitionOf)) : readTransitions(sdk, repo, id),
  ])
  const transitions = sortTransitions(transitionRows)
  // A private repo's member events are read through `readableEvents` (values opened, counted).
  const log = await toLog(repo, [...eventDocs].sort(byTime), [...authorEventDocs].sort(byTime))

  const memberships = membershipsFromDocs(docs(5).length < 100 ? docs(5) : null, docs(6).length < 100 ? docs(6) : null)
  if (memberships !== null) seedMemberships(repo, network, memberships, membersAtStart)
  // Every name the page shows in one batched DPNS read (best effort: a pill falls back to its id).
  const shownIds = [
    str(doc, '$ownerId'),
    ...commentDocs.map((c) => str(c, '$ownerId')),
    ...reviewList.docs.map((r) => str(r, '$ownerId')),
    ...transitions.map((t) => t.actor),
    ...[...log.events, ...log.authorEvents].flatMap((e) => [e.actor, ...(e.kind === 'assign' || e.kind === 'unassign' ? [e.value ?? ''] : []), e.refId ?? '']),
    ...(memberships ?? []).map((m) => m.identity),
  ]
  // The base ref's history and config from the repo chrome store (no request), afresh after this page's own write.
  const base = baseRefReaders(sdk, repo, fresh ? { maxAgeMs: 0 } : {})
  const [pullRead] = await Promise.all([
    readPull(sdk, repo, doc, log, base.configHistory, base.refUpdates, { transitions }),
    prefetchDpnsNames(sdk, shownIds.filter((x) => x !== ''), network).catch(() => undefined),
  ])
  // The proved verdict count needs the folded head: one grouped count, alongside what follows.
  // Display only, so a failed read shows nothing rather than failing the page.
  const verdictsRead = readProvedVerdicts(sdk, repo, id, pullRead.headOid).catch(() => null)
  // A review list cut short still holds every review the approvals count: the member verdicts on
  // the head, read on their own index (a non-member cannot add to them).
  const reviewDocs = reviewList.complete ? reviewList.docs : dedupeById([...reviewList.docs, ...(await readMemberVerdictDocs(sdk, repo, id, pullRead.headOid))])

  const tally = new HiddenTally()
  const admittedComments = (await admitAll(gate, 'comment', [...commentDocs].sort(byTime), tally)).docs.map(toCommentView)
  // D15: a members-only review this reader cannot open still counts for its plaintext verdict.
  const readReviews = await readableReviews(gate, repo.visibility, [...reviewDocs].sort(byTime), tally)
  const admittedReviews = readReviews.shown
  // Long bodies (forge-v2.md §6.3): each full text read beside the rest; none read nothing. The
  // merge box's squash message, the linked issues and a suggestion read the whole text.
  const [pull, comments, reviews] = await Promise.all([
    withLongBody(sdk, repo, pullRead),
    withLongBodies(sdk, repo, admittedComments),
    withLongBodies(sdk, repo, admittedReviews),
  ])
  const roots = new Set(comments.filter((c) => c.replyTo === null).map((c) => c.id))
  const review = foldPrReviewV2(log.events, log.authorEvents, pull.author, pull.initialHeadOid, roots)
  const labels = docs(4).length < 100 ? newestLabels(docs(4)) : await readLabels(sdk, repo)
  const policyDocs = docs(7).length < 100 ? docs(7) : null
  const policy: Promise<Policy | null> = policyDocs === null ? readPolicy(sdk, repo) : Promise.resolve(policyFromDocs(policyDocs))
  const members = memberships ?? (await readMembershipsCached(sdk, repo, network).catch(() => null))
  const proved = hasHides(log.events) ? hidesProved(sdk, repo).catch(() => false) : Promise.resolve(false)
  // The fold counts what the reader can read, with long bodies, plus the members-only verdicts it cannot.
  const readable = new Map(reviews.map((r) => [r.id, r]))
  const countedReviews = readReviews.counted.map((r) => readable.get(r.id) ?? r)
  const [approvals, verdicts, hidesAreProved] = await Promise.all([readApprovals(members, policy, countedReviews, review, pull.author), verdictsRead, proved])
  // The repo's bans are not read here: the page applies them when they land (`withBans`), so
  // nothing on it, the diff included, waits on that read.
  const modInput = moderationInput({ events: log.events, thread: { id, author: pull.author }, owner: repo.ownerId, members: members ?? [], proved: hidesAreProved, comments, reviews, membersUnread: members === null })
  const moderation = foldModeration(modInput)
  // A members-only review whose author made its text public shows that text, for everyone (§4.6),
  // unless a maintainer hid the comment carrying it.
  const shown = withReviewTexts(reviews, readReviews.counted, comments, (c) => moderation.items[c] !== undefined)
  return {
    moderation,
    moderationInput: modInput,
    pull,
    timeline: mergeTimeline(shown.comments, log.events, log.authorEvents, shown.reviews, tally.total > 0, transitions),
    comments: shown.comments,
    reviews: shown.reviews,
    ...(reviewList.complete ? {} : { reviewsIncomplete: true as const }),
    review,
    approvals: approvals?.approvals ?? null,
    verdicts,
    reviewers: approvals?.reviewers ?? [],
    members: members ?? [],
    labels,
    // a review shown with its made-public text is not hidden any more
    hidden: { ...tally.value, membersOnly: Math.max(0, tally.value.membersOnly - readReviews.counted.filter((r) => r.membersOnly === true && shown.carried.has(r.id)).length) },
    membersOnly: membersOnlyEntries(tally, readReviews.counted).filter((e) => !shown.carried.has(e.item.id)),
    ...(tally.alerts.length > 0 ? { bundleAlerts: tally.alerts } : {}),
    eventValues: eventValues(log),
    ciReruns: log.ciReruns ?? [],
    ...(log.agentRequests !== undefined ? { agentRequests: log.agentRequests } : {}),
    // unknown (not "none") when the members could not be read: the panel then offers nothing
    ...(members === null ? {} : { embargo: embargoOfLog(repo, id, log, members) }),
    locked: isLocked(transitions),
    // Every document read, the ones this reader cannot open too: the probe skips what it has seen.
    eventMark: eventMarkOf([...eventDocs, ...authorEventDocs]),
  }
}

/** Pages of a PR's reviews the page reads for its list: reviews are un-gated, so anyone can pad them. */
export const REVIEW_LIST_PAGES = 20

/**
 * A PR's reviews for its list, oldest first, at most {@link REVIEW_LIST_PAGES} pages: when there
 * are more, `complete` is false and only `first` (the composite's page) is kept. The approvals
 * never rest on this read alone (`readMemberVerdictDocs`).
 */
async function readReviewList(sdk: EvoSDK, query: DocumentQuery, first: PlainDocument[]): Promise<{ docs: PlainDocument[]; complete: boolean }> {
  try {
    return { docs: await queryAllDocuments(sdk, query, { maxPages: REVIEW_LIST_PAGES }), complete: true }
  } catch (e) {
    if (!(e instanceof IncompleteReadError)) throw e
    return { docs: first, complete: false }
  }
}

/** Target `id`'s embargo from its log's counted records (the owner, maintainers and role-1 writers count). */
function embargoOfLog(repo: RepoRef, id: string, log: TargetLog, members: readonly Membership[]): Embargo | null {
  const records = log.embargoRecords ?? []
  if (records.length === 0) return null
  const oracle = new RoleOracle(members)
  return embargoOf(id, records.filter((r) => embargoCounts(r, repo.ownerId, oracle)))
}

/** The review inputs of the approval fold. */
function asReviews(reviews: readonly ReviewView[]): Review[] {
  return reviews.map((r) => ({ id: r.id, reviewer: r.reviewer, verdict: r.verdictCode, commitOid: r.commitOid, createdAt: r.createdAt }))
}

/** A PR's counted approvals and Reviewers card, or null when the membership could not be read. */
async function readApprovals(
  members: readonly Membership[] | null,
  policyRead: Promise<Policy | null>,
  reviews: readonly ReviewView[],
  review: PrReviewState,
  author: string,
): Promise<{ approvals: PullApprovals; reviewers: ReviewerCardRow[] } | null> {
  if (members === null) return null
  // A policy that cannot be read is "unknown" (the merge gate then fails closed), never a
  // reason to drop the approvals the page can still show.
  const policy = await policyRead.catch((): 'unknown' => 'unknown')
  const oracle = new RoleOracle([...members])
  const input = asReviews(reviews)
  const headOid = review.head
  const dismissed = new Set(review.dismissedReviews.map((d) => d.reviewId))
  const counted = countApprovals(input, oracle, headOid, dismissed, author)
  const counters = [...counted.approvers, ...counted.changesRequested]
  return {
    approvals: {
      ...counted,
      roles: new Map(counters.map((who) => [who, oracle.currentRole(who)])),
      summary: summarizeReviews(input, oracle, headOid, author, dismissed),
      policy,
      policyStatus: policy === null || policy === 'unknown' ? policy : meetsPolicy(counted, oracle, policy),
    },
    reviewers: reviewerRows(input, review.requestedReviewers, review.dismissedReviews, counted, oracle, headOid, author),
  }
}

/** "New commits since your review" for `viewer` on a loaded PR. */
export function pullSinceYourReview(thread: Pick<PullThread, 'reviews' | 'review'>, viewer: string | null): SinceYourReview | null {
  return sinceYourReview(asReviews(thread.reviews), thread.review.head, thread.review.headUpdates, viewer)
}

/** Read comments + events for a target and merge them into one chronological timeline. */
export async function readThread(sdk: EvoSDK, repo: RepoRef, targetId: string): Promise<TimelineItem[]> {
  const [comments, log, transitions] = await Promise.all([
    readComments(sdk, repo, targetId),
    readTargetLog(sdk, repo, targetId),
    readTransitions(sdk, repo, targetId),
  ])
  return mergeTimeline(comments, log.events, log.authorEvents, [], false, transitions)
}

/**
 * Interleave a thread's parts by `($createdAt, $id)`. A review's own comments
 * (`groupReviewComments`) are nested under it; every other comment stands alone.
 */
export function mergeTimeline(
  comments: readonly CommentView[],
  events: readonly Event[],
  authorEvents: readonly Event[],
  reviews: readonly ReviewView[],
  /** Some comments could not be opened by this reader (private repo): a missing parent may be one. */
  someHidden = false,
  transitions: readonly TransitionView[] = [],
): TimelineItem[] {
  const eventItem = (e: Event, byAuthor: boolean) => ({
    kind: 'event' as const,
    at: e.createdAt,
    id: e.id ?? '',
    event: e,
    ...(byAuthor ? { byAuthor } : {}),
  })
  const byId = new Map(comments.map((c) => [c.id, c]))
  const asReviewComments = comments.map((c) => ({ id: c.id, owner: c.author, reviewId: c.reviewId, createdAt: c.createdAt }))
  const grouped = new Set<string>()
  const reviewItems = reviews.map((r) => {
    const group = groupReviewComments(r.id, r.reviewer, r.commentCount, asReviewComments)
    for (const id of group.comments) grouped.add(id)
    return { kind: 'review' as const, at: r.createdAt, id: r.id, review: r, comments: group.comments.flatMap((id) => byId.get(id) ?? []), expected: group.expected }
  })
  const items: (TimelineItem & { readonly id: string })[] = [
    ...comments
      .filter((c) => !grouped.has(c.id))
      .map((c) => ({ kind: 'comment' as const, at: c.createdAt, id: c.id, comment: c, ...(c.replyTo !== null && !byId.has(c.replyTo) ? { orphaned: someHidden ? ('hidden' as const) : ('deleted' as const) } : {}) })),
    ...events.map((e) => eventItem(e, false)),
    ...authorEvents.map((e) => eventItem(e, true)),
    ...transitions.map((t) => ({ kind: 'transition' as const, at: t.createdAt, id: t.id, transition: t })),
    ...reviewItems,
  ]
  items.sort((a, b) => compareKey({ id: a.id, createdAt: a.at }, { id: b.id, createdAt: b.at }))
  return items
}
