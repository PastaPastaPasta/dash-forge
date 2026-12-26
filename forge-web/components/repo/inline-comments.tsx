'use client'

/**
 * Inline review comments on a PR diff (`ux-dx-spec.md` §5.7, review-parity R1–R4, R7, R15).
 *
 * - Clicking a line number opens a composer under it; shift-clicking another line of the same
 *   file and side makes it a range (`startLine..line`, the range tinted). The composer offers
 *   GitHub's two buttons: "Add single comment" (posts now) and "Start a review" / "Add review
 *   comment" (goes into the pending review, kept in this browser until it is submitted).
 * - Threads on the current head show under their last line with their replies; a resolved thread
 *   collapses to "resolved · Show". Members and the PR author resolve and unresolve (a
 *   `threadResolve` / `threadUnresolve` event naming the root).
 * - Authors edit and delete their own comments ("edited" marker).
 * - Pending comments of the viewer's review render in place, tagged "Pending".
 * - File-level threads are listed as "File comments"; threads on an older head, or on a line the
 *   diff no longer shows, collapse under "n comments on an older version".
 */

import { Ticked } from '@/components/ui/ticked'
import { longEditBlock } from '@/components/repo/long-body'
import { MakeOthersPublicButton, MakePublicButton, bundleable } from '@/components/repo/make-public'
import { EditedAfterPublicNote, MadePublicBy, PublicEditHint } from '@/components/repo/made-public'
import { Byline } from '@/components/repo/byline'
import { useMirrorTrust } from '@/hooks/use-mirror-trust'
import { trustedOrigin } from '@/lib/repo/provenance'
import { mirroredCommentText } from '@/lib/view/mirror-review-fold'
import { shownHunk } from '@/lib/view/diff-hunk'
import { DiffHunkLines } from '@/components/repo/diff-hunk-view'
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { CheckCircle2, EyeOff, FileDiff, MessageSquare, Pencil, Trash2 } from 'lucide-react'
import { Author } from '@/components/author'
import { banWords, reasonWords } from '@/components/repo/moderation'
import type { HiddenItems } from '@/lib/rules/moderation'

import { commentFirsts, postComment, type AnchorInput, type PostContext, type RepoRef } from '@/lib/repo'
import type { DraftComment } from '@/lib/repo'
import { plural, type CommentView } from '@/lib/view'
import { UnsentDrafts } from '@/lib/view/unsent-drafts'
import { anchorLabel, extendSelection, lineKey, placeThreads, rangeKeys, type InlineThread, type LineSelection } from '@/lib/view/inline-threads'
import { insertSuggestion, type SuggestionAnchor } from '@/lib/view/suggest-block'
import { useAuth } from '@/contexts/auth-context'
import { useSdk } from '@/hooks/use-sdk'
import { useWriteGuard } from '@/hooks/use-write-guard'
import { useIntent } from '@/hooks/use-intent'
import { useFirstWrite } from '@/hooks/use-first-write'
import { InlineCommentsContext, type InlineComments } from '@/components/repo/diff-view'
import { MarkdownView, type MarkdownLinks } from '@/components/markdown-view'
import { LongBodyNote } from '@/components/repo/long-body'
import { Button } from '@/components/ui/button'
import { MarkdownEditor } from '@/components/repo/markdown-editor'
import { BranchRunContext, BranchRunSlot, useCommitIdentityFields } from '@/components/repo/branch-commit-panel'
import { CostPreview } from '@/components/ui/cost-preview'
import { BodyCounter, PrivateComposeNote, SealedLimit, composeCost, composeTooLong } from '@/components/repo/private-compose'
import { EditedMarker } from '@/components/repo/issue-bits'
import { Oid } from '@/components/ui/oid'
import type { RepoHome } from '@/lib/view'
import type { Membership } from '@/lib/rules/v2'
import { AudienceChip, AudienceMark, AudienceWarnings, VisibleToMembers, MEMBERS_CARD, letterThreadOf, useAudienceWarnings, useComposerAudience, useQuoteGate, type LetterThreadContext } from '@/components/repo/audience'
import { publicTextOf, type ComposerAudience, type MembersTexts } from '@/lib/view/audience'
import { cn } from '@/lib/utils'

/** Who a diff composer may write for: the page, its members, and the PR (DESIGN §10). */
export interface InlineAudience {
  readonly home: RepoHome
  readonly members: readonly Membership[] | null
  /** The viewer may turn members-only content on. */
  readonly maintainer: boolean
  /** The PR's own audience. */
  readonly pr: ComposerAudience
  readonly author: string
  /** Members-only text the tab has opened in the repo: a public comment that repeats it asks first (product H8). */
  readonly membersTexts?: MembersTexts
}

const InlineAudienceOf = createContext<InlineAudience | null>(null)

/** What the page lets the threads do: resolve, edit and delete (it confirms and signs). */
export interface ThreadActions {
  /** The viewer may resolve and unresolve threads (a member or the PR author). */
  readonly canResolve: boolean
  readonly resolved: ReadonlySet<string>
  readonly onResolve: (rootId: string, resolve: boolean) => void
  /** The viewer's identity: their own comments get Edit and Delete. */
  readonly viewer: string | null
  readonly onEdit: (comment: CommentView, body: string) => void
  readonly onDelete: (comment: CommentView) => void
  /** Make the author's own members-only comment public (DESIGN §4.6); absent: not offered. */
  readonly onMakePublic?: (comment: CommentView) => void
  /** Someone else's members-only comment: "Make public…", a maintainer's bundle (DESIGN §4.6); absent: not offered. */
  readonly onMakeOthersPublic?: (comment: CommentView) => void
  /** What maintainers hid (RC2 MOD): those comments show collapsed, with Show. */
  readonly hidden?: HiddenItems
}

/**
 * Suggestions on the diff (review-parity R5, §4.5): which comments' suggestions this viewer can
 * apply, the batch they collected, and what was already applied (by commit trailers).
 */
