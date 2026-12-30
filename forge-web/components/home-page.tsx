'use client'

/**
 * `/`: a signed-in (or locked) returning user's home, everyone else the landing (wave 20). The home
 * shows what needs me (the inbox's unread threads), my repos, and recent activity, with one
 * primary action: the notifications when something is new, else New repository (a locked
 * session's is the header's Unlock).
 *
 * In a browser that signed in before, `returningHomeScript` hides the landing before the first
 * paint; this drops that once the session is known, so the landing never flashes for a member.
 */

import Link from 'next/link'
import { useEffect, useMemo, useState } from 'react'
import { Bell, CheckCheck, Lock, Plus, UserPlus, X } from 'lucide-react'
import { AppShell } from '@/components/app-shell'
import { Author } from '@/components/author'
import { inboxHref, inviteeHref } from '@/components/inbox-href'
import { ThreadIcon } from '@/components/thread-icon'
import { LandingContent } from '@/components/landing-page'
import { Button, buttonClass } from '@/components/ui/button'
import { ListSkeleton, Spinner } from '@/components/ui/states'
import { DownloadProgressBar, UnreachableBanner } from '@/components/ui/platform-status'
import { WithAge } from '@/components/ui/with-age'
import { isForgeDeployed } from '@/components/ui/network-badge'
import { useAuth } from '@/contexts/auth-context'
import { useAsync, type AsyncState } from '@/hooks/use-async'
import { useDpnsName } from '@/hooks/use-dpns-name'
import { useInboxActions, useInboxStore } from '@/hooks/use-inbox'
import { usePendingInvites } from '@/hooks/use-pending-invites'
import { usePrivateTitles } from '@/hooks/use-private-titles'
import { repoHref } from '@/hooks/use-query-param'
import { useSdk } from '@/hooks/use-sdk'
import { useThreadStatesRead } from '@/hooks/use-thread-states'
import { listReposByOwner, plural, timeAgo, type DiscoveredRepo } from '@/lib/view'
import type { PendingInviteRow } from '@/lib/view/home-invites'
import { HOME_REPOS, HOME_STATE_HOLD_MS, RETURNING_ATTR, homeAction, homeRepos, homeStateThreads, homeStatesPending, homeThreads } from '@/lib/view/home'
import { groupThreads, headlineItem, type InboxThread, type ItemReason } from '@/lib/view/inbox'
import type { RowState } from '@/lib/view/thread-state'
import { cn } from '@/lib/utils'

export function HomePage(): JSX.Element {
  const { identity, lockedIdentity, resuming, vaultsLoaded, vaultsError, vaultsSlow } = useAuth()
  const me = identity ?? lockedIdentity
  // Whether this browser's session is known: signed in, locked, or neither (slow storage is not yet known).
  const settled = !resuming && (identity !== null || vaultsLoaded || (vaultsError !== null && !vaultsSlow))
  useEffect(() => {
    if (settled) document.documentElement.removeAttribute(RETURNING_ATTR)
  }, [settled])
  return <AppShell wide>{settled && me !== null && isForgeDeployed() ? <SignedInHome me={me} locked={identity === null} /> : <LandingContent />}</AppShell>
}

function SignedInHome({ me, locked }: { me: string; locked: boolean }): JSX.Element {
  const name = useDpnsName(me)
  const { items, loaded } = useInboxStore()
  const { unreadTotal } = homeThreads(useMemo(() => groupThreads(items), [items]))
  const action = homeAction(unreadTotal)
  const primary = buttonClass({ variant: 'primary' })
  const { sdk, ready, network } = useSdk()
  const mine = useAsync(() => listReposByOwner(sdk!, me, { network, counts: true }), [me, network], { enabled: ready && sdk !== null })
  return (
    <div className="space-y-6 pt-2" data-testid="home">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="min-w-0 break-words text-2xl">{name ? `Welcome, ${name}` : 'Welcome'}</h1>
        {locked ? null : !loaded ? (
          // Its place, until the stored notifications say which action it is.
          <span className={cn(primary, 'invisible')} aria-hidden>
            <Plus className="h-4 w-4" /> New repository
          </span>
        ) : action.kind === 'notifications' ? (
          <Link href="/notifications/" className={primary} data-testid="home-primary">
            <Bell className="h-4 w-4" aria-hidden /> {plural(action.unread, 'new notification')}
          </Link>
        ) : (
          <Link href="/new/" className={primary} data-testid="home-primary">
            <Plus className="h-4 w-4" aria-hidden /> New repository
          </Link>
        )}
      </header>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="min-w-0 space-y-6 lg:col-span-2">
          <Activity key={me} me={me} owned={mine.data?.owned ?? null} locked={locked} />
        </div>
        <YourRepos me={me} mine={mine} locked={locked} />
      </div>
    </div>
  )
}

