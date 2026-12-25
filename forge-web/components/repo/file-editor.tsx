'use client'

/**
 * FileEditor — browser editor for creating, editing, and renaming UTF-8 text files (public and
 * private repositories, including initial commits on empty repositories).
 *
 * Keeps all unsaved edits in memory only (never localStorage or sessionStorage) and clears them
 * immediately when private sessions close. Preserves original CRLF line endings, UTF-8 BOM, and
 * executable file mode (`0o100755`).
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { FileCode2, FilePlus, GitBranch } from 'lucide-react'

import { MarkdownView, type MarkdownRepoContext } from '@/components/markdown-view'
import { isMarkdownName } from '@/components/repo/blob-content'
import { BrowseBoundary } from '@/components/repo/browse-boundary'
import { GUTTER_TEXT } from '@/components/repo/diff-view'
import { fileEditAccess, type EditableAccess } from '@/components/repo/file-edit-access'
import { FileCommitPanel } from '@/components/repo/file-commit-panel'
import { ReadErrorState, ResolvedTip } from '@/components/repo/resolved-tip'
import { RefDeletedState, unknownRefState } from '@/components/repo/ref-switcher'
import { SignInButton } from '@/components/sign-in-button'
import { Button, buttonClass } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { ScrollRegion } from '@/components/ui/scroll-region'
import { EmptyState, LoadingBlock } from '@/components/ui/states'
import { useAuth } from '@/contexts/auth-context'
import { useAsync } from '@/hooks/use-async'
import { usePrefs } from '@/hooks/use-prefs'
import { repoHref, type RepoAddress } from '@/hooks/use-query-param'
import { useViewerRole } from '@/hooks/use-repo-chrome'
import { usePublicView } from '@/hooks/use-public-view'
import { useSdk } from '@/hooks/use-sdk'
import { MODE_TREE, ObjectTooLargeError, type BrowseReader } from '@/lib/browse'
import {
  buildFileCommit,
  checkEditableBlob,
  encodeEditableText,
  isNoOpEdit,
  isRegularFileMode,
  MAX_EDIT_BYTES,
  pathConflictAtCommit,
  validateEditPath,
  type DecodedEditableFile,
  type RegularFileMode,
  type TreeEditOp,
} from '@/lib/git/file-commit'
import { repoKey } from '@/lib/repo'
import { onPrivateSessionsClosed } from '@/lib/repo/private-session'
import { readPolicy } from '@/lib/repo/settings'
import type { Policy } from '@/lib/rules/v2'
import { cn } from '@/lib/utils'
import {
  compactDiffLines,
  diffStat,
  diffTextLines,
  findEntry,
  formatBytes,
  isLive,
  isMissingPathError,
  plural,
  readBlob,
  readTree,
  selectedTip,
  selectRef,
  treeAtPath,
  type ObjectReader,
  type RepoHome,
  type SelectedRef,
  type TextDiffLine,
} from '@/lib/view'
import { DIFF_PALETTES } from '@/lib/view/prefs'
import { rootTreeOf, type PeeledTip } from '@/lib/view/tip'

const BACK = '\0back'
const BACK_GUARD = 'forgeEditBackGuard'

interface LoadedFile {
  readonly mode: number
  readonly bytes: Uint8Array
}

async function loadEditableBlob(reader: BrowseReader, tip: PeeledTip, path: string): Promise<LoadedFile> {
  const tree = await rootTreeOf(reader, tip)
  const slash = path.lastIndexOf('/')
  const dir = slash === -1 ? '' : path.slice(0, slash)
  const name = slash === -1 ? path : path.slice(slash + 1)
  const entries = dir ? await treeAtPath(reader, tree, dir) : await readTree(reader, tree)
  const entry = findEntry(entries, name)
  if (!entry) throw new Error(`file not found: ${path}`)
  if (entry.mode === MODE_TREE) throw new Error(`path is a directory: ${path}`)
  const bytes = await readBlob(reader, entry.oid, MAX_EDIT_BYTES)
  return { mode: entry.mode, bytes }
}

export function FileEditor({
  mode,
  home,
  addr,
  refParam = '',
  initialPath = '',
  reload,
}: {
  readonly mode: 'edit' | 'new'
  readonly home: RepoHome
  readonly addr: RepoAddress
  readonly refParam?: string
  /** File path in `'edit'` mode; optional starting folder path in `'new'` mode. */
  readonly initialPath?: string
  readonly reload?: () => void
}): JSX.Element {
  const { sdk, ready } = useSdk()
  const { role, known: roleKnown } = useViewerRole(home.repo)
  const { identity, locked, resuming } = useAuth()
  const [publicView] = usePublicView(home.repo.repoId)
  const [hold, setHold] = useState(false)
  const policyState = useAsync<Policy | null>(() => readPolicy(sdk!, home.repo), [ready, repoKey(home.repo)], {
    enabled: ready && sdk !== null,
  })

  const liveBranches = home.branches.filter(isLive)
  const isEmptyDefaultTarget =
    mode === 'new' &&
    liveBranches.length === 0 &&
    (refParam === '' || refParam === home.defaultBranch || refParam === `refs/heads/${home.defaultBranch}`)

  const selected: SelectedRef = isEmptyDefaultTarget
    ? { name: home.defaultBranch, ref: undefined, isTag: false }
    : selectRef(home.branches, home.tags, home.defaultBranch, refParam)
  const tipOid = selectedTip(selected)

  if (!isEmptyDefaultTarget) {
    const unknown = unknownRefState(home, addr, selected, refParam, initialPath)
    if (unknown !== null) return unknown
  }
  if (!tipOid && selected.ref) {
    return <RefDeletedState addr={addr} name={selected.name} defaultBranch={home.defaultBranch} />
  }
  if (mode === 'edit' && !initialPath) {
    return (
      <EmptyState
        icon={FileCode2}
        title="No file selected"
        body="Choose a file from the repo to edit it."
        action={
          <Link href={repoHref('/repo', addr, refParam ? { ref: refParam } : {})} className={buttonClass({ variant: 'primary' })}>
            Back to repo
          </Link>
        }
      />
    )
  }

  if (!roleKnown || resuming) {
    return <LoadingBlock label="Checking permissions" />
  }

  const access = fileEditAccess({
    home,
    role,
    selected,
    policy: policyState.data ?? null,
    allowEmptyRepo: mode === 'new',
  })

  const backHref =
    mode === 'edit'
      ? repoHref('/repo/blob', addr, { path: initialPath, ...(refParam ? { ref: refParam } : {}) })
      : initialPath
        ? repoHref('/repo/tree', addr, { path: initialPath, ...(refParam ? { ref: refParam } : {}) })
        : repoHref('/repo', addr, refParam ? { ref: refParam } : {})

  if (!access.allowed) {
    const icon = mode === 'new' ? FilePlus : FileCode2
    const back = (variant: 'primary' | 'outline', label = mode === 'edit' ? 'Back to file' : 'Back to repo'): JSX.Element => (
      <Link href={backHref} className={buttonClass({ variant })}>
        {label}
      </Link>
    )
    const archived = home.config?.archived === true
    // A tag or a commit takes no edits from anyone: signing in would only meet the next refusal.
    const fixedRef = selected.isTag || selected.pinned !== undefined
    // Signed out or locked, the role is unknown, not refused: a member's own editor link must open once they are back.
    if (identity === null && !publicView && !archived && !fixedRef) {
      const task = mode === 'new' ? 'add a file' : 'edit this file'
      return (
        <EmptyState
          icon={icon}
          title={`${locked ? 'Unlock' : 'Sign in'} to ${task}`}
          body={locked ? 'Your session in this browser is locked. Unlock it to go on here.' : 'You go on here once you are signed in.'}
          action={
            <div className="flex flex-wrap justify-center gap-2" data-testid="editor-sign-in">
              <SignInButton />
              {back('outline')}
            </div>
          }
        />
      )
    }
    // The file's page offers Edit in a fork, and only for a file the editor can open: forking costs, so not from here.
    if (mode === 'edit' && identity !== null && role === null && home.repo.visibility === 'public' && !archived && !fixedRef && selected.name === home.defaultBranch) {
      return <EmptyState icon={icon} title="Suggest a change" body={`You can't push to ${home.repo.name}. Open the file and choose Edit to change it in your own fork.`} action={back('primary', 'Open the file')} />
    }
    const reason = fixedRef && !archived ? 'Switch to a branch to edit files.' : access.reason
    return <EmptyState icon={icon} title={mode === 'new' ? 'Cannot create file' : 'Cannot edit file'} body={reason} action={back('primary')} />
  }

  // Empty repo initial commit: skip BrowseBoundary (there are no stored packs yet).
  if (mode === 'new' && access.isInitial) {
    return (
      <FileEditorBody
        mode="new"
        home={home}
        addr={addr}
        refParam=""
        access={access}
        reader={null}
        initialPath={initialPath}
        originalBytes={null}
        originalMode={0o100644}
        decoded={{ text: '', bom: false, lineEnding: 'lf' }}
        cancelHref={backHref}
        reload={reload}
      />
    )
  }

  if (!tipOid) {
    return (
      <EmptyState
        icon={FileCode2}
        title="Empty repo"
        body={`No commits on ${selected.name} yet.`}
        action={
          <Link href={repoHref('/repo', addr)} className={buttonClass({ variant: 'primary' })}>
            Back to repo
          </Link>
        }
      />
    )
  }

  return (
    <BrowseBoundary repo={home.repo} addr={addr} hold={hold}>
      {(reader, retry) => (
        <ResolvedTip
          reader={reader}
          retry={retry}
          repo={home.repo}
          tip={tipOid}
          pinned={selected.pinned !== undefined}
          name={selected.name}
          addr={addr}
          refParam={refParam}
          accepts="commit"
          label={mode === 'edit' ? 'Loading file' : 'Loading branch'}
        >
          {(tip) =>
            mode === 'edit' ? (
              <ExistingFileLoader
                reader={reader}
                retry={retry}
                tip={tip}
                home={home}
                addr={addr}
                refParam={refParam}
                access={access}
                path={initialPath}
                cancelHref={backHref}
                reload={reload}
                onHoldChange={setHold}
              />
            ) : (
              <FileEditorBody
                mode="new"
                home={home}
                addr={addr}
                refParam={refParam}
                access={access}
                reader={reader}
                browseReader={reader}
                tipOid={tip.oid}
                initialPath={initialPath}
                originalBytes={null}
                originalMode={0o100644}
                decoded={{ text: '', bom: false, lineEnding: 'lf' }}
                cancelHref={backHref}
                reload={reload}
                onHoldChange={setHold}
              />
            )
          }
        </ResolvedTip>
      )}
    </BrowseBoundary>
  )
}

