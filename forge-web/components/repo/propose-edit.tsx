'use client'

/**
 * Edit for a reader who can't push to a public repo, as GitHub's pencil: the file opens in the
 * reader's fork of it (forked first when they have none), where a new branch is proposed back.
 */

import { useState } from 'react'
import Link from 'next/link'
import { Pencil } from 'lucide-react'

import { findForks, type RepoRef } from '@/lib/repo'
import type { RepoHome } from '@/lib/view'
import { useAuth } from '@/contexts/auth-context'
import { useAsync } from '@/hooks/use-async'
import { repoHref } from '@/hooks/use-query-param'
import { useSdk } from '@/hooks/use-sdk'
import { useWriteGuard } from '@/hooks/use-write-guard'
import { ForkDialog } from '@/components/repo/fork-button'

/** The file's editor in `fork` (its default branch). */
export function forkEditHref(fork: { readonly owner: string; readonly name: string }, path: string): string {
  return repoHref('/repo/edit', { owner: fork.owner, name: fork.name }, { path })
}

/** The viewer's forks of `repo`, oldest first: null while read or signed out. */
function useOwnForks(repo: RepoRef): readonly RepoRef[] | null {
  const { sdk, ready } = useSdk()
  const { identity } = useAuth()
  const { data } = useAsync(() => findForks(sdk!, repo.forge, repo.repoId, identity!), [ready, repo.repoId, identity ?? ''], {
    enabled: ready && sdk !== null && identity !== null && repo.visibility === 'public',
  })
  return identity === null ? null : (data ?? null)
}

export function ProposeEditButton({ home, path, className }: { home: RepoHome; path: string; className: string }): JSX.Element | null {
  const { identity } = useAuth()
  const guard = useWriteGuard()
  const forks = useOwnForks(home.repo)
  const [forking, setForking] = useState(false)
  const title = `Edit ${path} in your fork and propose the change`
  const fork = forks?.[0]
  if (fork !== undefined) {
    return (
      <Link href={forkEditHref({ owner: fork.ownerId, name: fork.name }, path)} className={className} title={title} data-testid="blob-propose-edit">
        <Pencil className="h-3.5 w-3.5" aria-hidden /> Edit
      </Link>
    )
  }
  // Signed in, the viewer's forks are read first: no fork dialog for someone who has one.
  if (identity !== null && forks === null) return null
  return (
    <>
      <button
        type="button"
        className={className}
        title={title}
        data-testid="blob-propose-edit"
        onClick={() => {
          if (guard.check(0, 'core', 'edit this file')) setForking(true)
        }}
      >
        <Pencil className="h-3.5 w-3.5" aria-hidden /> Edit
      </button>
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