/** Why an item is mine to act on, when it says more than following the thread. */
const REASON: Readonly<Partial<Record<ItemReason, string>>> = {
  review_requested: 'review requested',
  assign: 'assigned',
  mention: 'mention',
}

function Activity({ me, owned, locked }: { me: string; owned: readonly DiscoveredRepo[] | null; locked: boolean }): JSX.Element {
  const { items, subs, loaded, polling, lastPoll, error } = useInboxStore()
  const invites = usePendingInvites(me, owned, !locked)
  const { markRead, pollNow } = useInboxActions()
  // Who is ready to join has its own list below, with what to do about it.
  const threads = usePrivateTitles(useMemo(() => groupThreads(items.filter((i) => i.joins !== true)), [items]))
  const known = useThreadStatesRead(homeStateThreads(threads), subs)
  const { states } = known
  const { unread, unreadTotal, needsTotal, recent } = homeThreads(threads, known)
  const holding = useFirstListHold(!locked && loaded && (items.length > 0 || lastPoll !== null), homeStatesPending(threads, known))
  const onRead = (t: InboxThread): void => {
    const ids = t.items.filter((i) => !i.read).map((i) => i.id)
    if (ids.length > 0) void markRead(ids)
  }
  let body: JSX.Element | null
  if (locked) body = <p className="text-dense text-anvil-600 dark:text-anvil-300">Unlock to check what&apos;s new in your repos and threads.</p>
  else if (items.length === 0 && error !== null)
    body = (
      <p className="flex flex-wrap items-center gap-2 text-dense text-anvil-600 dark:text-anvil-300" data-testid="home-inbox-error">
        Could not check for activity.
        <Button variant="outline" size="sm" onClick={pollNow} disabled={polling}>
          Try again
        </Button>
      </p>
    )
  // Not "all caught up" before this browser's stored items are read, nor before a first check.
  // Nor before the unread threads' states are read (a short while at most): a merged or closed one moves to Recent.
  else if (!loaded || (items.length === 0 && lastPoll === null) || holding) body = <Spinner label="Checking for activity" />
  // An accepted invitation is something to do: not "all caught up" beside it.
  else if (unread.length === 0 && invites.rows.length > 0) body = null
  else if (unread.length === 0)
    body = (
      <p className="flex items-center gap-2 text-dense text-anvil-600 dark:text-anvil-300" data-testid="home-caught-up">
        <CheckCheck className="h-4 w-4 text-forge-600 dark:text-forge-400" aria-hidden /> {unreadTotal > 0 ? <>Nothing is waiting on you. What&apos;s new is below.</> : <>You&apos;re all caught up.</>}
      </p>
    )
  else body = <ThreadList threads={unread} states={states} onRead={onRead} testId="home-needs-you" />

  return (
    <>
      <section aria-labelledby="home-needs" className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="home-needs" className="text-lg">
            Needs you
          </h2>
          {locked ? null : (
            <Link href="/notifications/" className="hit-area text-dense text-forge-700 underline dark:text-forge-300">
              {needsTotal > unread.length ? `All notifications (${needsTotal - unread.length} more)` : 'All notifications'}
            </Link>
          )}
        </div>
        {body}
        {invites.rows.length > 0 ? <InviteList rows={invites.rows} onDismiss={invites.dismiss} /> : null}
      </section>
      {!locked && !holding && recent.length > 0 ? (
        <section aria-labelledby="home-recent" className="space-y-3">
          <h2 id="home-recent" className="text-lg">
            Recent activity
          </h2>
          <ThreadList threads={recent} states={states} onRead={onRead} testId="home-recent" />
        </section>
      ) : null}
    </>
  )
}

/**
 * Whether the first lists wait for the unread threads' states (`pending`), from when the activity
 * is `ready` until they are read or {@link HOME_STATE_HOLD_MS} pass. Once the lists show, a thread
 * arriving later never hides them again.
 */