function ExistingFileLoader({
  reader,
  retry,
  tip,
  home,
  addr,
  refParam,
  access,
  path,
  cancelHref,
  reload,
  onHoldChange,
}: {
  readonly reader: BrowseReader
  readonly retry: () => void
  readonly tip: PeeledTip
  readonly home: RepoHome
  readonly addr: RepoAddress
  readonly refParam: string
  readonly access: EditableAccess
  readonly path: string
  readonly cancelHref: string
  readonly reload?: () => void
  readonly onHoldChange?: (hold: boolean) => void
}): JSX.Element {
  const { data, loading, error, cause } = useAsync(() => loadEditableBlob(reader, tip, path), [tip.oid, path])

  if (loading) return <LoadingBlock label="Loading file" />
  if (isMissingPathError(error)) {
    return (
      <EmptyState
        icon={FileCode2}
        title="File not found on this branch"
        body={`${path} does not exist on ${access.shortBranch}.`}
        action={
          <Link href={repoHref('/repo', addr, refParam ? { ref: refParam } : {})} className={buttonClass({ variant: 'primary' })}>
            Back to repo
          </Link>
        }
      />
    )
  }
  if (cause instanceof ObjectTooLargeError) {
    return (
      <EmptyState
        icon={FileCode2}
        title="File cannot be edited here"
        body="Files over 1 MiB cannot be edited in the browser."
        action={
          <Link href={cancelHref} className={buttonClass({ variant: 'primary' })}>
            Back to file
          </Link>
        }
      />
    )
  }
  if (error) return <ReadErrorState cause={cause} retry={retry} addr={addr} repo={home.repo} />
  if (!data) return <LoadingBlock />

  const checked = checkEditableBlob(data.mode, data.bytes)
  if (!checked.ok) {
    return (
      <EmptyState
        icon={FileCode2}
        title="File cannot be edited here"
        body={checked.reason}
        action={
          <Link href={cancelHref} className={buttonClass({ variant: 'primary' })}>
            Back to file
          </Link>
        }
      />
    )
  }

  return (
    <FileEditorBody
      mode="edit"
      home={home}
      addr={addr}
      refParam={refParam}
      access={access}
      reader={reader}
      browseReader={reader}
      tipOid={tip.oid}
      initialPath={path}
      originalBytes={data.bytes}
      originalMode={isRegularFileMode(data.mode) ? data.mode : 0o100644}
      decoded={checked.file}
      cancelHref={cancelHref}
      reload={reload}
      onHoldChange={onHoldChange}
    />
  )
}

