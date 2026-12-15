'use client'

/**
 * Edit for a reader who can't push to a public repo, as GitHub's pencil: the file opens in the
 * reader's fork of it (forked first when they have none), where a new branch is proposed back.
 */

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Pencil } from 'lucide-react'

import { findForks } from '@/lib/repo'
import { errorMessage } from '@/lib/utils'
import type { RepoHome } from '@/lib/view'
import { useAuth } from '@/contexts/auth-context'
import { PROPOSE_PARAM, repoHref } from '@/hooks/use-query-param'
import { useSdk } from '@/hooks/use-sdk'
import { useWriteGuard } from '@/hooks/use-write-guard'
import { ForkDialog } from '@/components/repo/fork-button'

/** The file's editor in `fork` (its default branch), set to propose the commit to the parent. */
export function forkEditHref(fork: { readonly owner: string; readonly name: string }, path: string): string {
  return repoHref('/repo/edit', { owner: fork.owner, name: fork.name }, { path, [PROPOSE_PARAM]: '1' })
}

export function ProposeEditButton({ home, path, className }: { home: RepoHome; path: string; className: string }): JSX.Element {
  const { sdk } = useSdk()
  const { identity } = useAuth()
  const guard = useWriteGuard()
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [forking, setForking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The viewer's forks are read on the click, not on every file view: an existing fork's editor
  // opens straight away, else the fork dialog does.
  const edit = async (): Promise<void> => {
    if (!guard.check(0, 'core', 'edit this file') || identity === null || sdk === null) return
    setBusy(true)
    setError(null)
    try {
      const fork = (await findForks(sdk, home.repo.forge, home.repo.repoId, identity))[0]
      if (fork === undefined) setForking(true)
      else router.push(forkEditHref({ owner: fork.ownerId, name: fork.name }, path))
    } catch (e) {
      setError(`Couldn't look up your fork: ${errorMessage(e)}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <button
        type="button"
        className={className}
        title={error ?? `Edit ${path} in your fork and propose the change`}
        data-testid="blob-propose-edit"
        disabled={busy || sdk === null}
        aria-busy={busy}
        onClick={() => void edit()}
      >
        <Pencil className="h-3.5 w-3.5" aria-hidden /> Edit
      </button>
      {error !== null ? (
        <span role="alert" className="basis-full break-words text-[12px] text-danger-700 dark:text-danger-400">
          {error}
        </span>
      ) : null}
      {forking && identity !== null ? (
        <ForkDialog
          parent={home.repo}
          defaults={{ defaultBranch: home.defaultBranch, description: home.description }}
          owner={identity}
          onClose={() => setForking(false)}
          then={(f) => forkEditHref(f, path)}
          lead={`To suggest a change to ${home.repo.name}, fork it first. ${path} then opens in your fork's editor, and your commit becomes a pull request here.`}
        />
      ) : null}
    </>
  )
}
