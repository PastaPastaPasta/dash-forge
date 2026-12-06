'use client'

/**
 * The search results (`/explore/?q=`, where the header's Enter goes): the profile the text names
 * exactly, the organizations remembered here that it matches, and the repos (see
 * {@link repoResults}). Nothing found says so, with one next step; a read that failed is never
 * reported as "no results".
 */

import Link from 'next/link'
import { Search, User, Users } from 'lucide-react'
import type { ReactNode } from 'react'

import { RepoCard } from '@/components/repo-card'
import { Button } from '@/components/ui/button'
import { ErrorState, Spinner } from '@/components/ui/states'
import type { DiscoveredRepo } from '@/lib/view/discovery'
import { identityHref } from '@/lib/view/profile-links'
import { shortIdentity } from '@/lib/view'
import type { SearchTerms } from '@/lib/view/search'

export interface SearchRepos {
  readonly rows: readonly DiscoveredRepo[]
  /** Every read the repo results depend on has answered (or failed). */
  readonly settled: boolean
  /** The name index's first page arrived (so a failure is a later page's, retried by loadMore). */
  readonly firstPageRead: boolean
  /** A list matched inside (mine, recent) could not be read: names containing the text may be missing. */
  readonly incomplete: boolean
  readonly loading: boolean
  readonly error: string | null
  readonly hasMore: boolean
  loadMore: () => void
  reload: () => void
}

export interface SearchProfile {
  /** The identity the text names (a DPNS name, or the id itself), or null. */
  readonly id: string | null
  readonly settled: boolean
  readonly error: string | null
  reload: () => void
}

export interface SearchOrg {
  readonly orgId: string
  readonly label: string
}

const H3 = 'mb-2 flex items-center gap-1.5 text-dense font-semibold text-anvil-700 dark:text-anvil-200'

export function SearchResults({
  terms,
  repos,
  profile,
  orgs,
  onClear,
  repoNote,
}: {
  terms: SearchTerms
  repos: SearchRepos
  profile: SearchProfile
  /** The organizations matched, or null where organizations are off (mainnet). */
  orgs: readonly SearchOrg[] | null
  onClear: () => void
  /** Said above the repo cards (a read that came back partial). */
  repoNote?: ReactNode
}): JSX.Element {
  const id = 'explore-search-results-title'
  const settled = repos.settled && profile.settled
  const failed = repos.error !== null || repos.incomplete || profile.error !== null
  const found = repos.rows.length + (profile.id === null ? 0 : 1) + (orgs?.length ?? 0)
  const nothing = settled && !failed && found === 0 && !repos.hasMore
  return (
    <section aria-labelledby={id} data-testid="explore-search-results" className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id={id} className="flex items-center gap-2 text-lg">
          <Search className="h-4 w-4 text-fg-muted" aria-hidden /> Results for “{terms.text}”
        </h2>
        {settled ? null : <Spinner label="Searching" />}
      </div>

      {orgs !== null && orgs.length > 0 ? (
        <div data-testid="search-orgs">
          <h3 className={H3}>
            <Users className="h-3.5 w-3.5" aria-hidden /> Organizations
          </h3>
          <ul className="flex flex-wrap gap-2">
            {orgs.map((o) => (
              <li key={o.orgId}>
                <Link href={`/org/?id=${encodeURIComponent(o.orgId)}`} className="hit-area font-medium text-forge-700 underline dark:text-forge-400">
                  {o.label || shortIdentity(o.orgId)}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {repos.rows.length > 0 || repos.hasMore || repos.error !== null ? (
        <div data-testid="search-repos">
          <h3 className={H3}>Repos</h3>
          {repoNote}
          {repos.rows.length > 0 ? (
            <div className="grid grid-cols-1 gap-3 sm:auto-rows-fr sm:grid-cols-2 lg:grid-cols-3">
              {repos.rows.map((r) => (
                <RepoCard key={r.key} repo={r} />
              ))}
            </div>
          ) : null}
          {repos.error !== null ? (
            <ErrorState message={repos.error} onRetry={repos.firstPageRead ? repos.loadMore : repos.reload} />
          ) : repos.hasMore ? (
            <Button className="mt-3" variant="outline" size="sm" onClick={repos.loadMore} loading={repos.loading}>
              Load more repos
            </Button>
          ) : null}
        </div>
      ) : null}

      {repos.incomplete ? (
        <p className="text-dense text-caution-700 dark:text-caution-400" data-testid="search-repos-incomplete">
          Couldn&apos;t read your repos and the newest repos, so names containing “{terms.text}” may be missing.
        </p>
      ) : null}

      {profile.id !== null ? (
        <div data-testid="search-profile">
          <h3 className={H3}>
            <User className="h-3.5 w-3.5" aria-hidden /> Profile
          </h3>
          <Link href={identityHref(profile.id)} className="hit-area font-medium text-forge-700 underline dark:text-forge-400">
            {terms.identityId !== null ? shortIdentity(profile.id) : `@${terms.dpnsLabel ?? terms.needle}`}
          </Link>
        </div>
      ) : profile.error !== null ? (
        <p className="text-dense text-caution-700 dark:text-caution-400" data-testid="search-profile-failed">
          Couldn&apos;t check the name @{terms.dpnsLabel}.{' '}
          <button type="button" className="hit-area underline" onClick={profile.reload}>
            Try again
          </button>
        </p>
      ) : null}

      {nothing ? (
        <p role="status" data-empty="true" className="rounded-lg border border-dashed border-anvil-300 px-4 py-3 text-dense text-anvil-600 dark:border-anvil-700 dark:text-anvil-300">
          No results for “{terms.text}”.{' '}
          <button type="button" className="hit-area text-forge-700 underline dark:text-forge-400" onClick={onClear}>
            Clear search
          </button>
        </p>
      ) : null}

      <details className="text-[12px] text-anvil-500 dark:text-anvil-400">
        <summary className="w-fit cursor-pointer hover:text-anvil-700 coarse:inline-flex coarse:min-h-11 coarse:items-center dark:hover:text-anvil-200">What is searched</summary>
        <p className="mt-1 max-w-2xl">
          Repos whose name starts with the text (the repo name index), and repos you own or write to, or recently created, whose name
          contains it. A profile when the text is exactly its Dash name.
          {orgs === null ? '' : ' Organizations you belong to, remembered in this browser.'} Descriptions and code are not searched.
        </p>
      </details>
    </section>
  )
}
