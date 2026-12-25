'use client'

/**
 * RefListContent — the branches / tags listing. Renders the already-resolved refs from the
 * repo home view-model (zero extra Platform reads); each tip oid links to its commit page.
 * Deleted refs (null-oid updates — the name persists in append-only Platform history) are
 * folded behind a disclosure so the main list shows only what can be browsed.
 *
 * The branches list adds GitHub's branch administration for maintainers and writers (P1-4,
 * `branch-admin.tsx`): "New branch", a delete button per branch, and "Restore" for a branch
 * deleted from this page.
 *
 * A public repo with members-only branches (mixed-visibility DESIGN §10 "Branches"): a member sees
 * two groups, "Public" and "Members only", the second with each branch's real tip and Publish; the
 * web never writes to a members-only ref (no delete or restore there: push with git). Everyone
 * else sees the public list and one line, "This repo also has members-only branches.", never a
 * number. A branch for fewer people than all members (phase 3F) is listed there too, saying who
 * it is for ("Maintainers only · visible to 3 people"), without Publish (it can't be the head of a
 * members-only pull request); a member without its key sees one row per such branch, "A branch you
 * don't have access to", with no name, tip or link.
 *
 * A branch whose tip a bot pushed (phase 4E) says "pushed by @ci-bot (bot)": the Bot label comes
 * from the pusher's current Bot member row, read only where the contract has push grants (sakura's
 * live set reads nothing more).
 */

import { useCallback, useMemo, useState } from 'react'
import Link from 'next/link'
import { Activity, GitBranch, Lock, Search, Tag } from 'lucide-react'
import type { RepoHome } from '@/lib/view'
import { branchParam, isDiverged, isLive, matchesRefQuery, plural, refParamFor, tipOidOf } from '@/lib/view'
import { compareRefNames, compareTagNames, repoContractIds, repoKey, type ResolvedRef } from '@/lib/repo'
import { readPushingBots } from '@/lib/repo/push-grants'
import type { RefState } from '@/lib/rules'
import { useAsync } from '@/hooks/use-async'
import { useSdk } from '@/hooks/use-sdk'
import { useHandle } from '@/components/repo/bot-handle'
import { NO_ACCESS_TEXT, narrowWho, narrowerText } from '@/lib/repo/branch-ring'
import { BetaBadge } from '@/components/ui/beta-badge'
import { Oid } from '@/components/ui/oid'
import { EmptyState } from '@/components/ui/states'
import { RefDate, TagCommit, useTagPeeler } from '@/components/repo/tag-commit'
import { Input } from '@/components/ui/input'
import { repoHref, type RepoAddress } from '@/hooks/use-query-param'
import { cn } from '@/lib/utils'
import { UnlockMore } from '@/components/auth/unlock-more'
import { DeleteBranchButton, NewBranchButton, RestoreBranchButton, useBranchAdmin, useDeletedHere } from '@/components/repo/branch-admin'

const KIND = {
  branches: { prefix: 'refs/heads/', icon: GitBranch, empty: 'No branches yet', noun: 'a branch', single: 'branch' },
  tags: { prefix: 'refs/tags/', icon: Tag, empty: 'No tags yet', noun: 'a tag', single: 'tag' },
} as const

type SortMode = 'name' | 'version'

/** When a ref last moved: its update's time, or a diverged ref's newest head's (0: unknown). */
export function refUpdatedAt(ref: ResolvedRef): number {
  const st = ref.state
  if (st.state === 'resolved') return st.createdAt
  if (st.state === 'diverged') return Math.max(0, ...st.heads.map((h) => h.createdAt))
  return 0
}

/**
 * A ref's Activity page: its pushes, force-pushes, deletions and protection changes. Public repos
 * only: a private repo's ref names are sealed, and the page's address would carry them.
 */
function ActivityLink({ addr, kind, name }: { addr: RepoAddress; kind: keyof typeof KIND; name: string }): JSX.Element {
  return (
    <Link
      href={repoHref('/repo/activity', addr, kind === 'tags' ? { tag: name } : { branch: name })}
      className="hit-area inline-flex shrink-0 items-center gap-1 text-[12px] text-anvil-500 hover:text-forge-800 dark:text-anvil-400 dark:hover:text-forge-400"
      aria-label={`Activity of ${name}`}
      data-testid="ref-activity-link"
    >
      <Activity className="h-3.5 w-3.5" aria-hidden />
      <span className="hidden sm:inline">Activity</span>
    </Link>
  )
}

