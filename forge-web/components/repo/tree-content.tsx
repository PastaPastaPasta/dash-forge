'use client'

/**
 * TreeContent — a directory listing at an arbitrary path (browse plane, ranged reads), with the
 * last-commit column the repo home has (from the history index, else a walk), and Go to file.
 */

import { useCallback, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import type { BrowseReader } from '@/lib/browse'
import type { RepoHome } from '@/lib/view'
import { isMissingPathError, readTree, selectedTip, selectRef, treeAtPath, type TreeEntry } from '@/lib/view'
import { isSealedSelectedRef, sealMembersOids } from '@/lib/view/private-nav'
import { rootTreeOf, type PeeledTip } from '@/lib/view/tip'
import { repoKey, type RepoRef } from '@/lib/repo'
import { useAsync } from '@/hooks/use-async'
import { BrowseBoundary } from '@/components/repo/browse-boundary'
import { ReadErrorState, ResolvedTip } from '@/components/repo/resolved-tip'
import { FileList } from '@/components/repo/file-list'
import { GoToFile } from '@/components/repo/go-to-file'
import { CommitCell, SearchOlderHistory, useLastCommits } from '@/components/repo/commit-column'
import { PathBreadcrumb } from '@/components/repo/path-breadcrumb'
import { PathActions } from '@/components/repo/path-actions'
import { RefDeletedState, RefSwitcher, unknownRefState } from '@/components/repo/ref-switcher'
import { buttonClass } from '@/components/ui/button'
import { EmptyState, LoadingBlock } from '@/components/ui/states'
import { repoHref, type RepoAddress } from '@/hooks/use-query-param'
import { useViewerRole } from '@/hooks/use-repo-chrome'
import { fileEditAccess } from '@/components/repo/file-edit-access'
import { pinnedHref, usePermalinkKey } from '@/components/repo/permalink'
import { FolderOpen, Plus } from 'lucide-react'

async function loadDir(reader: BrowseReader, tip: PeeledTip, path: string): Promise<TreeEntry[]> {
  const tree = await rootTreeOf(reader, tip)
  return path ? treeAtPath(reader, tree, path) : readTree(reader, tree)
}

export function TreeContent({
  home,
  addr,
  path,
  refParam = '',
}: {
  home: RepoHome
  addr: RepoAddress
  path: string
  refParam?: string
}): JSX.Element {
  const [goToFileSlot, setGoToFileSlot] = useState<HTMLDivElement | null>(null)
  const { role } = useViewerRole(home.repo)
  const selected = selectRef(home.branches, home.tags, home.defaultBranch, refParam)
  const tipOid = selectedTip(selected)
  const editAccess = fileEditAccess({ home, role, selected })
  const unknown = unknownRefState(home, addr, selected, refParam, path)
  if (unknown !== null) return unknown
  // An enumerated ref with no tip was deleted; only a ref with no entry at all is "empty".
  if (!tipOid && selected.ref) {
    return <RefDeletedState addr={addr} name={selected.name} defaultBranch={home.defaultBranch} />
  }
  if (!tipOid) {
    return <EmptyState icon={FolderOpen} title="Empty repo" body={`No commits on ${selected.name}, so no tree to browse.`} />
  }
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <RefSwitcher home={home} addr={addr} current={selected} path={path} />
        <PathBreadcrumb addr={addr} path={path} refParam={refParam} />
        <div className="flex basis-full flex-wrap items-center gap-2 sm:ml-auto sm:basis-auto sm:flex-nowrap">
          <div ref={setGoToFileSlot} className="min-w-0 flex-1 sm:flex-none" />
          {editAccess.allowed ? (
            <Link
              href={repoHref('/repo/new', addr, { ...(path ? { path } : {}), ...(refParam ? { ref: refParam } : {}) })}
              data-testid="add-file"
              className="inline-flex h-8 items-center gap-1 rounded-md border border-anvil-300 bg-white px-2.5 text-dense font-medium text-anvil-700 hover:bg-anvil-100 hover:text-anvil-900 coarse:min-h-11 coarse:px-3 dark:border-anvil-700 dark:bg-anvil-900 dark:text-anvil-200 dark:hover:bg-anvil-800 dark:hover:text-anvil-50"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden /> Add file
            </Link>
          ) : null}
          {path ? <PathActions addr={addr} path={path} refParam={refParam} show={['history']} /> : null}
        </div>
      </div>
      <BrowseBoundary repo={home.repo} addr={addr}>
        {(reader, retry) => (
          <ResolvedTip reader={reader} retry={retry} repo={home.repo} tip={tipOid} pinned={selected.pinned !== undefined} name={selected.name} addr={addr} refParam={refParam} accepts="tree" label="Reading tree">
            {(tip) => {
              const sealedRef = isSealedSelectedRef(addr, selected)
              if (sealedRef && reader.isMembersOnlyObject(tip.oid)) sealMembersOids(addr, [tip.oid])
              return (
                <DirBody
                  reader={reader}
                  retry={retry}
                  tip={tip}
                  path={path}
                  addr={addr}
                  refParam={refParam}
                  repo={home.repo}
                  sealedRef={sealedRef}
                  goToFileSlot={goToFileSlot}
                />
              )
            }}
          </ResolvedTip>
        )}
      </BrowseBoundary>
    </div>
  )
}

function DirBody({
  reader,
  retry,
  tip,
  path,
  addr,
  refParam,
  repo,
  sealedRef,
  goToFileSlot,
}: {
  reader: BrowseReader
  retry: () => void
  tip: PeeledTip
  path: string
  addr: RepoAddress
  refParam: string
  repo: RepoRef
  sealedRef: boolean
  goToFileSlot: HTMLDivElement | null
}): JSX.Element {
  const { data, loading, error, cause } = useAsync(() => loadDir(reader, tip, path), [tip.oid, path])
  usePermalinkKey(tip.type === 'commit' ? pinnedHref(addr, 'tree', tip.oid, path, repo.visibility === 'private' || sealedRef) : null)
  const names = useMemo(() => (data === null || tip.type !== 'commit' ? null : data.map((e) => e.name)), [data, tip.type])
  const lastCommits = useLastCommits(reader, tip.oid, path, names)
  if (sealedRef && lastCommits.found.size > 0) {
    sealMembersOids(
      addr,
      [...lastCommits.found.values()].map((c) => c.oid).filter((o) => reader.isMembersOnlyObject(o)),
    )
  }
  const rootTree = useCallback(() => rootTreeOf(reader, tip), [reader, tip])
  if (loading) return <LoadingBlock label="Reading tree" />
  if (isMissingPathError(error)) {
    return (
      <EmptyState
        icon={FolderOpen}
        title="Directory not found on this ref"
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
  if (!data) return <LoadingBlock />
  return (
    <div className="space-y-4">
      {goToFileSlot !== null
        ? createPortal(
            <GoToFile reader={reader} repoKey={repoKey(repo)} tipOid={tip.oid} rootTree={rootTree} addr={addr} refParam={refParam} />,
            goToFileSlot,
          )
        : null}
      <FileList
        entries={data}
        addr={addr}
        basePath={path}
        refParam={refParam}
        {...(tip.type === 'commit'
          ? { commitColumn: (name: string) => <CommitCell commit={lastCommits.found.get(name)} column={lastCommits} addr={addr} /> }
          : {})}
      />
      {tip.type === 'commit' ? <SearchOlderHistory column={lastCommits} /> : null}
    </div>
  )
}
