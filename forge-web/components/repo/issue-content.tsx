'use client'

/**
 * IssueContent — the issue detail (`platform-parity-spec.md` §1.2): folded state header, the
 * author's body, the merged comment/event timeline, a comment composer with Write / Preview,
 * close / reopen, the label picker, the assignee picker, and edits of the title, the body and
 * one's own comments (marked "edited"). Every write shows its pre-sign cost and a confirm.
 *
 * Who may do what (`forge-v2.md` §3): the author closes and reopens their own issue with an
 * `authorEvent` and edits their own documents (a replace); maintainers and writers close,
 * reopen, label and assign with an `event`. Consensus refuses anyone else, so the controls are
 * offered only to them. An assignment names the assignee in `value` (the fold) and `refId` (the
 * sparse `addressee` index that answers "assigned to me").
 *
 * The page is one composite read (`loadIssueThread`): the issue, its comments and events, the
 * label definitions, the members and the authors' names under one proof.
 */

import { SignedOutComposer, useSignedOut } from '@/components/repo/signed-out-composer'
import { Byline } from '@/components/repo/byline'
import { useMirrorTrust } from '@/hooks/use-mirror-trust'
import { trustedOrigin } from '@/lib/repo/provenance'
import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react'
import { CheckCircle2, CircleDot, CircleSlash, GitPullRequest, Milestone, Pencil, Pin, Tag, UserPlus } from 'lucide-react'
import { STATE_FILL, STATE_TEXT } from '@/lib/design/state'
import { namedAction, stateChangeTitle } from '@/lib/spend-toast'
import { threadAuthorIds } from '@/lib/repo/bots'
import { LinkedPulls, namedClosingPull, useIssueBacklinks, useNamedClosingPulls, type IssueBacklinks } from '@/components/repo/linked-pulls'
import type { NamedPull } from '@/lib/repo/closing-pull'
import { closedIn } from '@/lib/view/cross-refs'
import { readDuplicatesOf } from '@/lib/view/issues-view'
import type { LinkingPulls, RepoRef, TransitionView } from '@/lib/repo'
import type { RepoHome, IssueThread, MembersOnlyTarget, TimelineItem } from '@/lib/view'
import { commentDraftKey, commentEditDraftKey, discardedEdits, editDraftKey, useDraftText, useEditDraft } from '@/lib/view/draft-text'
import { ACL_NAME, ARCHIVED_REASON, isMembersOnlyTarget, issueWriteShows, loadIssueOrMembersOnly, readTargetUntil, repliesNotShown } from '@/lib/view'
import { NO_LETTER_ASK, forwardText, notPublic, publicTextOf, quotesMembersText } from '@/lib/view/audience'
import { cn } from '@/lib/utils'
import { AudienceChip, AudienceMark, AudienceWarnings, MEMBERS_CARD, MEMBERS_CARD_HEADER, closeWithComment, letterThreadOf, useAudienceWarnings, useComposerAudience, useMembersTexts, useQuoteGate, warningName } from '@/components/repo/audience'
import { ForwardButton } from '@/components/repo/letter-picker'
import { MembersOnlyThread } from '@/components/repo/members-only-thread'
import { readDuplicateTargets } from '@/lib/view/issues-view'
import { closeWhyOf, closedAsWords, closedSkipped } from '@/lib/view/close-reason'
import type { ClosedAs } from '@/lib/rules/transition'
import { CloseIssueButton } from '@/components/repo/close-issue-button'
import { commentEditDrops } from '@/lib/view/issues-view'
import { totalHidden, type LetterFacts } from '@/lib/repo/private-content'
import type { ParentLetter } from '@/lib/rules/letters'
import { ISSUE_LOCK, ISSUE_UNLOCK } from '@/lib/rules/transition'
import { RoleOracle, trustedUpstreamNumber } from '@/lib/rules/v2'
import {
  commentFirsts,
  createComment,
  defineLabel,
  deleteComment,
  ensureStandardLabels,
  eventFirsts,
  offeredStandardLabels,
  standardLabelsToDefine,
  type LabelDef,
  readViewerPermissions,
  repoContractIds,
  contentKey,
  repoKey,
  setAssignee,
  setLabel,
  setMilestone,
  setThreadFlag,
  setLock,
  LOCKED_REASON,
  lockedOut,
  setTargetState,
  updateComment,
  updateTarget,
} from '@/lib/repo'
import type { Holdings } from '@/lib/rules'
import { capabilitiesOf } from '@/lib/rules/roles'
import { RoleLimitNote } from '@/components/repo/role-limit-note'
import { SupersededWriteError, UnconfirmedWriteError, previewCreate, previewDelete, sumPreviews, withAddressee, type CostPreview as Cost } from '@/lib/sdk'
import { useSdk } from '@/hooks/use-sdk'
import { usePersonLabels } from '@/hooks/use-dpns-name'
import { useAsync } from '@/hooks/use-async'
import { useCountsFollow, useStaleWhenShown } from '@/hooks/use-stale-when-shown'
import { useMarkThreadSeen, useThreadNewsAt } from '@/hooks/use-inbox'
import { threadSeenAt } from '@/lib/view/thread-seen'
import { useIntent } from '@/hooks/use-intent'
import { useFirstWrite } from '@/hooks/use-first-write'
import { repoHref, useParam, type RepoAddress } from '@/hooks/use-query-param'
import { pullHref, useRepoLinks } from '@/components/repo/target-href'
import { importedUrlOf } from '@/lib/view/ref-targets'
import { CopyLinkButton } from '@/components/ui/copy-link'
import { readUntil, retryWhileMissing } from '@/lib/view/retry'
import { useAuth } from '@/contexts/auth-context'
import { useWriteGuard } from '@/hooks/use-write-guard'
import { TargetNotFound } from '@/components/repo/number-content'
import { CommentOwnActions, Timeline, type CommentSlots, type CrossRefItem, type TimelineRef } from '@/components/repo/timeline'
import { MarkdownView, type MarkdownLinks } from '@/components/markdown-view'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { Field, Input } from '@/components/ui/input'
import { CostPreview } from '@/components/ui/cost-preview'
import { EmptyState, ErrorState, LoadingBlock } from '@/components/ui/states'
import { EditedMarker, withDiscardedEdit } from '@/components/repo/issue-bits'
import { MarkdownEditor } from '@/components/repo/markdown-editor'
import { AgentsSection, useRequestsOutsideAccess } from '@/components/repo/agents-section'
import type { AgentRequest } from '@/lib/rules/agent-request'
import type { Membership } from '@/lib/rules/v2'

import { AssigneePicker, LabelPicker, MilestonePicker, SidebarSection, applySetChange, assigneesConfirm, labelsConfirm, setChangeShows, stateToggleLabel, type SetChange } from '@/components/repo/target-rail'
import { readMilestones } from '@/lib/repo/milestones'
import { EventValuesNote, HiddenNote } from '@/components/repo/hidden-note'
import { PinnedBadge } from '@/components/repo/pinned-badge'
import { LockToggle, LockedBanner, lockConfirm, lockStateText, lockViewerOf } from '@/components/repo/locked-banner'
import { BodyCounter, PrivateComposeNote, SealedLimit, composeCost, editCost, privateComposeBlock } from '@/components/repo/private-compose'
import { LongBodyNote, longEditBlock, useLongCompose, type LongCompose } from '@/components/repo/long-body'
import { BODY_MAX, utf8Length } from '@/lib/view/issue-query'
import { numberLabel, shownUpstreamNumber } from '@/lib/view/upstream'
import { HiddenBanner, HideMenu, HideThreadControl, hideConfirm, hideCost, useThreadModeration } from '@/components/repo/moderation'
import { setHidden } from '@/lib/repo/moderation'
import { moderationBlocked } from '@/lib/repo/moderation-fold'
import { isHiddenByHide } from '@/lib/view/issues-view'
import type { HideReason } from '@/lib/rules/moderation'
import { AuthorRolesProvider } from '@/components/repo/author-roles'
import { MakeOthersPublicButton, MakePublicBundleDialog, MakePublicButton, bundleable, makePublicWords, useQuotedMembersPost } from '@/components/repo/make-public'
import { BundleAlertsNote, EarlierVersions, EditedAfterPublicNote, MadePublicBy, PublicEditHint, editIsPublic } from '@/components/repo/made-public'
import type { BundleRequest } from '@/lib/repo/make-public-bundle'
import { makePostPublic, provenanceOf } from '@/lib/repo/make-public-writes'
import { EmbargoPanel, embargoShows } from '@/components/repo/embargo-panel'
import { ItemBoards } from '@/components/repo/boards/item-boards'

/** No requests or members yet (stable empty inputs for the request flags). */
const NO_REQUESTS: readonly AgentRequest[] = []
const NO_MEMBERS: readonly Membership[] = []

