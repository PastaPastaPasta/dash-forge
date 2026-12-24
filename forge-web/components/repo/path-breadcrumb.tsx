'use client'

/** PathBreadcrumb — repo-root → nested path crumbs, each a link back up the tree. */

import Link from 'next/link'
import { repoHref, type RepoAddress } from '@/hooks/use-query-param'
import { cn } from '@/lib/utils'

/** In a header row with the branch switcher and actions: on a phone the path takes the line under both. */
export const PATH_UNDER_ON_PHONES = 'order-last basis-full sm:order-none sm:basis-auto'

export function PathBreadcrumb({
  addr,
  path,
  refParam = '',
  className,
}: {
  addr: RepoAddress
  path: string
  /** The `?ref=` selection to carry up the crumb links ('' = default branch, omitted). */
  refParam?: string
  className?: string
}): JSX.Element {
  const segments = path.split('/').filter((s) => s.length > 0)
  const refExtra: Record<string, string> = refParam ? { ref: refParam } : {}
  return (
    <nav className={cn('flex flex-wrap items-center gap-1 text-prose', className)} aria-label="Path">
      <Link href={repoHref('/repo', addr, refExtra)} className="hit-area font-mono font-semibold text-forge-700 hover:underline dark:text-forge-400">
        {addr.name}
      </Link>
      {segments.map((seg, i) => {
        const sub = segments.slice(0, i + 1).join('/')
        const isLast = i === segments.length - 1
        return (
          <span key={sub} className="flex items-center gap-1">
            <span className="text-anvil-300 dark:text-anvil-600" aria-hidden>/</span>
            {isLast ? (
              <span className="font-mono text-anvil-800 dark:text-anvil-100">{seg}</span>
            ) : (
              <Link href={repoHref('/repo/tree', addr, { path: sub, ...refExtra })} className="hit-area font-mono text-forge-700 hover:underline dark:text-forge-400">
                {seg}
              </Link>
            )}
          </span>
        )
      })}
    </nav>
  )
}
