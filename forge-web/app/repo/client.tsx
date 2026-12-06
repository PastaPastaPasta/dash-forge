'use client'

import { RepoScaffold } from '@/components/repo/repo-scaffold'
import { RepoHomeContent } from '@/components/repo/repo-home-content'
import { useCallback } from 'react'
import { CachedRootView, previewFits, settlePreview, useRootPreview } from '@/components/repo/cached-root'
import type { RepoHome } from '@/lib/view'
import { useParam, useRepoAddress } from '@/hooks/use-query-param'

export function RepoHomeClient(): JSX.Element {
  const addr = useRepoAddress()
  const refParam = useParam('ref')
  // The list this browser last showed here, painted while the repo is read (labelled as such).
  const preview = useRootPreview(addr, refParam)
  const pending = useCallback(
    (home: RepoHome | null, retry: () => void) => (previewFits(preview, home) ? <CachedRootView preview={preview} addr={addr} refParam={refParam} onRetry={retry} /> : null),
    [preview, addr, refParam],
  )
  const onResolved = useCallback((home: RepoHome | null) => settlePreview(preview, home, addr), [preview, addr])
  return (
    <RepoScaffold addr={addr} browse refParam={refParam} pending={pending} onResolved={onResolved}>
      {(home, reload) => <RepoHomeContent home={home} addr={addr} refParam={refParam} reload={reload} preview={preview} />}
    </RepoScaffold>
  )
}