export interface FileEditorBodyProps {
  readonly mode: 'edit' | 'new'
  readonly home: RepoHome
  readonly addr: RepoAddress
  readonly refParam: string
  readonly access: EditableAccess
  readonly reader: ObjectReader | null
  readonly browseReader?: BrowseReader | null
  readonly tipOid?: string
  readonly initialPath: string
  readonly originalBytes: Uint8Array | null
  readonly originalMode: RegularFileMode
  readonly decoded: DecodedEditableFile
  readonly cancelHref: string
  readonly reload?: () => void
  /** Whether the editor holds unsaved text or a running commit: the page must not remount it. */
  readonly onHoldChange?: (hold: boolean) => void
}

export function FileEditorBody({
  mode,
  home,
  addr,
  refParam,
  access,
  reader,
  browseReader = null,
  tipOid,
  initialPath,
  originalBytes,
  originalMode,
  decoded,
  cancelHref,
  reload,
  onHoldChange,
}: FileEditorBodyProps): JSX.Element {
  const router = useRouter()
  const [prefs] = usePrefs()
  const id = useId()

  const cleanDir = mode === 'new' ? initialPath.replace(/^\/+|\/+$/g, '') : ''
  const startingPath = mode === 'new' ? (cleanDir ? `${cleanDir}/` : '') : initialPath

  const [path, setPath] = useState(startingPath)
  const [pathTouched, setPathTouched] = useState(mode === 'edit')
  const [conflictState, setConflictState] = useState<{
    readonly baseTip: string
    readonly path: string
    readonly message: string
  } | null>(null)
  const [text, setText] = useState(decoded.text)
  const [tab, setTab] = useState<'edit' | 'preview'>('edit')
  const [previewKind, setPreviewKind] = useState<'diff' | 'markdown'>('diff')
  const [busy, setBusy] = useState(false)
  const [pendingHref, setPendingHref] = useState<string | null>(null)
  const [editVersion, setEditVersion] = useState(0)
  const committedRef = useRef(false)

  // Private repo edits stay in memory only and wipe immediately on vault lock / sign-out.
  useEffect(() => {
    if (home.repo.visibility !== 'private') return
    return onPrivateSessionsClosed(() => {
      committedRef.current = true
      setPath('')
      setConflictState(null)
      setPendingHref(null)
      setText('')
    })
  }, [home.repo.visibility])

  const trimmedPath = mode === 'edit' && path === initialPath ? initialPath : path.trim()
  const pathSyntaxError = validateEditPath(trimmedPath)
  const needsConflictCheck = pathSyntaxError === null && (mode === 'new' || trimmedPath !== initialPath)

  useEffect(() => {
    if (!needsConflictCheck || reader === null || access.isInitial || !access.baseTip) {
      setConflictState(null)
      return
    }
    let cancelled = false
    const checkedTip = access.baseTip
    const checkedPath = trimmedPath
    const ignorePath = mode === 'edit' ? initialPath : undefined
    void pathConflictAtCommit(reader, checkedTip, checkedPath, ignorePath)
      .then((message) => {
        if (!cancelled) setConflictState(message === null ? null : { baseTip: checkedTip, path: checkedPath, message })
      })
      .catch(() => {
        if (!cancelled) setConflictState(null)
      })
    return () => {
      cancelled = true
    }
  }, [needsConflictCheck, reader, access.isInitial, access.baseTip, trimmedPath, mode, initialPath])

  const pathConflict =
    needsConflictCheck && conflictState?.baseTip === access.baseTip && conflictState?.path === trimmedPath
      ? conflictState.message
      : null
  const pathError = pathSyntaxError ?? pathConflict
  const showPathError = (pathTouched && pathSyntaxError !== null) || pathConflict !== null

  const nextBytes = useMemo(() => {
    if (mode === 'edit' && originalBytes !== null && text === decoded.text) {
      return originalBytes
    }
    return encodeEditableText(text, { bom: decoded.bom, lineEnding: decoded.lineEnding })
  }, [mode, originalBytes, text, decoded])

  const tooLarge = nextBytes.length > MAX_EDIT_BYTES
  const noOp = mode === 'edit' && originalBytes !== null && isNoOpEdit(initialPath, originalBytes, trimmedPath, nextBytes)
  const dirty = !committedRef.current && (mode === 'edit' ? !noOp : text !== '' || path !== startingPath)

  useEffect(() => {
    if (!dirty) return
    const onBeforeUnload = (e: BeforeUnloadEvent): void => {
      e.preventDefault()
      e.returnValue = ''
    }
    const onDocumentClick = (e: MouseEvent): void => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      const target = e.target as HTMLElement | null
      const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null
      if (!anchor || anchor.hasAttribute('download')) return
      const targetAttr = anchor.getAttribute('target')
      if (targetAttr && targetAttr !== '_self') return
      const hrefAttr = anchor.getAttribute('href')
      if (!hrefAttr || hrefAttr.startsWith('#')) return
      let url: URL
      try {
        url = new URL(anchor.href, window.location.href)
      } catch {
        return
      }
      if (url.origin !== window.location.origin) return
      if (url.pathname === window.location.pathname && url.search === window.location.search) return
      e.preventDefault()
      e.stopPropagation()
      setPendingHref(`${url.pathname}${url.search}${url.hash}`)
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    document.addEventListener('click', onDocumentClick, true)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      document.removeEventListener('click', onDocumentClick, true)
    }
  }, [dirty])

  // The commit form comes with the first edit, and stays once shown: undoing the edit keeps its message.
  const [touched, setTouched] = useState(false)
  useEffect(() => {
    if (dirty) setTouched(true)
  }, [dirty])

  const [leaving, setLeaving] = useState(false)
  const held = dirty || busy || leaving
  useEffect(() => {
    onHoldChange?.(held)
  }, [held, onHoldChange])
  useEffect(() => () => onHoldChange?.(false), [onHoldChange])

  // Browser Back while dirty: a duplicate history entry absorbs it, and the discard dialog asks.
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty
  const busyRef = useRef(busy)
  busyRef.current = busy
  const [runningNotice, setRunningNotice] = useState(false)
  const backArmed = useRef(false)
  const backFallback = useRef<ReturnType<typeof setTimeout> | null>(null)
  const armBack = useCallback(() => {
    if (backArmed.current) return
    backArmed.current = true
    if ((window.history.state as Record<string, unknown> | null)?.[BACK_GUARD] === true) return
    window.history.pushState({ ...(window.history.state as object | null), [BACK_GUARD]: true }, '', window.location.href)
  }, [])
  const leave = useCallback(
    (dest: string) => {
      setLeaving(true)
      if (backArmed.current) {
        backArmed.current = false
        router.replace(dest)
      } else {
        router.push(dest)
      }
    },
    [router],
  )
  useEffect(() => {
    if (dirty || busy) armBack()
  }, [dirty, busy, armBack])
  useEffect(() => {
    const onPopState = (e: PopStateEvent): void => {
      if (backFallback.current !== null) {
        clearTimeout(backFallback.current)
        backFallback.current = null
      }
      if (!backArmed.current || (e.state as Record<string, unknown> | null)?.[BACK_GUARD] === true) return
      backArmed.current = false
      if (busyRef.current) {
        armBack()
        setRunningNotice(true)
      } else if (dirtyRef.current) {
        setPendingHref(BACK)
      } else {
        window.history.back()
      }
    }
    window.addEventListener('popstate', onPopState)
    return () => {
      window.removeEventListener('popstate', onPopState)
      if (backFallback.current !== null) clearTimeout(backFallback.current)
    }
  }, [armBack])
  // Back with nothing behind this page (a new tab, a deep link) goes nowhere: leave to the file instead.
  const goBack = useCallback(() => {
    setLeaving(true)
    backFallback.current = setTimeout(() => {
      backFallback.current = null
      router.replace(cancelHref)
    }, 500)
    window.history.back()
  }, [router, cancelHref])

  const keepEditing = useCallback(() => {
    if (pendingHref === BACK) armBack()
    setPendingHref(null)
  }, [pendingHref, armBack])

  const isUnfinishedFolderPrefix = mode === 'new' && !pathTouched && cleanDir !== '' && path === startingPath

  const defaultSummary = useMemo(() => {
    if (mode === 'new') return trimmedPath && !trimmedPath.endsWith('/') ? `Create ${trimmedPath}` : 'Create file'
    if (trimmedPath !== initialPath && trimmedPath !== '') return `Rename ${initialPath} to ${trimmedPath}`
    return `Update ${initialPath}`
  }, [mode, initialPath, trimmedPath])

  const disabledReason = isUnfinishedFolderPrefix
    ? 'Enter a file name.'
    : pathError !== null
      ? pathError
      : tooLarge
        ? 'Files over 1 MiB cannot be edited in the browser.'
        : noOp
          ? 'No changes to commit.'
          : null

  const renamed = mode === 'edit' && trimmedPath !== initialPath && trimmedPath !== ''
  const isMarkdown = isMarkdownName(trimmedPath || initialPath)
  const slash = trimmedPath.lastIndexOf('/')
  const markdownRepo = useMemo<MarkdownRepoContext | undefined>(() => {
    if (browseReader === null) return undefined
    return {
      addr,
      refParam,
      dir: slash === -1 ? '' : trimmedPath.slice(0, slash),
      reader: browseReader,
      ...(tipOid !== undefined ? { tipOid } : {}),
    }
  }, [addr, refParam, slash, trimmedPath, browseReader, tipOid])

  const diffLines = useMemo(() => {
    if (tab !== 'preview') return null
    return diffTextLines(decoded.text, text)
  }, [tab, decoded.text, text])

  const compactDiff = useMemo(() => (diffLines ? compactDiffLines(diffLines) : null), [diffLines])
  const stats = useMemo(() => (diffLines ? diffStat(diffLines) : null), [diffLines])

  const buildCommit = useCallback(
    async (who: { name: string; email: string }, message: string) => {
      const ops: TreeEditOp[] =
        mode === 'new'
          ? [{ kind: 'put', path: trimmedPath, bytes: nextBytes, mode: 0o100644, createOnly: true }]
          : trimmedPath === initialPath
            ? [{ kind: 'put', path: trimmedPath, bytes: nextBytes, mode: originalMode }]
            : [{ kind: 'move', oldPath: initialPath, newPath: trimmedPath, bytes: nextBytes, mode: originalMode }]
      return buildFileCommit(reader, {
        baseTip: access.isInitial ? null : access.baseTip,
        ops,
        who,
        message,
      })
    },
    [mode, trimmedPath, initialPath, nextBytes, originalMode, reader, access.isInitial, access.baseTip],
  )

  const handleCancel = useCallback(() => {
    if (dirty) {
      setPendingHref(cancelHref)
    } else {
      leave(cancelHref)
    }
  }, [dirty, leave, cancelHref])

  const handleCommitted = useCallback(
    (res: { isNewBranch: boolean }) => {
      committedRef.current = true
      setLeaving(true)
      if (!res.isNewBranch) {
        reload?.()
        leave(
          repoHref('/repo/blob', addr, {
            path: trimmedPath,
            ...(refParam ? { ref: refParam } : {}),
          }),
        )
      }
    },
    [reload, leave, addr, trimmedPath, refParam],
  )

  const repoName = home.repo.name || addr.name
  const estimatedObjects = trimmedPath.split('/').filter(Boolean).length + 2
  const draftKey = `${mode}:${initialPath}:${trimmedPath}:v${editVersion}`

  return (
    <div className="space-y-4" data-testid="file-editor">
      <div className="flex flex-wrap items-center gap-2 text-dense text-anvil-600 dark:text-anvil-300">
        <span className="inline-flex items-center gap-1 rounded-md border border-anvil-200 bg-anvil-50 px-2 py-1 font-mono text-anvil-800 dark:border-anvil-750 dark:bg-anvil-900 dark:text-anvil-100">
          <GitBranch className="h-3.5 w-3.5 text-anvil-500 dark:text-anvil-400" aria-hidden />
          {access.shortBranch}
        </span>
        <span className="font-mono font-semibold text-anvil-800 dark:text-anvil-100">{repoName} /</span>
        <div className="min-w-[220px] flex-1">
          <label htmlFor={`${id}-path`} className="sr-only">
            File path
          </label>
          <Input
            id={`${id}-path`}
            value={path}
            disabled={busy}
            placeholder="Name your file (e.g. src/app.ts)"
            className="h-8 font-mono"
            onChange={(e) => {
              setPathTouched(true)
              setPath(e.target.value)
              setEditVersion((v) => v + 1)
            }}
            aria-invalid={showPathError}
            data-testid="file-path-input"
          />
        </div>
      </div>

      {showPathError ? (
        <p role="alert" className="text-[12px] text-danger-700 dark:text-danger-400" data-testid="file-path-error">
          {pathError}
        </p>
      ) : null}

      <div className="overflow-hidden rounded-lg border border-anvil-200 bg-white dark:border-anvil-800 dark:bg-anvil-950">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-anvil-200 bg-anvil-50 px-3 py-2 dark:border-anvil-800 dark:bg-anvil-900">
          <div role="tablist" aria-label="Editor view" className="inline-flex rounded-md border border-anvil-200 p-0.5 text-[12px] dark:border-anvil-750">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'edit'}
              onClick={() => setTab('edit')}
              data-testid="editor-tab-edit"
              className={cn(
                'rounded px-2.5 py-1 font-medium text-anvil-700 coarse:min-h-11 coarse:px-3 dark:text-anvil-200',
                tab === 'edit' && 'bg-anvil-200 text-anvil-900 dark:bg-anvil-750 dark:text-anvil-50',
              )}
            >
              Edit
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'preview'}
              onClick={() => setTab('preview')}
              data-testid="editor-tab-preview"
              className={cn(
                'rounded px-2.5 py-1 font-medium text-anvil-700 coarse:min-h-11 coarse:px-3 dark:text-anvil-200',
                tab === 'preview' && 'bg-anvil-200 text-anvil-900 dark:bg-anvil-750 dark:text-anvil-50',
              )}
            >
              Preview changes
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[12px] text-anvil-600 dark:text-anvil-300">
            {tab === 'preview' && isMarkdown ? (
              <div role="group" aria-label="Preview format" className="inline-flex rounded-md border border-anvil-200 p-0.5 dark:border-anvil-750">
                <button
                  type="button"
                  aria-pressed={previewKind === 'diff'}
                  onClick={() => setPreviewKind('diff')}
                  data-testid="preview-mode-diff"
                  className={cn(
                    'rounded px-2 py-0.5 font-medium text-anvil-700 coarse:min-h-11 dark:text-anvil-200',
                    previewKind === 'diff' && 'bg-anvil-200 text-anvil-900 dark:bg-anvil-750 dark:text-anvil-50',
                  )}
                >
                  Diff
                </button>
                <button
                  type="button"
                  aria-pressed={previewKind === 'markdown'}
                  onClick={() => setPreviewKind('markdown')}
                  data-testid="preview-mode-markdown"
                  className={cn(
                    'rounded px-2 py-0.5 font-medium text-anvil-700 coarse:min-h-11 dark:text-anvil-200',
                    previewKind === 'markdown' && 'bg-anvil-200 text-anvil-900 dark:bg-anvil-750 dark:text-anvil-50',
                  )}
                >
                  Markdown
                </button>
              </div>
            ) : null}
            <span data-testid="editor-meta">
              {formatBytes(nextBytes.length)}
              {decoded.crOnlyLineEndings
                ? ' · CR line endings (saves as LF)'
                : decoded.mixedLineEndings
                  ? ` · mixed line endings (saves as ${decoded.lineEnding === 'crlf' ? 'CRLF' : 'LF'})`
                  : decoded.lineEnding === 'crlf'
                    ? ' · CRLF'
                    : ''}
              {decoded.bom ? ' · UTF-8 BOM' : ''}
              {originalMode === 0o100755 ? ' · executable' : ''}
            </span>
          </div>
        </div>

        {tab === 'edit' ? (
          <div>
            <label htmlFor={`${id}-content`} className="sr-only">
              File contents
            </label>
            <textarea
              id={`${id}-content`}
              value={text}
              disabled={busy}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              placeholder="Enter file contents here"
              onChange={(e) => {
                setText(e.target.value)
                setEditVersion((v) => v + 1)
              }}
              className="block min-h-[380px] w-full resize-y bg-white p-4 font-mono text-[13px] leading-5 text-anvil-900 outline-none placeholder:text-anvil-500 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-anvil-950 dark:text-anvil-100 dark:placeholder:text-anvil-400"
              data-testid="file-content-textarea"
            />
          </div>
        ) : isMarkdown && previewKind === 'markdown' ? (
          <article className="min-h-[240px] px-5 py-4 sm:px-8 sm:py-6" data-testid="editor-markdown-preview">
            {text.trim() === '' ? (
              <p className="text-dense text-anvil-500 dark:text-anvil-400">Nothing to preview yet.</p>
            ) : (
              <MarkdownView source={text} images="auto" repo={markdownRepo} />
            )}
          </article>
        ) : (
          <div className="min-h-[200px]" data-testid="editor-diff-preview">
            {renamed ? (
              <p className="border-b border-anvil-100 bg-anvil-50/70 px-4 py-2 font-mono text-[12px] text-anvil-700 dark:border-anvil-850 dark:bg-anvil-900/60 dark:text-anvil-200" data-testid="editor-rename-banner">
                Renamed from {initialPath} to {trimmedPath}
              </p>
            ) : null}
            {diffLines === null ? (
              <p className="px-4 py-6 text-dense text-anvil-500 dark:text-anvil-400">
                Too many changed lines to preview here.
              </p>
            ) : stats !== null && stats.added === 0 && stats.deleted === 0 ? (
              <p className="px-4 py-6 text-dense text-anvil-500 dark:text-anvil-400" data-testid="editor-no-content-changes">
                {renamed ? 'No content changes.' : 'No content changes yet.'}
              </p>
            ) : compactDiff !== null ? (
              <EditorDiffTable lines={compactDiff} palette={prefs.palette} stats={stats} />
            ) : null}
          </div>
        )}
      </div>

      {dirty || touched ? (
        <FileCommitPanel
          home={home}
          addr={addr}
          access={access}
          reader={reader}
          defaultSummary={defaultSummary}
          submitLabel="Commit changes"
          proposeLabel="Propose changes"
          disabled={disabledReason !== null}
          disabledReason={disabledReason}
          estimatedBytes={nextBytes.length}
          estimatedObjects={estimatedObjects}
          draftKey={draftKey}
          buildCommit={buildCommit}
          onCommitted={handleCommitted}
          onBusyChange={setBusy}
          onCancel={handleCancel}
          navigate={leave}
        />
      ) : (
        <div className="flex flex-wrap items-center gap-3" data-testid="file-editor-untouched">
          <Button type="button" variant="outline" onClick={handleCancel} data-testid="file-commit-cancel">
            Cancel
          </Button>
          <p className="text-[12px] text-anvil-500 dark:text-anvil-400">
            {mode === 'new' ? 'Name the file and add its contents to commit it.' : 'Edit the file to commit a change.'}
          </p>
        </div>
      )}

      <Dialog
        open={pendingHref !== null}
        onClose={keepEditing}
        title="Discard unsaved changes?"
        description="Your edits will be lost if you leave now."
        footer={
          <>
            <Button variant="ghost" onClick={keepEditing}>
              Keep editing
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                const dest = pendingHref ?? cancelHref
                committedRef.current = true
                setPendingHref(null)
                if (dest === BACK) {
                  goBack()
                } else {
                  leave(dest)
                }
              }}
              data-testid="confirm-discard-changes"
            >
              Discard changes
            </Button>
          </>
        }
      >
        <p className="text-dense text-anvil-600 dark:text-anvil-300">
          Nothing has been committed.
        </p>
      </Dialog>

      <Dialog
        open={runningNotice}
        onClose={() => setRunningNotice(false)}
        title="A commit is running"
        footer={
          <Button variant="primary" onClick={() => setRunningNotice(false)} data-testid="commit-running-ok">
            Stay on this page
          </Button>
        }
      >
        <p className="text-dense text-anvil-600 dark:text-anvil-300" data-testid="commit-running-notice">
          Stay on this page until it finishes.
        </p>
      </Dialog>
    </div>
  )
}

