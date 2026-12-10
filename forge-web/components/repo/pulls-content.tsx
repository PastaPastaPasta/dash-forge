'use client'

/**
 * PullsContent — the PR list (L-44), at parity with the Issues list: Open / Merged / Closed tabs
 * with exact counts, filters for label, author and assignee, sort, a search box with the Issues
 * qualifiers (plus `is:merged`), pages of {@link PULL_PAGE_SIZE}, label chips, assignees and
 * comment counts. Everything the list shows is in the URL, so a reload or a shared link shows the
 * same list.
 *
 * Reads go through the pull index (`lib/repo/pull-index`): one composite for the newest 100 PRs,
 * their comment counts and author names, the labels and the first feed page, and one proved sum
 * of their transitions for their states; the rest of the feed once per repo (shared with the
 * issue index); keyset composites of 100 for later pages (L-77). The tab counts are the proved
 * totals. The search box and filters are the Issues list's (`./list-controls`). Once the page is
 * shown, each row's head gets its CI status dot (`./check-dot`: three proved counts for the page, plus a run read per head whose re-runs disagree).
 *
 * "New pull request" opens `/repo/pulls/new` to propose an already-pushed branch; on a fork, the
 * parent's form, with the fork's default branch as the head (QW3-012).
 */

import { PrivateComposeNote, privateComposeBlock } from '@/components/repo/private-compose'
import { Byline } from '@/components/repo/byline'
import { useMirrorTrust } from '@/hooks/use-mirror-trust'
import { trustedOrigin } from '@/lib/repo/provenance'
import { useMemo, useState } from 'react'
import { HiddenRowMark, HiddenThreadsToggle, useHiddenThreads } from '@/components/repo/moderation'
import Link from 'next/link'
import { GitMerge, GitPullRequest, GitPullRequestClosed, X } from 'lucide-react'
import { pullStateView } from '@/components/repo/pull-state'
import type { RepoHome } from '@/lib/view'
import { ARCHIVED_REASON, branchName } from '@/lib/view'
import {
  PULL_PAGE_SIZE,
  emptyPullsBody,
  hasPullFilters,
  parsePullQuery,
  parsePullSearch,
  pullDroppedReason,
  pullQueryParams,
  pullSubmitBase,
  pullSearchText,
  unresolvedPullQualifiers,
  type PullListQuery,
} from '@/lib/view/pull-query'
import { queryPulls, contentKey, repoContractIds, rowFiltersOf, type PullListPage, type PullRow, type PullSelection } from '@/lib/repo'
import { pastLastPage } from '@/lib/view/issue-query'
import { useSdk } from '@/hooks/use-sdk'
import { useAsync } from '@/hooks/use-async'
import { useMembersOnlyComments } from '@/hooks/use-members-only-comments'
import { useAuth } from '@/contexts/auth-context'
import { useRepoWriteGeneration } from '@/hooks/use-repo-chrome'
import { useRepoTotals } from '@/components/repo/use-repo-totals'
import { useMilestones } from '@/components/repo/use-milestones'
import { TriageNav } from '@/components/repo/triage-nav'
import { BulkBar, BulkRowCheckbox, useBulkAllowed, useBulkHold, useBulkSelection } from '@/components/repo/bulk-actions'
import {
  AuthorLoginNote,
  CommentCount,
  DroppedNote,
  FilterBar,
  filterCount,
  LabelChipFilter,
  LabelFilter,
  LabelsIncompleteNote,
  MilestoneFilter,
  Pager,
  PastLastPage,
  PersonFilter,
  RowLink,
  SearchBox,
  SearchedNote,
  SortSelect,
  StateTab,
  StateTabs,
  budgetEmptyTitle,
  readingLabel,
  tabCount,
  MembersOnlyShare,
  useAutoReadOn,
  useListQuery,
  useReadProgress,
  type ListGrammar,
} from '@/components/repo/list-controls'
import { AssigneeAvatars } from '@/components/repo/issue-bits'
import { CheckDot, useCheckOutcomes } from '@/components/repo/check-dot'
import { HiddenNote } from '@/components/repo/hidden-note'
import { MirrorNote } from '@/components/repo/mirror-note'
import { EmptyState, ErrorState, ListLoading } from '@/components/ui/states'
import { Button } from '@/components/ui/button'
import { repoHref, type RepoAddress } from '@/hooks/use-query-param'
import { cn } from '@/lib/utils'
import { contributeHref, forkHeadBranch, useForkParent } from '@/components/repo/fork-contribute'
import { RecentPushBanner } from '@/components/repo/recent-push-banner'

/** The PR list's search grammar (`lib/view/pull-query`): a submit keeps the state tab. */
const PULL_GRAMMAR: ListGrammar<PullListQuery> = {
  text: pullSearchText,
  parse: parsePullSearch,
  unresolved: unresolvedPullQualifiers,
  submitBase: pullSubmitBase,
}