function useFirstListHold(ready: boolean, pending: boolean): boolean {
  const [over, setOver] = useState(false)
  useEffect(() => {
    if (over || !ready) return
    if (!pending) {
      setOver(true)
      return
    }
    const timer = setTimeout(() => setOver(true), HOME_STATE_HOLD_MS)
    return () => clearTimeout(timer)
  }, [over, ready, pending])
  return !over && pending
}

function ThreadList({ threads, states, onRead, testId }: { threads: readonly InboxThread[]; states: ReadonlyMap<string, RowState>; onRead?: (t: InboxThread) => void; testId: string }): JSX.Element {
  return (
    <ul className="divide-y divide-anvil-200 overflow-hidden rounded-lg border border-anvil-200 dark:divide-anvil-800 dark:border-anvil-800" data-testid={testId}>
      {threads.map((t) => {
        const latest = headlineItem(t)
        const why = t.items.map((i) => (i.reason ? REASON[i.reason] : undefined)).find((r) => r !== undefined)
        return (
          <li key={t.key} className="relative flex items-start gap-3 px-3 py-2.5 sm:px-4" data-testid="home-thread">
            <ThreadIcon thread={t} state={states.get(t.key)} />
            <div className="min-w-0 flex-1">
              <Link
                href={inboxHref(latest)}
                onClick={onRead ? () => onRead(t) : undefined}
                className="block break-words text-dense hover:underline coarse:after:absolute coarse:after:inset-0 coarse:after:content-['']"
              >
                <span className="font-mono text-anvil-500 dark:text-anvil-400">{t.repo.name}</span>
                {t.target ? (
                  <>
                    {' '}
                    <span className="font-mono text-anvil-500 dark:text-anvil-400">#{t.target.number}</span>{' '}
                    <span className="font-medium text-anvil-900 dark:text-anvil-50">{t.target.title}</span>
                  </>
                ) : null}
              </Link>
              <p className="mt-0.5 text-[12px] leading-5 text-anvil-500 dark:text-anvil-400">
                <Author identityId={latest.actor} link={false} className="align-middle" /> <WithAge text={latest.what} age={timeAgo(latest.at)} />
                {why ? (
                  <span className="ml-1.5 whitespace-nowrap rounded-full border border-anvil-200 px-1.5 align-middle text-[10px] text-anvil-600 dark:border-anvil-750 dark:text-anvil-300">{why}</span>
                ) : null}
              </p>
            </div>
          </li>
        )
      })}
    </ul>
  )
}

/**
 * Who agreed to join one of my repos (their `consent`: an accepted invite link, or anyone's own
 * ask, as nothing records an invitation) and is not a member yet: adding them is mine to do. The
 * action opens Settings → Members with their row in view, where I pick the role.
 */
function InviteList({ rows, onDismiss }: { rows: readonly PendingInviteRow[]; onDismiss: (row: PendingInviteRow) => void }): JSX.Element {
  return (
    <ul className="divide-y divide-anvil-200 overflow-hidden rounded-lg border border-anvil-200 dark:divide-anvil-800 dark:border-anvil-800" data-testid="home-invites">
      {rows.map((row) => (
        <li key={`${row.repo.key}:${row.identity}`} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5 sm:px-4" data-testid="home-invite">
          <UserPlus className="h-4 w-4 shrink-0 text-forge-700 dark:text-forge-400" aria-hidden />
          <p id={`invite-${row.repo.key}-${row.identity}`} className="min-w-0 flex-1 break-words text-dense text-anvil-700 dark:text-anvil-200">
            <Author identityId={row.identity} link={false} className="align-middle" /> is ready to join{' '}
            <span className="font-mono text-anvil-900 dark:text-anvil-50">{row.repo.name}</span>
            <span className="ml-1.5 text-[12px] text-anvil-500 dark:text-anvil-400">{timeAgo(row.at)}</span>
          </p>
          <div className="flex shrink-0 items-center gap-1">
            <Link
              href={inviteeHref({ owner: row.repo.ownerId, name: row.repo.slug, repoId: row.repo.key }, row.identity)}
              className={buttonClass({ variant: 'outline', size: 'sm' })}
              aria-describedby={`invite-${row.repo.key}-${row.identity}`}
              data-testid="home-invite-add"
            >
              Add as member
            </Link>
            <button
              type="button"
              onClick={() => onDismiss(row)}
              aria-label="Dismiss"
              aria-describedby={`invite-${row.repo.key}-${row.identity}`}
              title="Dismiss. They stay under Settings → Members."
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-anvil-500 hover:bg-anvil-100 hover:text-anvil-800 coarse:h-11 coarse:w-11 dark:text-anvil-400 dark:hover:bg-anvil-800 dark:hover:text-anvil-100"
              data-testid="home-invite-dismiss"
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
          </div>
        </li>
      ))}
    </ul>
  )
}

