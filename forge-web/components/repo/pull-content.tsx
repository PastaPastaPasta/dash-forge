'use client'

/**
 * PullContent — a PR (review-parity spec §2.2, §4.4, §4.6, §4.7), laid out as GitHub's:
 *
 * - a header (title with the author's Edit, the state pill, "wants to merge", the head);
 * - tabs with counts — Conversation · Commits · Checks · Files changed — kept in `?tab=`
 *   (short URL `/<owner>/<repo>/pull/<n>/files`);
 * - a right rail: Reviewers (request, re-request, dismiss), Assignees, Labels, Linked issues,
 *   where the objects live and the checkout line;
 * - the head-sync banner: the PR's source branch moved past the PR head → "Update PR head" (a
 *   `headUpdate`); "new commits since your review" for a reviewer whose verdict is on an older head;
 * - draft ↔ ready (author or member), and a draft's merge box replaced by "Ready for review".
 *
 * Every write names its price in a confirm dialog before it is signed, and the page re-reads the
 * PR until the write shows (a node one block behind would otherwise hide it). Who may do what is
 * consensus's (forge-v2.md §3): members post `event`s; the author posts `authorEvent`s of the
 * author kinds (close/reopen, draft/ready, resolve, review requests, head updates) and edits
 * their own PR and comments. In a private repo every edit is re-sealed (`sealEdit`); events are
 * plaintext by design.
 */

import { Ticked } from '@/components/ui/ticked'
import { checkoutCommand, prMergeCommand } from '@/lib/view/repo-commands'
import { loadPullFirst, takePullAhead } from '@/lib/view/pull-ahead'
import { aliasedReader } from '@/lib/view/blind-reader'
import { membersLane } from '@/lib/repo'
import { blindBook } from '@/lib/repo/members-blinds'
import { hexToBytes } from '@/lib/private'
import { SignedOutComposer, useSignedOut } from '@/components/repo/signed-out-composer'
import { Byline, ItemAuthor, Time } from '@/components/repo/byline'
import { AuthorRolesProvider } from '@/components/repo/author-roles'
import { useMirrorTrust } from '@/hooks/use-mirror-trust'
import { pullOriginOf, trustedOrigin } from '@/lib/repo/provenance'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { usePathname, useSearchParams } from '@/hooks/use-route'
import {
  AlertTriangle,
  Check,
  Eye,
  FileDiff,
  GitCommit,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  GitBranch,
  Link2,
  ListChecks,
  Lock,
  LockOpen,
  MessageSquare,
  Milestone as MilestoneIcon,
  Pencil,
  RefreshCw,
  ShieldCheck,
  Tag,
  UserPlus,
  X,
  MessageSquareDashed,
} from 'lucide-react'
import { STATE_FILL, STATE_TEXT } from '@/lib/design/state'
import { namedAction, stateChangeTitle, type SpendActionLabels, type TagSigner } from '@/lib/spend-toast'

import type { PullThread, RepoHome, TimelineItem } from '@/lib/view'
import type { HomeReloadOptions } from '@/hooks/use-repo'
import { ACL_NAME, ARCHIVED_REASON, forkSourcePrefix, invalidateBrowseContext, isLive, isMembersOnlyTarget, isPublicRef, loadPullOrMembersOnly, loadPullThread, nobodyElseReviews, plural, policyOf, pullActions, readTargetUntil, repliesNotShown, type CommentView, type MembersOnlyTarget } from '@/lib/view'
import { NO_LETTER_ASK, QUOTE_CONFIRM, forwardText, notPublic, publicLineQuestion, publicTextOf, quotesMembersText, type ComposerAudience, type LetterAsk } from '@/lib/view/audience'
import { AudienceChip, AudienceMark, AudienceWarnings, MEMBERS_CARD, MEMBERS_CARD_HEADER, closeWithComment, letterThreadOf, useAudienceWarnings, useComposerAudience, useMembersTexts, useQuoteGate, warningName } from '@/components/repo/audience'
import { commentDraftKey, commentEditDraftKey, discardedEdits, editDraftKey, useDraftText, useEditDraft } from '@/lib/view/draft-text'
import { EditBase } from './edit-base'
import { RulesAtMerge } from './rules-at-merge'
import { deleteNeedsForce, dependentsWarning, type Dependents } from '@/lib/view/branch-dependents'
import { HiddenBanner, HideMenu, HideThreadControl, hideConfirm, hideCost, useThreadModeration } from '@/components/repo/moderation'
import { setHidden } from '@/lib/repo/moderation'
import { moderationBlocked } from '@/lib/repo/moderation-fold'
import { isHiddenByHide } from '@/lib/view/issues-view'
import type { HideReason } from '@/lib/rules/moderation'
import { bypassValue, codeOwnersLine, deleteBranchOffer, deleteBranchProblem, prLinkedIssues, requiredChecksLine, unrecordedMerge, unrecordedMergeCandidate, unverifiedMerge, verdictSummary } from '@/lib/view/pull-actions'
import { nextStepCopy, nextStepTone, PullNextStep } from '@/components/repo/pull-next-step'
import {
  baseRefReaders,
  openPullsOnBranch,
  createComment,
  recordPolicyBypass,
  requestRerun,
  commentFirsts,
  createReview,
  LOCKED_REASON,
  lockedOut,
  eventFirsts,
  reviewFirsts,
  deleteComment,
  readDefaultBranch,
  shortBranch,
  MERGE_METHODS,
  writeRefUpdate,
  defineLabel,
  ensureStandardLabels,
  offeredStandardLabels,
  standardLabelsToDefine,
  type LabelDef,
  EVENT_KIND_CODE,
  postTargetEvent,
  readViewerPermissions,
  repoContractIds,
  contentKey,
  repoKey,
  setAssignee,
  setLabel,
  setLock,
  setMilestone,
  setTargetState,
  updateComment,
  updateTarget,
  type DraftComment,
  type RepoRef,
  type VerdictInput,
} from '@/lib/repo'
import { checksPhrase, expectedChecks, readCheckRuns, readRunnersCached, requiredSources, summarizeChecks, type ChecksSummary } from '@/lib/repo/checks'
import { branchShown, branchWriteSeen, headSync, headUpdateRefusal, readBranchState, readBranchTip, readBranchUpdates, readPrivateBranchState, type BranchWrite } from '@/lib/repo/source-branch'
import { probeBranch, refStateKey } from '@/lib/repo/head-probe'
import type { Event, EventKind, Holdings, RefState } from '@/lib/rules'
import { POST_AS_COMMENT, ROLE_LABEL, capabilitiesOf, memberMayWriteEvent, verdictRefusal } from '@/lib/rules/roles'
import { RoleLimitNote } from '@/components/repo/role-limit-note'
import { isApprover, linkedIssues, RoleOracle, type ChecksState, type CodeOwnerStatus, type Policy, type PolicyStatus } from '@/lib/rules/v2'
import { checksState } from '@/lib/rules/parity'
import { pendingReruns, rerunCounts } from '@/lib/rules/ci-rerun'
import { SupersededWriteError, UnconfirmedWriteError, addCosts, previewCreate, previewCredits, previewDelete, shownCredits, sumPreviews, withAddressee, type CostPreview as Cost } from '@/lib/sdk'
import { commentEditDrops, pullSinceYourReview } from '@/lib/view/issues-view'
import { totalHidden } from '@/lib/repo/private-content'
import { ForwardButton } from '@/components/repo/letter-picker'
import { MembersOnlyThread } from '@/components/repo/members-only-thread'
import type { ParentLetter } from '@/lib/rules/letters'
import { firstPushers, headUpdatePhrases, sourceBranchEvents, type HeadUpdatePhrase } from '@/lib/view/head-updates'
import { inlineCommentIds, lineKey, repliesByRoot } from '@/lib/view/inline-threads'
import { appliedSuggestions, prCommits, prHaveSet } from '@/lib/view/pr-commits'
import { anchorOnHead } from '@/lib/view/inline-threads'
import { snippetKey, snippetSource } from '@/lib/view/anchor-snippet'
import { carryAnchor, carryFrom, lineMap, type LineMap } from '@/lib/view/carry-anchor'
import type { Anchor } from '@/lib/rules/v2'
import { AnchorContext, useSnippetTexts } from '@/components/repo/anchor-snippet'
import { WALK_COMMIT_CAP } from '@/lib/merge/objects'
import { commentsShown, draftIsEmpty, draftTabOnly, draftWhereabouts, reviewShows, SUBMIT_WAIT } from '@/lib/view/pending-review'
import { tipOidOf } from '@/lib/view/refs'
import { importedReviewers, type ReviewerCardRow } from '@/lib/view/review-fold'
import { foldMirroredReviews, mirroredCommentText, nestThreadReplies } from '@/lib/view/mirror-review-fold'
import { shownHunk } from '@/lib/view/diff-hunk'
import { BODY_MAX, utf8Length } from '@/lib/view/issue-query'
import { readUntil, retryWhileMissing } from '@/lib/view/retry'
import { onShownAgain, useCountsFollow } from '@/hooks/use-stale-when-shown'
import { announcePullChanged, onPullChanged, standingOf, type PullStanding } from '@/lib/view/pull-changed'
import { createdDraftGate, draftStillLanding, isJustCreatedPull } from '@/lib/view/created-pull'
import { forgetShownOwnReviews, ownReviewScope, rememberOwnReview, unshownOwnReviews, type OwnReview } from '@/lib/view/own-reviews'
import { useSdk } from '@/hooks/use-sdk'
import { useAsync } from '@/hooks/use-async'
import { useMarkThreadSeen, useThreadNewsAt } from '@/hooks/use-inbox'
import { threadSeenAt } from '@/lib/view/thread-seen'
import { useHeadProbe } from '@/hooks/use-head-probe'
import { useMinWidth } from '@/hooks/use-prefs'
import { useIntent } from '@/hooks/use-intent'
import { useFirstWrite } from '@/hooks/use-first-write'
import { useParam, repoHref, type RepoAddress } from '@/hooks/use-query-param'
import { mirrorRepo, useRepoLinks } from '@/components/repo/target-href'
import { importedHost, importedUrlOf } from '@/lib/view/ref-targets'
import { useAuth } from '@/contexts/auth-context'
import { useWriteGuard } from '@/hooks/use-write-guard'
import { EmbargoPanel, embargoShows } from '@/components/repo/embargo-panel'
import { ItemBoards } from '@/components/repo/boards/item-boards'
import { TargetNotFound } from '@/components/repo/number-content'
import { CommentOwnActions, Timeline, type CommentSlots } from '@/components/repo/timeline'
import { MakeOthersPublicButton, MakePublicBundleDialog, MakePublicButton, bundleable, makePublicWords, ofMembersOnlyBranch, useQuotedMembersPost } from '@/components/repo/make-public'
import { BundleAlertsNote, EditedAfterPublicNote, MadePublicBy, MembersEditHint, PublicEditHint, editIsPublic } from '@/components/repo/made-public'
import type { BundleRequest } from '@/lib/repo/make-public-bundle'
import { makePostPublic, makePublicKeepsFields, makeReviewTextPublic, provenanceOf } from '@/lib/repo/make-public-writes'
import { ComparisonView, pullBase, pullSpec, usePullComparison } from '@/components/repo/pull-diff'
import { CodeOwnersProvider, codeOwnerChangesIncomplete, useCodeOwnerStatus } from '@/components/repo/code-owners'
import { BodyCounter, PrivateComposeNote, SealedLimit, composeCost, composeTooLong, editCost, privateComposeBlock } from '@/components/repo/private-compose'
import { LongBodyNote, longEditBlock, useLongCompose, type LongCompose } from '@/components/repo/long-body'
import { numberLabel, resolveUpstreamNumber, shownUpstreamNumber } from '@/lib/view/upstream'
import { MarkdownView, type MarkdownLinks } from '@/components/markdown-view'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { EnforcedBy } from '@/components/ui/enforced-by'
import { Oid } from '@/components/ui/oid'
import { checkMerge, unrecordedMergeLikely } from '@/lib/view/merge-check'
import { markMerged, recheckPageMerge } from '@/lib/view/merge-recheck'
import { headAt, type MergeContent } from '@/lib/rules/merge-content'
import { CopyLinkButton } from '@/components/ui/copy-link'
import { TabStrip } from '@/components/ui/tab-strip'
import { UnverifiedMergeNote } from '@/components/repo/unverified-merge-note'
import { Field, Input } from '@/components/ui/input'
import { CostPreview } from '@/components/ui/cost-preview'
import { EmptyState, ErrorState, LoadingBlock } from '@/components/ui/states'
import { InlineCommentsProvider, SuggestedBody, type SuggestionActions, type ThreadActions } from '@/components/repo/inline-comments'
import { LockToggle, LockedBanner, lockConfirm, lockStateText, lockViewerOf } from '@/components/repo/locked-banner'
import { ReviewDrawer, StaleHeadNote, useFinishReview, useReviewDraft, type NewerThanHead } from '@/components/repo/review-drawer'
import { BranchCommitCost, BranchRunContext, buildUpdateBranch, useCommitIdentityFields, useSourceWrite, useSuggestions } from '@/components/repo/branch-commit-panel'
import { PullMerge, useMergeSlot } from '@/components/repo/pull-merge'
import { PullSourceCheckout } from '@/components/repo/pull-source-checkout'
import type { CloseIssuesOption } from '@/components/repo/merge-panel'
import { LINKED_ISSUES_MAX, linkedIssueTargets } from '@/lib/view/jump'
import { EventValuesNote, HiddenNote } from '@/components/repo/hidden-note'
import { EditedMarker, withDiscardedEdit } from '@/components/repo/issue-bits'
import { MarkdownEditor } from '@/components/repo/markdown-editor'
import { AgentsSection, useRequestsOutsideAccess } from '@/components/repo/agents-section'
import type { AgentRequest } from '@/lib/rules/agent-request'
import { AssigneePicker, LabelPicker, MilestonePicker, SidebarSection, applySetChange, assigneesConfirm, labelsConfirm, setChangeShows, stateToggleLabel, type SetChange } from '@/components/repo/target-rail'
import { readMilestones } from '@/lib/repo/milestones'
import { ReviewersCard } from '@/components/repo/reviewers-card'
import { Approvals, VerdictLine } from '@/components/repo/approvals'
import { ChecksTab, CommitsTab } from '@/components/repo/pull-tabs'
import { cn, errorMessage, shortId } from '@/lib/utils'
import { useDpnsName, usePersonLabels } from '@/hooks/use-dpns-name'
import { threadAuthorIds } from '@/lib/repo/bots'

/** No requests to bots (a stable empty list for the request flags). */
const NO_REQUESTS: readonly AgentRequest[] = []

/** No pending review comments (a stable empty list). */
const NO_DRAFTS: readonly DraftComment[] = []
const NO_RUNNERS: ReadonlySet<string> = new Set()

/**
 * While a CI re-run request is pending on the Checks tab, the runs are read again this often, at
 * most {@link RERUN_POLLS} times (a runner polls every 2 minutes by default, or is woken within
 * seconds): the new run then shows without a reload.
 */
const RERUN_POLL_MS = 30_000
const RERUN_POLLS = 20

/** The PR page's tabs (`?tab=`; absent: conversation). */
export const PR_TABS = ['conversation', 'commits', 'checks', 'files'] as const
export type PrTab = (typeof PR_TABS)[number]

/** The tab a `?tab=` value names (anything else: the conversation). */
export function prTabOf(value: string): PrTab {
  return (PR_TABS as readonly string[]).includes(value) ? (value as PrTab) : 'conversation'
}

const VERDICT_TEXT: Readonly<Record<VerdictInput, string>> = {
  approve: 'Approve',
  requestChanges: 'Request changes',
  comment: 'Comment only',
}

/** What the confirm dialog says each verdict records: "Records an approval on …". */
const VERDICT_RECORDS: Readonly<Record<VerdictInput, string>> = {
  approve: 'an approval',
  requestChanges: 'a request for changes',
  comment: 'a comment-only review',
}

/** How the "your review is on Platform" note names a review this tab submitted. */
const OWN_VERDICT: Readonly<Record<OwnReview['verdict'], string>> = { approve: 'approval', requestChanges: 'request for changes', comment: 'review', review: 'review' }

/** The write the confirm dialog is about to sign. */
type Pending =
  /** Close or reopen; with `comment`, the composer's text is posted first ("Close with comment", QW2-008). */
  | { kind: 'state'; to: 'close' | 'reopen'; comment?: string }
  /** Record a merge done elsewhere: `oid` the head on the base, or the base tip that already makes the PR's changes. */
  | { kind: 'mark-merged'; bypass: readonly string[]; oid: string }
  /** A review from the composer; `audience`: who its text is for (its verdict is always public, D15). */
  | { kind: 'review'; verdict: VerdictInput; body: string; audience: ComposerAudience; letter?: LetterAsk; letterParents?: readonly ParentLetter[] }
  | { kind: 'draft'; to: 'draft' | 'ready' }
  | { kind: 'head'; oid: string }
  | { kind: 'request'; who: string; remove: boolean }
  | { kind: 'dismiss'; row: ReviewerCardRow; reason: string }
  /** A picker's change, applied together behind one confirm (QW2-046). */
  | { kind: 'labels'; change: SetChange; define?: readonly LabelDef[] }
  | { kind: 'assignees'; change: SetChange }
  | { kind: 'milestone'; title: string | null }
  /** Delete the source branch of a closed PR (QW2-057). */
  | { kind: 'delete-branch'; label: string; run: () => Promise<void>; dependents?: Dependents | null }
  /** Point a closed PR's deleted source branch at its head again (QW3-052). */
  | { kind: 'restore-branch'; label: string; run: () => Promise<void> }
  | { kind: 'define-label'; name: string; color: string; description: string }
  | { kind: 'edit-pull'; title: string; body: string }
  /** Change the branch an open PR merges into (event kind 8). */
  | { kind: 'retarget'; base: string }
  | { kind: 'edit-comment'; id: string; body: string }
  | { kind: 'delete-comment'; id: string }
  /** The author makes their members-only comment public; `losesFile`: an inline one, whose file name the contract can't keep (DESIGN §4.6). */
  | { kind: 'make-public'; id: string; quoted: string | null; losesFile: boolean; letter: boolean }
  /** The author makes their members-only PR's title and description public (DESIGN §4.6; its branches stay unnamed). */
  | { kind: 'make-pull-public'; quoted: string | null; letter: boolean }
  /** The author makes their members-only review's text public, as a comment attached to it. */
  | { kind: 'make-review-public'; id: string; text: string; quoted: string | null }
  | { kind: 'resolve'; root: string; resolve: boolean }
  | { kind: 'lock'; on: boolean }
  /** Ask the runners to re-run one check of the head, or with `check` null every check (event kind 26). */
  | { kind: 'rerun'; check: string | null }
  /** A maintainer hides (or unhides) a comment, a review, or with `item` null the PR (RC2 MOD). */
  | { kind: 'hide'; item: string | null; what: 'comment' | 'review' | 'pull request'; reason: HideReason | null; hide: boolean; closeAndLock?: boolean }