/** Who pushed a ref's tip (a diverged ref's first head's): forge-core `dg branch`'s `pusher`. */
export function pusherOf(state: RefState): string | null {
  if (state.state === 'resolved') return state.author
  if (state.state === 'diverged') return state.heads[0]?.author ?? null
  return null
}

/** "pushed by @ci-bot (bot)" (DESIGN §10, phase 4E). */
function PushedByBot({ id }: { id: string }): JSX.Element {
  const handle = useHandle(id)
  return (
    <span className="shrink-0 text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="pushed-by-bot">
      pushed by {handle} (bot)
    </span>
  )
}

/** When a member's keys to branches for fewer people couldn't be read (the page goes on without them). */
const UNCHECKED_TEXT = "Some members-only branches couldn't be checked. Reload the page to try again."

/** How many people can read a members-only branch: the repo's members who hold the members key (never bots). */
function membersKeyHolders(home: RepoHome): number {
  const session = home.lane !== undefined && 'session' in home.lane ? home.lane.session : null
  if (session === null) return 0
  return new Set(session.members.filter((m) => m.role !== 'bot').map((m) => m.identity)).size
}

/** Branches and tags are one list in two parts: each page says which it is and links the other. */
function RefTabs({ addr, kind }: { addr: RepoAddress; kind: keyof typeof KIND }): JSX.Element {
  const tab = (of: keyof typeof KIND, label: string): JSX.Element => {
    const Icon = KIND[of].icon
    const here = of === kind
    return (
      <Link
        href={repoHref(`/repo/${of}`, addr)}
        aria-current={here ? 'page' : undefined}
        className={cn(
          'inline-flex items-center gap-1.5 rounded px-3 py-1 text-dense font-medium coarse:min-h-10',
          here ? 'bg-white text-anvil-900 shadow-sm dark:bg-anvil-750 dark:text-anvil-50' : 'text-anvil-600 hover:text-anvil-900 dark:text-anvil-300 dark:hover:text-anvil-50',
        )}
      >
        <Icon className="h-3.5 w-3.5" aria-hidden /> {label}
      </Link>
    )
  }
  return (
    <nav aria-label="Branches and tags" className="mb-4 inline-flex rounded-md bg-anvil-100 p-0.5 dark:bg-anvil-850" data-testid="ref-tabs">
      {tab('branches', 'Branches')}
      {tab('tags', 'Tags')}
    </nav>
  )
}

export function RefListContent(props: Parameters<typeof RefList>[0]): JSX.Element {
  return (
    <div>
      <RefTabs addr={props.addr} kind={props.kind} />
      <RefList {...props} />
    </div>
  )
}

