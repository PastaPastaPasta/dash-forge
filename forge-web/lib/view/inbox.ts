/**
 * The local notifications inbox (`ux-dx-spec.md` §5.10). Computed in this browser from the
 * chain; nothing is sent anywhere, and there is no email, push or cross-device sync.
 *
 * **Subscriptions** (recomputed every {@link SUBS_TTL_MS}): repos I own or belong to (`repo` by
 * `$ownerId`, `maintainer`/`writer` by `memberId`), repos I starred (opt-in, `star.byOwner`),
 * and the issues and PRs I opened (`issue`/`patch` `author`), commented on (`comment.author`
 * → `targetId`), was assigned to or asked to review (`event.addressee` and `authorEvent.addressee`,
 * QW2-009: a PR author who is not a member asks with an `authorEvent`), reviewed (RC2 S3
 * `review.author`, where the registered forge-collab has it), and those this browser saw me
 * review or be mentioned in (`./participation`: a mention has no index, nor a review without S3).
 * Both sets are capped ({@link MAX_REPOS}, {@link MAX_THREADS}), newest first.
 *
 * **Reasons** (QW2-056): each item says why it reached me when that is more than following the
 * thread (assigned me, requested my review, mentioned me), and each thread why I follow it, so
 * the inbox filters by Assigned, Participating, Mentioned and Review requested, as GitHub's.
 *
 * **Feeds**, one proof-checked query each, `$createdAt > cursor` ascending, {@link PAGE} rows:
 *   - my repos: new issues and PRs (`issue`/`patch` `created`), pushes (opt-in, the reflogs);
 *   - repos holding my threads: what happened on those threads (`event` `feed`: labels, assignees)
 *     and their state changes (`transition` `feed`); where I was asked for a review, the PR
 *     author's own requests too (`authorEvent` `feed`: a non-member author's review request);
 *   - each thread: comments (`comment.target`); each PR I opened: reviews (`review.patch`), or,
 *     where the registered forge-collab has the RC2 S2 `review.toAuthor` index, one feed of the
 *     reviews on every PR I opened (`patchId.$ownerId`), past the thread cap too;
 *   - each public repo I belong to: its maintainers' make-public bundles (`packManifest` kind 7),
 *     an item for each that made my posts public (`./inbox-made-public`, mixed-visibility §4.6);
 *   - each public repo I belong to (not as its owner), checked once: whether it was made public,
 *     and when (`./inbox-repo-public`, mixed-visibility §4.10), "made this repo public".
 * A poll reads the priority feeds ({@link splitPriority}: new issues and PRs in my busiest repos,
 * the reviews on my PRs, the pull request on screen) every time, and the rest round-robin ({@link planRound}), so a big watch
 * list is spread over several minutes instead of bursting DAPI; Check now reads them all. My own
 * documents never become items.
 *
 * State (items, per-feed cursors, subscriptions, prefs) lives in the IndexedDB `inbox` store,
 * keyed `<network>:<identity>:…`, so two identities on one device never mix.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { z } from 'zod'

import { PACK_KIND, type Network } from '../constants'
import type { ForgeIds } from '../deployments'
import { idbBatch, idbDelete, idbEntries, idbGet, idbPut, idbUpdate } from '../idb'
import { DOC, EVENT_KIND_BY_INT } from '../repo/contract'
import { contractHasIndex, contractHasProperty } from '../repo/contract-shape'
import type { Event } from '../rules'
import { hiddenItems } from '../rules/moderation'
import { ROLE_LABEL } from '../rules/roles'
import type { Role } from '../rules/v2'
import { EVENT_AS_MAINTAINER } from '../repo/moderation-fold'
import { contractOf } from '../repo/source'
import { isLegalRefName, refNameHashMatches } from '../rules/oid'
import { base64ToHex, queryDocumentsWithProof, type DocumentQuery, type PlainDocument } from '../sdk'
import { listReposByOwner } from './discovery'
import { plural } from './format'
import { madePublicItems } from './inbox-made-public'
import { repoPublicItems, type RepoPublicVerdict } from './inbox-repo-public'
import { listParticipation, noteParticipation } from './participation'
import {
  baseDoc,
  eventDoc,
  ident,
  int,
  listAddressedTargets,
  listMyCommentTargets,
  listMyReviewTargets,
  listMyTargets,
  listStarredRepoIds,
  listWatchedRepoIds,
  mentions,
  parseDocs,
  readReposByIds,
  readTargetsByIds,
  repoLite,
  targetDoc,
  isPrivateThreadTitle,
  privateThreadTitle,
  titleOf,
  type RepoLite,
  type TargetRow,
} from './mine'

export function inboxEmpty(hasService: boolean): string {
  return hasService
    ? 'This browser checks Dash Platform for activity. For email or push, go to Settings → Notifications.'
    : 'This browser checks Dash Platform for activity while a Forge tab is open.'
}

/** Poll interval while a tab is open and visible. */
export const POLL_MS = 60_000

/**
 * A page load's first poll waits this long, so the page's own reads have the DAPI nodes (and the
 * request budget) to themselves: a poll reads ~50 documents. The bell shows the stored items at once.
 */
export const FIRST_POLL_DELAY_MS = 6_000

const LAST_POLL_KEY = 'forge.inbox.lastPoll.v1:'

/** When this browser last finished a poll for `me`, across page loads (null: never, or no storage). */
export function readLastPoll(network: Network, me: string): number | null {
  try {
    const at = Number(localStorage.getItem(LAST_POLL_KEY + prefix(network, me)))
    return Number.isFinite(at) && at > 0 ? at : null
  } catch {
    return null
  }
}

/** How many times `me`'s inbox was cleared this session: a poll started before a clear writes nothing after it. */
export function inboxClears(network: Network, me: string): number {
  return clears.get(prefix(network, me)) ?? 0
}

export function writeLastPoll(network: Network, me: string, at: number, clearsAtStart?: number): void {
  if (clearsAtStart !== undefined && inboxClears(network, me) !== clearsAtStart) return
  try {
    localStorage.setItem(LAST_POLL_KEY + prefix(network, me), String(at))
  } catch {
    // No storage: the next page load polls after the first delay.
  }
}

/**
 * How long a page load waits before its first poll: at least {@link FIRST_POLL_DELAY_MS}, and the
 * rest of {@link POLL_MS} after the last poll, never more (a clock set back).
 */
export function firstPollDelay(lastPoll: number | null, now: number): number {
  return Math.min(POLL_MS, Math.max(FIRST_POLL_DELAY_MS, lastPoll === null ? 0 : lastPoll + POLL_MS - now))
}

/**
 * Whether `pathname`, under the base path `base` (`runtimeBasePath`), is the notifications page,
 * where the inbox and the organizations are read at once.
 */
export function isInboxPage(pathname: string, base = ''): boolean {
  return pathname.startsWith(base) && pathname.slice(base.length).replace(/\/+$/, '') === '/notifications'
}

/**
 * What the Notifications page says about reach (FEAT-05): the inbox is computed by an open Forge
 * tab, so a reviewer who closes it hears nothing. `hasService`: this build names a notification
 * service (`NEXT_PUBLIC_NOTIFY_URL`), which adds email and push from Settings.
 */
export function inboxReachNote(hasService: boolean): string {
  const lead = hasService ? 'With no Forge tab open, only email and push reach you.' : 'Notifications only arrive while a Forge tab is open.'
  return `${lead} Each browser keeps its own read state.`
}
/** How long a computed subscription set is reused. */
export const SUBS_TTL_MS = 15 * 60_000
export const MAX_REPOS = 20
export const MAX_THREADS = 30
/** Feeds read per poll, the priority ones included, when the rotation keeps {@link MIN_ROTATION}. */
export const ROUND_BUDGET = 12
/**
 * Repos whose new issues and PRs are read every poll ({@link splitPriority}): with the S2 feed, 9
 * priority feeds at most and {@link PRIORITY_THREADS} threads' comments, so a poll reads 19 at most, each one indexed query whose page
 * is empty when nothing happened. A pull request on screen adds its own (four, or five).
 */
export const PRIORITY_REPOS = 4
/**
 * Followed threads whose comments are read every poll too ({@link splitPriority}): the ones something
 * happened in last, within {@link ACTIVE_THREAD_MS}. An answer to a fresh question then arrives with
 * the close that followed it, not minutes later.
 */
export const PRIORITY_THREADS = 3
export const ACTIVE_THREAD_MS = 48 * 60 * 60_000
/** Rotating feeds read per poll at least, however many priority ones there are. */
export const MIN_ROTATION = 7
/** Rotating feeds one Check now reads at most, one by one (a capped watch list holds a couple of hundred). */
export const FULL_CHECK_MAX = 64
/** Rows per feed query. */
export const PAGE = 20
/**
 * Backfill queries per poll at most (L-17): a thread newly watched in a repo whose state feed
 * already read past its events costs one query per state feed, once. More wait for the next poll.
 */
export const BACKFILL_BUDGET = 4
/** On first sight a feed reaches back this far, so a new inbox is not empty for no reason. */
export const BACKFILL_MS = 7 * 24 * 60 * 60_000
/** Items kept; the oldest read ones go first. */
export const MAX_ITEMS = 300

export type RepoReason = 'owner' | 'maintainer' | 'writer' | 'triage' | 'reader' | 'bot' | 'watched' | 'starred'

export interface RepoSub {
  readonly repo: RepoLite
  readonly reason: RepoReason
}

/** A role someone gave me in their repo. */
export interface AccessGrant {
  readonly repo: RepoLite
  readonly role: Role
  readonly at: number
  readonly by: string
}

/** A repo's "gave you access" thread key ({@link threadKey}). */
export function accessThreadKey(repoId: string): string {
  return `${repoId}:access`
}

/**
 * "@owner gave you Write access" for each grant of `subs` that made me a member, or changed my role,
 * within the last {@link BACKFILL_MS} and was not said yet (`said`: by repo id, the time of the last
 * one). Nothing on chain addresses an invitee, so this is how they learn they were added. Stored as
 * a kind earlier builds draw (a row about the repo, leading to its home): they share the store.
 */
export function accessItems(subs: Subscriptions, me: string, said: Readonly<Record<string, number>>, now: number): InboxItem[] {
  return (subs.grants ?? []).flatMap(({ repo, role, at, by }) => {
    if (by === me || at < now - BACKFILL_MS || (said[repo.id] ?? 0) >= at) return []
    const what = role === 'bot' ? 'added you as a bot' : `gave you ${ROLE_LABEL[role]} access`
    return [{ id: `access:${repo.id}:${at}`, kind: 'repoPublic' as const, access: true as const, repo, what, actor: by, at, read: false }]
  })
}

/**
 * Why I follow a thread: I opened it, commented, was assigned, was asked to review, reviewed, or
 * was mentioned; or (`watching`, never stored) it is a recent thread in a repo I belong to
 * ({@link withRepoThreads}).
 */
export type ThreadReason = 'author' | 'commented' | 'assigned' | 'review-requested' | 'reviewed' | 'mentioned' | 'watching'

export interface ThreadSub {
  readonly id: string
  readonly kind: 'issue' | 'pull'
  readonly number: number
  readonly title: string
  readonly repo: RepoLite
  /** The strongest reason (author, commented, assigned, review requested, reviewed, mentioned). */
  readonly reason: ThreadReason
  /** Every reason I follow it (an earlier build stored only `reason`). */
  readonly reasons?: readonly ThreadReason[]
  /** When I joined the thread (the earliest reason): activity before it is not news to me. */
  readonly since: number
  /** My newest comment there, once I made one (an earlier build stored none). */
  readonly activeAt?: number
  /** The PR's author, not a member, asked me for a review (an `authorEvent`): its author events are read. */
  readonly viaAuthor?: boolean
  /** Its writer (an earlier build stored none): whose thread a hide is about. */
  readonly author?: string
}

/** Whether I follow `t` for any of `rs` (a thread an earlier build stored has only `reason`). */
function has(t: ThreadSub, ...rs: ThreadReason[]): boolean {
  return (t.reasons ?? [t.reason]).some((r) => rs.includes(r))
}

/**
 * The RC2 review indexes the registered forge-collab has (`build.py` flags `review_to_author`
 * S2 and `review_author` S3, kept or dropped by the fee probe): each is queried only where it
 * exists, and the inbox falls back to its per-thread reads without it.
 */
export interface ReviewIndexes {
  /** S2 `toAuthor` (`patchId.$ownerId`, `$createdAt`): the reviews on my PRs, one feed. */
  readonly toAuthor: boolean
  /** S3 `author` (`$ownerId`, `$createdAt`): the reviews I wrote, on any device. */
  readonly author: boolean
}

export const NO_REVIEW_INDEXES: ReviewIndexes = { toAuthor: false, author: false }

export interface Subscriptions {
  readonly at: number
  readonly repos: RepoSub[]
  readonly threads: ThreadSub[]
  /** The roles I was given lately, whatever the caps left out (an earlier build stored none). */
  readonly grants?: readonly AccessGrant[]
  /** How many were left out by the caps. */
  readonly droppedRepos: number
  readonly droppedThreads: number
  /**
   * Sources that could not be read (or only partly), in words, e.g. "comments you wrote".
   * What they would have added is not watched this time; the next recompute retries.
   */
  readonly incomplete?: readonly string[]
  /** The review indexes the subscriptions were computed with (absent: an earlier build, neither). */
  readonly reviewIndexes?: ReviewIndexes
  /** The forge-collab id they were computed against: another deployment's are recomputed. */
  readonly collab?: string
}

