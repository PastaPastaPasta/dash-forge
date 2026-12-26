'use client'

/**
 * IssuesContent — the issue list (`platform-parity-spec.md` §1.2): Open / Closed tabs with exact
 * counts, filters for label, milestone, author, assignee and "mentions me", sort, a search box
 * with GitHub's qualifiers (`lib/view/issue-query`), pages of 50 past the first 100 issues, label
 * chips and assignee avatars.
 * Everything the list shows is in the URL (D-913), so a reload or a shared link shows the same.
 *
 * Reads go through the issue index (`lib/repo/issue-index`): one composite for the first 100
 * issues, their comment counts and author names, the first feed and label pages; the rest of
 * the feed only when it is larger; keyset composites of 100 for later pages. State is the
 * FORGE_RULES fold of each issue's events. Composing an issue is an ungated author-owned write,
 * shown with its cost before signing.
 */

import { Byline } from '@/components/repo/byline'
import { useMirrorTrust } from '@/hooks/use-mirror-trust'
import { trustedOrigin } from '@/lib/repo/provenance'
import { useEffect, useMemo, useRef, useState } from 'react'
import { HiddenRowMark, HiddenThreadsToggle, useHiddenThreads } from '@/components/repo/moderation'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useSearchParams } from '@/hooks/use-route'
import { CheckCircle2, CircleDot, CircleSlash, MessageSquarePlus, Pin, X } from 'lucide-react'
import { STATE_TEXT } from '@/lib/design/state'
import { readCloseReasons } from '@/lib/repo/transitions'
import { closedSkipped } from '@/lib/view/close-reason'
import type { RepoHome } from '@/lib/view'
import { ARCHIVED_REASON, resolveDpnsName } from '@/lib/view'
import {
  ISSUE_PAGE_SIZE,
  droppedQualifiersReason,
  emptyIssuesBody,
  hasFilters,
  issueQueryParams,
  parseIssueQuery,
  parseSearchText,
  pastLastPage,
  searchSubmitBase,
  searchText,
  unresolvedQualifiers,
  BODY_MAX,
  utf8Length,
  type IssueListQuery,
} from '@/lib/view/issue-query'
import { createIssue, ensureStandardLabel, issueFirsts, offeredStandardLabels, queryIssues, readLabels, contentKey, repoContractIds, repoKey, rowFiltersOf, setLabel, standardLabelsToDefine, uniqueLabelNames, type IssueListPage, type IssueSelection, type LabelDef } from '@/lib/repo'
import { SupersededWriteError, UnconfirmedWriteError, previewCreate, sumPreviews } from '@/lib/sdk'
import { useWriteGuard } from '@/hooks/use-write-guard'
import { AudienceChip, AudienceWarnings, useAudienceWarnings, useComposerAudience, useMembersTexts, useQuoteGate } from '@/components/repo/audience'
import { useRepoWriteGeneration, useViewerRole } from '@/hooks/use-repo-chrome'
import { toast } from '@/hooks/use-toasts'
import { useIntent } from '@/hooks/use-intent'
import { useFirstWrite } from '@/hooks/use-first-write'
import { useSdk } from '@/hooks/use-sdk'
import { useOwnerName } from '@/components/org/owner-name'
import { ownerLabel } from '@/lib/page-title'
import { useAsync } from '@/hooks/use-async'
import { useMembersOnlyComments } from '@/hooks/use-members-only-comments'
import { useAuth } from '@/contexts/auth-context'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Field, fieldError, Input } from '@/components/ui/input'
import { CostPreview } from '@/components/ui/cost-preview'
import { EmptyState, ErrorState, ListLoading } from '@/components/ui/states'
import { HiddenNote } from '@/components/repo/hidden-note'
import { MirrorComposeHint, MirrorNote } from '@/components/repo/mirror-note'
import { useRepoLinks } from '@/components/repo/target-href'
import { AssigneeAvatars } from '@/components/repo/issue-bits'
import { MarkdownEditor, submitShortcut } from '@/components/repo/markdown-editor'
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
import { ContactLinks, TemplatePicker, useIssueChooser } from '@/components/repo/issue-templates'
import { SecurityHint } from '@/components/repo/security-policy'
import { IssueFormFields } from '@/components/repo/issue-form'
import { useRepoTotals } from '@/components/repo/use-repo-totals'
import { useMilestones } from '@/components/repo/use-milestones'
import { TriageNav } from '@/components/repo/triage-nav'
import { BulkBar, BulkRowCheckbox, useBulkAllowed, useBulkHold, useBulkSelection } from '@/components/repo/bulk-actions'
import { BodyCounter, SealedLimit, composeCost, privateComposeBlock } from '@/components/repo/private-compose'
import { useLongCompose } from '@/components/repo/long-body'
import type { RepoAddress } from '@/hooks/use-query-param'
import { repoHref, useParam, withTrailingSlash } from '@/hooks/use-query-param'
import { applyTemplate, type IssueTemplate } from '@/lib/view/issue-templates'
import { formBody, initialFormValues, missingAnswers, type FormValue } from '@/lib/view/issue-forms'
import { capabilitiesOf, whoCan } from '@/lib/rules/roles'
import { newIssueDraftKey, useDraftState } from '@/lib/view/draft-text'
import { membersChoiceOffered, quotesMembersText } from '@/lib/view/audience'
import { PinnedBadge } from '@/components/repo/pinned-badge'
import { IssueLabelsField } from '@/components/repo/issue-labels-field'

