'use client'

/**
 * The pending review (review-parity R1, §4.1): the "Review changes" button (with the pending
 * count) and its panel — summary, Comment / Approve / Request changes, the pending comments,
 * "n documents · ≈ DASH" and Submit. Nothing is on Platform until Submit; the draft lives in this
 * browser (IndexedDB; memory only for a private repo). Submit writes the review, then each
 * comment, with progress; a failure keeps what landed and Retry finishes it, never writing a
 * document twice (`submitReviewDraft`). If the PR head moved since the draft began, the panel
 * says so and offers to re-anchor the comments whose lines still exist.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, MessageSquareDashed } from 'lucide-react'

import {
  createComment,
  discardReviewDraft,
  loadReviewDraft,
  saveReviewDraft,
  submitReviewDraft,
  type AnchorInput,
  type RepoRef,
  type ReviewDraft,
  type VerdictInput,
} from '@/lib/repo'
import { SupersededWriteError, newIntent, sumPreviews } from '@/lib/sdk'
import type { RepoHome } from '@/lib/view'
import type { Membership, Role } from '@/lib/rules/v2'
import { POST_AS_COMMENT, verdictRefusal } from '@/lib/rules/roles'
import { QUOTE_CONFIRM, publicLineQuestion, quotesMembersText, submitSummary, type MembersTexts } from '@/lib/view/audience'
import { AudienceChip, AudienceWarnings, useAudienceWarnings, useComposerAudience, useQuoteGate, warningName } from '@/components/repo/audience'
import { composeCost } from '@/components/repo/private-compose'
import { Field, Input } from '@/components/ui/input'
import { anchorLabel } from '@/lib/view/inline-threads'
import { plural } from '@/lib/view/format'
import {
  addDraftComment,
  draftAudienceCounts,
  draftIsEmpty,
  draftMembersTexts,
  draftPublicTexts,
  draftQuotesMembersText,
  withMemoryOnly,
  draftTabOnly,
  draftWhereabouts,
  editDraftComment,
  newReviewDraft,
  partialSubmitMessage,
  reanchorDraft,
  removeDraftComment,
  setDraftAudience,
  setDraftVerdict,
  splitDraftComments,
  startSubmit,
  submitStarted,
} from '@/lib/view/pending-review'
import { useAuth } from '@/contexts/auth-context'
import { useSdk } from '@/hooks/use-sdk'
import { useWriteGuard } from '@/hooks/use-write-guard'
import { MarkdownEditor } from '@/components/repo/markdown-editor'
import { Button } from '@/components/ui/button'
import { CostPreview } from '@/components/ui/cost-preview'
import { Oid } from '@/components/ui/oid'
import type { PendingReview } from '@/components/repo/inline-comments'
import type { ComparisonState } from '@/components/repo/pull-diff'
import { cn } from '@/lib/utils'
import { spendAction } from '@/lib/spend-toast'

const NO_TEXTS: MembersTexts = []

const VERDICTS: readonly { value: VerdictInput; label: string; help: string }[] = [
  { value: 'comment', label: 'Comment', help: 'General feedback without an explicit verdict.' },
  { value: 'approve', label: 'Approve', help: 'Approve merging these changes (counts when you are a maintainer or writer).' },
  { value: 'requestChanges', label: 'Request changes', help: 'Feedback that must be addressed before merging.' },
]

/** The verdict's words in messages. */
export const VERDICT_WORDS: Readonly<Record<VerdictInput, string>> = { comment: 'Comment', approve: 'Approval', requestChanges: 'Request changes' }

/**
 * The viewer's pending review on a PR: loaded, edited and submitted in this browser. Nothing is
 * offered until the stored draft has loaded (adding a comment earlier would start a second
 * draft over it), and every change reads the latest draft, never a render's stale copy.
 * `membersOnly`: the PR is members-only, so its pending review never goes to disk.
 * `membersTexts`: members-only text the tab has opened in the repo; a draft whose public text
 * quotes it is marked memory-only (`ReviewDraft.memoryOnly`), so every later save of it, the
 * submit's included, keeps it off disk too.
 */