export interface InboxPrefs {
  /** Watch starred repos too (new issues and PRs; pushes when `pushes` is on). */
  readonly stars: boolean
  /** Report pushes to the repos I watch. */
  readonly pushes: boolean
}

export const DEFAULT_PREFS: InboxPrefs = { stars: false, pushes: false }

export type ItemKind = 'issue' | 'pull' | 'comment' | 'state' | 'review' | 'push' | 'madePublic' | 'repoPublic'

/**
 * Why an item reached me beyond following its thread or repo (QW2-056); `author`: a review on a
 * PR I opened that the S2 feed found past the thread cap (it has no subscription to say so).
 */
export type ItemReason = 'assign' | 'review_requested' | 'mention' | 'author'

/** One notification. `id` is the document it came from, so a re-read never duplicates it. */
export interface InboxItem {
  readonly id: string
  readonly kind: ItemKind
  readonly repo: RepoLite
  /** The issue or PR it is about (absent for pushes). */
  readonly target?: { readonly kind: 'issue' | 'pull'; readonly number: number; readonly title: string }
  /** What happened, in a few words ("closed", "approved", "pushed to main"). */
  readonly what: string
  readonly actor: string
  readonly at: number
  readonly read: boolean
  /** Why it reached me, when more than following (an earlier build stored none). */
  readonly reason?: ItemReason
  /** A `repoPublic` item that says I was given access to the repo instead ({@link accessItems}). */
  readonly access?: true
  /** A `repoPublic` item that says `actor` is ready to join a repo I own instead (`./inbox-members`). */
  readonly joins?: true
}

// ---------------------------------------------------------------------------
// Feeds (pure)
// ---------------------------------------------------------------------------

export type Feed =
  | { readonly kind: 'new'; readonly type: 'issue' | 'patch'; readonly repo: RepoLite }
  | { readonly kind: 'push'; readonly type: 'refUpdate' | 'protectedRefUpdate'; readonly repo: RepoLite }
  | { readonly kind: 'state'; readonly type: 'event' | 'authorEvent' | 'transition'; readonly repo: RepoLite; readonly threads: readonly ThreadSub[] }
  | { readonly kind: 'comments'; readonly thread: ThreadSub }
  | { readonly kind: 'reviews'; readonly thread: ThreadSub }
  /** The reviews on every PR `owner` opened (S2 `toAuthor`); `threads` name the PRs already known. */
  | { readonly kind: 'myReviews'; readonly owner: string; readonly threads: readonly ThreadSub[] }
  /** A public repo I belong to: its make-public bundles, for the ones that made my posts public. */
  | { readonly kind: 'madePublic'; readonly repo: RepoLite }
  /** A public repo I belong to, not checked yet: whether it was made public ({@link repoPublicItems}). */
  | { readonly kind: 'repoPublic'; readonly repo: RepoLite }

/** A feed's stable cursor key. */
export function feedKey(f: Feed): string {
  switch (f.kind) {
    case 'new':
    case 'push':
    case 'state':
      return `${f.kind}:${f.type}:${f.repo.id}`
    case 'madePublic':
      return `madePublic:${f.repo.id}`
    case 'repoPublic':
      return `repoPublic:${f.repo.id}`
    case 'comments':
    case 'reviews':
      return `${f.kind}:${f.thread.id}`
    case 'myReviews':
      return 'myReviews'
  }
}

/** The roles whose repos are checked for having been made public: every member's but the owner's (who made it so) and a bot's. */
const REPO_PUBLIC_REASONS: ReadonlySet<RepoReason> = new Set<RepoReason>(['maintainer', 'writer', 'triage', 'reader'])

/**
 * Every feed a subscription set implies, threads first (they are the most personal). Each
 * followed PR's reviews are its own feed, but the reviews on my PRs (`me`) are one feed where
 * forge-collab has S2 `toAuthor`.
 * `hideWatch`: the watched repos whose events are read for hides only ({@link hideWatchRepos}).
 * `repoPublicChecked`: the repos already checked for having been made public (never again).
 */
export function planFeeds(
  subs: Subscriptions,
  prefs: InboxPrefs,
  me?: string,
  hideWatch: ReadonlySet<string> = new Set(),
  repoPublicChecked: ReadonlySet<string> = new Set(),
): Feed[] {
  const feeds: Feed[] = []
  const reviewsOnMine = subs.reviewIndexes?.toAuthor === true && me !== undefined
  for (const t of subs.threads) {
    feeds.push({ kind: 'comments', thread: t })
    // Every followed PR's reviews, as its comments: a review that mentions me on a PR I watch or
    // took part in reaches me. The S2 feed already reads those on the PRs I opened.
    if (t.kind === 'pull' && !(reviewsOnMine && has(t, 'author'))) feeds.push({ kind: 'reviews', thread: t })
  }
  if (reviewsOnMine) feeds.push({ kind: 'myReviews', owner: me, threads: subs.threads.filter((t) => t.kind === 'pull') })
  const threadsByRepo = new Map<string, ThreadSub[]>()
  for (const t of subs.threads) threadsByRepo.set(t.repo.id, [...(threadsByRepo.get(t.repo.id) ?? []), t])
  for (const [, threads] of threadsByRepo) {
    const repo = threads[0]!.repo
    feeds.push({ kind: 'state', type: 'event', repo, threads }, { kind: 'state', type: 'transition', repo, threads })
    // A PR author who is not a member asks for a review with an `authorEvent`. Of its kinds only
    // a review request naming me is news ({@link stateWhat}), and the addressee index has already
    // marked the PRs such a request reached: read the feed for those threads only.
    const asked = threads.filter((t) => t.viaAuthor === true && t.kind === 'pull')
    if (asked.length > 0) feeds.push({ kind: 'state', type: 'authorEvent', repo, threads: asked })
  }
  for (const { repo, reason } of subs.repos) {
    if (reason === 'starred' && !prefs.stars) continue
    feeds.push({ kind: 'new', type: 'issue', repo }, { kind: 'new', type: 'patch', repo })
    // A repo whose new issues or PRs are in the inbox, with no thread followed there: its events
    // are read for hides alone ({@link visibleItems}), so a hidden spam issue leaves the inbox.
    if (hideWatch.has(repo.id) && !threadsByRepo.has(repo.id)) feeds.push({ kind: 'state', type: 'event', repo, threads: [] })
    // A repo I belong to with no thread followed there: its state changes are read for my own
    // alone, so a PR I merged or an issue I closed reads as seen ({@link ownReadMarks}).
    if (reason !== 'starred' && reason !== 'watched' && !threadsByRepo.has(repo.id)) feeds.push({ kind: 'state', type: 'transition', repo, threads: [] })
    if (prefs.pushes) feeds.push({ kind: 'push', type: 'refUpdate', repo }, { kind: 'push', type: 'protectedRefUpdate', repo })
    // Only a member writes members-only posts there, so only a member's posts are made public.
    if (!repo.private && reason !== 'starred' && reason !== 'watched') feeds.push({ kind: 'madePublic', repo })
    // A member's repo made public since: told once (mixed-visibility §4.10 step 6).
    if (!repo.private && REPO_PUBLIC_REASONS.has(reason) && !repoPublicChecked.has(repo.id)) feeds.push({ kind: 'repoPublic', repo })
  }
  return feeds
}

/** The repo roles whose new issues and PRs may be priority feeds: mine, or one I belong to. */
const PRIORITY_REASONS: ReadonlySet<RepoReason> = new Set<RepoReason>(['owner', 'maintainer', 'writer', 'triage', 'reader', 'bot'])

/**
 * `feeds` split into those read every poll (`first`) and those read in turn (`rest`): the new
 * issues and PRs of the {@link PRIORITY_REPOS} repos I own or belong to whose newest issue or PR in
 * `items` is newest (owned ones first on a tie), the reviews on my PRs (S2), the comments of the
 * {@link PRIORITY_THREADS} threads active last (when `now` is given), and what can happen in the thread on screen (`open`, a {@link threadKeyOf} key). Both keep `feeds`' order;
 * `of`: how many repos with new-item feeds could have been picked.
 */
export function splitPriority(feeds: readonly Feed[], subs: Subscriptions, items: readonly InboxItem[], open: string | null = null, now?: number): { first: Feed[]; rest: Feed[]; of: number } {
  const latest = new Map<string, number>()
  const active = now === undefined ? new Set<string>() : activeThreads(feeds, items, now)
  for (const i of items) if (i.kind === 'issue' || i.kind === 'pull') latest.set(i.repo.id, Math.max(latest.get(i.repo.id) ?? 0, i.at))
  const planned = new Set(feeds.flatMap((f) => (f.kind === 'new' ? [f.repo.id] : [])))
  const eligible = subs.repos.filter((r) => PRIORITY_REASONS.has(r.reason) && planned.has(r.repo.id))
  const repos = new Set(
    eligible
      .map((r, i) => ({ id: r.repo.id, at: latest.get(r.repo.id) ?? 0, i }))
      .sort((a, b) => b.at - a.at || a.i - b.i)
      .slice(0, PRIORITY_REPOS)
      .map((r) => r.id),
  )
  const first: Feed[] = []
  const rest: Feed[] = []
  const isOpen = (t: ThreadSub): boolean => open !== null && threadKeyOf(t.repo.id, t.kind, t.number) === open
  const ofOpen = (f: Feed): boolean => (f.kind === 'comments' || f.kind === 'reviews' ? isOpen(f.thread) : f.kind === 'state' && f.threads.some(isOpen))
  for (const f of feeds) (f.kind === 'myReviews' || (f.kind === 'new' && repos.has(f.repo.id)) || (f.kind === 'comments' && active.has(f.thread.id)) || ofOpen(f) ? first : rest).push(f)
  return { first, rest, of: eligible.length }
}

function activeThreads(feeds: readonly Feed[], items: readonly InboxItem[], now: number): Set<string> {
  const lastAt = new Map<string, number>()
  for (const i of items) if (i.target) lastAt.set(threadKey(i), Math.max(lastAt.get(threadKey(i)) ?? 0, i.at))
  return new Set(
    feeds
      .flatMap((f) => (f.kind === 'comments' ? [{ id: f.thread.id, at: Math.max(f.thread.since, f.thread.activeAt ?? 0, lastAt.get(threadKeyOf(f.thread.repo.id, f.thread.kind, f.thread.number)) ?? 0) }] : []))
      .filter((t) => t.at >= now - ACTIVE_THREAD_MS)
      .sort((a, b) => b.at - a.at)
      .slice(0, PRIORITY_THREADS)
      .map((t) => t.id),
  )
}

/** How many rotating feeds a regular poll reads beside `priority` priority ones. */
export function rotationBudget(priority: number): number {
  return Math.max(ROUND_BUDGET - priority, MIN_ROTATION)
}

/**
 * This poll's feeds: every priority one, then the rotation's share from `offset` (all of it, up to
 * {@link FULL_CHECK_MAX}, when `full`: Check now). `all`: the rotation was wholly read; `polls`: how
 * many regular polls read the whole rotation.
 */
export function planRound<T>(first: readonly T[], rest: readonly T[], offset: number, full = false): { round: T[]; next: number; all: boolean; polls: number } {
  const budget = rotationBudget(first.length)
  const { round, next } = pickRound(rest, offset, full ? Math.max(FULL_CHECK_MAX, budget) : budget)
  return { round: [...first, ...round], next, all: round.length === rest.length, polls: Math.max(1, Math.ceil(rest.length / budget)) }
}

/** This round's feeds: `budget` of them from `offset`, wrapping; and the next offset. */
export function pickRound<T>(feeds: readonly T[], offset: number, budget = ROUND_BUDGET): { round: T[]; next: number } {
  if (feeds.length <= budget) return { round: [...feeds], next: 0 }
  const start = offset % feeds.length
  const round = Array.from({ length: budget }, (_, i) => feeds[(start + i) % feeds.length] as T)
  return { round, next: (start + budget) % feeds.length }
}

/**
 * Where a feed has read to: every document up to `at` (ms), and, when a page ended inside one
 * block, also the documents at `at` up to and including `afterId` (index order).
 */
export interface Cursor {
  readonly at: number
  readonly afterId?: string
}

/**
 * Where a feed starts the first time it is read: a week before the feed was first watched
 * (not before the inbox started), so a repo added months later does not flood the inbox with
 * its history. Thread feeds never start before I joined the thread.
 */
export function initialCursor(f: Feed, firstSeen: number): Cursor {
  const floor = firstSeen - BACKFILL_MS
  return { at: f.kind === 'comments' || f.kind === 'reviews' ? Math.max(floor, f.thread.since) : floor }
}

/**
 * The cursor after reading a page (ascending `($createdAt, $id)`, past `prev`, `limit` rows).
 * A short page read everything so far: the cursor is its last timestamp. A full page may have
 * stopped inside a block, so the cursor keeps the last `$id` too and the next read continues
 * after it at the same timestamp: nothing of a busy block is skipped or read twice.
 */
export function advanceCursor(prev: Cursor, page: readonly { at: number; id: string }[], limit = PAGE): Cursor {
  const last = page[page.length - 1]
  if (last === undefined) return prev
  return page.length < limit ? { at: last.at } : { at: last.at, afterId: last.id }
}

