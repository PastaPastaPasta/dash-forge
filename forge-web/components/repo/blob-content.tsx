'use client'

/**
 * BlobContent — a single file view via the browse plane: resolve the path to its blob oid
 * (ranged locator lookup), reconstruct + hash-verify the bytes, and render text with line
 * numbers and lazy syntax highlighting (highlight.js loaded in its own async chunk, so it
 * never blocks first paint), an image preview, or a raw download for other binary files.
 *
 * Lines carry GitHub's `#L10` / `#L10-L20` anchors (click a number, shift-click to extend) and
 * a permalink that pins the commit (`y` pins the address bar to it). Long files render only the rows in view, and a text file
 * over 1 MB asks before rendering at all (D-054, D-055).
 */

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import Link from 'next/link'
import { ROW_PX, scrollToRow, useRowWindow } from '@/hooks/use-row-window'
import { Check, Copy, Download, ExternalLink, FileText, Link2, MoreHorizontal, Pencil, Trash2 } from 'lucide-react'
import { MODE_TREE, type BrowseReader } from '@/lib/browse'
import type { RepoHome } from '@/lib/view'
import { rootTreeOf, type PeeledTip } from '@/lib/view/tip'
import { isSealedSelectedRef, sealMembersOids } from '@/lib/view/private-nav'
import type { RepoRef } from '@/lib/repo'
import {
  blobDisplay,
  decodeTextBlob,
  findEntry,
  formatBytes,
  highlightBlob,
  isMissingPathError,
  lineHash,
  parseLineHash,
  readBlob,
  readTree,
  selectedTip,
  selectLine,
  selectRef,
  treeAtPath,
  type BlobDisplay,
  type HighlightedBlob,
  type LineRange,
} from '@/lib/view'
import { useAsync } from '@/hooks/use-async'
import { BrowseBoundary } from '@/components/repo/browse-boundary'
import { GoToFileHotkey } from '@/components/repo/go-to-file'
import { PATH_UNDER_ON_PHONES, PathBreadcrumb } from '@/components/repo/path-breadcrumb'
import { PathActions } from '@/components/repo/path-actions'
import { RefDeletedState, RefSwitcher, unknownRefState } from '@/components/repo/ref-switcher'
import { Oid } from '@/components/ui/oid'
import { ScrollRegion } from '@/components/ui/scroll-region'
import { Button } from '@/components/ui/button'
import { buttonClass } from '@/components/ui/button'
import { EmptyState, LoadingBlock } from '@/components/ui/states'
import { ReadErrorState, ResolvedTip } from '@/components/repo/resolved-tip'
import { repoHref, type RepoAddress } from '@/hooks/use-query-param'
import { useRouter } from 'next/navigation'
import { permalinkPath, pinnedHref, usePermalinkKey } from '@/components/repo/permalink'
import { useCopy } from '@/hooks/use-copy'
import { bytesToBase64 } from '@/lib/sdk/query'
import { cn } from '@/lib/utils'
import { BLAME_MAX_BYTES } from '@/lib/view/blame'
import { MarkdownView, type MarkdownRepoContext } from '@/components/markdown-view'
import { useViewerRole } from '@/hooks/use-repo-chrome'
import { checkEditableBlob, validateEditPath } from '@/lib/git/file-commit'
import { fileEditAccess, type FileEditAccess } from '@/components/repo/file-edit-access'
import { DeleteFileDialog } from '@/components/repo/delete-file-dialog'
import { ProposeEditButton } from '@/components/repo/propose-edit'
import { capabilitiesOf } from '@/lib/rules/roles'

interface BlobData {
  readonly oid: string
  readonly mode: number
  readonly bytes: Uint8Array
  readonly text: string | null
}

/** A Markdown file: rendered by default, with its source a click away (GitHub's Preview / Code). */
export function isMarkdownName(name: string): boolean {
  return /\.(md|markdown|mdown|mkdn|mkd|mdwn)$/i.test(name)
}

/**
 * Whether a Markdown file opens as its source: when the URL addresses its lines (`#L10`, a line
 * link or a permalink to a selection) or asks for it (`?plain=1`, as GitHub's line links do).
 */
export function opensAsCode(hash: string, search: string): boolean {
  return /^#L\d/.test(hash) || new URLSearchParams(search).get('plain') === '1'
}

/** Whether Blame can read a file: text (Blame refuses binaries) within its size bound. */
export function blameable(size: number, text: string | null): boolean {
  return text !== null && size <= BLAME_MAX_BYTES
}

/**
 * A file's lines as an editor numbers them: the newline that ends the last line starts no
 * line of its own (GitHub shows no empty row after it). An empty file is one empty line.
 */