export function useReviewDraft(repo: RepoRef, pullId: string, headOid: string, membersOnly = false, membersTexts: MembersTexts = NO_TEXTS): {
  draft: ReviewDraft | null
  loaded: boolean
  pending: PendingReview | undefined
  update: (d: ReviewDraft | null) => void
  /** The draft to edit: the stored one, or a new one on the current head. */
  ensure: () => ReviewDraft | null
} {
  const { identity } = useAuth()
  const { network } = useSdk()
  const [draft, setDraft] = useState<ReviewDraft | null>(null)
  const [loaded, setLoaded] = useState(false)
  const latest = useRef<ReviewDraft | null>(null)
  const texts = useRef(membersTexts)
  texts.current = membersTexts
  useEffect(() => {
    let live = true
    setLoaded(false)
    setDraft(null)
    latest.current = null
    if (identity === null) return
    loadReviewDraft(network, identity, pullId)
      .then((d) => {
        if (!live) return
        latest.current = d ?? null
        setDraft(d ?? null)
      })
      .catch(() => undefined)
      .finally(() => {
        if (live) setLoaded(true)
      })
    return () => {
      live = false
    }
  }, [network, identity, pullId])

  /** Keep `next` (null: discard it); returns the draft as kept, its memory-only mark set. */
  const update = useCallback(
    (next: ReviewDraft | null): ReviewDraft | null => {
      // The flag travels with the draft: the submit's own saves of it respect it too. Once set it
      // stays until the draft is discarded or submitted: a locked tab forgets the members-only
      // text it was compared against, and the quoting draft must not land on disk then.
      const d = next === null ? null : withMemoryOnly(next, next.memoryOnly === true || draftQuotesMembersText(next, texts.current))
      latest.current = d
      setDraft(d)
      if (identity === null) return d
      if (d === null || draftIsEmpty(d)) void discardReviewDraft(network, identity, pullId)
      else void saveReviewDraft(membersOnly && repo.visibility === 'public' ? { ...d, audience: 'members' } : d, repo)
      return d
    },
    [identity, network, pullId, repo, membersOnly],
  )
  // Members-only text read after the draft was stored: a draft that quotes it leaves disk.
  const quotes = draft !== null && !draftIsEmpty(draft) && draft.memoryOnly !== true && draftQuotesMembersText(draft, membersTexts)
  useEffect(() => {
    if (quotes && latest.current !== null) update(latest.current)
  }, [quotes, update])

  const ensure = useCallback(
    (): ReviewDraft | null =>
      identity === null
        ? null
        : latest.current ??
          newReviewDraft({ draftId: newIntent(), network, identity, repoId: repo.repoId, prId: pullId, headOid, private: repo.visibility === 'private', membersOnly, now: Date.now() }),
    [identity, network, repo, pullId, headOid, membersOnly],
  )

  const pending = useMemo<PendingReview | undefined>(
    () =>
      identity === null || !loaded
        ? undefined
        : {
            ...(({ onLines, elsewhere }) => ({ comments: onLines, elsewhere }))(splitDraftComments(draft, headOid)),
            count: draft?.comments.length ?? 0,
            membersTexts: draft === null ? [] : draftMembersTexts(draft, membersOnly ? 'members' : 'public'),
            frozen: draft !== null && submitStarted(draft),
            onAdd: (anchor: AnchorInput, body: string, audience?: 'public' | 'members') => {
              const d = ensure()
              if (d !== null) update(addDraftComment(d, newIntent(), anchor, body, audience))
            },
            onEdit: (localId, body) => {
              if (latest.current !== null) update(editDraftComment(latest.current, localId, body))
            },
            onRemove: (localId) => {
              if (latest.current !== null) update(removeDraftComment(latest.current, localId))
            },
          },
    [identity, loaded, draft, headOid, ensure, update, membersOnly],
  )
  return { draft, loaded, pending, update, ensure }
}