function YourRepos({ me, mine, locked }: { me: string; mine: AsyncState<{ owned: DiscoveredRepo[]; member: DiscoveredRepo[] }>; locked: boolean }): JSX.Element {
  const { status, retry } = useSdk()
  const repos = mine.data ? homeRepos(mine.data.owned, mine.data.member) : null
  const total = mine.data ? mine.data.owned.length + mine.data.member.length : 0
  return (
    <section aria-labelledby="home-repos" className="min-w-0 space-y-3" data-testid="home-repos">
      <h2 id="home-repos" className="text-lg">
        Your repos
      </h2>
      {mine.error !== null ? (
        <p className="flex flex-wrap items-center gap-2 text-dense text-anvil-600 dark:text-anvil-300">
          Could not read your repos.
          <Button variant="outline" size="sm" onClick={mine.reload}>
            Try again
          </Button>
        </p>
      ) : repos === null && status.phase === 'error' ? (
        <UnreachableBanner status={status} onRetry={retry} />
      ) : repos === null ? (
        <>
          {status.phase === 'downloading' ? <DownloadProgressBar status={status} /> : null}
          <ListSkeleton rows={3} />
        </>
      ) : repos.length === 0 ? (
        <p className="text-dense text-anvil-600 dark:text-anvil-300" data-testid="home-no-repos">
          No repos yet.{' '}
          <Link href="/new/" className="hit-area text-forge-700 underline dark:text-forge-300">
            Create one
          </Link>
          , or{' '}
          <Link href="/mirror/" className="hit-area text-forge-700 underline dark:text-forge-300">
            mirror one from GitHub
          </Link>
          .
        </p>
      ) : (
        <>
          <ul className="divide-y divide-anvil-200 overflow-hidden rounded-lg border border-anvil-200 dark:divide-anvil-800 dark:border-anvil-800">
            {repos.map((r) => (
              <RepoRow key={r.key} repo={r} me={me} />
            ))}
          </ul>
          {/* Explore lists them signed in only. */}
          {locked ? null : (
            <Link href="/explore/#mine" className="hit-area inline-block text-dense text-forge-700 underline dark:text-forge-300" data-testid="home-all-mine">
              {total > HOME_REPOS ? `All ${total} repos, your issues and pull requests` : 'Your issues, pull requests and stars'}
            </Link>
          )}
        </>
      )}
    </section>
  )
}

function RepoRow({ repo, me }: { repo: DiscoveredRepo; me: string }): JSX.Element {
  const href = repoHref('/repo', { owner: repo.ownerId, name: repo.slug, repoId: repo.key })
  const member = repo.ownerId !== me
  return (
    <li className="relative px-3 py-2.5 sm:px-4" data-testid="home-repo">
      <div className="flex min-w-0 items-center gap-1.5">
        {repo.visibility === 'private' ? <Lock className="h-3.5 w-3.5 shrink-0 text-anvil-500 dark:text-anvil-400" aria-label="Private" /> : null}
        <Link href={href} className="min-w-0 truncate font-mono text-dense text-anvil-900 hover:underline coarse:after:absolute coarse:after:inset-0 coarse:after:content-[''] dark:text-anvil-50">
          {repo.name}
        </Link>
      </div>
      {member || repo.pushedAt ? (
        <p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 text-[12px] text-anvil-500 dark:text-anvil-400">
          {member ? <Author identityId={repo.ownerId} link={false} nameOnly className="align-middle" /> : null}
          {member && repo.role ? <span>· {repo.role}</span> : null}
          {repo.pushedAt ? <span>{member ? '· ' : ''}pushed {timeAgo(repo.pushedAt)}</span> : null}
        </p>
      ) : null}
    </li>
  )
}