function EditorDiffTable({
  lines,
  palette,
  stats,
}: {
  readonly lines: ReturnType<typeof compactDiffLines>
  readonly palette: keyof typeof DIFF_PALETTES
  readonly stats: { readonly added: number; readonly deleted: number } | null
}): JSX.Element {
  const p = DIFF_PALETTES[palette]
  return (
    <div>
      {stats !== null ? (
        <div className="flex items-center gap-2 border-b border-anvil-100 px-4 py-1.5 font-mono text-[12px] dark:border-anvil-850">
          <span className={p.added.marker}>+{stats.added}</span>
          <span className={p.deleted.marker}>−{stats.deleted}</span>
        </div>
      ) : null}
      <ScrollRegion label="File changes preview" className="overflow-x-auto">
        <table className="w-full border-collapse font-mono text-[13px] leading-5" data-diff-palette={palette}>
          <tbody>
            {lines.map((row, idx) => {
              if (row.kind === 'gap') {
                return (
                  <tr key={`gap-${idx}`} className="bg-anvil-50 text-[12px] text-anvil-500 dark:bg-anvil-900 dark:text-anvil-400">
                    <td colSpan={3} className="px-4 py-1">
                      … {plural(row.hidden, 'unchanged line')} …
                    </td>
                  </tr>
                )
              }
              return <DiffRow key={idx} line={row} palette={palette} />
            })}
          </tbody>
        </table>
      </ScrollRegion>
    </div>
  )
}