export interface SuggestionActions {
  /** The viewer can move the PR branch (a writer of the source repo); else why not. */
  readonly canApply: boolean
  readonly why: string | null
  /** Apply can run now: the head is read, no other commit is running. */
  readonly ready: boolean
  /** The file lines a suggestion on `a` would replace (the head's text), or null when unknown. */
  readonly original: (a: SuggestionAnchor) => readonly string[] | null
  /** Read `path`'s head text (a composer on it: "Insert a suggestion", Preview). */
  readonly want: (path: string) => void
  /** Why the comment's suggestion cannot be applied on the head, or null when it can. */
  readonly unapplicable: (c: CommentView) => string | null
  /** Comment id → the commit that applied it. */
  readonly applied: ReadonlyMap<string, string>
  readonly batch: ReadonlySet<string>
  readonly onToggleBatch: (c: CommentView) => void
  /** Apply `c`'s suggestion in a commit authored by `who`. */
  readonly onApply: (c: CommentView, who: { name: string; email: string }) => void
}

/** The viewer's pending review, as the diff needs it. */
export interface PendingReview {
  /** The pending comments anchored to the current head: shown on their lines. */
  readonly comments: readonly DraftComment[]
  /** Pending comments anchored to another head: their line numbers name other lines now. */
  readonly elsewhere: readonly DraftComment[]
  /** Every pending comment. */
  readonly count: number
  /** The review's own members-only text, not posted yet: a public text beside it must not repeat it either. */
  readonly membersTexts: readonly string[]
  /** Frozen: a submit began (only retry or discard). */
  readonly frozen: boolean
  readonly onAdd: (anchor: AnchorInput, body: string, audience?: 'public' | 'members') => void
  readonly onEdit: (localId: string, body: string) => void
  readonly onRemove: (localId: string) => void
}

/** Whether the viewer is a member and the PR locked: a member's comment on a locked PR proves membership (RC1). */
const PostContextOf = createContext<PostContext | undefined>(undefined)

/** The diff composers' unsent text and open replies, kept above the diff (#560); see {@link UnsentDrafts}. */
const UnsentOf = createContext<UnsentDrafts | null>(null)
/** Stands in for a missing store (a thread shown outside the diff): it holds nothing anyone reads. */
const INERT_DRAFTS = new UnsentDrafts()