/** The write the confirm dialog is about to sign. */
type Pending =
  /**
   * Close or reopen; with `comment`, the composer's text is posted first ("Close with comment",
   * QW2-008); a close says why (`closedAs`, QW-069: completed unless the menu said otherwise).
   */
  | { kind: 'state'; comment?: string; closedAs?: ClosedAs }
  /** The label picker's change, applied together behind one confirm (QW2-046). */
  | { kind: 'labels'; change: SetChange; define?: readonly LabelDef[] }
  | { kind: 'assignees'; change: SetChange }
  | { kind: 'flag'; flag: 'pin' | 'lock'; on: boolean }
  | { kind: 'milestone'; title: string | null }
  | { kind: 'defineLabel'; name: string; color: string; description: string; apply: boolean }
  | { kind: 'editIssue'; title: string; body: string }
  | { kind: 'editComment'; id: string; body: string }
  | { kind: 'deleteComment'; id: string }
  /** The author makes the issue (`id` null) or their comment `id` public; `quoted`: the quote check's warning (DESIGN §4.6). */
  | { kind: 'makePublic'; id: string | null; quoted: string | null; letter: boolean }
  /**
   * A maintainer hides (or unhides) a comment, or with `item` null the issue (RC2 MOD); hiding the
   * issue may also close and lock it, as separate writes after the hide.
   */
  | { kind: 'hide'; item: string | null; what: 'comment' | 'issue'; reason: HideReason | null; hide: boolean; closeAndLock?: boolean }
  | null

/** Bytes a body may hold (the `body` schema: 5,120). */

