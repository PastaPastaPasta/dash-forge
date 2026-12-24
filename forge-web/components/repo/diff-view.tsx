'use client'

/**
 * DiffView — a change set rendered as reviewable patches, shared by the commit, PR and compare views.
 *
 * A file list with per-file +/- counts, then one collapsible patch per file. Everything is
 * bounded so a huge change cannot freeze the tab: patches load {@link FILE_PAGE} files at a
 * time (a "show more" button loads the next page), each file renders {@link LINE_PAGE} rows
 * before offering the rest, and binary, oversized, submodule and unreadable files get a
 * placeholder saying why rather than a diff. Callers key this component by the comparison so
 * a new one starts from a clean slate.
 *
 * The header's +/- totals cover the whole change or are not shown (L-25): up to
 * {@link AUTO_COUNT} files are counted as soon as the view opens, a bigger change on request.
 * A renamed file is one row, old path → new path (L-24). "⋯ N unchanged lines" expands (L-69).
 * Hide whitespace is kept in the URL as `?w=1` (L-71), falling back to the reader's preference.
 *
 * As on GitHub, a file with more than {@link LARGE_DIFF} changed lines, and a lock file or generated
 * output (`isGeneratedPath`), shows its header and counts with a "Load diff" button instead of its
 * lines, unless it has inline comments. Picking it in the file list, or a `#diff-file-N` link, loads it.
 */

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { usePathname, useSearchParams } from '@/hooks/use-route'
import { createContext, Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, FileDiff, Plus } from 'lucide-react'
import {
  diffTotals,
  loadFilePatch,
  mapPooled,
  modeString,
  plural,
  uncountedReasons,
  type DiffSides,
  type FileChange,
  type FilePatch,
  type TextDiffLine,
} from '@/lib/view'
import { compactDiffLines, DIFF_CONTEXT, EXPAND_STEP, expandGap, splitRows, type DiffGap, type Revealed } from '@/lib/view/text-diff'
import { createBatcher } from '@/lib/view/batcher'
import { DIFF_PALETTES, type DiffPalette } from '@/lib/view/prefs'
import { highlightDiff, lineHtml, wordsOnly, type DiffHighlight, type DiffSide } from '@/lib/view/diff-highlight'
import { lineKey } from '@/lib/view/inline-threads'
import { isGeneratedPath } from '@/lib/view/generated'
import { useMinWidth, usePrefs } from '@/hooks/use-prefs'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/states'
import { ScrollRegion } from '@/components/ui/scroll-region'
import { cn } from '@/lib/utils'
import { gutterKey, gutterKeys, gutterTabStop, nextRovingIndex } from '@/lib/view/gutter-rove'
import { FileOwnersButton, FileOwnersLine } from '@/components/repo/code-owners'

/**
 * Inline comments on a diff (the PR view provides this; a commit diff has none): what to show
 * under a line, and how to start a comment on one. `side` is 0 for the old file, 1 for the new.
 */
export interface InlineComments {
  render(path: string, side: 0 | 1, line: number): ReactNode | null
  /** Whether this reader may start a comment (a private repo it cannot write to: no). */
  readonly canComment: boolean
  /** Whether a hovered line offers a comment ("+" in its gutter): a signed-in reader who can comment. */
  readonly offer?: boolean
  /**
   * Start a comment on a line; `extend` (shift-click) makes it a range from the line picked
   * before, on the same file and side (review-parity §4.2).
   */
  start(path: string, side: 0 | 1, line: number, extend?: boolean): void
  /** How a line is marked: the selected range, a commented range, or nothing. */
  mark?(path: string, side: 0 | 1, line: number): 'selected' | 'range' | null
  /** Told which lines a file's patch shows (`lineKey`s), or null once it shows none. */
  report(path: string, keys: ReadonlySet<string> | null): void
  /** Whether a path has a thread, a pending comment or an open composer: its diff is never held back. */
  commented?(path: string): boolean
}

export const InlineCommentsContext = createContext<InlineComments | null>(null)

/** Files whose patches load per page. */
const FILE_PAGE = 25
/** A change set of at most this many files has its lines counted as it opens; a bigger one on request. */
const AUTO_COUNT = 300
/** Rows a file renders before a "show more lines" button. */
const LINE_PAGE = 400
/** A file with more changed lines than this shows a "Load diff" button instead of its lines. */
export const LARGE_DIFF = 400
/**
 * Patch reads in flight at once: those of files on screen, and of a whole change set being counted
 * (QW-027). Blob reads that run side by side share their chunk queries (`queueChunkSeqs`), so a
 * wider pool costs fewer round trips, not more requests: dashpay/dash v22.0.0...v23.0.0's 1,530
 * files were 1,287 requests over 176 s four at a time, and are ~80 over ~20 s.
 */
const PATCH_CONCURRENCY = 12
const COUNT_CONCURRENCY = 24
/** Finished patches are committed to state in batches at most this often (ms). */
const PATCH_FLUSH_MS = 100

/**
 * A changed file's A / M / D letter. Added and deleted take the diff palette's marker colors
 * (AA-checked in `lib/design/contrast.test.ts`), so the color-blind palette recolors them too.
 */
function statusMeta(status: FileChange['status'], palette: DiffPalette): { label: string; klass: string } {
  if (status === 'added') return { label: 'A', klass: DIFF_PALETTES[palette].added.marker }
  if (status === 'deleted') return { label: 'D', klass: DIFF_PALETTES[palette].deleted.marker }
  if (status === 'renamed') return { label: 'R', klass: 'text-anvil-600 dark:text-anvil-300' }
  return { label: 'M', klass: 'text-caution-700 dark:text-caution-400' }
}