function DiffRow({ line, palette }: { readonly line: TextDiffLine; readonly palette: keyof typeof DIFF_PALETTES }): JSX.Element {
  const p = DIFF_PALETTES[palette]
  const tint = line.kind === 'added' ? 'diff-add' : line.kind === 'deleted' ? 'diff-del' : ''
  const edge = line.kind === 'added' ? 'diff-add-edge' : line.kind === 'deleted' ? 'diff-del-edge' : ''
  const gutter = `w-10 select-none border-r border-anvil-100 px-2 text-right align-top dark:border-anvil-850 ${GUTTER_TEXT}`
  return (
    <tr className={tint}>
      <td className={gutter}>{line.oldLine ?? ''}</td>
      <td className={gutter}>{line.newLine ?? ''}</td>
      <td className={cn('whitespace-pre px-3 py-0 align-top text-anvil-800 dark:text-anvil-200', edge)}>
        <span
          className={cn(
            'mr-2 inline-block w-3 select-none font-semibold',
            line.kind === 'added' ? p.added.marker : line.kind === 'deleted' ? p.deleted.marker : '',
          )}
        >
          {line.kind === 'added' ? '+' : line.kind === 'deleted' ? '−' : ' '}
        </span>
        {line.text || ' '}
        {line.noNewline ? (
          <span className="ml-2 select-none font-sans text-anvil-600 dark:text-anvil-400">(no newline at end of file)</span>
        ) : null}
      </td>
    </tr>
  )
}