export function fileLines(text: string): string[] {
  const lines = text.split('\n')
  return lines.length > 1 && lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines
}

/** {@link fileLines}' length, without building the array. */
export function countLines(text: string): number {
  let n = 1
  for (let i = 0; i < text.length - 1; i++) if (text.charCodeAt(i) === 10) n++
  return n
}

/** The file header's buttons and links: one size, readable contrast, a 44 px target on touch. */
const HEADER_BTN =
  'inline-flex h-7 items-center gap-1 rounded-md border border-anvil-300 bg-white px-2 text-[12px] font-medium text-anvil-700 hover:bg-anvil-100 hover:text-anvil-900 coarse:h-11 coarse:px-3 dark:border-anvil-700 dark:bg-anvil-900 dark:text-anvil-200 dark:hover:bg-anvil-800 dark:hover:text-anvil-50 disabled:cursor-wait disabled:opacity-60'

/** A path that names a directory: the view sends it to the tree route (L-63). */
class IsDirectory extends Error {}

async function loadBlob(reader: BrowseReader, tip: PeeledTip, path: string): Promise<BlobData> {
  // A tag of a blob is that file, whatever the path says.
  if (tip.type === 'blob') {
    const bytes = await readBlob(reader, tip.oid)
    return { oid: tip.oid, mode: 0o100644, bytes, text: decodeTextBlob(bytes) }
  }
  const tree = await rootTreeOf(reader, tip)
  const slash = path.lastIndexOf('/')
  const dir = slash === -1 ? '' : path.slice(0, slash)
  const name = slash === -1 ? path : path.slice(slash + 1)
  const entries = dir ? await treeAtPath(reader, tree, dir) : await readTree(reader, tree)
  const entry = findEntry(entries, name)
  if (!entry) throw new Error(`file not found: ${path}`)
  if (entry.mode === MODE_TREE) throw new IsDirectory(path)
  const bytes = await readBlob(reader, entry.oid)
  return { oid: entry.oid, mode: entry.mode, bytes, text: decodeTextBlob(bytes) }
}

export function BlobContent({
  home,
  addr,
  path,
  refParam = '',
  reload,
}: {
  home: RepoHome
  addr: RepoAddress
  path: string
  refParam?: string
  reload?: () => void
}): JSX.Element {
  const { role, known: roleKnown } = useViewerRole(home.repo)
  const selected = selectRef(home.branches, home.tags, home.defaultBranch, refParam)
  const tipOid = selectedTip(selected)
  const editAccess = fileEditAccess({ home, role, selected })
  // A reader who can't push here edits in their fork instead (public, live repos only).
  // Only on the default branch: a fork made here copies that branch, and its editor opens it.
  const onDefault = !selected.isTag && selected.pinned === undefined && selected.name === home.defaultBranch
  const proposeEdit = roleKnown && onDefault && !capabilitiesOf(role).canPush && home.repo.visibility === 'public' && home.config?.archived !== true
  // Blame is offered until the file turns out binary or too large (QW-060); a new file starts over.
  const [canBlame, setCanBlame] = useState(true)
  useEffect(() => setCanBlame(true), [path, tipOid])
  const [hold, setHold] = useState(false)
  const unknown = unknownRefState(home, addr, selected, refParam, path)
  if (unknown !== null) return unknown
  // An enumerated ref with no tip was deleted; only a ref with no entry at all is "empty".
  if (!tipOid && selected.ref) {
    return <RefDeletedState addr={addr} name={selected.name} defaultBranch={home.defaultBranch} />
  }
  if (!tipOid) return <EmptyState icon={FileText} title="Empty repo" body={`No commits on ${selected.name}, so no files to read.`} />
  if (!path) return <EmptyState icon={FileText} title="No file addressed" body="Add &path= to the URL." />

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <RefSwitcher home={home} addr={addr} current={selected} path={path} />
        <PathBreadcrumb addr={addr} path={path} refParam={refParam} className={PATH_UNDER_ON_PHONES} />
        {path ? <PathActions addr={addr} path={path} refParam={refParam} show={canBlame ? ['blame', 'history'] : ['history']} /> : null}
      </div>
      <BrowseBoundary repo={home.repo} addr={addr} hold={hold}>
        {(reader, retry) => (
          <ResolvedTip reader={reader} retry={retry} repo={home.repo} tip={tipOid} pinned={selected.pinned !== undefined} name={selected.name} addr={addr} refParam={refParam} accepts="any" label="Reconstructing blob">
            {(tip) => {
              const sealedRef = isSealedSelectedRef(addr, selected)
              if (sealedRef && reader.isMembersOnlyObject(tip.oid)) sealMembersOids(addr, [tip.oid])
              return (
                <>
                  {/* `t`: another file at this ref (QW2-043). */}
                  <GoToFileHotkey reader={reader} repo={home.repo} tip={tip} addr={addr} refParam={refParam} />
                  <BlobBody
                    key={`${tip.oid}:${path}`}
                    reader={reader}
                    retry={retry}
                    tip={tip}
                    path={path}
                    addr={addr}
                    refParam={refParam}
                    home={home}
                    repo={home.repo}
                    sealedRef={sealedRef}
                    editAccess={editAccess}
                    proposeEdit={proposeEdit}
                    reload={reload}
                    onBlameable={setCanBlame}
                    onHoldChange={setHold}
                  />
                </>
              )
            }}
          </ResolvedTip>
        )}
      </BrowseBoundary>
    </div>
  )
}

