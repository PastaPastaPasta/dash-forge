'use client'

/**
 * A fork whose default branch never arrived (the tab closed, or a write failed part-way): it
 * looks like an empty repo, but its code is one step away. A fork writes its default branch last
 * (`lib/repo/fork.ts`), so a missing one means the copy did not finish. The owner gets one button
 * that finishes it; anyone else gets the original.
 */

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { GitFork } from 'lucide-react'

import { Button, buttonClass } from '@/components/ui/button'
import { ErrorState, LoadingBlock } from '@/components/ui/states'
import { ForkDialog } from '@/components/repo/fork-button'
import { useAuth } from '@/contexts/auth-context'
import { useAsync } from '@/hooks/use-async'
import { repoHref } from '@/hooks/use-query-param'
import type { ReloadHome } from '@/hooks/use-repo'
import { useSdk } from '@/hooks/use-sdk'
import { useWriteGuard } from '@/hooks/use-write-guard'
import { readForkParent, readSyncManifests, readTipToCopy, repoKey, watchForkRun } from '@/lib/repo'
import { neverPushed, type RepoHome } from '@/lib/view'

/** `otherwise`: what the page shows of a repo with no default branch; also when the parent has none to copy. */
export function UnfinishedFork({ home, reload, otherwise }: { home: RepoHome; reload?: ReloadHome; otherwise: JSX.Element }): JSX.Element {
  const { sdk, ready } = useSdk()
  const { identity } = useAuth()
  const guard = useWriteGuard()
  const [open, setOpen] = useState(false)
  const isPublic = home.repo.visibility === 'public'
  const mine = identity === home.repo.ownerId
  /** The parent, when it has the branch this fork lacks; `stuck`, for the owner: some of its packs have no copy a fork can point at. */
  const source = useAsync(
    async () => {
      // The config is the last thing a new fork's set-up writes.
      const setUp = home.config !== null
      const parent = await readForkParent(sdk!, home.repo)
      if (parent === null) return null
      const [tip, plan] = await Promise.all([readTipToCopy(sdk!, parent, home.defaultBranch), mine && setUp ? readSyncManifests(sdk!, home.repo, parent).catch(() => null) : null])
      return tip === null ? null : { parent, stuck: plan !== null && plan.unreferenceable.length > 0 }
    },
    [ready, repoKey(home.repo), home.defaultBranch, mine, home.config !== null],
    { enabled: ready && sdk !== null && isPublic },
  )
  // The run may still be going, in another tab or behind this page (the reader pressed Back).
  const [running, setRunning] = useState(false)
  const latest = useRef(reload)
  latest.current = reload
  const { repo } = home
  useEffect(() => {
    setRunning(false)
    return watchForkRun(repo, (on) => {
      setRunning(on)
      if (!on) void latest.current?.({ quiet: true })
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key names the repo
  }, [repoKey(repo)])
  if (!isPublic) return otherwise
  if (!source.settled) return <LoadingBlock label="Reading this fork" />
  if (source.error !== null) return <ErrorState message={source.error} cause={source.cause} onRetry={source.reload} />
  if (source.data === null) return otherwise
  const { parent, stuck } = source.data

  const original = repoHref('/repo', { owner: parent.ownerId, name: parent.name })
  const empty = neverPushed(home)
  return (
    <div className="space-y-4">
      <section aria-labelledby="unfinished-fork-heading" className="rounded-lg border border-anvil-200 bg-white p-5 dark:border-anvil-750 dark:bg-anvil-900" data-testid="unfinished-fork">
        <div className="mb-2 flex items-center gap-2">
          <GitFork className="h-5 w-5 text-fg-muted" aria-hidden />
          <h2 id="unfinished-fork-heading" className="text-prose">
            {running && !open ? `Copying ${parent.name}…` : "This fork isn't finished"}
          </h2>
        </div>
        <p className="text-dense text-anvil-600 dark:text-anvil-300">
          {running && !open ? 'The copy is running in this browser. Keep its tab open; this page updates when it is done.' : mine && stuck ? `Copying ${parent.name} stopped part-way, and it can't be finished here: some of ${parent.name}'s code has no stored copy a fork can use. Push the code from a clone instead.` : mine ? `Copying ${parent.name} stopped part-way. Pick up where it left off: nothing is paid for twice.` : `${parent.name} has not been fully copied here yet. All of its code is in the original.`}
        </p>
        {(running && !open) || (mine && stuck) ? null : (
          <div className="mt-3">
            {mine ? (
              <Button
                variant="primary"
                disabled={guard.disabledReason !== null}
                title={guard.disabledReason ?? undefined}
                onClick={() => {
                  if (guard.check(0, 'core', 'finish this fork')) setOpen(true)
                }}
              >
                Finish the fork
              </Button>
            ) : (
              <Link href={original} className={buttonClass({ variant: 'primary' })}>
                Open the original
              </Link>
            )}
          </div>
        )}
      </section>
      {mine || !empty ? (
        <details className="text-dense" open={mine && stuck}>
          <summary className="hit-area w-fit cursor-pointer select-none text-anvil-600 hover:text-anvil-900 dark:text-anvil-300 dark:hover:text-anvil-50">
            {empty ? 'Push your own code instead' : 'See what is here so far'}
          </summary>
          <div className="mt-3">{otherwise}</div>
        </details>
      ) : null}
      {open && mine ? (
        <ForkDialog
          parent={parent}
          defaults={{ defaultBranch: home.defaultBranch, description: '' }}
          owner={home.repo.ownerId}
          onClose={() => setOpen(false)}
          finish={{ name: home.repo.name, onDone: () => void reload?.({ quiet: true }) }}
        />
      ) : null}
    </div>
  )
}