export function IssueContent({ home, addr, number }: { home: RepoHome; addr?: RepoAddress; number: number }): JSX.Element {
  const { sdk, ready, network } = useSdk(repoContractIds(home.repo))
  const { identity, signer, locked } = useAuth()
  const signedOut = useSignedOut()
  const guard = useWriteGuard()

  // Just created here: a node that has not applied the block yet answers "not found", so keep
  // asking for a few seconds rather than telling the author their issue does not exist.
  const justCreated = useParam('created') === '1'
  // After a write the page re-reads until the write shows (`refresh(expect)`), as the PR page does
  // (L-77): a node a block behind answers without it, and one plain re-read would drop it from
  // view (a posted comment missing until a reload). Expectations accumulate until one read
  // satisfies them all; a newer read aborts the older one's polling.
  const expectations = useRef<((t: IssueThread) => boolean)[]>([])
  const current = useRef<{ aborted: boolean }>({ aborted: false })
  // Replies posted from the members-only page (a thread this reader cannot open), waited for alike.
  const replies = useRef<string[]>([])
  // What someone else did, waited for by the next read only.
  const news = useRef<((t: IssueThread) => boolean) | null>(null)
  // What the page shows, kept when a re-read it started by itself fails.
  const issueKey = `${contentKey(home.repo)}:${number}`
  const keep = useRef<{ readonly key: string; readonly thread: IssueThread | MembersOnlyTarget } | null>(null)
  const { data: read, loading, error, reload } = useAsync<IssueThread | MembersOnlyTarget | null>(
    async (stop) => {
      const kept = keep.current?.key === issueKey ? keep.current.thread : null
      keep.current = null
      current.current.aborted = true
      const own = { aborted: false }
      current.current = own
      // Stopped by a newer read, or by useAsync (deps changed, or the page unmounted).
      const signal = { get aborted() { return own.aborted || stop.aborted } }
      const remote = news.current
      news.current = null
      const want = [...expectations.current, ...(remote ? [remote] : [])]
      const load = (): Promise<IssueThread | MembersOnlyTarget | null> => loadIssueOrMembersOnly(sdk!, home.repo, number, network)
      const first =
        (await retryWhileMissing(load, justCreated ? 8 : 0, undefined, signal).catch((e: unknown) => {
          if (kept === null) throw e
          return kept
        })) ?? kept
      // A members-only issue this reader cannot open: re-read only for a reply posted from it.
      if (first !== null && isMembersOnlyTarget(first)) {
        const t = await readTargetUntil(first, load, replies.current, signal)
        if (!signal.aborted) replies.current = repliesNotShown(t, replies.current)
        return t
      }
      if (first === null || want.length === 0) return first
      // A re-read that fails keeps the thread just read rather than replacing the page with an error.
      const reread = (): Promise<IssueThread | null> => load().then((t) => (isMembersOnlyTarget(t) ? first : t)).catch(() => first)
      const t = await readUntil(reread, want, { signal, first })
      if (!signal.aborted && t !== null) expectations.current = expectations.current.filter((w) => !w(t))
      return t
    },
    [ready, contentKey(home.repo), number, network],
    { enabled: ready && sdk !== null && Number.isFinite(number) },
  )
  // The thread this reader can read (null too for a members-only issue it cannot open).
  const data = read === null || isMembersOnlyTarget(read) ? null : read
  // Read here: its notifications are read too.
  const seenAt = useMemo(() => threadSeenAt(read), [read])
  useMarkThreadSeen(home.repo.repoId, 'issue', number, seenAt)
  const refresh = useCallback(
    (want?: (t: IssueThread) => boolean) => {
      if (want) expectations.current.push(want)
      reload()
    },
    [reload],
  )
  // Commented on or closed by someone else while the page is open, or while it was in the
  // background: read it again. A re-read nobody asked for that fails leaves the page as it is.
  const thread = useRef<IssueThread | MembersOnlyTarget | null>(null)
  thread.current = read
  const rereadQuietly = useCallback(() => {
    keep.current = thread.current === null ? null : { key: issueKey, thread: thread.current }
    reload()
  }, [reload, issueKey])
  const newsAt = useThreadNewsAt(home.repo.repoId, 'issue', number)
  const newsRead = useRef(0)
  useEffect(() => {
    if (newsAt === null || seenAt === null || newsAt <= seenAt || newsAt <= newsRead.current) return
    newsRead.current = newsAt
    news.current = (t) => (threadSeenAt(t) ?? 0) >= newsAt
    rereadQuietly()
  }, [newsAt, seenAt, rereadQuietly])
  useStaleWhenShown(rereadQuietly, ready)
  useCountsFollow(home.repo, issueKey, read === null ? null : isMembersOnlyTarget(read) ? read.open : read.issue.state.open)

  // Who may mirror: an imported item of theirs shows its original author and date (FG-6).
  const trust = useMirrorTrust(home.repo)
  // A current maintainer/writer document (seeded by the composite above: no extra read).
  const holdings = useAsync<Holdings | null>(
    () => readViewerPermissions(sdk!, home.repo, identity!, network),
    [ready, repoKey(home.repo), identity ?? '', network, data === null ? 0 : 1],
    { enabled: ready && sdk !== null && identity !== null && data !== null },
  )

  // What this viewer may do as a member (RC2 roles: a triage member labels, assigns, closes and
  // locks; a reader none of it). An author keeps the author's own abilities whatever the role.
  const caps = capabilitiesOf(holdings.data?.role ?? null)
  // The repo's milestones, for the picker: read for those who can set one.
  const canSetMilestone = caps.canMilestone
  const milestones = useAsync(
    () => readMilestones(sdk!, home.repo),
    [ready, repoKey(home.repo), canSetMilestone ? 1 : 0],
    { enabled: ready && sdk !== null && canSetMilestone },
  )

  // Who the comment is for (DESIGN §10): the issue's audience, or Members when picked.
  // A message to specific people re-lists its people for every reply (DESIGN D26), and so does a
  // forwarded one ("Forward to…": the comment answers it, so none of its people are left out).
  const [forwarded, setForwarded] = useState<ParentLetter | null>(null)
  const issueView = data?.issue
  const letterThread = useMemo(() => {
    const t = letterThreadOf([issueView])
    return forwarded === null ? t : { ...t, parents: [...t.parents, forwarded] }
  }, [issueView, forwarded])
  const audience = useComposerAudience(home, {
    parent: data?.issue.audience ?? 'public',
    members: data?.members ?? null,
    maintainer: holdings.data?.maintain === true,
    thread: letterThread,
    writtenWhilePrivate: data?.issue.writtenWhilePrivate === true,
  })
  // To specific people: who it goes to, as the picker asked, and the message it forwards.
  const letterAsk = audience.audience === 'specificPeople' ? { letter: audience.letter, ...(forwarded !== null ? { letterParents: [forwarded] } : {}) } : {}
  // Members-only text on this page, and all this tab has opened in the repo: a public post that
  // repeats it asks first (product H8), and a draft that quotes it is never kept on disk.
  const pageTexts = useMemo(() => (data === null ? [] : membersTextsOf(data)), [data])
  const membersTexts = useMembersTexts(home.repo.repoId, pageTexts)
  // The unsent comment survives a reload (never stored for a private repo, nor while members-only),
  // decided for each new text: one that quotes members-only text is removed before it is stored.
  const [comment, setComment, holdDraft] = useDraftText(
    commentDraftKey(home.repo, data?.issue.id ?? '', identity, data?.issue.audience ?? 'public'),
    (text) => audience.audience === 'public' && !quotesMembersText(text, membersTexts),
  )
  const warnings = useAudienceWarnings(audience, comment, data === null ? null : { author: data.issue.author, kind: 'issue' })
  // A forward the writer emptied the composer of answers nothing any more.
  useEffect(() => {
    if (comment === '') setForwarded(null)
  }, [comment])
  // A public post (a comment, an edit) that repeats members-only text asks first (product H8).
  const quoteGate = useQuoteGate()
  const quotedPost = useQuotedMembersPost(home.repo.repoId)
  const draft = useIntent()
  const [posting, setPosting] = useState(false)
  const [commentError, setCommentError] = useState<string | null>(null)
  const [pending, setPendingState] = useState<Pending>(null)
  // A maintainer's make-public dialog (DESIGN §4.6): one post of someone else's, or the thread.
  const [bundleAsk, setBundleAsk] = useState<readonly BundleRequest[] | null>(null)
  // One confirm at a time: a write asked for while one is open (a picker applying on the same
  // click that opens another action) never silently replaces it.
  const setPending = useCallback((p: SetStateAction<Pending>) => setPendingState((cur) => (typeof p === 'function' ? p(cur) : p === null ? null : cur ?? p)), [])
  // "Close with comment": the comment a close already posted, by the confirm's intent, so a retry
  // of a close that failed after it never posts the comment twice.
  const closeComment = useRef<{ intent: string; id: string } | null>(null)
  // Unsaved edits survive a reload (public repos only), bound to the revision they started from:
  // once the issue or the comment changes, the old edit is dropped, never restored over it. Like
  // the comment, never kept for members-only text, nor once it quotes members-only text.
  const editIssueId = data?.issue.id ?? ''
  const issueRev = data?.issue.revision ?? -1
  const storable = (text: string | null): boolean => text !== null && !quotesMembersText(text, membersTexts)
  const editDraft = useEditDraft<{ title: string; body: string; rev: number }>(
    editDraftKey(home.repo, editIssueId, identity),
    (d) => d.rev === issueRev,
    (d) => d.title !== (data?.issue.title ?? '') || d.body !== (data?.issue.body ?? ''),
    (d) => data !== null && storable(publicTextOf(`${d.title}\n${d.body}`, data.issue.audience)),
  )
  const editing = editDraft.value
  const setEditing = (e: { title: string; body: string } | null): void => editDraft.set(e === null ? null : { title: e.title, body: e.body, rev: issueRev })
  const comments = useMemo(() => (data?.timeline ?? []).flatMap((t) => (t.kind === 'comment' ? [t.comment] : [])), [data])
  const commentDraft = useEditDraft<{ id: string; body: string; rev: number | null }>(
    commentEditDraftKey(home.repo, editIssueId, identity),
    (d) => comments.some((c) => c.id === d.id && (c.revision ?? null) === d.rev),
    (d) => d.body !== comments.find((c) => c.id === d.id)?.body,
    (d) => {
      const c = comments.find((x) => x.id === d.id)
      return data !== null && c !== undefined && storable(publicTextOf(d.body, c.audience, data.issue.audience))
    },
  )
  const editingComment = commentDraft.value
  const setEditingComment = (e: { id: string; body: string } | null): void =>
    commentDraft.set(e === null ? null : { id: e.id, body: e.body, rev: comments.find((c) => c.id === e.id)?.revision ?? null })
  // Q5-A11: the note sits where the discarded edit was (its comment, or the description box).
  const discarded = discardedEdits(editDraft.dropped, commentDraft.droppedValue, comments.map((c) => c.id))
  // A hidden issue's body and timeline show only after "Show it anyway" (RC2 MOD).
  const [threadRevealed, setThreadRevealed] = useState(false)

  // The PRs that close or mention this issue (the Development box, and the timeline's "closed this
  // in #3" and "mentioned this issue in #4", QW2-048). The trusted upstream number needs the thread.
  const upstream = data ? trustedUpstreamNumber(data.issue.upstreamNumber, data.issue.author, home.repo.ownerId, new RoleOracle([...data.members])) : null
  const backlinks = useIssueBacklinks(home, number, upstream, data != null)
  // The PRs this issue's closes name, read by number when the backlinks do not hold them.
  const namedCloses = (data?.timeline ?? []).flatMap((it) => (it.kind === 'transition' && it.transition.closedByPr !== undefined ? [it.transition.closedByPr] : []))
  const namedPulls = useNamedClosingPulls(home, backlinks, namedCloses, data != null)
  // Issues closed as a duplicate of this one (QW4-024), read once the thread shows.
  const duplicatesOf = useAsync(() => readDuplicatesOf(sdk!, home.repo, number), [ready, repoKey(home.repo), number, data === null ? 0 : 1], {
    enabled: ready && sdk !== null && data !== null,
  })

  const repoLinks = useRepoLinks(addr ?? { owner: '', name: '' }, home.description)
  const links: MarkdownLinks | undefined = addr ? repoLinks : undefined

  // Which subtrees this viewer's comment or event would create, for tight previews (D-011).
  // Read only once the viewer turns to a write (typing a comment, or a confirm opening): the
  // previews are upper bounds meanwhile, and a page view costs no reads.
  const issueId = data?.issue.id ?? ''
  const hasComments = data ? data.timeline.some((t) => t.kind === 'comment') : undefined
  const viewerMember = caps.canLabel || caps.canAssign || caps.canPin
  const firstsReady = (comment !== '' || pending !== null) && ready && sdk !== null && identity !== null && issueId !== ''
  const commentFirst = useFirstWrite(() => commentFirsts(sdk!, home.repo, issueId, identity!, hasComments), [issueId, identity ?? '', hasComments ?? ''], firstsReady)
  const stateFirst = useFirstWrite(() => eventFirsts(sdk!, home.repo, 'transition', issueId, identity!), [issueId, identity ?? ''], firstsReady)
  const eventFirst = useFirstWrite(() => eventFirsts(sdk!, home.repo, 'event', issueId, identity!), [issueId, identity ?? ''], firstsReady && viewerMember)

  // A text over its field: stored whole by a maintainer or writer (forge-v2.md §6.3).
  const commentLong = useLongCompose(home.repo, 'comment', comment.trim())
  const editLong = useLongCompose(home.repo, 'issue', editing?.body ?? '', { title: editing?.title ?? '' })
  const commentEditLong = useLongCompose(home.repo, 'comment', editingComment?.body ?? '')
  const commentTooLong = commentLong.long ? commentLong.problem !== null : utf8Length(comment) > BODY_MAX

  const moderation = useThreadModeration(sdk, ready, home.repo, data?.moderationInput, data?.moderation)
  // Requests to bots that were outside the bot's access when written: flagged on their line.
  const outsideAccess = useRequestsOutsideAccess(home, data?.agentRequests ?? NO_REQUESTS, data?.members ?? NO_MEMBERS, home.repo.visibility === 'private' || notPublic(data?.issue.audience))
  const nameOf = usePersonLabels(pending?.kind === 'assignees' ? [...pending.change.add, ...pending.change.remove] : [])

  if (!Number.isFinite(number)) return <EmptyState icon={CircleDot} title="No issue addressed" body="Add &number= to the URL." />
  // A members-only page re-reading for a reply it posted stays up meanwhile.
  if (loading && !data && !isMembersOnlyTarget(read)) return <LoadingBlock label="Loading issue" onRetry={reload} />
  if (error && !read) return <ErrorState message={error} onRetry={reload} />
  if (isMembersOnlyTarget(read)) {
    const posted = (id: string): void => {
      replies.current.push(id)
      reload()
    }
    return <MembersOnlyThread home={home} addr={addr} target={read} onPosted={posted} />
  }
  if (!data) return <TargetNotFound home={home} addr={addr} number={number} kind="issue" icon={CircleDot} title={`Issue #${number} not found`} body="No issue or pull request with that number in this repo." />

  const { issue, timeline, labels, members, hidden, eventValues, meta } = data
  const origin = trustedOrigin(issue.origin, issue.author, trust)
  const whileLocked = commentsWhileLocked(timeline, new Set(members.map((m) => m.identity)))
  const open = issue.state.open
  // Closed as not planned or as a duplicate: GitHub's grey badge (QW-069).
  const skipped = !open && closedSkipped(data.closedAs)
  // Any membership document (a reader's too) proves membership on comments and edits.
  const isMember = holdings.data?.member === true
  // RC2 MOD: only a maintainer hides (consensus refuses a writer where the contract proves it).
  const isMaintainer = holdings.data !== null && holdings.data.maintain
  const threadHidden = moderation?.thread ?? null
  const threadCollapsed = threadHidden !== null && !threadRevealed
  const postContext = { isMember, locked: meta.locked }
  const isAuthor = identity !== null && identity === issue.author
  const canToggle = identity !== null && (isAuthor || caps.canCloseReopen)
  // Making other people's members-only posts public (DESIGN §4.6): a maintainer's bundle. The
  // thread's members-only posts this reader opened (the issue, its comments; the maintainer's own
  // go in the same write); offered when one of them is someone else's.
  const publicRepo = home.repo.visibility === 'public'
  const threadPosts: BundleRequest[] = publicRepo
    ? [
        ...(bundleable(issue.audience) ? [{ type: 'issue' as const, id: issue.id }] : []),
        ...timeline.flatMap((t) => (t.kind === 'comment' && bundleable(t.comment.audience) ? [{ type: 'comment' as const, id: t.comment.id }] : [])),
      ]
    : []
  const othersInThread = threadPosts.some((p) => (p.type === 'issue' ? issue.author : timelineAuthor(timeline, p.id)) !== identity)
  // A private repo is written sealed (issues, comments and edits: `private-writes.ts`); only a
  // member holding the current key can, so everyone else sees why not instead of a composer.
  // An archived repo takes no writes (client-side gate: consensus cannot enforce it).
  const archived = home.config?.archived === true
  const canBundle = identity !== null && !archived && guard.disabledReason === null
  // Locked to members: the banner speaks to this viewer, and replaces a non-member's composer (an
  // archived repo's own note wins: nobody can comment there).
  const lockApplies = meta.locked && !archived
  const lockedOutNow = lockApplies && lockedOut(postContext)
  const lockViewer = lockViewerOf(identity, holdings)
  const composeBlock = archived ? ARCHIVED_REASON : lockedOutNow ? LOCKED_REASON : privateComposeBlock(home, issue.audience ?? 'public', issue.writtenWhilePrivate === true)
  const isPrivate = home.repo.visibility === 'private'
  const toggleHint =
    !canToggle && identity !== null && holdings.settled && holdings.data === null
      ? `Couldn't read this repo's ${ACL_NAME}, so close/reopen permission is unknown.`
      : null
  const target = { id: issue.id, number: issue.number }
  const commentCost = composeCost(home.repo, 'comment', { body: comment.trim() }, commentFirst, audience.audience, audience.preview?.recipients?.length)
  const quoting = audience.audience === 'public' && quotesMembersText(comment, membersTexts)
  // A close or reopen is one `transition`, by a member or by the author.
  const stateCost = previewCreate('transition', {}, stateFirst)
  // "Close with comment" (QW2-008): the composer's text goes with a close or reopen, as on GitHub,
  // when this viewer could post it (not locked out, nothing blocking the composer, within the limit).
  // One that repeats members-only text asks first: posted with the close, or neither happens.
  const withComment = comment.trim() !== '' && composeBlock === null && !lockedOutNow && !commentTooLong ? comment.trim() : null
  const toggleState = (p: Extract<Pending, { kind: 'state' }>): void => closeWithComment(quoteGate, audience.audience, membersTexts, p, setPending)
  // "Forward to…" (DESIGN D26): the quoted text starts the comment, which answers the message:
  // its people (and the thread's) are re-listed, the viewer adds more. Its text is never kept at
  // rest: the draft is held off disk before the text goes in.
  const forward = (author: string, body: string, letter: LetterFacts | undefined): void => {
    const text = `${forwardText(warningName(network, author), body)}${comment}`
    holdDraft(true, '')
    if (letter !== undefined && letter !== issue.letter) setForwarded({ recipients: letter.recipients, group: letter.group })
    audience.sendTo(NO_LETTER_ASK)
    setComment(text)
  }
  const labelDefs = new Map(labels.map((l) => [l.name, l]))
  const standardLabels = offeredStandardLabels(labels, home.repo.visibility)

  const postComment = async (confirmed = false): Promise<void> => {
    // A locked session's "Unlock to comment" opens the unlock before there is any text to post.
    if (!identity && locked) {
      guard.check(commentCost, 'collab', 'comment')
      return
    }
    if (posting || comment.trim() === '' || commentTooLong || audience.blocked !== null || !guard.check(commentCost, 'collab', 'comment')) return
    if (!sdk || !signer) return
    if (quoting && !confirmed) {
      quoteGate.check(comment, membersTexts, () => void postComment(true))
      return
    }
    setPosting(true)
    setCommentError(null)
    // Until the outcome is known, a reload must not bring the text back to be posted again.
    holdDraft(true, comment)
    try {
      const posted = await createComment(sdk, signer, home.repo, { targetId: issue.id, body: comment.trim(), intent: draft.intent, post: postContext, audience: audience.audience, ...letterAsk })
      setComment('')
      holdDraft(false, '')
      draft.renew()
      audience.reset()
      setForwarded(null)
      refresh((t) => issueWriteShows(t, { kind: 'comment', id: posted.documentId }))
    } catch (e) {
      if (e instanceof SupersededWriteError) {
        // The earlier version was posted: show it, and never post this draft a second time.
        setComment('')
        holdDraft(false, '')
        draft.renew()
        refresh((t) => issueWriteShows(t, { kind: 'comment', id: e.documentId }))
      } else if (e instanceof UnconfirmedWriteError) {
        // Sent, not yet visible: keep reading until it shows (the draft stays, as the error says).
        refresh((t) => issueWriteShows(t, { kind: 'comment', id: e.documentId }))
      } else {
        // Nothing was sent: keep the draft again.
        holdDraft(false, comment)
      }
      setCommentError(guard.failed(e))
    } finally {
      setPosting(false)
    }
  }

  const runPending = async (intent: string): Promise<void> => {
    if (!sdk || !signer || pending === null) throw new Error('sign in to continue')
    let write: Pending = pending
    switch (pending.kind) {
      case 'state': {
        // The comment first, as GitHub posts it: it is part of why the issue closes.
        if (pending.comment !== undefined && closeComment.current?.intent !== intent) {
          const posted = await createComment(sdk, signer, home.repo, { targetId: issue.id, body: pending.comment, intent: `${intent}:comment`, post: postContext, audience: audience.audience, ...letterAsk }).catch((e: unknown) => {
            if (e instanceof SupersededWriteError) return { documentId: e.documentId }
            throw e
          })
          closeComment.current = { intent, id: posted.documentId }
          setComment('')
          draft.renew()
          expectations.current.push((t) => issueWriteShows(t, { kind: 'comment', id: posted.documentId }))
        }
        try {
          const closed = open ? pending.closedAs ?? { reason: 'completed' as const, duplicateOf: null } : undefined
          await setTargetState(sdk, signer, home.repo, { target: { ...target, type: 'issue', author: issue.author }, action: open ? 'close' : 'reopen', isMember: caps.canCloseReopen, intent, ...(closed ? { closed } : {}) })
        } catch (e) {
          // The comment is posted: show it while the close is retried.
          if (closeComment.current?.intent === intent) refresh()
          throw e
        }
        break
      }
      case 'labels': {
        const change = { ...pending.change, add: await ensureStandardLabels(sdk, signer, home.repo, pending.change.add, pending.define ?? [], intent) }
        write = { ...pending, change }
        // One event per label (the contract's shape), one confirm for all of them.
        await applySetChange(change, intent, (label, add, i) => setLabel(sdk, signer, home.repo, { target, label, add, intent: i }))
        break
      }
      case 'assignees':
        await applySetChange(pending.change, intent, (who, add, i) => setAssignee(sdk, signer, home.repo, { target, assignee: who, assign: add, intent: i }))
        break
      case 'flag':
        // A lock is a member transition since RC1 (consensus then refuses non-members' comments).
        if (pending.flag === 'lock') await setLock(sdk, signer, home.repo, { target: { ...target, type: 'issue', author: issue.author }, lock: pending.on, isMember: caps.canLock, intent })
        else await setThreadFlag(sdk, signer, home.repo, { target, on: pending.on, intent })
        break
      case 'milestone':
        await setMilestone(sdk, signer, home.repo, { target, title: pending.title, intent })
        break
      case 'defineLabel':
        await defineLabel(sdk, signer, home.repo, { name: pending.name, color: pending.color, description: pending.description, intent: `${intent}:def` })
        if (pending.apply) await setLabel(sdk, signer, home.repo, { target, label: pending.name, add: true, intent: `${intent}:apply` })
        break
      case 'editIssue': {
        const changes: { title?: string; body?: string } = {}
        if (pending.title !== issue.title) changes.title = pending.title
        if (pending.body !== issue.body) changes.body = pending.body
        await editDraft.saving(() => updateTarget(sdk, signer, home.repo, {
          type: 'issue',
          id: issue.id,
          ...changes,
          expectedRevision: BigInt(issue.revision),
          seal: { current: { title: issue.title, body: issue.long?.field ?? issue.body }, bind: { number: issue.number }, imported: issue.importedRaw ?? null, ...(issue.letter ? { letter: issue.letter } : {}) },
          intent,
        }))
        setEditing(null)
        break
      }
      case 'editComment':
        await commentDraft.saving(() => updateComment(sdk, signer, home.repo, {
          id: pending.id,
          body: pending.body,
          ...commentEditDropsOf(timeline, pending.id, { isMember, allReadable: totalHidden(hidden) === 0 }),
          ...(timelineComment(timeline, pending.id)?.revision !== undefined ? { expectedRevision: BigInt(timelineComment(timeline, pending.id)?.revision as number) } : {}),
          seal: {
            current: { body: timelineComment(timeline, pending.id)?.body ?? '' },
            bind: { targetId: issue.id },
            imported: timelineComment(timeline, pending.id)?.importedRaw ?? null,
            ...(timelineComment(timeline, pending.id)?.letter ? { letter: timelineComment(timeline, pending.id)?.letter } : {}),
          },
          intent,
        }))
        setEditingComment(null)
        break
      case 'deleteComment':
        await deleteComment(sdk, signer, home.repo, pending.id)
        if (editingComment?.id === pending.id) setEditingComment(null)
        break
      case 'makePublic': {
        if (pending.id === null) {
          await makePostPublic(sdk, signer, home.repo, {
            type: 'issue',
            id: issue.id,
            opened: { title: issue.title, ...(issue.body === '' ? {} : { body: issue.body }), ...provenanceOf(issue.importedRaw) },
            expectedRevision: BigInt(issue.revision),
            dropProof: holdings.data !== null && !isMember,
            intent,
          })
          break
        }
        const c = timelineComment(timeline, pending.id)
        await makePostPublic(sdk, signer, home.repo, {
          type: 'comment',
          id: pending.id,
          opened: { body: c?.body ?? '', ...provenanceOf(c?.importedRaw) },
          ...(c?.revision !== undefined ? { expectedRevision: BigInt(c.revision) } : {}),
          dropProof: holdings.data !== null && !isMember,
          intent,
        })
        break
      }
      case 'hide':
        await setHidden(sdk, signer, home.repo, { target, item: pending.item, reason: pending.reason, hide: pending.hide, intent })
        if (pending.closeAndLock) {
          // Separate writes (a batch holds one transition): close, then lock, each skipped when done.
          if (open) await setTargetState(sdk, signer, home.repo, { target: { ...target, type: 'issue', author: issue.author }, action: 'close', isMember: caps.canCloseReopen, intent: `${intent}:close`, closed: { reason: 'not_planned', duplicateOf: null } })
          if (!meta.locked) await setLock(sdk, signer, home.repo, { target: { ...target, type: 'issue', author: issue.author }, lock: true, isMember: caps.canLock, intent: `${intent}:lock` })
        }
        break
    }
    refresh((t) => {
      switch (write.kind) {
        case 'state':
          return issueWriteShows(t, { kind: 'state', open: !open })
        case 'labels':
          return setChangeShows(t.issue.state.labels, write.change)
        case 'assignees':
          return setChangeShows(t.issue.state.assignees, write.change)
        case 'hide':
          // With "also close and lock", until the close and the lock show as well.
          return issueWriteShows(t, write) && (!write.closeAndLock || (!t.issue.state.open && t.meta.locked))
        default:
          return issueWriteShows(t, write)
      }
    })
  }

  const pendingCost = ((): Cost => {
    switch (pending?.kind) {
      case 'state':
        return pending.comment === undefined ? stateCost : sumPreviews([composeCost(home.repo, 'comment', { body: pending.comment }, commentFirst, audience.audience, audience.preview?.recipients?.length), stateCost])
      case 'labels':
        return sumPreviews([
          ...(pending.define ?? []).map((d) => previewCreate('label', { name: d.name, color: d.color, description: d.description })),
          ...[...pending.change.add, ...pending.change.remove].map((value) => composeCost(home.repo, 'event', { value }, eventFirst)),
        ])
      case 'assignees':
        // An assignee is also the event's `refId` (QW4-039).
        return sumPreviews([...pending.change.add, ...pending.change.remove].map((value) => withAddressee(composeCost(home.repo, 'event', { value }, eventFirst))))
      case 'flag':
        // A lock is a transition; a pin an event.
        return pending.flag === 'lock' ? stateCost : composeCost(home.repo, 'event', {}, eventFirst)
      case 'milestone':
        return composeCost(home.repo, 'event', pending.title === null ? {} : { value: pending.title }, eventFirst)
      case 'defineLabel': {
        const def = previewCreate('label', { name: pending.name, color: pending.color, description: pending.description })
        const apply = composeCost(home.repo, 'event', { value: pending.name }, eventFirst)
        return pending.apply ? sumPreviews([def, apply]) : def
      }
      case 'editIssue':
        return editCost(home.repo, 'issue', { title: pending.title, body: pending.body })
      case 'editComment':
        return editCost(home.repo, 'comment', { body: pending.body })
      case 'deleteComment':
        return previewDelete('comment')
      case 'makePublic':
        return pending.id === null ? editCost(home.repo, 'issue', { title: issue.title, body: issue.body }) : editCost(home.repo, 'comment', { body: timelineComment(timeline, pending.id)?.body ?? '' })
      case 'hide': {
        const hide = hideCost(home.repo, pending, eventFirst)
        const extra = pending.closeAndLock ? [...(open ? [stateCost] : []), ...(meta.locked ? [] : [stateCost])] : []
        return extra.length > 0 ? sumPreviews([hide, ...extra]) : hide
      }
      default:
        return stateCost
    }
  })()

  const confirm = confirmText(pending, issue.number, open, caps.canCloseReopen, nameOf)
  const canModerate = isMaintainer && !archived && guard.disabledReason === null
  const editBlocked = editing === null || editing.title.trim() === '' || (editing.title === issue.title && editing.body === issue.body) || (editLong.long ? editLong.problem !== null : utf8Length(editing.body) > BODY_MAX) || guard.disabledReason !== null
  const saveEdit = (): void => {
    if (editing === null || editBlocked) return
    const edit = { kind: 'editIssue' as const, title: editing.title.trim(), body: editing.body }
    // A public issue's edit is public text: it asks first when it repeats members-only text.
    quoteGate.check(publicTextOf(`${edit.title}\n${edit.body}`, editIsPublic(issue) ? undefined : issue.audience), membersTexts, () => setPending(edit), { before: `${issue.title}\n${issue.body}` })
  }

  const makeMinePublic = isAuthor && (issue.audience === 'members' || issue.audience === 'specificPeople') && home.repo.visibility === 'public'
  const makeOthersPublic = canBundle && !isAuthor && bundleable(issue.audience) && publicRepo
  const makeThreadPublic = canBundle && isMaintainer && othersInThread && (threadPosts.length > 1 || issue.audience !== 'members')

  return (
    <AuthorRolesProvider owner={home.repo.ownerId} members={members} authors={threadAuthorIds(issue.author, timeline)}>
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_16rem]">
      <div className="min-w-0 space-y-5">
        {/* What anyone can read of the thread (the e2e "View as public" check compares it). */}
        <div className="space-y-5" data-testid="thread-conversation">
        {/* Header */}
        <div>
          {editing ? (
            <div className="space-y-2">
              <Field label="Title" htmlFor="edit-title">
                <Input id="edit-title" value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} maxLength={256} />
              </Field>
              <div className="flex gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={editBlocked}
                  onClick={saveEdit}
                >
                  Save
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setEditing(null)}>Cancel</Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
              {/* on a phone the title takes the row unless Edit is all there is beside it */}
              <h1 className={cn('min-w-0 break-words text-2xl sm:flex-1', makeMinePublic || makeOthersPublic || makeThreadPublic ? 'basis-full' : 'flex-1')}>
                {issue.title || '(untitled)'} <span className="font-mono font-normal text-anvil-500 dark:text-anvil-400" data-testid="issue-number">{numberLabel(issue.number, shownUpstreamNumber(issue, home.repo, members))}</span>
              </h1>
              {isAuthor ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setEditing({ title: issue.title, body: issue.body })}
                  disabled={composeBlock !== null || longEditBlock(issue.long) !== null}
                  title={composeBlock ?? longEditBlock(issue.long) ?? undefined}
                >
                  <Pencil className="h-3.5 w-3.5" aria-hidden /> Edit
                </Button>
              ) : null}
              {makeMinePublic ? (
                <MakePublicButton
                  onClick={() => setPending({ kind: 'makePublic', id: null, quoted: quotedPost(`${issue.title}\n${issue.body}`, issue.author, 'issue'), letter: issue.audience === 'specificPeople' })}
                  disabled={guard.disabledReason !== null || archived || longEditBlock(issue.long) !== null}
                  title={longEditBlock(issue.long) ?? undefined}
                />
              ) : null}
              {makeOthersPublic ? (
                <MakeOthersPublicButton onClick={() => setBundleAsk([{ type: 'issue', id: issue.id }])} />
              ) : null}
              {makeThreadPublic ? (
                <MakeOthersPublicButton thread onClick={() => setBundleAsk(threadPosts)} />
              ) : null}
            </div>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2 text-dense">
            <span
              data-testid="issue-state"
              data-reason={open ? undefined : data.closedAs?.reason}
              title={open || !data.closedAs ? undefined : closedTitle(data.closedAs)}
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-medium text-white ${STATE_FILL[open ? 'open' : skipped ? 'skipped' : 'done']}`}
            >
              {open ? <CircleDot className="h-3.5 w-3.5" aria-hidden /> : skipped ? <CircleSlash className="h-3.5 w-3.5" aria-hidden /> : <CheckCircle2 className="h-3.5 w-3.5" aria-hidden />}
              {open ? 'Open' : 'Closed'}
            </span>
            <span className="inline-flex flex-wrap items-center gap-1.5 text-anvil-500 max-sm:order-last max-sm:basis-full dark:text-anvil-400">
              <Byline author={issue.author} createdAt={issue.createdAt} origin={origin} verb="opened this issue" link={false} />
            </span>
            {addr ? (
              <CopyLinkButton
                repo={addr}
                target={{ kind: 'issue', number: issue.number }}
                visibility={home.repo.visibility}
                className="ml-auto border-transparent bg-transparent text-anvil-500 hover:bg-anvil-100 hover:text-anvil-800 dark:border-transparent dark:text-anvil-400 dark:hover:bg-anvil-800 dark:hover:text-anvil-100"
              />
            ) : null}
          </div>
        </div>

        {threadHidden !== null ? <HiddenBanner hidden={threadHidden} noun="issue" revealed={threadRevealed} onReveal={() => setThreadRevealed(true)} /> : null}

        {/* Body */}
        {threadCollapsed ? null : (
        <div className={cn('overflow-hidden rounded-lg border border-anvil-200 dark:border-anvil-800', notPublic(issue.audience) && MEMBERS_CARD)}>
          <div className={cn('flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-anvil-200 bg-anvil-50 px-4 py-2 text-dense coarse:min-h-12 dark:border-anvil-800 dark:bg-anvil-900', notPublic(issue.audience) && MEMBERS_CARD_HEADER)}>
            <Byline author={issue.author} createdAt={issue.createdAt} origin={origin} verb="commented" />
            <AudienceMark audience={issue.audience} letter={issue.letter} writtenWhilePrivate={issue.writtenWhilePrivate} />
            <EditedMarker createdAt={issue.createdAt} updatedAt={issue.updatedAt} />
            <MadePublicBy marks={issue} />
            {issue.letter !== undefined && composeBlock === null && !lockedOutNow ? (
              <ForwardButton onForward={() => forward(issue.author, issue.body, issue.letter)} />
            ) : null}
          </div>
          <EditedAfterPublicNote marks={issue} kind="issue" />
          <div className="px-4 py-3">
            {discarded.boxNote !== null && editing === null && editingComment === null ? (
                    <p role="status" className="mb-2 text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="edit-draft-dropped">
                      {discarded.boxNote}
                    </p>
                  ) : null}
                  {editing ? (
              <>
                <MarkdownEditor id="edit-body" label="Description" value={editing.body} onChange={(body) => setEditing({ ...editing, body })} links={links} onSubmit={saveEdit} submitLabel="save" onCancel={() => setEditing(null)} changed={editing.title !== issue.title || editing.body !== issue.body} />
                <BodyCounter repo={home.repo} text={editing.body} field="description" long={editLong} />
                <PublicEditHint marks={issue} />
              </>
            ) : issue.body ? (
              <>
                <MarkdownView source={issue.body} links={links} imported={importedUrlOf(issue.importedRaw)} />
                <LongBodyNote long={issue.long} />
              </>
            ) : (
              <p className="italic text-anvil-500 dark:text-anvil-400">No description.</p>
            )}
            {editing ? null : <EarlierVersions versions={issue.publishedEarlier} />}
          </div>
        </div>
        )}

        {/* Timeline */}
        {!threadCollapsed && (timeline.length > 0 || data.membersOnly.length > 0 || (data.agentRequests?.length ?? 0) > 0 || (backlinks.linking.data?.mentioning.length ?? 0) > 0 || (duplicatesOf.data?.length ?? 0) > 0) ? (
          <Timeline
            items={timeline}
            membersOnly={data.membersOnly}
            {...(data.agentRequests ? { agentRequests: data.agentRequests, outsideAccess } : {})}
            {...(home.lane ? { lane: home.lane } : {})}
            links={links}
            trust={trust}
            {...(moderation ? { moderation } : {})}
            {...(canModerate
              ? {
                  moderate: ({ id }: { readonly kind: 'comment' | 'review'; readonly id: string }) => (
                    <HideMenu
                      hidden={isHiddenByHide(moderation, id)}
                      byBan={moderation?.items[id]?.via === 'ban'}
                      blocked={moderationBlocked(data.moderationInput, identity, id, !isHiddenByHide(moderation, id))}
                      disabled={false}
                      onHide={(reason) => setPending({ kind: 'hide', item: id, what: 'comment', reason, hide: true })}
                      onUnhide={() => setPending({ kind: 'hide', item: id, what: 'comment', reason: null, hide: false })}
                    />
                  ),
                }
              : {})}
            closedIn={(t) => closedInRef(t, backlinks, namedPulls, addr, home.repo.visibility === 'public' ? issue.number : null)}
            closeWhy={(t) => closeWhyOf(t, issue.number, data.duplicates ?? NO_DUPLICATES, (n) => (addr ? repoHref('/repo/issue', addr, { number: String(n) }) : ''))}
            crossRefs={crossRefsOf(backlinks.linking.data, addr)}
            imported={origin === null ? null : { origin, signer: issue.author, createdAt: issue.createdAt }}
            duplicateRefs={(duplicatesOf.data ?? []).map((d) => ({ id: d.id, actor: d.actor, at: d.createdAt, imported: d.imported, number: d.number, title: d.title, href: addr ? repoHref('/repo/issue', addr, { number: String(d.number) }) : '' }))}
            renderComment={(item) => {
              const forwardable = item.comment.letter !== undefined && composeBlock === null && !lockedOutNow
              const base = commentSlots({
                item,
                viewer: identity,
                editing: editingComment,
                editLong: commentEditLong,
                repo: home.repo,
                disabled: composeBlock !== null || guard.disabledReason !== null,
                deleteDisabled: archived || guard.disabledReason !== null,
                onEdit: setEditingComment,
                // A public comment's edit is public text: it asks first when it repeats members-only text.
                onSave: (id, body) =>
                  quoteGate.check(publicTextOf(body, editIsPublic(item.comment) ? undefined : item.comment.audience, issue.audience), membersTexts, () => setPending({ kind: 'editComment', id, body }), { before: item.comment.body }),
                onDelete: (id) => setPending({ kind: 'deleteComment', id }),
                // DESIGN §4.6: the author's own members-only comment, or one to specific people, on a public repo.
                onMakePublic:
                  (item.comment.audience === 'members' || item.comment.audience === 'specificPeople') && home.repo.visibility === 'public'
                    ? (id) => setPending({ kind: 'makePublic', id, quoted: quotedPost(item.comment.body, item.comment.author, 'comment'), letter: item.comment.audience === 'specificPeople' })
                    : undefined,
                // Someone else's members-only comment: a maintainer's bundle (DESIGN §4.6).
                onMakeOthersPublic:
                  canBundle && bundleable(item.comment.audience) && publicRepo ? (id) => setBundleAsk([{ type: 'comment', id }]) : undefined,
                links,
              })
              const slots = !forwardable
                ? base
                : { ...base, header: <>{base.header}<ForwardButton onForward={() => forward(item.comment.author, item.comment.body, item.comment.letter)} /></> }
              const header = item.comment.id === discarded.atComment && editingComment === null ? withDiscardedEdit(slots.header) : slots.header
              if (!whileLocked.has(item.comment.id)) return { ...slots, header }
              return {
                ...slots,
                header: (
                  <>
                    <span className="rounded-full bg-anvil-100 px-2 py-0.5 text-[11px] text-anvil-600 dark:bg-anvil-800 dark:text-anvil-300" data-testid="posted-while-locked" title="Posted by a non-member while the conversation was locked.">
                      posted while locked
                    </span>
                    {header}
                  </>
                ),
              }
            }}
          />
        ) : null}

        <HiddenNote hidden={totalHidden(hidden)} what="comment" home={home} by={hidden} shown={data.membersOnly.length} />
        <BundleAlertsNote alerts={data.bundleAlerts} />
        {/* the timeline's members-only placeholders already offer a locked member the unlock */}
        <EventValuesNote counts={eventValues} lane={home.lane} unlockShown={data.membersOnly.length > 0} />
        </div>

        {/* Composer */}
        <div className="rounded-lg border border-anvil-200 p-4 dark:border-anvil-800" data-testid="issue-composer">
          {signedOut && !lockApplies && !archived ? (
            <SignedOutComposer />
          ) : (
          <>
          {/* Locked: a non-member's composer is replaced by the banner (consensus would refuse the post). */}
          <LockedBanner locked={lockApplies} viewer={lockViewer} target="issue">
            <h3 className="mb-2 text-dense font-medium">Add a comment</h3>
            {composeBlock !== null ? <PrivateComposeNote reason={composeBlock} /> : null}
            <MarkdownEditor id="comment-body" label="Comment" value={comment} onChange={setComment} placeholder="Leave a comment (markdown supported)…" links={links} onSubmit={composeBlock === null ? () => void postComment() : undefined} submitLabel="comment" />
            <SealedLimit repo={home.repo} kind="comment" text={comment.trim()} long={commentLong} />
            <AudienceWarnings warnings={warnings} />
          </LockedBanner>
          {lockedOutNow && !canToggle ? null : (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            {lockedOutNow ? <span /> : <CostPreview cost={commentCost} />}
            <div className="flex flex-wrap items-center justify-end gap-2">
              {canToggle && open ? (
                <CloseIssueButton
                  number={issue.number}
                  label={stateToggleLabel(open, withComment !== null, 'issue')}
                  disabled={!signer || guard.disabledReason !== null || archived}
                  {...(guard.disabledReason ? { title: guard.disabledReason } : {})}
                  onClose={(closedAs) => toggleState(withComment === null ? { kind: 'state', closedAs } : { kind: 'state', comment: withComment, closedAs })}
                  checkDuplicate={async (n) => ((await readDuplicateTargets(sdk!, home.repo, [n])).has(n) ? null : `#${n} is not an issue of this repo`)}
                />
              ) : canToggle ? (
                <Button
                  variant="outline"
                  onClick={() => toggleState(withComment === null ? { kind: 'state' } : { kind: 'state', comment: withComment })}
                  disabled={!signer || guard.disabledReason !== null || archived}
                  title={guard.disabledReason ?? undefined}
                  data-testid="issue-state-toggle"
                >
                  <CircleDot className={`h-3.5 w-3.5 ${STATE_TEXT.open}`} aria-hidden />
                  {stateToggleLabel(open, withComment !== null, 'issue')}
                </Button>
              ) : null}
              {lockedOutNow ? null : <AudienceChip home={home} state={audience} />}
              {lockedOutNow ? null : (
                <Button
                  variant="primary"
                  onClick={() => void postComment()}
                  loading={posting}
                  disabled={composeBlock !== null || (!identity && locked ? false : comment.trim() === '' || commentTooLong || guard.disabledReason !== null || audience.blocked !== null)}
                  title={guard.disabledReason ?? audience.blocked ?? undefined}
                >
                  {identity ? 'Comment' : locked ? 'Unlock to comment' : 'Sign in to comment'}
                </Button>
              )}
            </div>
          </div>
          )}
          {lockedOutNow ? null : <BodyCounter repo={home.repo} text={comment} field="comment" long={commentLong} members={audience.audience === 'members' ? 'comment' : undefined} />}
          {toggleHint !== null ? <p className="mt-2 text-[12px] text-anvil-500 dark:text-anvil-400">{toggleHint}</p> : null}
          {commentError ? (
            <div role="alert" className="mt-2 rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-dense text-danger-700 dark:text-danger-400 break-words">{commentError}</div>
          ) : null}
          </>
          )}
        </div>
      </div>

      {/* Sidebar: assignees and labels */}
      <aside className="space-y-5 text-dense" aria-label="Issue details">
        <SidebarSection title="Assignees" icon={UserPlus}>
          <AssigneePicker
            assignees={issue.state.assignees}
            members={members.map((m) => m.identity)}
            participants={[issue.author, ...comments.map((c) => c.author)]}
            canEdit={caps.canAssign && !archived && guard.disabledReason === null}
            onApply={(change) => setPending({ kind: 'assignees', change })}
          />
        </SidebarSection>
        <SidebarSection title="Milestone" icon={Milestone}>
          <MilestonePicker
            current={meta.milestone}
            choices={milestones.data ?? []}
            loading={milestones.data === null && milestones.error === null}
            canDefine={!isPrivate}
            canEdit={caps.canMilestone && !archived && guard.disabledReason === null}
            onChoose={(title) => setPending({ kind: 'milestone', title })}
            {...(addr ? { manageHref: repoHref('/repo/milestones', addr) } : {})}
          />
        </SidebarSection>
        {isMember || meta.pinned || meta.locked ? (
          <SidebarSection title="Conversation" icon={Pin}>
            <p className="flex flex-wrap items-center gap-1.5 text-anvil-600 dark:text-anvil-300" data-testid="thread-flags">
              {meta.pinned ? <PinnedBadge /> : null}
              <span>{lockStateText(meta.locked)}</span>
            </p>
            {(caps.canPin || caps.canLock) && !archived && guard.disabledReason === null ? (
              <div className="mt-2 flex flex-wrap gap-2">
                {caps.canPin ? (
                  <Button size="sm" variant="outline" onClick={() => setPending({ kind: 'flag', flag: 'pin', on: !meta.pinned })} data-testid="pin-toggle">
                    {meta.pinned ? 'Unpin issue' : 'Pin issue'}
                  </Button>
                ) : null}
                {caps.canLock ? <LockToggle locked={meta.locked} onToggle={(on) => setPending({ kind: 'flag', flag: 'lock', on })} /> : null}
              </div>
            ) : null}
            {!archived ? <RoleLimitNote role={holdings.data?.role} cap="canPin" what={caps.canLock ? 'pin conversations' : 'pin, lock, label, assign or set milestones as a member'} className="mt-2" /> : null}
            {canModerate ? (
              <div className="mt-2">
                <HideThreadControl
                  hidden={isHiddenByHide(moderation, null)}
                  byBan={moderation?.thread?.via === 'ban'}
                  blocked={moderationBlocked(data.moderationInput, identity, null, !isHiddenByHide(moderation, null))}
                  noun="issue"
                  offerClose={open}
                  offerLock={!meta.locked}
                  onHide={(reason, closeAndLock) => setPending({ kind: 'hide', item: null, what: 'issue', reason, hide: true, closeAndLock })}
                  onUnhide={() => setPending({ kind: 'hide', item: null, what: 'issue', reason: null, hide: false })}
                />
              </div>
            ) : null}
          </SidebarSection>
        ) : null}
        <SidebarSection title="Labels" icon={Tag}>
          <LabelPicker
            applied={issue.state.labels}
            defs={labels}
            byName={labelDefs}
            canEdit={caps.canLabel && !archived && guard.disabledReason === null}
            onApply={(change) => setPending({ kind: 'labels', change, define: standardLabelsToDefine(change.add, standardLabels) })}
            onDefine={(name, color, description) => setPending({ kind: 'defineLabel', name, color, description, apply: true })}
            standard={standardLabels}
            {...(addr ? { manageHref: repoHref('/repo/labels', addr) } : {})}
          />
          {isPrivate ? <p className="mt-2 text-[12px] text-anvil-500 dark:text-anvil-400">The labels on this issue are encrypted; the label definitions (names, colours, descriptions) are not.</p> : null}
        </SidebarSection>
        <SidebarSection title="Development" icon={GitPullRequest}>
          <LinkedPulls addr={addr} number={issue.number} backlinks={backlinks.linking} />
        </SidebarSection>
        {/* Boards (boards.md §5.6): read once in view, after the page's own load. */}
        <ItemBoards
          repo={home.repo}
          addr={addr}
          item={{ id: issue.id, number: issue.number, repoId: home.repo.repoId, repo: home.repo.name, kind: 'issue', state: open ? 'open' : 'closed', createdAt: issue.createdAt, closedAt: null, title: issue.title, labels: issue.state.labels, assignees: issue.state.assignees, milestone: meta.milestone, author: issue.author }}
        />
        {/* Bots this issue can be handed to (DESIGN §4.9): shown when a bot's access covers it. */}
        <AgentsSection
          home={home}
          target={{ kind: 'issue', id: issue.id, number: issue.number }}
          membersOnly={home.repo.visibility === 'private' || notPublic(issue.audience)}
          specificPeople={issue.audience === 'specificPeople'}
          onAsked={(event) => refresh((t) => (t.agentRequests ?? []).some((r) => r.id === event))}
        />
        {publicRepo ? (
          <EmbargoPanel
            repo={home.repo}
            target={{ id: issue.id, number: issue.number }}
            embargo={data.embargo}
            isIssue
            membersOnly={issue.audience === 'members' && issue.madePublicBy === undefined}
            facts={{ issuePublic: issue.audience === undefined || issue.madePublicBy !== undefined }}
            canSet={(isMaintainer || holdings.data?.role === 'writer') && !archived && guard.disabledReason === null}
            open={open}
            defaultBranch={home.defaultBranch}
            onDone={(value) => refresh((t) => embargoShows(t.embargo, value))}
          />
        ) : null}
      </aside>

      {quoteGate.dialog}
      <MakePublicBundleDialog repo={home.repo} requests={bundleAsk} maintainer={isMaintainer} onClose={() => setBundleAsk(null)} onDone={() => refresh()} />
      <ConfirmDialog
        open={pending !== null}
        onClose={() => setPending(null)}
        title={confirm.title}
        description={confirm.description}
        cost={pendingCost}
        confirmLabel={confirm.label}
        toast={
          pending?.kind === 'state'
            ? namedAction(stateChangeTitle('Issue', issue.number, open ? 'close' : 'reopen'))
            : pending?.kind === 'defineLabel'
              ? namedAction(pending.apply ? `Label "${pending.name}" created and added` : `Label "${pending.name}" created`)
              : undefined
        }
        onConfirm={runPending}
      />
    </div>
    </AuthorRolesProvider>
  )
}