export function InlineCommentsProvider({
  repo,
  post,
  pullId,
  headOid,
  comments,
  changedPaths,
  onPosted,
  writeBlock = null,
  actions,
  pending,
  suggestions,
  onLinesKnown,
  audience = null,
  children,
}: {
  /** Who the diff's composers may write for (absent: their parents' audience, no chip). */
  audience?: InlineAudience | null
  repo: RepoRef
  /** The viewer's membership and the PR's lock, for the comments posted here. */
  post?: PostContext
  /** Why this browser cannot write here (a private repo it cannot write to), or null. */
  writeBlock?: string | null
  pullId: string
  headOid: string
  comments: readonly CommentView[]
  /** The paths the comparison changed: a thread on any other path is outdated. */
  changedPaths: ReadonlySet<string>
  /** A comment landed (its id): the page re-reads until it shows. */
  onPosted: (id?: string) => void
  actions?: ThreadActions
  /** The viewer's pending review; absent: no "Start a review". */
  pending?: PendingReview
  /** Apply and batch suggestions; absent: suggestions render as diffs only. */
  suggestions?: SuggestionActions
  /** Told which lines each loaded file's patch shows (`lineKey`s): re-anchoring a pending review uses it. */
  onLinesKnown?: (lines: ReadonlyMap<string, ReadonlySet<string>>) => void
  children: ReactNode
}): JSX.Element {
  // The page passes a fresh set each render: keep one per distinct list of paths.
  const pathsKey = [...changedPaths].sort().join('\n')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const paths = useMemo(() => changedPaths, [pathsKey])
  const [shownLines, setShownLines] = useState<ReadonlyMap<string, ReadonlySet<string>>>(new Map())
  const [selection, setSelection] = useState<LineSelection | null>(null)
  const [unsent] = useState(() => new UnsentDrafts())
  const signedIn = useAuth().identity !== null
  // The unsent line comment belongs to the open selection: another line (or none) drops it.
  const selectionKey = selection === null ? null : unsentKeyOf(pullId, selection)
  useEffect(() => {
    unsent.retain(LINE_DRAFTS, selectionKey)
  }, [unsent, selectionKey])

  // A path whose lines have ever been reported: its patch loaded, so a line missing from it
  // is really gone (outdated). An unreported path (collapsed, a placeholder, not paged in yet)
  // proves nothing either way.
  const [loadedPaths, setLoadedPaths] = useState<ReadonlyMap<string, ReadonlySet<string>>>(new Map())

  const placed = useMemo(
    () =>
      placeThreads(
        comments,
        headOid,
        (path, side, line) => {
          if (!paths.has(path)) return false
          const keys = loadedPaths.get(path)
          return keys === undefined || keys.has(lineKey(path, side, line))
        },
        (path) => paths.has(path),
      ),
    [comments, headOid, paths, loadedPaths],
  )
  const ranges = useMemo(() => rangeKeys(placed.current), [placed])
  useEffect(() => {
    onLinesKnown?.(loadedPaths)
  }, [onLinesKnown, loadedPaths])
  // Pending comments by the key of their last line.
  const pendingAt = useMemo(() => {
    const m = new Map<string, DraftComment[]>()
    for (const c of pending?.comments ?? []) {
      const a = c.anchor
      if (a.line === undefined || a.side === undefined) continue
      const key = lineKey(a.path, a.side, a.line)
      m.set(key, [...(m.get(key) ?? []), c])
    }
    return m
  }, [pending?.comments])
  // Paths with a current thread or a pending comment: their diffs are never held back behind "Load diff".
  const commentedPaths = useMemo(() => {
    const at = new Set<string>()
    for (const threads of placed.current.values()) for (const t of threads) at.add(t.root.anchor.path)
    for (const t of placed.fileLevel) at.add(t.root.anchor.path)
    for (const c of pending?.comments ?? []) at.add(c.anchor.path)
    return at
  }, [placed, pending?.comments])
  // Current threads whose line is not on screen right now: listed above the diff, never lost.
  const unshown = [...placed.current.entries()]
    .filter(([key]) => {
      const path = key.slice(key.indexOf(':', key.indexOf(':') + 1) + 1)
      return !(shownLines.get(path)?.has(key) ?? false)
    })
    .flatMap(([, threads]) => threads)

  const report = useCallback((path: string, keys: ReadonlySet<string> | null) => {
    const same = (a: ReadonlySet<string> | undefined, b: ReadonlySet<string>): boolean => a !== undefined && a.size === b.size && [...b].every((k) => a.has(k))
    setShownLines((prev) => {
      if (keys === null) {
        if (!prev.has(path)) return prev
        const next = new Map(prev)
        next.delete(path)
        return next
      }
      return same(prev.get(path), keys) ? prev : new Map(prev).set(path, keys)
    })
    if (keys !== null && keys.size > 0) {
      setLoadedPaths((prev) => {
        const merged = new Set([...(prev.get(path) ?? []), ...keys])
        return same(prev.get(path), merged) ? prev : new Map(prev).set(path, merged)
      })
    }
  }, [])

  const threadProps = { repo, pullId, onPosted, writeBlock, ...(actions ? { actions } : {}), ...(suggestions ? { suggestions } : {}) }
  const value = useMemo<InlineComments>(
    () => ({
      canComment: writeBlock === null,
      offer: writeBlock === null && signedIn,
      start: (path, side, line, extend = false) => {
        if (writeBlock !== null) return
        const next = extendSelection(selection, path, side, line, extend)
        // A selection that grows keeps what was typed.
        if (extend && selection !== null) unsent.move(unsentKeyOf(pullId, selection), unsentKeyOf(pullId, next))
        setSelection(next)
      },
      mark: (path, side, line) => {
        if (selection !== null && selection.path === path && selection.side === side && line >= selection.startLine && line <= selection.line) return 'selected'
        return ranges.has(lineKey(path, side, line)) ? 'range' : null
      },
      report,
      commented: (path) => commentedPaths.has(path) || (selection !== null && selection.path === path),
      render: (path, side, line) => {
        const key = lineKey(path, side, line)
        const threads = placed.current.get(key) ?? []
        const drafts = pendingAt.get(key) ?? []
        const open = selection !== null && lineKey(selection.path, selection.side, selection.line) === key
        if (threads.length === 0 && drafts.length === 0 && !open) return null
        const range = selection !== null && selection.startLine !== selection.line ? `lines ${selection.startLine}–${selection.line}` : `line ${line}`
        return (
          <div key={key} className="space-y-2" data-testid="inline-thread">
            {threads.map((t) => (
              <Thread key={t.root.id} thread={t} {...threadProps} />
            ))}
            {drafts.map((d) => (
              <PendingComment key={d.localId} draft={d} pending={pending} suggestions={suggestions} head={headOid} />
            ))}
            {open && selection !== null ? (
              <Composer
                repo={repo}
                pullId={pullId}
                unsent={{ store: unsent, key: unsentKeyOf(pullId, selection) }}
                anchor={{ path, line: selection.line, ...(selection.startLine !== selection.line ? { startLine: selection.startLine } : {}), side, commitOid: headOid }}
                label={`Your comment on ${path} ${range} (${side === 1 ? 'new' : 'old'})`}
                pending={pending}
                suggestions={suggestions}
                onDone={(id) => {
                  setSelection(null)
                  onPosted(id)
                }}
                onCancel={() => setSelection(null)}
              />
            ) : null}
          </div>
        )
      },
    }),
    // threadProps is rebuilt from the listed values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [placed, selection, ranges, pendingAt, pending, repo, pullId, headOid, onPosted, report, writeBlock, signedIn, actions, suggestions, unsent, commentedPaths],
  )

  return (
    <InlineAudienceOf.Provider value={audience}>
    <PostContextOf.Provider value={post}>
    <UnsentOf.Provider value={unsent}>
    <InlineCommentsContext.Provider value={value}>
      {placed.fileLevel.length > 0 ? (
        <details open className="mb-3 rounded-lg border border-anvil-200 dark:border-anvil-800" data-testid="file-comments">
          <summary className="flex cursor-pointer items-center px-3 py-2 text-dense text-anvil-700 coarse:min-h-11 dark:text-anvil-300">
            <MessageSquare className="mr-1.5 inline h-3.5 w-3.5 text-anvil-500 dark:text-anvil-400" aria-hidden />
            File comments ({placed.fileLevel.length})
          </summary>
          <div className="space-y-2 border-t border-anvil-200 px-3 py-2 dark:border-anvil-800">
            {placed.fileLevel.map((t) => (
              <AnchoredThread key={t.root.id} thread={t} {...threadProps} />
            ))}
          </div>
        </details>
      ) : null}
      {unshown.length > 0 ? (
        <details className="mb-3 rounded-lg border border-anvil-200 dark:border-anvil-800" data-testid="unshown-comments">
          <summary className="flex cursor-pointer items-center px-3 py-2 text-dense text-anvil-700 coarse:min-h-11 dark:text-anvil-300">
            <MessageSquare className="mr-1.5 inline h-3.5 w-3.5 text-anvil-500 dark:text-anvil-400" aria-hidden />
            {plural(unshown.length, 'comment thread')} on lines not shown below
          </summary>
          <div className="space-y-2 border-t border-anvil-200 px-3 py-2 dark:border-anvil-800">
            {unshown.map((t) => (
              <AnchoredThread key={t.root.id} thread={t} {...threadProps} />
            ))}
          </div>
        </details>
      ) : null}
      {pending !== undefined && pending.elsewhere.length > 0 ? (
        <details open className="mb-3 rounded-lg border border-caution/40 dark:border-caution/40" data-testid="pending-elsewhere">
          <summary className="flex cursor-pointer items-center px-3 py-2 text-dense text-anvil-700 coarse:min-h-11 dark:text-anvil-300">
            <MessageSquare className="mr-1.5 inline h-3.5 w-3.5 text-anvil-500 dark:text-anvil-400" aria-hidden />
            {plural(pending.elsewhere.length, 'pending comment')} on an older version
          </summary>
          <div className="space-y-2 border-t border-anvil-200 px-3 py-2 dark:border-anvil-800">
            {pending.elsewhere.map((d) => (
              <div key={d.localId}>
                <p className="mb-1 font-mono text-[12px] text-anvil-600 dark:text-anvil-400">
                  {anchorLabel({ path: d.anchor.path, line: d.anchor.line ?? null, startLine: d.anchor.startLine ?? null, side: d.anchor.side ?? null, commitOid: d.anchor.commitOid ?? '' })}
                  {d.anchor.commitOid ? (
                    <>
                      {' '}
                      on <Oid value={d.anchor.commitOid} chars={7} copyable={false} />
                    </>
                  ) : null}
                </p>
                <PendingComment draft={d} pending={pending} suggestions={suggestions} />
              </div>
            ))}
          </div>
        </details>
      ) : null}
      {placed.outdatedCount > 0 ? (
        <details className="mb-3 rounded-lg border border-anvil-200 dark:border-anvil-800" data-testid="outdated-comments">
          <summary className="flex cursor-pointer items-center px-3 py-2 text-dense text-anvil-700 coarse:min-h-11 dark:text-anvil-300">
            <MessageSquare className="mr-1.5 inline h-3.5 w-3.5 text-anvil-500 dark:text-anvil-400" aria-hidden />
            {plural(placed.outdatedCount, 'comment')} on an older version
          </summary>
          <div className="space-y-2 border-t border-anvil-200 px-3 py-2 dark:border-anvil-800">
            {placed.outdated.map((t) => (
              <AnchoredThread key={t.root.id} thread={t} {...threadProps} />
            ))}
          </div>
        </details>
      ) : null}
      {value.offer ? (
        <p className="mb-2 hidden text-[12px] text-anvil-600 coarse:block dark:text-anvil-400" data-testid="inline-tap-hint">
          Tap a line number to comment on that line.
        </p>
      ) : null}
      {children}
    </InlineCommentsContext.Provider>
    </UnsentOf.Provider>
    </PostContextOf.Provider>
    </InlineAudienceOf.Provider>
  )
}

