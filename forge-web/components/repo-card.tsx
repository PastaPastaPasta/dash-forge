'use client'

/**
 * RepoCard — a discovery/profile row: a repo with its provable star count and issue total
 * (open and closed) when read.
 */

import type { ReactNode } from 'react'
import Link from 'next/link'
import { GitBranch, Lock, MessageSquare, Star } from 'lucide-react'
import type { DiscoveredRepo } from '@/lib/view'
import { plural, shortIdentity, timeAgo } from '@/lib/view'
import { repoHref } from '@/hooks/use-query-param'
import { Author } from '@/components/author'
import { orgOwnerName } from '@/components/org/owner-chip'
import { DEFAULT_NETWORK } from '@/lib/constants'
import { listedOrgName } from '@/lib/view/listed-orgs'

/** A description's identity and repo ids (a fork's "fork of <44-char id>/name") shortened, as the owner chip shows them (QW-045). */
export function shortenIds(text: string): string {
  return text.replace(/\b[1-9A-HJ-NP-Za-km-z]{43,44}\b/g, (id) => shortIdentity(id))
}

export function RepoCard({
  repo,
  showOwner = true,
  badge,
}: {
  /** `ownerName`: a last-seen card's owner as it showed (`lib/view/seen-repos.ts`). */
  repo: DiscoveredRepo & { readonly ownerName?: string }
  /** False on the owner's own profile, where every card's owner is the page's (L-86). */
  showOwner?: boolean
  /** Optional right-aligned header badge (e.g. a ranked Explore row's `#1 · 5 stars`). */
  badge?: ReactNode
}): JSX.Element {
  // Every card pins the repo it shows by its repo id, so another repo answering to the same
  // owner and name can never stand in for it.
  const href = repoHref('/repo', { owner: repo.ownerId, name: repo.slug, repoId: repo.key })
  return (
    <div data-repo-key={repo.key} className="group flex h-full flex-col rounded-lg border border-anvil-200 bg-white p-4 transition-colors hover:border-forge-400/60 dark:border-anvil-800 dark:bg-anvil-900">
      <div className="flex items-center gap-2">
        {repo.visibility === 'private' ? (
          <Lock className="h-4 w-4 shrink-0 text-anvil-500 dark:text-anvil-400" aria-hidden />
        ) : (
          <GitBranch className="h-4 w-4 shrink-0 text-anvil-500 dark:text-anvil-400" aria-hidden />
        )}
        <Link href={href} className="min-w-0 truncate font-mono text-prose text-anvil-900 hover:text-forge-800 coarse:-my-3 coarse:min-w-11 coarse:py-3 dark:text-anvil-50 dark:hover:text-forge-400">
          {repo.name}
        </Link>
        {repo.visibility === 'private' ? (
          <span className="shrink-0 rounded bg-anvil-100 px-1.5 py-0.5 text-[11px] text-fg-muted dark:bg-anvil-800">Private</span>
        ) : null}
        {repo.role || badge ? (
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            {repo.role ? (
              <span className="rounded bg-forge-500/10 px-1.5 py-0.5 text-[11px] text-forge-800 dark:text-forge-300">
                {repo.role}
              </span>
            ) : null}
            {badge}
          </span>
        ) : null}
      </div>
      {repo.description ? (
        <p className="mt-2 line-clamp-2 text-anvil-600 dark:text-anvil-400" title={repo.description}>
          {shortenIds(repo.description)}
        </p>
      ) : (
        <p className="mt-2 italic text-anvil-500 dark:text-anvil-400">No description</p>
      )}
      <div className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-1 pt-3 text-[12px] text-anvil-500 dark:text-anvil-400">
        {/* An organization owner by the name its list read with the repos (no read per card). */}
        {showOwner ? <Author identityId={repo.ownerId} fallbackName={orgOwnerName(listedOrgName(DEFAULT_NETWORK, repo.ownerId), repo.ownerId)} seenName={repo.ownerName} /> : null}
        {typeof repo.pushedAt === 'number' ? (
          <span title="Newest push">{showOwner ? '· ' : ''}pushed {timeAgo(repo.pushedAt)}</span>
        ) : repo.createdAt ? (
          <span title="Created">{showOwner ? '· ' : ''}created {timeAgo(repo.createdAt)}</span>
        ) : null}
        {typeof repo.stars === 'number' ? (
          <span className="inline-flex items-center gap-1" title="Stars (provable count)" data-testid="repo-stars" data-stars={repo.stars}>
            <Star className="h-3 w-3" aria-hidden /> {repo.stars}
            {/* QW2-065: "1 star", not "1 stars". */}
            <span className="sr-only">{repo.stars === 1 ? 'star' : 'stars'}</span>
          </span>
        ) : null}
        {/* A total (the countable index), open and closed alike: so the Issues tab's neutral
            icon and the word "issues", never the open-state dot beside a number that is not
            the open count. */}
        {typeof repo.issues === 'number' ? (
          <span className="inline-flex items-center gap-1" title="Issues ever opened, open or closed (provable count)">
            {/* Visibly a total (L-85): the Issues tab counts open ones, so a bare "15 issues"
                beside a tab reading 13 looked wrong. */}
            <MessageSquare className="h-3 w-3" aria-hidden /> {plural(repo.issues, 'issue')} total
          </span>
        ) : null}
      </div>
    </div>
  )
}
