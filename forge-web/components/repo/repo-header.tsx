'use client'

/**
 * RepoHeader — the repo identity line + nav tabs. Owner/name (owner links to profile), backend
 * badge, star button, and the archived banner. Nav tabs are query-param links that keep the
 * `(owner, name)` address.
 */

import { OrgConnectNote, OwnerChip } from '@/components/org/owner-chip'
import { useOwnerName } from '@/components/org/owner-name'
import { useOrgMember } from '@/hooks/use-orgs'
import { useRef, useState, useSyncExternalStore } from 'react'
import Link from 'next/link'
import { Archive, Code2, GitFork, GitPullRequest, KanbanSquare, Lock, MessageSquare, MoreHorizontal, Settings, ShieldCheck, Tag, Users } from 'lucide-react'
import { isLive, type RepoHome } from '@/lib/view'
import { CopyLinkButton } from '@/components/ui/copy-link'
import { Author } from '@/components/author'
import { OwnerAuthor } from '@/components/org/owner-author'
import { StarButton } from '@/components/repo/star-button'
import { WatchButton } from '@/components/repo/watch-button'
import { useTargetCounts, useViewerRole, type ViewerRole } from '@/hooks/use-repo-chrome'
import { useBoardsDeployed } from '@/hooks/use-board'
import { repoHref, useParam, type RepoAddress } from '@/hooks/use-query-param'
import { usePathname, useShortAddressBar } from '@/hooks/use-route'
import { cn, shortId } from '@/lib/utils'
import { useMinWidth } from '@/hooks/use-prefs'
import { TabStrip } from '@/components/ui/tab-strip'
import { bareRoute, ownerLabel } from '@/lib/page-title'
import { LookalikeNote } from '@/components/lookalike-note'
import { PinButton } from '@/components/repo/pin-button'
import { ForkButton } from '@/components/repo/fork-button'
import { contributeHref, forkHeadBranch, useForkParent } from '@/components/repo/fork-contribute'
import { CodeSearchBox } from '@/components/repo/code-search-box'
import { MembersChip } from '@/components/repo/audience'
import { membersOnlyOf, onMembersOnlyCounts } from '@/lib/repo/members-only-counts'
import { MovedBanner } from '@/components/repo/moved-banner'
import { SealOffBanner } from '@/components/repo/seal-off-banner'
import { useDeferredSecurityPolicy } from '@/components/repo/security-policy'
import { useDismiss } from '@/components/repo/target-rail'
import { REPO_DANGER_ANCHOR } from '@/lib/settings-links'

/**
 * How many of the repo's open issues and PRs are members-only (and, apart, sent to specific
 * people), once a list has read them all.
 */
function useMembersOnlyOpen(repo: RepoHome['repo']): { issues: number | null; pulls: number | null; issueLetters: number; pullLetters: number } {
  const issues = useSyncExternalStore(onMembersOnlyCounts, () => membersOnlyOf(repo, 'issue')?.open ?? null, () => null)
  const pulls = useSyncExternalStore(onMembersOnlyCounts, () => membersOnlyOf(repo, 'patch')?.open ?? null, () => null)
  const issueLetters = useSyncExternalStore(onMembersOnlyCounts, () => membersOnlyOf(repo, 'issue')?.lettersOpen ?? 0, () => 0)
  const pullLetters = useSyncExternalStore(onMembersOnlyCounts, () => membersOnlyOf(repo, 'patch')?.lettersOpen ?? 0, () => 0)
  return { issues, pulls, issueLetters, pullLetters }
}

/**
 * "forked from owner/name", linking to the parent, and GitHub's Contribute: the parent's New pull
 * request form with this fork's branch as the head (QW3-012). The parent is the one the PR pages
 * read too (`readForkParent`, cached).
 */