interface ThreadProps {
  repo: RepoRef
  pullId: string
  onPosted: (id?: string) => void
  writeBlock: string | null
  actions?: ThreadActions
  suggestions?: SuggestionActions
}

/**
 * A thread shown away from its line, headed by where it points, and (a mirrored thread, QW2-010)
 * by its source's diff hunk: the line it was left on is not in the current diff.
 */
function AnchoredThread({ thread, ...rest }: ThreadProps & { thread: InlineThread }): JSX.Element {
  const a = thread.root.anchor
  const hunk = shownHunk(thread.root, useMirrorTrust(rest.repo))
  return (
    <div>
      <p className="mb-1 font-mono text-[12px] text-anvil-600 dark:text-anvil-400">
        {anchorLabel(a)}
        {a.commitOid ? (
          <>
            {' '}
            on <Oid value={a.commitOid} chars={7} copyable={false} />
          </>
        ) : null}
      </p>
      {hunk !== null ? (
        <div className="mb-1 overflow-hidden rounded-md border border-anvil-200 dark:border-anvil-800" data-testid="outdated-hunk">
          <DiffHunkLines hunk={hunk} anchor={a} />
        </div>
      ) : null}
      <Thread thread={thread} {...rest} />
    </div>
  )
}

function Thread({ thread, repo, pullId, onPosted, writeBlock, actions, suggestions }: ThreadProps & { thread: InlineThread }): JSX.Element {
  // An open reply lives in the provider, so it survives the diff being rebuilt (Split/Unified,
  // phone width), and a post that finishes after that closes the live one.
  const drafts = useContext(UnsentOf)
  const replyKey = `reply|${pullId}|${thread.root.id}`
  useUnsentVersion(drafts)
  const [localReplying, setLocalReplying] = useState(false)
  const replying = drafts !== null ? drafts.isOpen(replyKey) : localReplying
  const setReplying = (on: boolean): void => (drafts !== null ? drafts.setOpen(replyKey, on) : setLocalReplying(on))
  const resolved = actions?.resolved.has(thread.root.id) ?? false
  const [expanded, setExpanded] = useState(false)
  // A thread holding a suggestion's run stays open: its steps (maybe a storage question) show here.
  const runAt = useContext(BranchRunContext).at
  const running = runAt !== null && [thread.root, ...thread.replies].some((c) => runAt === `comment:${c.id}`)
  if (resolved && !expanded && !running) {
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-md border border-anvil-200 bg-white px-3 py-1.5 text-[12px] text-anvil-600 dark:border-anvil-750 dark:bg-anvil-950 dark:text-anvil-400" data-testid="thread-collapsed" data-root={thread.root.id}>
        <CheckCircle2 className="h-3.5 w-3.5 text-verify-700 dark:text-verify-400" aria-hidden />
        <span>Resolved conversation ({plural(1 + thread.replies.length, 'comment')})</span>
        <Button size="sm" variant="ghost" onClick={() => setExpanded(true)}>
          Show
        </Button>
      </div>
    )
  }
  return (
    <div className="rounded-md border border-anvil-200 bg-white dark:border-anvil-750 dark:bg-anvil-950" data-testid="thread" data-root={thread.root.id} data-resolved={resolved ? 'true' : 'false'}>
      {[thread.root, ...thread.replies].map((c) => (
        <CommentBlock key={c.id} repo={repo} comment={c} actions={actions} writeBlock={writeBlock} {...(suggestions ? { suggestions } : {})} />
      ))}
      <div className="flex flex-wrap items-center gap-2 px-3 py-1.5">
        {replying ? (
          <div className="w-full">
            <Composer
              repo={repo}
              pullId={pullId}
              replyTo={thread.root.id}
              parent={[thread.root, ...thread.replies].some((c) => c.audience === 'members') ? 'members' : 'public'}
              letters={letterThreadOf([thread.root])}
              label="Reply"
              {...(drafts !== null ? { unsent: { store: drafts, key: replyKey } } : {})}
              onDone={(id) => {
                setReplying(false)
                onPosted(id)
              }}
              onCancel={() => setReplying(false)}
            />
          </div>
        ) : writeBlock !== null ? (
          <PrivateComposeNote reason={writeBlock} />
        ) : thread.root.replyTo !== null ? (
          // The thread's root comment was deleted: a reply must name a live root (RC1 R-14).
          <span className="text-[12px] text-anvil-500 dark:text-anvil-400">The first comment of this thread was deleted; replies are closed.</span>
        ) : (
          <Button size="sm" variant="ghost" onClick={() => setReplying(true)}>
            Reply
          </Button>
        )}
        {actions?.canResolve && !replying ? (
          <Button size="sm" variant="outline" onClick={() => actions.onResolve(thread.root.id, !resolved)} title="≈ 0.0005 DASH (one event)">
            {resolved ? 'Unresolve conversation' : 'Resolve conversation'}
          </Button>
        ) : null}
        {resolved ? (
          <Button size="sm" variant="ghost" onClick={() => setExpanded(false)}>
            Hide
          </Button>
        ) : null}
      </div>
    </div>
  )
}