/**
 * Text an issue page shows that isn't public: the issue's own when it is members-only or sent to
 * specific people, and such comments.
 */
function membersTextsOf(t: IssueThread): string[] {
  return [
    ...(notPublic(t.issue.audience) ? [t.issue.title, t.issue.body] : []),
    ...t.timeline.flatMap((x) => (x.kind === 'comment' && notPublic(x.comment.audience) ? [x.comment.body] : [])),
  ]
}

const NO_DUPLICATES: ReadonlyMap<number, { readonly number: number; readonly title: string }> = new Map()

/** The header badge's tooltip: "Closed as not planned". */
function closedTitle(c: ClosedAs): string {
  return `Closed as ${closedAsWords(c)}`
}

/** " as not planned": a close's reason in the confirm dialog's title (completed says nothing). */
function closeWords(c: ClosedAs | undefined): string {
  return c === undefined || c.reason === 'completed' ? '' : ` as ${closedAsWords(c)}`
}

/** The confirm dialog's words for each pending write. */
function confirmText(pending: Pending, number: number, open: boolean, isMember: boolean, nameOf: (id: string) => string): { title: string; description: string; label: string } {
  switch (pending?.kind) {
    case 'hide':
      return hideConfirm(pending, `issue #${number}`)
    case 'labels':
      return labelsConfirm(pending.change, pending.define?.map((d) => d.name))
    case 'assignees':
      return assigneesConfirm(pending.change, nameOf)
    case 'flag':
      if (pending.flag === 'lock') return lockConfirm(pending.on, `issue #${number}`, 'issue')
      return pending.on
        ? { title: `Pin issue #${number}`, description: 'Lists the issue first on the repo\'s issues page (and in dg issue list).', label: 'Sign & pin' }
        : { title: `Unpin issue #${number}`, description: 'The issue goes back to its usual place in the list.', label: 'Sign & unpin' }
    case 'milestone':
      return pending.title === null
        ? { title: 'Clear the milestone', description: 'Takes the issue out of its milestone.', label: 'Sign & clear' }
        : { title: `Set milestone "${pending.title}"`, description: 'Puts the issue in this milestone.', label: 'Sign & set' }
    case 'defineLabel':
      return {
        title: `Create label "${pending.name}"`,
        description: pending.apply ? 'Creates the label for this repo and adds it here.' : 'Creates the label for this repo.',
        label: 'Sign & create',
      }
    case 'editIssue':
      return { title: `Edit issue #${number}`, description: 'You pay only for what changed. Earlier versions stay in its history.', label: 'Sign & save' }
    case 'editComment':
      return { title: 'Edit comment', description: 'You pay only for what changed. Earlier versions stay in its history.', label: 'Sign & save' }
    case 'makePublic':
      return makePublicWords(pending.id === null ? 'issue' : 'comment', pending.quoted, false, pending.letter)
    case 'deleteComment':
      return {
        title: 'Delete comment',
        description: 'Part of its storage fee is refunded, and replies stay. The original stays in Platform history, so rotate any secret it held.',
        label: 'Sign & delete',
      }
    default: {
      const as = isMember ? 'as a member of this repo' : 'as its author: you opened it, so you can close and reopen it'
      const withComment = pending?.kind === 'state' && pending.comment !== undefined
      const why = open && pending?.kind === 'state' ? closeWords(pending.closedAs) : ''
      return {
        title: withComment ? `${open ? 'Close' : 'Reopen'} issue #${number}${why} with your comment` : open ? `Close issue #${number}${why}` : `Reopen issue #${number}`,
        description: withComment ? `Posts your comment, then ${open ? 'closes' : 'reopens'} the issue ${as}.` : `${open ? 'Closes' : 'Reopens'} the issue ${as}.`,
        label: stateToggleLabel(open, withComment, 'issue'),
      }
    }
  }
}