function ForkedFrom({ home }: { home: RepoHome }): JSX.Element {
  const parent = useForkParent(home)
  const parentId = home.v2.forkOf ?? ''
  // A fork without its default branch is not finished (`unfinished-fork.tsx`): finishing it comes first.
  const canPropose = home.refsPending === true || home.branches.some((b) => b.refName === `refs/heads/${home.defaultBranch}` && isLive(b))
  return (
    <p className="mt-1 flex flex-wrap items-center gap-1 text-[12px] text-anvil-600 dark:text-anvil-400" data-testid="forked-from">
      <GitFork className="h-3 w-3" aria-hidden /> forked from{' '}
      {parent ? (
        <>
          <Author identityId={parent.ownerId} link={false} nameOnly />
          <span>/</span>
          <Link href={repoHref('/repo', { owner: parent.ownerId, name: parent.name })} className="font-mono hover:text-forge-800 dark:hover:text-forge-400">
            {parent.name}
          </Link>
          {canPropose ? (
            <>
              <span aria-hidden>·</span>
              <Link
                href={contributeHref(parent, home.repo, forkHeadBranch(home))}
                className="hit-area inline-flex items-center gap-1 text-forge-700 hover:underline dark:text-forge-400"
                data-testid="fork-contribute"
              >
                <GitPullRequest className="h-3 w-3" aria-hidden /> Open a pull request to {parent.name}
              </Link>
            </>
          ) : null}
        </>
      ) : (
        <span className="font-mono">{shortId(parentId)}</span>
      )}
    </p>
  )
}

/**
 * The tabs (`ux-dx-spec.md` §5.2): Code · Issues (n) · Pull requests (n) · Boards · Releases ·
 * Settings. Commits live under Code (the ref bar's `n commits`). Boards (`docs/design/boards.md`)
 * sit where GitHub puts Projects, on a network whose forge-meta has them (`useBoardsDeployed`).
 * Settings is a maintainer's tab, and an owning organization's members'; a writer sees the same page
 * as a read-only Members list.
 */
export const CODE_ROUTES = ['/repo', '/repo/tree', '/repo/blob', '/repo/edit', '/repo/new', '/repo/blame', '/repo/branches', '/repo/tags', '/repo/activity', '/repo/commits', '/repo/commit', '/repo/compare', '/repo/search']

/** The tab a repo route belongs to (`null`: none, e.g. Stargazers, as on GitHub). */
export function activeRepoTab(pathname: string): 'code' | 'issues' | 'pulls' | 'boards' | 'releases' | 'settings' | null {
  const p = bareRoute(pathname)
  if (CODE_ROUTES.includes(p)) return 'code'
  // Labels and Milestones sit under Issues, as on GitHub.
  if (p === '/repo/issues' || p === '/repo/issue' || p === '/repo/labels' || p === '/repo/milestones') return 'issues'
  if (p === '/repo/pulls' || p === '/repo/pull' || p === '/repo/pulls/new') return 'pulls'
  if (p === '/repo/boards' || p === '/repo/board' || p === '/repo/board/settings') return 'boards'
  if (p === '/repo/releases' || p === '/repo/release') return 'releases'
  if (p === '/repo/settings' || p === '/repo/settings/environments' || p === '/repo/settings/bots') return 'settings'
  return null
}

/**
 * Whether the tabs show Boards: on a network known to have them, and on a boards page while that
 * is not known yet (`deployed` null or undefined), so the page's own tab never arrives late.
 */
export function showsBoardsTab(deployed: boolean | null | undefined, current: ReturnType<typeof activeRepoTab>): boolean {
  return deployed === true || (deployed == null && current === 'boards')
}

/**
 * The Settings tab for a viewer: Settings for a maintainer and for a member of the organization
 * that owns the repo (who asks for changes), Members for another member, none for an outsider.
 */
export function settingsTabFor(role: ViewerRole, orgMember: boolean): 'settings' | 'members' | null {
  if (role === 'maintainer' || orgMember) return 'settings'
  return role === null ? null : 'members'
}

/** A tab's label: "Pull requests" is "PRs" on a phone, so every tab, Settings included, fits its width. */
export function TabLabel({ label }: { label: string }): JSX.Element {
  if (label !== 'Pull requests') return <>{label}</>
  return (
    <>
      <span className="max-sm:sr-only">{label}</span>
      <span className="sm:hidden" aria-hidden>
        PRs
      </span>
    </>
  )
}

/** Routes whose view renders its own h1 (an issue's title, a commit's subject): the repo name is not the page's heading there. */
export const VIEWS_WITH_OWN_H1 = [
  '/repo/issue',
  '/repo/pull',
  '/repo/pulls/new',
  '/repo/commit',
  '/repo/compare',
  '/repo/releases',
  '/repo/stargazers',
  '/repo/security',
  '/repo/board',
  '/repo/activity',
]