/**
 * "Finish review" from any tab: the Files tab opens and its drawer answers (`asked` / `onAsked`).
 * A diff that came to nothing is read again; one on screen or on its way is left alone, since
 * reading it again would take it and the drawer down.
 */
export function useFinishReview(
  tab: string,
  comparison: Pick<ComparisonState, 'data' | 'loading' | 'waiting' | 'error' | 'problems' | 'tryAgain'>,
  openFiles: () => void,
): { asked: boolean; onAsked: () => void; finish: () => void } {
  const [asked, setAsked] = useState(false)
  const onAsked = useCallback(() => setAsked(false), [])
  // Leaving the tab drops the request, so the drawer never opens by itself on a later visit.
  useEffect(() => {
    if (tab !== 'files') setAsked(false)
  }, [tab])
  const finish = (): void => {
    setAsked(true)
    const { data, loading, waiting, error, problems } = comparison
    if (data === null && !loading && waiting === null && (error !== null || problems.length > 0)) comparison.tryAgain()
    if (tab !== 'files') openFiles()
  }
  return { asked, onAsked, finish }
}

/** The branch has commits newer than the head a review is for (#453): where it is, and how to see them. */
export interface NewerThanHead {
  readonly tip: string
  /** The source branch's short name, if known. */
  readonly branch: string | null
  /** Re-read the page (a push it noticed); absent when the PR head does not follow the branch yet. */
  readonly onRefresh?: () => void
}

/**
 * "You're reviewing <head>, but <branch> is now at <tip>" (#453, qa5 C: a reviewer approved a
 * head the author had already pushed past). Submitting stays allowed: a verdict is pinned to the
 * head it names. In the review drawer and beside the conversation's verdict buttons.
 */
export function StaleHeadNote({ headOid, newer, testId, className }: { headOid: string; newer: NewerThanHead; testId: string; className?: string }): JSX.Element {
  const head = <Oid value={headOid} chars={7} copyable={false} />
  return (
    <div className={cn('rounded-md border border-caution/40 bg-caution/5 px-3 py-2 text-dense', className)} data-testid={testId}>
      You&apos;re reviewing {head}, but {newer.branch !== null ? <span className="font-mono">{newer.branch}</span> : 'the branch'} is now at{' '}
      <Oid value={newer.tip} chars={7} copyable={false} /> (newer commits were pushed).{' '}
      {newer.onRefresh !== undefined ? (
        <>
          Refresh to review them, or submit this review for {head}.
          <div className="mt-2 flex gap-2">
            <Button size="sm" variant="outline" onClick={newer.onRefresh}>
              Refresh
            </Button>
          </div>
        </>
      ) : (
        <>They aren&apos;t in this pull request yet: this review is for {head}.</>
      )}
    </div>
  )
}