/** "closed this as completed in #3": the merged PR that closes this issue whose merge made `t` (QW2-048). */
function closedInRef(
  t: TransitionView,
  backlinks: IssueBacklinks,
  named: ReadonlyMap<number, NamedPull | null>,
  addr: RepoAddress | undefined,
  issue: number | null,
): TimelineRef | null {
  if (addr === undefined) return null
  // A close naming its merge is judged by that alone, on a public repo (`issue` null otherwise).
  const pull = closedIn(t, backlinks.merges, issue === null ? undefined : () => namedClosingPull(backlinks, named, issue, t))
  return pull === null ? null : { number: pull.number, title: pull.title, href: pullHref(addr, pull.number) }
}

/** "mentioned this issue in #4": the PRs whose description names this issue without closing it. */
function crossRefsOf(backlinks: LinkingPulls | null, addr: RepoAddress | undefined): CrossRefItem[] {
  if (backlinks === null || addr === undefined) return []
  return backlinks.mentioning.map((p) => ({
    id: p.id,
    actor: p.author,
    at: p.createdAt,
    number: p.number,
    title: p.title,
    href: pullHref(addr, p.number),
    state: p.state.merged ? 'merged' : !p.state.open ? 'closed' : p.state.draft ? 'draft' : 'open',
  }))
}