/** A change's status for its letter's tooltip: `renamed (87% similar)`. */
const statusTitle = (c: FileChange): string => (c.status === 'renamed' ? `renamed (${c.similarity ?? 100}% similar)` : c.status)

/** A change's path as shown: `old → new` for a rename. */
function ChangePath({ change }: { change: FileChange }): JSX.Element {
  if (change.status !== 'renamed' || change.oldPath === undefined) return <>{change.path}</>
  return (
    <>
      <span className="text-anvil-500 dark:text-anvil-400">{change.oldPath}</span> → {change.path}
    </>
  )
}

/**
 * Hide whitespace: `?w=1` / `?w=0` when the URL says, else the reader's preference. Setting it
 * writes both (`w=0` too), so a copied link shows what its sender saw (L-71).
 */
function useIgnoreWhitespace(): [boolean, (on: boolean) => void] {
  const [prefs, update] = usePrefs()
  const params = useSearchParams()
  const router = useRouter()
  const pathname = usePathname()
  const w = params.get('w')
  const on = w === '1' || (w !== '0' && prefs.ignoreWhitespace)
  const set = (next: boolean): void => {
    update({ ignoreWhitespace: next })
    const q = new URLSearchParams(params.toString())
    q.set('w', next ? '1' : '0')
    router.replace(`${pathname}?${q.toString()}${window.location.hash}`, { scroll: false })
  }
  return [on, set]
}

const anchorId = (index: number): string => `diff-file-${index}`

/** The file a `#diff-file-N` fragment names, or null. */
export function fileIndexOfHash(hash: string): number | null {
  const m = /^#diff-file-(\d+)$/.exec(hash)
  return m === null ? null : Number(m[1])
}

/** Why a file's lines are held back behind "Load diff", or null to show them. */
export function deferReason(change: FileChange, patch: FilePatch | undefined): 'generated' | 'large' | null {
  if (patch?.kind === 'placeholder') return null
  if (isGeneratedPath(change.path)) return 'generated'
  if (patch !== undefined && patch.added + patch.deleted > LARGE_DIFF) return 'large'
  return null
}