export function PullContent({
  home,
  addr,
  number,
  reloadHome,
}: {
  home: RepoHome
  addr: RepoAddress
  number: number
  /** Re-read the repo home (its refs) and drop its browse context: a browser merge moved a branch. */
  reloadHome?: (options?: HomeReloadOptions) => void
}): JSX.Element {
  const { sdk, ready, network } = useSdk(repoContractIds(home.repo))
  // Just opened here: a node one block behind answers "not found"; keep asking briefly.
  const createdParam = useParam('created')
  const justCreated = isJustCreatedPull(createdParam)
  // #559: a draft PR is the patch and then its draft transition; the first read after the create
  // can fold the patch alone (Open). The page waits for the draft mark the create wrote, once.
  const [draftGate] = useState(() => createdDraftGate(createdParam))
  const [draftLanding, setDraftLanding] = useState(false)
  // After a write the page re-reads until the write shows (`refresh(expect)`). Expectations
  // accumulate until one read satisfies them all, so two quick writes are both waited for; a newer
  // read aborts the older one's polling (useAsync discards its result anyway).
  const expectations = useRef<((t: PullThread) => boolean)[]>([])
  // A longer wait asked for by the newest write (a submitted review), used for its reads.
  const waitFor = useRef<{ attempts: number; delayMs: number; backoff: number; maxDelayMs: number } | null>(null)
  const current = useRef<{ aborted: boolean }>({ aborted: false })
  // Set by a refresh: from then on the base ref's history is read afresh, not the repo chrome's.
  const refreshed = useRef(false)
  // Replies posted from the members-only page (a PR this reader cannot open), waited for alike.
  const replies = useRef<string[]>([])
  // Another tab's change, waited for by the next read only (a newer one replaces it).
  const otherTab = useRef<((t: PullThread) => boolean) | null>(null)
  // What the page shows, kept when a re-read it started by itself fails.
  const keep = useRef<{ readonly key: string; readonly thread: PullThread } | null>(null)
  const pullKey = `${contentKey(home.repo)}:${number}`
  const { data, loading, error, reload } = useAsync<PullThread | MembersOnlyTarget | null>(
    async (stop) => {
      const kept = keep.current?.key === pullKey ? keep.current.thread : null
      keep.current = null
      const orKept = (e: unknown): PullThread => {
        if (kept === null) throw e
        return kept
      }
      current.current.aborted = true
      const signal = { aborted: false }
      current.current = signal
      // Unmounted or its deps changed: the bounded waits below stop at their next check.
      stop.addEventListener('abort', () => {
        signal.aborted = true
      })
      const draftPlan = draftGate.plan()
      const remote = otherTab.current
      otherTab.current = null
      const want = [...expectations.current, ...(draftPlan ? [draftPlan.want] : []), ...(remote ? [remote] : [])]
      const readNow = () => (refreshed.current ? loadPullOrMembersOnly(sdk!, home.repo, number, network, { fresh: true }) : loadPullFirst(sdk!, home.repo, number, network))
      // The page's first read started with the repo's own; one that failed is made again.
      const loadOrTarget = () => (refreshed.current ? null : takePullAhead(home.repo, number, network))?.catch(readNow) ?? readNow()
      const opened = (await retryWhileMissing(loadOrTarget, justCreated ? 8 : 0, undefined, signal).catch(orKept)) ?? kept
      // A members-only PR this reader cannot open: its public facts, re-read only for a reply posted from it.
      if (opened !== null && isMembersOnlyTarget(opened)) {
        const t = await readTargetUntil(opened, loadOrTarget, replies.current, signal)
        if (!signal.aborted) replies.current = repliesNotShown(t, replies.current)
        return t
      }
      if (opened === null) return opened
      let latest: PullThread | null = opened
      const load = async (): Promise<PullThread | null> => {
        if (signal.aborted) return latest
        latest = (await loadPullThread(sdk!, home.repo, number, network, { fresh: refreshed.current }).catch(orKept)) ?? kept
        return latest
      }
      const first = opened
      // One read on a cold load; re-reads only while a write this page made has not shown (L-77).
      const t = first === null ? null : await readUntil(load, want, { ...(waitFor.current ?? draftPlan?.wait ?? {}), signal, first })
      if (!signal.aborted && t !== null) {
        // A write of this page's has shown: the other tabs showing this PR read it again.
        if (expectations.current.some((w) => w(t))) announcePullChanged({ network, repoId: home.repo.repoId, number, state: standingOf(t.pull.state) })
        expectations.current = expectations.current.filter((w) => !w(t))
        if (expectations.current.length === 0) waitFor.current = null
        // Asked for once: a later read (a comment, a conversion to ready) never waits for it again.
        // If the wait ended without the draft mark, the page says so rather than show Open as fact.
        if (draftPlan) setDraftLanding(draftGate.done(t))
      }
      return t
    },
    [ready, contentKey(home.repo), number, network],
    { enabled: ready && sdk !== null && Number.isFinite(number) },
  )
  // Read here: its notifications are read too.
  const seenAt = useMemo(() => threadSeenAt(data), [data])
  useMarkThreadSeen(home.repo.repoId, 'pull', number, seenAt)
  const refresh = useCallback(
    (want?: (t: PullThread) => boolean, wait?: { attempts: number; delayMs: number; backoff: number; maxDelayMs: number }) => {
      if (want) expectations.current.push(want)
      if (wait) waitFor.current = wait
      refreshed.current = true
      // Any other write supersedes the create's draft mark (it may be converted to ready now).
      draftGate.cancel()
      setDraftLanding(false)
      reload()
    },
    [reload, draftGate],
  )
  // Merged, closed or answered in another tab, or while this one was in the background: read it
  // again, so a stale page never offers a Merge that is already done.
  const shown = data !== null && !isMembersOnlyTarget(data) ? standingOf(data.pull.state) : null
  useCountsFollow(home.repo, pullKey, data === null ? null : isMembersOnlyTarget(data) ? data.open : data.pull.state.open)
  const shownRef = useRef(shown)
  shownRef.current = shown
  const threadRef = useRef<PullThread | null>(null)
  threadRef.current = data !== null && !isMembersOnlyTarget(data) ? data : null
  // For a re-read nobody asked for: one that fails, or finds nothing, leaves the page as it is.
  const keepShown = useCallback(() => {
    keep.current = threadRef.current === null ? null : { key: pullKey, thread: threadRef.current }
  }, [pullKey])
  useEffect(() => {
    if (!ready) return
    const reread = (now?: PullStanding): void => {
      keepShown()
      refreshed.current = true
      otherTab.current = now !== undefined && shownRef.current !== null && now !== shownRef.current ? (t) => standingOf(t.pull.state) === now : null
      reload()
    }
    const stop = onPullChanged((c) => {
      if (c.network === network && c.repoId === home.repo.repoId && c.number === number) reread(c.state)
    })
    const stopWatching = onShownAgain(() => reread())
    return () => {
      stop()
      stopWatching()
    }
  }, [ready, network, home.repo.repoId, number, reload, keepShown])
  // The inbox found something newer in this PR than the page shows (a review, a merge): read it
  // again, once per item, waiting for a node that has it.
  const newsAt = useThreadNewsAt(home.repo.repoId, 'pull', number)
  const newsRead = useRef(0)
  useEffect(() => {
    if (newsAt === null || seenAt === null || newsAt <= seenAt || newsAt <= newsRead.current) return
    newsRead.current = newsAt
    keepShown()
    refreshed.current = true
    otherTab.current = (t) => (threadSeenAt(t) ?? 0) >= newsAt
    reload()
  }, [newsAt, seenAt, reload, keepShown])
  // "Refresh" on the draft-still-landing note: wait for the mark again (bounded).
  const retryDraft = useCallback(() => {
    draftGate.retry()
    refreshed.current = true
    reload()
  }, [reload, draftGate])

  if (!Number.isFinite(number)) return <EmptyState icon={GitPullRequest} title="No PR addressed" body="Add &number= to the URL." />
  if (loading && !data) return <LoadingBlock label={draftGate.plan() ? 'Opening your draft pull request' : 'Loading pull request'} onRetry={reload} />
  if (error && !data) return <ErrorState message={error} onRetry={reload} />
  if (isMembersOnlyTarget(data)) {
    const posted = (id: string): void => {
      replies.current.push(id)
      reload()
    }
    return <MembersOnlyThread home={home} addr={addr} target={data} onPosted={posted} />
  }
  if (!data) return <TargetNotFound home={home} addr={addr} number={number} kind="pull" icon={GitPullRequest} title={`PR #${number} not found`} body="No pull request or issue with that number in this repo." />
  return <PullPage home={home} addr={addr} thread={data} refresh={refresh} refreshing={loading} reloadHome={reloadHome} draftLanding={draftLanding ? retryDraft : null} />
}

