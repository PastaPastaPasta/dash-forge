'use client'

import { RepoScaffold } from '@/components/repo/repo-scaffold'
import { RepoHomeContent } from '@/components/repo/repo-home-content'
import { useCallback, useMemo } from 'react'
import { CachedRootView, previewFits, settlePreview, useRootPreview } from '@/components/repo/cached-root'
import type { RepoHome } from '@/lib/view'
import { prepareFirstRoot } from '@/lib/view/first-root'
import { useParam, useRepoAddress } from '@/hooks/use-query-param'

export function RepoHomeClient(): JSX.Element {
  const addr = useRepoAddress()
  const refParam = useParam('ref')
  // The list this browser last showed here, painted while the repo is read (labelled as such).
  const preview = useRootPreview(addr, refParam)
  const { owner, name, repoId } = addr
  const pending = useCallback(
    (home: RepoHome | null, retry: (() => void) | undefined) =>
      previewFits(preview, home) ? <CachedRootView preview={preview} addr={{ owner, name, ...(repoId ? { repoId } : {}) }} refParam={refParam} onRetry={retry} /> : null,
    [preview, owner, name, repoId, refParam],
  )
  const onResolved = useCallback((home: RepoHome | null) => settlePreview(preview, home, { owner, name }), [preview, owner, name])
  const firstVisit = preview === null && refParam === ''
  const reads = useMemo(() => (firstVisit ? { found: prepareFirstRoot } : undefined), [firstVisit])
  return (
    <RepoScaffold addr={addr} browse reads={reads} phoneRail="all" refs={refParam ? 'all' : 'first'} refParam={refParam} pending={pending} pendingDescription={preview?.entry.description} onResolved={onResolved}>
      {(home, reload) => <RepoHomeContent home={home} addr={addr} refParam={refParam} reload={reload} preview={preview} />}
    </RepoScaffold>
  )
}