function RefList({
  home,
  addr,
  kind,
  reload,
}: {
  home: RepoHome
  addr: RepoAddress
  kind: keyof typeof KIND
  /** Re-read the repo home (after a branch is created, deleted or restored here). */
  reload?: () => void
}): JSX.Element {
  const { prefix, icon: Icon, empty, noun, single } = KIND[kind]
  const admin = useBranchAdmin(home)
  // the bots whose pushes a branch row names (none read before the registration)
  const { sdk, ready, network } = useSdk(repoContractIds(home.repo))
  const pushers = useAsync(() => readPushingBots(sdk!, home.repo), [ready, network, repoKey(home.repo)], { enabled: ready && sdk !== null && kind === 'branches' })
  const botPusher = (ref: ResolvedRef): JSX.Element | null => {
    const by = pusherOf(ref.state)
    return by !== null && pushers.data?.has(by) === true ? <PushedByBot id={by} /> : null
  }
  const branchAdmin = kind === 'branches'
  // Branches deleted from this page, with the tip each had: "Restore" puts one back there.
  const [deletedHere, setDeletedHere] = useDeletedHere(repoKey(home.repo))
  const changed = (): void => reload?.()
  // Tags are peeled for their commit chips, and every row's tip is read for its date (QW2-023):
  // both through the published browse index, a row at a time as it scrolls into view.
  const peeler = useTagPeeler(home.repo, { readAhead: kind === 'tags' })
  const tipChip = (tip: string): JSX.Element => {
    // A tag's tip may be a tag object: the chip shows the commit it names (L-02). Keyed by the
    // tip, so a force-moved tag's chip starts over instead of keeping the old commit.
    if (kind === 'tags') return <TagCommit key={tip} peeler={peeler} tip={tip} addr={addr} />
    return (
      <Link href={repoHref('/repo/commit', addr, { oid: tip })} className="hit-area hover:text-forge-800 dark:hover:text-forge-400">
        <Oid value={tip} copyable={false} />
      </Link>
    )
  }
  const refs = kind === 'branches' ? home.branches : home.tags
  const defaultRefName = `refs/heads/${home.defaultBranch}`
  const short = useCallback(
    (ref: ResolvedRef): string => (ref.refName.startsWith(prefix) ? ref.refName.slice(prefix.length) : ref.refName),
    [prefix],
  )

  const [query, setQuery] = useState('')
  const [unlocking, setUnlocking] = useState(false)
  // Tags are usually named for a version, so version order (newest first) is the useful default
  // there; branches usually are not, so name order (default branch first, then alphabetical).
  const [sort, setSort] = useState<SortMode>(kind === 'tags' ? 'version' : 'name')

  // The default branch always leads, so it never scrolls out of view. After it: name order
  // (alphabetical), or version order (L-13/L-53: a name with a parseable version, newest first).
  const { live, deleted, membersLive } = useMemo(() => {
    // Natural order (digit runs as numbers), not localeCompare: "branch-9" belongs before
    // "branch-10", and it matches the tags page's Version mode closely enough that switching
    // between the two sort modes doesn't reshuffle unrelated names. compareRefNames, not bare
    // naturalRuns: it adds the raw-string tie-break that keeps "foo-bar"/"foo_bar" in a fixed order.
    const compareNames = sort === 'version' ? compareTagNames : compareRefNames
    const comparator = (a: ResolvedRef, b: ResolvedRef): number => {
      if (a.refName === defaultRefName) return -1
      if (b.refName === defaultRefName) return 1
      return compareNames(short(a), short(b))
    }
    const shown = refs.filter((r) => matchesRefQuery(short(r), query)).sort(comparator)
    // Members-only refs are listed live only (`members-branches.ts`): a deleted one has no row.
    const members = shown.filter((r) => r.audience === 'members' && isLive(r))
    const plain = shown.filter((r) => r.audience !== 'members')
    return { live: plain.filter(isLive), deleted: plain.filter((r) => !isLive(r)), membersLive: members }
  }, [refs, query, sort, defaultRefName, short])
  // Narrower branches this member holds no key for: one nameless row each (branches only); or,
  // when their branch keys couldn't be read, one line saying so (never a no-access row).
  const noAccess = kind === 'branches' ? (home.membersRefs?.noAccess ?? 0) : 0
  const unchecked = kind === 'branches' && home.membersRefs?.noAccess === null
  // Whether this list has members-only refs to speak of: a member's own, or the public fact.
  const membersGroup = refs.some((r) => r.audience === 'members') || noAccess > 0 || unchecked
  const membersVisibleTo = home.lane?.access === 'member' || home.lane?.access === 'former' ? membersKeyHolders(home) : null

  // On the branches page: the fact covers branches and tags together, and branches are what it is about.
  const outsiderLine = kind === 'branches' && !membersGroup && home.membersOnlyRefs === true && home.repo.visibility === 'public' ? (
    <div className="space-y-2" data-testid="members-only-refs-note">
      <p className="flex flex-wrap items-center gap-1.5 text-dense text-anvil-600 dark:text-anvil-300">
        <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden />
        This repo also has members-only branches.
        {home.lane?.access === 'locked' ? (
          // A member whose tab resumed with the signing key only (DESIGN §4.3: "unlock to see members-only branches").
          <button type="button" className="hit-area font-medium text-forge-700 hover:underline dark:text-forge-400" aria-expanded={unlocking} onClick={() => setUnlocking((u) => !u)} data-testid="members-refs-unlock">
            Unlock to see them
          </button>
        ) : null}
      </p>
      {unlocking && home.lane?.access === 'locked' ? <UnlockMore title="Unlock to see members-only branches" testId="members-refs-unlock-panel" forgot={false} /> : null}
    </div>
  ) : null

  if (refs.length === 0) {
    if (outsiderLine !== null) return outsiderLine
    return (
      <EmptyState
        icon={Icon}
        title={empty}
        body={`Push ${noun} to see it here.`}
      />
    )
  }

  const showFilter = refs.length > 1 || query.trim() !== ''

  return (
    <div className="space-y-4">
      {showFilter || branchAdmin ? (
        <div className="flex flex-wrap items-center gap-2">
          {showFilter ? (
            <>
              <div className="relative min-w-[14rem] flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-anvil-500 dark:text-anvil-400" aria-hidden />
                <label htmlFor={`${kind}-search`} className="sr-only">Search {kind}</label>
                <Input
                  id={`${kind}-search`}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  className="pl-8 font-mono text-[13px]"
                  placeholder={`Find a ${single}…`}
                />
              </div>
              <label className="sr-only" htmlFor={`${kind}-sort`}>Sort</label>
              <select
                id={`${kind}-sort`}
                value={sort}
                onChange={(e) => setSort(e.target.value as SortMode)}
                className="rounded-md border border-anvil-300 bg-white px-2 py-1 text-dense dark:border-anvil-700 dark:bg-anvil-950 coarse:h-11"
              >
                <option value="name">Name</option>
                <option value="version">Version</option>
              </select>
            </>
          ) : null}
          {branchAdmin ? (
            <div className={showFilter ? '' : 'ml-auto'}>
              <NewBranchButton home={home} admin={admin} onCreated={changed} />
            </div>
          ) : null}
        </div>
      ) : null}

      {membersGroup ? (
        <h2 className="text-dense font-semibold text-anvil-800 dark:text-anvil-100" data-testid="refs-group-public">
          Public
        </h2>
      ) : null}
      {live.length > 0 ? (
        <div className="overflow-hidden rounded-lg border border-anvil-200 dark:border-anvil-800">
          {live.map((ref) => {
            const shortName = short(ref)
            const isDefault = ref.refName === defaultRefName
            const tip = tipOidOf(ref)
            const browseRef = refParamFor(shortName, kind === 'tags', home.defaultBranch)
            return (
              <div
                key={ref.refName}
                className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-anvil-100 px-4 py-2.5 last:border-b-0 coarse:py-0 sm:flex-nowrap dark:border-anvil-850"
              >
                <Icon className="h-3.5 w-3.5 shrink-0 text-anvil-500 dark:text-anvil-400" aria-hidden />
                <Link
                  href={repoHref('/repo', addr, browseRef ? { ref: browseRef } : {})}
                  className="min-w-0 flex-1 truncate font-mono text-dense font-medium text-anvil-900 hover:text-forge-800 coarse:py-3 dark:text-anvil-50 dark:hover:text-forge-400"
                >
                  {shortName}
                </Link>
                <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1.5 coarse:pb-2.5 sm:contents">
                  {isDefault ? (
                    <span className="rounded-full border border-anvil-200 px-2 py-0.5 text-[11px] text-anvil-500 dark:border-anvil-700 dark:text-anvil-400">
                      default
                    </span>
                  ) : null}
                  {isDiverged(ref) ? (
                    <span className="rounded-full border border-caution/40 bg-caution/5 px-2 py-0.5 text-[11px] text-caution-700 dark:text-caution-400">
                      diverged
                    </span>
                  ) : null}
                  {botPusher(ref)}
                  {/* GitHub's "Updated": the tip commit's (or the tag's) date, QW2-023; not when this ref document last moved. */}
                  {tip ? <RefDate key={`date:${tip}`} peeler={peeler} tip={tip} pushedAt={refUpdatedAt(ref)} /> : null}
                  {tip && !isDefault ? (
                    // What this ref has that the default branch does not (L-30).
                    <Link
                      href={repoHref('/repo/compare', addr, { base: branchParam(home.defaultBranch), head: browseRef || branchParam(shortName) })}
                      className="hit-area shrink-0 text-[12px] text-anvil-500 hover:text-forge-800 dark:text-anvil-400 dark:hover:text-forge-400"
                      aria-label={`Compare ${shortName} with ${home.defaultBranch}`}
                    >
                      Compare
                    </Link>
                  ) : null}
                  {tip ? tipChip(tip) : null}
                  {home.repo.visibility === 'public' ? <ActivityLink addr={addr} kind={kind} name={shortName} /> : null}
                  {branchAdmin ? (
                    <DeleteBranchButton
                      home={home}
                      admin={admin}
                      branch={ref}
                      onDeleted={(at) => {
                        setDeletedHere((m) => void m.set(ref.refName, at))
                        changed()
                      }}
                    />
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      ) : query.trim() !== '' ? (
        // "Active" because a query that matches nothing live can still match a deleted ref,
        // which then shows up in the disclosure below — this message must not read as "no
        // matches anywhere".
        <EmptyState icon={Icon} title={`No active ${kind} match`} body={`No active ${single} matches "${query}". Clear the search to see them all.`} />
      ) : (
        // Only reachable with an empty query, so nothing was filtered out here: every live ref
        // really has been deleted, and "every X was deleted" is the correct message.
        <EmptyState
          icon={Icon}
          title={`No active ${kind}`}
          body={`Every pushed ${single} here has since been deleted. Push ${noun} with the git-remote-dash helper and it appears here.`}
        />
      )}

      {membersGroup ? (
        <section className="space-y-2" data-testid="refs-group-members" aria-labelledby={`${kind}-members-heading`}>
          <h2 id={`${kind}-members-heading`} className="flex items-center gap-1.5 text-dense font-semibold text-anvil-800 dark:text-anvil-100">
            Members only <Lock className="h-3.5 w-3.5" aria-hidden />
          </h2>
          {membersVisibleTo !== null ? (
            <p className="text-[12px] text-anvil-500 dark:text-anvil-400">Visible to {plural(membersVisibleTo, 'member', 'members')}.</p>
          ) : null}
          {unchecked ? (
            <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="members-refs-unchecked">
              {UNCHECKED_TEXT}
            </p>
          ) : null}
          {membersLive.length > 0 || (noAccess > 0 && query.trim() === '') ? (
            <div className="overflow-hidden rounded-lg border border-anvil-200 dark:border-anvil-800">
              {membersLive.map((ref) => {
                const shortName = short(ref)
                const tip = tipOidOf(ref)
                const browseRef = refParamFor(shortName, kind === 'tags', home.defaultBranch)
                const narrower = ref.narrower
                return (
                  <div
                    key={ref.refName}
                    className="flex flex-wrap items-center gap-3 border-b border-anvil-100 px-4 py-2.5 last:border-b-0 coarse:py-0 sm:flex-nowrap dark:border-anvil-850"
                    data-testid="members-ref-row"
                    data-ref={shortName}
                  >
                    <Lock className="h-3.5 w-3.5 shrink-0 text-anvil-500 dark:text-anvil-400" aria-label={narrower !== undefined ? `${narrowWho(narrower.audience)} only` : 'Members only'} />
                    <Link
                      href={repoHref('/repo', addr, browseRef ? { ref: browseRef } : {})}
                      className="min-w-0 flex-1 truncate font-mono text-dense font-medium text-anvil-900 hover:text-forge-800 coarse:py-3 dark:text-anvil-50 dark:hover:text-forge-400"
                    >
                      {shortName}
                    </Link>
                    <div className="flex w-full flex-wrap items-center gap-3 sm:contents">
                      {narrower !== undefined ? (
                        <>
                          <span className="min-w-0 text-[12px] text-anvil-500 sm:shrink-0 dark:text-anvil-400" data-testid="narrower-ref-audience">
                            {narrowerText(narrower.audience, narrower.people)}
                          </span>
                          <BetaBadge feature="narrowerBranches" />
                        </>
                      ) : null}
                      {isDiverged(ref) ? (
                        <span className="rounded-full border border-caution/40 bg-caution/5 px-2 py-0.5 text-[11px] text-caution-700 dark:text-caution-400">
                          diverged
                        </span>
                      ) : null}
                      {botPusher(ref)}
                      {tip ? <RefDate key={`date:${tip}`} peeler={peeler} tip={tip} pushedAt={refUpdatedAt(ref)} /> : null}
                      {tip && kind === 'branches' ? (
                        <Link
                          href={repoHref('/repo/compare', addr, { base: branchParam(home.defaultBranch), head: browseRef || branchParam(shortName) })}
                          className="hit-area shrink-0 text-[12px] text-anvil-500 hover:text-forge-800 dark:text-anvil-400 dark:hover:text-forge-400"
                          aria-label={`Compare ${shortName} with ${home.defaultBranch}`}
                        >
                          Compare
                        </Link>
                      ) : null}
                      {tip ? tipChip(tip) : null}
                      {tip && kind === 'branches' && narrower === undefined ? (
                        // Published through a members-only pull request: its merge box squashes or publishes with history.
                        <Link
                          href={repoHref('/repo/pulls/new', addr, { head: branchParam(shortName), base: branchParam(home.defaultBranch) })}
                          className="hit-area shrink-0 text-[12px] text-anvil-500 hover:text-forge-800 dark:text-anvil-400 dark:hover:text-forge-400"
                          aria-label={`Publish ${shortName}`}
                          data-testid="members-ref-publish"
                        >
                          Publish…
                        </Link>
                      ) : null}
                    </div>
                  </div>
                )
              })}
              {query.trim() === ''
                ? Array.from({ length: noAccess }, (_, i) => (
                    <div
                      key={`no-access:${i}`}
                      className="flex items-center gap-3 border-b border-anvil-100 px-4 py-2.5 text-dense text-anvil-500 last:border-b-0 dark:border-anvil-850 dark:text-anvil-400"
                      data-testid="members-ref-no-access"
                    >
                      <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden />
                      {NO_ACCESS_TEXT}
                    </div>
                  ))
                : null}
            </div>
          ) : query.trim() !== '' ? (
            <p className="text-dense text-anvil-500 dark:text-anvil-400">No members-only {single} matches &ldquo;{query}&rdquo;.</p>
          ) : null}
        </section>
      ) : (
        outsiderLine
      )}

      {deleted.length > 0 ? (
        // Open while it holds a branch deleted from this page: its Restore is in it.
        <details className="rounded-lg border border-anvil-200 dark:border-anvil-800" open={deleted.some((r) => deletedHere.has(r.refName)) || undefined}>
          <summary className="cursor-pointer select-none px-4 py-2.5 text-dense coarse:py-3 text-anvil-500 hover:text-anvil-700 dark:text-anvil-400 dark:hover:text-anvil-200">
            {plural(deleted.length, `deleted ${single}`, `deleted ${kind}`)}
          </summary>
          <div className="border-t border-anvil-100 dark:border-anvil-850">
            {deleted.map((ref) => (
              <div
                key={ref.refName}
                className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-anvil-100 px-4 py-2.5 last:border-b-0 sm:flex-nowrap dark:border-anvil-850"
              >
                <Icon className="h-3.5 w-3.5 shrink-0 text-anvil-300 dark:text-anvil-600" aria-hidden />
                <span className="min-w-0 flex-1 truncate font-mono text-dense text-anvil-500 dark:text-anvil-400 line-through decoration-anvil-300 dark:decoration-anvil-600">
                  {short(ref)}
                </span>
                <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1.5 sm:contents">
                  <span className="rounded-full border border-anvil-200 px-2 py-0.5 text-[11px] text-anvil-500 dark:text-anvil-400 dark:border-anvil-700">
                    deleted
                  </span>
                  {home.repo.visibility === 'public' ? <ActivityLink addr={addr} kind={kind} name={short(ref)} /> : null}
                  {branchAdmin && deletedHere.has(ref.refName) ? (
                    <RestoreBranchButton
                      home={home}
                      admin={admin}
                      refName={ref.refName}
                      tip={deletedHere.get(ref.refName) as string}
                      onRestored={() => {
                        setDeletedHere((m) => void m.delete(ref.refName))
                        changed()
                      }}
                    />
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  )
}