function BlobBody({
  reader,
  retry,
  tip,
  path,
  addr,
  refParam,
  home,
  repo,
  sealedRef,
  editAccess,
  proposeEdit = false,
  reload,
  onBlameable,
  onHoldChange,
}: {
  reader: BrowseReader
  retry: () => void
  tip: PeeledTip
  path: string
  addr: RepoAddress
  refParam: string
  home: RepoHome
  repo: RepoRef
  sealedRef: boolean
  editAccess: FileEditAccess
  /** Offer Edit in the viewer's fork (they can't push to this repo). */
  proposeEdit?: boolean
  reload?: () => void
  /** Told whether the file can be blamed, once it is read. */
  onBlameable?: (ok: boolean) => void
  /** Whether the Delete file dialog is open: the page must not remount it mid-commit. */
  onHoldChange?: (hold: boolean) => void
}): JSX.Element {
  const sealedView = repo.visibility === 'private' || sealedRef
  const { data, loading, error, cause } = useAsync(() => loadBlob(reader, tip, path), [tip.oid, path])
  const [deleting, setDeleting] = useState(false)
  const holding = deleting && editAccess.allowed
  useEffect(() => {
    onHoldChange?.(holding)
  }, [holding, onHoldChange])
  useEffect(() => () => onHoldChange?.(false), [onHoldChange])
  const router = useRouter()
  const isDir = cause instanceof IsDirectory
  // A directory's path opened as a file: show the directory, as GitHub does (L-63). Replaced, not
  // pushed, so Back skips the file URL that only redirected.
  const treeHref = isDir ? repoHref('/repo/tree', addr, { path, ...(refParam ? { ref: refParam } : {}) }) : null
  useEffect(() => {
    if (treeHref !== null) router.replace(treeHref)
  }, [treeHref, router])
  // Only a commit pins (`?ref=` takes commits): a tag of a tree or a blob keeps its name.
  const tipOid = tip.type === 'commit' ? tip.oid : null
  usePermalinkKey(tipOid === null ? null : pinnedHref(addr, 'blob', tipOid, path, sealedView))
  const name = path.split('/').pop() ?? path
  const [renderLarge, setRenderLarge] = useState(false)
  // An image that is also text (SVG), or a Markdown file, can be read as code too, as on GitHub.
  // Markdown opens rendered unless the URL addresses its lines (QW-025).
  const markdown = isMarkdownName(name)
  const [showCode, setShowCode] = useState(() => markdown && typeof window !== 'undefined' && opensAsCode(window.location.hash, window.location.search))
  // The Markdown's relative links and images resolve against its directory at this commit.
  const slash = path.lastIndexOf('/')
  const markdownRepo = useMemo<MarkdownRepoContext>(
    () => ({ addr, refParam, dir: slash === -1 ? '' : path.slice(0, slash), reader, ...(tip.type === 'commit' ? { tipOid: tip.oid } : {}) }),
    [addr, refParam, path, slash, reader, tip.type, tip.oid],
  )

  const shown = data ? blobDisplay(name, data.bytes, data.text, renderLarge) : null
  const display: BlobDisplay | { readonly kind: 'markdown'; readonly text: string } | null =
    shown?.kind === 'image' && showCode && data?.text != null
      ? { kind: 'text', text: data.text }
      : shown?.kind === 'text' && markdown && !showCode
        ? { kind: 'markdown', text: shown.text }
        : shown
  // Preview / Code: an SVG (image and text), or a Markdown file shown in full.
  const toggles = (shown?.kind === 'image' && data?.text != null) || (shown?.kind === 'text' && markdown)
  // A binary file (a raster image too) or one too large to blame is offered no Blame (QW-060).
  const missing = isMissingPathError(error)
  useEffect(() => {
    if (missing) onBlameable?.(false)
    else if (data !== null) onBlameable?.(blameable(data.bytes.length, data.text))
  }, [data, missing, onBlameable])
  const downloadHref = useObjectUrl(data?.bytes, 'application/octet-stream')
  // Raw shows text in a tab (text/plain runs no script, even for HTML content).
  const isText = data != null && (data.text !== null || shown?.kind === 'confirm-large')
  const rawHref = useObjectUrl(isText ? data?.bytes : undefined, 'text/plain;charset=utf-8')
  const [copied, copyFile] = useCopy(data?.text ?? '')
  const lineCount = useMemo(() => (data?.text != null ? countLines(data.text) : null), [data])
  const imageHref = useImageUrl(data?.bytes, shown?.kind === 'image' ? shown.type : null)

  if (loading || isDir) return <LoadingBlock label={isDir ? 'Opening the directory' : 'Reconstructing blob'} />
  // A missing path is deterministic (common right after a ref switch) — no point retrying.
  if (isMissingPathError(error)) {
    return (
      <EmptyState
        icon={FileText}
        title="File not found on this ref"
        body={`${path} does not exist here. It may be on another branch or tag.`}
        action={
          <Link href={repoHref('/repo', addr, refParam ? { ref: refParam } : {})} className={buttonClass({ variant: 'primary' })}>
            Browse files
          </Link>
        }
      />
    )
  }
  if (error) return <ReadErrorState cause={cause} retry={retry} addr={addr} repo={repo} />
  if (!data || !display) return <LoadingBlock />

  // The link at this commit (null in the instant a private repo's vault locks, or with no commit).
  const pinned = tipOid === null ? null : permalinkPath(addr, 'blob', tipOid, path, sealedView)
  const permalink = pinned === null ? null : `${typeof window === 'undefined' ? '' : window.location.origin}${pinned}`
  const canEdit = editAccess.allowed && validateEditPath(path) === null && checkEditableBlob(data.mode, data.bytes).ok
  const editHref = canEdit ? repoHref('/repo/edit', addr, { path, ...(refParam ? { ref: refParam } : {}) }) : null

  return (
    <div className="rounded-lg border border-anvil-200 dark:border-anvil-800">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-t-lg border-b border-anvil-200 bg-anvil-50 px-3 py-2 text-dense sm:px-4 dark:border-anvil-800 dark:bg-anvil-900">
        <div className="flex min-w-0 items-center gap-2">
          <FileText className="h-3.5 w-3.5 shrink-0 text-anvil-600 dark:text-anvil-300" aria-hidden />
          {/* The path just above ends in the same name: on a phone the stats and buttons take the line. */}
          <span className="hidden truncate font-mono font-medium text-anvil-900 sm:inline dark:text-anvil-50">{name}</span>
          <span className="shrink-0 text-anvil-600 dark:text-anvil-300" data-testid="blob-stats">
            {lineCount === null ? null : `${lineCount.toLocaleString('en-US')} ${lineCount === 1 ? 'line' : 'lines'} · `}
            {formatBytes(data.bytes.length)}
          </span>
        </div>
        {/* At the right edge even when wrapped, so the menu under "…" opens inside the screen. */}
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {toggles ? (
            <div className="inline-flex rounded-md border border-anvil-200 p-0.5 text-[12px] dark:border-anvil-750" role="group" aria-label="View">
              {(['Preview', 'Code'] as const).map((label) => (
                <button
                  key={label}
                  type="button"
                  aria-pressed={showCode === (label === 'Code')}
                  data-testid={`blob-${label.toLowerCase()}`}
                  onClick={() => setShowCode(label === 'Code')}
                  className={cn(
                    'rounded px-2 py-0.5 font-medium text-anvil-700 coarse:min-h-11 coarse:px-3 dark:text-anvil-200',
                    showCode === (label === 'Code') && 'bg-anvil-200 text-anvil-900 dark:bg-anvil-750 dark:text-anvil-50',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : null}
          {data.text !== null ? (
            <button type="button" onClick={() => void copyFile()} className={HEADER_BTN} data-testid="blob-copy">
              {copied ? <Check className="h-3.5 w-3.5 text-verify-700 dark:text-verify-400" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
              {copied ? 'Copied' : 'Copy'}
              {copied ? null : <span className="sr-only"> file contents</span>}
            </button>
          ) : downloadHref ? (
            <a href={downloadHref} download={name} className={HEADER_BTN} data-testid="blob-download">
              <Download className="h-3.5 w-3.5" aria-hidden /> Download
            </a>
          ) : null}
          {editHref !== null ? (
            <Link href={editHref} className={HEADER_BTN} data-testid="blob-edit">
              <Pencil className="h-3.5 w-3.5" aria-hidden /> Edit
            </Link>
          ) : proposeEdit && validateEditPath(path) === null && checkEditableBlob(data.mode, data.bytes).ok ? (
            <ProposeEditButton home={home} path={path} className={HEADER_BTN} />
          ) : null}
          <BlobMoreMenu
            oid={data.oid}
            name={name}
            rawHref={rawHref}
            downloadHref={data.text !== null ? downloadHref : null}
            permalink={permalink}
            onDelete={editAccess.allowed ? () => setDeleting(true) : undefined}
          />
          <span role="status" className="sr-only">
            {copied ? 'File copied to clipboard' : ''}
          </span>
        </div>
      </div>
      <div className="overflow-hidden rounded-b-lg">
        <BlobView
          display={display}
          size={data.bytes.length}
          name={name}
          imageHref={imageHref}
          rawHref={rawHref}
          permalink={permalink}
          markdownRepo={markdownRepo}
          remoteImages={sealedView ? 'ask' : 'auto'}
          onRenderLarge={() => setRenderLarge(true)}
        />
      </div>
      {editAccess.allowed ? (
        <DeleteFileDialog
          open={deleting}
          onClose={() => setDeleting(false)}
          home={home}
          addr={addr}
          refParam={refParam}
          path={path}
          access={editAccess}
          reader={reader}
          reload={reload}
        />
      ) : null}
    </div>
  )
}

function liveLineHash(): string {
  return typeof window !== 'undefined' && /^#L\d+(-L\d+)?$/.test(window.location.hash) ? window.location.hash : ''
}

export function BlobMoreMenu({
  oid,
  name,
  rawHref,
  downloadHref,
  permalink,
  onDelete,
}: {
  oid: string
  name: string
  rawHref: string | null
  downloadHref: string | null
  permalink: string | null
  onDelete?: () => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  // A selected range (`#L2-L4` in the address) travels with the link, read live at click time.
  const currentPermalink = (): string => (permalink === null ? '' : `${permalink}${liveLineHash()}`)
  const [copiedLink, copyLink] = useCopy(currentPermalink)
  const close = (): void => setOpen(false)
  const itemCls =
    'flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-dense text-anvil-700 hover:bg-anvil-100 coarse:min-h-11 dark:text-anvil-200 dark:hover:bg-anvil-800'

  return (
    <div
      className="relative"
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return
        e.preventDefault()
        close()
        triggerRef.current?.focus()
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-label="More file actions"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        data-testid="blob-more"
        className={cn(HEADER_BTN, 'px-1.5 coarse:min-w-11 coarse:justify-center coarse:px-2.5')}
      >
        <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
      </button>
      {open ? (
        <>
          <div className="fixed inset-0 z-10" aria-hidden onClick={close} />
          <div
            aria-label="File actions"
            className="absolute right-0 z-20 mt-1 w-52 rounded-lg border border-anvil-200 bg-white p-1 shadow-lg dark:border-anvil-750 dark:bg-anvil-900"
          >
            {rawHref ? (
              <a href={rawHref} target="_blank" rel="noopener noreferrer" className={itemCls} onClick={close} data-testid="blob-raw">
                <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden /> Raw
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            ) : null}
            {downloadHref ? (
              <a href={downloadHref} download={name} className={itemCls} onClick={close} data-testid="blob-download">
                <Download className="h-3.5 w-3.5 shrink-0" aria-hidden /> Download
              </a>
            ) : null}
            {permalink !== null ? (
              <button
                type="button"
               
                onClick={() => void copyLink()}
                data-testid="copy-permalink"
                data-href={currentPermalink()}
                className={itemCls}
                title="Copy a link to this file at this commit (press y to show it in the address bar)"
              >
                {copiedLink ? <Check className="h-3.5 w-3.5 shrink-0 text-verify-700 dark:text-verify-400" aria-hidden /> : <Link2 className="h-3.5 w-3.5 shrink-0" aria-hidden />}
                {copiedLink ? 'Copied permalink' : 'Copy permalink'}
              </button>
            ) : null}
            {onDelete !== undefined ? (
              <button
                type="button"
                onClick={() => {
                  close()
                  onDelete()
                }}
                data-testid="blob-delete"
                className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-dense text-danger-700 hover:bg-danger/10 coarse:min-h-11 dark:text-danger-400"
              >
                <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden /> Delete file
              </button>
            ) : null}
            <div className="mt-1 flex items-center justify-between gap-2 border-t border-anvil-100 px-2.5 py-1.5 text-[12px] text-anvil-500 dark:border-anvil-850 dark:text-anvil-400">
              <span>Blob</span>
              <Oid value={oid} chars={9} />
            </div>
          </div>
        </>
      ) : null}
    </div>
  )
}

function BlobView({
  display,
  size,
  name,
  imageHref,
  rawHref,
  permalink,
  markdownRepo,
  remoteImages,
  onRenderLarge,
}: {
  display: BlobDisplay | { readonly kind: 'markdown'; readonly text: string }
  size: number
  name: string
  imageHref: string | null
  rawHref: string | null
  permalink: string | null
  markdownRepo: MarkdownRepoContext
  remoteImages: 'auto' | 'ask'
  onRenderLarge: () => void
}): JSX.Element {
  switch (display.kind) {
    case 'markdown':
      return (
        <article className="px-5 py-4 sm:px-8 sm:py-6" data-testid="blob-markdown">
          <MarkdownView source={display.text} images={remoteImages} repo={markdownRepo} />
        </article>
      )
    case 'image':
      if (imageHref === null) return <LoadingBlock />
      return (
        <div className="flex justify-center bg-anvil-50 p-6 dark:bg-anvil-900/60">
          {/* An <img> runs no script and loads nothing; see useImageUrl for why SVG is a data: URL. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={imageHref} alt={name} className="max-h-[70vh] max-w-full object-contain" data-testid="blob-image" />
        </div>
      )
    case 'confirm-large':
      return (
        <div className="flex flex-col items-center gap-3 px-4 py-8 text-center text-dense text-anvil-500 dark:text-anvil-400">
          <p>This file is {formatBytes(size)}. Rendering it in the page is slow, so it is not shown by default.</p>
          <div className="flex gap-2">
            {rawHref ? (
              <a
                href={rawHref}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-7 items-center rounded-md border border-anvil-300 px-2.5 text-dense hover:bg-anvil-100 coarse:h-11 coarse:px-3 dark:border-anvil-700 dark:hover:bg-anvil-800"
              >
                View raw
              </a>
            ) : null}
            <Button size="sm" onClick={onRenderLarge}>
              Render anyway
            </Button>
          </div>
        </div>
      )
    case 'text':
      return <TextLines text={display.text} name={name} permalink={permalink} />
    case 'binary':
      return (
        <div className="px-4 py-8 text-center text-dense text-anvil-500 dark:text-anvil-400">
          Binary file ({formatBytes(size)}) — use Download to save it.
        </div>
      )
  }
}

export function BlobToolbar({ href, children }: { href: string | null; children?: ReactNode }): JSX.Element | null {
  if (!children) return null
  return (
    <div className="flex items-center justify-end gap-2 border-b border-anvil-100 px-4 py-1 text-[12px] text-anvil-500 dark:border-anvil-850 dark:text-anvil-400">
      {children}
      {href === null ? null : <PermalinkButton href={href} />}
    </div>
  )
}

/** Copy the file's link at this commit (`y` puts it in the address bar). */
function PermalinkButton({ href }: { href: string }): JSX.Element {
  const [copied, copy] = useCopy(href)
  return (
    <button
      type="button"
      onClick={copy}
      data-testid="copy-permalink"
      data-href={href}
      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-anvil-100 coarse:min-h-11 coarse:px-3 dark:hover:bg-anvil-800"
      title="Copy a link to this file at this commit (press y to show it in the address bar)"
    >
      {copied ? <Check className="h-3 w-3 text-verify" aria-hidden /> : <Link2 className="h-3 w-3" aria-hidden />}
      {copied ? 'Copied' : 'Copy permalink'}
    </button>
  )
}

/**
 * A `blob:` URL of `bytes` typed `type` (null: none), revoked when either changes or on
 * unmount. Created in the effect, not a memo, so StrictMode's effect replay cannot revoke a
 * URL that is still rendered.
 */
function useObjectUrl(bytes: Uint8Array | undefined, type: string | null): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (bytes === undefined || type === null) {
      setUrl(null)
      return
    }
    const next = URL.createObjectURL(new Blob([bytes.slice()], { type }))
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [bytes, type])
  return url
}

/**
 * The URL an image preview is shown from. Raster images get a `blob:` URL. An SVG gets a
 * `data:` URL instead: a `blob:` URL has this app's origin, so "Open image in new tab" would
 * load the SVG as a same-origin document and run its script (an XSS any committer could plant).
 * A `data:` document is opaque-origin, and browsers refuse top-level `data:` navigation.
 */
function useImageUrl(bytes: Uint8Array | undefined, type: string | null): string | null {
  const svg = type === 'image/svg+xml'
  const dataUrl = useMemo(() => (svg && bytes ? `data:image/svg+xml;base64,${bytesToBase64(bytes)}` : null), [svg, bytes])
  const blobUrl = useObjectUrl(svg ? undefined : bytes, svg ? null : type)
  return dataUrl ?? blobUrl
}

const CODE_CELL = 'whitespace-pre py-0 pl-3 pr-4 sm:pl-4 align-top text-anvil-800 dark:text-anvil-200'

/**
 * Characters some engines break a `whitespace-pre` line on (WebKit wraps U+2028/U+2029),
 * shown as the visible markers editors use, so every row stays one line high.
 */
const LINE_SEPARATORS = /[\u2028\u2029]/g
const visibleSeparators = (line: string): string => line.replace(LINE_SEPARATORS, (c) => (c === '\u2028' ? '\u23ce' : '\u00b6'))

/**
 * The selected `#L` range, kept in step with the URL fragment. `onHash` is told the range
 * whenever it comes from the URL (on open, or an edited fragment), not from a click, so only
 * those scroll the page.
 */
export function useLineSelection(lineCount: number, onHash: (range: LineRange) => void): [LineRange | null, (range: LineRange) => void] {
  const [range, setRange] = useState<LineRange | null>(null)
  const onHashRef = useRef(onHash)
  onHashRef.current = onHash
  useEffect(() => {
    const read = (): void => {
      const next = parseLineHash(window.location.hash, lineCount)
      setRange(next)
      if (next !== null) onHashRef.current(next)
    }
    read()
    window.addEventListener('hashchange', read)
    return () => window.removeEventListener('hashchange', read)
  }, [lineCount])
  const select = (next: LineRange): void => {
    setRange(next)
    // replaceState: selecting lines should not stack history entries or jump the page.
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}#${lineHash(next)}`)
  }
  return [range, select]
}

/**
 * Roving keyboard navigation for `#L{n}` line-number links in a (possibly windowed) code table:
 * one Tab stop for the whole gutter (preserving D-055 / WCAG 2.5.8), ArrowUp / ArrowDown / Home /
 * End move focus between lines (scrolling the window when needed), and Enter / Space select a
 * line (with Shift extending the range).
 */
export function useLineGutterNav(
  tableRef: RefObject<HTMLTableElement | null>,
  lineCount: number,
  from: number,
  to: number,
  range: LineRange | null,
  select: (next: LineRange) => void,
): {
  tabStop: number
  onFocusLine: (n: number) => void
  onLineKeyDown: (e: KeyboardEvent<HTMLAnchorElement>, n: number) => void
} {
  const [focusedLine, setFocusedLine] = useState(1)
  const pendingFocus = useRef<number | null>(null)
  const activeLine = Math.min(Math.max(1, lineCount), Math.max(1, focusedLine))
  // Always keep one Tab stop mounted even when a long file's window has scrolled past `activeLine`.
  const tabStop = activeLine >= from + 1 && activeLine <= to ? activeLine : Math.min(Math.max(1, lineCount), from + 1)

  useEffect(() => {
    // If the user explicitly focuses something outside this line gutter before a deferred scroll
    // finishes mounting the target row, cancel the deferred focus so we never steal focus back.
    const onFocusIn = (e: FocusEvent): void => {
      if (pendingFocus.current === null) return
      const table = tableRef.current
      if (e.target instanceof Element && table !== null && table.contains(e.target) && e.target.matches('a[data-line-number]')) return
      pendingFocus.current = null
    }
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [tableRef])

  useEffect(() => {
    if (pendingFocus.current === null) return
    const link = tableRef.current?.querySelector<HTMLAnchorElement>(`#L${pendingFocus.current} a[data-line-number]`)
    if (link) {
      pendingFocus.current = null
      link.focus()
    }
  }, [from, to, tableRef])

  const onFocusLine = (n: number): void => {
    if (pendingFocus.current !== null && pendingFocus.current !== n) pendingFocus.current = null
    setFocusedLine(n)
  }

  const moveTo = (next: number): void => {
    const target = Math.min(Math.max(1, lineCount), Math.max(1, next))
    setFocusedLine(target)
    const link = tableRef.current?.querySelector<HTMLAnchorElement>(`#L${target} a[data-line-number]`)
    if (link) {
      pendingFocus.current = null
      link.focus()
    } else {
      pendingFocus.current = target
      scrollToRow(tableRef.current, target)
    }
  }

  const onLineKeyDown = (e: KeyboardEvent<HTMLAnchorElement>, n: number): void => {
    if (e.altKey || e.ctrlKey || e.metaKey) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      moveTo(n + 1)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      moveTo(n - 1)
      return
    }
    if (e.key === 'Home') {
      e.preventDefault()
      moveTo(1)
      return
    }
    if (e.key === 'End') {
      e.preventDefault()
      moveTo(lineCount)
      return
    }
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault()
      setFocusedLine(n)
      select(selectLine(range, n, e.shiftKey))
    }
  }

  return { tabStop, onFocusLine, onLineKeyDown }
}

export function TextLines({ text, name, permalink }: { text: string; name: string; permalink: string | null }): JSX.Element {
  const lines = useMemo(() => fileLines(text), [text])
  const tableRef = useRef<HTMLTableElement>(null)
  // Long files render only the rows near the viewport (D-055: a 1 MB file was 81k DOM nodes).
  const { from, to } = useRowWindow(tableRef, lines.length)
  // Scroll a range from the URL into view (the table is laid out by the time effects run).
  const onHashRef = useRef<(n: number) => void>(() => undefined)
  const [range, select] = useLineSelection(lines.length, (r) => {
    onHashRef.current(r.start)
    requestAnimationFrame(() => scrollToRow(tableRef.current, r.start))
  })
  const { tabStop, onFocusLine, onLineKeyDown } = useLineGutterNav(tableRef, lines.length, from, to, range, select)
  onHashRef.current = onFocusLine
  const href = permalink === null || range === null ? permalink : `${permalink}#${lineHash(range)}`

  // Lazy syntax highlighting: highlight.js loads in its own async chunk after the text is on
  // screen, then swaps in per-line highlighted HTML. highlightBlob caps the size it takes on.
  const [highlighted, setHighlighted] = useState<HighlightedBlob | null>(null)
  useEffect(() => {
    setHighlighted(null)
    let active = true
    void highlightBlob(text, name).then((h) => {
      if (active) setHighlighted(h)
    })
    return () => {
      active = false
    }
  }, [text, name])
  // highlight.js splits as text.split does, so a final newline leaves it one empty line more.
  const hlLines = highlighted && highlighted.lines.length === lines.length + (text.endsWith('\n') ? 1 : 0) ? highlighted.lines : null

  const rows: JSX.Element[] = []
  for (let i = from; i < to; i++) {
    const n = i + 1
    const on = range !== null && n >= range.start && n <= range.end
    rows.push(
      <tr
        key={i}
        id={`L${n}`}
        data-selected={on || undefined}
        className={cn('h-5', on ? 'bg-line-highlight/15' : 'hover:bg-anvil-50 dark:hover:bg-anvil-900/60')}
      >
        <td className="w-px select-none whitespace-nowrap border-r border-anvil-100 py-0 px-2 text-right align-top text-anvil-500 sm:pl-3 dark:border-anvil-850 dark:text-anvil-400">
          <a
            href={`#L${n}`}
            data-line-number={n}
            aria-label={`Line ${n}`}
            // One roving Tab stop for the gutter: ArrowUp/ArrowDown/Home/End move between lines.
            tabIndex={n === tabStop ? 0 : -1}
            // One per code line, as tall as the line (e2e/mobile.spec.ts exempts it, as the diff's gutter).
            data-tap-exempt="code-line"
            onFocus={() => onFocusLine(n)}
            onKeyDown={(e) => onLineKeyDown(e, n)}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey) return // open in a new tab, as a link does
              e.preventDefault()
              onFocusLine(n)
              select(selectLine(range, n, e.shiftKey))
            }}
            className="hover:text-anvil-800 dark:hover:text-anvil-100"
          >
            {n}
          </a>
        </td>
        {hlLines ? (
          // highlight.js escapes all text and emits only class-bearing spans.
          <td className={CODE_CELL} dangerouslySetInnerHTML={{ __html: visibleSeparators(hlLines[i] || ' ') }} />
        ) : (
          <td className={CODE_CELL}>{visibleSeparators(lines[i] || ' ')}</td>
        )}
      </tr>,
    )
  }

  return (
    <>
      <BlobToolbar href={href}>
        {range ? <span>{range.start === range.end ? `Line ${range.start}` : `Lines ${range.start}–${range.end}`} selected</span> : null}
      </BlobToolbar>
      <ScrollRegion label={`Contents of ${name}`} className="overflow-x-auto">
        <table ref={tableRef} className="hljs w-full border-collapse bg-transparent font-mono text-[13px] leading-5" data-lines={lines.length}>
          <tbody>
            {from > 0 ? <tr aria-hidden style={{ height: from * ROW_PX }} /> : null}
            {rows}
            {to < lines.length ? <tr aria-hidden style={{ height: (lines.length - to) * ROW_PX }} /> : null}
          </tbody>
        </table>
      </ScrollRegion>
    </>
  )
}