function PullPage({
  home,
  addr,
  thread,
  refresh,
  refreshing,
  reloadHome,
  draftLanding = null,
}: {
  home: RepoHome
  addr: RepoAddress
  thread: PullThread
  refresh: (want?: (t: PullThread) => boolean, wait?: { attempts: number; delayMs: number; backoff: number; maxDelayMs: number }) => void
  refreshing: boolean
  reloadHome?: (options?: HomeReloadOptions) => void
  /** Set when the create wrote a draft mark the node this page reads does not show yet: re-read for it. */
  draftLanding?: (() => void) | null
}): JSX.Element {
  const { sdk, ready, network } = useSdk(repoContractIds(home.repo))
  const { identity, signer, locked, lockedIdentity } = useAuth()
  const signedOut = useSignedOut()
  // A locked session is still that member (QW2-033): permissions, the merge box and the review
  // controls are read for the identity Unlock would open, and each write opens Unlock (the
  // guard), as the header's "Session locked — Unlock" says. Signed out, there is none.
  const viewer = identity ?? lockedIdentity
  const guard = useWriteGuard()
  // A hidden PR's conversation shows only after "Show it anyway" (RC2 MOD).
  const [threadRevealed, setThreadRevealed] = useState(false)
  // The width the merge box merges at (a narrower screen hands the merge off).
  const wide = useMinWidth(1024)
  const router = useRouter()
  const pathname = usePathname()
  const params = useSearchParams()
  const tab = prTabOf(params.get('tab') ?? '')
  const setTab = (t: PrTab): void => {
    const q = new URLSearchParams(params.toString())
    if (t === 'conversation') q.delete('tab')
    else q.set('tab', t)
    router.replace(`${pathname}?${q.toString()}`, { scroll: false })
  }

  const { pull, timeline, review } = thread
  const repo = home.repo
  // A members-only PR from a members-only branch (from the PR document itself, never from the branch
  // list) folds on its blinded heads; git reads (the commit list, the branch's sync, the merge, an
  // inline comment's code) take the real commits a member's session verified behind this PR's own
  // blinds, and no other blind.
  const membersPull = pull.membersPatch !== undefined
  const membersSource = membersPull && pull.membersPatch?.sourcePublic === false
  const lane = membersLane(repo)
  const prBlinds = useMemo(() => {
    const out = new Map<string, string>()
    if (!membersPull || lane === undefined) return out
    const book = blindBook(lane.ctx)
    for (const blind of [pull.initialHeadOid, ...pull.review.headUpdates.map((h) => h.oid)]) {
      const real = book.realOf(blind)
      if (real !== undefined) out.set(blind.toLowerCase(), real)
    }
    return out
  }, [membersPull, lane, pull.initialHeadOid, pull.review.headUpdates])
  const gitOid = (oid: string): string => prBlinds.get(oid.toLowerCase()) ?? oid
  const gitHead = gitOid(pull.headOid)
  // Who may mirror: an imported PR of theirs shows its original author, date, base and head (FG-6).
  const trust = useMirrorTrust(repo)
  // A mirrored PR's reviewers as they reviewed on the source forge (QW-017), not the mirror identity.
  const sourceReviewers = useMemo(() => importedReviewers(thread.reviews, trust), [thread.reviews, trust])
  const origin = trustedOrigin(pull.origin, pull.author, trust)
  const pullOrigin = origin !== null ? pullOriginOf(pull.body) : null
  const holdings = useAsync<Holdings | null>(
    () => readViewerPermissions(sdk!, repo, viewer!, network),
    [ready, repoKey(repo), viewer ?? '', network],
    { enabled: ready && sdk !== null && viewer !== null },
  )
  // Any membership document (a reader's too) proves membership on comments and reviews.
  const isMember = holdings.data?.member === true
  // What this viewer may do as a member (RC2 roles: a triage member closes, labels, assigns,
  // locks, requests reviews and resolves threads; a reader none of it; merging, draft and ready,
  // head updates and dismissals are a maintainer's or writer's). The author keeps the author's own.
  const viewerRole = holdings.data?.role ?? null
  const caps = capabilitiesOf(viewerRole)
  const isAuthor = viewer !== null && viewer === pull.author
  const archived = home.config?.archived === true
  // A locked PR takes comments and reviews from members only (RC1: consensus refuses the rest).
  // Its role too: a Read or Triage member's approve or request changes is refused before signing.
  const postContext = { isMember, locked: thread.locked, role: viewerRole }
  // Why the viewer's approve or request changes was refused (DESIGN §10), with "Post as a comment".
  const [verdictRefused, setVerdictRefused] = useState<string | null>(null)
  const [updateOpen, setUpdateOpen] = useState(false)
  const composeBlock = archived ? ARCHIVED_REASON : lockedOut(postContext) ? LOCKED_REASON : privateComposeBlock(home, pull.audience ?? 'public', pull.writtenWhilePrivate === true)
  const writeBlocked = composeBlock !== null
  // Why the review drawer is not offered at all; a diff that failed to load is read again instead.
  const finishBlocked = composeBlock ?? (pull.headOid === '' ? 'This PR does not record a head commit.' : null)
  // Who the composer's lock banner speaks to (a member keeps the composer).
  const lockViewer = lockViewerOf(viewer, holdings)
  const open = pull.state.open
  const { slot: mergeSlot, running: mergeBusy, onRunning: setMergeRunning } = useMergeSlot(tab, open && pull.state.draft)
  const merged = pull.state.merged
  const target = { id: pull.id, number: pull.number }
  const stateTarget = { ...target, type: 'patch' as const, author: pull.author }
  /**
   * Delete the PR's source branch in its repo (M7): a ref update to the null oid from the merged
   * head. Refused (`deleteBranchProblem`) for the base or default branch, and when the branch
   * moved past the head that was merged.
   */
  const deleteSourceBranch = async (src: RepoRef, refName: string, headOid: string, tag?: TagSigner): Promise<void> => {
    if (!sdk || !signer) throw new Error('sign in to continue')
    // Read again now (the config may have changed since the page loaded); a failed read refuses.
    const defaultBranch = await readDefaultBranch(sdk, src).catch(() => null)
    const state = src.visibility === 'private' ? await readPrivateBranchState(sdk, src, refName) : await readBranchState(sdk, src, refName)
    // Diverged: no single tip to delete from, and nothing is written (never reported as deleted).
    if (state?.state === 'diverged') throw new Error(`${shortBranch(refName)} has diverged heads; delete it with git`)
    const tip = state?.state === 'resolved' ? state.oid : null
    const problem = deleteBranchProblem({ refName, sameRepo: src.repoId === repo.repoId, baseRefName: pull.mergeBaseRefName, defaultBranch, headOid, tip })
    if (problem !== null) throw new Error(problem)
    // Already gone (or never recorded): nothing to write, and it is deleted.
    if (tip === null) return
    await writeRefUpdate(sdk, tag ? tag(signer) : signer, src, { refName, newOid: '0'.repeat(headOid.length), prevOid: headOid }, { intent: `delete-branch:${src.repoId}:${refName}:${headOid}` })
  }
  /**
   * Restore a deleted source branch at the PR's head (GitHub's "Restore branch", QW3-052): a ref
   * update naming the head, read again first so a branch pushed meanwhile is never overwritten.
   * The head's objects are still stored in the source repo: deleting a branch deletes no pack.
   */
  const restoreSourceBranch = async (src: RepoRef, refName: string, headOid: string): Promise<void> => {
    if (!sdk || !signer) throw new Error('sign in to continue')
    const now = await readBranchState(sdk, src, refName)
    if (now !== null && now.state !== 'unborn') throw new Error(`${shortBranch(refName)} exists again; reload to see where it points`)
    await writeRefUpdate(sdk, signer, src, { refName, newOid: headOid }, { intent: `restore-branch:${src.repoId}:${refName}:${headOid}` })
  }

  // ---- the comparison (Files changed, the tab counts, the commit list) -----------------------
  const spec = pullSpec({ ...pull, headOid: gitHead }, home, pullOrigin?.baseOid ?? '')
  const comparison = usePullComparison(repo, pull.sourceId, spec)
  const finishReview = useFinishReview(tab, comparison, () => setTab('files'))
  const cmp = comparison.data
  const headReader = cmp?.sides.head ?? null
  const { baseTipOid } = pullBase(pull, home)
  const commits = useAsync(
    () => prCommits(headReader!, prHaveSet({ baseTipOid, comparedBaseOid: cmp!.comparedBaseOid, fellBack: cmp!.fellBack === true, merged: pull.state.merged }), gitHead),
    [cmp === null ? '' : `${cmp.comparedBaseOid}:${comparison.sidesKey}`, gitHead, baseTipOid],
    { enabled: headReader !== null && cmp !== null },
  )
  // Merge integrity: whether the recorded merge commit contains this PR (a squash or a rebase of
  // it counts), read through the comparison's readers once it has loaded. Git objects only: no
  // Platform reads beyond the page's own.
  const mergeHead = merged && pull.mergedAt !== undefined ? gitOid(headAt(pull.review.headUpdates, pull.initialHeadOid, pull.mergedAt)) : ''
  const mergeCheck = useAsync(
    () => checkMerge(cmp!.sides, { headOid: mergeHead, mergeOid: pull.mergeOid!, tipBefore: pull.baseOidAtMerge ?? '' }),
    [pull.mergeOid ?? '', mergeHead, pull.baseOidAtMerge ?? '', comparison.sidesKey],
    { enabled: merged && cmp !== null && (pull.mergeOid ?? '') !== '' && mergeHead !== '' && pull.state.mergeOnBase !== false },
  )
  // The repo holding the PR's source branch: this one for a same-repo PR, else the fork once read.
  const sourceRefOf = (): RepoRef | null =>
    pull.sourceId === '' || pull.sourceId === repo.repoId ? repo : comparison.source.kind === 'found' ? comparison.source.repo : null

  // ---- checks on the head ---------------------------------------------------------------------
  // Trust is by the current approvers (maintainers and role-1 writers; never a triage member or
  // reader) and runners: keyed on the set itself (a swap of members re-reads).
  const membersKnown = thread.approvals !== null
  const memberKey = [...new Set(thread.members.filter((m) => isApprover(m.role)).map((m) => m.identity))].sort().join(',')
  const rules = policyOf(thread.approvals)
  const policyNow = rules.policy === 'unknown' ? null : rules.policy
  // The policy's pinned check sources (RC1 R-08): a pinned check lists and counts its source's run.
  const pins = requiredSources(policyNow)
  const pinKey = JSON.stringify([...pins])
  const checks = useAsync(
    async () => {
      const members = new Set(memberKey === '' ? [] : memberKey.split(','))
      return readCheckRuns(sdk!, repo, pull.headOid, members, pins)
    },
    [ready, repoKey(repo), pull.headOid, memberKey, pinKey],
    { enabled: ready && sdk !== null && pull.headOid !== '' },
  )
  const checkSummary = checks.data === null ? null : summarizeChecks(checks.data.runs, membersKnown)
  // CI re-run requests no newer run answers yet: the owner's, maintainers' and writers' only (a
  // triage member's is not counted, so runners ignore it).
  const roleOracle = useMemo(() => new RoleOracle(thread.members), [thread.members])
  // Requests to bots that were outside the bot's access when written: flagged on their line.
  const outsideAccess = useRequestsOutsideAccess(home, thread.agentRequests ?? NO_REQUESTS, thread.members, repo.visibility === 'private' || notPublic(pull.audience))
  const rerunPending = useMemo(() => {
    const counted = thread.ciReruns.filter((r) => rerunCounts(r, repo.ownerId, roleOracle))
    return pendingReruns(counted, checks.data?.runs ?? [], pull.headOid)
  }, [thread.ciReruns, roleOracle, repo.ownerId, checks.data, pull.headOid])
  const rerunWaiting = tab === 'checks' && rerunPending.size > 0
  const reloadChecks = checks.reload
  useEffect(() => {
    if (!rerunWaiting) return
    let polls = 0
    const timer = setInterval(() => {
      polls += 1
      if (polls > RERUN_POLLS) clearInterval(timer)
      else reloadChecks()
    }, RERUN_POLL_MS)
    return () => clearInterval(timer)
  }, [rerunWaiting, reloadChecks])

  // ---- the source branch (head sync) ----------------------------------------------------------
  const crossRepo = pull.sourceId !== '' && pull.sourceId !== repo.repoId
  const source = comparison.source
  const sourceRef = source.kind === 'found' ? source.repo : null
  // A same-repo source reads from the page's resolved branches (a branch never pushed there has
  // no entry: unknown, not deleted); a fork's branch is resolved in the fork.
  const sameRepoBranches = crossRepo ? '' : home.branches.map((b) => `${b.refName}:${tipOidOf(b) ?? ''}`).join(',')
  // A closed or merged PR offers to delete its source branch, as GitHub does (QW2-057): the
  // viewer's write access to it, read only once the PR is closed.
  // The source repo as the suggestions' own write check picks it (a same-repo PR's is this repo).
  const closedSource = open ? null : sourceRef ?? (pull.sourceId === repo.repoId ? repo : null)
  const closedWrite = useSourceWrite(closedSource, pull.sourceRefName)
  // A fork's head is named by its owner, as GitHub's `user:branch` (QW4-030): "from qa4-proj:feature"
  // reads as this repo when the fork kept the parent's name.
  const forkRef = crossRepo ? sourceRef : null
  const forkOwnerName = useDpnsName(forkRef?.ownerId ?? '')
  // The owner as the page's identity pills show one: the DPNS name, else the id's first characters.
  const forkOwnerLabel = forkRef === null ? '' : forkOwnerName ?? shortId(forkRef.ownerId)
  const sourcePrefix = forkSourcePrefix(forkRef === null ? null : { ownerId: forkRef.ownerId, ownerLabel: forkOwnerLabel, name: forkRef.name }, repo)
  const sourceState = useAsync<RefState | null>(
    () =>
      crossRepo
        ? readBranchState(sdk!, sourceRef!, pull.sourceRefName!)
        : Promise.resolve(repo.visibility === 'private' ? null : home.branches.find((b) => b.refName === pull.sourceRefName)?.state ?? null),
    [ready, crossRepo ? sourceRef?.repoId ?? '' : repoKey(repo), pull.sourceRefName ?? '', pull.headOid, sameRepoBranches],
    // Read for a merged or closed PR too: its sidebar says whether the branch still exists (QW2-053).
    { enabled: ready && sdk !== null && pull.sourceRefName !== null && (!crossRepo || sourceRef !== null) },
  )
  const readSync = sourceState.settled && !sourceState.error && pull.sourceRefName !== null ? headSync(gitHead, sourceState.data) : null
  // A branch this page just deleted or restored, until a read of it catches up (QW3-053: right
  // after "Delete … after merging" the node may still answer with the old tip).
  const [branchWrite, setBranchWrite] = useState<BranchWrite | null>(null)
  const [checkingDependents, setCheckingDependents] = useState(false)
  // Once a read shows the write, the read alone speaks again (later changes by others included).
  if (branchWriteSeen(readSync, branchWrite, gitHead)) setBranchWrite(null)
  const sync = branchShown(readSync, branchWrite, pull.sourceRefName, gitHead)
  // ---- new pushes (#453) ------------------------------------------------------------------------
  // An open PR notices a push while it is shown: one light probe a minute while the tab is
  // visible, and on focus (`useHeadProbe`). It asks only for what is newer than this read: the
  // PR's events past `eventMark`, and the source branch's newest update when it is readable from
  // here and its state was read. It never swaps the diff: the reader refreshes.
  // A members-only branch is not probed (its updates are sealed; the PR's events still are).
  const probeSource = sourceState.settled && !sourceState.error && !membersSource ? sourceRefOf() : null
  const probeKnown = probeSource === null ? null : sourceState.data
  const probeBase = useMemo(
    () =>
      thread.eventMark === undefined && probeSource === null
        ? null
        : {
            repo,
            pullId: pull.id,
            author: pull.author,
            headOid: pull.headOid,
            events: thread.eventMark ?? null,
            branch: probeBranch(probeSource, pull.sourceRefName, probeKnown),
          },
    [repo, pull.id, pull.author, pull.headOid, thread.eventMark, probeSource, pull.sourceRefName, probeKnown],
  )
  const probeKey = [pull.id, pull.headOid, thread.eventMark?.at ?? '', thread.eventMark?.ids.join(',') ?? '', probeSource?.repoId ?? '', refStateKey(probeKnown)].join(':')
  const newPush = useHeadProbe(sdk, ready && open && pull.headOid !== '', probeBase, probeKey)
  // Refresh after a push: the thread (until it shows the moved head), the repo home's branches
  // (a same-repo source), and a fork source's branch. The review draft is the browser's: kept.
  const titleRef = useRef<HTMLHeadingElement>(null)
  const refreshForPush = (): void => {
    const found = newPush.found
    newPush.dismiss()
    // Refresh asks the reads again: a browser commit's mask (#556) must not outlive it
    setBranchWrite((w) => (w?.to === 'committed' ? null : w))
    const head = pull.headOid.toLowerCase()
    refresh(found?.headMoved === true ? (t) => t.pull.headOid.toLowerCase() !== head : undefined)
    reloadHome?.()
    if (crossRepo) sourceState.reload()
    // The Refresh button just left the page with its banner: keyboard focus goes to the PR's
    // title, not to the top of the document.
    requestAnimationFrame(() => {
      if (document.activeElement === null || document.activeElement === document.body) titleRef.current?.focus()
    })
  }
  // What the review controls warn about: the head they review is older than the branch's.
  const newerBranch = pull.sourceRefName === null ? null : shortBranch(pull.sourceRefName)
  const newerThanHead: NewerThanHead | null =
    newPush.found !== null ? { tip: newPush.found.tip, branch: newerBranch, onRefresh: refreshForPush } : open && sync?.kind === 'ahead' ? { tip: sync.tip, branch: newerBranch } : null
  // The source branch's ref updates (one read, both update types), on the Conversation tab only:
  // who pushed each head (QW3-048), and, once the PR is closed, when its branch was deleted or
  // restored (QW4-025). Read once the branch's state is read, and again when a read of it shows
  // a change (this page's delete or restore, once the node has it).
  const wantPhrases = tab === 'conversation' && review.headUpdates.length > 0
  const wantBranchEvents = tab === 'conversation' && !open
  const branchUpdates = useAsync(
    () => readBranchUpdates(sdk!, sourceRefOf()!, pull.sourceRefName!),
    [ready, pull.sourceId, pull.sourceRefName ?? '', review.headUpdates.length, comparison.source.kind, open, readSync?.kind ?? ''],
    { enabled: ready && sdk !== null && (wantPhrases || wantBranchEvents) && pull.sourceRefName !== null && sourceRefOf() !== null && sourceState.settled },
  )
  const pushers = useMemo(() => (branchUpdates.data === null ? null : firstPushers(branchUpdates.data)), [branchUpdates.data])
  const branchEvents = useMemo(
    () => (!wantBranchEvents || branchUpdates.data === null || pull.sourceRefName === null ? [] : sourceBranchEvents(branchUpdates.data, pull.sourceRefName, pull.headOid, pull.createdAt)),
    [wantBranchEvents, branchUpdates.data, pull.sourceRefName, pull.headOid, pull.createdAt],
  )
  const pushersSettled = pull.sourceRefName === null || sourceRefOf() === null || branchUpdates.settled
  // Commits the base already had (an "Update branch" merge brings them in) are not counted as pushed.
  const comparedBase = cmp === null || cmp.fellBack === true ? '' : cmp.comparedBaseOid
  const phrases = useAsync(
    () => headUpdatePhrases(headReader!, pull.initialHeadOid, review.headUpdates, pushers ?? undefined, comparedBase),
    [comparison.sidesKey, review.headUpdates.map((u) => u.id).join(','), headReader === null, pushers === null ? 0 : pushers.size, comparedBase],
    { enabled: headReader !== null && wantPhrases && pushersSettled && cmp !== null },
  )
  // The PR's author or a maintainer/writer: who may move the head (event kind 16: role 1) and mark
  // draft or ready (transition kinds 14/15: role 1).
  const authorOrMember = identity !== null && (isAuthor || caps.canPush)
  const canMoveHead = authorOrMember && open && !writeBlocked
  const since = pullSinceYourReview(thread, identity)
  // A review this page just submitted: until every comment it wrote shows, say how many have.
  const [arriving, setArriving] = useState<{ reviewId: string; commentIds: readonly string[] } | null>(null)
  const arrivedAll = arriving !== null && reviewShows(thread, arriving)
  if (arrivedAll) setArriving(null)
  const stillArriving = arriving !== null && !arrivedAll && !refreshing ? { shown: commentsShown(thread, arriving.commentIds), total: arriving.commentIds.length } : null
  // A review this tab submitted that the node read does not show yet, kept across a reload (QW3-047).
  const ownScope = identity === null ? null : ownReviewScope(network, repo.repoId, pull.number, identity)
  // Only while everything the page read is readable: a review hidden as unreadable (a locked
  // private repo) is not one the node lacks.
  const shownReviewKey = thread.reviews.map((r) => r.id).join(',')
  const allReadable = totalHidden(thread.hidden) === 0
  // Bumped when this tab records a review, so the note re-reads the record.
  const [ownTick, setOwnTick] = useState(0)
  const ownWaiting = useMemo(
    () => (ownScope === null || !allReadable || ownTick < 0 ? null : unshownOwnReviews(ownScope, new Set(shownReviewKey === '' ? [] : shownReviewKey.split(',')))[0] ?? null),
    [ownScope, allReadable, shownReviewKey, ownTick],
  )
  useEffect(() => {
    if (ownScope !== null && allReadable) forgetShownOwnReviews(ownScope, new Set(shownReviewKey === '' ? [] : shownReviewKey.split(',')))
  }, [ownScope, allReadable, shownReviewKey])

  // ---- controls ---------------------------------------------------------------------------------
  // `requireChecks`: the newest trusted run per name on the head passed, and at least one was
  // reported; named `requiredChecks` (set by `dg`) must each pass, from their pinned source when
  // the policy names one (`checksState`, forge-core `checks_state`: `dg pr merge` applies the same rule).
  const checksRequired = policyNow !== null && (policyNow.requireChecks === true || (policyNow.requiredChecks?.length ?? 0) > 0)
  // "No checks reported" only where the repo has checks: runs on the head, a rule, or runners.
  const noRuns = checks.data !== null && checks.data.runs.length === 0
  const runners = useAsync(() => readRunnersCached(sdk!, repo), [ready, repoKey(repo)], { enabled: ready && sdk !== null && noRuns && !checksRequired })
  const showChecksRow = !noRuns || checksRequired || (runners.data?.length ?? 0) > 0
  // The required checks as they stand ('unknown' until the runs and the members are read: the
  // merge stays disabled meanwhile, fail closed).
  const requiredChecks =
    !checksRequired || policyNow === null
      ? null
      : checks.data === null || !membersKnown
        ? ('unknown' as const)
        : checksState(checks.data.rows, pull.headOid, roleOracle, checks.data.runners, policyNow)
  const codeOwnerJudge = useCodeOwnerStatus({
    repo,
    policy: open ? policyNow : null,
    reader: cmp?.sides.base ?? null,
    readerKey: comparison.sidesKey,
    baseOid: comparison.spec.baseTipOid || cmp?.comparedBaseOid || '',
    changes: cmp?.changes ?? null,
    changesFailed: codeOwnerChangesIncomplete(comparison.error, cmp),
    approvals: thread.approvals,
    members: thread.members,
    author: pull.author,
  })
  const codeOwners = codeOwnerJudge.status
  const actions = pullActions({
    pull,
    viewer,
    holdings: viewer !== null && !holdings.settled ? 'loading' : holdings.data,
    protectedPatterns: home.config?.protectedPatterns ?? [],
    policy: rules.status,
    maintainersOnly: policyNow?.approverRole === 1,
    checks: requiredChecks,
    codeOwners,
  })
  // The author who cannot merge is told who acts next, in place of the merge box's refusal.
  const authorNextStep =
    isAuthor && open && !pull.state.draft && pull.stateComplete && !archived && holdings.data !== null && !capabilitiesOf(holdings.data.role).canMerge
  // An interrupted merge: the base moved to a commit that already makes this PR's changes, but no
  // merge was recorded. The merge check (git objects through the comparison's readers, no Platform
  // reads) runs only for a viewer who could record it.
  const recordInputs = { pull, canMerge: actions.canMerge }
  // A cheap look first (a few object reads), and the full check only when the base tip could be
  // this PR's merge: an ordinary open PR page does no ancestry walk.
  const unrecordedCheck = useAsync(
    async () => {
      const c = cmp!
      const prPaths = c.truncated || c.upToDate === true || c.fellBack === true ? null : new Set(c.changes.flatMap((x) => (x.oldPath ? [x.path, x.oldPath] : [x.path])))
      const likely = await unrecordedMergeLikely(c.sides, { tip: pull.baseTipOid, prev: pull.baseTipPrev ?? '', head: gitHead, prPaths, tipContainsHead: c.tipContainsHead === true })
      return likely ? checkMerge(cmp!.sides, { headOid: gitHead, mergeOid: pull.baseTipOid, tipBefore: pull.baseTipPrev ?? '' }) : null
    },
    [pull.baseTipOid, pull.baseTipPrev ?? '', pull.headOid, comparison.sidesKey],
    { enabled: cmp !== null && unrecordedMergeCandidate(recordInputs) },
  )
  const recordOid = unrecordedMerge(recordInputs, unrecordedCheck.data ?? null)
  // The same, except the base also changed files the PR changes: not recordable here (Q5-A01).
  const unverifiedOid = unverifiedMerge(recordInputs, unrecordedCheck.data ?? null)
  // "Mark as merged (done elsewhere)" is offered on a ready PR whose head is on the base already.
  // A members-only PR's head is a blind: it is published from the merge box, never marked merged at it.
  const showMarkMerged = actions.canMarkMerged && !pull.state.draft && recordOid === null && !membersPull
  const base = shortBranch(pull.mergeBaseRefName) || 'the base branch'
  const canAuthorOrMember = authorOrMember && !archived
  // Who may request reviews (the author, or a member down to triage).
  const canRequestReview = identity !== null && (isAuthor || caps.canRequestReview) && !archived
  const canMember = identity !== null && isMember && !archived && guard.disabledReason === null
  // RC2 MOD: maintainers hide; readers see collapsed rows, and a hidden PR opens behind a banner.
  const canModerate = canMember && holdings.data?.maintain === true
  // Making other people's members-only posts public (DESIGN §4.6): a maintainer's bundle. The PR's
  // own text (left out, with the reason, when it is from or into a members-only branch), its
  // comments and reviews this reader opened (the maintainer's own go in the same write), offered
  // when one is someone else's.
  const isMaintainer = holdings.data?.maintain === true
  const canBundle = identity !== null && !archived && guard.disabledReason === null && repo.visibility === 'public'
  const threadPosts: BundleRequest[] = canBundle
    ? [
        ...(bundleable(pull.audience) ? [{ type: 'patch' as const, id: pull.id }] : []),
        ...thread.comments.filter((c) => bundleable(c.audience)).map((c) => ({ type: 'comment' as const, id: c.id, author: c.author })),
        ...thread.reviews.filter((r) => bundleable(r.audience)).map((r) => ({ type: 'review' as const, id: r.id, author: r.reviewer })),
      ].map(({ type, id }) => ({ type, id }))
    : []
  const othersInThread =
    (pull.audience === 'members' && pull.author !== identity) ||
    thread.comments.some((c) => c.audience === 'members' && c.author !== identity) ||
    thread.reviews.some((r) => r.audience === 'members' && r.reviewer !== identity)
  const moderation = useThreadModeration(sdk, ready, repo, thread.moderationInput, thread.moderation)
  const threadHidden = moderation?.thread ?? null
  const threadCollapsed = threadHidden !== null && !threadRevealed
  // The author's next step is said inside the approvals card when it shows.
  const approvalsCard =
    thread.approvals !== null &&
    !nobodyElseReviews({ reviews: thread.approvals.summary.rows.length + (thread.verdicts?.approvals ?? 0) + (thread.verdicts?.changesRequested ?? 0), policy: thread.approvals.policy, members: thread.members, author: pull.author })
  const verdictTone = verdictSummary(thread.approvals, thread.verdicts, pull.headOid)?.tone ?? null
  const authorNextTone = nextStepTone(verdictTone, actions.unmetRules.length)
  // One primary action: the merge for whoever can merge here now; else the review.
  const [mergeBlocked, setMergeBlocked] = useState(false)
  const mergeLeads = actions.canMerge && wide && !archived && !pull.state.draft && actions.unmetRules.length === 0 && verdictTone !== 'changes' && !mergeBlocked
  const authorNextBranch = pull.sourceRefName === null ? null : shortBranch(pull.sourceRefName)
  const authorNext = nextStepCopy(authorNextTone, repo.name, authorNextBranch, crossRepo)
  const nextInCard = authorNextStep && approvalsCard && tab === 'conversation' && !threadCollapsed

  // Who the comment or review text is for (DESIGN §10): the PR's audience, or Members when picked.
  // A message to specific people re-lists its people for every reply (DESIGN D26), and so does a
  // forwarded one ("Forward to…": the comment answers it, so none of its people are left out).
  const [forwarded, setForwarded] = useState<ParentLetter | null>(null)
  const letterThread = useMemo(() => {
    const t = letterThreadOf([pull])
    return forwarded === null ? t : { ...t, parents: [...t.parents, forwarded] }
  }, [pull, forwarded])
  const audience = useComposerAudience(home, {
    parent: pull.audience ?? 'public',
    members: thread.members,
    maintainer: holdings.data?.maintain === true,
    thread: letterThread,
    writtenWhilePrivate: pull.writtenWhilePrivate === true,
  })
  const letterAsk = audience.audience === 'specificPeople' ? { letter: audience.letter, ...(forwarded !== null ? { letterParents: [forwarded] } : {}) } : {}
  // Members-only text on this page, and all this tab has opened in the repo: a public post that
  // repeats it asks first (product H8), and a draft that quotes it is never kept on disk.
  const pageTexts = useMemo(() => membersTextsOf(thread), [thread])
  const membersTexts = useMembersTexts(repo.repoId, pageTexts)
  // The unsent comment survives a reload (never stored for a private repo, nor while members-only),
  // decided for each new text: one that quotes members-only text is removed before it is stored.
  const [comment, setComment, holdDraft] = useDraftText(
    commentDraftKey(repo, pull.id, identity, pull.audience ?? 'public'),
    (text) => audience.audience === 'public' && !quotesMembersText(text, membersTexts),
  )
  const warnings = useAudienceWarnings(audience, comment, { author: pull.author, kind: 'pull' })
  // A forward the writer emptied the composer of answers nothing any more.
  useEffect(() => {
    if (comment === '') setForwarded(null)
  }, [comment])
  // The diff's composers pick their audience the same way (stable while these are).
  const inlineAudience = useMemo(
    () => ({ home, members: thread.members, maintainer: holdings.data?.maintain === true, pr: pull.audience ?? ('public' as const), author: pull.author, membersTexts }),
    [home, thread.members, holdings.data?.maintain, pull.audience, pull.author, membersTexts],
  )
  const blockingQuestion = (p: { verdict: VerdictInput; audience: ComposerAudience }): string | null =>
    publicLineQuestion({
      verdict: p.verdict,
      audience: p.audience,
      prMembersOnly: notPublic(pull.audience),
      author: pull.author,
      authorName: warningName(network, pull.author),
      // A review to specific people: its recipients read it, nobody else.
      holders: p.audience === 'specificPeople' ? new Set(audience.preview?.recipients ?? []) : audience.holders,
    })
  // A public post (a comment, a review, an edit) that repeats members-only text asks first (product H8).
  const quoteGate = useQuoteGate()
  const quoteCheck = quoteGate.check
  const quotedPost = useQuotedMembersPost(home.repo.repoId)
  const pullAudience = pull.audience
  // A members-only "Request changes" the PR's author can't read: one public line beside it (H8).
  const [publicLine, setPublicLine] = useState('')
  const commentIntent = useIntent()
  const [posting, setPosting] = useState(false)
  const [commentError, setCommentError] = useState<string | null>(null)
  const [pending, setPendingState] = useState<Pending | null>(null)
  // A maintainer's make-public dialog (DESIGN §4.6): one post of someone else's, or the thread.
  const [bundleAsk, setBundleAsk] = useState<readonly BundleRequest[] | null>(null)
  // One confirm at a time: a write asked for while one is open (a picker applying on the same
  // click that opens another action) never silently replaces it.
  const setPending = useCallback((p: SetStateAction<Pending | null>) => setPendingState((cur) => (typeof p === 'function' ? p(cur) : p === null ? null : cur ?? p)), [])
  // DESIGN §4.6: make the author's own members-only comment public. An inline one loses its file
  // name, except where the contract keeps it (mainnet L1): asked when the dialog opens, so the
  // dialog never says so before the answer is in.
  const makeCommentPublic = useCallback(
    (c: CommentView) => {
      void (async () => {
        const keeps = c.anchor === null || (sdk !== null && (await makePublicKeepsFields(sdk, repo, 'comment').catch(() => false)))
        setPending({ kind: 'make-public', id: c.id, quoted: quotedPost(c.body, c.author, 'comment'), losesFile: !keeps, letter: c.audience === 'specificPeople' })
      })()
    },
    [setPending, quotedPost, sdk, repo],
  )
  // Someone else's members-only comment, inline or not: a maintainer's bundle (DESIGN §4.6).
  const makeOthersPublic = useCallback((c: CommentView) => setBundleAsk([{ type: 'comment', id: c.id }]), [])
  // "Close with comment": the comment a close already posted, by the confirm's intent, so a retry
  // of a close that failed after it never posts the comment twice.
  const closeComment = useRef<{ intent: string; id: string } | null>(null)
  // The intent whose "Mark as merged" transition landed: its retry writes only the bypass record.
  const markLanded = useRef<string | null>(null)
  // Unsaved edits survive a reload (public repos only), bound to the revision they started from:
  // once the PR or the comment changes, the old edit is dropped, never restored over it. Like
  // the comment, never kept for members-only text, nor once it quotes members-only text.
  const storable = (text: string | null): boolean => text !== null && !quotesMembersText(text, membersTexts)
  const editDraft = useEditDraft<{ title: string; body: string; rev: number }>(
    editDraftKey(repo, pull.id, identity),
    (d) => d.rev === pull.revision,
    (d) => d.title !== pull.title || d.body !== pull.body,
    (d) => storable(publicTextOf(`${d.title}\n${d.body}`, pullAudience)),
  )
  const editing = editDraft.value
  const setEditing = (e: { title: string; body: string } | null): void => editDraft.set(e === null ? null : { title: e.title, body: e.body, rev: pull.revision })
  const commentOf = (id: string) => thread.comments.find((c) => c.id === id)
  const commentDraft = useEditDraft<{ id: string; body: string; rev: number | null }>(
    commentEditDraftKey(repo, pull.id, identity),
    (d) => thread.comments.some((c) => c.id === d.id && (c.revision ?? null) === d.rev),
    (d) => d.body !== commentOf(d.id)?.body,
    (d) => {
      const c = commentOf(d.id)
      return c !== undefined && storable(publicTextOf(d.body, c.audience, pullAudience))
    },
  )
  const editingComment = commentDraft.value
  const setEditingComment = (e: { id: string; body: string } | null): void => commentDraft.set(e === null ? null : { id: e.id, body: e.body, rev: commentOf(e.id)?.revision ?? null })
  // Q5-A11: the note sits where the discarded edit was (its comment, or the description box).
  const discarded = discardedEdits(editDraft.dropped, commentDraft.droppedValue, thread.comments.map((c) => c.id))

  // Which subtrees this viewer's comment, review or event would create (D-011). Read only once
  // the viewer turns to a write (typing, or a confirm opening); the previews are upper bounds
  // meanwhile, and a page view costs no reads.
  const hasComments = thread.comments.length > 0
  const hasReviews = thread.reviews.length > 0
  const pullParticipants = [pull.author, ...thread.comments.map((c) => c.author), ...thread.reviews.map((r) => r.reviewer)]
  const firstsReady = (comment !== '' || pending !== null) && ready && sdk !== null && identity !== null
  const commentFirst = useFirstWrite(() => commentFirsts(sdk!, repo, pull.id, identity!, hasComments), [pull.id, identity ?? '', hasComments], firstsReady)
  const reviewFirst = useFirstWrite(() => reviewFirsts(sdk!, repo, identity!, hasReviews), [pull.id, identity ?? '', hasReviews], firstsReady)
  // Review kinds are a member `event` or the author's `authorEvent`; state changes a `transition`.
  const stateType = caps.canLabel ? 'event' : 'authorEvent'
  const eventFirst = useFirstWrite(() => eventFirsts(sdk!, repo, stateType, pull.id, identity!), [pull.id, identity ?? '', stateType], firstsReady)
  const transitionFirst = useFirstWrite(() => eventFirsts(sdk!, repo, 'transition', pull.id, identity!), [pull.id, identity ?? ''], firstsReady)
  const transitionCost = previewCreate('transition', {}, transitionFirst)


  const links: MarkdownLinks = useRepoLinks(addr, home.description)

  const eventCost = previewCreate(stateType, {}, eventFirst)
  /** A CI re-run request: a member event naming the repository in `refId`, and the check in `value`. */
  const rerunCost = (check: string | null): Cost => withAddressee(previewCreate('event', check === null ? {} : { value: check }, eventFirst))
  /** Confirm an event write (the route's price checked against the balance first). */
  const confirmEvent = (p: Pending, cost: Cost = eventCost): void => {
    if (guard.check(cost, 'collab')) setPending(p)
  }
  const reviewDraft = useReviewDraft(repo, pull.id, pull.headOid, notPublic(pull.audience), membersTexts)
  // The diff's lines, as the inline comments saw them load (re-anchoring a pending review).
  const knownLines = useRef<ReadonlyMap<string, ReadonlySet<string>>>(new Map())
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  const onInlinePosted = useCallback((id?: string) => refreshRef.current(id === undefined ? undefined : (t) => t.comments.some((x) => x.id === id)), [])
  const rememberLines = useCallback((lines: ReadonlyMap<string, ReadonlySet<string>>) => {
    knownLines.current = lines
  }, [])
  // Suggestions and "Update branch": commits to the PR's source branch (the fork).
  const applied = useMemo(() => appliedSuggestions(commits.data?.commits ?? []), [commits.data])
  // Comments left on an older head whose lines the head kept unchanged (QW3-015): carried to the
  // head at those lines' new numbers, so they stay current (inline in Files changed, not Outdated
  // in Conversation) and their suggestions stay appliable, as on GitHub.
  const carryPairs = useMemo(() => {
    const out = new Map<string, { readonly from: string; readonly path: string }>()
    for (const c of thread.comments) {
      const from = c.anchor === null ? null : carryFrom(c.anchor, pull.headOid)
      if (from !== null && c.anchor !== null) out.set(`${from}\0${c.anchor.path}`, { from, path: c.anchor.path })
    }
    return [...out.values()]
  }, [thread.comments, pull.headOid])
  // The code each inline comment was left on, for Conversation (QW2-049), and the files a carry
  // compares: one cache, read on Conversation and (to carry) on Files changed.
  const snippetSources = useMemo(
    () => [
      ...thread.comments.flatMap((c) => (c.anchor === null ? [] : [snippetSource(c.anchor)].filter((s) => s !== null))),
      ...carryPairs.flatMap((p) => [
        { commit: p.from, path: p.path },
        { commit: pull.headOid.toLowerCase(), path: p.path },
      ]),
    ],
    [thread.comments, carryPairs, pull.headOid],
  )
  const snippetReader = useMemo(() => (headReader === null ? null : aliasedReader(headReader, prBlinds)), [headReader, prBlinds])
  const snippetTexts = useSnippetTexts(tab === 'conversation' || (tab === 'files' && carryPairs.length > 0) ? snippetReader : null, snippetSources)
  // One line diff per file and older head, however many comments sit on it.
  const lineMaps = useMemo(() => {
    const out = new Map<string, LineMap | null>()
    for (const p of carryPairs) {
      const before = snippetTexts.get(snippetKey({ commit: p.from, path: p.path }))
      const after = snippetTexts.get(snippetKey({ commit: pull.headOid.toLowerCase(), path: p.path }))
      if (typeof before === 'string' && typeof after === 'string') out.set(`${p.from}\0${p.path}`, lineMap(before, after))
    }
    return out
  }, [carryPairs, snippetTexts, pull.headOid])
  const carried = useMemo(() => {
    const out = new Map<string, Anchor>()
    if (lineMaps.size === 0) return out
    for (const c of thread.comments) {
      const a = c.anchor === null ? null : carryAnchor(c.anchor, pull.headOid, lineMaps.get(`${c.anchor.commitOid}\0${c.anchor.path}`))
      if (a !== null) out.set(c.id, a)
    }
    return out
  }, [thread.comments, pull.headOid, lineMaps])
  const withCarried = useCallback((c: CommentView): CommentView => {
    const a = carried.get(c.id)
    return a === undefined ? c : { ...c, anchor: a }
  }, [carried])
  const comments = useMemo(() => (carried.size === 0 ? thread.comments : thread.comments.map(withCarried)), [thread.comments, carried, withCarried])
  const anchorContext = (c: CommentView, label = true): JSX.Element | null => {
    // A carried comment shows where it is on the head now.
    const anchor = carried.get(c.id) ?? c.anchor
    if (anchor === null) return null
    const source = snippetSource(anchor)
    return (
      <AnchorContext
        anchor={anchor}
        text={source === null ? null : snippetTexts.get(snippetKey(source))}
        outdated={!anchorOnHead(anchor, pull.headOid)}
        applied={applied.get(c.id) ?? null}
        label={label}
        // The source hunk is numbered at the comment's own commit: a comment carried to the head
        // shows the head's lines instead.
        hunk={carried.has(c.id) ? null : shownHunk(c, trust)}
      />
    )
  }
  const updateIdentity = useCommitIdentityFields()
  const suggest = useSuggestions({
    repo,
    source: sourceRef,
    pull,
    comments,
    drafts: reviewDraft.draft?.comments ?? NO_DRAFTS,
    headReader,
    headOnly: comparison.headOnly,
    applied,
    // The head update's member route is role 1's (event kind 16); anyone else updates as the author.
    isMember: caps.canPush,
    isAuthor,
    // A members-only branch is pushed with git: the web commits nothing to it (suggestions, Update branch).
    signedIn: identity !== null && guard.disabledReason === null && !archived && !membersSource,
    branchAhead: sync?.kind === 'ahead',
    onCommitted: (c) => {
      // The browser commit moved the source branch: re-read it with the PR (a same-repo branch is
      // read from the repo home), and until a read shows the new tip, a lagging read at the old
      // one must not offer to move the PR head back to it (#556).
      // (keepSession: a commit changes refs, not members or keys; a new session would re-key and
      // remount the page, dropping this record and the runner's result)
      if (pull.sourceRefName !== null) setBranchWrite({ ref: pull.sourceRefName, head: c, to: 'committed', from: gitHead })
      refresh((t) => t.pull.headOid === c)
      reloadHome?.({ keepSession: true })
      if (crossRepo) sourceState.reload()
    },
  })
  const sourceWrite = suggest.branchWrite
  const branchRun = useMemo(() => ({ at: suggest.runner.at, view: suggest.runner.view }), [suggest.runner.at, suggest.runner.view])
  // The source repo's default branch (never deleted after a merge): the base repo's own config
  // for a same-repo PR, else read once the merger could delete there.
  const sourceDefault = useAsync(
    async () => (sourceRef === null ? home.config?.defaultBranch ?? 'main' : await readDefaultBranch(sdk!, sourceRef)),
    [ready, sourceRef?.repoId ?? '', home.config?.defaultBranch ?? '', sourceWrite.can],
    { enabled: ready && sdk !== null && (open ? sourceWrite.can : closedWrite.can) },
  )
  const canResolve = identity !== null && (isAuthor || caps.canResolve) && !writeBlocked && guard.disabledReason === null
  // Stable across renders (the diff's lines re-render only when these change): the handler
  // reads the latest confirm (cost and guard) through a ref.
  // A resolve names the thread's root in `refId` (QW4-039).
  const confirmResolve = useRef((p: Pending): void => confirmEvent(p, withAddressee(eventCost)))
  confirmResolve.current = (p: Pending): void => confirmEvent(p, withAddressee(eventCost))
  const resolvedKey = review.resolvedThreads.join(',')
  const threadActions = useMemo<ThreadActions>(
    () => ({
      canResolve,
      resolved: new Set(resolvedKey === '' ? [] : resolvedKey.split(',')),
      onResolve: (root, resolve) => {
        confirmResolve.current({ kind: 'resolve', root, resolve })
      },
      viewer: identity,
      // A public comment's edit is public text: it asks first when it repeats members-only text.
      onEdit: (c, body) => quoteCheck(publicTextOf(body, editIsPublic(c) ? undefined : c.audience, pullAudience), membersTexts, () => setPending({ kind: 'edit-comment', id: c.id, body }), { before: c.body }),
      onDelete: (c) => setPending({ kind: 'delete-comment', id: c.id }),
      ...(home.repo.visibility === 'public' ? { onMakePublic: makeCommentPublic } : {}),
      ...(canBundle ? { onMakeOthersPublic: makeOthersPublic } : {}),
      ...(moderation ? { hidden: moderation } : {}),
    }),
    [canResolve, resolvedKey, identity, setPending, moderation, quoteCheck, membersTexts, pullAudience, makeCommentPublic, makeOthersPublic, canBundle, home.repo.visibility],
  )
  const commentCost = composeCost(repo, 'comment', { body: comment.trim() }, commentFirst, audience.audience, audience.preview?.recipients?.length)
  // "Forward to…" (DESIGN D26): the quoted text starts the comment, which answers the message:
  // its people (and the thread's) are re-listed, the viewer adds more. Its text is never kept at
  // rest: the draft is held off disk before the text goes in.
  const forward = (author: string, body: string, letter: { readonly recipients: readonly string[]; readonly group: ParentLetter['group'] }): void => {
    const text = `${forwardText(warningName(network, author), body)}${comment}`
    holdDraft(true, '')
    setForwarded({ recipients: letter.recipients, group: letter.group })
    audience.sendTo(NO_LETTER_ASK)
    setComment(text)
  }
  const quoting = audience.audience === 'public' && quotesMembersText(comment, membersTexts)
  // A text over its field: stored whole by a maintainer or writer (forge-v2.md §6.3).
  const commentLong = useLongCompose(repo, 'comment', comment.trim())
  const commentTooLong = composeTooLong(repo, 'comment', { body: comment.trim() }, commentLong)
  // A review from the conversation box: refused before signing when the viewer's role gives no
  // verdict (Read or Triage, DESIGN §3.5), which says so and offers it as a comment.
  const reviewAs = (v: VerdictInput): void => {
    const refusal = verdictRefusal(viewerRole, v)
    setVerdictRefused(refusal)
    if (refusal !== null) return
    if (commentTooLong || !guard.check(composeCost(repo, 'review', { body: comment.trim() }, reviewFirst, audience.audience, audience.preview?.recipients?.length), 'collab')) return
    const review = { kind: 'review' as const, verdict: v, body: comment.trim(), audience: audience.audience, ...letterAsk }
    // A public review's text is public: it asks first when it repeats members-only text.
    quoteCheck(publicTextOf(review.body, review.audience, pull.audience), membersTexts, () => setPending(review))
  }
  const editLong = useLongCompose(repo, 'patch', editing?.body ?? '', {
    title: editing?.title ?? '',
    baseRefName: pull.baseRefName,
    sourceRefName: pull.sourceRefName ?? '',
  })
  // an inline comment's path shares a private comment's room (as `updateComment` reads it)
  const editedPath = thread.comments.find((x) => x.id === editingComment?.id)?.anchor?.path
  const commentEditLong = useLongCompose(repo, 'comment', editingComment?.body ?? '', editedPath === undefined ? {} : { path: editedPath })
  // "Close with comment" (QW2-008): the composer's text goes with a close or reopen when it could be
  // posted. One that repeats members-only text asks first: posted with the close, or neither happens.
  const withComment = comment.trim() !== '' && !writeBlocked && !commentTooLong ? comment.trim() : null
  // The repo's milestones, for the picker (QW2-050): read for members only (only they can set one).
  const milestones = useAsync(
    () => readMilestones(sdk!, repo),
    [ready, repoKey(repo), canMember && caps.canMilestone ? 1 : 0],
    { enabled: ready && sdk !== null && canMember && caps.canMilestone },
  )

  const postComment = async (confirmed = false): Promise<void> => {
    // A locked session's "Unlock to comment" opens the unlock before there is any text to post.
    if (!identity && locked) {
      guard.check(commentCost, 'collab', 'comment')
      return
    }
    if (posting || comment.trim() === '' || commentTooLong || audience.blocked !== null || !guard.check(commentCost, 'collab', 'comment')) return
    if (!sdk || !signer) return
    if (quoting && !confirmed) {
      quoteCheck(comment, membersTexts, () => void postComment(true))
      return
    }
    setPosting(true)
    setCommentError(null)
    // Until the outcome is known, a reload must not bring the text back to be posted again.
    holdDraft(true, comment)
    try {
      const r = await createComment(sdk, signer, repo, { targetId: pull.id, body: comment.trim(), intent: commentIntent.intent, post: postContext, audience: audience.audience, ...letterAsk })
      setComment('')
      holdDraft(false, '')
      commentIntent.renew()
      audience.reset()
      setForwarded(null)
      refresh((t) => t.comments.some((c) => c.id === r.documentId))
    } catch (e) {
      // Another tab of this identity wrote it: the composer's text is on chain, clear it.
      if (e instanceof SupersededWriteError) {
        setComment('')
        holdDraft(false, '')
        commentIntent.renew()
        refresh()
      } else if (!(e instanceof UnconfirmedWriteError)) {
        // Nothing was sent: keep the draft again. (Sent but unconfirmed: it stays held.)
        holdDraft(false, comment)
      }
      setCommentError(guard.failed(e))
    } finally {
      setPosting(false)
    }
  }

  /** Post a review-parity event by whichever route the viewer holds. */
  const post = async (kind: EventKind, intent: string, payload: { value?: string; oidHex?: string; refId?: string } = {}): Promise<string> => {
    if (!sdk || !signer) throw new Error('sign in to continue')
    // The member route only for a kind this viewer's role may write as a member (else the author's).
    const r = await postTargetEvent(sdk, signer, repo, { target, kind, author: pull.author, isMember: memberMayWriteEvent(viewerRole, EVENT_KIND_CODE[kind]), payload, intent })
    return r.documentId
  }

  const runPending = async (intent: string): Promise<void> => {
    if (!sdk || !signer || pending === null) throw new Error('sign in to continue')
    const p = pending
    switch (p.kind) {
      case 'state': {
        // The comment first, as GitHub posts it.
        if (p.comment !== undefined && closeComment.current?.intent !== intent) {
          const r = await createComment(sdk, signer, repo, { targetId: pull.id, body: p.comment, intent: `${intent}:comment`, post: postContext, audience: audience.audience, ...letterAsk }).catch((e: unknown) => {
            if (e instanceof SupersededWriteError) return { documentId: e.documentId }
            throw e
          })
          closeComment.current = { intent, id: r.documentId }
          setComment('')
          commentIntent.renew()
        }
        const posted = closeComment.current?.intent === intent ? closeComment.current.id : null
        try {
          await setTargetState(sdk, signer, repo, { target: stateTarget, action: p.to, isMember: caps.canCloseReopen, intent })
        } catch (e) {
          // The comment is posted: show it while the close is retried.
          if (posted !== null) refresh((t) => t.comments.some((c) => c.id === posted))
          throw e
        }
        refresh((t) => t.pull.state.open === (p.to === 'reopen') && (posted === null || t.comments.some((c) => c.id === posted)))
        return
      }
      case 'mark-merged':
        // A maintainer recording it past unmet branch rules: the bypass is recorded on the PR,
        // as the merge box and `dg pr merge --event-only --override-policy` record theirs.
        await markMerged({
          intent,
          bypass: p.bypass,
          landed: markLanded,
          recheck: recheckMembers,
          merge: () => setTargetState(sdk, signer, repo, { target: stateTarget, action: 'merge', isMember: caps.canMerge, oidHex: p.oid, intent }),
          recordBypass: (rules) => recordPolicyBypass(sdk, signer, repo, { target, rules, mergeOid: p.oid, intent: `${intent}:bypass` }),
          describe: guard.failed,
        })
        refresh((t) => t.pull.state.merged)
        return
      case 'review': {
        const r = await createReview(sdk, signer, repo, { patchId: pull.id, verdict: p.verdict, commitOid: pull.headOid, body: p.body, intent, post: postContext, audience: p.audience, ...(p.letter ? { letter: p.letter } : {}), ...(p.letterParents ? { letterParents: p.letterParents } : {}) })
        // The public line the author can read, after the members-only review (one intent per action).
        const line = publicLine.trim()
        // The review is on Platform: a failed line never fails the action (a retry would sign the
        // review again). It goes back to the composer, to post as a comment.
        const lineFailed: string | null =
          line !== '' && blockingQuestion(p) !== null
            ? await createComment(sdk, signer, repo, { targetId: pull.id, body: line, intent: `${intent}:public-line`, post: postContext, audience: 'public' }).then(
                () => null,
                (e: unknown) => (e instanceof SupersededWriteError ? null : guard.failed(e)),
              )
            : null
        setPublicLine('')
        audience.reset()
        // On Platform now; remembered until a read shows it, so a reload before then still says so.
        if (ownScope !== null) rememberOwnReview(ownScope, { id: r.documentId, verdict: p.verdict, at: Date.now() })
        setOwnTick((n) => n + 1)
        setComment(lineFailed === null ? '' : line)
        if (lineFailed !== null) setCommentError(`Your review is posted, but its public line wasn't: ${lineFailed} The line is back in the comment box: post it as a comment.`)
        commentIntent.renew()
        refresh((t) => t.reviews.some((x) => x.id === r.documentId), SUBMIT_WAIT)
        return
      }
      case 'draft':
        await setTargetState(sdk, signer, repo, { target: stateTarget, action: p.to, isMember: caps.canDraftReady, intent })
        refresh((t) => t.pull.state.draft === (p.to === 'draft'))
        return
      case 'rerun': {
        const r = await requestRerun(sdk, signer, repo, { target, sha: pull.headOid, check: p.check, intent })
        refresh((t) => t.ciReruns.some((x) => x.id === r.documentId))
        return
      }
      case 'head': {
        // Judged again at the click, from a fresh ref read (a members-only branch's tip is the home's
        // fold, re-read only with the home): the banner may show a tip the branch has since left
        // (after a browser commit, an Update PR head to it moved the PR backward, #556).
        const name = pull.sourceRefName
        const tip = await currentSourceTip()
        const refusal = headUpdateRefusal({ proposed: p.oid, tip, head: gitHead, branch: name === null ? 'The source branch' : shortBranch(name) })
        if (refusal !== null) {
          if (crossRepo) sourceState.reload()
          else reloadHome?.({ keepSession: true })
          throw new Error(refusal)
        }
        await post('headUpdate', intent, { oidHex: p.oid })
        refresh((t) => t.pull.headOid === p.oid)
        return
      }
      case 'request':
        await post(p.remove ? 'reviewRequestRemove' : 'reviewRequest', intent, { refId: p.who })
        refresh((t) => t.review.requestedReviewers.some((r) => r.identity === p.who) !== p.remove)
        return
      case 'dismiss':
        if (p.row.dismissId === null) throw new Error('no review of theirs counts on this head')
        await post('reviewDismiss', intent, { refId: p.row.dismissId, ...(p.reason ? { value: p.reason } : {}) })
        refresh((t) => t.review.dismissedReviews.some((d) => d.reviewId === p.row.dismissId))
        return
      case 'labels': {
        const change = { ...p.change, add: await ensureStandardLabels(sdk, signer, repo, p.change.add, p.define ?? [], intent) }
        // One event per label (the contract's shape), one confirm for all of them.
        await applySetChange(change, intent, (label, add, i) => setLabel(sdk, signer, repo, { target, label, add, intent: i }))
        refresh((t) => setChangeShows(t.pull.state.labels, change))
        return
      }
      case 'assignees':
        await applySetChange(p.change, intent, (who, add, i) => setAssignee(sdk, signer, repo, { target, assignee: who, assign: add, intent: i }))
        refresh((t) => setChangeShows(t.pull.state.assignees, p.change))
        return
      case 'milestone':
        await setMilestone(sdk, signer, repo, { target, title: p.title, intent })
        refresh((t) => t.review.milestone === p.title)
        return
      case 'delete-branch':
      case 'restore-branch':
        await p.run()
        if (pull.sourceRefName !== null) setBranchWrite({ ref: pull.sourceRefName, head: pull.headOid, to: p.kind === 'delete-branch' ? 'deleted' : 'restored' })
        sourceState.reload()
        // The branch list moved (a same-repo branch is read from the repo home). Keep the
        // session so the page's BranchWrite survives until a read shows the write.
        reloadHome?.({ keepSession: true })
        return
      case 'define-label':
        await defineLabel(sdk, signer, repo, { name: p.name, color: p.color, description: p.description, intent: `${intent}:def` })
        await setLabel(sdk, signer, repo, { target, label: p.name, add: true, intent: `${intent}:apply` })
        refresh((t) => t.pull.state.labels.includes(p.name))
        return
      case 'retarget': {
        // Read the branch again (dg does): a retarget to a branch deleted since the page loaded
        // would never count for a merge. A private repo's refs are not read from here.
        if (repo.visibility !== 'private') {
          const now = await readBranchState(sdk, repo, p.base)
          if (now === null || now.state === 'unborn') throw new Error(`${shortBranch(p.base)} is no longer a branch of this repo; reload to see its branches`)
        }
        await post('retarget', intent, { value: p.base })
        refresh((t) => t.pull.mergeBaseRefName === p.base)
        return
      }
      case 'edit-pull': {
        const changes: { title?: string; body?: string } = {}
        if (p.title !== pull.title) changes.title = p.title
        if (p.body !== pull.body) changes.body = p.body
        await editDraft.saving(() => updateTarget(sdk, signer, repo, {
          type: 'patch',
          id: pull.id,
          ...changes,
          expectedRevision: BigInt(pull.revision),
          seal: {
            current: { title: pull.title, body: pull.long?.field ?? pull.body, baseRefName: pull.baseRefName, sourceRefName: pull.sourceRefName ?? undefined },
            bind: { number: pull.number, ...(pull.membersPatch !== undefined ? { headOid: hexToBytes(pull.initialHeadOid) } : {}) },
            ...(pull.epoch !== null ? { patchEpoch: pull.epoch } : {}),
            // A members-only PR keeps its branch hashes and its own head's real value and salt.
            ...(pull.membersPatch !== undefined
              ? {
                  members: {
                    basePublic: pull.membersPatch.basePublic,
                    sourcePublic: pull.membersPatch.sourcePublic,
                    ...(pull.membersPatch.head !== undefined ? { head: { real: hexToBytes(pull.membersPatch.head.real), salt: hexToBytes(pull.membersPatch.head.salt) } } : {}),
                  },
                }
              : {}),
            imported: pull.importedRaw ?? null,
          },
          intent,
        }))
        setEditing(null)
        refresh((t) => t.pull.title === p.title && t.pull.body === p.body)
        return
      }
      case 'delete-comment':
        await deleteComment(sdk, signer, repo, p.id)
        refresh((t) => !t.comments.some((x) => x.id === p.id))
        return
      case 'resolve':
        await post(p.resolve ? 'threadResolve' : 'threadUnresolve', intent, { refId: p.root })
        refresh((t) => t.review.resolvedThreads.includes(p.root) === p.resolve)
        return
      case 'lock':
        // A member transition (18/19): from then on consensus refuses non-members' comments and reviews.
        await setLock(sdk, signer, repo, { target: stateTarget, lock: p.on, isMember: caps.canLock, intent })
        refresh((t) => t.locked === p.on)
        return
      case 'hide':
        await setHidden(sdk, signer, repo, { target, item: p.item, reason: p.reason, hide: p.hide, intent })
        if (p.closeAndLock) {
          // Separate writes (a batch holds one transition): close, then lock, each skipped when done.
          if (open) await setTargetState(sdk, signer, repo, { target: stateTarget, action: 'close', isMember: caps.canCloseReopen, intent: `${intent}:close` })
          if (!thread.locked) await setLock(sdk, signer, repo, { target: stateTarget, lock: true, isMember: caps.canLock, intent: `${intent}:lock` })
        }
        // With "also close and lock", until the close and the lock show as well.
        refresh((t) => isHiddenByHide(t.moderation, p.item) === p.hide && (!p.closeAndLock || (!t.pull.state.open && t.locked)))
        return
      case 'make-public': {
        const c = thread.comments.find((x) => x.id === p.id)
        await makePostPublic(sdk, signer, repo, {
          type: 'comment',
          id: p.id,
          opened: { body: c?.body ?? '', ...(c?.anchor ? { path: c.anchor.path } : {}), ...provenanceOf(c?.importedRaw) },
          ...(c?.revision !== undefined ? { expectedRevision: BigInt(c.revision) } : {}),
          dropProof: holdings.data !== null && !isMember,
          intent,
        })
        refresh((t) => t.comments.some((x) => x.id === p.id && x.audience !== 'members'))
        return
      }
      case 'make-pull-public':
        await makePostPublic(sdk, signer, repo, {
          type: 'patch',
          id: pull.id,
          opened: { title: pull.title, ...(pull.body === '' ? {} : { body: pull.body }), ...provenanceOf(pull.importedRaw) },
          expectedRevision: BigInt(pull.revision),
          dropProof: holdings.data !== null && !isMember,
          intent,
        })
        refresh((t) => t.pull.audience === undefined)
        return
      case 'make-review-public':
        await makeReviewTextPublic(sdk, signer, repo, { reviewId: p.id, patchId: pull.id, text: p.text, post: postContext, intent })
        refresh((t) => t.reviews.some((r) => r.id === p.id && r.madePublic === true))
        return
      case 'edit-comment': {
        const c = thread.comments.find((x) => x.id === p.id)
        await commentDraft.saving(() => updateComment(sdk, signer, repo, {
          id: p.id,
          body: p.body,
          ...(c ? commentEditDrops(c, thread.comments, { isMember, allReadable: totalHidden(thread.hidden) === 0 }) : {}),
          ...(c?.revision !== undefined ? { expectedRevision: BigInt(c.revision) } : {}),
          seal: { current: { body: c?.body ?? '', path: c?.anchor?.path }, bind: { targetId: pull.id }, imported: c?.importedRaw ?? null, ...(c?.letter ? { letter: c.letter } : {}) },
          intent,
        }))
        setEditingComment(null)
        refresh((t) => t.comments.some((x) => x.id === p.id && x.body === p.body))
        return
      }
    }
  }

  const pendingCost = ((): Cost => {
    if (pending === null) return eventCost
    switch (pending.kind) {
      case 'review': {
        const review = composeCost(repo, 'review', { body: pending.body }, reviewFirst, pending.audience, audience.preview?.recipients?.length)
        return publicLine.trim() !== '' && blockingQuestion(pending) !== null ? sumPreviews([review, composeCost(repo, 'comment', { body: publicLine.trim() }, commentFirst)]) : review
      }
      case 'mark-merged':
        return pending.bypass.length > 0
          ? addCosts(transitionCost, previewCreate('event', { value: bypassValue(pending.bypass) }))
          : transitionCost
      case 'state':
        return pending.comment === undefined ? transitionCost : addCosts(transitionCost, composeCost(repo, 'comment', { body: pending.comment }, commentFirst, audience.audience, audience.preview?.recipients?.length))
      case 'draft':
      case 'lock':
        return transitionCost
      case 'hide': {
        const hide = hideCost(repo, pending)
        const extra = pending.closeAndLock ? (open ? 1 : 0) + (thread.locked ? 0 : 1) : 0
        return previewCredits(hide.credits + extra * transitionCost.credits, undefined, shownCredits(hide) + extra * shownCredits(transitionCost))
      }
      case 'labels':
        return sumPreviews([
          ...(pending.define ?? []).map((d) => previewCreate('label', { name: d.name, color: d.color, description: d.description })),
          ...[...pending.change.add, ...pending.change.remove].map((value) => previewCreate('event', { value })),
        ])
      // These name an identity, a review or a thread in `refId` (QW4-039: previewed without it).
      case 'assignees':
        return sumPreviews([...pending.change.add, ...pending.change.remove].map((value) => withAddressee(previewCreate('event', { value }))))
      case 'request':
      case 'resolve':
        return withAddressee(eventCost)
      case 'rerun':
        return rerunCost(pending.check)
      case 'milestone':
        return previewCreate('event', pending.title === null ? {} : { value: pending.title })
      case 'retarget':
        return previewCreate('event', { value: pending.base })
      case 'delete-branch':
      case 'restore-branch':
        return previewCreate('refUpdate')
      case 'dismiss':
        return withAddressee(previewCreate('event', { value: pending.reason }, eventFirst))
      case 'define-label':
        return addCosts(previewCreate('label', { name: pending.name, color: pending.color, description: pending.description }), previewCreate('event', { value: pending.name }))
      case 'edit-pull':
        return editCost(repo, 'patch', { title: pending.title, body: pending.body })
      case 'edit-comment':
        return editCost(repo, 'comment', { body: pending.body })
      case 'delete-comment':
        return previewDelete('comment')
      case 'make-public':
        return editCost(repo, 'comment', { body: thread.comments.find((x) => x.id === pending.id)?.body ?? '' })
      case 'make-review-public':
        return composeCost(repo, 'comment', { body: pending.text }, commentFirst)
      case 'make-pull-public':
        return editCost(repo, 'patch', { title: pull.title, body: pull.body })
      default:
        return eventCost
    }
  })()
  const nameOf = usePersonLabels(pending?.kind === 'assignees' ? [...pending.change.add, ...pending.change.remove] : pending?.kind === 'request' ? [pending.who] : [])
  const confirm = confirmText(pending, pull.number, caps.canLabel, pull.headOid, base, pull.madePublicBy !== undefined, nameOf)

  // ---- conversation ------------------------------------------------------------------------------
  // Replies to an inline thread show under its root, not on their own.
  const inlineIds = useMemo(() => new Set(inlineCommentIds(thread.comments)), [thread.comments])
  // Under the thread's root (a reply to a reply belongs to the same thread).
  const repliesOf = useMemo(() => repliesByRoot(thread.comments), [thread.comments])
  // A mirrored PR's review comments under the review they were submitted with (QW2-010).
  const conversation = useMemo(
    () =>
      nestThreadReplies(
        foldMirroredReviews(
          timeline
            .filter((t) => !(t.kind === 'comment' && t.comment.replyTo !== null && inlineIds.has(t.comment.id)))
            // A comment carried to the head (QW3-015) names its place there.
            .map((t) => (t.kind === 'comment' && carried.has(t.comment.id) ? { ...t, comment: withCarried(t.comment) } : t)),
          (it) => (it.kind === 'review' ? trustedOrigin(it.review.origin, it.review.reviewer, trust) : trustedOrigin(it.comment.origin, it.comment.author, trust)),
        ),
        inlineIds,
      ),
    [timeline, inlineIds, trust, carried, withCarried],
  )
  const resolved = new Set(review.resolvedThreads)
  const eventText = (e: Event): HeadUpdatePhrase | null => (e.kind === 'headUpdate' && e.id ? phrases.data?.get(e.id) ?? null : null)

  const counts = {
    conversation: thread.comments.length + thread.reviews.length,
    // A walk that stopped at its limit has no exact count: "many".
    commits: commits.data === null ? null : commits.data.total ?? ('many' as const),
    // The runs that count (the summary's total), as the checks row says.
    checks: checkSummary?.total ?? null,
    files: cmp?.changes.length ?? null,
  }
  const status = merged
    ? { label: 'Merged', icon: <GitMerge className="h-4 w-4" aria-hidden />, bg: STATE_FILL.done }
    : !open
      ? { label: 'Closed', icon: <GitPullRequestClosed className="h-4 w-4" aria-hidden />, bg: STATE_FILL.closed }
      : pull.state.draft
        ? { label: 'Draft', icon: <GitPullRequestDraft className="h-4 w-4" aria-hidden />, bg: STATE_FILL.draft }
        : { label: 'Open', icon: <GitPullRequest className="h-4 w-4" aria-hidden />, bg: STATE_FILL.open }
  const linkedUpstream = importedHost(pull.importedUrl, mirrorRepo(home.description)) !== null
  // A mirrored description's #n are the source forge's numbers, not this PR's (QW2-054 applies here only).
  const linked = linkedUpstream ? linkedIssues(pull.body) : prLinkedIssues(pull.body, pull.number)
  // The open issues "Fixes #n" names, for the merge box's "Close #n after merging" (QW-015): read
  // only for a viewer who can merge an open PR. An imported description's #n is the source
  // forge's (as it renders): the native issue a trusted mirror recorded with that upstream number.
  const linkedKey = linked.join(',')
  const linkedOpen = useAsync(
    async () => {
      if (!linkedUpstream) return linkedIssueTargets(sdk!, repo, linked)
      const hits = await Promise.all(linked.slice(0, LINKED_ISSUES_MAX).map((n) => resolveUpstreamNumber(sdk!, repo, n, thread.members)))
      return linkedIssueTargets(sdk!, repo, hits.flatMap((h) => (h?.type === 'issue' ? [h.number] : [])))
    },
    [ready, repoKey(repo), linkedKey, linkedUpstream],
    { enabled: ready && sdk !== null && linked.length > 0 && open && actions.canMerge && !archived },
  )
  const closeLinked: CloseIssuesOption | null = useMemo(() => {
    const issues = (linkedOpen.data ?? []).filter((i) => i.open)
    if (issues.length === 0 || !sdk || !signer) return null
    return {
      issues: issues.map((i) => ({ number: i.number, title: i.title })),
      omitted: Math.max(0, linked.length - LINKED_ISSUES_MAX),
      close: async (n: number, tag?: TagSigner) => {
        const i = issues.find((x) => x.number === n)
        if (i === undefined) throw new Error(`#${n} is not an open issue here`)
        await setTargetState(sdk, tag ? tag(signer) : signer, repo, {
          target: { id: i.id, number: i.number, type: 'issue', author: i.author },
          action: 'close',
          isMember: true,
          // An imported PR's links are mapped from the source's numbers: not named as the cause.
          ...(linkedUpstream ? {} : { closedByPr: pull.number }),
          intent: `close-linked:${repo.repoId}:${pull.number}:${i.number}`,
        })
      },
    }
  }, [linkedOpen.data, sdk, signer, repo, pull.number, linked.length, linkedUpstream])
  // D-104: a merged PR's header says what happened ("2 commits merged into main"), not "wants to".
  // Who recorded the merge is in the timeline. A count only from a real comparison (not the
  // first-parent fallback).
  const mergedLead = counts.commits === null || cmp?.fellBack === true ? 'Merged' : `${plural(counts.commits, 'commit')} merged`
  const checkout = checkoutCommand(repo, pull.number)
  // A closed or merged PR's source branch, still at its head, and the viewer may delete it (QW2-057);
  // or deleted, and the viewer may restore it at the head (QW3-052).
  const closedBranch = ((): { label: string; restore: boolean; run: () => Promise<void> } | null => {
    const name = pull.sourceRefName
    if (open || closedSource === null || name === null || membersSource || (sync?.kind !== 'in-sync' && sync?.kind !== 'deleted')) return null
    const label = `${sourcePrefix}${shortBranch(name)}`
    if (sync.kind === 'deleted') {
      // Who could delete it may restore it: the head is still stored there (only the ref moved).
      const restorable = closedWrite.known && closedWrite.can && closedSource.visibility === 'public' && pull.headOid !== '' && !(closedSource.repoId === repo.repoId && name === pull.mergeBaseRefName)
      if (!restorable) return null
      const head = pull.headOid
      return { label, restore: true, run: () => restoreSourceBranch(closedSource, name, head) }
    }
    const offer = deleteBranchOffer({
      refName: name,
      source: { visibility: closedSource.visibility, sameRepo: closedSource.repoId === repo.repoId },
      canWrite: closedWrite.known ? closedWrite.can : null,
      baseRefName: pull.mergeBaseRefName,
      defaultBranch: sourceDefault.data,
      headOid: pull.headOid,
    })
    if (offer.kind !== 'offer') return null
    const head = pull.headOid
    return { label, restore: false, run: () => deleteSourceBranch(closedSource, name, head) }
  })()
  // A closed PR whose branch is gone reopens once the branch is restored, as on GitHub (QW3-052).
  const reopenBlocked = !open && !merged && closedBranch?.restore === true ? `Restore the ${shortBranch(pull.sourceRefName ?? '')} branch first: a pull request reopens with its branch.` : null
  // The repo holding the source branch, for the merge box's last-moment re-read (QW3-013).
  const branchRepo = sourceRef ?? (crossRepo ? null : repo)
  const currentSourceTip = async (): Promise<string | null> => {
    const name = pull.sourceRefName
    if (!sdk || name === null || branchRepo === null) return null
    // A members-only branch is never read by its public hash (the nodes would learn `sha256(name)`):
    // its tip is the member's fold, read with the home.
    return membersSource ? (tipOidOf(home.branches.find((b) => b.refName === name)) ?? null) : await readBranchTip(sdk, branchRepo, name)
  }
  const checkSourceBranch = async (): Promise<string | null> => {
    const name = pull.sourceRefName
    if (!sdk || name === null || branchRepo === null) return null
    const tip = await currentSourceTip()
    if (tip === null || tip.toLowerCase() === gitHead.toLowerCase()) return null
    // Show the banner with its "Update PR head" (a same-repo branch is read from the repo home).
    if (crossRepo) sourceState.reload()
    else reloadHome?.()
    return `${shortBranch(name)} moved to ${tip.slice(0, 7)} since this page read it, ahead of this PR's head ${gitHead.slice(0, 7)}. Update the PR head first, so the merge includes those commits.`
  }

  // A merge (the box's, or "Mark as merged") judged again at the click with the members (and a
  // counted check's runners) read then: the page's reads can be minutes old. Throws when they
  // cannot be read, and refuses when there is no connection to read them: either stops the merge.
  const recheckMembers = async (bypass: readonly string[]): Promise<string | null> => {
    const problem = await recheckPageMerge(
      sdk,
      repo,
      network,
      {
        gate: { pull, viewer, protectedPatterns: home.config?.protectedPatterns ?? [], maintainersOnly: policyNow?.approverRole === 1 },
        policy: rules.policy,
        status: rules.status,
        approvals: thread.approvals,
        requiredChecks,
        checkRuns: checks.data,
        // Judged again with the members read at the click, as the approvals are.
        codeOwners: codeOwnerJudge.withMembers,
      },
      bypass,
    )
    // Refused: show the page as the members (and the runners, cached by the recheck) stand now.
    if (problem !== null && sdk) {
      holdings.reload()
      checks.reload()
      refresh()
    }
    return problem
  }

  const sourceAddr = sourceRef === null ? null : { owner: sourceRef.ownerId, name: sourceRef.name }
  const editBlocked = editing === null || editing.title.trim() === '' || (editing.title.trim() === pull.title && editing.body === pull.body) || (editLong.long ? editLong.problem !== null : utf8Length(editing.body) > BODY_MAX) || guard.disabledReason !== null
  const saveEdit = (): void => {
    if (editing === null || editBlocked) return
    const edit = { kind: 'edit-pull' as const, title: editing.title.trim(), body: editing.body }
    // A public PR's edit is public text: it asks first when it repeats members-only text.
    quoteCheck(publicTextOf(`${edit.title}\n${edit.body}`, pull.audience), membersTexts, () => setPending(edit), { before: `${pull.title}\n${pull.body}` })
  }

  return (
    <AuthorRolesProvider owner={repo.ownerId} members={thread.members} authors={tab === 'conversation' ? threadAuthorIds(pull.author, thread.timeline) : []}>
    <div className="space-y-4" data-testid="pull-page">
      {/* Header */}
      <div>
        {editing ? (
          <div className="space-y-2">
            <Field label="Title" htmlFor="edit-pr-title">
              <Input id="edit-pr-title" value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} maxLength={256} />
            </Field>
            <MembersEditHint marks={pull} />
            <div className="flex gap-2">
              <Button
                variant="primary"
                size="sm"
                disabled={editBlocked}
                onClick={saveEdit}
              >
                Save
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setEditing(null)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
            <h1 ref={titleRef} tabIndex={-1} className="min-w-0 basis-full break-words text-2xl outline-none sm:flex-1">
              {pull.title || '(untitled)'} <span className="font-mono font-normal text-anvil-500 dark:text-anvil-400" data-testid="pull-number">{numberLabel(pull.number, shownUpstreamNumber(pull, repo, thread.members))}</span>
            </h1>
            {isAuthor ? (
              <Button variant="outline" size="sm" onClick={() => setEditing({ title: pull.title, body: pull.body })} disabled={writeBlocked || longEditBlock(pull.long) !== null} title={composeBlock ?? longEditBlock(pull.long) ?? undefined}>
                <Pencil className="h-3.5 w-3.5" aria-hidden /> Edit
              </Button>
            ) : null}
            {isAuthor && (pull.audience === 'members' || pull.audience === 'specificPeople') && repo.visibility === 'public' ? (
              <MakePublicButton
                onClick={() => setPending({ kind: 'make-pull-public', quoted: quotedPost(`${pull.title}\n${pull.body}`, pull.author, 'pull request'), letter: pull.audience === 'specificPeople' })}
                disabled={writeBlocked || guard.disabledReason !== null || longEditBlock(pull.long) !== null}
                title={longEditBlock(pull.long) ?? undefined}
              />
            ) : null}
            {canBundle && !isAuthor && bundleable(pull.audience) && !ofMembersOnlyBranch(pull) ? <MakeOthersPublicButton onClick={() => setBundleAsk([{ type: 'patch', id: pull.id }])} /> : null}
            {canBundle && isMaintainer && othersInThread && (threadPosts.length > 1 || pull.audience !== 'members') ? (
              <MakeOthersPublicButton thread onClick={() => setBundleAsk(threadPosts)} />
            ) : null}
          </div>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-2 text-dense">
          <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-medium text-white ${status.bg}`} data-testid="pr-state">
            {status.icon}
            {status.label}
          </span>
          <span className="text-anvil-500 dark:text-anvil-400">
            {merged ? (
              `${mergedLead} into`
            ) : (
              <>
                <ItemAuthor author={pull.author} origin={origin} link={false} className="align-middle" />{' '}
                {/* A closed PR no longer wants anything (L-76). */}
                {open ? 'wants to merge into' : 'wanted to merge into'}
              </>
            )}{' '}
            <span className="font-mono" data-testid="pr-base">{shortBranch(pull.mergeBaseRefName) || '?'}</span>
            {open && canMember && caps.canRetarget ? (
              <EditBase
                branches={home.branches.filter((b) => isLive(b) && isPublicRef(b)).map((b) => b.refName)}
                current={pull.mergeBaseRefName}
                source={crossRepo ? null : pull.sourceRefName}
                defaultBranch={home.defaultBranch}
                disabledReason={guard.disabledReason}
                onPick={(b) => setPending({ kind: 'retarget', base: b })}
              />
            ) : null}
            {pullOrigin?.headLabel ? (
              // A mirrored PR's head branch at the source, a fork's as `owner:branch` (L-37); the
              // mirror's own `refs/mirror/pull/<n>/head` names no branch anyone knows.
              <>
                {' '}
                from <span className="font-mono" data-testid="pr-origin-head">{pullOrigin.headLabel}</span>
              </>
            ) : pull.sourceRefName ? (
              <>
                {' '}
                from{' '}
                <span className="break-all font-mono" data-testid="pr-source">
                  {sourcePrefix}
                  {shortBranch(pull.sourceRefName)}
                </span>
              </>
            ) : null}{' '}
            · <Time ms={origin?.createdAt || pull.createdAt} prefix={merged || !open ? 'opened ' : ''} />
          </span>
          {pull.state.mergeOnBase === false ? (
            // D-9: merged is what a maintainer recorded; the recorded commit never became a tip
            // of the base branch here (a mirror whose base was not imported, or a mistaken mark).
            <span className="text-[12px] text-forge-700 dark:text-forge-400" data-testid="pr-merge-not-on-base" title="The merge was recorded by a maintainer or writer; its commit is not a tip the base branch ever had in this repo.">
              merge commit not found on the base
            </span>
          ) : null}
          {mergeCheck.data ? <MergeContentNote content={mergeCheck.data} mergeOid={pull.mergeOid ?? ''} /> : null}
          {pull.headOid ? (
            <span className="flex items-center gap-1 text-anvil-500 dark:text-anvil-400" data-testid="pr-head">
              head <Oid value={gitHead} chars={9} />
            </span>
          ) : null}
          {refreshing ? <span className="text-[12px] text-anvil-500 dark:text-anvil-400">Refreshing…</span> : null}
          {/* Always mounted, so a screen reader announces a push the probe finds (#453). */}
          <span className="sr-only" role="status" aria-live="polite" data-testid="pr-new-push-status">
            {open && newPush.found !== null ? 'New commits were pushed. Refresh to see them.' : ''}
          </span>
          <CopyLinkButton
            repo={addr}
            target={{ kind: 'pull', number: pull.number }}
            visibility={home.repo.visibility}
            className="ml-auto border-transparent bg-transparent text-anvil-500 hover:bg-anvil-100 hover:text-anvil-800 dark:border-transparent dark:text-anvil-400 dark:hover:bg-anvil-800 dark:hover:text-anvil-100"
          />
        </div>
      </div>

      {/* Banners */}
      {open && newPush.found !== null ? (
        // #453: a push while the page is open. The diff stays as read until the reader refreshes.
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-forge-500/40 bg-forge-500/5 px-4 py-3 text-dense" data-testid="pr-new-push-banner">
          <RefreshCw className="h-4 w-4 shrink-0 text-forge-700 dark:text-forge-400" aria-hidden />
          <span className="min-w-[min(16rem,calc(100%-1.75rem))] flex-1">
            <span className="font-medium">New commits were pushed</span>
            {newerBranch !== null ? (
              <>
                {' '}to <span className="font-mono">{newerBranch}</span>
              </>
            ) : null}{' '}
            (now at <Oid value={newPush.found.tip} chars={7} copyable={false} />). This page shows <Oid value={pull.headOid} chars={7} copyable={false} />.
          </span>
          <Button variant="outline" size="sm" onClick={refreshForPush} disabled={refreshing}>
            Refresh
          </Button>
        </div>
      ) : null}
      {open && sync?.kind === 'ahead' ? (
        // Every reader is told the PR shows an older head than its branch (QW2-007: an
        // interrupted browser commit, or a push with auto-sync off); who can move it gets the button.
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-forge-500/40 bg-forge-500/5 px-4 py-3 text-dense" data-testid="head-sync-banner">
          <RefreshCw className="h-4 w-4 shrink-0 text-forge-700 dark:text-forge-400" aria-hidden />
          {/* At least 16rem: on a phone the text keeps the row and the cost and button wrap below it,
              instead of squeezing it into a narrow column beside them (QW3-054). */}
          <span className="min-w-[min(16rem,calc(100%-1.75rem))] flex-1">
            {isAuthor ? 'Your branch' : 'The source branch'} <span className="font-mono">{shortBranch(pull.sourceRefName ?? '')}</span> is at{' '}
            <Oid value={sync.tip} chars={7} copyable={false} />, but this PR is at <Oid value={pull.headOid} chars={7} copyable={false} />.
            {authorOrMember ? null : (
              <span className="text-anvil-600 dark:text-anvil-400"> Its commits, files and checks are the PR head&apos;s until the author or a maintainer or writer updates it.</span>
            )}
          </span>
          {canMoveHead ? (
            <>
              <CostPreview cost={eventCost} />
              <Button
                variant="primary"
                size="sm"
                disabled={guard.disabledReason !== null}
                onClick={() => {
                  confirmEvent({ kind: 'head', oid: sync.tip })
                }}
              >
                Update PR head
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
      {open && sync?.kind === 'deleted' && pull.sourceRefName ? (
        <p className="rounded-lg border border-caution/40 bg-caution/5 px-4 py-2 text-dense text-anvil-700 dark:text-anvil-200" data-testid="source-deleted">
          <AlertTriangle className="mr-1.5 inline h-4 w-4 text-caution-700 dark:text-caution-400" aria-hidden />
          The source branch <span className="font-mono">{shortBranch(pull.sourceRefName)}</span> no longer exists; the PR keeps its head.
        </p>
      ) : null}
      {open && reviewDraft.draft !== null && !draftIsEmpty(reviewDraft.draft) ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-caution/40 bg-caution/5 px-4 py-2 text-dense" data-testid="pending-review-banner">
          <MessageSquareDashed className="h-4 w-4 text-caution-700 dark:text-caution-400" aria-hidden />
          <span className="min-w-0 flex-1">
            Your review ({plural(reviewDraft.draft.comments.length, 'comment')}) is not submitted yet.{' '}
            <span className="text-anvil-600 dark:text-anvil-400">{draftWhereabouts(repo.visibility === 'private' || notPublic(pull.audience) || draftTabOnly(reviewDraft.draft))}</span>
          </span>
          {finishBlocked !== null ? (
            <span className="text-anvil-600 dark:text-anvil-400" data-testid="finish-review-blocked">{finishBlocked}</span>
          ) : (
            <Button
              size="sm"
              variant="outline"
              onClick={finishReview.finish}
            >
              Finish review
            </Button>
          )}
        </div>
      ) : null}
      {stillArriving !== null ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-caution/40 bg-caution/5 px-4 py-2 text-dense" role="status" data-testid="review-arriving">
          <span className="min-w-0 flex-1">
            Your review is on Platform; {stillArriving.total - stillArriving.shown} of {stillArriving.total} of its comments are still arriving at the node this page reads.
          </span>
          <Button size="sm" variant="outline" onClick={() => arriving !== null && refresh((t) => reviewShows(t, arriving), SUBMIT_WAIT)}>
            Refresh
          </Button>
        </div>
      ) : null}
      {draftLanding !== null && draftStillLanding(true, thread) && !refreshing ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-caution/40 bg-caution/5 px-4 py-2 text-dense" role="status" data-testid="draft-landing">
          <span className="min-w-0 flex-1">
            You opened this pull request as a draft; the draft mark is on Platform, but the node this page reads doesn&apos;t show it yet, so it appears as open for now.
          </span>
          <Button size="sm" variant="outline" onClick={draftLanding}>
            Refresh
          </Button>
        </div>
      ) : null}
      {ownWaiting !== null && stillArriving === null && !refreshing ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-caution/40 bg-caution/5 px-4 py-2 text-dense" role="status" data-testid="own-review-pending">
          <span className="min-w-0 flex-1">
            Your {OWN_VERDICT[ownWaiting.verdict] ?? 'review'} is on Platform (submitted <Time ms={ownWaiting.at} />), but the node this page reads doesn&apos;t show it yet.
            {isApprover(viewerRole) ? '' : ' It shows here, marked as not counted, once it does.'}
          </span>
          <Button size="sm" variant="outline" onClick={() => refresh((t) => t.reviews.some((x) => x.id === ownWaiting.id), SUBMIT_WAIT)}>
            Refresh
          </Button>
        </div>
      ) : null}
      {since !== null && open ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-anvil-300 bg-anvil-50 px-4 py-3 text-dense dark:border-anvil-700 dark:bg-anvil-900" data-testid="since-your-review">
          <Eye className="h-4 w-4 text-anvil-600 dark:text-anvil-300" aria-hidden />
          <span className="min-w-0 flex-1">
            New commits since your review: you reviewed <Oid value={since.reviewedOid} chars={7} copyable={false} />
            {since.headUpdates > 0 ? `, and the head moved ${plural(since.headUpdates, 'time')} since` : ''}; it is now{' '}
            <Oid value={since.headOid} chars={7} copyable={false} />.
          </span>
          <Button size="sm" variant="outline" onClick={() => setTab('files')}>
            Re-review
          </Button>
        </div>
      ) : null}

      {/* Tabs */}
      <TabStrip role="tablist" label="Pull request" activeKey={tab}>
        <TabButton id="conversation" current={tab} onSelect={setTab} icon={<MessageSquare className="h-4 w-4" aria-hidden />} label="Conversation" count={counts.conversation} />
        <TabButton id="commits" current={tab} onSelect={setTab} icon={<GitCommit className="h-4 w-4" aria-hidden />} label="Commits" count={counts.commits} />
        <TabButton id="checks" current={tab} onSelect={setTab} icon={<ListChecks className="h-4 w-4" aria-hidden />} label="Checks" count={counts.checks} />
        <TabButton id="files" current={tab} onSelect={setTab} icon={<FileDiff className="h-4 w-4" aria-hidden />} label="Files changed" count={counts.files} />
      </TabStrip>

      <div className={cn('grid gap-6', tab !== 'files' && 'lg:grid-cols-[minmax(0,1fr)_16rem]')}>
        <div role="tabpanel" aria-label={tab} className="min-w-0 space-y-4">
          {/* A commit to the PR branch that is running (it may be waiting for a storage choice)
              stays on screen on every tab, not only where it was started. On Conversation a batch's
              shows in the batch bar (QW4-026) and any other above the merge box. */}
          {suggest.runner.busy && !(tab === 'files' || (tab === 'conversation' && (suggest.runner.at === 'batch' || !(open && pull.state.draft)))) ? suggest.runner.view : null}
          {tab === 'conversation' ? (
            <>
              {threadHidden !== null ? <HiddenBanner hidden={threadHidden} noun="pull request" revealed={threadRevealed} onReveal={() => setThreadRevealed(true)} /> : null}
              {threadCollapsed ? null : (
              <>
              {/* Description */}
              <div className={cn('overflow-hidden rounded-lg border border-anvil-200 dark:border-anvil-800', notPublic(pull.audience) && MEMBERS_CARD)}>
                <div className={cn('flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-anvil-200 bg-anvil-50 px-4 py-2 text-dense coarse:min-h-12 dark:border-anvil-800 dark:bg-anvil-900', notPublic(pull.audience) && MEMBERS_CARD_HEADER)}>
                  <Byline author={pull.author} createdAt={pull.createdAt} origin={origin} verb="commented" />
                  <AudienceMark audience={pull.audience} letter={pull.letter} writtenWhilePrivate={pull.writtenWhilePrivate} />
                  <EditedMarker createdAt={pull.createdAt} updatedAt={pull.updatedAt} />
                  <MadePublicBy marks={pull} />
                </div>
                <EditedAfterPublicNote marks={pull} kind="pull request" />
                <div className="px-4 py-3">
                  {discarded.boxNote !== null && editing === null && editingComment === null ? (
                    <p role="status" className="mb-2 text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="edit-draft-dropped">
                      {discarded.boxNote}
                    </p>
                  ) : null}
                  {editing ? (
                    <>
                      <MarkdownEditor id="edit-pr-body" label="Description" value={editing.body} onChange={(body) => setEditing({ ...editing, body })} links={links} onSubmit={saveEdit} submitLabel="save" onCancel={() => setEditing(null)} changed={editing.title.trim() !== pull.title || editing.body !== pull.body} />
                      <BodyCounter repo={repo} text={editing.body} field="description" long={editLong} />
                    </>
                  ) : pull.body ? (
                    <>
                      <MarkdownView source={pull.body} links={links} imported={pull.importedUrl} />
                      <LongBodyNote long={pull.long} />
                    </>
                  ) : (
                    <p className="italic text-anvil-500 dark:text-anvil-400">No description.</p>
                  )}
                </div>
              </div>

              {timeline.length > 0 || thread.membersOnly.length > 0 || (thread.agentRequests?.length ?? 0) > 0 ? (
                <Timeline
                  items={conversation}
                  membersOnly={thread.membersOnly}
                  {...(thread.agentRequests ? { agentRequests: thread.agentRequests, outsideAccess } : {})}
                  {...(home.lane ? { lane: home.lane } : {})}
                  links={links}
                  trust={trust}
                  imported={origin === null ? null : { origin, signer: pull.author, createdAt: pull.createdAt }}
                  branchEvents={branchEvents}
                  {...(moderation ? { moderation } : {})}
                  reviewActions={(r) =>
                    // DESIGN §4.6: a review is immutable, so its author makes its text public as an attached comment.
                    identity !== null && identity === r.reviewer && (r.audience === 'members' || r.audience === 'specificPeople') && repo.visibility === 'public' && r.body.trim() !== '' ? (
                      <MakePublicButton
                        onClick={() => setPending({ kind: 'make-review-public', id: r.id, text: r.body, quoted: quotedPost(r.body, r.reviewer, 'review') })}
                        disabled={writeBlocked || guard.disabledReason !== null || longEditBlock(r.long) !== null}
                      />
                    ) : canBundle && r.reviewer !== identity && bundleable(r.audience) ? (
                      // Someone else's members-only review: a maintainer's bundle.
                      <MakeOthersPublicButton onClick={() => setBundleAsk([{ type: 'review', id: r.id }])} />
                    ) : null
                  }
                  {...(canModerate
                    ? {
                        moderate: ({ kind, id }: { readonly kind: 'comment' | 'review'; readonly id: string }) => (
                          <HideMenu
                            hidden={isHiddenByHide(moderation, id)}
                            byBan={moderation?.items[id]?.via === 'ban'}
                            blocked={moderationBlocked(thread.moderationInput, identity, id, !isHiddenByHide(moderation, id))}
                            what={kind}
                            disabled={false}
                            onHide={(reason) => confirmEvent({ kind: 'hide', item: id, what: kind, reason, hide: true })}
                            onUnhide={() => confirmEvent({ kind: 'hide', item: id, what: kind, reason: null, hide: false })}
                          />
                        ),
                      }
                    : {})}
                  eventText={eventText}
                  anchorContext={anchorContext}
                  renderComment={(item) => {
                    const slots = commentSlots({
                      item,
                      viewer: identity,
                      editing: editingComment,
                      editLong: commentEditLong,
                      repo,
                      disabled: writeBlocked || guard.disabledReason !== null,
                      deleteDisabled: archived || guard.disabledReason !== null,
                      onEdit: setEditingComment,
                      // A public comment's edit is public text: it asks first when it repeats members-only text.
                      onSave: (id, body) =>
                        quoteCheck(publicTextOf(body, editIsPublic(item.comment) ? undefined : item.comment.audience, pull.audience), membersTexts, () => setPending({ kind: 'edit-comment', id, body }), { before: item.comment.body }),
                      onDelete: (id) => setPending({ kind: 'delete-comment', id }),
                      // DESIGN §4.6: the author's own members-only comment, or one to specific people, on a public repo.
                      ...((item.comment.audience === 'members' || item.comment.audience === 'specificPeople') && repo.visibility === 'public' ? { onMakePublic: makeCommentPublic } : {}),
                      // Someone else's: a maintainer's bundle.
                      ...(canBundle && bundleable(item.comment.audience) ? { onMakeOthersPublic: makeOthersPublic } : {}),
                      links,
                      replies: repliesOf.get(item.comment.id) ?? [],
                      trust,
                      resolved: resolved.has(item.comment.id),
                      // The header already says where it points ("commented on …").
                      context: anchorContext(item.comment, false),
                      onShowFiles: () => setTab('files'),
                      suggestions: suggest.actions,
                      carry: withCarried,
                    })
                    // "Forward to…" on an opened message to specific people (DESIGN D26).
                    const letter = item.comment.letter
                    const forwarded =
                      letter === undefined || writeBlocked
                        ? slots
                        : { ...slots, header: <>{slots.header}<ForwardButton onForward={() => forward(item.comment.author, item.comment.body, letter)} /></> }
                    if (item.comment.id !== discarded.atComment || editingComment !== null) return forwarded
                    return { ...forwarded, header: withDiscardedEdit(forwarded.header) }
                  }}
                />
              ) : null}
              </>
              )}
              <HiddenNote hidden={totalHidden(thread.hidden)} what="comment or review" many="comments and reviews" home={home} by={thread.hidden} shown={thread.membersOnly.length} />
              {thread.reviewsIncomplete === true ? (
                <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="reviews-incomplete">
                  This pull request has too many reviews to list them all. Only some are shown, with every member approval or change request on the current head, which is all the approvals count.
                </p>
              ) : null}
              <BundleAlertsNote alerts={thread.bundleAlerts} />
              {/* the timeline's members-only placeholders already offer a locked member the unlock */}
              <EventValuesNote counts={thread.eventValues} lane={home.lane} unlockShown={thread.membersOnly.length > 0} />

              {closedBranch !== null && guard.disabledReason === null && !archived && !mergeBusy ? (
                <section aria-label="Source branch" className="flex flex-wrap items-center gap-3 rounded-lg border border-anvil-200 px-4 py-3 dark:border-anvil-800" data-testid="closed-branch-box">
                  {merged ? <GitMerge className={`h-5 w-5 shrink-0 ${STATE_TEXT.done}`} aria-hidden /> : <GitPullRequestClosed className={`h-5 w-5 shrink-0 ${STATE_TEXT.closed}`} aria-hidden />}
                  <div className="min-w-0 flex-1 text-dense">
                    <p className="font-medium">{merged ? 'Pull request merged and closed' : closedBranch.restore ? 'Closed, and its branch was deleted' : 'Closed with unmerged commits'}</p>
                    <p className="break-words text-anvil-500 dark:text-anvil-400">
                      {closedBranch.restore ? (
                        <>
                          The <span className="font-mono">{closedBranch.label}</span> branch was deleted.{merged ? '' : ' Restore it to reopen this pull request.'}
                        </>
                      ) : (
                        <>
                          {merged ? 'The ' : 'This pull request is closed, but the '}
                          <span className="font-mono">{closedBranch.label}</span>
                          {merged ? ' branch can be deleted.' : ' branch still has its commits.'}
                        </>
                      )}
                    </p>
                  </div>
                  {closedBranch.restore ? (
                    <Button variant="outline" size="sm" onClick={() => setPending({ kind: 'restore-branch', label: closedBranch.label, run: closedBranch.run })} data-testid="restore-branch">
                      Restore branch
                    </Button>
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      loading={checkingDependents}
                      disabled={checkingDependents}
                      onClick={async () => {
                        // Open PRs that use the branch, read now (never on page load): the confirm names them.
                        const src = closedSource
                        const ref = pull.sourceRefName
                        let dependents: Dependents | null = null
                        if (sdk !== null && src !== null && ref !== null) {
                          setCheckingDependents(true)
                          dependents = await openPullsOnBranch(sdk, src, ref, { except: { repoId: repo.repoId, number: pull.number }, network }).catch(
                            (e: unknown): Dependents => ({ error: errorMessage(e, 'the read failed') }),
                          )
                          setCheckingDependents(false)
                        }
                        setPending({ kind: 'delete-branch', label: closedBranch.label, run: closedBranch.run, dependents })
                      }}
                      data-testid="delete-branch"
                    >
                      Delete branch
                    </Button>
                  )}
                </section>
              ) : null}

              {/* Public repositories only for now: a private repo's config is sealed. */}
              {merged && repo.visibility === 'public' ? (
                <RulesAtMerge sdk={sdk} repo={repo} thread={thread} configHistory={() => baseRefReaders(sdk!, repo).configHistory()} pageChecks={checks.data} />
              ) : null}

              {recordOid !== null && unrecordedCheck.data !== null && !mergeBusy ? (
                <RecordMergeBox
                  oid={recordOid}
                  base={base}
                  content={unrecordedCheck.data}
                  bypass={actions.unmetRules}
                  disabledReason={archived ? ARCHIVED_REASON : guard.disabledReason}
                  onRecord={() => setPending({ kind: 'mark-merged', bypass: actions.unmetRules, oid: recordOid })}
                />
              ) : unverifiedOid !== null && unrecordedCheck.data && !mergeBusy ? (
                <UnverifiedMergeNote
                  oid={unverifiedOid}
                  base={base}
                  combined={unrecordedCheck.data.combined}
                  prPaths={cmp === null || cmp.truncated || cmp.fellBack === true ? null : cmp.changes.flatMap((c) => (c.oldPath ? [c.path, c.oldPath] : [c.path]))}
                  bypass={actions.unmetRules.length > 0}
                  command={prMergeCommand(repo, pull.number, { oid: unverifiedOid, bypass: actions.unmetRules.length > 0 })}
                />
              ) : null}

              {/* Merge box */}
              {open && pull.state.draft ? (
                <section aria-label="Draft" className="flex flex-wrap items-center gap-3 rounded-lg border border-anvil-300 px-4 py-3 dark:border-anvil-700" data-testid="draft-box">
                  <GitPullRequestDraft className="h-5 w-5 text-anvil-500 dark:text-anvil-400" aria-hidden />
                  <div className="min-w-0 flex-1 text-dense">
                    <p className="font-medium">This pull request is still a draft</p>
                    <p className="text-anvil-500 dark:text-anvil-400">It can be reviewed, but not merged until it is marked ready.</p>
                  </div>
                  {canAuthorOrMember ? (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={guard.disabledReason !== null}
                      onClick={() => {
                        confirmEvent({ kind: 'draft', to: 'ready' }, transitionCost)
                      }}
                    >
                      Ready for review
                    </Button>
                  ) : null}
                </section>
              ) : (
                <>
                  {open ? (
                    <>
                      {thread.approvals !== null ? (
                        approvalsCard ? (
                          <Approvals approvals={thread.approvals} proved={thread.verdicts} headOid={pull.headOid} next={nextInCard ? authorNext.body : null} />
                        ) : null
                      ) : thread.verdicts !== null ? (
                        // The members could not be read (no fold): the proved count alone, said to be an upper bound.
                        <section aria-label="Approvals" className="rounded-lg border border-anvil-200 px-4 py-3 text-dense dark:border-anvil-800">
                          <VerdictLine approvals={null} proved={thread.verdicts} headOid={pull.headOid} />
                        </section>
                      ) : null}
                      {showChecksRow ? <ChecksRow summary={checkSummary} headOid={gitHead} onOpen={() => setTab('checks')} /> : null}
                    </>
                  ) : null}
                  {open && baseTipOid !== '' && cmp !== null && cmp.upToDate !== true && cmp.comparedBaseOid !== baseTipOid && !membersSource && (suggest.write.can || isAuthor) ? (
                    <section aria-label="Update branch" className="space-y-2 px-1 text-[12px] text-anvil-600 dark:text-anvil-400" data-testid="update-branch">
                      <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <RefreshCw className="h-3.5 w-3.5 shrink-0" aria-hidden />
                        <span>
                          This branch is behind <span className="font-mono">{base.replace(/^refs\/heads\//, '')}</span>.
                        </span>
                        {repo.visibility === 'private' ? (
                          <Ticked text="Use `dg pr update-branch` for a private repo." />
                        ) : suggest.write.can ? (
                          <button
                            type="button"
                            aria-expanded={updateOpen}
                            onClick={() => setUpdateOpen((o) => !o)}
                            className="hit-area font-medium text-forge-700 underline-offset-2 hover:underline dark:text-forge-400"
                            data-testid="update-branch-toggle"
                          >
                            Bring it up to date
                          </button>
                        ) : null}
                      </p>
                      {updateOpen && suggest.write.can && repo.visibility !== 'private' ? (
                        <div className="flex flex-wrap items-center gap-3 pl-5 text-dense text-anvil-800 dark:text-anvil-100">
                          {updateIdentity.fields}
                          <BranchCommitCost isMember={caps.canPush} storage="" />
                          <Button
                            size="sm"
                            variant="outline"
                            loading={suggest.runner.busy}
                            // The branch is past the head: its ref update would be refused (QW2-007); the banner above moves the head first.
                            disabled={headReader === null || comparison.headOnly === null || guard.disabledReason !== null || sync?.kind === 'ahead'}
                            onClick={() => {
                              if (headReader === null) return
                              const who = updateIdentity.take()
                              if (who === null) return
                              updateIdentity.keep(who)
                              void suggest.runner.run(`update:${pull.headOid}:${baseTipOid}`, 'Update branch', () => buildUpdateBranch(headReader, pull, baseTipOid, who))
                            }}
                          >
                            Update branch
                          </Button>
                        </div>
                      ) : null}
                    </section>
                  ) : null}
                  {/* Every run but the batch's (the batch bar shows that one): Conversation does not
                      render every comment (hidden, collapsed, being edited), so a suggestion's run
                      shows here rather than under its comment. */}
                  {tab === 'conversation' && suggest.runner.at !== 'batch' ? suggest.runner.view : null}
                </>
              )}
            </>
          ) : null}
          {authorNextStep && !nextInCard ? <PullNextStep tone={authorNextTone} repoName={repo.name} branch={authorNextBranch} fromFork={crossRepo} /> : null}
          {/* The merge box: one slot for every tab, so a merge running in it (maybe waiting for a
              storage choice) survives a tab switch and can be finished (mergeBoxSlot). */}
          {mergeSlot === 'none' ? null : (
            <div hidden={mergeSlot === 'kept'} className="space-y-4 empty:hidden" data-testid="merge-slot">
              <PullMerge
                repo={repo}
                home={home}
                pull={pull}
                canMerge={actions.canMerge && !archived}
                isMaintainer={holdings.data?.maintain === true}
                checkout={checkout}
                recheckMembers={recheckMembers}
                onMerged={() => {
                  refresh((t) => t.pull.state.merged)
                  // The base branch moved and a pack was stored: the repo's refs and its
                  // browse context are out of date too (L-09). A merge changes no members or
                  // keys, so the session stays: a new one would re-key this page's reads and
                  // remount it, taking the merge box's steps and result line with it. The
                  // browse context read through the session is dropped here.
                  invalidateBrowseContext(repoKey(repo))
                  reloadHome?.({ keepSession: true })
                }}
                extras={{
                  leads: mergeLeads,
                  onRunning: setMergeRunning,
                  onBlocked: setMergeBlocked,
                  branchAhead: sync?.kind === 'ahead' ? { branch: shortBranch(pull.sourceRefName ?? ''), tip: sync.tip } : null,
                  checkSourceBranch,
                  onBranchDeleted: () => {
                    // Runs before onMerged refreshes the page/home; the fork needs its own read.
                    if (pull.sourceRefName !== null) setBranchWrite({ ref: pull.sourceRefName, head: pull.headOid, to: 'deleted' })
                    sourceState.reload()
                  },
                  active: mergeSlot === 'shown',
                  unmetRules: actions.unmetRules,
                  canBypass: actions.canBypass,
                  // The same conditions the record boxes above render on.
                  recordAbove:
                    recordOid !== null && unrecordedCheck.data !== null
                      ? { kind: 'record', oid: recordOid }
                      : unverifiedOid !== null && unrecordedCheck.data
                        ? { kind: 'command', oid: unverifiedOid }
                        : null,
                  allowedMethods: policyNow?.mergeMethods ?? 0,
                  squashAuthors: commits.error
                    ? { error: commits.error }
                    : commits.data === null
                      ? null
                      : { authors: commitAuthors(commits.data.commits), complete: !commits.data.truncated },
                  closeIssues: closeLinked,
                  // A members-only branch into a public base: the merge box publishes (DESIGN §4.3);
                  // without the real head it cannot (a note says so, never a merge on the blind).
                  ...(membersSource && (pull.realHeadOid === undefined || pull.sourceRefName === null) ? { publishBlocked: true } : {}),
                  ...(membersSource && pull.realHeadOid !== undefined && pull.sourceRefName !== null
                    ? {
                        publish: {
                          realHead: pull.realHeadOid,
                          source: pull.sourceRefName,
                          commits: commits.data === null ? null : commits.data.commits.map((c) => c.oid),
                          commitsPartial: commits.data?.truncated === true,
                          authors: commits.data === null ? [] : commitAuthors(commits.data.commits),
                          changes: cmp === null ? null : cmp.changes,
                          changesPartial: cmp?.truncated === true,
                        },
                      }
                    : {}),
                  deleteBranch: (() => {
                    // A members-only branch is deleted with git: the web writes no members-only ref.
                    if (membersSource) return null
                    const src = sourceRef ?? (crossRepo ? null : repo)
                    const name = pull.sourceRefName
                    // `sourceDefault.data` is null until the default branch has been read (and after a failed read).
                    const offer = deleteBranchOffer({
                      refName: name,
                      source: src === null ? null : { visibility: src.visibility, sameRepo: src.repoId === repo.repoId },
                      canWrite: sourceWrite.known ? sourceWrite.can : null,
                      baseRefName: pull.mergeBaseRefName,
                      defaultBranch: sourceDefault.data,
                      headOid: pull.headOid,
                    })
                    if (offer.kind === 'hide' || src === null || name === null) return null
                    const label = `${sourcePrefix}${name.replace(/^refs\/heads\//, '')}`
                    if (offer.kind === 'explain') return { label, disabled: offer.reason }
                    const head = pull.headOid
                    return { label, run: (tag?: TagSigner) => deleteSourceBranch(src, name, head, tag) }
                  })(),
                }}
              />
            </div>
          )}
          {tab === 'conversation' ? (
            <>
              {!(open && pull.state.draft) && open && ((actions.baseProtected && isMember) || rules.status !== null) ? (
                <BranchRules base={pull.mergeBaseRefName} baseProtected={actions.baseProtected && isMember} policy={rules.policy} status={rules.status} checks={requiredChecks} codeOwners={codeOwners} />
              ) : null}

              {/* Composer */}
              <div className="rounded-lg border border-anvil-200 p-4 dark:border-anvil-800" data-testid="pr-composer">
                {signedOut && !thread.locked && !archived ? (
                  <SignedOutComposer />
                ) : (
                <>
                {/* Locked: a non-member's composer is replaced by the banner (consensus would refuse the post). */}
                <LockedBanner locked={thread.locked && !archived} viewer={lockViewer} target="pull">
                  <h3 className="mb-2 text-dense font-medium">Add a comment</h3>
                  {composeBlock !== null ? (
                    <PrivateComposeNote reason={composeBlock} />
                  ) : (
                    <>
                      <MarkdownEditor id="pr-comment" label="Comment" value={comment} onChange={setComment} placeholder="Leave a comment (markdown supported)…" links={links} onSubmit={writeBlocked ? undefined : () => void postComment()} submitLabel="comment" />
                      <SealedLimit repo={repo} kind="comment" text={comment.trim()} long={commentLong} />
                      <BodyCounter repo={repo} text={comment.trim()} field="comment" long={commentLong} members={audience.audience === 'members' ? 'comment' : undefined} />
                      <AudienceWarnings warnings={warnings} />
                    </>
                  )}
                </LockedBanner>
                <div className={cn('mt-3 flex flex-wrap items-center justify-between gap-3', writeBlocked && !actions.canCloseReopen && !showMarkMerged && 'hidden')}>
                  {writeBlocked ? <span /> : <CostPreview cost={commentCost} />}
                  <div className="flex flex-wrap items-center gap-2">
                    {actions.canCloseReopen ? (
                      <Button
                        variant="outline"
                        onClick={() =>
                          closeWithComment<Extract<Pending, { kind: 'state' }>>(quoteGate, audience.audience, membersTexts, withComment === null ? { kind: 'state', to: open ? 'close' : 'reopen' } : { kind: 'state', to: open ? 'close' : 'reopen', comment: withComment }, setPending)
                        }
                        disabled={!signer || guard.disabledReason !== null || archived || reopenBlocked !== null}
                        title={reopenBlocked ?? undefined}
                        data-testid="pull-state-toggle"
                      >
                        {open ? <GitPullRequestClosed className={`h-3.5 w-3.5 ${STATE_TEXT.closed}`} aria-hidden /> : <GitPullRequest className={`h-3.5 w-3.5 ${STATE_TEXT.open}`} aria-hidden />}
                        {stateToggleLabel(open, withComment !== null, 'pull request')}
                      </Button>
                    ) : null}
                    {showMarkMerged ? (
                      <Button
                        variant="outline"
                        onClick={() => setPending({ kind: 'mark-merged', bypass: actions.unmetRules, oid: pull.headOid })}
                        disabled={!signer || guard.disabledReason !== null || archived}
                        title={archived ? ARCHIVED_REASON : 'Records a merge done elsewhere; it moves no code'}
                      >
                        <GitMerge className="h-3.5 w-3.5" aria-hidden /> Mark as merged (done elsewhere)
                      </Button>
                    ) : null}
                    {writeBlocked ? null : <AudienceChip home={home} state={audience} />}
                    {writeBlocked ? null : (
                      <Button
                        variant="primary"
                        onClick={() => void postComment()}
                        loading={posting}
                        disabled={!identity && locked ? false : comment.trim() === '' || commentTooLong || guard.disabledReason !== null || audience.blocked !== null}
                        title={guard.disabledReason ?? audience.blocked ?? undefined}
                      >
                        {identity ? 'Comment' : locked ? 'Unlock to comment' : 'Sign in to comment'}
                      </Button>
                    )}
                  </div>
                </div>
                {open && viewer !== null && pull.headOid && !writeBlocked && !isAuthor ? (
                  <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-anvil-100 pt-3 dark:border-anvil-850">
                    {newerThanHead !== null ? <StaleHeadNote headOid={pull.headOid} newer={newerThanHead} testId="quick-review-stale-head" className="w-full" /> : null}
                    <span className="text-dense text-anvil-500 dark:text-anvil-400">
                      Review head <span className="font-mono">{gitHead.slice(0, 9)}</span>:
                    </span>
                    {(Object.keys(VERDICT_TEXT) as VerdictInput[]).map((v) => (
                      <Button
                        key={v}
                        size="sm"
                        variant={v === 'approve' && !mergeLeads ? 'primary' : 'outline'}
                        // Until the viewer's membership is read, a verdict would be recorded as a non-member's.
                        disabled={guard.disabledReason !== null || (v !== 'comment' && !holdings.settled) || audience.blocked !== null}
                        onClick={() => reviewAs(v)}
                      >
                        {VERDICT_TEXT[v]}
                      </Button>
                    ))}
                    {verdictRefused !== null ? (
                      <span role="alert" className="flex flex-wrap items-center gap-2 text-dense text-anvil-800 dark:text-anvil-100" data-testid="verdict-refused">
                        {verdictRefused}
                        <Button size="sm" variant="outline" data-testid="post-as-comment" disabled={guard.disabledReason !== null} onClick={() => reviewAs('comment')}>
                          {POST_AS_COMMENT}
                        </Button>
                      </span>
                    ) : !isApprover(viewerRole) && holdings.settled ? (
                      <span className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="approval-not-counted-note">
                        {viewerRole === 'triage' || viewerRole === 'reader'
                          ? `You have ${ROLE_LABEL[viewerRole]} access here: only people with Write access or more can approve.`
                          : 'Only approvals from maintainers and writers count.'}
                      </span>
                    ) : null}
                  </div>
                ) : null}
                {showMarkMerged ? (
                  <p className="mt-2 text-[12px] text-anvil-500 dark:text-anvil-400">
                    {`The head commit is already on ${base}: "Mark as merged (done elsewhere)" records that merge. It moves no code, and it is final.`}
                    {actions.unmetRules.length > 0 ? ' The branch rules are not met, so recording it is a bypass, recorded on the PR.' : ''}
                  </p>
                ) : actions.mergeHint !== null && !authorNextStep && !(caps.canMerge && actions.baseProtected && pull.headOid !== '' && !pull.state.draft) ? (
                  <p className="mt-2 text-[12px] text-anvil-500 dark:text-anvil-400">{actions.mergeHint}</p>
                ) : null}
                {reopenBlocked !== null && actions.canCloseReopen ? (
                  <p className="mt-2 text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="reopen-blocked">
                    {reopenBlocked}
                  </p>
                ) : null}
                {commentError ? (
                  <div role="alert" className="mt-2 break-words rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-dense text-danger-700 dark:text-danger-400">
                    {commentError}
                  </div>
                ) : null}
                </>
                )}
              </div>
              {suggest.bar}
            </>
          ) : tab === 'commits' ? (
            <CommitsTab
              signing={{ repo, author: pull.author }}
              commits={commits.data}
              error={comparison.error ?? commits.error}
              loading={commits.loading}
              addr={addr}
              sourceAddr={sourceAddr}
              unavailable={
                pull.headOid === ''
                  ? 'This PR does not record a head commit.'
                  : comparison.waiting === null && comparison.sides === null
                    ? "Neither the base repo nor the repo holding the PR's head could be loaded, so there are no commits to list."
                    : null
              }
              onRetry={() => (comparison.error ? comparison.tryAgain() : commits.reload())}
            />
          ) : tab === 'checks' ? (
            <ChecksTab
              runs={checks.data?.runs ?? null}
              summary={checkSummary}
              headOid={pull.headOid}
              error={checks.error}
              onRetry={checks.reload}
              expected={expectedChecks(checks.data?.runs ?? [], policyNow)}
              rerun={{
                runners: checks.data?.runners ?? NO_RUNNERS,
                pending: rerunPending,
                canRequest: identity !== null && open && caps.canRerunChecks && !writeBlocked,
                onRerun: (check) => confirmEvent({ kind: 'rerun', check }, rerunCost(check)),
              }}
              members={lane}
            />
          ) : (
            <BranchRunContext.Provider value={branchRun}>
            {/* A suggestion's run shows under its comment, the batch's in the batch bar (QW-007);
                only an "Update branch" run started on the conversation shows here. */}
            {suggest.runner.at === 'update' ? suggest.runner.view : null}
            <ComparisonView
              state={comparison}
              noHead="This PR does not record a head commit."
              showTitle={false}
              action={
                identity !== null && open && !writeBlocked ? (
                  <ReviewDrawer
                    home={home}
                    members={thread.members}
                    maintainer={holdings.data?.maintain === true}
                    author={pull.author}
                    membersOnly={notPublic(pull.audience)}
                    membersTexts={membersTexts}
                    repo={repo}
                    pullId={pull.id}
                    headOid={pull.headOid}
                    newer={newerThanHead}
                    asked={finishReview.asked}
                    onAsked={finishReview.onAsked}
                    draft={reviewDraft.draft}
                    loaded={reviewDraft.loaded}
                    update={reviewDraft.update}
                    ensure={reviewDraft.ensure}
                    isMember={isMember}
                    role={viewerRole}
                    roleKnown={holdings.settled}
                    isAuthor={isAuthor}
                    locked={thread.locked}
                    lineExists={(path, side, line) => knownLines.current.get(path)?.has(lineKey(path, side, line)) ?? false}
                    onSubmitted={(s) => {
                      if (ownScope !== null) rememberOwnReview(ownScope, { id: s.reviewId, verdict: 'review', at: Date.now() })
                      setOwnTick((n) => n + 1)
                      setArriving(s)
                      refresh((t) => reviewShows(t, s), SUBMIT_WAIT)
                    }}
                  />
                ) : null
              }
              wrap={(c, diff) => (
                <InlineCommentsProvider
                  repo={repo}
                  audience={inlineAudience}
                  post={postContext}
                  writeBlock={composeBlock}
                  pullId={pull.id}
                  headOid={pull.headOid}
                  comments={comments}
                  changedPaths={new Set(c.changes.flatMap((x) => (x.oldPath !== undefined ? [x.path, x.oldPath] : [x.path])))}
                  onPosted={onInlinePosted}
                  actions={threadActions}
                  onLinesKnown={rememberLines}
                  suggestions={suggest.actions}
                  {...(identity !== null && open && !writeBlocked && reviewDraft.pending ? { pending: reviewDraft.pending } : {})}
                >
                  {/* Code owners from the base branch's file, as GitHub reads them. */}
                  <CodeOwnersProvider reader={c.sides.base} readerKey={comparison.sidesKey} commitOid={comparison.spec.baseTipOid || c.comparedBaseOid || ''}>
                    {diff}
                  </CodeOwnersProvider>
                </InlineCommentsProvider>
              )}
            />
            {suggest.bar}
            </BranchRunContext.Provider>
          )}
        </div>

        {tab !== 'files' ? (
          <aside className="space-y-4 text-dense" aria-label="Pull request details">
            <SidebarSection title="Reviewers" icon={Eye}>
              <ReviewersCard
                rows={thread.reviewers}
                imported={sourceReviewers.reviewers}
                mirrorOnly={sourceReviewers.mirrorOnly}
                members={thread.members}
                participants={pullParticipants}
                author={pull.author}
                headOid={pull.headOid}
                membersKnown={thread.approvals !== null}
                canRequest={canRequestReview && open && guard.disabledReason === null}
                canDismiss={canMember && caps.canDismiss && open}
                onRequest={(who, remove) => {
                  confirmEvent({ kind: 'request', who, remove }, withAddressee(eventCost))
                }}
                onDismiss={(row, reason) => {
                  confirmEvent({ kind: 'dismiss', row, reason }, withAddressee(previewCreate('event', { value: reason }, eventFirst)))
                }}
              />
            </SidebarSection>
            <SidebarSection title="Assignees" icon={UserPlus}>
              <AssigneePicker
                assignees={pull.state.assignees}
                members={thread.members.map((m) => m.identity)}
                participants={pullParticipants}
                canEdit={canMember && caps.canAssign}
                onApply={(change) => setPending({ kind: 'assignees', change })}
              />
            </SidebarSection>
            <SidebarSection title="Labels" icon={Tag}>
              <LabelPicker
                applied={pull.state.labels}
                defs={thread.labels}
                byName={new Map(thread.labels.map((l) => [l.name, l]))}
                canEdit={canMember && caps.canLabel}
                onApply={(change) => setPending({ kind: 'labels', change, define: standardLabelsToDefine(change.add, offeredStandardLabels(thread.labels, repo.visibility)) })}
                onDefine={(name, color, description) => setPending({ kind: 'define-label', name, color, description })}
                standard={offeredStandardLabels(thread.labels, repo.visibility)}
                manageHref={repoHref('/repo/labels', addr)}
              />
            </SidebarSection>
            {/* Milestone, as on an issue (QW2-050): a member event naming it. */}
            <SidebarSection title="Milestone" icon={MilestoneIcon}>
              <MilestonePicker
                current={review.milestone}
                choices={milestones.data ?? []}
                loading={milestones.data === null && milestones.error === null}
                canDefine={repo.visibility !== 'private'}
                canEdit={canMember && caps.canMilestone}
                onChoose={(title) => setPending({ kind: 'milestone', title })}
                manageHref={repoHref('/repo/milestones', addr)}
              />
            </SidebarSection>
            {/* Boards (boards.md §5.6): read once in view, after the page's own load. */}
            <ItemBoards
              repo={repo}
              addr={addr}
              item={{ id: pull.id, number: pull.number, repoId: repo.repoId, repo: repo.name, kind: 'pr', state: merged ? 'merged' : open ? 'open' : 'closed', createdAt: pull.createdAt, closedAt: null, title: pull.title, labels: pull.state.labels, assignees: pull.state.assignees, milestone: review.milestone, author: pull.author }}
            />
            {repo.visibility === 'public' ? (
              <EmbargoPanel
                repo={repo}
                target={{ id: pull.id, number: pull.number }}
                embargo={thread.embargo}
                isIssue={false}
                membersOnly={pull.audience === 'members'}
                facts={{ published: pull.state.merged }}
                canSet={(isMaintainer || holdings.data?.role === 'writer') && !archived && guard.disabledReason === null}
                open={pull.state.open}
                defaultBranch={home.defaultBranch}
                onDone={(value) => refresh((t) => embargoShows(t.embargo, value))}
              />
            ) : null}
            <SidebarSection title="Linked issues" icon={Link2}>
              {linked.length === 0 ? (
                <p className="text-anvil-500 dark:text-anvil-400">None yet. An issue named as &ldquo;Fixes #12&rdquo; in the description shows up here.</p>
              ) : (
                <ul className="space-y-1" data-testid="linked-issues">
                  {linked.map((n) => (
                    <li key={n}>
                      {/* An imported description's #n is the source forge's: resolved to the native issue (`upstream=`). */}
                      <Link href={repoHref('/repo/issue', addr, linkedUpstream ? { upstream: String(n) } : { number: String(n) })} className="text-forge-700 underline underline-offset-2 dark:text-forge-400">
                        #{n}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </SidebarSection>
            {/* Bots this PR can be handed to (DESIGN §4.9): shown when a bot's access covers it. */}
            <AgentsSection
              home={home}
              target={{ kind: 'pr', id: pull.id, number: pull.number }}
              membersOnly={repo.visibility === 'private' || notPublic(pull.audience)}
              membersSource={membersSource}
              specificPeople={pull.audience === 'specificPeople'}
              onAsked={(event) => refresh((t) => (t.agentRequests ?? []).some((r) => r.id === event))}
            />
            {open && canAuthorOrMember && !pull.state.draft ? (
              <button
                type="button"
                onClick={() => {
                  confirmEvent({ kind: 'draft', to: 'draft' }, transitionCost)
                }}
                className="text-[12px] text-anvil-500 underline-offset-2 hover:text-forge-700 hover:underline dark:text-anvil-400 dark:hover:text-forge-400"
              >
                Convert to draft
              </button>
            ) : null}
            <SidebarSection title="Source branch" icon={GitBranch}>
              <p className="flex flex-wrap items-center gap-1.5 text-anvil-700 dark:text-anvil-200" data-testid="pr-source-branch">
                {pull.sourceRefName ? (
                  <span className="break-all font-mono">{shortBranch(pull.sourceRefName)}</span>
                ) : (
                  <span className="text-anvil-500 dark:text-anvil-400">Branch name not recorded</span>
                )}
                {sync?.kind === 'deleted' ? (
                  <span className="rounded-full border border-anvil-300 px-1.5 py-px text-[11px] font-medium text-anvil-600 dark:border-anvil-700 dark:text-anvil-300" data-testid="source-branch-deleted">
                    Deleted
                  </span>
                ) : null}
              </p>
              <p className="mt-0.5 text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="pr-source-where">
                {!crossRepo ? (
                  <>In this repo</>
                ) : sourceRef && sourceAddr ? (
                  <>
                    From the fork{' '}
                    <Link href={repoHref('/repo', sourceAddr)} className="break-all text-forge-700 underline underline-offset-2 dark:text-forge-400" data-testid="pr-source-repo">
                      {forkOwnerLabel}/{sourceRef.name}
                    </Link>
                  </>
                ) : (
                  <>
                    From repo <span className="break-all font-mono">{pull.sourceId}</span>
                  </>
                )}
              </p>
              <PullSourceCheckout
                deleted={sync?.kind === 'deleted'}
                sourceMissing={source.kind === 'missing'}
                checkout={checkout}
                headOid={gitHead}
                merge={merged ? {
                  oid: pull.mergeOid ?? '',
                  headOid: mergeHead,
                  baseBranch: shortBranch(pull.mergeBaseRefName),
                  onBase: pull.state.mergeOnBase,
                  content: mergeCheck.data,
                } : null}
                source={sourceRef || !crossRepo ? {
                  ownerId: (sourceRef ?? repo).ownerId,
                  name: (sourceRef ?? repo).name,
                  reader: comparison.headOnly,
                  readerKey: comparison.sidesKey,
                } : null}
              />
            </SidebarSection>
            {/* Lock conversation (GitHub: the rail's last entry): a member transition, for maintainers and writers. */}
            {isMember || thread.locked ? (
              <SidebarSection title="Conversation" icon={thread.locked ? Lock : LockOpen}>
                <p className="text-anvil-600 dark:text-anvil-300" data-testid="thread-lock-state">
                  {lockStateText(thread.locked)}
                </p>
                {canMember && caps.canLock ? (
                  <div className="mt-2">
                    <LockToggle locked={thread.locked} onToggle={(on) => confirmEvent({ kind: 'lock', on }, transitionCost)} />
                  </div>
                ) : null}
                {!archived ? (
                  <RoleLimitNote
                    role={viewerRole}
                    cap="canMerge"
                    what={caps.canLock ? 'merge, mark drafts ready, update heads or dismiss reviews' : 'lock, label, assign or set milestones as a member'}
                    className="mt-2"
                  />
                ) : null}
                {canModerate ? (
                  <div className="mt-2">
                    <HideThreadControl
                      hidden={isHiddenByHide(moderation, null)}
                      byBan={moderation?.thread?.via === 'ban'}
                      blocked={moderationBlocked(thread.moderationInput, identity, null, !isHiddenByHide(moderation, null))}
                      noun="pull request"
                      offerClose={open}
                      offerLock={!thread.locked}
                      onHide={(reason, closeAndLock) => confirmEvent({ kind: 'hide', item: null, what: 'pull request', reason, hide: true, closeAndLock })}
                      onUnhide={() => confirmEvent({ kind: 'hide', item: null, what: 'pull request', reason: null, hide: false })}
                    />
                  </div>
                ) : null}
              </SidebarSection>
            ) : null}
            {holdings.settled && holdings.data === null && identity !== null ? (
              <p className="text-[12px] text-anvil-500 dark:text-anvil-400">Couldn&apos;t read this repo&apos;s {ACL_NAME}, so your permissions are unknown.</p>
            ) : null}
          </aside>
        ) : null}
      </div>

      {quoteGate.dialog}
      {suggest.confirmDialog}
      <MakePublicBundleDialog repo={repo} requests={bundleAsk} maintainer={isMaintainer} onClose={() => setBundleAsk(null)} onDone={() => refresh()} />
      <ConfirmDialog
        open={pending !== null}
        onClose={() => setPending(null)}
        title={confirm.title}
        description={confirm.description}
        cost={pendingCost}
        confirmLabel={confirm.label}
        toast={pendingToast(pending, pull.number)}
        onConfirm={runPending}
        // The public line is public text: one that repeats members-only text is not posted (H8).
        blocked={
          pending?.kind === 'review' && blockingQuestion(pending) !== null && quotesMembersText(publicLine, membersTexts, { extra: [pending.body] }) ? (
            <p className="text-dense text-caution-700 dark:text-caution-400" role="alert" data-testid="public-line-quotes">
              {QUOTE_CONFIRM} Take the quoted text out of the public line to submit.
            </p>
          ) : undefined
        }
      >
        {pending?.kind === 'review' && blockingQuestion(pending) !== null ? (
          <div className="space-y-2 rounded-md border border-caution/40 bg-caution/5 px-3 py-2" data-testid="public-line-question">
            <p className="text-dense text-anvil-800 dark:text-anvil-100">{blockingQuestion(pending)}</p>
            <Field label="Public line (optional)" htmlFor="public-line">
              <Input id="public-line" value={publicLine} onChange={(e) => setPublicLine(e.target.value)} maxLength={500} placeholder="Changes requested: see the review for details" />
            </Field>
          </div>
        ) : null}
      </ConfirmDialog>
    </div>
    </AuthorRolesProvider>
  )
}

/**
 * Text a PR page shows that isn't public: the PR's own when it is members-only or sent to
 * specific people, and such comments and reviews.
 */
function membersTextsOf(t: PullThread): string[] {
  return [
    ...(notPublic(t.pull.audience) ? [t.pull.title, t.pull.body] : []),
    ...t.comments.flatMap((c) => (notPublic(c.audience) ? [c.body] : [])),
    ...t.reviews.flatMap((r) => (notPublic(r.audience) ? [r.body] : [])),
  ]
}

function TabButton({
  id,
  current,
  onSelect,
  icon,
  label,
  count,
}: {
  id: PrTab
  current: PrTab
  onSelect: (t: PrTab) => void
  icon: ReactNode
  label: string
  count: number | 'many' | null
}): JSX.Element {
  const on = id === current
  return (
    <button
      type="button"
      role="tab"
      aria-selected={on}
      tabIndex={on ? 0 : -1}
      data-testid={`pr-tab-${id}`}
      onClick={() => onSelect(id)}
      className={cn(
        '-mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-2 py-2 text-dense font-medium sm:px-3 coarse:min-h-11',
        on ? 'border-forge-600 text-anvil-900 dark:text-anvil-50' : 'border-transparent text-anvil-600 hover:text-anvil-900 dark:text-anvil-400 dark:hover:text-anvil-100',
      )}
    >
      <span className="hidden sm:inline">{icon}</span>
      {/* "Files" on a phone, so the diff's tab is on the screen beside the others. */}
      <span>
        {label === 'Files changed' ? (
          <>
            Files<span className="max-sm:sr-only"> changed</span>
          </>
        ) : (
          label
        )}
      </span>
      <span className="rounded-full bg-anvil-100 px-1.5 text-[11px] text-anvil-700 dark:bg-anvil-800 dark:text-anvil-300" data-testid={`pr-tab-${id}-count`}>
        {count === null ? '…' : count === 'many' ? `${WALK_COMMIT_CAP.toLocaleString('en-US')}+` : count}
      </span>
    </button>
  )
}

/** The checks row of the merge box (review-parity §4.8 row 2). */
function ChecksRow({ summary, headOid, onOpen }: { summary: ChecksSummary | null; headOid: string; onOpen: () => void }): JSX.Element | null {
  if (summary === null) return null
  const icon =
    summary.total === 0 ? (
      <ListChecks className="h-4 w-4 text-anvil-500 dark:text-anvil-400" aria-hidden />
    ) : summary.failing > 0 ? (
      <X className="h-4 w-4 text-danger-700 dark:text-danger-400" aria-hidden />
    ) : summary.pending > 0 ? (
      <RefreshCw className="h-4 w-4 text-caution-700 dark:text-caution-400" aria-hidden />
    ) : (
      <Check className="h-4 w-4 text-verify-700 dark:text-verify-400" aria-hidden />
    )
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-anvil-200 px-4 py-2 text-dense dark:border-anvil-800" data-testid="checks-row">
      {icon}
      <span className="flex-1">
        {checksPhrase(summary)}
        {summary.total === 0 && summary.membersKnown ? (
          <>
            {' '}
            for <Oid value={headOid} chars={7} copyable={false} />
          </>
        ) : null}
      </span>
      {summary.total + summary.untrusted > 0 ? (
        <button type="button" onClick={onOpen} className="hit-area text-[12px] text-forge-700 underline-offset-2 hover:underline dark:text-forge-400">
          Details
        </button>
      ) : null}
    </div>
  )
}

/** The toast of a close, reopen, draft, ready or new label, saying which it was; other writes keep their own titles. */
function pendingToast(pending: Pending | null, number: number): SpendActionLabels | undefined {
  if (pending?.kind === 'state' || pending?.kind === 'draft') return namedAction(stateChangeTitle('Pull request', number, pending.to))
  if (pending?.kind === 'define-label') return namedAction(`Label "${pending.name}" created and added`)
  return undefined
}

/** The confirm dialog's words for each pending write. */
function confirmText(pending: Pending | null, number: number, isMember: boolean, head: string, base: string, madePublic: boolean, nameOf: (id: string) => string): { title: string; description: string; label: string } {
  const as = isMember ? 'as a member of this repo' : 'as its author'
  const move = isMember ? 'a state change as a member' : 'a state change as the PR author'
  switch (pending?.kind) {
    case 'state': {
      const still = `Platform accepts it only if the PR is still ${pending.to === 'close' ? 'open' : 'closed'}.`
      return pending.comment !== undefined
        ? {
            title: `${pending.to === 'close' ? 'Close' : 'Reopen'} PR #${number} with your comment`,
            description: `Two writes: your comment, then ${move}. ${still}`,
            label: stateToggleLabel(pending.to === 'close', true, 'pull request'),
          }
        : { title: `${pending.to === 'close' ? 'Close' : 'Reopen'} PR #${number}`, description: `Records ${move}. ${still}`, label: pending.to === 'close' ? 'Close PR' : 'Reopen PR' }
    }
    case 'mark-merged': {
      const oid = pending.oid.slice(0, 9)
      const record = pending.oid.toLowerCase() !== head.toLowerCase()
      const what = record ? `Records ${oid}, the commit ${base} is at, as the merge of PR #${number}.` : `Records the merge of ${oid}, already on ${base}, done elsewhere.`
      return pending.bypass.length > 0
        ? {
            title: record ? `Bypass the branch rules and record the merge of ${oid}` : `Bypass the branch rules and mark PR #${number} as merged`,
            description: `${what} It moves no code, and it is final. These branch rules are not met, so this is a bypass, recorded on the PR as an event nobody can delete: ${pending.bypass.join('; ')}.`,
            label: 'Sign & record (bypass rules)',
          }
        : {
            title: record ? `Record the merge of ${oid}` : `Mark PR #${number} as merged (done elsewhere)`,
            description: `${what} It moves no code, and it is final.`,
            label: record ? 'Sign & record merge' : 'Sign & mark merged',
          }
    }
    case 'review':
      return {
        title: `${VERDICT_TEXT[pending.verdict]} PR #${number}`,
        description: `Records ${VERDICT_RECORDS[pending.verdict]} on ${head.slice(0, 9)}${pending.body ? ', with your comment as its body' : ''}. New commits make it stale. Reviews can't be edited; a maintainer can dismiss one.`,
        label: 'Sign & submit review',
      }
    case 'draft':
      return pending.to === 'ready'
        ? { title: `Mark PR #${number} ready for review`, description: `Records ${move}. Reviewers see it as ready; it can be merged.`, label: 'Sign & mark ready' }
        : { title: `Convert PR #${number} to a draft`, description: `Records ${move}. A draft can be reviewed but not merged.`, label: 'Sign & convert' }
    case 'head':
      return {
        title: `Update PR #${number}'s head`,
        description: `Points the PR at ${pending.oid.slice(0, 9)}, ${as}. The diff, the commits and the approvals then follow the new head; approvals on the old head become stale.`,
        label: 'Sign & update head',
      }
    case 'request':
      return pending.remove
        ? { title: 'Remove the review request', description: `Takes ${nameOf(pending.who)} off the requested reviewers, ${as}.`, label: 'Sign & remove' }
        : {
            title: 'Request a review',
            description: `Asks ${nameOf(pending.who)} for a review, ${as}. They see it under "review requested"; nothing notifies them otherwise.`,
            label: 'Sign & request',
          }
    case 'dismiss':
      return {
        title: 'Dismiss this review',
        description: `The review no longer counts for or against the PR.${pending.reason ? ` The reason "${pending.reason}" is public, even in a private repo.` : ''}`,
        label: 'Sign & dismiss',
      }
    case 'labels':
      return labelsConfirm(pending.change, pending.define?.map((d) => d.name))
    case 'assignees':
      return assigneesConfirm(pending.change, nameOf)
    case 'milestone':
      return pending.title === null
        ? { title: 'Clear the milestone', description: 'Takes the PR out of its milestone.', label: 'Sign & clear' }
        : { title: `Set milestone "${pending.title}"`, description: 'Puts the PR in this milestone.', label: 'Sign & set' }
    case 'restore-branch':
      return {
        title: `Restore branch ${pending.label}`,
        description: `Records a ref update that points the branch at this PR's head, ${head.slice(0, 9)}, again. Its commits are still stored in the repo.`,
        label: 'Sign & restore branch',
      }
    case 'delete-branch': {
      const warning = pending.dependents == null ? null : dependentsWarning(pending.label, pending.dependents)
      return {
        title: `Delete branch ${pending.label}`,
        description: `${warning === null ? '' : `${warning} `}Records a ref update that deletes the branch. Its commits stay reachable from this PR by their ids, and anyone who has them can push the branch again.`,
        label: deleteNeedsForce(pending.dependents ?? null) ? 'Sign & delete anyway' : 'Sign & delete branch',
      }
    }
    case 'define-label':
      return { title: `Create label "${pending.name}"`, description: 'Creates the label for this repo and adds it here.', label: 'Sign & create' }
    case 'retarget':
      return {
        title: `Change the base of PR #${number} to ${shortBranch(pending.base)}`,
        description: `It will merge into ${shortBranch(pending.base)} instead of ${base}. Its commits, reviews and checks stay; the changed files are compared with the new base.`,
        label: 'Sign & change base',
      }
    case 'edit-pull':
      return {
        title: `Edit PR #${number}`,
        description: madePublic
          ? 'Your edit will be members-only; everyone else will see that it was edited after it was made public. You pay only for what changed.'
          : 'You pay only for what changed. Earlier versions stay in its history.',
        label: 'Sign & save',
      }
    case 'edit-comment':
      return { title: 'Edit comment', description: 'You pay only for what changed. Earlier versions stay in its history.', label: 'Sign & save' }
    case 'delete-comment':
      return { title: 'Delete comment', description: 'Part of its storage fee is refunded, and replies stay. The original stays in Platform history, so rotate any secret it held.', label: 'Sign & delete' }
    case 'make-public':
      return makePublicWords('comment', pending.quoted, pending.losesFile, pending.letter)
    case 'make-review-public':
      return makePublicWords('review', pending.quoted)
    case 'make-pull-public':
      return makePublicWords('pull request', pending.quoted, false, pending.letter)
    case 'resolve':
      return pending.resolve
        ? { title: 'Resolve conversation', description: `Resolves the thread ${as}. It collapses for everyone; anyone who can resolve it can unresolve it.`, label: 'Sign & resolve' }
        : { title: 'Unresolve conversation', description: `Opens the thread again ${as}.`, label: 'Sign & unresolve' }
    case 'rerun':
      return {
        title: pending.check === null ? `Re-run all checks on PR #${number}` : `Re-run ${pending.check}`,
        description: `Asks this repo's runners to run ${pending.check === null ? 'every check' : 'this check'} on ${head.slice(0, 9)} again. The new run replaces the one shown. If the PR gets a new commit first, that commit runs instead.`,
        label: 'Sign & request re-run',
      }
    case 'lock':
      return lockConfirm(pending.on, `PR #${number}`, 'pull')
    case 'hide':
      return hideConfirm(pending, `PR #${number}`)
    default:
      return { title: '', description: '', label: 'Confirm' }
  }
}

/** A comment's slots on the PR page: the author's Edit and Delete, the inline editor, an inline thread's anchor and replies. */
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
  replies,
  trust,
  resolved,
  context,
  onShowFiles,
  suggestions,
  carry,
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
  onMakePublic?: (c: CommentView) => void
  /** Someone else's members-only comment: "Make public…" (a maintainer's bundle; absent: not offered). */
  onMakeOthersPublic?: (c: CommentView) => void
  links: MarkdownLinks
  replies: readonly CommentView[]
  /** Who may mirror: an imported reply of theirs shows its original author and date (FG-6). */
  trust?: ReadonlySet<string> | null
  resolved: boolean
  /** An inline comment's heading: its place, markers and code (`AnchorContext`). */
  context: ReactNode
  onShowFiles: () => void
  /** Apply / Add to batch on a comment's suggestions, as in Files changed (QW4-026). */
  suggestions: SuggestionActions
  /** The comment where it is on the head now (carried past an unchanged-lines head move). */
  carry: (c: CommentView) => CommentView
}): CommentSlots {
  const c = item.comment
  const tags =
    c.anchor !== null ? (
      <span className="flex items-center gap-1.5">
        {resolved ? <span className="rounded-full bg-verify/10 px-2 py-0.5 text-[11px] text-verify-700 dark:text-verify-400" data-testid="thread-resolved">Resolved</span> : null}
      </span>
    ) : null
  const edit =
    viewer !== null && viewer === c.author && editing?.id !== c.id ? (
      // A long comment whose rest could not be read is not edited here: the edit would drop the rest.
      <CommentOwnActions
        onEdit={() => onEdit({ id: c.id, body: c.body })}
        onDelete={() => onDelete(c.id)}
        onMakePublic={onMakePublic === undefined ? undefined : () => onMakePublic(c)}
        disabled={disabled || longEditBlock(c.long) !== null}
        deleteDisabled={deleteDisabled}
      />
    ) : viewer !== null && viewer !== c.author && onMakeOthersPublic !== undefined ? (
      <span className="ml-auto">
        <MakeOthersPublicButton onClick={() => onMakeOthersPublic(c)} />
      </span>
    ) : null
  const header = (
    <>
      {tags}
      {edit}
    </>
  )
  if (editing?.id === c.id) {
    const saveBlocked = editing.body.trim() === '' || editing.body === c.body || (editLong.long ? editLong.problem !== null : utf8Length(editing.body) > BODY_MAX)
    return {
      header: tags,
      body: (
        <div className="space-y-2 px-4 py-3">
          <MarkdownEditor id={`edit-comment-${c.id}`} label="Edit comment" value={editing.body} onChange={(body) => onEdit({ id: c.id, body })} links={links} autoFocus onSubmit={() => { if (!saveBlocked) onSave(c.id, editing.body) }} submitLabel="save" onCancel={() => onEdit(null)} changed={editing.body !== c.body} />
          <BodyCounter repo={repo} text={editing.body} field="comment" long={editLong} />
          <PublicEditHint marks={c} />
          <div className="flex gap-2">
            <Button variant="primary" size="sm" disabled={saveBlocked} onClick={() => onSave(c.id, editing.body)}>
              Save
            </Button>
            <Button variant="ghost" size="sm" onClick={() => onEdit(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ),
    }
  }
  if (c.anchor === null) return { header }
  return {
    header,
    body: (
      <div className="space-y-2 px-4 py-3">
        {context}
        <SuggestedBody
          comment={carry(c)}
          suggestions={suggestions}
          source={trustedOrigin(c.origin, c.author, trust ?? null) !== null ? mirroredCommentText(c.body, c.anchor).text : c.body}
          links={links}
          imported={importedUrlOf(c.importedRaw)}
        />
        {replies.map((r) => {
          const origin = trustedOrigin(r.origin, r.author, trust ?? null)
          return (
            <div key={r.id} className="border-l-2 border-anvil-200 pl-3 dark:border-anvil-750" data-testid="thread-reply">
              <div className="flex items-center gap-2 text-[12px] text-anvil-600 dark:text-anvil-400">
                <Byline author={r.author} createdAt={r.createdAt} origin={origin} link={false} />
              </div>
              {/* A mirrored reply, like its root, without the provenance quote and the file line
                  the import repeats on every comment (QW4-029): the byline and the thread say both. */}
              <SuggestedBody
                comment={carry(r)}
                suggestions={suggestions}
                source={origin !== null ? mirroredCommentText(r.body, r.anchor ?? c.anchor).text : r.body}
                links={links}
                imported={importedUrlOf(r.importedRaw)}
              />
            </div>
          )
        })}
        <button type="button" onClick={onShowFiles} className="hit-area text-[12px] text-forge-700 underline-offset-2 hover:underline dark:text-forge-400">
          View in Files changed
        </button>
      </div>
    ),
  }
}

/**
 * The base branch's rules (review-parity spec §4.8): protection (consensus-backed: only a
 * maintainer's `protectedRefUpdate` can move it) and the branch policy (a client rule).
 */
function BranchRules({
  base,
  baseProtected,
  policy,
  status,
  checks,
  codeOwners,
}: {
  base: string
  baseProtected: boolean
  policy: Policy | null | 'unknown'
  status: PolicyStatus | null | 'unknown'
  /** The head's required checks (`checksState`); null: none required; 'unknown': not read yet. */
  checks: ChecksState | null | 'unknown'
  /** Where the PR stands against `requireCodeOwners`; null: not required; 'unknown': not read yet. */
  codeOwners: CodeOwnerStatus | null | 'unknown'
}): JSX.Element {
  const short = shortBranch(base)
  // The checks the policy requires: by name, or (none named) every reported one. Null: no policy read.
  const known = policy !== null && policy !== 'unknown' ? policy : null
  const named = known?.requiredChecks ?? []
  const line = requiredChecksLine(checks, named)
  const owners = codeOwnersLine(codeOwners)
  const checksRow = known !== null && (named.length > 0 || known.requireChecks === true)
  const otherRules = owners !== null || checksRow || (status !== null && status !== 'unknown' && status.blockedBy.length > 0)
  return (
    <section aria-label="Branch rules" className="rounded-lg border border-anvil-200 px-4 py-3 text-dense dark:border-anvil-800">
      {baseProtected ? (
        <p className="flex items-center gap-2" data-testid="protected-base">
          <ShieldCheck className="h-4 w-4 text-fg-muted" aria-hidden />
          <span>
            <span className="font-mono">{short}</span> is protected. Only maintainers can merge into it.
          </span>
          <EnforcedBy by="both" />
        </p>
      ) : null}
      {policy === 'unknown' || status === 'unknown' ? (
        <p className="mt-1 flex items-center gap-2" data-testid="policy-status">
          <X className="h-4 w-4 text-caution" aria-hidden />
          <span>Couldn&apos;t read the branch policy; merging is blocked until it loads (a maintainer can bypass it).</span>
        </p>
      ) : policy !== null && status !== null ? (
        <>
          {/* No approvals required beside other rules (checks, code owners): no "0 of 0" row. */}
          {status.need > 0 || !otherRules ? (
            <p className="mt-1 flex items-center gap-2" data-testid="policy-status">
              {status.have >= status.need ? <Check className="h-4 w-4 text-verify" aria-hidden /> : <X className="h-4 w-4 text-danger" aria-hidden />}
              <span>
                {status.have} of {plural(status.need, 'required approval')}
                {policy.approverRole === 1 ? ' (maintainers)' : ''}
              </span>
            </p>
          ) : null}
          {status.blockedBy.length > 0 ? (
            <p className="mt-1 flex items-center gap-2" data-testid="policy-changes-requested">
              <X className="h-4 w-4 shrink-0 text-danger" aria-hidden />
              <span>Changes requested by {plural(status.blockedBy.length, 'reviewer')}. Merging waits until they approve or the review is dismissed.</span>
            </p>
          ) : null}
        </>
      ) : null}
      {checksRow ? (
        <p className="mt-1 flex items-center gap-2" data-testid="policy-checks">
          {line.ok ? <Check className="h-4 w-4 shrink-0 text-verify" aria-hidden /> : <X className="h-4 w-4 shrink-0 text-danger" aria-hidden />}
          <span className="min-w-0 [overflow-wrap:anywhere]">{line.text}</span>
        </p>
      ) : null}
      {owners !== null ? (
        <p className="mt-1 flex items-center gap-2" data-testid="policy-code-owners">
          {owners.ok ? <Check className="h-4 w-4 shrink-0 text-verify" aria-hidden /> : <X className="h-4 w-4 shrink-0 text-danger" aria-hidden />}
          <span className="min-w-0 [overflow-wrap:anywhere]">{owners.text}</span>
        </p>
      ) : null}
      {policy !== null && policy !== 'unknown' && (policy.mergeMethods ?? 0) !== 0 ? (
        <p className="mt-1 text-[12px] text-anvil-600 dark:text-anvil-400" data-testid="policy-methods">
          Allowed merge methods: {MERGE_METHODS.filter((m) => ((policy.mergeMethods ?? 0) & m.bit) !== 0).map((m) => m.label).join(', ')}
        </p>
      ) : null}
      {policy !== null ? (
        <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-anvil-600 dark:text-anvil-400">
          <span>The author&apos;s own approval doesn&apos;t count. Maintainers can override, and the override is shown on the PR.</span>
          <EnforcedBy by="apps" />
        </p>
      ) : null}
    </section>
  )
}

/** `Name <email>` of each commit's author, oldest first, each once (the squash's Co-authored-by, as `dg`'s `git::authors`). */
function commitAuthors(commits: readonly { readonly commit: { readonly author: { readonly name: string; readonly email: string } } }[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const c of [...commits].reverse()) {
    const a = `${c.commit.author.name} <${c.commit.author.email}>`
    if (!seen.has(a)) {
      seen.add(a)
      out.push(a)
    }
  }
  return out
}

/**
 * "Record merge of <commit>": the base already makes this PR's changes but no merge was recorded
 * (a browser merge that stopped after moving the branch, or a merge pushed with git).
 */
function RecordMergeBox({
  oid,
  base,
  content,
  bypass,
  disabledReason,
  onRecord,
}: {
  oid: string
  base: string
  content: MergeContent
  bypass: readonly string[]
  disabledReason: string | null
  onRecord: () => void
}): JSX.Element {
  const how = content.verdict === 'squash' ? 'a squash of this pull request' : content.verdict === 'rebase' ? 'a rebase of this pull request' : "a merge holding this pull request's commits"
  return (
    <section aria-label="Unrecorded merge" className="flex flex-wrap items-center gap-3 rounded-lg border border-forge-500/40 bg-forge-500/5 px-4 py-3 text-dense" data-testid="record-merge-box">
      <GitMerge className={`h-5 w-5 shrink-0 ${STATE_TEXT.done}`} aria-hidden />
      <div className="min-w-[min(16rem,100%)] flex-1">
        <p className="font-medium">This pull request is already on {base}</p>
        <p className="text-anvil-600 dark:text-anvil-300">
          {base} is at <Oid value={oid} chars={7} copyable={false} />, {how}, but no merge was recorded. A merge may have stopped after moving the branch.
          {bypass.length > 0 ? ' The branch rules are not met, so recording it is a bypass, recorded on the PR.' : ''}
        </p>
      </div>
      <Button variant="primary" size="sm" onClick={onRecord} disabled={disabledReason !== null} title={disabledReason ?? undefined} data-testid="record-merge">
        Record merge of {oid.slice(0, 7)}
      </Button>
    </section>
  )
}

/** What a merged PR's recorded merge commit holds (`merge-content.ts`), next to its state. */
function MergeContentNote({ content, mergeOid }: { content: MergeContent; mergeOid: string }) {
  // Files both sides changed: the check sees that, not whether the merge's version holds the PR's change.
  const combined = content.combined.length > 0 ? `, except ${plural(content.combined.length, 'file')} changed on both sides and not checked for this PR's change` : ''
  const words: Record<MergeContent['verdict'], string> = {
    contains: 'includes this PR',
    squash: `is a squash of this PR${combined}`,
    rebase: `is a rebase of this PR${combined}`,
    missing: "doesn't contain this PR's commits",
    unknown: "couldn't be checked: its commits could not be read",
  }
  const missing = content.verdict === 'missing'
  const partly = content.combined.length > 0
  return (
    <span
      className={`flex items-center gap-1 text-[12px] ${missing ? 'font-medium text-danger-700 dark:text-danger-400' : 'text-anvil-500 dark:text-anvil-400'}`}
      data-testid="pr-merge-content"
      data-verdict={content.verdict}
      data-unverified={partly ? 'true' : undefined}
      title={
        missing
          ? 'A maintainer or writer recorded this merge, but the commit it names neither contains the PR head nor makes its changes.'
          : partly
            ? `Changed on both sides: ${content.combined.join(', ')}`
            : undefined
      }
    >
      {missing ? <X className="h-3.5 w-3.5" aria-hidden /> : content.verdict === 'unknown' || partly ? null : <Check className="h-3.5 w-3.5 text-verify" aria-hidden />}
      commit <Oid value={mergeOid} chars={7} copyable={false} /> {words[content.verdict]}
    </span>
  )
}
