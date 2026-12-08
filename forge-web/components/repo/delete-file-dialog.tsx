'use client'

/**
 * DeleteFileDialog — modal dialog to delete any file (including binaries, large files, symlinks,
 * and submodules) on a mutable branch, backed by {@link FileCommitPanel}.
 */

import { useCallback, useState } from 'react'
import { useRouter } from 'next/navigation'

import { type EditableAccess } from '@/components/repo/file-edit-access'
import { FileCommitPanel } from '@/components/repo/file-commit-panel'
import { Dialog } from '@/components/ui/dialog'
import { useAsync } from '@/hooks/use-async'
import { repoHref, type RepoAddress } from '@/hooks/use-query-param'
import { useSdk } from '@/hooks/use-sdk'
import { buildFileCommit } from '@/lib/git/file-commit'
import { repoKey } from '@/lib/repo'
import { readPolicy } from '@/lib/repo/settings'
import type { Policy } from '@/lib/rules/v2'
import type { ObjectReader, RepoHome } from '@/lib/view'
import { policyRequiresReview } from './file-edit-access'

export function DeleteFileDialog({
  open,
  onClose,
  home,
  addr,
  refParam,
  path,
  access: baseAccess,
  reader,
  reload,
}: {
  readonly open: boolean
  readonly onClose: () => void
  readonly home: RepoHome
  readonly addr: RepoAddress
  readonly refParam: string
  readonly path: string
  readonly access: EditableAccess
  readonly reader: ObjectReader
  readonly reload?: () => void
}): JSX.Element {
  const { sdk, ready } = useSdk()
  const router = useRouter()
  const [busy, setBusy] = useState(false)

  const policyState = useAsync<Policy | null>(() => readPolicy(sdk!, home.repo), [ready, repoKey(home.repo), open], {
    enabled: open && ready && sdk !== null,
  })

  const reviewRequired = policyRequiresReview(policyState.data ?? null)
  const access: EditableAccess = {
    ...baseAccess,
    policyRequiresReview: reviewRequired,
    defaultMode: !baseAccess.canDirect || (baseAccess.role === 'maintainer' && reviewRequired) ? 'propose' : 'direct',
  }

  const buildCommit = useCallback(
    async (who: { name: string; email: string }, message: string) =>
      buildFileCommit(reader, {
        baseTip: access.baseTip,
        ops: [{ kind: 'delete', path }],
        who,
        message,
      }),
    [reader, access.baseTip, path],
  )

  const handleClose = useCallback(() => {
    if (!busy) onClose()
  }, [busy, onClose])

  const handleCommitted = useCallback(
    (res: { isNewBranch: boolean }) => {
      onClose()
      if (!res.isNewBranch) {
        reload?.()
        const slash = path.lastIndexOf('/')
        const parentDir = slash === -1 ? '' : path.slice(0, slash)
        router.push(
          parentDir
            ? repoHref('/repo/tree', addr, { path: parentDir, ...(refParam ? { ref: refParam } : {}) })
            : repoHref('/repo', addr, refParam ? { ref: refParam } : {}),
        )
      }
    },
    [onClose, reload, path, router, addr, refParam],
  )

  const depth = path.split('/').filter(Boolean).length

  return (
    <Dialog
      open={open}
      onClose={handleClose}
      title="Delete file"
      description={`Remove ${path} from ${access.shortBranch}.`}
      className="max-w-xl"
    >
      <FileCommitPanel
        home={home}
        addr={addr}
        access={access}
        reader={reader}
        defaultSummary={`Delete ${path}`}
        submitLabel="Delete file"
        submitVariant="danger"
        estimatedBytes={256}
        estimatedObjects={depth + 1}
        draftKey={`delete:${access.baseTip}:${path}`}
        buildCommit={buildCommit}
        onCommitted={handleCommitted}
        onBusyChange={setBusy}
        onCancel={handleClose}
      />
    </Dialog>
  )
}