/**
 * Rows a feed reads per query: {@link PAGE}, but the S2 feed stands for every PR I opened (it
 * replaces one feed per PR, each reading a page), so it reads Platform's full page.
 */
export function feedLimit(f: Feed): number {
  return f.kind === 'myReviews' ? 100 : PAGE
}

/** The query for a feed after `cursor`. */
export function feedQuery(forge: ForgeIds, f: Feed, cursor: Cursor): DocumentQuery {
  const after = cursor.afterId === undefined ? (['$createdAt', '>', cursor.at] as const) : (['$createdAt', '>=', cursor.at] as const)
  const shape = { orderBy: [['$createdAt', 'asc'] as const], limit: feedLimit(f), ...(cursor.afterId === undefined ? {} : { startAfter: cursor.afterId }) }
  switch (f.kind) {
    case 'new':
    case 'state':
    case 'push':
      return { dataContractId: contractOf(forge, f.type), documentTypeName: f.type, where: [['repoId', '==', f.repo.id], after], ...shape }
    case 'comments':
      return { dataContractId: forge.collab, documentTypeName: DOC.comment, where: [['targetId', '==', f.thread.id], after], ...shape }
    case 'reviews':
      return { dataContractId: forge.collab, documentTypeName: DOC.review, where: [['patchId', '==', f.thread.id], after], ...shape }
    case 'repoPublic':
      // Read whole by its check ({@link repoPublicItems}), never paged by a cursor.
      return { dataContractId: contractOf(forge, DOC.config), documentTypeName: DOC.config, where: [['repoId', '==', f.repo.id]], orderBy: [['$createdAt', 'asc']], limit: PAGE }
    case 'madePublic':
      // The `kind` index (`repoId`, `kind`, `$createdAt`).
      return {
        dataContractId: contractOf(forge, DOC.packManifest),
        documentTypeName: DOC.packManifest,
        where: [['repoId', '==', f.repo.id], ['kind', '==', PACK_KIND.MAKE_PUBLIC], after],
        ...shape,
        orderBy: [
          ['kind', 'asc'],
          ['$createdAt', 'asc'],
        ],
      }
    case 'myReviews':
      // A derived index property (`patchId.$ownerId`, v5): Drive places a `startAfter` cursor only
      // when the query fixes it with `==` (rs-drive `query/mod.rs` `cursor_with_derived_values`),
      // as this one does, so the feed pages like any other.
      return { dataContractId: forge.collab, documentTypeName: DOC.review, where: [['patchId.$ownerId', '==', f.owner], after], ...shape }
  }
}

/**
 * The one query that reads `thread`'s state events a repo's shared state feed already moved past
 * before the thread was watched (L-17): on the thread's own `target` index, from when I joined it
 * (or the feed's floor, whichever is later) up to where the feed has read, newest first, one page.
 * A thread with more than {@link PAGE} unseen state changes gets the newest; older ones are not
 * news. Null when the feed has not read past the thread's start: its next read covers it.
 */
export function backfillQuery(forge: ForgeIds, f: Extract<Feed, { kind: 'state' }>, thread: ThreadSub, cursor: Cursor, floor: number): DocumentQuery | null {
  const from = Math.max(thread.since, floor)
  if (cursor.at <= from) return null
  // A target's transitions are few and indexed by `targetId` alone (`perTarget`): read them all
  // and let `toItems` keep the window (`backfillWindow`).
  if (f.type === 'transition') {
    return { dataContractId: contractOf(forge, f.type), documentTypeName: f.type, where: [['targetId', '==', thread.id]], orderBy: [['targetId', 'asc']], limit: 100 }
  }
  return {
    dataContractId: contractOf(forge, f.type),
    documentTypeName: f.type,
    // `<= at`: a page that stopped inside a block at `at` read part of it; the rest comes here or
    // with the feed's next read (an item is stored once, by document id).
    where: [['targetId', '==', thread.id], ['$createdAt', '>', from], ['$createdAt', '<=', cursor.at]],
    orderBy: [['$createdAt', 'desc']],
    limit: PAGE,
  }
}

/** The backfill window of {@link backfillQuery}, for a read that cannot bound it by time. */
export function backfillWindow(thread: ThreadSub, cursor: Cursor, floor: number): (at: number) => boolean {
  const from = Math.max(thread.since, floor)
  return (at) => at > from && at <= cursor.at
}

/**
 * What the per-PR review feeds read before the S2 feed took over: PR id → its cursor. `live`: the
 * PRs whose own review feed is still read (PRs I follow but did not open), never taken over.
 */
async function oldReviewCursors(prefix: string, live: ReadonlySet<string>): Promise<Map<string, Cursor>> {
  const out = new Map<string, Cursor>()
  const head = `${prefix}cursor:reviews:`
  for (const [k, v] of await idbEntries<unknown>('inbox', head)) {
    const c = asCursor(v)
    const id = k.slice(head.length)
    if (c !== undefined && !live.has(id)) out.set(id, c)
  }
  return out
}

/** How long a thread's comment or review cursor is kept after its thread stopped being followed. */
export const STALE_CURSOR_MS = 30 * 24 * 60 * 60_000
/** Cursors of threads no longer followed kept at most; past it the longest idle go, never one idle under {@link BACKFILL_MS}. */
export const MAX_STALE_CURSORS = 200
const THREAD_CURSOR_KINDS = ['comments', 'reviews'] as const

/**
 * The thread cursors (`comments:<id>`, `reviews:<id>`) to delete, and the idle record to keep:
 * `idle` says since when (a poll's `now`) each cursor no feed follows has been so. A cursor planned
 * again leaves the record; one idle {@link STALE_CURSOR_MS} goes, and past {@link MAX_STALE_CURSORS}
 * so do the longest idle, never one idle under a week (a thread back within it resumes where it
 * was). `keep`: cursors never deleted here, given since when they are idle.
 */
export function staleThreadCursors(
  cursors: ReadonlyMap<string, Cursor>,
  planned: ReadonlySet<string>,
  idle: Readonly<Record<string, number>>,
  now: number,
  keep: (fk: string, c: Cursor, idleSince: number) => boolean = () => false,
): { readonly drop: string[]; readonly idle: Record<string, number> } {
  const since = [...cursors.keys()].filter((k) => !planned.has(k)).map((k) => [k, idle[k] ?? now] as const)
  const ranked = [...since].sort((x, y) => y[1] - x[1])
  const drop = ranked
    .filter(([k, at], i) => !keep(k, cursors.get(k)!, at) && (at <= now - STALE_CURSOR_MS || (i >= MAX_STALE_CURSORS && at <= now - BACKFILL_MS)))
    .map(([k]) => k)
  const gone = new Set(drop)
  return { drop, idle: Object.fromEntries(since.filter(([k]) => !gone.has(k))) }
}

/** When the S2 feed last read a short page: it had then read every review on my PRs so far. */
const S2_CAUGHT_UP = 's2CaughtUp'

/**
 * Deletes the stale thread cursors ({@link staleThreadCursors}) under `prefix` and keeps the idle
 * record, in one transaction with every cursor read (a tab's read meanwhile, or another tab's
 * prune, is never overwritten). `s2`: the S2 feed is read. It takes over a review cursor of a PR I
 * opened, so an idle review cursor stays until that feed is past it, or has caught up since the
 * cursor went idle (it then read every review the cursor had).
 */
async function pruneThreadCursors(prefix: string, planned: ReadonlySet<string>, s2: boolean, now: number, stopped: () => boolean): Promise<void> {
  const fks: string[] = []
  for (const kind of THREAD_CURSOR_KINDS) {
    for (const [k] of await idbEntries<unknown>('inbox', `${prefix}cursor:${kind}:`)) fks.push(k.slice(prefix.length + 'cursor:'.length))
  }
  if (stopped()) return
  const idleKey = `${prefix}idleCursors`
  const keys = fks.map((fk) => `${prefix}cursor:${fk}`)
  await idbUpdate<Record<string, number>>(
    'inbox',
    idleKey,
    (current, also) => {
      const [s2Cursor, caughtUp, ...rest] = also
      const cursors = new Map<string, Cursor>()
      fks.forEach((fk, i) => {
        const c = asCursor(rest[i])
        if (c !== undefined) cursors.set(fk, c)
      })
      const past = asCursor(s2Cursor)
      const keep = (fk: string, c: Cursor, idleSince: number): boolean =>
        s2 &&
        fk.startsWith('reviews:') &&
        !(past !== undefined && (past.at > c.at || (past.at === c.at && past.afterId === undefined))) &&
        !(typeof caughtUp === 'number' && caughtUp >= idleSince)
      const before = current ?? {}
      const { drop, idle } = staleThreadCursors(cursors, planned, before, now, keep)
      const same = Object.keys(idle).length === Object.keys(before).length && Object.entries(idle).every(([k, v]) => before[k] === v)
      return [...drop.map((fk) => [`${prefix}cursor:${fk}`, undefined] as const), ...(same ? [] : [[idleKey, idle] as const])]
    },
    [`${prefix}cursor:myReviews`, `${prefix}${S2_CAUGHT_UP}`, ...keys],
  )
}

/**
 * Whether a review was within what its PR's own feed had read (`old`, {@link oldReviewCursors}).
 * A cursor that stopped inside a block (`afterId`) read only part of its last timestamp: those
 * reviews count as unread (one may be stored twice, by id never; none is lost).
 */
function readByOldFeed(d: PlainDocument, old: ReadonlyMap<string, Cursor>): boolean {
  const [r] = parseDocs(reviewOnDoc, [d])
  const c = r === undefined ? undefined : old.get(r.patchId)
  if (r === undefined || c === undefined) return false
  return c.afterId === undefined ? r.$createdAt <= c.at : r.$createdAt < c.at
}

/** Failed backfill attempts of one thread before it is given up (its future events still come). */
export const BACKFILL_TRIES = 3
/** Covered threads kept per state feed: the newest (a feed watches at most MAX_THREADS). */
const COVERED_MAX = 4 * MAX_THREADS

/**
 * A state feed's covered record, bounded: thread id → when it was covered (ms; `0` for a thread
 * covered before records existed), or a failure count below zero. Threads the feed watches now
 * are always kept; of the others (watched before), the most recently covered.
 */
function pruneCovered(covered: Record<string, number>, watched: readonly ThreadSub[]): Record<string, number> {
  const rows = Object.entries(covered)
  if (rows.length <= COVERED_MAX) return covered
  const now = new Set(watched.map((t) => t.id))
  const kept = rows.filter(([id]) => now.has(id))
  const others = rows.filter(([id]) => !now.has(id)).sort((a, b) => b[1] - a[1])
  return Object.fromEntries([...kept, ...others.slice(0, Math.max(0, COVERED_MAX - kept.length))])
}

/** A stored cursor (an earlier build stored a bare timestamp). */
function asCursor(v: unknown): Cursor | undefined {
  if (typeof v === 'number') return { at: v }
  if (typeof v === 'object' && v !== null && typeof (v as Cursor).at === 'number') {
    const afterId = (v as Cursor).afterId
    return typeof afterId === 'string' ? { at: (v as Cursor).at, afterId } : { at: (v as Cursor).at }
  }
  return undefined
}

/**
 * A sealed document's `enc`, and its `asMember` proof (an identifier consensus admits only from a
 * current member writing as themself): what {@link audienceOf} decides from.
 */
const sealable = { enc: z.unknown().optional(), asMember: ident.optional().catch(undefined) }
const reviewDoc = baseDoc.extend({ verdict: int, body: z.string().optional().catch(undefined), ...sealable })
/** A review with the PR it is on (the S2 feed spans many). */
const reviewOnDoc = reviewDoc.extend({ patchId: ident })
/** A state event, with the identity it addresses (`refId`) when it names one. */
const addressedEventDoc = eventDoc.extend({ refId: ident.optional().catch(undefined) })
/** A comment, with its body (for a mention). */
const commentBodyDoc = baseDoc.extend({ body: z.string().optional().catch(undefined), ...sealable })
const refDoc = baseDoc.extend({ refName: z.string().optional().catch(undefined), refNameHash: z.string().optional().catch(undefined) })

/** What a `transition` kind means to a reader of the inbox. */
export function transitionWhat(kind: number): string | null {
  switch (kind) {
    case 1:
    case 11:
    case 16:
      return 'closed'
    case 2:
    case 12:
    case 17:
      return 'reopened'
    case 13:
      return 'merged'
    case 14:
      return 'marked draft'
    case 15:
      return 'marked ready for review'
    default:
      return null
  }
}

/** A review request: the `event` / `authorEvent` kind (not the `transition` 13, merged). */
const REVIEW_REQUEST_KIND = 13

/**
 * What an `event` or `authorEvent` kind means to a reader of the inbox (state kinds are
 * transitions; the kinds share their codes, and of an author's only the review request is news).
 * `refId`: the identity an assign names (also in `value`, which a private repo seals) or a review
 * request asks.
 */
export function stateWhat(kind: number, value: string | undefined, me: string, refId?: string): string | null {
  const who = refId ?? value
  switch (kind) {
    case 4:
      return value ? `labelled ${value}` : 'labelled'
    case 5:
      return value ? `removed label ${value}` : 'removed a label'
    case 6:
      return who === me ? 'assigned you' : 'assigned someone'
    case 7:
      return who === me ? 'unassigned you' : 'unassigned someone'
    case 8:
      return 'retargeted'
    case 13:
      // A review request is news to the reviewer asked, not to everyone on the thread.
      return refId === me ? 'requested your review' : null
    default:
      return null
  }
}