/** An archived repo's notice; a maintainer, who can undo it, gets the way back to Settings. */
export function ArchivedBanner({ addr, maintainer }: { addr: RepoAddress; maintainer: boolean }): JSX.Element {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-caution/40 bg-caution/5 px-3 py-1.5 text-dense text-caution-700 dark:text-caution-400" data-testid="repo-archived">
      <Archive className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span>This repo is archived: it is read-only.</span>
      {maintainer ? (
        <Link href={`${repoHref('/repo/settings', addr)}#${REPO_DANGER_ANCHOR}`} className="hit-area font-medium underline" data-testid="repo-unarchive-link">
          Unarchive in Settings
        </Link>
      ) : null}
    </div>
  )
}

/** Tailwind's `md`: from here the header has its search box and room for every action. */
const HEADER_WIDE = 768

/**
 * Whether a phone gets the one-line header: the front page introduces the repo (and has Fork, Star
 * and the rest), every other page gives that space to what it shows. `hasBody`: the page has
 * something under the header, not a notice in its place.
 */
export function briefOnPhones(pathname: string, hasBody: boolean): boolean {
  return hasBody && pathname.replace(/\/$/, '') !== '/repo'
}

export function RepoHeader({ home, addr, hasBody = true }: { home: RepoHome; addr: RepoAddress; hasBody?: boolean }): JSX.Element {
  const pathname = bareRoute(usePathname())
  const current = activeRepoTab(pathname)
  const refParam = useParam('ref')
  const counts = useTargetCounts(home.repo)
  const membersOnly = useMembersOnlyOpen(home.repo)
  const { role } = useViewerRole(home.repo)
  // A member of the organization that owns this public repo asks for changes the organization signs.
  const settingsTab = settingsTabFor(role, useOrgMember(home.repo.ownerId) && home.repo.visibility === 'public')
  const boards = useBoardsDeployed(home.repo.forge)
  const brief = briefOnPhones(pathname, hasBody)
  const wide = useMinWidth(HEADER_WIDE)
  const TitleTag = hasBody && VIEWS_WITH_OWN_H1.includes(pathname) ? 'div' : 'h1'
  // The owner pill reads the same name: no extra request. Look-alikes of known names (TS-24).
  // An organization with no DPNS name shows the name it chose, read once with the owner chip.
  const { dpns: ownerLookup, name } = useOwnerName(home.repo.ownerId)
  const shownOwner = name ?? undefined
  // The address bar shows the page's short URL, by the owner's name once read (CJ-6).
  useShortAddressBar(home.repo.visibility, ownerLookup)
  const repoName = home.repo.name || addr.name
  const lookalikes = [
    shownOwner ? { kind: 'owner' as const, name: shownOwner, identity: home.repo.ownerId } : null,
    // Another owner's repo of the very same name is worth a note, unless this one is a fork.
    {
      kind: 'repo' as const,
      name: repoName,
      identity: home.repo.ownerId,
      repoId: home.repo.repoId,
      label: `${ownerLabel(home.repo.ownerId, shownOwner)}/${repoName}`,
      sameNameCounts: !home.v2.forkOf,
      ...(home.v2.forkOf ? { forkOf: home.v2.forkOf } : {}),
    },
  ]
  const tabs = [
    { key: 'code', label: 'Code', path: '/repo', icon: Code2, refAware: true, count: null },
    { key: 'issues', label: 'Issues', path: '/repo/issues', icon: MessageSquare, refAware: false, count: counts.issues, membersOnly: membersOnly.issues, letters: membersOnly.issueLetters },
    { key: 'pulls', label: 'Pull requests', path: '/repo/pulls', icon: GitPullRequest, refAware: false, count: counts.pulls, membersOnly: membersOnly.pulls, letters: membersOnly.pullLetters },
    ...(showsBoardsTab(boards, current) ? [{ key: 'boards', label: 'Boards', path: '/repo/boards', icon: KanbanSquare, refAware: false, count: null }] : []),
    { key: 'releases', label: 'Releases', path: '/repo/releases', icon: Tag, refAware: false, count: null },
    ...(settingsTab === 'settings'
      ? [{ key: 'settings', label: 'Settings', path: '/repo/settings', icon: Settings, refAware: false, count: null }]
      : settingsTab === 'members'
        ? [{ key: 'settings', label: 'Members', path: '/repo/settings', icon: Users, refAware: false, count: null }]
        : []),
  ]

  return (
    <div className="mb-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {/* The chips wrap below the title on a narrow screen rather than squeezing it. */}
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 text-prose">
          {/* The page's h1 (L-60), the repo's owner / name, unless the view has its own title. */}
          <TitleTag className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1 text-prose font-normal" data-testid="repo-title">
            {/* The owner keeps its own width, name and id both, up to the line: a pill squeezed
                below its width drew over the name (the id inside it cannot shrink), and capped at
                45vw it cut a DPNS name to three letters on a phone. "/ name" goes under it when the
                two do not fit one line, and the name truncates. */}
            <span className="flex min-w-0 max-w-full shrink-0">
              <OwnerAuthor ownerId={home.repo.ownerId} nameOnly={brief && !wide && ownerLookup != null} className="min-w-0 max-w-full" />
            </span>
            <span className="flex min-w-0 max-w-full items-center gap-2">
              <span className="text-anvil-300 dark:text-anvil-600" aria-hidden>/</span>
              <Link href={repoHref('/repo', addr)} className="hit-area min-w-0 truncate font-mono font-semibold text-anvil-900 hover:text-forge-800 dark:text-anvil-50 dark:hover:text-forge-400">
                {home.repo.name || addr.name}
              </Link>
            </span>
          </TitleTag>
          {home.repo.visibility === 'private' ? <PrivateChip home={home} /> : null}
          <MembersChip home={home} />
          <OwnerChip ownerId={home.repo.ownerId} />
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-1 sm:gap-2">
          <CodeSearchBox addr={addr} />
          <CopyLinkButton
            repo={addr}
            visibility={home.repo.visibility}
            iconOnlyOnPhones
            className="border-transparent bg-transparent text-anvil-500 hover:bg-anvil-100 hover:text-anvil-800 dark:border-transparent dark:text-anvil-400 dark:hover:bg-anvil-800 dark:hover:text-anvil-100"
          />
          {/* Turning a phone must not hide an open Fork dialog, which is drawn in here. */}
          <div className={cn('contents', brief && 'max-md:[&:not(:has([role=dialog]))]:hidden')} data-testid="repo-header-actions">
            <div role="group" aria-label="Fork or pin" className="inline-flex items-center [&>button:not(:first-of-type)]:-ml-px [&>button:not(:first-of-type)]:rounded-l-none [&>button:not(:last-of-type)]:rounded-r-none">
              {home.repo.visibility === 'public' ? <ForkButton parent={home.repo} defaults={{ defaultBranch: home.defaultBranch, description: home.description }} primary={false} /> : null}
              <PinButton repo={home.repo} member={role !== null} />
            </div>
            <WatchButton repo={home.repo} />
            <StarButton repo={home.repo} count={home.starCount} lookalikes={lookalikes} />
            <RepoMoreMenu home={home} addr={addr} load={current === 'code'} />
          </div>
        </div>
      </div>

      {home.v2.forkOf ? <ForkedFrom home={home} /> : null}

      <LookalikeNote subjects={lookalikes} className="mt-2" />
      <OrgConnectNote ownerId={home.repo.ownerId} />

      {home.description ? (
        <p className={cn('mt-2 max-w-3xl text-dense text-anvil-600 dark:text-anvil-300', brief && 'max-md:hidden')}>{home.description}</p>
      ) : null}

      <MovedBanner home={home} />
      <SealOffBanner home={home} />

      {home.config?.archived ? <ArchivedBanner addr={addr} maintainer={role === 'maintainer'} /> : null}

      {/* Nav: on a phone the tabs scroll sideways, with a fade on the side that has more. */}
      <TabStrip activeKey={pathname} label="Repository" className="mt-4">
        {tabs.map((tab) => {
          const active = tab.key === current
          const Icon = tab.icon
          return (
            <Link
              key={tab.path}
              href={repoHref(tab.path, addr, tab.refAware && refParam ? { ref: refParam } : {})}
              data-repo-tab={tab.key}
              aria-current={active ? 'page' : undefined}
              className={cn(
                'inline-flex shrink-0 items-center justify-center gap-1 border-b-2 px-1.5 py-2 text-dense transition-colors sm:gap-1.5 sm:px-3 coarse:min-h-11 coarse:min-w-11',
                active
                  ? 'border-forge-500 text-anvil-900 dark:text-anvil-50'
                  : 'border-transparent text-anvil-600 hover:text-anvil-800 dark:text-anvil-400 dark:hover:text-anvil-100',
              )}
            >
              <Icon className="hidden h-3.5 w-3.5 sm:inline" aria-hidden />
              <TabLabel label={tab.label} />
              {tab.count !== null ? (
                <span className={cn('rounded-full bg-anvil-100 px-1.5 text-[11px] tabular-nums text-anvil-700 dark:bg-anvil-800 dark:text-anvil-200', tab.count === 0 && 'max-sm:hidden')}>
                  {tab.count}
                </span>
              ) : null}
              {tab.count !== null && 'membersOnly' in tab && ((tab.membersOnly !== null && tab.membersOnly > 0) || tab.letters > 0) ? (
                <span className="text-[11px] text-anvil-500 dark:text-anvil-400" data-testid="members-only-share">
                  ({[tab.membersOnly !== null && tab.membersOnly > 0 ? `${tab.membersOnly} members-only` : null, tab.letters > 0 ? `${tab.letters} to specific people` : null].filter((x) => x !== null).join(', ')})
                </span>
              ) : null}
            </Link>
          )
        })}
      </TabStrip>
    </div>
  )
}