/** One comment of a thread, with its author's Edit and Delete. */
function CommentBlock({
  repo,
  comment: c,
  actions,
  writeBlock,
  suggestions,
}: {
  repo: RepoRef
  comment: CommentView
  actions?: ThreadActions
  writeBlock: string | null
  suggestions?: SuggestionActions
}): JSX.Element {
  const [editing, setEditing] = useState<string | null>(null)
  const [shown, setShown] = useState(false)
  // An imported line comment from a trusted mirror shows its original author and date (FG-6).
  const origin = trustedOrigin(c.origin, c.author, useMirrorTrust(repo))
  const own = actions !== undefined && actions.viewer !== null && actions.viewer === c.author && writeBlock === null
  const saveEdit = (text: string): void => {
    if (actions === undefined || text.trim() === '' || text === c.body) return
    actions.onEdit(c, text)
    setEditing(null)
  }
  const hidden = actions?.hidden?.items[c.id]
  if (hidden !== undefined && !shown) {
    return (
      <div className="flex flex-wrap items-center gap-2 border-b border-anvil-100 px-3 py-1.5 text-[12px] text-anvil-500 last:border-b-0 dark:border-anvil-850 dark:text-anvil-400" data-testid="thread-comment-hidden" data-id={c.id}>
        <EyeOff className="h-3 w-3" aria-hidden />
        <span>
          {hidden.via === 'ban' ? 'Hidden: banned by a maintainer,' : hidden.via === 'review' ? 'In a hidden review: hidden by' : 'Hidden by'}{' '}
          <Author identityId={hidden.by} link={false} className="align-middle" />
          {hidden.via === 'ban' ? banWords(hidden) : reasonWords(hidden.reason)}
        </span>
        <button type="button" onClick={() => setShown(true)} className="ml-auto font-medium text-forge-700 hover:underline dark:text-forge-400">
          Show
        </button>
      </div>
    )
  }
  return (
    <div className={cn('border-b border-anvil-100 px-3 py-2 last:border-b-0 dark:border-anvil-850', c.audience !== undefined && MEMBERS_CARD)} data-testid="thread-comment" data-id={c.id} data-audience={c.audience ?? 'public'}>
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-anvil-600 dark:text-anvil-400">
        <Byline author={c.author} createdAt={c.createdAt} origin={origin} link={false} />
        <EditedMarker createdAt={c.createdAt} updatedAt={c.updatedAt} />
        <AudienceMark audience={c.audience} letter={c.letter} writtenWhilePrivate={c.writtenWhilePrivate} />
        <MadePublicBy marks={c} />
        {!own && bundleable(c.audience) && actions?.onMakeOthersPublic !== undefined && actions.viewer !== null ? (
          <span className="ml-auto">
            <MakeOthersPublicButton onClick={() => actions.onMakeOthersPublic?.(c)} />
          </span>
        ) : null}
        {own && editing === null ? (
          <span className="ml-auto flex items-center gap-2">
            {(c.audience === 'members' || c.audience === 'specificPeople') && actions.onMakePublic ? (
              // A long comment whose rest could not be read is not made public: the rest would be lost.
              <MakePublicButton onClick={() => actions.onMakePublic?.(c)} disabled={longEditBlock(c.long) !== null} title={longEditBlock(c.long) ?? undefined} />
            ) : null}
            <button type="button" onClick={() => setEditing(c.body)} className="inline-flex items-center gap-1 hover:text-forge-700 dark:hover:text-forge-400" aria-label="Edit comment">
              <Pencil className="h-3 w-3" aria-hidden /> Edit
            </button>
            <button type="button" onClick={() => actions.onDelete(c)} className="inline-flex items-center gap-1 hover:text-danger-700 dark:hover:text-danger-400" aria-label="Delete comment">
              <Trash2 className="h-3 w-3" aria-hidden /> Delete
            </button>
          </span>
        ) : null}
      </div>
      {editing !== null && actions ? (
        <div className="mt-1 space-y-2">
          <MarkdownEditor id={`edit-line-comment-${c.id}`} label="Edit comment" value={editing} onChange={setEditing} autoFocus hint={null} onSubmit={() => saveEdit(editing)} submitLabel="save" onCancel={() => setEditing(null)} changed={editing !== c.body} />
          <PublicEditHint marks={c} />
          <div className="flex gap-2">
            <Button size="sm" variant="primary" disabled={editing.trim() === '' || editing === c.body} onClick={() => saveEdit(editing)}>
              Save
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-1">
          <EditedAfterPublicNote marks={c} kind="comment" />
          {/* A trusted mirror's comment without the provenance quote and file line the import repeats on each one (QW4-029). */}
          <SuggestedBody comment={c} suggestions={suggestions} source={origin !== null ? mirroredCommentText(c.body, c.anchor).text : c.body} />
        </div>
      )}
    </div>
  )
}