function pullStatus(p: PullRow): { label: string; icon: JSX.Element; klass: string } {
  // State is the proved transition sum, even when the event feed (labels, assignees) was incomplete.
  const { label, Icon, klass } = pullStateView(p.state)
  return { label, icon: <Icon className="h-4 w-4" aria-hidden />, klass }
}

export function PullsContent({ home, addr }: { home: RepoHome; addr: RepoAddress }): JSX.Element {
  const { sdk, ready, network } = useSdk(repoContractIds(home.repo))
  const { identity } = useAuth()
  const generation = useRepoWriteGeneration(home.repo)
  const trust = useMirrorTrust(home.repo)
  const total = useRepoTotals(home.repo, 'pulls')
  const forkParent = useForkParent(home)
  const milestones = useMilestones(home.repo)

  // The list query lives in the URL (a reload or a shared link shows the same list).
  const { query, search } = useListQuery({ addr, parse: parsePullQuery, toParams: pullQueryParams, grammar: PULL_GRAMMAR, sdk, ready, network })
  const change = search.change

  // `me` needs a signed-in viewer; signed out, a `me` filter shows nothing rather than everything.
  const needsViewer = query.author === 'me' || query.assignee === 'me' || query.reviewRequested === 'me'
  // `author:<login>` matches only what a trusted mirror signed: the read waits for the trust set.
  const awaitingTrust = query.authorLogin !== null && trust === null
  // How many PRs a walk (a search, or "look through older") has read so far, while it reads.
  const { progress, track } = useReadProgress()
  // While a bulk batch runs, the list keeps its rows (each close re-reads it).
  const bulkHold = useBulkHold<PullListPage>()
  const { data: freshData, loading, error, reload } = useAsync<PullListPage>(
    (signal) => {
      const who = (v: string | null): string | null => (v === 'me' ? identity ?? '' : v)
      const selection: PullSelection = {
        state: query.state,
        labels: query.labels,
        author: who(query.author),
        assignee: who(query.assignee),
        sort: query.sort,
        text: query.q,
        page: query.page,
        pageSize: PULL_PAGE_SIZE,
        draft: query.draft,
        reviewRequested: who(query.reviewRequested),
        ...rowFiltersOf(query, trust),
      }
      return track(signal, (options) => queryPulls(sdk!, home.repo, selection, total, network, options))
    },
    // Not `total`: it arrives while page 1 reads, and the same query again reads on a load (a sort or
    // search would read two loads cold). The page's own proved count fills in for it.
    [ready, contentKey(home.repo), generation, JSON.stringify(query), identity ?? '', query.authorLogin !== null && trust !== null ? [...trust].sort().join(',') : null],
    { enabled: ready && sdk !== null && (!needsViewer || identity !== null) && !awaitingTrust },
  )

  const data = bulkHold.keep(freshData)
  // A sparse tab finding its older rows through the state scan reads on by itself (QW3-002).
  useAutoReadOn(data?.searchedOf, loading, reload)

  const labelDefs = useMemo(() => new Map((data?.labels ?? []).map((l) => [l.name, l])), [data])
  // The page's heads, for the status dots, read once the rows are shown. A row's head is the one
  // the list knows (the member feed's): a newer head the author pushed shows on the PR's page.
  const heads = useMemo(() => (data?.rows ?? []).map((p) => p.headOid), [data])
  const outcomes = useCheckOutcomes(home.repo, heads)
  // RC2 MOD: PRs a maintainer hid are left out of the list behind a toggle (counts stay as proved).
  const [showHidden, setShowHidden] = useState(false)
  const hiddenIds = useHiddenThreads(sdk, ready, home.repo, network, data?.rows)
  // A public thread's count includes its members-only comments, so the row says how many (DESIGN §4.1).
  const membersOnlyComments = useMembersOnlyComments(sdk, ready, home.repo, data?.rows)
  const rows = (data?.rows ?? []).filter((r) => showHidden || !hiddenIds.has(r.id))
  const hiddenOnPage = (data?.rows ?? []).filter((r) => hiddenIds.has(r.id)).length
  // Bulk close and label (members who may close and label; nothing read until they act).
  const bulkAllowed = useBulkAllowed(home)
  const bulkRows = useMemo(() => rows.map((r) => ({ id: r.id, number: r.number, title: r.title, author: r.author, open: r.state.open, merged: r.state.merged, labels: r.state.labels })), [rows])
  const bulk = useBulkSelection(bulkRows)
  const archived = home.config?.archived === true
  const composeBlock = archived ? ARCHIVED_REASON : privateComposeBlock(home)
  const filtered = hasPullFilters(query)
  const lastPage = data !== null && data.rows.length === 0 ? pastLastPage(query.page, data.matching, PULL_PAGE_SIZE) : null
  const counts = data?.counts
  const settled = counts?.merged != null && counts.closed != null ? counts.merged + counts.closed : null

  return (
    <div>
      <RecentPushBanner home={home} addr={addr} className="mb-3" />
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <SearchBox id="pull-search" label="Search pull requests" search={search} placeholder="is:open label:bug author:@me" />
        <TriageNav addr={addr} />
        {composeBlock !== null ? (
          <Button variant="primary" size="sm" disabled title={composeBlock} aria-describedby={archived ? undefined : 'pull-compose-block'} data-testid={archived ? 'new-pull-archived' : undefined}>
            <GitPullRequest className="h-3.5 w-3.5" aria-hidden /> New pull request
          </Button>
        ) : (
          <Link
            // A fork proposes to its parent, as on GitHub (QW3-012); the form there offers this fork's branches.
            href={forkParent !== null ? contributeHref(forkParent, home.repo, forkHeadBranch(home)) : repoHref('/repo/pulls/new', addr)}
            className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md bg-forge-700 px-2.5 text-dense font-medium text-white hover:bg-forge-800 coarse:h-11"
          >
            <GitPullRequest className="h-3.5 w-3.5" aria-hidden /> New pull request
          </Link>
        )}
      </div>
      {composeBlock !== null && !archived ? <div id="pull-compose-block"><PrivateComposeNote reason={composeBlock} /></div> : null}
      <DroppedNote search={search} reason={pullDroppedReason(search.dropped, search.notFound)} testId="pull-search-dropped" />
      <AuthorLoginNote login={query.authorLogin} notFound={search.notFound} />

      <MirrorNote home={home} kind="pull" />

      {filtered ? (
        <button
          type="button"
          onClick={search.clear}
          className="mb-3 inline-flex items-center gap-1 text-dense text-anvil-500 hover:text-forge-700 dark:text-anvil-400 dark:hover:text-forge-400"
        >
          <X className="h-3.5 w-3.5" aria-hidden /> Clear filters
        </button>
      ) : null}

      <div className="overflow-hidden rounded-lg border border-anvil-200 dark:border-anvil-800">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-anvil-200 bg-anvil-50 px-4 py-2 dark:border-anvil-800 dark:bg-anvil-900">
          {bulkAllowed ? <BulkBar kind="pull" home={home} rows={bulkRows} selection={bulk} labels={(data?.labels ?? []).filter((l) => !l.retired)} onWritten={reload} onBusy={bulkHold.setBusy} /> : null}
          <StateTabs label="Pull request state">
            <StateTab
              active={query.state === 'open'}
              fallbackTabStop={query.state !== 'open' && query.state !== 'merged' && query.state !== 'closed' && query.state !== 'all'}
              onClick={() => change({ state: 'open' })}
            >
              <GitPullRequest className="h-3.5 w-3.5" aria-hidden /> {tabCount(counts?.open)}Open<MembersOnlyShare n={data?.membersOnly?.open} letters={data?.membersOnly?.lettersOpen} />
            </StateTab>
            <StateTab active={query.state === 'merged'} onClick={() => change({ state: 'merged' })}>
              <GitMerge className="h-3.5 w-3.5" aria-hidden /> {tabCount(counts?.merged)}Merged
            </StateTab>
            <StateTab active={query.state === 'closed'} onClick={() => change({ state: 'closed' })}>
              <GitPullRequestClosed className="h-3.5 w-3.5" aria-hidden /> {tabCount(counts?.closed)}Closed
            </StateTab>
            <StateTab active={query.state === 'all'} onClick={() => change({ state: 'all' })}>
              All
            </StateTab>
          </StateTabs>
          <FilterBar
            active={filterCount({ ...query, sort: 'newest' })}
            sort={<SortSelect id="pull-sort" value={query.sort} onChange={(sort) => change({ sort })} />}
          >
            <LabelFilter labels={data?.labels ?? []} selected={query.labels} onChange={(labels) => change({ labels })} />
            <MilestoneFilter milestones={milestones.data} value={query.milestone} none={query.noMilestone} onChange={(c) => change(c)} />
            <PersonFilter label="Author" value={query.author} signedIn={identity !== null} onChange={(author) => change({ author, authorLogin: null })} />
            <PersonFilter label="Assignee" value={query.assignee} signedIn={identity !== null} allowNone onChange={(assignee) => change({ assignee })} />
          </FilterBar>
        </div>

        {needsViewer && identity === null ? (
          <p className="px-4 py-6 text-dense text-anvil-500 dark:text-anvil-400">Sign in to filter by your own pull requests, assignments and review requests.</p>
        ) : ((loading || awaitingTrust) && !data) || (data !== null && data.rows.length === 0 && data.searchedOf?.auto) ? (
          <ListLoading label={readingLabel('pull requests', progress ?? data?.searchedOf?.searched ?? null, total)} onRetry={reload} />
        ) : error ? (
          <div className="p-4"><ErrorState message={error} onRetry={reload} /></div>
        ) : lastPage !== null ? (
          <PastLastPage page={query.page} last={lastPage} onPage={(page) => change({ page })} />
        ) : data !== null && data.rows.length === 0 && data.searchedOf?.more ? (
          // The page stopped at its read budget before reaching any: there are older ones to read.
          <EmptyState icon={GitPullRequest} title={budgetEmptyTitle(query.page, data.searchedOf.searched, 'pull requests', query.sort === 'oldest')} body={query.sort === 'oldest' ? 'Newer ones are not read yet.' : 'Older ones are not read yet.'} />
        ) : data !== null && data.rows.length === 0 ? (
          <EmptyState
            icon={GitPullRequest}
            title={filtered ? 'No pull requests match' : query.state === 'all' ? 'No pull requests yet' : `No ${query.state} pull requests`}
            body={emptyPullsBody(filtered, query.state, settled)}
            action={filtered && query.state !== 'all' ? <Button onClick={() => change({ state: 'all' })} data-testid="pulls-search-all">Search all pull requests</Button> : undefined}
          />
        ) : (
          <>
          <HiddenThreadsToggle count={hiddenOnPage} shown={showHidden} onToggle={() => setShowHidden((s) => !s)} noun="pull request" />
          <ul aria-label="Pull requests" aria-busy={loading}>
            {rows.map((p) => {
              const st = pullStatus(p)
              return (
                <li key={p.id} className="flex items-start gap-3 border-b border-anvil-100 px-4 py-3 last:border-b-0 hover:bg-anvil-50 dark:border-anvil-850 dark:hover:bg-anvil-900" data-testid="pull-row" data-number={p.number}>
                  {bulkAllowed ? <BulkRowCheckbox kind="pull" number={p.number} checked={bulk.selected.has(p.id)} onChange={(on) => bulk.toggle(p.id, on)} /> : null}
                  <span className={cn('mt-0.5 shrink-0', st.klass)}>{st.icon}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <RowLink href={repoHref('/repo/pull', addr, { number: String(p.number) })} title={p.title} type="patch" {...(p.audience ? { audience: p.audience } : {})} {...(p.membersOnly ? { membersOnly: true } : {})} writtenWhilePrivate={p.writtenWhilePrivate === true} />
                      <CheckDot counts={outcomes.get(p.headOid)} />
                      {p.state.labels.map((l) => (
                        <LabelChipFilter key={l} name={l} def={labelDefs.get(l)} selected={query.labels} onChange={(labels) => change({ labels })} />
                      ))}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-anvil-500 dark:text-anvil-400">
                      <span className="font-mono">#{p.number}</span>
                      {p.membersOnly ? <span>{st.label} · opened by</span> : <span>{st.label} · into <span className="font-mono">{branchName(p.mergeBaseRefName) || '?'}</span> · opened by</span>}
                      <Byline author={p.author} createdAt={p.createdAt} origin={trustedOrigin(p.origin, p.author, trust)} link={false} />
                      <HiddenRowMark hidden={hiddenIds.get(p.id)} />
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-3 pt-0.5">
                    <AssigneeAvatars ids={p.state.assignees} />
                    <CommentCount n={p.comments} membersOnly={p.membersOnly || p.audience === 'members' ? p.comments ?? 0 : membersOnlyComments.get(p.id) ?? 0} />
                  </div>
                </li>
              )
            })}
          </ul>
          </>
        )}
      </div>

      <SearchedNote searchedOf={data?.searchedOf} noun="pull requests" onMore={reload} oldest={query.sort === 'oldest'} reading={loading ? progress ?? data?.searchedOf?.searched ?? 0 : null} />
      <LabelsIncompleteNote complete={data?.labelsComplete} />
      {data !== null && !data.stateComplete ? (
        <p className="mt-2 text-[12px] text-caution-700 dark:text-caution-400">
          Forge couldn&apos;t read the full history of some pull requests. Their labels and assignees may be out of date.
        </p>
      ) : null}

      <Pager label="Pull request pages" page={query.page} hasNext={data?.hasNext ?? false} matching={data?.matching ?? null} pageSize={PULL_PAGE_SIZE} onPage={(page) => change({ page })} />

      <HiddenNote hidden={data?.hidden ?? 0} what="pull request" home={home} by={data?.hiddenBy} />
    </div>
  )
}