/** Why a state event reached me: it assigned me, or asked me for a review. */
function stateReason(kind: number, value: string | undefined, me: string, refId: string | undefined): ItemReason | undefined {
  if (kind === 6 && (refId ?? value) === me) return 'assign'
  if (kind === 13 && refId === me) return 'review_requested'
  return undefined
}

/** Review verdicts as the inbox words them; 4/5 are a non-member's approve and request changes (RC1). */
const VERDICT_WHAT: Readonly<Record<number, string>> = { 1: 'approved', 2: 'requested changes', 3: 'reviewed', 4: 'approved', 5: 'requested changes' }

/**
 * A message to specific people's recipient count, from its stored `enc` (`enc[1]`, public: DESIGN
 * §2.3), or null when `enc` is not one (`enc[0]` is not 0x04).
 */
export function letterRecipients(enc: unknown): number | null {
  let head: readonly number[] = []
  if (enc instanceof Uint8Array || Array.isArray(enc)) head = Array.from(enc as ArrayLike<number>).slice(0, 2)
  else if (typeof enc === 'string' && enc !== '') {
    try {
      const hex = base64ToHex(enc)
      head = [Number.parseInt(hex.slice(0, 2), 16), Number.parseInt(hex.slice(2, 4), 16)]
    } catch {
      return null
    }
  }
  const [version, n] = head
  return version === 0x04 && n !== undefined && n > 0 ? n : null
}

/** "3 people", "1 person". */
function people(n: number): string {
  return `${n} ${n === 1 ? 'person' : 'people'}`
}

/**
 * Who may read a comment or review in `repo`, as the inbox shows it (DESIGN D14). A private repo's
 * documents are all sealed and all its members': `'public'`, as before (the inbox never opens
 * them). In a public repo a sealed one is `'members'` when it carries `asMember` naming its writer,
 * and `'stranger'` otherwise: ciphertext anyone may post and no member's client shows, which never
 * becomes an item. A message to specific people (in either kind of repo) is `'letter'` when a
 * member wrote it (counted, never opened: "sent a comment to 3 people"), else `'stranger'`.
 */
export function audienceOf(repo: RepoLite, d: { readonly enc?: unknown; readonly asMember?: string | undefined; readonly $ownerId: string }): 'public' | 'members' | 'letter' | 'stranger' {
  if (d.enc == null) return 'public'
  if (letterRecipients(d.enc) !== null) return d.asMember === d.$ownerId ? 'letter' : 'stranger'
  if (repo.private) return 'public'
  return d.asMember === d.$ownerId ? 'members' : 'stranger'
}

/** A members-only issue or PR's title where the inbox names it ("#12 Members-only issue", §10). */
export function membersOnlyTitle(kind: 'issue' | 'pull'): string {
  return kind === 'issue' ? 'Members-only issue' : 'Members-only pull request'
}

/** What a members-only review did: its verdict is public (D15), its text is not. */
const MEMBERS_VERDICT_WHAT: Readonly<Record<number, string>> = {
  1: 'approved in a members-only review',
  2: 'requested changes in a members-only review',
  3: 'posted a members-only review',
}

/**
 * A review's words: a members-only one says so, one to specific people how many it went to; a
 * stranger's sealed review is no item (null).
 */
function reviewWhat(repo: RepoLite, d: z.infer<typeof reviewDoc>): string | null {
  switch (audienceOf(repo, d)) {
    case 'stranger':
      return null
    case 'letter': {
      const to = people(letterRecipients(d.enc) ?? 0)
      return d.verdict === 1 || d.verdict === 4 ? `approved in a review to ${to}` : d.verdict === 2 || d.verdict === 5 ? `requested changes in a review to ${to}` : `sent a review to ${to}`
    }
    case 'members':
      return MEMBERS_VERDICT_WHAT[d.verdict] ?? 'posted a members-only review'
    case 'public':
      return VERDICT_WHAT[d.verdict] ?? 'reviewed'
  }
}