/** The Issues list's search grammar (`lib/view/issue-query`). */
const ISSUE_GRAMMAR: ListGrammar<IssueListQuery> = { text: searchText, parse: parseSearchText, unresolved: unresolvedQualifiers, submitBase: searchSubmitBase }

export function IssuesContent({ home, addr }: { home: RepoHome; addr: RepoAddress }): JSX.Element {
  const { sdk, ready, network } = useSdk(repoContractIds(home.repo))
  const { identity } = useAuth()
  const router = useRouter()
  // The composer has a URL, as GitHub's /issues/new (QW3-063): `?new=1` opens it, prefilled from
  // `title` and `body` as GitHub's are; opening and closing it change the URL.
  const composing = useParam('new') === '1'
  const prefill = { title: useParam('title'), body: useParam('body') }
  const searchParams = useSearchParams()
  // Set once a created issue opens: the composer's close must not replace that navigation.
  const leaving = useRef(false)
  const setComposing = (open: boolean): void => {
    if (leaving.current) return
    const q = new URLSearchParams(searchParams.toString())
    if (open) q.set('new', '1')
    else for (const k of ['new', 'title', 'body']) q.delete(k)
    const href = `${withTrailingSlash('/repo/issues')}?${q.toString()}`
    if (open) router.push(href, { scroll: false })
    else router.replace(href, { scroll: false })
  }
  const generation = useRepoWriteGeneration(home.repo)
  const trust = useMirrorTrust(home.repo)
  const totals = useRepoTotals(home.repo)
  const milestones = useMilestones(home.repo)
  // A private repo's issues are sealed on write (`lib/repo/private-writes.ts`); only a member
  // holding the current key can open one, and non-members see no button (ux-dx-spec §9).
  const canCompose = privateComposeBlock(home) === null
  const archived = home.config?.archived === true

  // The list query lives in the URL (a reload or a shared link shows the same list).
  const { query, search } = useListQuery({ addr, parse: parseIssueQuery, toParams: issueQueryParams, grammar: ISSUE_GRAMMAR, sdk, ready, network })
  const change = search.change

  // `me` needs a signed-in viewer; signed out, a `me` filter shows nothing rather than everything.
  const needsViewer = query.author === 'me' || query.assignee === 'me' || query.mentions
  // `author:<login>` matches only what a trusted mirror signed: until the trust set is read, every
  // row would fail it (an empty list, after walking every chunk), so the read waits for it.
  const awaitingTrust = query.authorLogin !== null && trust === null
  // How many issues a walk (a search, or "look through older") has read so far, while it reads.
  const { progress, track } = useReadProgress()
  // Pinned issues on a repo whose member-event feed is long are read when asked (QW3-003).
  const [pinsAsked, setPinsAsked] = useState(false)
  // Read by the list's read itself: asking re-reads with the list kept on screen, not reset.
  const pinsAskedRef = useRef(false)
  // While a bulk batch runs, the list keeps its rows (each close re-reads it).
  const bulkHold = useBulkHold<IssueListPage>()
  const { data: freshData, loading, error, reload } = useAsync<IssueListPage>(
    async (signal) => {
      const me = identity ?? ''
      const who = (v: string | null): string | null => (v === 'me' ? me : v)
      const selection: IssueSelection = {
        state: query.state,
        labels: query.labels,
        author: who(query.author),
        assignee: who(query.assignee),
        mentions: query.mentions ? { id: me, name: await resolveDpnsName(sdk!, me, network) } : null,
        sort: query.sort,
        text: query.q,
        page: query.page,
        pageSize: ISSUE_PAGE_SIZE,
        ...rowFiltersOf(query, trust),
      }
      return track(signal, (options) => queryIssues(sdk!, home.repo, selection, totals, network, { ...options, pins: pinsAskedRef.current }))
    },
    // Not `totals`: it arrives while page 1 reads, and the same query again reads on a load (a sort
    // or search would read two loads cold). The page's own proved count fills in for it.
    [ready, contentKey(home.repo), generation, JSON.stringify(query), identity ?? '', query.authorLogin !== null && trust !== null ? [...trust].sort().join(',') : null],
    { enabled: ready && sdk !== null && (!needsViewer || identity !== null) && !awaitingTrust },
  )

  const data = bulkHold.keep(freshData)
  // A sparse tab finding its older rows through the state scan reads on by itself (QW3-002).
  useAutoReadOn(data?.searchedOf, loading, reload)

  const labelDefs = useMemo(() => new Map((data?.labels ?? []).map((l) => [l.name, l])), [data])
  // Why each closed row was closed (QW-069): the grey "not planned" icon. One read of their
  // transitions; until it lands (or on a page of more than 100 closed rows) the plain icon shows.
  const closedRows = (data?.rows ?? []).filter((r) => !r.state.open).map((r) => ({ id: r.id, number: r.number }))
  const closedKey = closedRows.map((r) => r.id).join(',')
  const reasons = useAsync(() => readCloseReasons(sdk!, home.repo, closedRows), [ready, repoKey(home.repo), closedKey], {
    enabled: ready && sdk !== null && closedRows.length > 0,
  })
  // RC2 MOD: issues a maintainer hid are left out of the list behind a toggle (counts stay as proved).
  const [showHidden, setShowHidden] = useState(false)
  const hiddenIds = useHiddenThreads(sdk, ready, home.repo, network, data?.rows)
  // A public thread's count includes its members-only comments, so the row says how many (DESIGN §4.1).
  const membersOnlyComments = useMembersOnlyComments(sdk, ready, home.repo, data?.rows)
  // A pinned issue shows once, in the pinned cards over the list, not again as a row.
  const pinnedIds = useMemo(() => new Set((data?.pinned ?? []).map((p) => p.id)), [data])
  const rows = (data?.rows ?? []).filter((r) => (showHidden || !hiddenIds.has(r.id)) && !pinnedIds.has(r.id))
  const hiddenOnPage = (data?.rows ?? []).filter((r) => hiddenIds.has(r.id)).length
  const allPinned = rows.length === 0 && hiddenOnPage === 0 && (data?.rows ?? []).some((r) => pinnedIds.has(r.id))
  // Bulk close and label (members who may close and label; nothing read until they act).
  const bulkAllowed = useBulkAllowed(home)
  const bulkRows = useMemo(() => rows.map((r) => ({ id: r.id, number: r.number, title: r.title, author: r.author, open: r.state.open, merged: false, labels: r.state.labels })), [rows])
  const bulk = useBulkSelection(bulkRows)
  const empty = data !== null && data.rows.length === 0
  const filtered = hasFilters(query)
  const lastPage = empty ? pastLastPage(query.page, data?.matching ?? null, ISSUE_PAGE_SIZE) : null

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <SearchBox id="issue-search" label="Search issues" search={search} placeholder="is:open label:bug author:@me" />
        <TriageNav addr={addr} />
        {canCompose ? (
          <Button variant="primary" size="sm" onClick={() => setComposing(true)} disabled={archived} title={archived ? ARCHIVED_REASON : undefined}>
            <MessageSquarePlus className="h-3.5 w-3.5" aria-hidden /> New issue
          </Button>
        ) : null}
      </div>
      <DroppedNote search={search} reason={droppedQualifiersReason(search.dropped, search.notFound)} testId="issue-search-dropped" />
      {data?.reasonUnapplied ? (
        <p role="note" className="mb-3 text-[12px] text-caution-700 dark:text-caution-400" data-testid="reason-unapplied">
          Not applied: reason:. This repository has more closed issues than the list reads to find their close reasons.
        </p>
      ) : null}
      <AuthorLoginNote login={query.authorLogin} notFound={search.notFound} />

      <MirrorNote home={home} kind="issue" />

      {data && data.pinsUnread && query.page === 1 ? (
        <p className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="pins-unread">
          <Pin className="h-3.5 w-3.5" aria-hidden />
          <span>
            {!pinsAsked
              ? "This repository's activity log is long, so pinned issues are not checked on every load."
              : loading
                ? 'Checking for pinned issues…'
                : "This repository's activity log is too long to find its pinned issues."}
          </span>
          {pinsAsked ? null : (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                pinsAskedRef.current = true
                setPinsAsked(true)
                reload()
              }}
            >
              Check for pinned issues
            </Button>
          )}
        </p>
      ) : null}

      {data && data.pinned.length > 0 ? (
        <ul aria-label="Pinned issues" className="mb-3 grid grid-cols-1 gap-2 sm:grid-cols-3" data-testid="pinned-issues">
          {data.pinned.map((issue) => (
            <li key={issue.id} className="rounded-lg border border-anvil-200 px-3 py-2 dark:border-anvil-800" data-testid="pinned-issue" data-number={issue.number}>
              <p className="flex items-center gap-1.5 text-[11px] text-anvil-500 dark:text-anvil-400">
                <PinnedBadge /> <span className="font-mono">#{issue.number}</span> · {issue.state.open ? 'Open' : 'Closed'}
              </p>
              <Link href={repoHref('/repo/issue', addr, { number: String(issue.number) })} className="hit-area line-clamp-2 text-dense font-medium text-anvil-900 hover:text-forge-700 dark:text-anvil-50 dark:hover:text-forge-400">
                {issue.title || '(untitled)'}
              </Link>
              {issue.state.labels.length > 0 ? (
                <div className="mt-1 flex flex-wrap gap-1">
                  {issue.state.labels.map((l) => (
                    <LabelChipFilter key={l} name={l} def={labelDefs.get(l)} selected={query.labels} onChange={(labels) => change({ labels })} />
                  ))}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {filtered ? (
        <button
          type="button"
          onClick={search.clear}
          className="mb-3 inline-flex items-center gap-1 text-dense text-anvil-500 dark:text-anvil-400 hover:text-forge-700 dark:hover:text-forge-400"
        >
          <X className="h-3.5 w-3.5" aria-hidden /> Clear filters
        </button>
      ) : null}

      <div className="overflow-hidden rounded-lg border border-anvil-200 dark:border-anvil-800">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-anvil-200 bg-anvil-50 px-4 py-2 dark:border-anvil-800 dark:bg-anvil-900">
          {bulkAllowed ? <BulkBar kind="issue" home={home} rows={bulkRows} selection={bulk} labels={(data?.labels ?? []).filter((l) => !l.retired)} onWritten={reload} onBusy={bulkHold.setBusy} /> : null}
          <StateTabs label="Issue state">
            <StateTab active={query.state === 'open'} onClick={() => change({ state: 'open' })}>
              <CircleDot className="h-3.5 w-3.5" aria-hidden /> {tabCount(data?.openCount)}Open<MembersOnlyShare n={data?.membersOnly?.open} letters={data?.membersOnly?.lettersOpen} />
            </StateTab>
            <StateTab active={query.state === 'closed'} onClick={() => change({ state: 'closed' })}>
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden /> {tabCount(data?.closedCount)}Closed<MembersOnlyShare n={data?.membersOnly?.closed} letters={data?.membersOnly?.lettersClosed} />
            </StateTab>
            <StateTab active={query.state === 'all'} onClick={() => change({ state: 'all' })}>
              All
            </StateTab>
          </StateTabs>
          <FilterBar
            active={filterCount({ ...query, sort: 'newest' }) + (query.mentions ? 1 : 0)}
            sort={<SortSelect id="issue-sort" value={query.sort} onChange={(sort) => change({ sort })} />}
          >
            <LabelFilter labels={data?.labels ?? []} selected={query.labels} onChange={(labels) => change({ labels })} />
            <MilestoneFilter milestones={milestones.data} value={query.milestone} none={query.noMilestone} onChange={(c) => change(c)} />
            <PersonFilter
              label="Author"
              value={query.author}
              signedIn={identity !== null}
              onChange={(author) => change({ author, authorLogin: null })}
            />
            <PersonFilter
              label="Assignee"
              value={query.assignee}
              signedIn={identity !== null}
              allowNone
              onChange={(assignee) => change({ assignee })}
            />
            {identity !== null || query.mentions ? (
              <label className="inline-flex items-center gap-1.5 text-dense text-anvil-600 dark:text-anvil-300 coarse:min-h-11 coarse:min-w-11">
                <input
                  type="checkbox"
                  checked={query.mentions}
                  onChange={(e) => change({ mentions: e.target.checked })}
                  className="accent-forge-600"
                />
                Mentions me
              </label>
            ) : null}
          </FilterBar>
        </div>

        {needsViewer && identity === null ? (
          <p className="px-4 py-6 text-dense text-anvil-500 dark:text-anvil-400">Sign in to filter by your own issues, assignments and mentions.</p>
        ) : ((loading || awaitingTrust) && !data) || (empty && data?.searchedOf?.auto) ? (
          <ListLoading label={readingLabel('issues', progress ?? data?.searchedOf?.searched ?? null, totals)} onRetry={reload} />
        ) : error ? (
          <div className="p-4"><ErrorState message={error} onRetry={reload} /></div>
        ) : lastPage !== null ? (
          <PastLastPage page={query.page} last={lastPage} onPage={(page) => change({ page })} />
        ) : empty && data?.searchedOf?.more ? (
          // The page stopped at its read budget before reaching any: there are older ones to read.
          <EmptyState icon={CircleDot} title={budgetEmptyTitle(query.page, data.searchedOf.searched, 'issues', query.sort === 'oldest')} body={query.sort === 'oldest' ? 'Newer ones are not read yet.' : 'Older ones are not read yet.'} />
        ) : empty ? (
          <EmptyState
            icon={CircleDot}
            title={filtered ? 'No issues match' : query.state === 'closed' ? 'No closed issues' : query.state === 'all' ? 'No issues yet' : 'No open issues'}
            body={emptyIssuesBody(filtered, query.state, data?.closedCount ?? null, data?.openCount ?? null)}
            action={
              filtered && query.state !== 'all' ? (
                <Button onClick={() => change({ state: 'all' })} data-testid="issues-search-all">Search all issues</Button>
              ) : undefined
            }
          />
        ) : (
          <>
          <HiddenThreadsToggle count={hiddenOnPage} shown={showHidden} onToggle={() => setShowHidden((s) => !s)} noun="issue" />
          {allPinned ? <p className="px-4 py-6 text-dense text-anvil-500 dark:text-anvil-400" data-testid="issues-only-pinned">The issues here are pinned, shown above.</p> : null}
          <ul aria-label="Issues" aria-busy={loading}>
            {rows.map((issue) => (
              <li key={issue.id} className="flex items-start gap-3 border-b border-anvil-100 px-4 py-3 last:border-b-0 hover:bg-anvil-50 dark:border-anvil-850 dark:hover:bg-anvil-900" data-testid="issue-row" data-number={issue.number}>
                {bulkAllowed ? <BulkRowCheckbox kind="issue" number={issue.number} checked={bulk.selected.has(issue.id)} onChange={(on) => bulk.toggle(issue.id, on)} /> : null}
                {issue.state.open ? (
                  <><CircleDot className={`mt-0.5 h-4 w-4 shrink-0 ${STATE_TEXT.open}`} aria-hidden /><span className="sr-only">Open</span></>
                ) : closedSkipped(reasons.data?.get(issue.id)) ? (
                  <><CircleSlash className={`mt-0.5 h-4 w-4 shrink-0 ${STATE_TEXT.skipped}`} aria-hidden data-icon="closed-skipped" /><span className="sr-only">{reasons.data?.get(issue.id)?.reason === 'duplicate' ? 'Closed as a duplicate' : 'Closed as not planned'}</span></>
                ) : (
                  <><CheckCircle2 className={`mt-0.5 h-4 w-4 shrink-0 ${STATE_TEXT.done}`} aria-hidden /><span className="sr-only">Closed</span></>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <RowLink href={repoHref('/repo/issue', addr, { number: String(issue.number) })} title={issue.title} {...(issue.audience ? { audience: issue.audience } : {})} {...(issue.membersOnly ? { membersOnly: true } : {})} writtenWhilePrivate={issue.writtenWhilePrivate === true} />
                    {issue.state.labels.map((l) => (
                      <LabelChipFilter key={l} name={l} def={labelDefs.get(l)} selected={query.labels} onChange={(labels) => change({ labels })} />
                    ))}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-anvil-500 dark:text-anvil-400">
                    <span className="font-mono">#{issue.number}</span>
                    <Byline author={issue.author} createdAt={issue.createdAt} origin={trustedOrigin(issue.origin, issue.author, trust)} verb="opened" link={false} nameOnly />
                    <HiddenRowMark hidden={hiddenIds.get(issue.id)} />
                    {!issue.stateComplete ? (
                      <span className="rounded-full bg-caution/10 px-2 py-0.5 text-[11px] text-caution-700 dark:text-caution-400" title="Forge couldn't read this issue's full history to check its labels and assignees.">
                        Labels and assignees may be out of date
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-3 pt-0.5">
                  <AssigneeAvatars ids={issue.state.assignees} />
                  <CommentCount n={issue.comments} membersOnly={issue.membersOnly || issue.audience === 'members' ? issue.comments ?? 0 : membersOnlyComments.get(issue.id) ?? 0} />
                </div>
              </li>
            ))}
          </ul>
          </>
        )}
      </div>

      <SearchedNote searchedOf={data?.searchedOf} noun="issues" onMore={reload} oldest={query.sort === 'oldest'} reading={loading ? progress ?? data?.searchedOf?.searched ?? 0 : null} />
      <LabelsIncompleteNote complete={data?.labelsComplete} />

      <Pager label="Issue pages" page={query.page} hasNext={data?.hasNext ?? false} matching={data?.matching ?? null} pageSize={ISSUE_PAGE_SIZE} onPage={(page) => change({ page })} />

      <HiddenNote hidden={data?.hidden ?? 0} what="issue" home={home} by={data?.hiddenBy} />

      <ComposeIssueDialog
        // A new prefill (another /issues/new?title=… link) starts the form afresh.
        key={`${prefill.title}\0${prefill.body}`}
        open={composing && canCompose && !archived}
        prefill={prefill}
        onClose={() => setComposing(false)}
        home={home}
        onCreated={(n) => {
          leaving.current = true
          // In place of the composer's entry: Back does not reopen it, prefilled, for a duplicate.
          router.replace(repoHref('/repo/issue', addr, { number: String(n), created: '1' }))
        }}
        addr={addr}
      />
    </div>
  )
}

function ComposeIssueDialog({
  open,
  prefill,
  onClose,
  home,
  onCreated,
  addr,
}: {
  open: boolean
  /** A title and body the URL gave (`?title=&body=`, as GitHub's /issues/new takes). */
  prefill: { readonly title: string; readonly body: string }
  onClose: () => void
  home: RepoHome
  onCreated: (number: number) => void
  addr: RepoAddress
}): JSX.Element {
  const repo = home.repo
  const { sdk } = useSdk(repoContractIds(repo))
  const { identity, signer, locked } = useAuth()
  const guard = useWriteGuard()
  const [title, setTitle] = useState(prefill.title)
  const [body, setBody] = useState(prefill.body)
  const [template, setTemplate] = useState<IssueTemplate | null>(null)
  // Each YAML issue form's answers, by file (the issue's body is made from them): kept while
  // another template is picked, so arrowing through the picker loses nothing (QW4-037).
  const [answersByFile, setAnswersByFile] = useState<Readonly<Record<string, Record<string, FormValue>>>>({})
  const chooser = useIssueChooser(home, open)
  const viewerRole = useViewerRole(repo).role
  const canLabel = capabilitiesOf(viewerRole).canLabel
  // Who it is for (DESIGN §10): public, or Members when a member picks it.
  const audience = useComposerAudience(home, { maintainer: viewerRole === 'maintainer' })
  // A public issue that repeats members-only text this tab opened in the repo asks first (product H8).
  const membersTexts = useMembersTexts(repo.repoId)
  const quoteGate = useQuoteGate()
  // The unsent issue survives a reload (per identity, public repos only; nothing is kept while a
  // submit's outcome is unknown). Kept only while the form is open, and restored when it opens
  // empty (a link's prefill wins). Never kept while members-only, nor once it quotes members-only
  // text (decided for each new value, before it is stored).
  const [kept, keep, holdKept] = useDraftState<{ title: string; body: string }>(
    newIssueDraftKey(repo, identity),
    () => true,
    (d) => audience.audience === 'public' && !quotesMembersText(`${d.title}\n${d.body}`, membersTexts),
  )
  const seeded = useRef(false)
  useEffect(() => {
    if (!open) {
      seeded.current = false
      return
    }
    if (!seeded.current) {
      seeded.current = true
      if (title === '' && body === '' && kept !== null) {
        setTitle(kept.title)
        setBody(kept.body)
        return
      }
    }
    if (!pending) keep(title.trim() === '' && body.trim() === '' ? null : { title, body })
  }, [open, title, body]) // eslint-disable-line react-hooks/exhaustive-deps
  // Those who can label pick labels for a public repo's issue (a private repo's stay as they were).
  const labelsPickable = canLabel && repo.visibility === 'public'
  const [picked, setPicked] = useState<string[]>([])
  // The repo's labels, read when the author may apply them: to pick from, or for a template's.
  const wantsLabels = open && canLabel && (template?.labels.length ?? 0) > 0
  const readsLabels = wantsLabels || (open && labelsPickable)
  const labelDefs = useAsync(() => readLabels(sdk!, repo), [repoKey(repo), readsLabels ? 1 : 0], { enabled: readsLabels && sdk !== null })
  const standardLabels = useMemo(() => (labelDefs.data === null ? [] : offeredStandardLabels(labelDefs.data, repo.visibility)), [labelDefs.data, repo.visibility])
  const labelChoices = standardLabels.length > 0 ? standardLabels : (labelDefs.data ?? []).filter((l) => !l.retired)
  // Picks kept from an earlier opening count once the labels are read again, and only those still offered.
  const pickedNow = labelsPickable ? picked.filter((n) => labelChoices.some((l) => l.name === n)) : []
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  // Submit was pressed with something missing: said until it is filled in.
  const [tried, setTried] = useState(0)
  useEffect(() => {
    if (!open) setTried(0)
  }, [open])
  // The dialog's body scrolls under its footer: each refused press brings the message into view.
  const lackingRef = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (tried > 0) lackingRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [tried])
  const draft = useIntent()
  const links = useRepoLinks(addr, home.description)
  // The owner by name, not a raw identity id (L-73), as the header names it.
  const ownerName = useOwnerName(repo.ownerId).name

  // Whether this issue is the repo's (or the author's) first, for a tight preview (D-011).
  const first = useFirstWrite(() => issueFirsts(sdk!, repo, identity!), [open, repoKey(repo), identity ?? ''], open && sdk !== null && identity !== null)
  const form = template?.form ?? null
  const answers = form === null || template === null ? {} : (answersByFile[template.file] ?? initialFormValues(form))
  const issueBody = form === null ? body : formBody(form, answers)
  const missing = form === null ? [] : missingAnswers(form, answers)
  // A chooser whose config turns blank issues off needs a template picked.
  const needsTemplate = chooser !== null && !chooser.blankIssuesEnabled && template === null
  // Until the default branch is read (a list page's early home), whether it does is not known yet.
  const templatesPending = home.refsPending === true
  // The template's labels the repo defines (as GitHub applies them), or a standard one it is
  // offered, applied with the issue when the author may label: each is one more event.
  const labelsToApply = useMemo(() => {
    if (!wantsLabels || labelDefs.data === null) return []
    const defined = [...labelDefs.data.filter((l) => !l.retired), ...standardLabels]
    const names = new Set(defined.map((l) => l.name.toLowerCase()))
    return uniqueLabelNames((template?.labels ?? []).filter((n) => names.has(n.toLowerCase())), defined)
  }, [wantsLabels, labelDefs.data, standardLabels, template])
  // Submit waits for them, so a member's issue never opens without its template's or picked labels.
  const labelsLoading = (wantsLabels || (labelsPickable && picked.length > 0)) && labelDefs.data === null && labelDefs.error === null
  // A message to specific people takes no labels yet (a value on one is refused): none are applied.
  const labelsWith = audience.audience === 'specificPeople' ? [] : uniqueLabelNames([...labelsToApply, ...pickedNow], labelChoices)
  const pickedWith = audience.audience !== 'specificPeople' && pickedNow.length > 0
  // A standard label is defined before it is applied, so only the ones used are paid for.
  const labelsDefined = standardLabelsToDefine(labelsWith, standardLabels)
  const cost = sumPreviews([
    composeCost(repo, 'issue', { title: title.trim(), body: issueBody }, first, audience.audience, audience.preview?.recipients?.length),
    ...labelsDefined.map((d) => previewCreate('label', { name: d.name, color: d.color, description: d.description })),
    ...labelsWith.map(() => previewCreate('event')),
  ])
  const bodyBytes = utf8Length(issueBody)
  // Who can't read a members-only issue it names (product H8): @mentions outside the members.
  const warnings = useAudienceWarnings(audience, `${title}\n${issueBody}`, null)
  // A body over its field: stored whole by a maintainer or writer (forge-v2.md §6.3).
  const longBody = useLongCompose(repo, 'issue', issueBody, { title: title.trim() })
  const bodyTooLong = longBody.long ? longBody.problem !== null : bodyBytes > BODY_MAX

  // Untouched template text follows the pick; anything typed stays (QW4-037). A form starts
  // with its own answers; the Markdown body typed meanwhile is kept for a later Markdown pick.
  const pick = (t: IssueTemplate | null): void => {
    if ((t?.file ?? null) === (template?.file ?? null)) return
    const asText = (x: IssueTemplate | null): Pick<IssueTemplate, 'title' | 'body'> | null => (x?.form === undefined ? x : { title: x.title, body: '' })
    const next = applyTemplate({ title, body }, asText(template), asText(t))
    setTitle(next.title)
    setBody(next.body)
    setTemplate(t)
  }
  const answer = (key: string, v: FormValue): void => {
    if (template === null || form === null) return
    setAnswersByFile((prev) => ({ ...prev, [template.file]: { ...(prev[template.file] ?? initialFormValues(form)), [key]: v } }))
  }

  /**
   * Apply the picked (`picked`) and the template's labels, each standard one first defined unless
   * the repo has it by now. The issue is open whatever happens here.
   */
  const applyLabels = async (issue: { readonly documentId: string; readonly number: number }, labels: readonly string[], define: readonly LabelDef[], picked: boolean): Promise<void> => {
    if (!sdk || !signer || labels.length === 0) return
    let failed = 0
    // An unconfirmed write was sent: counted as done, with `sent` as its answer.
    const attempt = async <T,>(write: () => Promise<T>, sent: T): Promise<T | null> => {
      try {
        return await write()
      } catch (e) {
        if (e instanceof UnconfirmedWriteError) return sent
        failed++
        return null
      }
    }
    const spelled = new Map<string, string | null>()
    for (const d of define) spelled.set(d.name, await attempt(() => ensureStandardLabel(sdk, signer, repo, d, `${draft.intent}:def:${d.name}`), d.name))
    for (const label of uniqueLabelNames(labels.flatMap((l) => (spelled.has(l) ? spelled.get(l) ?? [] : l)))) {
      await attempt(() => setLabel(sdk, signer, repo, { target: { id: issue.documentId, number: issue.number }, label, add: true, intent: `${draft.intent}:label:${label}` }).then(() => true), true)
    }
    if (failed > 0) toast({ title: picked ? 'The labels were not all applied' : `The template's labels were not all applied`, tone: 'warn', detail: 'Add them from the issue’s Labels menu.' })
  }

  const lacking = needsTemplate ? 'Pick a template.' : title.trim() === '' ? 'Add a title.' : missing.length > 0 ? `Answer: ${missing.join(', ')}.` : null

  const titleError = tried > 0 && !needsTemplate && title.trim() === '' ? lacking : null

  const submit = (): void => {
    if (lacking !== null) {
      setTried((n) => n + 1)
      if (!needsTemplate && title.trim() === '') document.getElementById('issue-title')?.focus()
      return
    }
    setTried(0)
    if (pending || bodyTooLong || missing.length > 0 || needsTemplate || templatesPending || labelsLoading || !guard.check(cost, 'collab', 'open an issue')) return
    if (!sdk || !signer || title.trim() === '') return
    // Checked at submit, against all the members-only text the tab has opened by now (text pasted
    // while the members session was still loading included).
    quoteGate.check(audience.audience === 'public' ? `${title}\n${issueBody}` : null, membersTexts, () => void send())
  }

  // Cmd/Ctrl+Enter: what Submit does, refused where the button is disabled.
  const submitFromKeys = (): void => {
    if (audience.blocked === null) submit()
  }

  const send = async (): Promise<void> => {
    if (pending || !sdk || !signer) return
    setPending(true)
    setError(null)
    setNote(null)
    // Until the outcome is known, a reload must not bring the issue back to be posted again.
    holdKept(true, null)
    try {
      const created = await createIssue(
        sdk,
        signer,
        repo,
        {
          title: title.trim(),
          body: issueBody,
          intent: draft.intent,
          ...(audience.choice !== null ? { audience: audience.audience } : {}),
          ...(audience.audience === 'specificPeople' ? { letter: audience.letter } : {}),
        },
        (taken, next) => setNote(`Someone claimed #${taken} a moment ago; retrying as #${next}.`),
      )
      await applyLabels(created, labelsWith, labelsDefined, pickedWith)
      holdKept(false, null)
      setTitle('')
      setBody('')
      setTemplate(null)
      setPicked([])
      setAnswersByFile({})
      draft.renew()
      audience.reset()
      onCreated(created.number)
      onClose()
    } catch (e) {
      if (e instanceof SupersededWriteError) {
        // The earlier version was posted: this draft is done (never post it a second time).
        holdKept(false, null)
        setTitle('')
        setBody('')
        setTemplate(null)
        setPicked([])
        setAnswersByFile({})
        draft.renew()
        onClose()
        return
      }
      // Nothing was sent: keep the draft again. (Sent but unconfirmed: it stays held.)
      if (!(e instanceof UnconfirmedWriteError)) holdKept(false, { title, body })
      setError(guard.failed(e))
    } finally {
      setPending(false)
    }
  }

  return (
    <>
    <Dialog
      open={open}
      onClose={onClose}
      title="Open an issue"
      description={`In ${ownerLabel(addr.owner, ownerName)}/${addr.name}. ${repo.visibility === 'private' ? 'Only members can read its title and text.' : 'Anyone can open one.'}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={pending}>Cancel</Button>
          <AudienceChip home={home} state={audience} />
          <Button
            variant="primary"
            onClick={submit}
            loading={pending}
            disabled={bodyTooLong || templatesPending || labelsLoading || guard.disabledReason !== null || audience.blocked !== null}
            title={guard.disabledReason ?? audience.blocked ?? (templatesPending ? 'Checking the repository for issue templates' : undefined)}
          >
            {identity ? 'Submit issue' : locked ? 'Unlock to submit' : 'Sign in to submit'}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {open ? <MirrorComposeHint home={home} /> : null}
        <SecurityHint home={home} addr={addr} enabled={open} membersOffered={membersChoiceOffered(audience.choice)} />
        {open && chooser !== null ? (
          <>
            <TemplatePicker templates={chooser.templates} selected={template} onPick={pick} blank={chooser.blankIssuesEnabled ? 'Blank issue' : null} label="Issue template" />
            <ContactLinks links={chooser.contactLinks} />
          </>
        ) : null}
        <Field label="Title" htmlFor="issue-title" error={titleError}>
          <Input id="issue-title" {...fieldError('issue-title', titleError)} value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => submitShortcut(e, submitFromKeys)} placeholder="Something is broken…" autoFocus maxLength={256} />
        </Field>
        {form !== null ? (
          <IssueFormFields form={form} values={answers} onChange={answer} idBase="issue-form" />
        ) : (
          <MarkdownEditor
            id="issue-body"
            label="Description"
            value={body}
            onChange={setBody}
            placeholder="What happened, and how to reproduce it."
            links={links}
            onSubmit={submitFromKeys}
            submitLabel="submit the issue"
          />
        )}
        <SealedLimit repo={repo} kind="issue" text={title.trim() + issueBody} long={longBody} />
        <BodyCounter repo={repo} text={issueBody} field="description" long={longBody} />
        <AudienceWarnings warnings={warnings} />
        {needsTemplate ? <p className="text-[12px] text-anvil-600 dark:text-anvil-400">This repository asks for a template: pick one above.</p> : null}
        {open && labelsPickable && audience.audience !== 'specificPeople' ? (
          <IssueLabelsField
            choices={labelChoices}
            suggested={standardLabels.length > 0}
            picked={labelDefs.data === null ? picked : pickedNow}
            onChange={setPicked}
            loading={labelDefs.data === null && labelDefs.error === null}
            failed={labelDefs.error !== null}
          />
        ) : null}
        {template !== null && template.labels.length > 0 ? (
          <p className="text-[12px] text-anvil-600 dark:text-anvil-400" data-testid="template-labels">
            {canLabel
              ? labelsLoading
                ? `Reading which of this template's labels (${template.labels.join(', ')}) the repository defines…`
                : labelDefs.error !== null
                  ? `The repository's labels could not be read, so this template's labels (${template.labels.join(', ')}) are not applied.`
                  : labelsToApply.length > 0
                    ? `The labels ${labelsToApply.join(', ')} are applied with the issue, each for a small extra fee.`
                    : `This template's labels (${template.labels.join(', ')}) are not defined in this repository, so none is applied.`
              : `This template suggests the labels ${template.labels.join(', ')}. Labels are applied after the issue is opened, by ${whoCan('canLabel', 'one')}.`}
          </p>
        ) : null}
        <CostPreview cost={cost} />
        {tried > 0 && lacking !== null && titleError === null ? <p ref={lackingRef} role="alert" className="text-dense text-danger-700 dark:text-danger-400" data-testid="issue-lacking">{lacking}</p> : null}
        {note ? <p className="text-dense text-caution-700 dark:text-caution-400">{note}</p> : null}
        {error ? (
          <div className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-dense text-danger-700 dark:text-danger-400 break-words">{error}</div>
        ) : null}
      </div>
    </Dialog>
    {quoteGate.dialog}
    </>
  )
}