export function DiffView({
  sides,
  changes,
  truncated,
  fileHref,
  renameLimit = null,
}: {
  sides: DiffSides
  changes: readonly FileChange[]
  /** The tree comparison stopped at its node cap, so `changes` is incomplete. */
  truncated: boolean
  /** Where a file's path links (omit for no links). Not called for deleted files. */
  fileHref?: (path: string) => string
  /** Why renames with edits may not be shown (`TreeDiff.renameLimit`). */
  renameLimit?: string | null | undefined
}): JSX.Element {
  const [shown, setShown] = useState(Math.min(FILE_PAGE, changes.length))
  const [{ palette }] = usePrefs()
  const [ignoreWhitespace, setIgnoreWhitespace] = useIgnoreWhitespace()
  // Every file's patch is loaded to count the totals: at once for a small change, on request for a big one.
  const [countAll, setCountAll] = useState(changes.length <= AUTO_COUNT)
  // Patches are keyed by mode + path: toggling whitespace loads the other mode's patches
  // without discarding these (toggling back is instant).
  const keyOf = (path: string): string => `${ignoreWhitespace ? 'w' : 'x'}:${path}`
  const [loaded, setPatches] = useState<ReadonlyMap<string, FilePatch>>(() => new Map())
  const patches = { get: (path: string): FilePatch | undefined => loaded.get(keyOf(path)) }
  const [scrollTo, setScrollTo] = useState<number | null>(null)
  // Files picked from the list or a link, by path: each pick opens the file and loads its diff.
  const [reveals, setReveals] = useState<ReadonlyMap<string, number>>(() => new Map())
  const requested = useRef(new Set<string>())
  const mounted = useRef(true)
  // Patches land one by one; committing each would re-render the whole list per file. The
  // batcher owns its pending map, so a patch that lands after a flush is never written into
  // an already-committed batch (D-005: files stuck on "Reading file…" with nothing in flight).
  const [batcher] = useState(() =>
    createBatcher<string, FilePatch>(PATCH_FLUSH_MS, (batch) => setPatches((prev) => new Map([...prev, ...batch]))),
  )
  // Flush rather than drop on cleanup: a Fast Refresh remount keeps `requested`, so a dropped
  // patch would never be asked for again.
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      batcher.flush()
    }
  }, [batcher])

  useEffect(() => {
    const key = (path: string): string => `${ignoreWhitespace ? 'w' : 'x'}:${path}`
    const todo = (countAll ? changes : changes.slice(0, shown)).filter((c) => !requested.current.has(key(c.path)))
    for (const c of todo) requested.current.add(key(c.path))
    void mapPooled(todo, countAll ? COUNT_CONCURRENCY : PATCH_CONCURRENCY, async (change) => {
      // loadFilePatch turns read failures into placeholders; anything else must still settle
      // the file, or it would sit on "Reading file…" with its key already requested.
      const patch = await loadFilePatch(sides, change, { ignoreWhitespace }).catch(
        (e: unknown): FilePatch => ({ kind: 'placeholder', change, reason: 'unreadable', note: e instanceof Error ? e.message : String(e) }),
      )
      batcher.add(key(change.path), patch)
    })
  }, [changes, shown, countAll, sides, ignoreWhitespace, batcher])

  const pick = useCallback(
    (index: number): void => {
      const path = changes[index]?.path
      if (path === undefined) return
      setShown((n) => (index < n ? n : Math.min(changes.length, Math.ceil((index + 1) / FILE_PAGE) * FILE_PAGE)))
      setReveals((prev) => new Map(prev).set(path, (prev.get(path) ?? 0) + 1))
      setScrollTo(index)
    },
    [changes],
  )

  // A `#diff-file-N` link, on arrival or followed on the page, opens that file. Once per arrival:
  // a re-read list of the same changes does not jump back to it.
  const latestPick = useRef(pick)
  useEffect(() => {
    latestPick.current = pick
  }, [pick])
  useEffect(() => {
    const follow = (): void => {
      const index = fileIndexOfHash(window.location.hash)
      if (index !== null) latestPick.current(index)
    }
    follow()
    window.addEventListener('hashchange', follow)
    return () => window.removeEventListener('hashchange', follow)
  }, [])

  // Jump to a file picked from the list once it has rendered (it may be past `shown`), and once
  // the files above it have their patches: a link opened on arrival would otherwise land on a
  // spot the patches loading above it then push down.
  useEffect(() => {
    if (scrollTo === null || scrollTo >= shown) return
    const mode = ignoreWhitespace ? 'w' : 'x'
    if (changes.slice(0, scrollTo).some((c) => !loaded.has(`${mode}:${c.path}`))) return
    document.getElementById(anchorId(scrollTo))?.scrollIntoView({ block: 'start' })
    setScrollTo(null)
  }, [scrollTo, shown, changes, loaded, ignoreWhitespace])

  const totals = diffTotals(changes, (c) => patches.get(c.path))

  if (changes.length === 0) {
    return (
      <div className="rounded-lg border border-anvil-200 px-4 py-6 text-center text-dense text-anvil-500 dark:border-anvil-800 dark:text-anvil-400">
        No file changes.
      </div>
    )
  }

  // A size skip taken from the (unverified) browse index can be overridden: download the
  // blobs and let the measured size decide.
  const loadAnyway = (change: FileChange): void => {
    const key = keyOf(change.path)
    setPatches((prev) => {
      const next = new Map(prev)
      next.delete(key)
      return next
    })
    void loadFilePatch(sides, change, { ignoreSizeHint: true, ignoreWhitespace })
      .catch(
        (e: unknown): FilePatch => ({
          kind: 'placeholder',
          change,
          reason: 'unreadable',
          note: e instanceof Error ? e.message : String(e),
        }),
      )
      .then((patch) => {
        if (mounted.current) setPatches((prev) => new Map(prev).set(key, patch))
      })
  }

  return (
    <div className="space-y-3">
      <DiffToolbar ignoreWhitespace={ignoreWhitespace} setIgnoreWhitespace={setIgnoreWhitespace} />
      {/* One file needs no list of files: its own header has the same name and counts. */}
      {changes.length === 1 && !truncated ? null : (
        <details open={changes.length <= FILE_PAGE} className="group rounded-lg border border-anvil-200 dark:border-anvil-800">
          <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 px-3 py-2 text-dense coarse:min-h-11 [&::-webkit-details-marker]:hidden">
            <ChevronRight className="h-3.5 w-3.5 text-anvil-500 dark:text-anvil-400 transition-transform group-open:rotate-90" aria-hidden />
            <FileDiff className="h-3.5 w-3.5 text-anvil-500 dark:text-anvil-400" aria-hidden />
            <span className="font-medium">
              {plural(truncated ? `${changes.length.toLocaleString('en-US')}+` : changes.length, 'file')} changed
            </span>
            {totals.pending === 0 ? (
              <span className="flex items-center gap-2" data-testid="diff-totals">
                <DiffStat added={totals.added} deleted={totals.deleted} />
                {truncated ? <span className="text-[12px] text-anvil-500 dark:text-anvil-400">in the {plural(changes.length, 'listed file')}</span> : null}
                {totals.uncounted > 0 ? (
                  <span className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="diff-totals-partial">
                    partial: {plural(totals.uncounted, 'file')} not counted ({uncountedReasons(changes, (c) => patches.get(c.path))})
                  </span>
                ) : null}
              </span>
            ) : countAll ? (
              <span className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="diff-totals-pending">
                counting lines: {(changes.length - totals.pending).toLocaleString('en-US')} of {plural(changes.length, 'file')}
              </span>
            ) : (
              <button
                type="button"
                className="rounded px-1.5 text-[12px] font-medium text-forge-700 underline underline-offset-2 hover:text-forge-800 coarse:min-h-11 dark:text-forge-400 dark:hover:text-forge-300"
                data-testid="count-lines"
                onClick={(e) => {
                  // Inside the summary: count, without also folding the file list.
                  e.preventDefault()
                  setCountAll(true)
                }}
              >
                Count lines in all {plural(changes.length, 'file')}
              </button>
            )}
          </summary>
          <ul className="max-h-80 overflow-y-auto border-t border-anvil-200 dark:border-anvil-800">
            {changes.map((c, index) => {
              const meta = statusMeta(c.status, palette)
              const p = patches.get(c.path)
              return (
                <li key={c.path}>
                  <button
                    type="button"
                    onClick={() => pick(index)}
                    className="flex w-full items-center gap-3 px-3 py-1 text-left text-dense hover:bg-anvil-50 coarse:min-h-11 dark:hover:bg-anvil-850"
                  >
                    <span className={cn('w-4 shrink-0 text-center font-mono font-semibold', meta.klass)} title={statusTitle(c)}>
                      {meta.label}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono">
                      <ChangePath change={c} />
                    </span>
                    {p !== undefined && p.added !== undefined && p.deleted !== undefined ? <DiffStat added={p.added} deleted={p.deleted} /> : null}
                    {p?.kind === 'placeholder' ? <span className="text-[12px] text-anvil-500 dark:text-anvil-400">{p.reason}</span> : null}
                  </button>
                </li>
              )
            })}
          </ul>
        </details>
      )}

      {renameLimit != null ? (
        <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="rename-limit">
          {renameLimit}
        </p>
      ) : null}

      {truncated ? (
        <p className="rounded-md border border-caution/30 bg-caution/5 px-3 py-2 text-dense text-anvil-600 dark:text-anvil-300">
          This comparison is too large to list completely: {changes.length} changed files are listed, and others
          (mostly deeper in the tree) are not. Clone the repo to see the rest.
        </p>
      ) : null}

      {changes.slice(0, shown).map((change, index) => (
        <FilePatchView
          key={change.path}
          id={anchorId(index)}
          change={change}
          patch={patches.get(change.path)}
          href={fileHref && change.status !== 'deleted' ? fileHref(change.path) : undefined}
          onLoadAnyway={() => loadAnyway(change)}
          ignoreWhitespace={ignoreWhitespace}
          reveal={reveals.get(change.path) ?? 0}
        />
      ))}

      {shown < changes.length ? (
        <div className="flex items-center justify-center gap-3 py-2">
          <span className="text-dense text-anvil-500 dark:text-anvil-400">
            Showing {shown.toLocaleString('en-US')} of {plural(changes.length, 'file')}
          </span>
          <Button size="sm" onClick={() => setShown((n) => Math.min(changes.length, n + FILE_PAGE))}>
            Show {plural(Math.min(FILE_PAGE, changes.length - shown), 'more file')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

function DiffStat({ added, deleted }: { added: number; deleted: number }): JSX.Element {
  const [{ palette }] = usePrefs()
  const p = DIFF_PALETTES[palette]
  return (
    <span className="shrink-0 font-mono text-[12px]">
      {/* Digit-grouped, as the file count beside it is (QW2-040: "+112,310 −69,084"). */}
      <span className={p.added.marker}>+{added.toLocaleString('en-US')}</span> <span className={p.deleted.marker}>−{deleted.toLocaleString('en-US')}</span>
    </span>
  )
}

/** Layout, whitespace and palette switches; remembered in this browser (whitespace also in the URL). */
function DiffToolbar({ ignoreWhitespace, setIgnoreWhitespace }: { ignoreWhitespace: boolean; setIgnoreWhitespace: (on: boolean) => void }): JSX.Element {
  const [prefs, update] = usePrefs()
  const wide = useMinWidth(1024)
  const toggle = (label: string, pressed: boolean, onClick: () => void, title?: string): JSX.Element => (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      title={title}
      className={cn(
        'rounded px-2 py-1 text-[12px] font-medium transition-colors coarse:min-h-11',
        pressed ? 'bg-anvil-200 text-anvil-900 dark:bg-anvil-750 dark:text-anvil-50' : 'text-anvil-600 hover:text-anvil-900 dark:text-anvil-400 dark:hover:text-anvil-100',
      )}
    >
      {label}
    </button>
  )
  return (
    <div role="toolbar" aria-label="Diff display" className="flex flex-wrap items-center gap-1">
      {wide ? (
        <div className="inline-flex rounded-md border border-anvil-200 p-0.5 dark:border-anvil-750">
          {toggle('Split', prefs.diffLayout === 'split', () => update({ diffLayout: 'split' }), 'Side by side')}
          {toggle('Unified', prefs.diffLayout === 'unified', () => update({ diffLayout: 'unified' }))}
        </div>
      ) : null}
      <div className="inline-flex rounded-md border border-anvil-200 p-0.5 dark:border-anvil-750">
        {toggle('Hide whitespace', ignoreWhitespace, () => setIgnoreWhitespace(!ignoreWhitespace), 'Compare lines ignoring whitespace (git diff -w)')}
      </div>
      {/* Also Settings → Appearance, so a phone's one row keeps what this diff needs. */}
      <div className="hidden rounded-md border border-anvil-200 p-0.5 lg:inline-flex dark:border-anvil-750">
        {toggle('Blue/orange', prefs.palette === 'colorblind', () => update({ palette: prefs.palette === 'colorblind' ? 'standard' : 'colorblind' }), 'Color-blind friendly diff colors')}
      </div>
    </div>
  )
}

function FilePatchView({
  id,
  change,
  patch,
  href,
  onLoadAnyway,
  ignoreWhitespace,
  reveal,
}: {
  id: string
  change: FileChange
  patch: FilePatch | undefined
  href: string | undefined
  onLoadAnyway: () => void
  ignoreWhitespace: boolean
  /** How many times the file was picked from the list or a link: each pick opens it and loads its diff. */
  reveal: number
}): JSX.Element {
  // Deleted files start collapsed: their patch is the whole old file in red.
  const [open, setOpen] = useState(reveal > 0 || change.status !== 'deleted')
  // The reader asked for a held-back diff ("Load diff", the chevron, a pick or a link).
  const [wanted, setWanted] = useState(reveal > 0)
  const [seenReveal, setSeenReveal] = useState(reveal)
  if (reveal !== seenReveal) {
    setSeenReveal(reveal)
    setOpen(true)
    setWanted(true)
  }
  const inline = useContext(InlineCommentsContext)
  const commented = inline?.commented !== undefined && (inline.commented(change.path) || (change.oldPath !== undefined && inline.commented(change.oldPath)))
  const deferred = wanted || commented ? null : deferReason(change, patch)
  // The code owners line under the header (a PR's Files tab provides the owners).
  const [ownersOpen, setOwnersOpen] = useState(false)
  const [{ palette }] = usePrefs()
  const meta = statusMeta(change.status, palette)
  const modeChanged =
    change.baseMode !== null && change.headMode !== null && change.baseMode !== change.headMode

  return (
    <div id={id} className="scroll-mt-4 overflow-hidden rounded-lg border border-anvil-200 dark:border-anvil-800">
      <div className="flex items-center gap-2 bg-anvil-50 px-3 py-2 text-dense coarse:min-h-11 coarse:py-0 dark:bg-anvil-900">
        <button
          type="button"
          onClick={() => {
            if (!open) setWanted(true)
            setOpen(!open)
          }}
          aria-expanded={open}
          aria-label={`${open ? 'Collapse' : 'Expand'} ${change.path}`}
          className="rounded p-0.5 text-anvil-500 dark:text-anvil-400 hover:bg-anvil-200 hover:text-anvil-700 coarse:-ml-3 coarse:p-3.5 dark:hover:bg-anvil-800 dark:hover:text-anvil-200"
        >
          {open ? <ChevronDown className="h-4 w-4" aria-hidden /> : <ChevronRight className="h-4 w-4" aria-hidden />}
        </button>
        <span className={cn('w-4 shrink-0 text-center font-mono font-semibold', meta.klass)} title={statusTitle(change)}>
          {meta.label}
        </span>
        {href ? (
          <Link href={href} className="min-w-0 flex-1 truncate font-mono hover:text-forge-800 coarse:py-3 dark:hover:text-forge-400">
            <ChangePath change={change} />
          </Link>
        ) : (
          <span className="min-w-0 flex-1 truncate font-mono">
            <ChangePath change={change} />
          </span>
        )}
        {modeChanged ? (
          <span className="shrink-0 font-mono text-[12px] text-anvil-500 dark:text-anvil-400">
            {modeString(change.baseMode as number)} → {modeString(change.headMode as number)}
          </span>
        ) : null}
        {patch !== undefined && patch.added !== undefined && patch.deleted !== undefined ? <DiffStat added={patch.added} deleted={patch.deleted} /> : null}
        <FileOwnersButton path={change.path} open={ownersOpen} onToggle={() => setOwnersOpen((o) => !o)} />
      </div>
      {ownersOpen ? <FileOwnersLine path={change.path} /> : null}
      {open ? (
        <div className="border-t border-anvil-200 dark:border-anvil-800">
          {deferred !== null ? (
            <div className="flex flex-col items-center gap-2 px-4 py-4 text-center" data-testid="diff-deferred">
              <p className="text-dense text-anvil-500 dark:text-anvil-400">
                {deferred === 'generated' ? 'Generated files are not shown by default.' : 'Large diffs are not shown by default.'}
              </p>
              <Button size="sm" onClick={() => setWanted(true)} aria-label={`Load diff of ${change.path}`}>
                Load diff
              </Button>
            </div>
          ) : patch === undefined ? (
            <div className="px-4 py-4">
              <Spinner label="Reading file" />
            </div>
          ) : patch.kind === 'placeholder' ? (
            <div className="flex flex-wrap items-center gap-3 px-4 py-4">
              <p className="text-dense text-anvil-500 dark:text-anvil-400">{patch.note}</p>
              {patch.unverifiedSize ? (
                <Button size="sm" variant="ghost" onClick={onLoadAnyway}>
                  Download and check
                </Button>
              ) : null}
            </div>
          ) : patch.full.length === 0 ? (
            <p className="px-4 py-4 text-dense text-anvil-500 dark:text-anvil-400">Empty file.</p>
          ) : ignoreWhitespace && patch.added + patch.deleted === 0 && change.status !== 'added' && change.status !== 'deleted' ? (
            <p className="px-4 py-4 text-dense text-anvil-500 dark:text-anvil-400" data-testid="whitespace-only">
              Only whitespace changed in this file. Turn off Hide whitespace to see it.
            </p>
          ) : (
            // Keyed by mode: expanded ranges index one mode's lines, never the other's.
            <PatchLines key={ignoreWhitespace ? 'w' : 'x'} path={change.path} oldPath={change.oldPath} full={patch.full} />
          )}
        </div>
      ) : null}
    </div>
  )
}

/** Line numbers and markers on tinted rows: AA on both themes (see `contrast.test.ts`). */
/** A line number's colours, wherever code is numbered (≥ 4.5:1 on the page and its highlights in both themes). */
export const GUTTER_TEXT = 'text-anvil-600 dark:text-anvil-400'
const GUTTER = `w-12 select-none border-r border-anvil-100 px-2 text-right align-top dark:border-anvil-850 ${GUTTER_TEXT}`

/** A changed row's tint (the table's `data-diff-palette` picks the colours; app/globals.css). */
function lineTint(kind: TextDiffLine['kind'] | null): string {
  if (kind === 'added') return 'diff-add'
  if (kind === 'deleted') return 'diff-del'
  return ''
}

/** The 2px edge on a changed line's code cell, in its marker colour: a cue that is not only a tint. */
function lineEdge(kind: TextDiffLine['kind'] | null): string {
  if (kind === 'added') return 'diff-add-edge'
  if (kind === 'deleted') return 'diff-del-edge'
  return ''
}

function Marker({ kind, palette }: { kind: TextDiffLine['kind']; palette: DiffPalette }): JSX.Element {
  const p = DIFF_PALETTES[palette]
  if (kind === 'added') return <span className={cn('select-none font-semibold', p.added.marker)}>+</span>
  if (kind === 'deleted') return <span className={cn('select-none font-semibold', p.deleted.marker)}>−</span>
  return <span className="select-none"> </span>
}

/** A line's text: syntax-coloured and with its changed words marked once those are known, else plain. */
function LineText({ line, side, hl }: { line: TextDiffLine; side: DiffSide; hl: DiffHighlight }): JSX.Element {
  const html = lineHtml(hl, line, side)
  return (
    <>
      {/* highlight.js escapes all text and emits only hljs-* spans; word marks are our own <mark>s. */}
      {html === null ? line.text || ' ' : <span dangerouslySetInnerHTML={{ __html: html || ' ' }} />}
      {line.noNewline ? <span className="ml-2 select-none font-sans text-anvil-600 dark:text-anvil-400">(no newline at end of file)</span> : null}
    </>
  )
}

/** The file's gutter tab stop (a roving tabindex, lib/view/gutter-rove.ts) and how focus moves it. */
type Rove = { readonly tabStop: string | null; readonly onFocus: (key: string) => void }

/**
 * A line number that, in a PR, opens an inline comment on that line. `plus` is when its "+" shows
 * (app/globals.css): on hovering the row (unified, one side per row) or this side's cells (split).
 */
function LineNumber({ path, side, line, rove, plus }: { path: string; side: 0 | 1; line: number | null; rove: Rove; plus?: 'row' | 'cell' | undefined }): JSX.Element {
  const inline = useContext(InlineCommentsContext)
  if (line === null) return <td className={GUTTER} />
  const mark = inline?.mark?.(path, side, line) ?? null
  const tint = mark === 'selected' ? 'bg-line-highlight/25' : mark === 'range' ? 'bg-line-highlight/15' : ''
  if (inline === null || !inline.canComment) return <td className={cn(GUTTER, tint)}>{line}</td>
  return (
    <td className={cn(GUTTER, 'p-0', tint)} data-mark={mark ?? undefined}>
      {/* One per code line, so as tall as the line: 44px rows would halve what a phone shows of
          the diff. The whole gutter cell is the target (e2e/mobile.spec.ts exempts it). One tab
          stop per file: the arrow keys move between the lines (PatchLines). */}
      <button
        type="button"
        onClick={(e) => inline.start(path, side, line, e.shiftKey)}
        onFocus={() => rove.onFocus(gutterKey(side, line))}
        tabIndex={rove.tabStop === gutterKey(side, line) ? 0 : -1}
        aria-label={`Comment on ${side === 1 ? 'new' : 'old'} line ${line} of ${path}`}
        title="Click to comment; shift-click another line to comment on the range. Arrow keys move between lines."
        data-gutter-side={side}
        data-tap-exempt="code-line"
        className="relative w-full px-2 text-right hover:bg-forge-500/15 hover:text-anvil-900 dark:hover:text-anvil-50"
      >
        {line}
        {plus !== undefined && inline.offer === true ? (
          // A deleted line's "+" (unified) sits past the empty new-side column, where every other row's does.
          <span data-on={plus} className={cn('diff-plus absolute top-1/2 z-10 flex h-4 w-4 -translate-y-1/2 translate-x-1/2 items-center justify-center rounded bg-forge-700 text-white shadow-sm', plus === 'row' && side === 0 ? '-right-12' : 'right-0')} aria-hidden data-testid="diff-line-plus">
            <Plus className="h-3 w-3" strokeWidth={3} />
          </span>
        ) : null}
      </button>
    </td>
  )
}

/** The inline threads (and an open composer) under a row, if any. */
function ThreadRow({ pathOf, keys, colSpan }: { pathOf: (side: 0 | 1) => string; keys: readonly (readonly [0 | 1, number | null])[]; colSpan: number }): JSX.Element | null {
  const inline = useContext(InlineCommentsContext)
  if (inline === null) return null
  const parts = keys.filter((k): k is readonly [0 | 1, number] => k[1] !== null).map(([side, line]) => inline.render(pathOf(side), side, line)).filter((n) => n !== null)
  if (parts.length === 0) return null
  return (
    <tr>
      <td colSpan={colSpan} className="border-y border-anvil-200 bg-anvil-50 p-0 font-sans text-dense dark:border-anvil-800 dark:bg-anvil-900">
        {/* As wide as the visible diff, not the (scrolling) table: a thread under a long line
            stays readable on a phone without scrolling sideways. */}
        <div className="sticky left-0 w-[100cqw] max-w-full px-3 py-2">{parts}</div>
      </td>
    </tr>
  )
}

/** The controls of a "⋯ N unchanged lines" row (L-69): 20 more from either side, or all of it. */
function GapRow({ gap, colSpan, total, onExpand }: { gap: DiffGap; colSpan: number; total: number; onExpand: (range: readonly [number, number]) => void }): JSX.Element {
  const leading = gap.from === 0
  const trailing = gap.from + gap.hidden === total
  const btn = (how: 'up' | 'down' | 'all', text: string, label: string): JSX.Element => (
    <button
      type="button"
      onClick={() => onExpand(expandGap(gap, how))}
      aria-label={label}
      className="rounded px-1.5 font-sans font-medium text-forge-700 hover:bg-forge-500/10 coarse:min-h-11 coarse:min-w-11 dark:text-forge-400"
    >
      {text}
    </button>
  )
  const small = gap.hidden <= EXPAND_STEP
  return (
    <tr className="bg-surface-raised text-anvil-600 dark:text-anvil-400" data-testid="diff-gap">
      <td colSpan={colSpan} className="px-3 py-0.5">
        <span className="sticky left-3 inline-flex flex-wrap items-center gap-1">
          {small ? (
            btn('all', `⋯ Show ${plural(gap.hidden, 'unchanged line')}`, `Show ${plural(gap.hidden, 'unchanged line')}`)
          ) : (
            <>
              <span>⋯ {plural(gap.hidden, 'unchanged line')}</span>
              {!leading ? btn('down', `↓ ${EXPAND_STEP}`, `Show ${EXPAND_STEP} more unchanged lines after the change above`) : null}
              {!trailing ? btn('up', `↑ ${EXPAND_STEP}`, `Show ${EXPAND_STEP} more unchanged lines before the change below`) : null}
              {btn('all', 'Show all', `Show all ${plural(gap.hidden, 'unchanged line')}`)}
            </>
          )}
        </span>
      </td>
    </tr>
  )
}

/**
 * A side-by-side code cell. Long lines wrap at word and punctuation boundaries first, and break
 * inside a token only when one is wider than the cell (`env│ironment` was `break-all`).
 */
const SPLIT_CODE = 'overflow-hidden whitespace-pre-wrap [overflow-wrap:anywhere] px-2 text-anvil-800 dark:text-anvil-200'

/**
 * A diff's syntax colours and word marks. The word marks are there at once; the colours follow
 * when highlight.js (its own lazy chunk, shared with the blob view) has run over both sides.
 */
function useDiffHighlight(full: readonly TextDiffLine[], path: string, oldPath: string): DiffHighlight {
  const words = useMemo(() => wordsOnly(full), [full])
  const [highlighted, setHighlighted] = useState<DiffHighlight | null>(null)
  useEffect(() => {
    let live = true
    void highlightDiff(words, path, oldPath).then((hl) => {
      if (live) setHighlighted(hl)
    })
    return () => {
      live = false
    }
  }, [words, path, oldPath])
  // A stale result (the lines changed, as with "hide whitespace") is never shown over new lines.
  return highlighted !== null && highlighted.sides === words.sides ? highlighted : words
}

/**
 * A text patch's rows. A renamed file's old side is its old path: inline comments on it anchor
 * there (as they did when the file showed as deleted), and its new side at its new path.
 */
export function PatchLines({ path, oldPath = path, full }: { path: string; oldPath?: string | undefined; full: readonly TextDiffLine[] }): JSX.Element {
  const [limit, setLimit] = useState(LINE_PAGE)
  const [revealed, setRevealed] = useState<Revealed>([])
  const lines = useMemo(() => compactDiffLines(full, DIFF_CONTEXT, revealed), [full, revealed])
  const pathOf = (side: 0 | 1): string => (side === 0 ? oldPath : path)
  const expand = (range: readonly [number, number]): void => setRevealed((r) => [...r, range])
  const inline = useContext(InlineCommentsContext)
  const visible = useMemo(() => lines.slice(0, limit), [lines, limit])
  const hl = useDiffHighlight(full, path, oldPath)
  // Report the rows on screen (not past the "show more" cut), and withdraw them on unmount
  // (a collapsed file), so threads under lines nobody can see are listed elsewhere.
  useEffect(() => {
    if (inline === null) return
    const shown = new Map<string, Set<string>>([
      [oldPath, new Set()],
      [path, new Set()],
    ])
    for (const l of visible) {
      if (l.kind === 'gap') continue
      if (l.kind !== 'added' && l.oldLine !== null) shown.get(oldPath)!.add(lineKey(oldPath, 0, l.oldLine))
      if (l.kind !== 'deleted' && l.newLine !== null) shown.get(path)!.add(lineKey(path, 1, l.newLine))
    }
    for (const [p, keys] of shown) inline.report(p, keys)
    return () => {
      for (const p of shown.keys()) inline.report(p, null)
    }
  }, [inline, path, oldPath, visible])
  const [prefs] = usePrefs()
  const wide = useMinWidth(1024)
  const split = wide && prefs.diffLayout === 'split'
  const palette = prefs.palette
  // The gutter's one tab stop: the line last focused while shown, else the first.
  const [lastGutter, setLastGutter] = useState<string | null>(null)
  const shownGutter = useMemo(() => gutterKeys(visible), [visible])
  const rove: Rove = { tabStop: gutterTabStop(shownGutter, lastGutter), onFocus: setLastGutter }
  // Up/Down (Home/End) move along one side's line numbers; Right goes from the old side (the
  // left column) to the new, Left back. Modified keys are the browser's.
  const onGutterKey = (e: React.KeyboardEvent<HTMLTableElement>): void => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    const t = e.target
    if (!(t instanceof HTMLButtonElement) || t.dataset['gutterSide'] === undefined) return
    const side = t.dataset['gutterSide']
    const buttons = (s: string): HTMLButtonElement[] => [...e.currentTarget.querySelectorAll<HTMLButtonElement>(`button[data-gutter-side="${s}"]`)]
    let to: HTMLButtonElement | undefined
    if ((e.key === 'ArrowRight' && side === '0') || (e.key === 'ArrowLeft' && side === '1')) {
      const other = side === '0' ? '1' : '0'
      // The other side's number on this row, else its next one below.
      to = t.closest('tr')?.querySelector<HTMLButtonElement>(`button[data-gutter-side="${other}"]`) ?? buttons(other).find((b) => (t.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
    } else {
      const same = buttons(side)
      const next = nextRovingIndex(same.length, same.indexOf(t), e.key)
      to = next === null ? undefined : same[next]
    }
    if (to === undefined) return
    e.preventDefault()
    to.focus()
  }
  const gap = (g: DiffGap, colSpan: number): JSX.Element => <GapRow key={`gap-${g.from}`} gap={g} colSpan={colSpan} total={full.length} onExpand={expand} />
  return (
    <>
      <ScrollRegion label={`Changes to ${path}`} className="overflow-x-auto [container-type:inline-size]">
        <table
          className={cn('w-full border-collapse font-mono text-[12px] leading-5', split && 'table-fixed')}
          aria-label={`Changes to ${path}${split ? ' (side by side)' : ''}`}
          data-layout={split ? 'split' : 'unified'}
          data-diff-palette={palette}
          onKeyDown={onGutterKey}
        >
          {split ? (
            // A fixed layout takes its widths from the first row; a gap row there (one cell over
            // all four columns) would split them equally (L-29). The gutters are fixed here.
            <colgroup>
              <col className="w-12" />
              <col />
              <col className="w-12" />
              <col />
            </colgroup>
          ) : null}
          <tbody>
            {split
              ? splitRows(visible).map((row, index) => {
                  if (row.kind === 'gap') return gap(row, 4)
                  const { left, right } = row
                  const same = left === right
                  return (
                    <Fragment key={`${left?.oldLine ?? 'n'}-${right?.newLine ?? 'n'}-${index}`}>
                      <tr>
                        <LineNumber path={pathOf(0)} side={0} line={left?.oldLine ?? null} rove={rove} plus="cell" />
                        <td className={cn(SPLIT_CODE, lineTint(same ? null : left?.kind ?? null), lineEdge(same ? null : left?.kind ?? null), left === null && 'bg-surface-raised')}>
                          {left ? (
                            <>
                              <Marker kind={same ? 'context' : left.kind} palette={palette} /> <LineText line={left} side="old" hl={hl} />
                            </>
                          ) : null}
                        </td>
                        <LineNumber path={path} side={1} line={right?.newLine ?? null} rove={rove} plus="cell" />
                        <td className={cn(SPLIT_CODE, lineTint(same ? null : right?.kind ?? null), lineEdge(same ? null : right?.kind ?? null), right === null && 'bg-surface-raised')}>
                          {right ? (
                            <>
                              <Marker kind={same ? 'context' : right.kind} palette={palette} /> <LineText line={right} side="new" hl={hl} />
                            </>
                          ) : null}
                        </td>
                      </tr>
                      <ThreadRow pathOf={pathOf} colSpan={4} keys={[[0, left?.oldLine ?? null], [1, right?.newLine ?? null]]} />
                    </Fragment>
                  )
                })
              : visible.map((line) => {
                  if (line.kind === 'gap') return gap(line, 3)
                  return (
                    <Fragment key={`${line.oldLine ?? 'n'}-${line.newLine ?? 'n'}`}>
                      <tr className={lineTint(line.kind)}>
                        <LineNumber path={pathOf(0)} side={0} line={line.kind === 'added' ? null : line.oldLine} rove={rove} plus={line.kind === 'deleted' ? 'row' : undefined} />
                        <LineNumber path={path} side={1} line={line.kind === 'deleted' ? null : line.newLine} rove={rove} plus={line.kind === 'deleted' ? undefined : 'row'} />
                        <td className={cn('whitespace-pre px-3 text-anvil-800 dark:text-anvil-200', lineEdge(line.kind))}>
                          <Marker kind={line.kind} palette={palette} />
                          <LineText line={line} side={line.kind === 'deleted' ? 'old' : 'new'} hl={hl} />
                        </td>
                      </tr>
                      <ThreadRow pathOf={pathOf} colSpan={3} keys={[[0, line.oldLine], [1, line.kind === 'deleted' ? null : line.newLine]]} />
                    </Fragment>
                  )
                })}
          </tbody>
        </table>
      </ScrollRegion>
      {lines.length > limit ? (
        <div className="flex items-center justify-center gap-3 border-t border-anvil-100 py-2 dark:border-anvil-850">
          <span className="text-[12px] text-anvil-500 dark:text-anvil-400">{lines.length - limit} more rows</span>
          <Button size="sm" variant="ghost" onClick={() => setLimit((n) => n + LINE_PAGE * 5)}>
            Show more
          </Button>
        </div>
      ) : null}
    </>
  )
}