function shortRef(name: string): string {
  return name.replace(/^refs\/(heads|tags)\//, '')
}

/**
 * The name a public repo's ref update moves, when the inbox may show it: a legal name that hashes
 * to the key the update is filed under (`refNameHash`), as resolving the ref requires. Otherwise
 * null: the update moves no ref by that name, and makes no item.
 */
function pushedRefName(d: { readonly refName?: string | undefined; readonly refNameHash?: string | undefined }): string | null {
  if (d.refName === undefined || d.refNameHash === undefined || !isLegalRefName(d.refName)) return null
  let hash = ''
  try {
    hash = base64ToHex(d.refNameHash)
  } catch {
    return null
  }
  return hash.length === 64 && refNameHashMatches(d.refName, hash) ? d.refName : null
}

/**
 * The items a feed's documents make. Never my own; never before I joined a thread. `name`: my
 * DPNS name, so an `@name` in a new issue, PR or comment is a mention (a private repo's text is
 * sealed and is never read for one).
 */
export function toItems(f: Feed, docs: readonly PlainDocument[], me: string, name: string | null = null): InboxItem[] {
  const mentioned = (repo: RepoLite, body: string | undefined): Pick<InboxItem, 'reason'> => (!repo.private && mentions(body, me, name) ? { reason: 'mention' } : {})
  const item = (d: { $id: string; $ownerId: string; $createdAt: number }, rest: Pick<InboxItem, 'kind' | 'what' | 'repo'> & Partial<InboxItem>): InboxItem => ({
    id: d.$id,
    actor: d.$ownerId,
    at: d.$createdAt,
    read: false,
    ...rest,
  })
  const notMine = <T extends { $ownerId: string }>(d: T): boolean => d.$ownerId !== me
  switch (f.kind) {
    case 'new': {
      const kind = f.type === 'issue' ? 'issue' : 'pull'
      return parseDocs(targetDoc, docs)
        .filter(notMine)
        .flatMap((d) => {
          // A member's issue or PR to specific people: how many it went to (public), never its
          // title; a stranger's is no item (D14).
          const n = letterRecipients(d.enc)
          if (n !== null) {
            if (audienceOf(f.repo, d) !== 'letter') return []
            const title = `${kind === 'issue' ? 'Issue' : 'Pull request'} to ${people(n)}`
            return [item(d, { kind, repo: f.repo, what: `opened ${kind === 'issue' ? 'an issue' : 'a pull request'} for ${people(n)}`, target: { kind, number: d.number, title } })]
          }
          // A members-only issue or PR in a public repo always gets its row: its number is public
          // (D14), whoever wrote it. Its title is not.
          if (!f.repo.private && d.enc != null) {
            return [item(d, { kind, repo: f.repo, what: kind === 'issue' ? 'opened a members-only issue' : 'opened a members-only pull request', target: { kind, number: d.number, title: membersOnlyTitle(kind) } })]
          }
          return [item(d, { kind, repo: f.repo, what: kind === 'issue' ? 'opened an issue' : 'opened a pull request', target: { kind, number: d.number, title: titleOf(d, kind) }, ...mentioned(f.repo, d.body) })]
        })
    }
    case 'push':
      return parseDocs(refDoc, docs)
        .filter(notMine)
        .flatMap((d) => {
          // A private repo's name is sealed and its hash keyed (the feed holds no keys): named
          // without it, as private-repos.md §8.1 says.
          if (f.repo.private) return [item(d, { kind: 'push', repo: f.repo, what: 'pushed to a branch' })]
          const name = pushedRefName(d)
          return name === null ? [] : [item(d, { kind: 'push', repo: f.repo, what: `pushed to ${shortRef(name)}` })]
        })
    case 'state': {
      const threads = new Map(f.threads.map((t) => [t.id, t]))
      return parseDocs(addressedEventDoc, docs).flatMap((d) => {
        const t = threads.get(d.targetId)
        // A private repo's value is sealed, or (plaintext) unchecked: the feed holds no keys,
        // so it names the change without it (private-repos.md §8.1). `refId` is plaintext (the
        // addressee index reads it).
        const value = f.repo.private ? undefined : d.value
        const what = f.type === 'transition' ? transitionWhat(d.kind) : stateWhat(d.kind, value, me, d.refId)
        if (!t || what === null || !notMine(d) || d.$createdAt <= t.since) return []
        // A review request is a PR's (an issue's author can write the kind; it means nothing there).
        if (f.type !== 'transition' && d.kind === REVIEW_REQUEST_KIND && t.kind !== 'pull') return []
        const reason = f.type === 'transition' ? undefined : stateReason(d.kind, value, me, d.refId)
        return [item(d, { kind: 'state', repo: t.repo, what, target: { kind: t.kind, number: t.number, title: t.title }, ...(reason ? { reason } : {}) })]
      })
    }
    case 'comments':
    case 'reviews': {
      const t = f.thread
      const target = { kind: t.kind, number: t.number, title: t.title }
      if (f.kind === 'comments') {
        return parseDocs(commentBodyDoc, docs)
          .filter((d) => notMine(d) && d.$createdAt > t.since)
          .flatMap((d) => {
            const audience = audienceOf(t.repo, d)
            if (audience === 'stranger') return []
            if (audience === 'letter') return [item(d, { kind: 'comment', repo: t.repo, what: `sent a comment to ${people(letterRecipients(d.enc) ?? 0)}`, target })]
            return [item(d, { kind: 'comment', repo: t.repo, what: audience === 'members' ? 'posted a members-only comment' : 'commented', target, ...mentioned(t.repo, d.body) })]
          })
      }
      return parseDocs(reviewDoc, docs)
        .filter(notMine)
        .flatMap((d) => {
          const what = reviewWhat(t.repo, d)
          return what === null ? [] : [item(d, { kind: 'review', repo: t.repo, what, target, ...mentioned(t.repo, d.body) })]
        })
    }
    case 'madePublic':
      // Its items need the bundles' bytes and posts read ({@link madePublicItems}, in the poll).
      return []
    case 'repoPublic':
      // Its item needs the repo's configs read ({@link repoPublicItems}, in the poll).
      return []
    case 'myReviews': {
      // A review on a PR the feed cannot name yet is left for the poll to resolve
      // ({@link withReviewedThreads}); it never shows without its PR.
      const threads = new Map(f.threads.map((t) => [t.id, t]))
      return parseDocs(reviewOnDoc, docs)
        .filter(notMine)
        .flatMap((d) => {
          const t = threads.get(d.patchId)
          const what = t ? reviewWhat(t.repo, d) : null
          if (!t || what === null) return []
          // On a PR I opened, whether or not a subscription follows it (past the cap none does).
          const why: Pick<InboxItem, 'reason'> = { reason: 'author', ...mentioned(t.repo, d.body) }
          return [item(d, { kind: 'review', repo: t.repo, what, target: { kind: t.kind, number: t.number, title: t.title }, ...why })]
        })
    }
  }
}

/**
 * The S2 feed `f` naming every PR its page of reviews (`docs`) is on: the PRs past the thread cap
 * are read by id (`patch` only), with the repos it does not know (one or two requests, only when
 * the page names such a PR).
 */
export async function withReviewedThreads(
  sdk: EvoSDK,
  forge: ForgeIds,
  f: Extract<Feed, { kind: 'myReviews' }>,
  docs: readonly PlainDocument[],
): Promise<Extract<Feed, { kind: 'myReviews' }>> {
  const known = new Set(f.threads.map((t) => t.id))
  const missing = [...new Set(parseDocs(reviewOnDoc, docs).map((d) => d.patchId))].filter((id) => !known.has(id))
  if (missing.length === 0) return f
  const rows = [...(await readTargetsByIds(sdk, forge, missing, ['pull'])).values()]
  const repoOf = new Map(f.threads.map((t) => [t.repo.id, t.repo] as const))
  const read = await readReposByIds(sdk, forge, rows.map((r) => r.repoId).filter((id) => !repoOf.has(id)))
  const extra = rows.flatMap((r) => {
    const repo = repoOf.get(r.repoId) ?? read.get(r.repoId)
    return repo ? [threadOf(r, repo, 'author', r.createdAt)] : []
  })
  return { ...f, threads: [...f.threads, ...extra] }
}

/** The review indexes the registered forge-collab has; null when its contract cannot be read. */
export async function reviewIndexes(sdk: EvoSDK, forge: ForgeIds): Promise<ReviewIndexes | null> {
  try {
    const [toAuthor, author] = await Promise.all([
      contractHasIndex(sdk, forge.collab, DOC.review, 'toAuthor'),
      contractHasIndex(sdk, forge.collab, DOC.review, 'author'),
    ])
    return { toAuthor, author }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Subscriptions (chain reads)
// ---------------------------------------------------------------------------

const EMPTY_PAGE: { rows: never[]; more: boolean } = { rows: [], more: false }

function threadOf(t: TargetRow, repo: RepoLite, reason: ThreadSub['reason'], since: number): ThreadSub {
  const title = t.sealed === true && !repo.private ? membersOnlyTitle(t.kind) : t.title
  return { id: t.id, kind: t.kind, number: t.number, title, repo, reason, since, author: t.author }
}

/**
 * Read what `me` is subscribed to. Each source fails alone; all failing is an error. `prior`: the
 * review indexes the last computation found, kept when the contract cannot be read this time (so
 * one failed read does not switch the inbox between its review paths).
 */
export async function computeSubscriptions(
  sdk: EvoSDK,
  network: Network,
  forge: ForgeIds,
  me: string,
  prefs: InboxPrefs,
  now = Date.now(),
  prior?: ReviewIndexes,
): Promise<Subscriptions> {
  const indexesRead = reviewIndexes(sdk, forge).then((ix) => ({ read: ix !== null, ...(ix ?? prior ?? NO_REVIEW_INDEXES) }))
  const settled = await Promise.allSettled([
    listReposByOwner(sdk, me, { network }),
    prefs.stars ? listStarredRepoIds(sdk, forge, me) : Promise.resolve(EMPTY_PAGE),
    listMyTargets(sdk, forge, me, 'issue'),
    listMyTargets(sdk, forge, me, 'pull'),
    listMyCommentTargets(sdk, forge, me),
    listWatchedRepoIds(sdk, forge, me),
    listAddressedTargets(sdk, forge, me),
    listParticipation(network, me),
    indexesRead.then((ix) => (ix.author ? listMyReviewTargets(sdk, forge, me) : [])),
  ] as const)
  const indexes = await indexesRead
  // Only chain sources actually read count: stars are skipped (not read) when the preference is
  // off, as are my reviews without S3, and this browser's own record is no read of the chain.
  const read = settled.filter((_, i) => (i !== 1 || prefs.stars) && i !== 7 && (i !== 8 || indexes.author))
  if (read.every((r) => r.status === 'rejected')) throw (read[0] as PromiseRejectedResult).reason
  const [owned, starred, issues, pulls, commented, watching, addressedRes, participatedRes, reviewedRes] = settled
  const ok = <T>(r: PromiseSettledResult<T>, fallback: T): T => (r.status === 'fulfilled' ? r.value : fallback)

  const repoSubs: RepoSub[] = []
  const seen = new Set<string>()
  const addRepo = (repo: RepoLite, reason: RepoReason): void => {
    if (seen.has(repo.id)) return
    seen.add(repo.id)
    repoSubs.push({ repo, reason })
  }
  const mine = ok(owned, { owned: [], member: [] })
  for (const r of mine.owned) addRepo(repoLite(r), 'owner')
  for (const r of mine.member) addRepo(repoLite(r), r.role ?? 'writer')
  const grants = mine.member.flatMap((r): AccessGrant[] => (r.added !== undefined && r.role !== undefined && r.added.at >= now - BACKFILL_MS ? [{ repo: repoLite(r), role: r.role, ...r.added }] : []))
  const starIds = ok(starred, EMPTY_PAGE).rows.filter((id) => !seen.has(id))
  const watchIds = ok(watching, EMPTY_PAGE).rows.filter((id) => !seen.has(id))
  const commentedTargets = ok(commented, [])
  const myIssues = ok(issues, EMPTY_PAGE)
  const myPulls = ok(pulls, EMPTY_PAGE)
  const authored = [...myIssues.rows, ...myPulls.rows]
  const authoredIds = new Set(authored.map((t) => t.id))
  const incomplete: string[] = []
  const labels = [
    'repos you own or belong to',
    'your stars',
    'issues you opened',
    'pull requests you opened',
    'comments you wrote',
    'the repos you watch',
    'your assignments and review requests',
    "this browser's record of your reviews and mentions",
    'the reviews you wrote',
  ] as const
  settled.forEach((r, i) => {
    if (r.status === 'rejected') incomplete.push(labels[i] ?? 'a source')
  })
  if (!indexes.read) incomplete.push("this forge's review indexes (the last ones known are used)")
  if (myIssues.more) incomplete.push('issues you opened (more than the first 500)')
  if (myPulls.more) incomplete.push('pull requests you opened (more than the first 500)')
  const addressedRead = ok(addressedRes, { targets: [], partial: false })
  const addressed = addressedRead.targets
  if (addressedRead.partial) incomplete.push('your assignments and review requests (one of their two reads)')
  const participated = ok(participatedRes, [])
  const reviewed = ok(reviewedRes, [])
  const joinedIds = [
    ...commentedTargets.map((c) => c.targetId),
    ...addressed.map((a) => a.targetId),
    ...reviewed.map((r) => r.targetId),
    ...participated.map((p) => p.targetId),
  ]
  const commentedRows = await readTargetsByIds(sdk, forge, joinedIds.filter((id) => !authoredIds.has(id))).catch(() => {
    incomplete.push('the threads you commented on, were assigned or reviewed')
    return new Map<string, TargetRow>()
  })

  // Repo rows for stars and for threads whose repo is not one of mine.
  const needed = [...watchIds, ...starIds, ...authored.map((t) => t.repoId), ...[...commentedRows.values()].map((t) => t.repoId)].filter((id) => !seen.has(id))
  const extra = await readReposByIds(sdk, forge, needed).catch(() => {
    incomplete.push('the repos of your threads, watches and stars')
    return new Map<string, RepoLite>()
  })
  // Watched before starred: a watch is the explicit ask, and it holds when stars are off.
  for (const id of watchIds) {
    const repo = extra.get(id)
    if (repo) addRepo(repo, 'watched')
  }
  for (const id of starIds) {
    const repo = extra.get(id)
    if (repo) addRepo(repo, 'starred')
  }
  const repoById = new Map([...repoSubs.map((s) => [s.repo.id, s.repo] as const), ...extra])

  // One sub per thread: the strongest reason (the first source that names it, in the order
  // below), every reason, and the earliest time any of them began.
  const byThread = new Map<string, ThreadSub>()
  const follow = (t: TargetRow | undefined, repo: RepoLite | null | undefined, reason: ThreadReason, since: number, viaAuthor = false): void => {
    if (!t || !repo) return
    const prev = byThread.get(t.id)
    const via = viaAuthor || prev?.viaAuthor === true ? { viaAuthor: true } : {}
    if (prev === undefined) {
      byThread.set(t.id, { ...threadOf(t, repo, reason, since), reasons: [reason], ...via })
      return
    }
    const reasons = prev.reasons ?? [prev.reason]
    byThread.set(t.id, { ...prev, since: Math.min(prev.since, since), reasons: reasons.includes(reason) ? reasons : [...reasons, reason], ...via })
  }
  for (const t of authored) follow(t, t.repo ?? repoById.get(t.repoId), 'author', t.createdAt)
  for (const c of commentedTargets) {
    const t = commentedRows.get(c.targetId)
    follow(t, t ? repoById.get(t.repoId) : undefined, 'commented', c.firstAt)
    const sub = byThread.get(c.targetId)
    if (sub) byThread.set(c.targetId, { ...sub, activeAt: c.lastAt })
  }
  // Assigned, asked to review (QW2-009): the assignment or request itself is news, so the thread
  // is followed from just before it.
  const rowOf = (id: string): TargetRow | undefined => commentedRows.get(id) ?? authored.find((t) => t.id === id)
  for (const a of addressed) {
    const t = rowOf(a.targetId)
    // A review request is a PR's: an issue's author can write the kind, but it asks nothing.
    if (a.reason === 'review-requested' && t?.kind !== 'pull') continue
    follow(t, t ? t.repo ?? repoById.get(t.repoId) : undefined, a.reason, a.firstAt - 1, a.viaAuthor)
  }
  // Reviewed (S3, QW2-009): on every device, as this browser's record only knew its own.
  for (const r of reviewed) {
    const t = rowOf(r.targetId)
    follow(t, t ? t.repo ?? repoById.get(t.repoId) : undefined, 'reviewed', r.firstAt - 1)
  }
  for (const p of participated) {
    const t = rowOf(p.targetId)
    follow(t, t ? t.repo ?? repoById.get(t.repoId) : undefined, p.reason, p.at - 1)
  }
  const threads = [...byThread.values()]
  threads.sort((a, b) => b.since - a.since)
  return {
    at: now,
    repos: repoSubs.slice(0, MAX_REPOS),
    threads: threads.slice(0, MAX_THREADS),
    ...(grants.length > 0 ? { grants } : {}),
    droppedRepos: Math.max(0, repoSubs.length - MAX_REPOS),
    droppedThreads: Math.max(0, threads.length - MAX_THREADS),
    ...(incomplete.length > 0 ? { incomplete } : {}),
    reviewIndexes: { toAuthor: indexes.toAuthor, author: indexes.author },
    collab: forge.collab,
  }
}

// ---------------------------------------------------------------------------
// Hides (maintainer moderation): the inbox leaves out what lists leave out
// ---------------------------------------------------------------------------

/** At most this many watched repos have their events read for hides only ({@link hideWatchRepos}). */
export const HIDE_WATCH_MAX = 5
/** At most this many threads' hides are kept (the newest). */
export const MAX_HIDE_THREADS = 500

/** One thread's hides and unhides, with what {@link visibleItems} needs to fold them. */
export interface ThreadHides {
  /** The repo's owner: its decision stands over a maintainer's. */
  readonly owner: string
  /** The thread's {@link threadKey}, when the feed that read the hides followed it. */
  readonly key?: string
  /** The thread's writer, when known: only the owner hides what the owner wrote. */
  readonly author?: string
  readonly events: readonly Event[]
}

/**
 * The hides and unhides the repos' event feeds have read, by thread (any thread of the repo, not
 * only those followed): what {@link visibleItems} folds.
 */
export interface InboxHides {
  /** Whether forge-community proves a hide's maintainer: then every hide counts, else the owner's only. */
  readonly proved: boolean
  readonly threads: Readonly<Record<string, ThreadHides>>
}

export const NO_HIDES: InboxHides = { proved: false, threads: {} }

/**
 * The hides and unhides in a page of the event feed `f` (any thread of its repo), added to `prev`
 * (each once, by id). A thread the feed follows is recorded with its key and writer.
 */
export function withHides(prev: InboxHides, f: Extract<Feed, { kind: 'state' }>, docs: readonly PlainDocument[], proved: boolean): InboxHides {
  const found = parseDocs(addressedEventDoc, docs).filter((d) => EVENT_KIND_BY_INT[d.kind] === 'hide' || EVENT_KIND_BY_INT[d.kind] === 'unhide')
  if (found.length === 0 && prev.proved === proved) return prev
  const followed = new Map(f.threads.map((t) => [t.id, t]))
  const threads: Record<string, ThreadHides> = { ...prev.threads }
  for (const d of found) {
    const was = threads[d.targetId]
    if (was?.events.some((e) => e.id === d.$id)) continue
    const t = followed.get(d.targetId)
    const e: Event = { id: d.$id, targetId: d.targetId, kind: EVENT_KIND_BY_INT[d.kind]!, actor: d.$ownerId, refId: d.refId ?? null, createdAt: d.$createdAt }
    threads[d.targetId] = {
      owner: f.repo.ownerId,
      ...(t !== undefined ? { key: `${t.repo.id}:${t.kind}:${t.number}` } : was?.key !== undefined ? { key: was.key } : {}),
      ...(t?.author !== undefined ? { author: t.author } : was?.author !== undefined ? { author: was.author } : {}),
      events: [...(was?.events ?? []), e],
    }
  }
  return { proved, threads }
}

/**
 * The watched repos whose events are read for hides only: those with a new issue or PR from the
 * last week in the inbox (`items`, at `now`), the {@link HIDE_WATCH_MAX} most recent, each from its
 * oldest such item, so a hide written before the feed's first read still counts.
 */
export function hideWatchRepos(items: readonly InboxItem[], now: number): Map<string, number> {
  const recent = items.filter((i) => (i.kind === 'issue' || i.kind === 'pull') && i.at >= now - BACKFILL_MS).sort((a, b) => b.at - a.at)
  const out = new Map<string, number>()
  for (const i of recent) {
    if (!out.has(i.repo.id) && out.size >= HIDE_WATCH_MAX) continue
    out.set(i.repo.id, Math.min(out.get(i.repo.id) ?? i.at, i.at))
  }
  return out
}

/**
 * `items` without what a maintainer hid, as the issue and PR lists leave it out: every item of a
 * hidden issue or PR, and a hidden comment or review (shared reader rule {@link hiddenItems}). A
 * thread is matched to its items by the key its feed recorded, the followed threads in `subs`, or
 * the new-issue and new-PR items, whose id is the thread's. Without the contract's proof only the
 * repo owner's hides count (the inbox does not read the members).
 */
export function visibleItems(items: readonly InboxItem[], hides: InboxHides, subs: Subscriptions | null): InboxItem[] {
  const ids = Object.keys(hides.threads)
  if (ids.length === 0) return [...items]
  const followed = new Map((subs?.threads ?? []).map((t) => [t.id, t]))
  const opened = new Map(items.filter((i) => i.kind === 'issue' || i.kind === 'pull').map((i) => [i.id, i]))
  const byKey = new Map<string, InboxItem[]>()
  for (const i of items) {
    const k = threadKey(i)
    byKey.set(k, [...(byKey.get(k) ?? []), i])
  }
  const hiddenThreads = new Set<string>()
  const hiddenIds = new Set<string>()
  for (const id of ids) {
    const h = hides.threads[id]!
    const t = followed.get(id)
    const o = opened.get(id)
    const key = h.key ?? (t !== undefined ? `${t.repo.id}:${t.kind}:${t.number}` : o !== undefined ? threadKey(o) : undefined)
    if (key === undefined) continue
    const ofThread = byKey.get(key) ?? []
    const comments = ofThread.filter((i) => i.kind === 'comment').map((i) => ({ id: i.id, author: i.actor }))
    const reviews = ofThread.filter((i) => i.kind === 'review').map((i) => ({ id: i.id, author: i.actor }))
    // An unknown writer (a thread an earlier build followed) is taken as not the owner: a
    // maintainer cannot hide the owner's thread, and the page never offers it.
    const author = h.author ?? t?.author ?? o?.actor ?? ''
    const folded = hiddenItems(h.events, { threadId: id, threadAuthor: author, owner: h.owner, proved: hides.proved }, comments, reviews)
    if (folded.thread !== null) hiddenThreads.add(key)
    for (const item of Object.keys(folded.items)) hiddenIds.add(item)
  }
  return items.filter((i) => !hiddenThreads.has(threadKey(i)) && !hiddenIds.has(i.id))
}

/**
 * `items` without what a banned identity wrote in the repo that banned it (UPDATE-1 `ban`), as the
 * repo's lists and threads collapse it: `banned` holds each repo's banned identities, by repo id.
 */
export function withoutBanned(items: readonly InboxItem[], banned: ReadonlyMap<string, ReadonlySet<string>>): InboxItem[] {
  if (banned.size === 0) return [...items]
  return items.filter((i) => banned.get(i.repo.id)?.has(i.actor) !== true)
}

/** `hides` of the {@link MAX_HIDE_THREADS} threads with the newest hide or unhide. */
export function pruneHides(hides: InboxHides, max = MAX_HIDE_THREADS): InboxHides {
  const entries = Object.entries(hides.threads)
  if (entries.length <= max) return hides
  const newest = (h: ThreadHides): number => Math.max(...h.events.map((e) => e.createdAt))
  const kept = entries.sort(([, a], [, b]) => newest(b) - newest(a)).slice(0, max)
  return { proved: hides.proved, threads: Object.fromEntries(kept) }
}

export async function loadHides(network: Network, me: string): Promise<InboxHides> {
  return (await idbGet<InboxHides>('inbox', `${prefix(network, me)}hides`)) ?? NO_HIDES
}

// ---------------------------------------------------------------------------
// Local state (IndexedDB `inbox` store)
// ---------------------------------------------------------------------------

function prefix(network: Network, me: string): string {
  return `${network}:${me}:`
}

/** How many times each identity's inbox was cleared this session (see {@link clearInbox}). */
const clears = new Map<string, number>()

/**
 * Delete this browser's notifications inbox for `me` (items, cursors, subscriptions, prefs):
 * "Sign out" leaves no record of the identity here (QW2-028).
 */
export async function clearInbox(network: Network, me: string): Promise<void> {
  // A poll of this identity still running (started before the clear) sees this and writes no
  // more: its cursors or items would bring the inbox back.
  const p = prefix(network, me)
  clears.set(p, (clears.get(p) ?? 0) + 1)
  const rows = await idbEntries('inbox', p)
  if (rows.length > 0) await idbBatch('inbox', rows.map(([k]) => [k, undefined] as const))
  try {
    localStorage.removeItem(LAST_POLL_KEY + p)
  } catch {
    // No storage: nothing was kept.
  }
}

export async function loadItems(network: Network, me: string): Promise<InboxItem[]> {
  const rows = await idbEntries<InboxItem>('inbox', `${prefix(network, me)}item:`)
  return rows.map(([, v]) => v).sort((a, b) => b.at - a.at)
}

export async function loadPrefs(network: Network, me: string): Promise<InboxPrefs> {
  return { ...DEFAULT_PREFS, ...((await idbGet<InboxPrefs>('inbox', `${prefix(network, me)}prefs`)) ?? {}) }
}

export async function savePrefs(network: Network, me: string, prefs: InboxPrefs): Promise<void> {
  await idbPut('inbox', `${prefix(network, me)}prefs`, prefs)
  // A different watch set: recompute on the next poll.
  await idbDelete('inbox', `${prefix(network, me)}subs`)
}

export async function loadSubs(network: Network, me: string): Promise<Subscriptions | undefined> {
  return idbGet<Subscriptions>('inbox', `${prefix(network, me)}subs`)
}

/** Mark items read (all unread ones when `ids` is omitted). */
export async function markRead(network: Network, me: string, ids?: readonly string[]): Promise<void> {
  const want = ids === undefined ? null : new Set(ids)
  for (const item of await loadItems(network, me)) {
    if (!item.read && (want === null || want.has(item.id))) {
      await idbPut('inbox', `${prefix(network, me)}item:${item.id}`, { ...item, read: true })
    }
  }
}

/**
 * Which items to drop to stay within `max`: the oldest read ones, then the oldest. A read "ready to
 * join" goes by age: dropped before older ones, the next poll would find it new.
 */
export function itemsToDrop(items: readonly InboxItem[], max = MAX_ITEMS): string[] {
  if (items.length <= max) return []
  const oldestFirst = [...items].sort((a, b) => Number(b.read && b.joins !== true) - Number(a.read && a.joins !== true) || a.at - b.at)
  return oldestFirst.slice(0, items.length - max).map((i) => i.id)
}

// ---------------------------------------------------------------------------
// Read marks: a thread seen (its page read, or my own later action on it) up to a time
// ---------------------------------------------------------------------------

/** Read marks kept; the oldest go first. */
export const MAX_READ_MARKS = 500

/**
 * Read marks by key: a thread's ({@link threadKeyOf}), or `doc:<id>` for an issue or PR document
 * whose thread is not known yet. Each is when the thread was last seen (ms): its items up to then
 * are read.
 */
export type ReadMarks = ReadonlyMap<string, number>

/** The key of an issue or PR document's read mark, for a thread not known yet. */
export function docMarkKey(targetId: string): string {
  return `doc:${targetId}`
}

/** Whether `item` happened at or before its thread was last seen. */
export function isMarkedRead(item: InboxItem, marks: ReadMarks): boolean {
  const byThread = marks.get(threadKey(item))
  // A new issue or PR item is its document: a mark made before its thread was known.
  const byDoc = item.kind === 'issue' || item.kind === 'pull' ? marks.get(docMarkKey(item.id)) : undefined
  const at = Math.max(byThread ?? -Infinity, byDoc ?? -Infinity)
  return item.at <= at
}

/**
 * The threads my own documents in `docs` (feed `f`) show I acted on, and when last: a comment, a
 * review, a state change (GitHub marks a thread read when you act on it). `threadOf` names the
 * thread of an issue or PR document by id, when known; otherwise its mark is the document's.
 */
export function ownReadMarks(f: Feed, docs: readonly PlainDocument[], me: string, threadOf: (targetId: string) => string | undefined): Map<string, number> {
  const out = new Map<string, number>()
  const note = (key: string, at: number): void => {
    if (at > (out.get(key) ?? -Infinity)) out.set(key, at)
  }
  const keyOf = (t: ThreadSub): string => threadKeyOf(t.repo.id, t.kind, t.number)
  const byId = (threads: readonly ThreadSub[]): Map<string, ThreadSub> => new Map(threads.map((t) => [t.id, t]))
  const forTarget = (threads: ReadonlyMap<string, ThreadSub>, id: string): string => {
    const t = threads.get(id)
    return t ? keyOf(t) : threadOf(id) ?? docMarkKey(id)
  }
  switch (f.kind) {
    case 'comments':
    case 'reviews':
      for (const d of parseDocs(baseDoc, docs)) if (d.$ownerId === me) note(keyOf(f.thread), d.$createdAt)
      break
    case 'state': {
      const threads = byId(f.threads)
      for (const d of parseDocs(eventDoc, docs)) if (d.$ownerId === me) note(forTarget(threads, d.targetId), d.$createdAt)
      break
    }
    case 'myReviews': {
      const threads = byId(f.threads)
      for (const d of parseDocs(reviewOnDoc, docs)) if (d.$ownerId === me) note(forTarget(threads, d.patchId), d.$createdAt)
      break
    }
    default:
      break
  }
  return out
}

/** `marks` plus `more`, each key at its later time; and the keys that moved. */
export function mergeReadMarks(marks: Map<string, number>, more: ReadMarks): string[] {
  const moved: string[] = []
  for (const [k, at] of more) {
    if (at > (marks.get(k) ?? -Infinity)) {
      marks.set(k, at)
      moved.push(k)
    }
  }
  return moved
}

/** The marks to drop to stay within `max`: the oldest. */
export function readMarksToDrop(marks: ReadMarks, max = MAX_READ_MARKS): string[] {
  if (marks.size <= max) return []
  return [...marks.entries()]
    .sort((a, b) => a[1] - b[1])
    .slice(0, marks.size - max)
    .map(([k]) => k)
}

export async function loadReadMarks(network: Network, me: string): Promise<Map<string, number>> {
  const head = `${prefix(network, me)}readAt:`
  const out = new Map<string, number>()
  for (const [k, v] of await idbEntries<unknown>('inbox', head)) if (typeof v === 'number' && Number.isFinite(v)) out.set(k.slice(head.length), v)
  return out
}

/** Mark read the stored unread items `marks` cover; how many. */
async function applyReadMarks(network: Network, me: string, marks: ReadMarks, stopped: () => boolean = () => false): Promise<number> {
  let n = 0
  for (const item of await loadItems(network, me)) {
    if (stopped()) break
    if (!item.read && isMarkedRead(item, marks)) {
      // The item as stored now: one dropped or cleared meanwhile is not written back.
      await idbUpdate<InboxItem>('inbox', `${prefix(network, me)}item:${item.id}`, (current) =>
        stopped() || current === undefined || current.read ? [] : [[`${prefix(network, me)}item:${item.id}`, { ...current, read: true }]],
      )
      n++
    }
  }
  return n
}

/** Store `at` as `key`'s mark unless a later one is stored (one transaction); the mark stored after. */
async function raiseReadMark(p: string, key: string, at: number, stopped: () => boolean): Promise<number> {
  let after = at
  await idbUpdate<unknown>('inbox', `${p}readAt:${key}`, (current) => {
    const prev = typeof current === 'number' && Number.isFinite(current) ? current : -Infinity
    after = Math.max(prev, at)
    // Cleared meanwhile ("Sign out & forget"): nothing is written back.
    return stopped() || after === prev ? [] : [[`${p}readAt:${key}`, after]]
  })
  return after
}

/**
 * The thread `key` ({@link threadKeyOf}) was seen at `at` (its page read): its items up to then are
 * read, now and when a later poll finds them. An earlier time never moves a mark back; the mark
 * stored is applied either way.
 */
export async function markThreadSeen(network: Network, me: string, key: string, at: number): Promise<void> {
  const p = prefix(network, me)
  // A clear of this inbox while this runs stops it: no write may bring back what it deleted.
  const epoch = clears.get(p) ?? 0
  const stopped = (): boolean => (clears.get(p) ?? 0) !== epoch
  const mark = await raiseReadMark(p, key, at, stopped)
  if (!stopped()) await applyReadMarks(network, me, new Map([[key, mark]]), stopped)
}

/** What one poll did. */
export interface PollResult {
  readonly added: number
  readonly feedsRead: number
  readonly feedsTotal: number
  readonly failed: number
  readonly subs: Subscriptions
  /** The feeds read every poll: how many, of how many repos of the `of` I belong to, and the reviews on my PRs ({@link splitPriority}). */
  readonly priority?: { readonly feeds: number; readonly repos: number; readonly of: number; readonly reviews: boolean; readonly threads?: number }
  /** How many regular polls read every other feed ({@link planRound}). */
  readonly polls?: number
  /** Every feed was read this time. */
  readonly all?: boolean
}

/** What the last poll read, as the notifications page tells it ({@link feedsNote}). */
export interface FeedsRead {
  readonly read: number
  readonly total: number
  readonly failed: number
  readonly priority?: PollResult['priority']
  readonly polls?: number
  readonly all?: boolean
}

/**
 * The notifications page's line on how fresh the inbox is: what every poll reads, how long the
 * rest takes, and that Check now reads them all.
 */
export function feedsNote(f: FeedsRead): string {
  const own = 'Your own actions never notify you.'
  const failed = f.failed > 0 ? ` ${plural(f.failed, 'feed')} could not be read; retried at the next check.` : ''
  if (f.total === 0) return own
  const polls = f.polls ?? 1
  if (polls <= 1) return `This tab reads all ${plural(f.total, 'feed')} every minute.${failed} ${own}`
  const p = f.priority
  const repos = p === undefined || p.repos === 0 ? null : p.repos < p.of ? `your ${plural(p.repos, 'busiest repo')}` : 'your repos'
  const kinds = [repos === null ? null : `new issues and pull requests in ${repos}`, p?.reviews ? 'reviews on your pull requests' : null, p?.threads ? 'comments on your latest threads' : null].filter((k) => k !== null)
  const rest = f.total - (p?.feeds ?? 0)
  const turn = `in turn, each about every ${plural(Math.ceil((polls * POLL_MS) / 60_000), 'minute')}`
  const how = kinds.length > 0 ? `: ${kinds.length > 2 ? `${kinds.slice(0, -1).join(', ')}, and ${kinds.at(-1)}` : kinds.join(' and ')} every minute, the other ${rest} ${turn}` : ` ${turn}`
  const now = rest > FULL_CHECK_MAX ? `Check now reads ${FULL_CHECK_MAX} of them at once.` : 'Check now reads all of them.'
  const last = f.all ? ' The last check read all of them.' : ''
  return `This tab reads ${plural(f.total, 'feed')}${how}. ${now}${last}${failed} ${own}`
}

const roundOffsets = new Map<string, number>()

/**
 * One poll: (re)compute subscriptions when stale, read this round's feeds past their cursors,
 * store new items and advance the cursors. A feed that fails keeps its cursor and is retried
 * next round.
 */
export async function pollOnce(
  sdk: EvoSDK,
  network: Network,
  forge: ForgeIds,
  me: string,
  /** `name`: my DPNS name, for mentions (`@name`); an id is always matched. `full`: read every feed (Check now). `open`: the thread on screen ({@link splitPriority}). */
  opts: { now?: number; refreshSubs?: boolean; stop?: () => boolean; name?: string | null; full?: boolean; open?: string | null } = {},
): Promise<PollResult> {
  const now = opts.now ?? Date.now()
  const p = prefix(network, me)
  // The poller stopped (the session locked or signed out, maybe to forget this identity): no
  // write after that may recreate what a forget clears (QW2-028). Checked before each write.
  const epoch = clears.get(p) ?? 0
  const stopped = (): boolean => opts.stop?.() === true || (clears.get(p) ?? 0) !== epoch
  const prefs = await loadPrefs(network, me)
  let subs = await loadSubs(network, me)
  const otherCollab = subs?.collab !== undefined && subs.collab !== forge.collab
  if (subs === undefined || opts.refreshSubs || otherCollab || now - subs.at > SUBS_TTL_MS) {
    subs = await computeSubscriptions(sdk, network, forge, me, prefs, now, otherCollab ? undefined : subs?.reviewIndexes)
    if (stopped()) return { added: 0, feedsRead: 0, feedsTotal: 0, failed: 0, subs }
    await idbPut('inbox', `${p}subs`, subs)
  }
  const stored = await loadItems(network, me)
  const hideWatch = hideWatchRepos(stored, now)
  // The repos already checked for having been made public: each is checked once, ever.
  const checked: Record<string, RepoPublicVerdict> = { ...((await idbGet<Record<string, RepoPublicVerdict>>('inbox', `${p}repoPublic`)) ?? {}) }
  // The hides the event feeds read, kept across polls ({@link visibleItems}).
  const hidesBefore = await loadHides(network, me)
  // Also the recent threads of my repos, for their comments ({@link withRepoThreads}; not stored),
  // never one a maintainer hid.
  const feeds = planFeeds(withRepoThreads(subs, visibleItems(stored, hidesBefore, subs), now), prefs, me, new Set(hideWatch.keys()), new Set(Object.keys(checked)))
  // When each feed was first watched (planned, not first read: a round may reach it minutes
  // later). One record for all feeds; only feeds still watched are kept. A repo's events read
  // for hides only start from its oldest new issue or PR in the inbox.
  const seenBefore = (await idbGet<Record<string, number>>('inbox', `${p}seen`)) ?? {}
  const seen: Record<string, number> = {}
  for (const f of feeds) {
    const hidesOnly = f.kind === 'state' && f.threads.length === 0 ? hideWatch.get(f.repo.id) : undefined
    seen[feedKey(f)] = seenBefore[feedKey(f)] ?? (hidesOnly !== undefined ? Math.min(hidesOnly + BACKFILL_MS, now) : now)
  }
  if (stopped()) return { added: 0, feedsRead: 0, feedsTotal: feeds.length, failed: 0, subs }
  await idbPut('inbox', `${p}seen`, seen)
  const liveReviewFeeds = new Set(feeds.flatMap((f) => (f.kind === 'reviews' ? [f.thread.id] : [])))
  const { first, rest, of } = splitPriority(feeds, subs, stored, opts.open, now)
  const { round, next, all, polls } = planRound(first, rest, roundOffsets.get(p) ?? 0, opts.full === true)
  roundOffsets.set(p, next)
  const priority = { feeds: first.length, repos: new Set(first.flatMap((f) => (f.kind === 'new' ? [f.repo.id] : []))).size, of, reviews: first.some((f) => f.kind === 'myReviews'), threads: first.filter((f) => f.kind === 'comments').length }

  const existing = new Set(stored.map((i) => i.id))
  // When I last saw each thread (its page, or my own action on it): what happened before is read.
  const marks = await loadReadMarks(network, me)
  const movedMarks = new Set<string>()
  // An issue or PR document's thread, by its id: the followed threads, and the new-item notifications.
  const threadOfDoc = new Map<string, string>(subs.threads.map((t) => [t.id, threadKeyOf(t.repo.id, t.kind, t.number)]))
  for (const i of stored) if ((i.kind === 'issue' || i.kind === 'pull') && i.target) threadOfDoc.set(i.id, threadKey(i))
  // Stored before the feed's cursor moves past the documents they came from.
  const noteOwn = async (f: Feed, docs: readonly PlainDocument[]): Promise<void> => {
    for (const k of mergeReadMarks(marks, ownReadMarks(f, docs, me, (id) => threadOfDoc.get(id)))) {
      if (stopped()) return
      marks.set(k, await raiseReadMark(p, k, marks.get(k) ?? -Infinity, stopped))
      movedMarks.add(k)
    }
  }
  let hides = hidesBefore
  let proved: boolean | null = null
  const noteHides = async (f: Feed, docs: readonly PlainDocument[]): Promise<void> => {
    if (f.kind !== 'state' || f.type !== 'event') return
    // A failed read keeps what the last one found.
    if (proved === null) proved = await contractHasProperty(sdk, forge.community, DOC.event, EVENT_AS_MAINTAINER).catch(() => hidesBefore.proved)
    hides = withHides(hides, f, docs, proved)
  }
  let added = 0
  let failed = 0
  let backfills = 0
  let backfillsFailed = 0
  const joined: InboxItem[] = []
  const name = opts.name ?? null
  const store = async (items: readonly InboxItem[]): Promise<void> => {
    for (const it of items) {
      if (stopped()) return
      if (existing.has(it.id)) continue
      existing.add(it.id)
      if ((it.kind === 'issue' || it.kind === 'pull') && it.target) threadOfDoc.set(it.id, threadKey(it))
      await idbPut('inbox', `${p}item:${it.id}`, !it.read && isMarkedRead(it, marks) ? { ...it, read: true } : it)
      added++
      // A new issue or PR that mentions me: I follow it from then on, as GitHub subscribes a
      // mentioned user (its id is the item's: the issue or patch document).
      if (it.reason === 'mention' && (it.kind === 'issue' || it.kind === 'pull')) {
        await noteParticipation(network, me, it.id, 'mentioned', it.at)
        joined.push(it)
      }
    }
  }
  const said = (await idbGet<Record<string, number>>('inbox', `${p}access`)) ?? {}
  const access = accessItems(subs, me, said, now)
  if (access.length > 0) {
    await store(access)
    if (!stopped()) await idbPut('inbox', `${p}access`, { ...said, ...Object.fromEntries(access.map((i) => [i.repo.id, i.at])) })
  }
  for (const f of round) {
    // A repo checked once for having been made public, with no cursor: its verdict is kept.
    if (f.kind === 'repoPublic') {
      try {
        const { items, verdict } = await repoPublicItems(sdk, forge, f.repo, me)
        await store(items)
        if (verdict !== null && !stopped()) {
          checked[f.repo.id] = verdict
          await idbPut('inbox', `${p}repoPublic`, checked)
        }
      } catch {
        failed++
      }
      if (stopped()) break
      continue
    }
    const fk = feedKey(f)
    const key = `${p}cursor:${fk}`
    const start = initialCursor(f, seen[fk] ?? now)
    const kept = asCursor(await idbGet<unknown>('inbox', key))
    // A repo's state changes read for my own marks alone resume no more than a week back: a cursor
    // left from when a thread there was followed may be months old, and older marks change nothing.
    const cursor = kept !== undefined && f.kind === 'state' && f.type === 'transition' && f.threads.length === 0 && kept.at < now - BACKFILL_MS ? { at: now - BACKFILL_MS } : kept ?? start
    // The S2 feed after per-PR review feeds (an earlier build, or a contract without S2): what
    // each PR's feed already read is not stored again, so a pruned notification stays gone.
    const oldReviews = f.kind === 'myReviews' ? await oldReviewCursors(p, liveReviewFeeds) : new Map<string, Cursor>()
    // A repo's state feed is shared by its threads: a thread that joined it after the cursor
    // moved past its events is read once from its own history (L-17).
    if (f.kind === 'state') {
      const coverKey = `${p}covered:${fk}`
      // The threads this feed has answered for, kept after a thread leaves the watch set (it is
      // not re-read when it returns). A feed read by an earlier build has no record: its current
      // threads are taken as covered, so an upgrade re-reads nothing and never brings back pruned
      // notifications as unread. The price: a thread that joined just before the upgrade, after
      // the feed passed its events, is not backfilled (as before this fix).
      const record = await idbGet<Record<string, number>>('inbox', coverKey)
      const covered: Record<string, number> = record ?? (cursor === start ? {} : Object.fromEntries(f.threads.map((t) => [t.id, 0])))
      // Written even empty: a feed read for hides only (no threads) that later gains a thread
      // backfills it, rather than taking it as covered by an earlier build.
      let changed = record === undefined
      for (const t of f.threads) {
        if (covered[t.id] === undefined || covered[t.id]! < 0) {
          // Null when the feed has not read past the thread's start (always so before its
          // first read): the read below answers for it.
          const q = backfillQuery(forge, f, t, cursor, start.at)
          if (q !== null) {
            if (backfills >= BACKFILL_BUDGET) continue
            backfills++
            try {
              const inWindow = backfillWindow(t, cursor, start.at)
              const docs = (await queryDocumentsWithProof(sdk, q)).documents.filter((d) => inWindow(typeof d['$createdAt'] === 'number' ? d['$createdAt'] : 0))
              await noteHides(f, docs)
              await noteOwn({ ...f, threads: [t] }, docs)
              await store(toItems({ ...f, threads: [t] }, docs, me, name))
            } catch {
              // Retried next poll; given up after BACKFILL_TRIES (a count below zero).
              backfillsFailed++
              const tries = (covered[t.id] ?? 0) - 1
              covered[t.id] = tries <= -BACKFILL_TRIES ? now : tries
              changed = true
              continue
            }
          }
          covered[t.id] = now
          changed = true
        }
      }
      if (changed && !stopped()) await idbPut('inbox', coverKey, pruneCovered(covered, f.threads))
    }
    let docs: PlainDocument[]
    let feed: Feed = f
    try {
      docs = (await queryDocumentsWithProof(sdk, feedQuery(forge, f, cursor))).documents
      // The S2 feed's reviews on PRs past the thread cap: their PRs are read before the cursor
      // moves (a failed read retries the page).
      if (f.kind === 'myReviews') feed = await withReviewedThreads(sdk, forge, f, docs)
      // A bundle's items are read before the cursor moves past it (a failed read retries the page).
      if (f.kind === 'madePublic') await store(await madePublicItems(sdk, forge, f.repo, docs, me))
    } catch {
      failed++
      continue
    }
    if (stopped()) break
    const unread = oldReviews.size === 0 ? docs : docs.filter((d) => !readByOldFeed(d, oldReviews))
    await noteHides(feed, docs)
    await noteOwn(feed, docs)
    const found = toItems(feed, unread, me, name)
    await store(found)
    if (stopped()) break
    // A comment that mentions me: I follow its thread from then on, as for an issue or PR that does
    // (a thread of my repo's that I only watched stays followed once it leaves the recent ones).
    if (feed.kind === 'comments') {
      for (const it of found) if (it.reason === 'mention' && !stopped()) await noteParticipation(network, me, feed.thread.id, 'mentioned', it.at)
    }
    const page = parseDocs(baseDoc, docs).map((d) => ({ at: d.$createdAt, id: d.$id }))
    const next = advanceCursor(cursor, page, feedLimit(f))
    await idbPut('inbox', key, next)
    if (f.kind === 'myReviews' && docs.length < feedLimit(f) && !stopped()) await idbPut('inbox', `${p}${S2_CAUGHT_UP}`, now)
    // The per-PR review cursors an earlier read left on PRs this feed reads (mine): dropped once it
    // is wholly past them all (not inside the block of the last one). A PR I only follow keeps its
    // cursor for when its own feed is planned again; idle ones are pruned with the others.
    const mineRead = new Set([...(feed.kind === 'myReviews' ? feed.threads.filter((t) => has(t, 'author')).map((t) => t.id) : []), ...parseDocs(reviewOnDoc, docs).map((d) => d.patchId)])
    const taken = [...oldReviews].filter(([id]) => mineRead.has(id))
    const lastOld = Math.max(...taken.map(([, c]) => c.at))
    if (taken.length > 0 && (next.at > lastOld || (next.at === lastOld && next.afterId === undefined)) && !stopped()) {
      await idbBatch('inbox', taken.map(([id]) => [`${p}cursor:reviews:${id}`, undefined] as const))
    }
  }
  if (added > 0 && !stopped()) {
    for (const id of itemsToDrop(await loadItems(network, me))) await idbDelete('inbox', `${p}item:${id}`)
  }
  // Only against a whole subscription set: a thread a failed source left out is still followed.
  if (subs.incomplete === undefined && !stopped()) await pruneThreadCursors(p, new Set(Object.keys(seen)), feeds.some((f) => f.kind === 'myReviews'), now, stopped)
  if (hides !== hidesBefore && !stopped()) await idbPut('inbox', `${p}hides`, pruneHides(hides))
  // A mark made on an issue or PR document before its thread was known moves to the thread, so the
  // thread's other items (comments, state changes) are read up to it too.
  for (const [k, at] of [...marks]) {
    const thread = k.startsWith('doc:') ? threadOfDoc.get(k.slice(4)) : undefined
    if (thread !== undefined && at > (marks.get(thread) ?? -Infinity)) {
      marks.set(thread, at)
      movedMarks.add(thread)
    }
  }
  for (const k of movedMarks) {
    if (stopped()) break
    // A page that marked the thread meanwhile keeps its later time.
    await raiseReadMark(p, k, marks.get(k) ?? -Infinity, stopped)
  }
  // The marks as stored now (a page may have marked a thread during this poll, after the items
  // it found were stored unread): every stored item they cover is read. Every poll, so an item
  // write that failed before is retried.
  if (!stopped()) await applyReadMarks(network, me, await loadReadMarks(network, me), stopped)
  // Pruned by the marks as stored now, each deleted only if no page raised it meanwhile.
  if (marks.size > MAX_READ_MARKS && !stopped()) {
    const current = await loadReadMarks(network, me)
    for (const k of readMarksToDrop(current)) {
      if (stopped()) break
      const at = current.get(k)
      await idbUpdate<unknown>('inbox', `${p}readAt:${k}`, (v) => (v === at ? [[`${p}readAt:${k}`, undefined]] : []))
    }
  }
  // A thread joined by a mention is followed at once (QW3-050): the stored subscriptions say so
  // now, as the Mentioned filter does, instead of after the next recompute.
  if (joined.length > 0 && !stopped()) {
    subs = followMentions(subs, joined)
    await idbPut('inbox', `${p}subs`, subs)
  }
  return { added, feedsRead: round.length - failed, feedsTotal: feeds.length, failed: failed + backfillsFailed, subs, priority, polls, all }
}

/** The roles whose repos' recent threads I follow ({@link withRepoThreads}): a member who acts on them. */
const REPO_THREAD_REASONS: ReadonlySet<RepoReason> = new Set<RepoReason>(['owner', 'maintainer', 'writer', 'triage'])
/** How far back a repo's new issues and PRs are followed for their comments. */
export const REPO_THREAD_WINDOW_MS = 14 * 24 * 60 * 60_000
/** How many of them at most, the newest first; and how many of one repo's (a busy repo leaves room for the rest). */
export const MAX_REPO_THREADS = 10
export const MAX_REPO_THREADS_PER_REPO = 5

/**
 * `subs` also following the newest issues and PRs opened in the repos I own or belong to (the new
 * issue and PR notifications in `items`), for their comments and state changes, as GitHub's
 * watching does for a repo's members: someone's comment there, a mention of me in it, reaches me
 * though I never took part. Computed for each poll, never stored: the stored subscriptions and
 * the reason filters stay what I took part in.
 */
export function withRepoThreads(subs: Subscriptions, items: readonly InboxItem[], now: number): Subscriptions {
  const repos = new Map(subs.repos.filter((r) => REPO_THREAD_REASONS.has(r.reason)).map((r) => [r.repo.id, r.repo]))
  const followed = new Set(subs.threads.map((t) => t.id))
  const perRepo = new Map<string, number>()
  const extra: ThreadSub[] = []
  for (const it of [...items].sort((a, b) => b.at - a.at)) {
    if (extra.length >= MAX_REPO_THREADS || it.at < now - REPO_THREAD_WINDOW_MS) break
    const repo = repos.get(it.repo.id)
    const n = perRepo.get(it.repo.id) ?? 0
    if ((it.kind !== 'issue' && it.kind !== 'pull') || it.target === undefined || repo === undefined || followed.has(it.id) || n >= MAX_REPO_THREADS_PER_REPO) continue
    followed.add(it.id)
    perRepo.set(it.repo.id, n + 1)
    extra.push({ id: it.id, kind: it.target.kind, number: it.target.number, title: it.target.title, repo, reason: 'watching', reasons: ['watching'], since: it.at, author: it.actor })
  }
  return extra.length === 0 ? subs : { ...subs, threads: [...subs.threads, ...extra] }
}

/**
 * `subs` following the issues and PRs that mentioned me (`items`, each the issue or patch
 * document): a thread already followed gains the reason, a new one is added from the item, as
 * {@link computeSubscriptions} would add it from this browser's participation record.
 */
export function followMentions(subs: Subscriptions, items: readonly InboxItem[]): Subscriptions {
  const threads = [...subs.threads]
  for (const it of items) {
    if (it.target === undefined) continue
    const i = threads.findIndex((t) => t.id === it.id)
    const prev = threads[i]
    if (prev !== undefined) {
      const reasons = prev.reasons ?? [prev.reason]
      threads[i] = { ...prev, since: Math.min(prev.since, it.at - 1), reasons: reasons.includes('mentioned') ? reasons : [...reasons, 'mentioned'] }
    } else {
      threads.push({ id: it.id, kind: it.target.kind, number: it.target.number, title: it.target.title, repo: it.repo, reason: 'mentioned', reasons: ['mentioned'], since: it.at - 1, author: it.actor })
    }
  }
  threads.sort((a, b) => b.since - a.since)
  return { ...subs, threads: threads.slice(0, MAX_THREADS), droppedThreads: subs.droppedThreads + Math.max(0, threads.length - MAX_THREADS) }
}

/**
 * The "What this browser watches" counts (QW3-050): each thread counted under every reason it is
 * followed for, as the inbox's reason filters match it, not only its strongest one.
 */
export function watchCounts(subs: Subscriptions): { readonly member: number; readonly watched: number; readonly starred: number; readonly joined: number; readonly addressed: number; readonly seen: number } {
  return {
    member: subs.repos.filter((r) => r.reason !== 'starred' && r.reason !== 'watched').length,
    watched: subs.repos.filter((r) => r.reason === 'watched').length,
    starred: subs.repos.filter((r) => r.reason === 'starred').length,
    joined: subs.threads.filter((t) => has(t, 'author', 'commented')).length,
    addressed: subs.threads.filter((t) => has(t, 'assigned', 'review-requested')).length,
    seen: subs.threads.filter((t) => has(t, 'reviewed', 'mentioned')).length,
  }
}

// ---------------------------------------------------------------------------
// Threads (QW-066): the inbox lists one row per issue, PR or repo's pushes, as GitHub does
// ---------------------------------------------------------------------------

/** The items of one thread (an issue, a PR, or a repo's pushes), newest first. */
export interface InboxThread {
  readonly key: string
  readonly repo: RepoLite
  readonly target?: InboxItem['target']
  /** Newest first; never empty. */
  readonly items: readonly InboxItem[]
  readonly unread: number
}

/** An issue's or PR's thread key ({@link threadKey}). */
export function threadKeyOf(repoId: string, kind: 'issue' | 'pull', number: number): string {
  return `${repoId}:${kind}:${number}`
}

/** The thread an item belongs to (a repo's being made public, adding me, or each person ready to join it, is its own, apart from its pushes). */
export function threadKey(item: InboxItem): string {
  if (item.target) return threadKeyOf(item.repo.id, item.target.kind, item.target.number)
  if (item.access === true) return accessThreadKey(item.repo.id)
  if (item.joins === true) return `${item.repo.id}:join:${item.actor}`
  return item.kind === 'repoPublic' ? `${item.repo.id}:repoPublic` : `${item.repo.id}:push`
}

/** `items` as threads, the one with the newest item first; each thread's items newest first. */
export function groupThreads(items: readonly InboxItem[]): InboxThread[] {
  const by = new Map<string, InboxItem[]>()
  for (const i of items) {
    const k = threadKey(i)
    const list = by.get(k)
    if (list === undefined) by.set(k, [i])
    else list.push(i)
  }
  return [...by.entries()]
    .map(([key, list]) => {
      const sorted = [...list].sort((a, b) => b.at - a.at)
      const newest = sorted[0] as InboxItem
      // The newest item's title is the thread's (an edit renames it).
      const target = newest.repo.private && newest.target !== undefined && isPrivateThreadTitle(newest.target.title)
        ? { ...newest.target, title: privateThreadTitle(newest.target.kind) }
        : newest.target
      return { key, repo: newest.repo, ...(target ? { target } : {}), items: sorted, unread: sorted.filter((i) => !i.read).length }
    })
    .sort((a, b) => (b.items[0] as InboxItem).at - (a.items[0] as InboxItem).at)
}

/**
 * How far back a thread's headline looks within its newest actor's run of items: a review and the
 * inline comments written after it, a comment and the close or merge it came with.
 */
export const HEADLINE_BURST_MS = 10 * 60_000

/** State changes that say where a thread stands (a label, an assignee or a retarget does not). */
const HEADLINE_STATES: ReadonlySet<string> = new Set(['reopened', 'marked draft', 'marked ready for review'])

/**
 * How much an item says about its thread: a verdict, merge or close; then something addressed to me;
 * then another review, a new issue or PR, or a state it reached; a comment or a label least.
 */
function headlineWeight(i: InboxItem): number {
  if (i.kind === 'review' && /approved|requested changes/.test(i.what)) return 4
  if (i.kind === 'state' && (i.what === 'merged' || i.what === 'closed')) return 4
  if (i.reason !== undefined && i.reason !== 'author') return 3
  if (i.kind === 'state') return HEADLINE_STATES.has(i.what) ? 2 : 1
  return i.kind === 'comment' ? 1 : 2
}

/**
 * The item a thread's row names: the weightiest of its newest actor's latest run (no one else's
 * item between, within {@link HEADLINE_BURST_MS} of the newest, none read when the newest is not),
 * the newest of equals. So a review
 * that requested changes heads its row, not the inline comment written a moment after it.
 */
export function headlineItem(thread: InboxThread): InboxItem {
  const newest = thread.items[0] as InboxItem
  let best = newest
  for (const i of thread.items.slice(1)) {
    if (i.actor !== newest.actor || newest.at - i.at > HEADLINE_BURST_MS || (i.read && !newest.read)) break
    if (headlineWeight(i) > headlineWeight(best)) best = i
  }
  return best
}

// What the subscriptions are read from: repos owned, stars, issues and PRs opened, comments,
// watches, and reviews (this browser's record of them).
const PARTICIPATION_TYPES: ReadonlySet<string> = new Set([DOC.repo, DOC.issue, DOC.patch, DOC.comment, DOC.watch, DOC.star, DOC.review])

/**
 * Whether a write of this kind (`create:comment`, `delete:watch`, …) changes what the writer is
 * subscribed to (a thread they took part in, a repo they watch or star), so the inbox recomputes
 * its subscriptions at once instead of on its next refresh ({@link SUBS_TTL_MS}).
 */
export function refreshesSubscriptions(kind: string): boolean {
  const [verb, type] = kind.split(':')
  return (verb === 'create' || verb === 'delete') && type !== undefined && PARTICIPATION_TYPES.has(type)
}

/** Whether a write of this kind changes who waits to be added to a repo (a member added or removed). */
export function changesMembers(kind: string): boolean {
  const [, type] = kind.split(':')
  return type === DOC.maintainer || type === DOC.writer
}

// ---------------------------------------------------------------------------
// Reason filters (QW2-056): Assigned, Participating, Mentioned, Review requested, as GitHub's
// ---------------------------------------------------------------------------

export type InboxFilter = 'assigned' | 'participating' | 'mentioned' | 'review-requested'

export const INBOX_FILTERS: readonly { readonly id: InboxFilter; readonly label: string; readonly none: string }[] = [
  { id: 'assigned', label: 'Assigned', none: 'Nothing assigned to you' },
  { id: 'participating', label: 'Participating', none: 'Nothing you take part in' },
  { id: 'mentioned', label: 'Mentioned', none: 'No mentions' },
  { id: 'review-requested', label: 'Review requested', none: 'No review requests' },
]

const ITEM_REASON: Readonly<Record<ItemReason, ThreadReason>> = { assign: 'assigned', review_requested: 'review-requested', mention: 'mentioned', author: 'author' }

/** The subscribed threads by {@link threadKey}, for {@link threadReasons}. */
export function subsByThread(subs: Subscriptions | null): Map<string, ThreadSub> {
  return new Map((subs?.threads ?? []).map((t) => [`${t.repo.id}:${t.kind}:${t.number}`, t]))
}

/** Why I get a thread's notifications: every reason I follow it, and each item's own. */
export function threadReasons(thread: InboxThread, subs: ReadonlyMap<string, ThreadSub>): Set<ThreadReason> {
  const sub = subs.get(thread.key)
  const out = new Set<ThreadReason>(sub === undefined ? [] : sub.reasons ?? [sub.reason])
  for (const i of thread.items) if (i.reason !== undefined) out.add(ITEM_REASON[i.reason])
  return out
}

/** Whether a thread passes a reason filter: Participating is any part I took (not a repo I only watch). */
export function matchesFilter(reasons: ReadonlySet<ThreadReason>, filter: InboxFilter): boolean {
  if (filter === 'participating') return reasons.size > 0
  return reasons.has(filter)
}