/** A comment's Edit and Delete (its author only) in the header, and its inline editor as the body. */
function commentSlots({
  item,
  viewer,
  editing,
  editLong,
  repo,
  disabled,
  deleteDisabled,
  onEdit,
  onSave,
  onDelete,
  onMakePublic,
  onMakeOthersPublic,
  links,
}: {
  item: Extract<TimelineItem, { kind: 'comment' }>
  viewer: string | null
  editing: { id: string; body: string } | null
  /** The edited text over its field (`useLongCompose`). */
  editLong: LongCompose
  repo: RepoRef
  disabled: boolean
  /** Delete's own gate: a delete carries no content (see `CommentOwnActions`). */
  deleteDisabled: boolean
  onEdit: (e: { id: string; body: string } | null) => void
  onSave: (id: string, body: string) => void
  onDelete: (id: string) => void
  /** Make the author's own members-only comment public (absent: not offered). */
  onMakePublic?: (id: string) => void
  /** Someone else's members-only comment: "Make public…" (a maintainer's bundle; absent: not offered). */
  onMakeOthersPublic?: (id: string) => void
  links?: MarkdownLinks
}): CommentSlots {
  const c = item.comment
  if (editing?.id === c.id) {
    const saveBlocked = editing.body.trim() === '' || editing.body === c.body || (editLong.long ? editLong.problem !== null : utf8Length(editing.body) > BODY_MAX)
    return { body: (
      <div className="space-y-2 px-4 py-3">
        <MarkdownEditor id={`edit-comment-${c.id}`} label="Edit comment" value={editing.body} onChange={(body) => onEdit({ id: c.id, body })} links={links} autoFocus onSubmit={() => { if (!saveBlocked) onSave(c.id, editing.body) }} submitLabel="save" onCancel={() => onEdit(null)} changed={editing.body !== c.body} />
        <BodyCounter repo={repo} text={editing.body} field="comment" long={editLong} />
        <PublicEditHint marks={c} />
        <div className="flex gap-2">
          <Button variant="primary" size="sm" disabled={saveBlocked} onClick={() => onSave(c.id, editing.body)}>
            Save
          </Button>
          <Button variant="ghost" size="sm" onClick={() => onEdit(null)}>Cancel</Button>
        </div>
      </div>
    ) }
  }
  if (viewer === null) return {}
  if (viewer !== c.author) {
    return onMakeOthersPublic === undefined ? {} : { header: <span className="ml-auto"><MakeOthersPublicButton onClick={() => onMakeOthersPublic(c.id)} /></span> }
  }
  // A long comment whose rest could not be read is not edited here: the edit would drop the rest.
  const editBlock = longEditBlock(c.long)
  return {
    header: (
      <CommentOwnActions
        onEdit={() => onEdit({ id: c.id, body: c.body })}
        onDelete={() => onDelete(c.id)}
        onMakePublic={onMakePublic === undefined ? undefined : () => onMakePublic(c.id)}
        disabled={disabled || editBlock !== null}
        deleteDisabled={deleteDisabled}
      />
    ),
  }
}