/**
 * How a body's ```suggestion blocks render: as diffs of the lines they replace on `anchor` (null
 * when the body has none). Stable while those lines are, so the body is not re-rendered for them.
 */
function useSuggestionContext(body: string, anchor: SuggestionAnchor | null, suggestions: SuggestionActions | undefined): { original: readonly string[] | null } | null {
  const has = body.includes('```suggestion') || body.includes('~~~suggestion')
  const lines = has && suggestions !== undefined && anchor !== null ? suggestions.original(anchor) : null
  const key = lines === null ? null : lines.join('\n')
  return useMemo(() => (has ? { original: key === null ? null : key.split('\n') } : null), [has, key])
}

/**
 * A comment body: its ```suggestion blocks as diffs, with Apply / Add to batch / "Applied in" —
 * on Files changed and, as on GitHub, in Conversation (QW4-026). `source` is the text shown (the
 * body by default), `links` and `imported` as {@link MarkdownView}'s.
 */
export function SuggestedBody({
  comment: c,
  suggestions,
  source = c.body,
  links = null,
  imported = null,
}: {
  comment: CommentView
  suggestions?: SuggestionActions | undefined
  source?: string
  links?: MarkdownLinks | null
  imported?: string | null
}): JSX.Element {
  const ctx = useSuggestionContext(source, c.anchor, suggestions)
  const body = (
    <>
      <MarkdownView source={source} suggestion={ctx} links={links} imported={imported} />
      <LongBodyNote long={c.long} />
    </>
  )
  if (ctx === null || !suggestions) return body
  const applied = suggestions.applied.get(c.id)
  const refused = suggestions.unapplicable(c)
  const inBatch = suggestions.batch.has(c.id)
  return (
    <>
      {body}
      <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px]" data-testid="suggestion-actions" data-comment={c.id}>
        {applied ? (
          <span className="inline-flex items-center gap-1 text-verify-700 dark:text-verify-400" data-testid="suggestion-applied">
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden /> Applied in <Oid value={applied} chars={7} copyable={false} />
          </span>
        ) : refused !== null ? (
          <span className="text-anvil-500 dark:text-anvil-400">{refused}</span>
        ) : suggestions.canApply ? (
          <ApplySuggestion comment={c} suggestions={suggestions} inBatch={inBatch} />
        ) : (
          <span className="text-anvil-500 dark:text-anvil-400" title={suggestions.why ?? undefined}>
            <Ticked text={suggestions.why ?? ''} />
          </span>
        )}
        <BranchRunSlot at={`comment:${c.id}`} />
      </div>
    </>
  )
}

/**
 * Apply / Add to batch for one comment's suggestion. With no commit name and email saved, the
 * first Apply opens the fields below it (the batch bar shows them from the start); the next Apply
 * saves them and commits.
 */
function ApplySuggestion({ comment: c, suggestions, inBatch }: { comment: CommentView; suggestions: SuggestionActions; inBatch: boolean }): JSX.Element {
  const identity = useCommitIdentityFields({ untilTried: true })
  return (
    <>
      <Button
        size="sm"
        variant="primary"
        onClick={() => {
          const who = identity.take()
          if (who === null) return
          identity.keep(who)
          suggestions.onApply(c, who)
        }}
        disabled={!suggestions.ready}
      >
        Apply suggestion
      </Button>
      <Button size="sm" variant="outline" aria-pressed={inBatch} onClick={() => suggestions.onToggleBatch(c)}>
        {inBatch ? 'Remove from batch' : 'Add to batch'}
      </Button>
      {identity.fields}
    </>
  )
}

/** A comment of the viewer's pending review, shown in place (a suggestion as the diff it will be). */
function PendingComment({
  draft,
  pending,
  suggestions,
  head,
}: {
  draft: DraftComment
  pending: PendingReview | undefined
  suggestions?: SuggestionActions | undefined
  /** The head it is shown on, for a comment on its lines: a draft's anchor omits its own head. */
  head?: string
}): JSX.Element {
  const [editing, setEditing] = useState<string | null>(null)
  const anchor = useMemo(() => ({ ...draft.anchor, commitOid: draft.anchor.commitOid ?? head }), [draft.anchor, head])
  // A public pending comment is public text once the review is submitted: an edit that repeats
  // members-only text asks first (product H8).
  const who = useContext(InlineAudienceOf)
  const quoteGate = useQuoteGate()

  const ctx = useSuggestionContext(draft.body, anchor, suggestions)
  const saveEdit = (text: string): void => {
    if (pending === undefined || text.trim() === '') return
    const save = (): void => {
      pending.onEdit(draft.localId, text)
      setEditing(null)
    }
    quoteGate.check(publicTextOf(text, draft.audience, who?.pr), who?.membersTexts ?? [], save, { before: draft.body, extra: pending.membersTexts })
  }
  return (
    <div className="rounded-md border border-dashed border-caution/60 bg-caution/5 px-3 py-2" data-testid="pending-comment" data-local={draft.localId}>
      <div className="flex items-center gap-2 text-[12px] text-anvil-600 dark:text-anvil-400">
        <span className="rounded-full bg-caution/20 px-2 py-0.5 text-[11px] font-medium text-caution-800 dark:text-caution-300">Pending</span>
        {draft.audience === 'members' ? <VisibleToMembers /> : null}
        {draft.anchor.startLine !== undefined ? <span className="font-mono">lines {draft.anchor.startLine}–{draft.anchor.line}</span> : null}
        {pending && !pending.frozen && editing === null ? (
          <span className="ml-auto flex items-center gap-2">
            <button type="button" onClick={() => setEditing(draft.body)} className="inline-flex items-center gap-1 hover:text-forge-700 dark:hover:text-forge-400" aria-label="Edit pending comment">
              <Pencil className="h-3 w-3" aria-hidden /> Edit
            </button>
            <button type="button" onClick={() => pending.onRemove(draft.localId)} className="inline-flex items-center gap-1 hover:text-danger-700 dark:hover:text-danger-400" aria-label="Delete pending comment">
              <Trash2 className="h-3 w-3" aria-hidden /> Delete
            </button>
          </span>
        ) : null}
      </div>
      {editing !== null && pending ? (
        <div className="mt-1 space-y-2">
          <MarkdownEditor id={`edit-pending-${draft.localId}`} label="Edit pending comment" value={editing} onChange={setEditing} autoFocus hint={null} suggestion={ctx} onSubmit={() => saveEdit(editing)} submitLabel="save" onCancel={() => setEditing(null)} changed={editing !== draft.body} />
          <div className="flex gap-2">
            <Button size="sm" variant="primary" disabled={editing.trim() === ''} onClick={() => saveEdit(editing)}>
              Save
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-1">
          <MarkdownView source={draft.body} suggestion={ctx} />
        </div>
      )}
      {quoteGate.dialog}
    </div>
  )
}