/**
 * The lock chip (`ux-dx-spec.md` §9): a member reading with their key sees which epoch the view
 * decrypted with; everyone else sees that the repo is private.
 */
function PrivateChip({ home }: { home: RepoHome }): JSX.Element {
  const keys = home.private?.access === 'member' ? [...home.private.session.resolution.keys.keys()] : []
  const epoch = keys.length > 0 ? Math.max(...keys) : null
  return (
    <span
      data-testid="private-chip"
      title={epoch !== null ? `Private · decrypted with your key (epoch ${epoch})` : 'Private repository'}
      className="inline-flex items-center gap-1 rounded bg-anvil-100 px-1.5 py-0.5 text-[11px] text-anvil-600 dark:bg-anvil-800 dark:text-anvil-300"
    >
      <Lock className="h-3 w-3" aria-hidden />
      Private
    </span>
  )
}

function RepoMoreMenu({ home, addr, load }: { home: RepoHome; addr: RepoAddress; load: boolean }): JSX.Element | null {
  const policy = useDeferredSecurityPolicy(home, load)
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  useDismiss(open, root, () => setOpen(false))
  if (!policy) return null
  return (
    <div ref={root} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label="More repository links"
        title="More"
        data-testid="repo-more"
        className="inline-flex h-7 items-center rounded-md px-1.5 text-anvil-500 hover:bg-anvil-100 hover:text-anvil-800 coarse:min-h-11 coarse:min-w-11 coarse:justify-center dark:text-anvil-400 dark:hover:bg-anvil-800 dark:hover:text-anvil-100"
      >
        <MoreHorizontal className="h-4 w-4" aria-hidden />
      </button>
      {open ? (
        <div
          className="absolute right-0 z-30 mt-1 w-44 rounded-md border border-anvil-200 bg-white p-1 shadow-md dark:border-anvil-750 dark:bg-anvil-900"
        >
          <Link
            href={repoHref('/repo/security', addr)}
            onClick={() => setOpen(false)}
            data-testid="repo-more-security"
            className="flex items-center gap-2 rounded px-2 py-1.5 text-dense text-anvil-700 hover:bg-anvil-100 hover:text-anvil-900 coarse:min-h-11 dark:text-anvil-200 dark:hover:bg-anvil-800 dark:hover:text-anvil-50"
          >
            <ShieldCheck className="h-3.5 w-3.5 text-anvil-500 dark:text-anvil-400" aria-hidden />
            Security policy
          </Link>
        </div>
      ) : null}
    </div>
  )
}