export function ReviewDrawer({
  home,
  members = null,
  maintainer = false,
  author,
  repo,
  pullId,
  headOid,
  newer = null,
  asked = false,
  onAsked,
  draft,
  loaded,
  update,
  ensure,
  isMember,
  role = null,
  roleKnown = true,
  isAuthor = false,
  locked,
  lineExists,
  onSubmitted,
  membersOnly = false,
  membersTexts = [],
}: {
  /** The repo page (the audience chip reads the viewer's members access from it). */
  home: RepoHome
  /** The repo's members (the chip's count, who can read members-only text). */
  members?: readonly Membership[] | null
  /** The viewer may turn members-only content on. */
  maintainer?: boolean
  /** Who opened the PR: a members-only "Request changes" they can't read asks for one public line. */
  author: string
  /** The PR is members-only: its pending review lives in this tab only. */
  membersOnly?: boolean
  /** Members-only text the tab has opened in the repo: public review text that repeats it asks first (product H8). */
  membersTexts?: MembersTexts
  repo: RepoRef
  pullId: string
  headOid: string
  /**
   * The branch has newer commits than the head this review is for (#453): a push the page noticed
   * (`onRefresh` re-reads the page), or a branch the PR head does not follow yet. Submitting stays
   * allowed: a verdict is pinned to the head it names.
   */
  newer?: NewerThanHead | null
  /** The page asks for the open drawer ("Finish review"); `onAsked` once it is. */
  asked?: boolean
  onAsked?: () => void
  draft: ReviewDraft | null
  /** The stored draft has loaded: until then nothing is saved over it. */
  loaded: boolean
  update: (d: ReviewDraft | null) => void
  ensure: () => ReviewDraft | null
  isMember: boolean
  /**
   * The viewer's role: Read and Triage give no verdict (DESIGN §3.5, D15), so their approve or
   * request changes is refused before signing and offered as a comment (`dg pr review` refuses
   * it the same way).
   */
  role?: Role | null
  /** The viewer's role has been read: until then an approve or request changes is not submitted. */
  roleKnown?: boolean
  /**
   * The viewer opened this PR: their own approve / request changes never counts
   * (`countApprovals`, as on GitHub), so only a comment-only review is offered (`dg pr review`
   * refuses the others the same way).
   */
  isAuthor?: boolean
  /** The PR's conversation is locked: a member's review and its comments carry the membership proof. */
  locked: boolean
  /** Whether the current diff shows a line (for re-anchoring after the head moved). */
  lineExists: (path: string, side: 0 | 1, line: number) => boolean
  /** The submitted review and every comment it wrote (the page re-reads until all show). */
  onSubmitted: (submitted: { reviewId: string; commentIds: readonly string[] }) => void
}): JSX.Element {
  const { sdk, network } = useSdk()
  const { identity, signer } = useAuth()
  const guard = useWriteGuard()
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!asked || !loaded) return
    setOpen(true)
    root.current?.scrollIntoView?.({ block: 'start' })
    root.current?.querySelector('button')?.focus({ preventScroll: true })
    onAsked?.()
  }, [asked, loaded, onAsked])
  // Who the review's own text is for (its verdict is always public, D15): the PR's, or Members.
  const prAudience = membersOnly ? 'members' : 'public'
  // It starts on the draft's audience: a members-only draft stays members-only (and off disk)
  // until the writer picks Public.
  const draftAudience = draft === null ? undefined : draft.audience ?? ('public' as const)
  const textAudience = useComposerAudience(home, { parent: prAudience, members, maintainer, start: draftAudience, ...(draft?.letter ? { startLetter: draft.letter } : {}) })
  // A members-only "Request changes" the author can't read: one public line beside it (product H8).
  const [publicLine, setPublicLine] = useState('')
  const [summary, setSummary] = useState(draft?.summary ?? '')
  const [chosen, setVerdict] = useState<VerdictInput>(draft?.verdict ?? 'comment')
  // A draft saved with a verdict before the viewer's authorship was known still submits as a comment.
  const verdict: VerdictInput = isAuthor ? 'comment' : chosen
  // "Post as a comment": the verdict becomes a comment, then the review is submitted as one.
  const [asComment, setAsComment] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  // Why the public line beside a submitted review was not posted (the review itself was).
  const [lineError, setLineError] = useState<string | null>(null)
  // Public text that repeats members-only text asks first (product H8).
  const quoteGate = useQuoteGate()
  const warnings = useAudienceWarnings(textAudience, summary, { author, kind: 'pull' })
  // Follow the draft being shown: another draft (loaded, or another identity's), or none at all
  // (discarded, submitted, or signed out) resets the fields, so one draft's words never land in
  // another.
  useEffect(() => {
    setSummary(draft?.summary ?? '')
    setVerdict(draft?.verdict ?? 'comment')
  }, [draft?.draftId, identity]) // eslint-disable-line react-hooks/exhaustive-deps

  // The summary and verdict are part of the draft: kept in this browser as they change (shortly
  // after typing stops), so closing the panel or reloading the page loses neither.
  const frozen = draft !== null && submitStarted(draft)
  // A Read or Triage reviewer's approve or request changes: refused, with the comment it can be
  // (DESIGN §10). Until the viewer's role is read, no verdict is submitted. A submit already
  // under way keeps its verdict until its review is written, so it says so and points to Discard.
  const refused = verdictRefusal(role, frozen ? (draft.reviewId === undefined ? draft.verdict : 'comment') : verdict)
  const roleUnread = !roleKnown && verdict !== 'comment'
  // A submit under way stays retryable: its submit adopts a review that already landed, and refuses
  // the verdict before signing anything new.
  const verdictBlocked = !frozen && (refused !== null || roleUnread)
  // Members-only text is never kept on disk: the draft says so before its summary is saved.
  const textChoice = textAudience.audience
  const textLetter = textAudience.letter
  useEffect(() => {
    if (!loaded || frozen || progress !== null) return
    const sameAudience =
      (draft?.audience ?? 'public') === textChoice && (textChoice !== 'specificPeople' || JSON.stringify(draft?.letter ?? null) === JSON.stringify(textLetter))
    const same = draft === null ? summary === '' && verdict === 'comment' : draft.summary === summary && draft.verdict === verdict && sameAudience
    if (same) return
    const t = setTimeout(() => {
      const d = ensure()
      if (d !== null && !submitStarted(d)) update(setDraftAudience(setDraftVerdict(d, verdict, summary), textChoice, textLetter))
    }, sameAudience ? 250 : 0)
    return () => clearTimeout(t)
  }, [summary, verdict, textChoice, textLetter, draft, loaded, frozen, progress, ensure, update])

  const count = draft?.comments.length ?? 0
  const headMoved = draft !== null && draft.headOid !== headOid && !frozen
  const working: ReviewDraft | null =
    identity === null
      ? null
      : draft ?? newReviewDraft({ draftId: 'preview', network, identity, repoId: repo.repoId, prId: pullId, headOid, private: repo.visibility === 'private', membersOnly, now: 0 })
  const planned = working === null ? null : frozen ? working : setDraftAudience({ ...working, summary, verdict }, textAudience.audience, textAudience.letter)
  // What a submit writes, each document priced for its audience (members-only text is stored
  // encrypted; a review to specific people takes every comment of it along).
  const recipients = textAudience.preview?.recipients?.length
  const toWrite = planned === null ? [] : [
    ...(planned.reviewId === undefined ? [composeCost(repo, 'review', { body: planned.summary }, {}, planned.audience ?? prAudience, recipients)] : []),
    ...planned.comments
      .filter((c) => c.landedId === undefined)
      .map((c) => composeCost(repo, 'comment', { body: c.body, path: c.anchor.path }, {}, planned.audience === 'specificPeople' ? 'specificPeople' : c.audience === 'members' ? 'members' : prAudience, recipients)),
  ]
  const documents = toWrite.length
  const cost = planned === null ? null : sumPreviews(toWrite)
  const summaryLine = planned === null || repo.visibility !== 'public' ? null : submitSummary(draftAudienceCounts(planned, prAudience))
  const question =
    planned === null
      ? null
      : publicLineQuestion({
          verdict,
          audience: planned.audience ?? prAudience,
          prMembersOnly: membersOnly,
          author,
          authorName: warningName(network, author),
          holders: planned.audience === 'specificPeople' ? new Set(textAudience.preview?.recipients ?? []) : textAudience.holders,
        })
  // The public line is public text: one that repeats members-only text, the review's own unposted
  // members-only text included, is not posted.
  const lineQuotes = question !== null && planned !== null && quotesMembersText(publicLine, membersTexts, { extra: draftMembersTexts(planned, prAudience) })

  const submit = (): void => {
    if (!sdk || !signer || identity === null || planned === null) return
    if (verdictBlocked) return
    if (cost === null || !guard.check(cost, 'collab')) return
    if (!frozen && verdict === 'comment' && summary.trim() === '' && count === 0) {
      setError('Write a summary or add a comment first.')
      return
    }
    if (lineQuotes) return
    // Checked again now (a retry too), against all the members-only text the tab has opened by
    // now: the summary when it is public and not yet posted, and every public comment not yet posted.
    quoteGate.check(draftPublicTexts(planned, prAudience), membersTexts, () => void send(), { extra: draftMembersTexts(planned, prAudience) })
  }

  const send = async (): Promise<void> => {
    if (!sdk || !signer || identity === null || planned === null) return
    // The draft as it will be written, frozen before anything is: its attempt on record, the
    // chosen verdict and the trimmed summary. The page then offers no edits (pending.frozen) and
    // the auto-save stands down, so nothing re-saves an editable draft over the submit's.
    let toSubmit: ReviewDraft = planned
    if (!frozen) {
      const base = ensure()
      if (base === null) return
      // With the audience the chip shows, never a stale save's: members-only text stays so.
      toSubmit = startSubmit(setDraftAudience(base, textAudience.audience, textAudience.letter), verdict, summary, Date.now())
      setSummary(toSubmit.summary)
      // What is submitted carries the memory-only mark the save just set.
      toSubmit = update(toSubmit) ?? toSubmit
    }
    setError(null)
    setLineError(null)
    setProgress({ done: 0, total: documents })
    try {
      // The review and its inline comments are one action: one toast with their total (QW3-039).
      const line = question !== null ? publicLine.trim() : ''
      const { submitted: r, lineFailed } = await spendAction({ running: 'Submitting the review…', done: 'Review submitted', failed: 'Review submitted part-way' }, async (tag) => {
        const submitted = await submitReviewDraft(sdk, tag(signer), repo, toSubmit, { isMember, locked, role }, (p) => setProgress(p))
        // The one public line the author can read, after the members-only review. The review is
        // on Platform by now: a failed line is said apart, and never holds the submitted draft.
        const lineFailed =
          line === ''
            ? null
            : await createComment(sdk, tag(signer), repo, { targetId: pullId, body: line, intent: `review:${toSubmit.draftId}:public-line`, post: { isMember, locked }, audience: 'public' }).then(
                () => null,
                (e: unknown) => (e instanceof SupersededWriteError ? null : guard.failed(e)),
              )
        return { submitted, lineFailed }
      })
      setPublicLine('')
      textAudience.reset()
      update(null)
      setProgress(null)
      if (lineFailed === null) setOpen(false)
      else setLineError(`Your review is submitted, but its public line wasn't posted: ${lineFailed} Post it as a comment on the pull request: ${line}`)
      onSubmitted(r)
    } catch (e) {
      // What landed is saved in the draft (IndexedDB or memory): read it back to say so.
      const saved = (await loadReviewDraft(network, identity, pullId).catch(() => undefined)) ?? toSubmit
      update(saved)
      setProgress(null)
      setError(`${partialSubmitMessage(saved, VERDICT_WORDS[saved.verdict])} (${guard.failed(e)})`)
    }
  }

  // Submit once the converted verdict has rendered, so the submit sees it.
  useEffect(() => {
    if (!asComment || verdict !== 'comment') return
    setAsComment(false)
    submit()
  }, [asComment, verdict]) // eslint-disable-line react-hooks/exhaustive-deps

  const reanchor = (): void => {
    if (draft === null) return
    const { draft: moved, stranded } = reanchorDraft(draft, headOid, lineExists)
    update(moved)
    setNote(stranded === 0 ? 'Every pending comment moved to the new head.' : `${plural(stranded, 'comment')} ${stranded === 1 ? 'stays' : 'stay'} on the old head and will show as outdated.`)
  }

  return (
    <div ref={root} className="relative scroll-mt-28" data-testid="review-drawer">
      <Button
        variant={count > 0 ? 'primary' : 'outline'}
        size="sm"
        onClick={() => {
          setOpen((o) => !o)
          setLineError(null)
        }}
        aria-expanded={open}
        disabled={identity === null || !loaded}
      >
        <MessageSquareDashed className="h-3.5 w-3.5" aria-hidden />
        Review changes
        {count > 0 ? (
          <span className="rounded-full bg-white/25 px-1.5 text-[11px]" data-testid="pending-count">
            {count}
          </span>
        ) : null}
        <ChevronDown className="h-3.5 w-3.5" aria-hidden />
      </Button>
      {open ? (
        <section
          aria-label="Finish your review"
          className="absolute right-0 z-30 mt-2 w-[min(32rem,calc(100vw-2rem))] space-y-3 rounded-lg border border-anvil-200 bg-white p-4 text-left shadow-xl dark:border-anvil-750 dark:bg-anvil-950"
        >
          <h3 className="text-dense font-semibold">Finish your review</h3>
          <p className="text-[12px] text-anvil-600 dark:text-anvil-400" data-testid="draft-whereabouts">
            {draftWhereabouts(repo.visibility === 'private' || membersOnly || (planned !== null && draftTabOnly(planned)))}
          </p>
          {newer !== null && !frozen ? <StaleHeadNote headOid={headOid} newer={newer} testId="review-stale-head" /> : null}
          {headMoved && draft ? (
            <div className="rounded-md border border-caution/40 bg-caution/5 px-3 py-2 text-dense" data-testid="draft-head-moved">
              The PR moved to <Oid value={headOid} chars={7} copyable={false} /> since you started. Your comments are anchored to{' '}
              <Oid value={draft.headOid} chars={7} copyable={false} /> and will show as outdated.
              <div className="mt-2 flex gap-2">
                <Button size="sm" variant="outline" onClick={reanchor}>
                  Re-anchor (lines that still exist)
                </Button>
              </div>
            </div>
          ) : null}
          {note ? <p className="text-[12px] text-anvil-600 dark:text-anvil-300">{note}</p> : null}
          {frozen ? (
            <>
              <p className="text-dense">
                Submitting your {VERDICT_WORDS[draft!.verdict]}: {draft!.reviewId ? `the review and ${draft!.comments.filter((c) => c.landedId).length} of ${plural(count, 'comment')} have landed.` : 'nothing has landed yet.'}
              </p>
              {refused !== null ? (
                <p role="alert" className="rounded-md border border-caution/40 bg-caution/5 px-3 py-2 text-dense text-anvil-800 dark:text-anvil-100" data-testid="review-verdict-refused">
                  {refused} Discard this review, then post it again as a comment.
                </p>
              ) : null}
            </>
          ) : (
            <>
              <MarkdownEditor id="review-summary" label="Review summary" value={summary} onChange={setSummary} placeholder="Leave a summary (optional)" onSubmit={() => { if (progress === null && guard.disabledReason === null && textAudience.blocked === null) submit() }} submitLabel="submit the review" />
              <AudienceWarnings warnings={warnings} />
              {textAudience.choice !== null ? (
                <div className="flex flex-wrap items-center gap-2 text-[12px] text-anvil-600 dark:text-anvil-400">
                  <span>Review text:</span> <AudienceChip home={home} state={textAudience} testId="review-audience-chip" />
                </div>
              ) : null}
              <fieldset className="space-y-1.5">
                <legend className="sr-only">Verdict</legend>
                {VERDICTS.filter((v) => !isAuthor || v.value === 'comment').map((v) => (
                  <label key={v.value} className="flex items-start gap-2 text-dense">
                    <input type="radio" name="verdict" value={v.value} checked={verdict === v.value} onChange={() => setVerdict(v.value)} className="mt-1 accent-forge-700" />
                    <span>
                      <span className="font-medium">{v.label}</span>
                      <span className="block text-[12px] text-anvil-500 dark:text-anvil-400">{v.help}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
              {isAuthor ? (
                <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="review-author-note">
                  You can&apos;t approve or request changes on your own pull request, so your review is a comment.
                </p>
              ) : refused !== null ? (
                <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border border-caution/40 bg-caution/5 px-3 py-2 text-dense text-anvil-800 dark:text-anvil-100" data-testid="review-verdict-refused">
                  <span className="min-w-0 flex-1">{refused}</span>
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="review-post-as-comment"
                    disabled={progress !== null}
                    onClick={() => {
                      setVerdict('comment')
                      setAsComment(true)
                    }}
                  >
                    {POST_AS_COMMENT}
                  </Button>
                </div>
              ) : !isMember && verdict !== 'comment' ? (
                <p className="text-[12px] text-anvil-500 dark:text-anvil-400">Only maintainers&apos; and writers&apos; verdicts count toward merging.</p>
              ) : null}
            </>
          )}
          {count > 0 ? (
            <ul className="max-h-40 space-y-1 overflow-auto border-t border-anvil-100 pt-2 text-[12px] dark:border-anvil-850" aria-label="Pending comments">
              {draft!.comments.map((c) => (
                <li key={c.localId} className={cn('flex items-baseline gap-2', c.landedId && 'text-verify-700 dark:text-verify-400')}>
                  <span className="shrink-0 font-mono">
                    {anchorLabel({ path: c.anchor.path, line: c.anchor.line ?? null, startLine: c.anchor.startLine ?? null, side: c.anchor.side ?? null, commitOid: c.anchor.commitOid ?? '' })}
                  </span>
                  <span className="truncate text-anvil-600 dark:text-anvil-300">{c.body.split('\n')[0]}</span>
                  {planned?.audience === 'specificPeople' ? (
                    <span className="shrink-0 text-anvil-500 dark:text-anvil-400">to specific people</span>
                  ) : c.audience === 'members' || membersOnly ? (
                    <span className="shrink-0 text-anvil-500 dark:text-anvil-400">members-only</span>
                  ) : null}
                  {c.landedId ? <span>landed</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
          {question !== null && !frozen ? (
            <div className="space-y-2 rounded-md border border-caution/40 bg-caution/5 px-3 py-2" data-testid="public-line-question">
              <p className="text-dense text-anvil-800 dark:text-anvil-100">{question}</p>
              <Field label="Public line (optional)" htmlFor="review-public-line">
                <Input id="review-public-line" value={publicLine} onChange={(e) => setPublicLine(e.target.value)} maxLength={500} />
              </Field>
              {lineQuotes ? (
                <p className="text-[12px] text-caution-700 dark:text-caution-400" role="alert" data-testid="public-line-quotes">
                  {QUOTE_CONFIRM} Take the quoted text out of the public line to submit.
                </p>
              ) : null}
            </div>
          ) : null}
          {summaryLine !== null ? (
            <p className="text-dense font-medium" data-testid="review-submit-summary">
              {summaryLine}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-anvil-100 pt-3 dark:border-anvil-850">
            <span className="flex flex-wrap items-center gap-2 text-[12px] text-anvil-600 dark:text-anvil-400" data-testid="review-documents">
              <span className="whitespace-nowrap">{plural(documents, 'document')}</span>
              {cost !== null ? <CostPreview cost={cost} /> : null}
            </span>
            <div className="ml-auto flex gap-2">
              {draft !== null ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={progress !== null}
                  onClick={() => {
                    update(null)
                    setError(null)
                    setOpen(false)
                  }}
                >
                  {frozen ? 'Discard the rest' : 'Discard'}
                </Button>
              ) : null}
              <Button size="sm" variant="primary" onClick={submit} loading={progress !== null} disabled={guard.disabledReason !== null || progress !== null || lineQuotes || verdictBlocked || (!frozen && textAudience.blocked !== null)} title={frozen ? undefined : (textAudience.blocked ?? undefined)}>
                {frozen || error ? 'Retry' : 'Submit review'}
              </Button>
            </div>
          </div>
          {progress !== null ? (
            <p className="text-[12px] text-anvil-600 dark:text-anvil-300" role="status" data-testid="review-progress">
              Submitting review · {progress.done} of {plural(progress.total, 'document')}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-dense text-danger-700 dark:text-danger-400" data-testid="review-error">
              {error}
            </p>
          ) : null}
          {lineError ? (
            <p role="alert" className="rounded-md border border-caution/40 bg-caution/5 px-3 py-2 text-dense text-anvil-800 dark:text-anvil-100" data-testid="review-line-error">
              {lineError}
            </p>
          ) : null}
        </section>
      ) : null}
      {quoteGate.dialog}
    </div>
  )
}