const LINE_DRAFTS = 'line|'

/** Which composer an unsent text belongs to: the PR and the selected lines. */
function unsentKeyOf(pullId: string, sel: LineSelection): string {
  return `${LINE_DRAFTS}${pullId}|${lineKey(sel.path, sel.side, sel.line)}|${sel.startLine}`
}

/** Re-render when `store` changes (a composer rebuilt mid-post hears how the post ended). */
function useUnsentVersion(store: UnsentDrafts | null): void {
  const s = store ?? INERT_DRAFTS
  useSyncExternalStore(s.subscribe, s.version, s.version)
}

function Composer({
  repo,
  pullId,
  anchor,
  replyTo,
  parent,
  letters,
  label,
  pending,
  suggestions,
  unsent,
  onDone,
  onCancel,
}: {
  repo: RepoRef
  pullId: string
  /** Keeps the text (and tab) across a remount of the diff (a line comment or a reply). */
  unsent?: { store: UnsentDrafts; key: string }
  anchor?: AnchorInput
  replyTo?: string
  /** The thread's audience (a reply): a members-only thread's reply is members-only. Absent: the PR's. */
  parent?: ComposerAudience
  /** A reply in a thread of messages to specific people: its people, re-listed (DESIGN D26). */
  letters?: LetterThreadContext
  label: string
  /** The pending review (a line comment only): offers "Start a review" / "Add review comment". */
  pending?: PendingReview | undefined
  /** A line comment on the new side: "Insert a suggestion" and a Preview showing it as a diff. */
  suggestions?: SuggestionActions | undefined
  onDone: (id?: string) => void
  onCancel: () => void
}): JSX.Element {
  const { sdk, ready } = useSdk()
  const { identity, signer } = useAuth()
  const guard = useWriteGuard()
  const draft = useIntent()
  const post = useContext(PostContextOf)
  useUnsentVersion(unsent?.store ?? null)
  const [restoredTab] = useState(() => unsent?.store.read(unsent.key)?.tab ?? 'write')
  const [localBody, setLocalBody] = useState('')
  const body = unsent !== undefined ? unsent.store.read(unsent.key)?.body ?? '' : localBody
  const setBody = (next: string): void => (unsent !== undefined ? unsent.store.write(unsent.key, { body: next }) : setLocalBody(next))
  // Who it is for (DESIGN §10): the thread's or the PR's audience, or Members when picked.
  const who = useContext(InlineAudienceOf)
  const audience = useComposerAudience(who?.home ?? null, {
    parent: parent ?? who?.pr ?? 'public',
    members: who?.members ?? null,
    maintainer: who?.maintainer ?? false,
    ...(letters !== undefined ? { thread: letters } : {}),
  })
  const warnings = useAudienceWarnings(audience, body, who === null ? null : { author: who.author, kind: 'pull' })
  // A public comment or reply that repeats members-only text asks first (product H8).
  const quoteGate = useQuoteGate()
  const publicText = (): string | null => publicTextOf(body, audience.audience)
  // With a store, whether a post is in flight (and how one ended) outlives this composer: a
  // rebuilt one starts disabled, not empty-handed, and cannot post the same text twice.
  const [localPosting, setLocalPosting] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const posting = unsent !== undefined ? unsent.store.isSending(unsent.key) : localPosting
  const error = unsent !== undefined ? unsent.store.error(unsent.key) ?? null : localError
  const setPosting = (on: boolean): void => (unsent !== undefined ? unsent.store.setSending(unsent.key, on) : setLocalPosting(on))
  const setError = (message: string | null): void => (unsent !== undefined ? unsent.store.setError(unsent.key, message) : setLocalError(message))
  // Which subtrees this comment would create, read once the viewer starts typing, so the price
  // shown before "Add comment" is as tight as the conversation composer's (L-38, D-011). A reply
  // may be its root's first, which opens the `reply` subtree: keep the calibrated thread
  // surcharge in for it (ECON-05), so the preview stays an upper bound.
  const read = useFirstWrite(
    () => commentFirsts(sdk!, repo, pullId, identity!),
    [pullId, identity ?? ''],
    body !== '' && ready && sdk !== null && identity !== null,
  )
  const first = replyTo ? { ...read, target: true } : read
  const cost = composeCost(
    repo,
    'comment',
    {
      body: body.trim(),
      ...(anchor ? { path: anchor.path } : {}),
    },
    first,
    audience.audience,
    audience.preview?.recipients?.length,
  )
  const tooLong = composeTooLong(repo, 'comment', { body: body.trim(), ...(anchor ? { path: anchor.path } : {}) })
  const submit = (): void => {
    if (posting || body.trim() === '' || tooLong || audience.blocked !== null || !guard.check(cost, 'collab') || !sdk || !signer) return
    quoteGate.check(publicText(), who?.membersTexts ?? [], () => void send(), { extra: pending?.membersTexts })
  }
  const send = async (): Promise<void> => {
    if (posting || !sdk || !signer) return
    setPosting(true)
    setError(null)
    try {
      const r = await postComment(sdk, signer, repo, {
        targetId: pullId,
        body: body.trim(),
        ...(anchor ? { anchor } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(post ? { post } : {}),
        // The chosen audience, checked against the thread's; with no chip, the thread's own.
        ...(audience.choice !== null ? { audience: audience.audience } : {}),
        ...(audience.audience === 'specificPeople' ? { letter: audience.letter } : {}),
        intent: draft.intent,
      })
      draft.renew()
      setBody('')
      onDone(r.documentId)
    } catch (e) {
      setError(guard.failed(e))
    } finally {
      setPosting(false)
    }
  }
  // GitHub's "Insert a suggestion" (review-parity R5): on the new side only, pre-filled with the
  // lines the comment is on (the head's text; the button waits for it).
  const id = useId()
  const field = useRef<HTMLTextAreaElement>(null)
  const suggestAt = anchor !== undefined && anchor.side === 1 && suggestions !== undefined ? anchor : null
  const want = suggestions?.want
  const path = suggestAt?.path ?? null
  useEffect(() => {
    if (path !== null) want?.(path)
  }, [path, want])
  const lines = suggestAt !== null ? suggestions?.original(suggestAt) ?? null : null
  // The preview's context, stable while the lines are (the preview re-renders only then).
  const suggesting = suggestAt !== null
  const linesKey = lines === null ? null : lines.join('\n')
  const preview = useMemo(() => (suggesting ? { original: linesKey === null ? null : linesKey.split('\n') } : null), [suggesting, linesKey])
  const insert = (): void => {
    if (lines === null) return
    const el = field.current
    const start = el?.selectionStart ?? body.length
    const end = el?.selectionEnd ?? body.length
    const out = insertSuggestion(body, start, end, lines)
    setBody(out.body)
    requestAnimationFrame(() => {
      const t = field.current
      if (t === null) return
      t.focus()
      t.setSelectionRange(out.caret, out.caret)
    })
  }
  const reviewing = pending !== undefined && anchor !== undefined && !pending.frozen
  // A review comment goes to whom its review goes (the drawer's choice): it can't be sent to people on its own.
  const toPeople = audience.audience === 'specificPeople'
  const addToReview = (): void => {
    if (!reviewing || body.trim() === '' || anchor === undefined || toPeople) return
    quoteGate.check(publicText(), who?.membersTexts ?? [], () => {
      pending.onAdd(anchor, body, audience.choice !== null && audience.audience !== 'specificPeople' ? audience.audience : undefined)
      setBody('')
      onDone()
    }, { extra: pending.membersTexts })
  }
  return (
    <div className="space-y-2 font-sans">
      <MarkdownEditor
        id={`${id}-body`}
        label={label}
        value={body}
        onChange={setBody}
        placeholder="Leave a comment"
        autoFocus
        textareaRef={field}
        suggestion={preview}
        initialTab={restoredTab}
        {...(unsent !== undefined ? { onTabChange: (tab: 'write' | 'preview') => unsent.store.write(unsent.key, { tab }) } : {})}
        hint={null}
        submitLabel={reviewing ? 'add to the review' : 'comment'}
        onSubmit={() => {
          // What the main button would do, and only when it is enabled.
          if (posting || tooLong || body.trim() === '') return
          if (reviewing) addToReview()
          else submit()
        }}
        tools={
          suggestAt !== null ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={insert}
              disabled={lines === null}
              title={lines === null ? 'Reading the lines…' : 'The selected lines, to edit into the change you suggest'}
            >
              <FileDiff className="h-3.5 w-3.5" aria-hidden /> Insert a suggestion
            </Button>
          ) : null
        }
      />
      <SealedLimit repo={repo} kind="comment" text={body.trim() + (anchor?.path ?? '')} />
      <BodyCounter repo={repo} text={body.trim()} field="comment" />
      <AudienceWarnings warnings={warnings} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <CostPreview cost={cost} />
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {who !== null ? <AudienceChip home={who.home} state={audience} testId="inline-audience-chip" /> : null}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              unsent?.store.clear(unsent.key)
              onCancel()
            }}
            disabled={posting}
          >
            Cancel
          </Button>
          <span className="flex flex-wrap items-center justify-end gap-2">
            <Button
              size="sm"
              variant={reviewing ? 'outline' : 'primary'}
              onClick={submit}
              loading={posting}
              disabled={body.trim() === '' || tooLong || guard.disabledReason !== null || audience.blocked !== null}
              title={audience.blocked ?? undefined}
            >
              {replyTo ? 'Reply' : reviewing ? 'Add single comment' : 'Add comment'}
            </Button>
            {reviewing ? (
              <Button
                size="sm"
                variant="primary"
                onClick={addToReview}
                disabled={body.trim() === '' || tooLong || posting || toPeople}
                title={toPeople ? 'A review comment goes to whoever the review goes to: choose that when you submit the review.' : undefined}
              >
                {pending.count === 0 ? 'Start a review' : 'Add review comment'}
              </Button>
            ) : null}
          </span>
        </div>
      </div>
      {reviewing && pending.count === 0 ? <p className="text-[11px] text-anvil-500 dark:text-anvil-400">A review keeps your comments unpublished until you submit them together.</p> : null}
      {error ? (
        <p role="alert" className="text-dense text-danger-700 dark:text-danger-400">
          {error}
        </p>
      ) : null}
      {quoteGate.dialog}
    </div>
  )
}