/**
 * The comments a non-member posted while the conversation was locked (the lock and unlock
 * `transition`s, kinds 3/4, in timeline order). Consensus refuses such a comment since RC1, so
 * this only marks one the timeline order cannot tell apart (a comment in the lock's own block).
 */
function commentsWhileLocked(items: readonly TimelineItem[], members: ReadonlySet<string>): Set<string> {
  const out = new Set<string>()
  let locked = false
  for (const it of [...items].sort((a, b) => a.at - b.at)) {
    if (it.kind === 'transition' && (it.transition.kind === ISSUE_LOCK || it.transition.kind === ISSUE_UNLOCK)) locked = it.transition.kind === ISSUE_LOCK
    else if (it.kind === 'comment' && locked && !members.has(it.comment.author)) out.add(it.comment.id)
  }
  return out
}

/** What an edit of the comment `id` must drop (`commentEditDrops`), or nothing when it is not on the timeline. */
function commentEditDropsOf(items: readonly TimelineItem[], id: string, opts: { isMember: boolean; allReadable: boolean }): ReturnType<typeof commentEditDrops> {
  const comments = items.flatMap((it) => (it.kind === 'comment' ? [it.comment] : []))
  const c = comments.find((x) => x.id === id)
  return c === undefined ? {} : commentEditDrops(c, comments, opts)
}

/** The author of comment `id` on the timeline ('' when it is not there). */
function timelineAuthor(items: readonly TimelineItem[], id: string): string {
  for (const it of items) if (it.kind === 'comment' && it.comment.id === id) return it.comment.author
  return ''
}

/** A comment of the timeline by id (the text an edit re-seals from). */
function timelineComment(
  items: readonly TimelineItem[],
  id: string,
): { body: string; revision?: number; importedRaw?: Readonly<Record<string, unknown>> | null; letter?: LetterFacts } | undefined {
  for (const it of items) {
    if (it.kind === 'comment' && it.comment.id === id) return it.comment
  }
  return undefined
}
