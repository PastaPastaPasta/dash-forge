'use client'

/**
 * The repo home's last-seen root list (`lib/view/root-cache.ts`): painted at once on a repeat
 * visit while the page reads Platform and storage, under one quiet label that says it is not yet
 * re-checked. It never borrows the fresh page's chrome: no commit details, no commit column, no
 * Verification card, no working ref switcher. Once the fresh list has shown, the page never goes
 * back to it.
 */

import { useEffect, useState } from 'react'
import { FileText, GitBranch } from 'lucide-react'
import { FileList } from '@/components/repo/file-list'
import { LatestCommit } from '@/components/repo/latest-commit'
import { MarkdownView } from '@/components/markdown-view'
import { Oid } from '@/components/ui/oid'
import { LoadingBlock, useRetryAttempt, useSlow } from '@/components/ui/states'
import { ACTIVE_NETWORK } from '@/lib/constants'
import { timeAgo } from '@/lib/view/format'
import { dropRootAlias, dropRootCache, readRootCache, type CachedRoot } from '@/lib/view/root-cache'
import type { FirstRoot } from '@/lib/view/first-root'
import type { RepoHome, TreeEntry } from '@/lib/view'
import type { RepoAddress } from '@/hooks/use-query-param'

/**
 * The last-seen list for a page. `seen`: the page painted it (so the fresh list says what
 * changed). `retired`: the fresh list has shown, so it is never painted again.
 */
export interface RootPreview {
  readonly entry: CachedRoot
  seen: boolean
  retired: boolean
}

/**
 * The kept list for `addr` at `refParam`, read once per address (synchronously: the first paint can
 * use it). Held in state, not a memo: once retired it must stay retired.
 */
export function useRootPreview(addr: RepoAddress, refParam: string): RootPreview | null {
  const { owner, name, repoId } = addr
  const key = `${owner}\0${name}\0${repoId ?? ''}\0${refParam}`
  const read = (): { key: string; preview: RootPreview | null } => {
    const entry = owner === '' || (name === '' && !repoId) ? undefined : readRootCache(ACTIVE_NETWORK.key, { owner, name, repoId }, refParam)
    return { key, preview: entry === undefined ? null : { entry, seen: false, retired: false } }
  }
  const [held, setHeld] = useState(read)
  if (held.key === key) return held.preview
  const next = read()
  setHeld(next)
  return next.preview
}

/** Whether `preview` may stand in for `home`'s list: the same repo, still public and shown by this build. */
export function previewFits(preview: RootPreview | null, home: RepoHome | null): preview is RootPreview {
  if (preview === null || preview.retired) return false
  return home === null || (home.repo.repoId === preview.entry.repoId && home.repo.visibility === 'public' && !home.hidden)
}

/**
 * What the resolved repo says of the kept lists: every ref of a repo that is private or hidden
 * gone (whether or not this ref had one); the list gone when the repo is no longer found; its
 * owner-and-name address forgotten when that now names another repo.
 */
export function settlePreview(preview: RootPreview | null, home: RepoHome | null, addr: RepoAddress): void {
  if (home !== null && (home.repo.visibility !== 'public' || home.hidden)) dropRootCache(ACTIVE_NETWORK.key, home.repo.repoId)
  if (preview === null) return
  const { repoId } = preview.entry
  if (home === null) dropRootCache(ACTIVE_NETWORK.key, repoId)
  else if (home.repo.repoId !== repoId) dropRootAlias(ACTIVE_NETWORK.key, addr)
}

/** How long "Updated to <commit>" stays after the fresh list replaced an older one. */
export const UPDATED_NOTE_MS = 6_000

/**
 * The commit the fresh list moved to, while the note shows: set when the page had painted the
 * last-seen list of another commit, cleared after {@link UPDATED_NOTE_MS}. The fresh list retires
 * the last-seen one.
 */
export function useUpdatedNote(preview: RootPreview | null, tipOid: string, fresh: boolean): string | null {
  const [note, setNote] = useState<string | null>(null)
  useEffect(() => {
    if (!fresh || preview === null || preview.retired) return
    preview.retired = true
    if (preview.seen && preview.entry.commit !== tipOid) setNote(tipOid)
  }, [fresh, preview, tipOid])
  useEffect(() => {
    if (note === null) return
    const t = setTimeout(() => setNote(null), UPDATED_NOTE_MS)
    return () => clearTimeout(t)
  }, [note])
  return note
}

/** The ref bar's note once the fresh list replaced an older last-seen one. */
export function UpdatedNote({ oid }: { oid: string | null }): JSX.Element {
  return (
    <span role="status" className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="root-updated">
      {oid === null ? null : (
        <>
          Updated to <Oid value={oid} chars={7} copyable={false} />
        </>
      )}
    </span>
  )
}

/**
 * The last-seen list, laid out as the fresh one is (ref bar, list, README), labelled as not
 * re-checked; past the slow-read mark the label offers Try again (`onRetry`).
 */
export function CachedRootView({ preview, addr, refParam, onRetry }: { preview: RootPreview; addr: RepoAddress; refParam: string; onRetry?: () => void }): JSX.Element {
  const { entry } = preview
  const [attempt, retry] = useRetryAttempt(onRetry)
  const slow = useSlow(String(attempt))
  useEffect(() => {
    if (!preview.retired) preview.seen = true
  }, [preview])
  // A loading state after the fresh list has shown (a newer tip): read, never the older list.
  if (preview.retired) return <LoadingBlock label="Reading root tree" onRetry={onRetry} />
  return (
    <div className="space-y-4" data-testid="root-cached" aria-busy="true">
      <RootListFrame
        refName={entry.refName}
        entries={entry.entries}
        addr={addr}
        refParam={refParam}
        header={
          <div className="flex min-h-11 items-center gap-2 border-b border-anvil-200 bg-anvil-50 px-4 py-2 text-dense dark:border-anvil-800 dark:bg-anvil-900">
            <span role="status" className="min-w-0 truncate text-anvil-500 dark:text-anvil-400" data-testid="root-cached-label">
              Last seen {timeAgo(entry.at)} · {slow ? 'still checking…' : 'checking…'}
            </span>
            {slow && retry ? (
              <button type="button" onClick={retry} className="ml-auto shrink-0 text-forge-700 underline coarse:min-h-11 dark:text-forge-400">
                Try again
              </button>
            ) : null}
          </div>
        }
      />
      {entry.readme ? (
        <section aria-label="README" className="overflow-hidden rounded-lg border border-anvil-200 dark:border-anvil-800">
          <div className="flex items-center gap-2 border-b border-anvil-200 bg-anvil-50 px-4 py-2 text-dense font-medium dark:border-anvil-800 dark:bg-anvil-900">
            <FileText className="h-3.5 w-3.5 text-anvil-500 dark:text-anvil-400" aria-hidden />
            {entry.readme.name}
          </div>
          <div className="px-5 py-4">
            {/\.(md|markdown)$/i.test(entry.readme.name) ? (
              <MarkdownView source={entry.readme.text} mode="document" images="auto" />
            ) : (
              <pre className="whitespace-pre-wrap font-mono text-[13px] leading-relaxed text-anvil-700 dark:text-anvil-200">{entry.readme.text}</pre>
            )}
          </div>
        </section>
      ) : null}
    </div>
  )
}

/** The ref bar and root list a page shows before its code can be browsed: no working ref switcher, no commit column. */
function RootListFrame({ refName, entries, addr, refParam, header }: { refName: string; entries: readonly TreeEntry[]; addr: RepoAddress; refParam: string; header: JSX.Element }): JSX.Element {
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 text-dense text-anvil-500 dark:text-anvil-400">
        <span className="mr-1 inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-anvil-200 px-3 text-dense font-medium text-anvil-600 coarse:h-11 dark:border-anvil-750 dark:text-anvil-300">
          <GitBranch className="h-3.5 w-3.5" aria-hidden />
          <span className="max-w-[180px] truncate font-mono">{refName}</span>
        </span>
        <span aria-hidden className="ml-auto h-8 w-full coarse:h-11 sm:w-56" />
      </div>
      <FileList entries={entries} addr={addr} basePath="" refParam={refParam} header={header} />
      {/* Clone's folded header, on a phone (PhoneCloneBox). */}
      <div aria-hidden className="h-[2.875rem] lg:hidden" />
    </>
  )
}

/** The branch's current files, read from its last push alone (`lib/view/first-root.ts`) while the rest of the page loads. */
export function FirstRootView({ root, refName, addr, refParam }: { root: FirstRoot; refName: string; addr: RepoAddress; refParam: string }): JSX.Element {
  return (
    <div className="space-y-4" data-testid="root-first" aria-busy="true">
      <RootListFrame refName={refName} entries={root.entries} addr={addr} refParam={refParam} header={<LatestCommit reader={root.reader} tipOid={root.tip} addr={addr} known={root.commit} />} />
      <LoadingBlock label="Reading README and history" />
    </div>
  )
}
