'use client'

/**
 * `/notifications` — the local inbox (`ux-dx-spec.md` §5.10). Items are computed in this
 * browser from the chain by the header's poller; this page lists them, marks them read, and
 * says exactly what is watched.
 */

import Link from 'next/link'
import { useMemo, useState } from 'react'
import { Bell, CheckCheck, RefreshCw } from 'lucide-react'
import { AppShell } from '@/components/app-shell'
import { NeedsSignature } from '@/components/org/needs-signature'
import { SignInButton } from '@/components/sign-in-button'
import { Author } from '@/components/author'
import { WithAge } from '@/components/ui/with-age'
import { Button } from '@/components/ui/button'
import { EmptyState, ErrorState, Spinner } from '@/components/ui/states'
import { NotDeployedState, isForgeDeployed } from '@/components/ui/network-badge'
import { useAuth } from '@/contexts/auth-context'
import { useInboxActions, useInboxStore } from '@/hooks/use-inbox'
import { NOTIFY_URL } from '@/lib/notify/config'
import { inboxHref } from '@/components/inbox-href'
import { ThreadIcon } from '@/components/thread-icon'
import { useThreadStates } from '@/hooks/use-thread-states'
import type { RowState } from '@/lib/view/thread-state'
import {
  inboxEmpty,
  INBOX_FILTERS,
  MAX_REPOS,
  MAX_REPO_THREADS,
  MAX_THREADS,
  groupThreads,
  inboxReachNote,
  matchesFilter,
  subsByThread,
  threadReasons,
  watchCounts,
  type InboxFilter,
  type InboxItem,
  type InboxThread,
  type ThreadReason,
} from '@/lib/view/inbox'
import { plural, timeAgo } from '@/lib/view'
import { cn } from '@/lib/utils'

/** Why I get a thread, in the row's words (GitHub's reason labels). */
const REASON_LABEL: Readonly<Record<ThreadReason, string>> = {
  author: 'author',
  commented: 'comment',
  assigned: 'assigned',
  'review-requested': 'review requested',
  reviewed: 'reviewed',
  mentioned: 'mention',
  watching: 'your repo',
}
/** The one reason a row shows: the most specific. */
const REASON_ORDER: readonly ThreadReason[] = ['review-requested', 'assigned', 'mentioned', 'author', 'reviewed', 'commented']

export default function NotificationsPage(): JSX.Element {
  const { identity, locked } = useAuth()
  const { items, subs, prefs, polling, lastPoll, lastFeeds, error } = useInboxStore()
  const { markRead, markAllRead, setPrefs, pollNow } = useInboxActions()
  const [filter, setFilter] = useState<'unread' | 'all'>('unread')
  // GitHub's reason filters (QW2-056): Assigned, Participating, Mentioned, Review requested.
  const [reason, setReason] = useState<InboxFilter | null>(null)
  // One row per thread (an issue, a PR, a repo's pushes), as GitHub lists them (QW-066).
  const threads = useMemo(() => {
    const index = subsByThread(subs)
    return groupThreads(items).map((t) => ({ thread: t, reasons: threadReasons(t, index) }))
  }, [items, subs])
  const counts = subs ? watchCounts(subs) : null
  const byReason = useMemo(
    () => (reason === null ? threads : threads.filter((t) => matchesFilter(t.reasons, reason))),
    [threads, reason],
  )
  const shown = filter === 'unread' ? byReason.filter((t) => t.thread.unread > 0) : byReason
  const unread = byReason.filter((t) => t.thread.unread > 0).length
  const states = useThreadStates(shown.map((t) => t.thread), subs)
  const visibleUnreadIds = useMemo(
    () => byReason.flatMap((t) => t.thread.items.filter((i) => !i.read).map((i) => i.id)),
    [byReason],
  )

  if (!isForgeDeployed()) {
    return (
      <AppShell>
        <NotDeployedState />
      </AppShell>
    )
  }
  if (!identity) {
    return (
      <AppShell>
        <div className="mx-auto max-w-xl space-y-4">
          <EmptyState
            heading="h1"
            icon={Bell}
            title={locked ? 'Unlock to see your notifications' : 'Sign in to see your notifications'}
            body={inboxEmpty(NOTIFY_URL !== null)}
            action={<SignInButton />}
          />
          <NeedsSignature />
        </div>
      </AppShell>
    )
  }

  return (
    <AppShell>
      <div className="mx-auto max-w-3xl space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-xl">Notifications</h1>
          <div className="flex flex-wrap items-center gap-2">
            {polling ? <Spinner label="Checking the chain" /> : null}
            <Button variant="ghost" size="sm" onClick={pollNow} disabled={polling}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden /> Check now
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void (reason === null ? markAllRead() : markRead(visibleUnreadIds))}
              disabled={unread === 0}
              data-testid="inbox-mark-read"
            >
              <CheckCheck className="h-3.5 w-3.5" aria-hidden /> {reason === null ? 'Mark all read' : 'Mark shown read'}
            </Button>
          </div>
        </div>

        <NeedsSignature />

        {/* One row on a phone, scrolled sideways, so the list starts on the first screen. */}
        <div className="-mx-4 flex items-center gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 sm:pb-0" data-testid="inbox-filters">
          <div role="group" aria-label="Show" className="inline-flex shrink-0 rounded-md border border-anvil-200 p-0.5 dark:border-anvil-750">
            {(['unread', 'all'] as const).map((f) => (
              <button
                key={f}
                type="button"
                aria-pressed={filter === f}
                onClick={() => setFilter(f)}
                className={cn('whitespace-nowrap rounded px-3 py-1 text-dense font-medium coarse:min-h-11', filter === f ? 'bg-forge-500/15 text-forge-800 dark:text-forge-300' : 'text-anvil-600 dark:text-anvil-300')}
              >
                {f === 'unread' ? `Unread (${unread})` : `All (${byReason.length})`}
              </button>
            ))}
          </div>
          <div role="group" aria-label="Reason" className="flex shrink-0 gap-1.5 sm:flex-wrap" data-testid="inbox-reasons">
            {INBOX_FILTERS.map((r) => {
              const count = threads.filter((t) => matchesFilter(t.reasons, r.id) && t.thread.unread > 0).length
              return (
                <button
                  key={r.id}
                  type="button"
                  aria-pressed={reason === r.id}
                  onClick={() => setReason(reason === r.id ? null : r.id)}
                  data-reason={r.id}
                  className={cn(
                    'shrink-0 whitespace-nowrap rounded-full border px-3 py-1 text-dense coarse:min-h-11',
                    reason === r.id
                      ? 'border-forge-500 bg-forge-500/15 font-medium text-forge-800 dark:text-forge-300'
                      : 'border-anvil-200 text-anvil-600 hover:border-anvil-300 dark:border-anvil-750 dark:text-anvil-300 dark:hover:border-anvil-600',
                  )}
                >
                  {r.label}
                  {count > 0 ? <span className="ml-1 font-mono text-[11px] text-anvil-500 dark:text-anvil-400">{count}</span> : null}
                </button>
              )
            })}
          </div>
        </div>

        {error && items.length > 0 ? (
          <div
            role="alert"
            data-testid="inbox-refresh-error"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-dense text-danger-700 dark:text-danger-400"
          >
            <span className="min-w-0 flex-1 break-words">Could not refresh notifications: {error}</span>
            <Button variant="outline" size="sm" onClick={pollNow} disabled={polling}>
              Try again
            </Button>
          </div>
        ) : null}

        {error && items.length === 0 ? (
          <ErrorState message={error} onRetry={pollNow} />
        ) : shown.length === 0 ? (
          <div data-testid="inbox-empty">
            <EmptyState
              icon={Bell}
              title={
                filter === 'unread' && byReason.length > 0
                  ? 'All caught up'
                  : reason !== null
                    ? INBOX_FILTERS.find((r) => r.id === reason)?.none ?? 'Nothing new'
                    : filter === 'unread' && items.length > 0
                      ? 'All caught up'
                      : 'Nothing new'
              }
              body={inboxEmpty(NOTIFY_URL !== null)}
            />
          </div>
        ) : (
          <ul className="divide-y divide-anvil-200 overflow-hidden rounded-lg border border-anvil-200 dark:divide-anvil-800 dark:border-anvil-800" data-testid="inbox-list">
            {shown.map(({ thread: t, reasons }) => (
              <ThreadRow
                key={t.key}
                thread={t}
                state={states.get(t.key)}
                newChip={filter === 'all'}
                reason={REASON_ORDER.find((r) => reasons.has(r)) ?? null}
                onRead={() => {
                  const ids = t.items.filter((i) => !i.read).map((i) => i.id)
                  if (ids.length > 0) void markRead(ids)
                }}
              />
            ))}
          </ul>
        )}

        <section className="rounded-lg border border-anvil-200 p-4 text-dense dark:border-anvil-800" aria-labelledby="watching">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 id="watching" className="font-medium">What this browser watches</h2>
            <span className="text-[12px] text-anvil-500 dark:text-anvil-400">
              {lastPoll ? `Last checked ${timeAgo(lastPoll)}` : 'Not checked yet'}
            </span>
          </div>
          {prefs ? (
            <div className="mt-2.5 flex flex-wrap gap-x-5 gap-y-1">
              <label className="flex items-center gap-2 coarse:min-h-11">
                <input type="checkbox" className="h-4 w-4 accent-forge-600" checked={prefs.stars} onChange={(e) => void setPrefs({ ...prefs, stars: e.target.checked })} />
                Also watch repos I starred
              </label>
              <label className="flex items-center gap-2 coarse:min-h-11">
                <input type="checkbox" className="h-4 w-4 accent-forge-600" checked={prefs.pushes} onChange={(e) => void setPrefs({ ...prefs, pushes: e.target.checked })} />
                Tell me about pushes to repos I watch
              </label>
            </div>
          ) : null}
          <p className="mt-2 text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="inbox-reach-note">
            {inboxReachNote(NOTIFY_URL !== null)}
          </p>
          {subs && (subs.droppedRepos > 0 || subs.droppedThreads > 0 || (subs.incomplete && subs.incomplete.length > 0)) ? (
            <ul className="mt-2 list-inside list-disc space-y-1 text-[12px] text-anvil-600 dark:text-anvil-300">
              {subs.droppedRepos > 0 ? (
                <li>
                  Capped at {MAX_REPOS} repos: {subs.droppedRepos} more are not watched.
                </li>
              ) : null}
              {subs.droppedThreads > 0 ? (
                <li>
                  Capped at the {MAX_THREADS} threads you joined most recently: {subs.droppedThreads} older ones are not watched.
                </li>
              ) : null}
              {subs.incomplete && subs.incomplete.length > 0 ? (
                <li className="text-caution-700 dark:text-caution-400" data-partial="true">
                  Could not read all of: {subs.incomplete.join('; ')}.
                </li>
              ) : null}
            </ul>
          ) : null}
          <details className="mt-2 text-[12px] text-anvil-500 dark:text-anvil-400">
            <summary className="w-fit cursor-pointer hover:text-anvil-700 coarse:inline-flex coarse:min-h-11 coarse:items-center dark:hover:text-anvil-200">
              Watched sources &amp; details
            </summary>
            <div className="mt-2 space-y-2">
              {subs && counts !== null ? (
                <ul className="list-inside list-disc space-y-1 text-anvil-600 dark:text-anvil-300">
                  <li>
                    {plural(counts.member, 'repo')} you own or belong to: new issues and pull
                    requests{prefs?.pushes ? ', pushes' : ''}; where you write or triage, also comments and state changes on the {MAX_REPO_THREADS} newest issues and pull requests of the last two weeks.
                  </li>
                  <li>
                    {plural(counts.watched, 'repo')} you watch (on every device): new issues and pull
                    requests{prefs?.pushes ? ', pushes' : ''}.
                  </li>
                  <li>
                    {plural(counts.joined, 'issue or pull request', 'issues and pull requests')} you
                    opened or commented on: comments, state changes, and reviews on your pull requests
                    {subs.reviewIndexes?.toAuthor ? ' (on every pull request you opened)' : ''}.
                  </li>
                  <li>
                    {plural(counts.addressed, 'issue or pull request', 'issues and pull requests')} you
                    were assigned or asked to review (on every device): the assignment, comments and state changes.
                  </li>
                  {subs.reviewIndexes?.author ? (
                    <li>
                      {plural(counts.seen, 'pull request or issue', 'pull requests and issues')} you
                      reviewed (on every device) or were mentioned in (as this browser saw it): comments and state changes.
                    </li>
                  ) : (
                    <li>
                      {plural(counts.seen, 'pull request or issue', 'pull requests and issues')} you
                      reviewed or were mentioned in, as this browser saw it: comments and state changes.
                    </li>
                  )}
                  {prefs?.stars ? <li>{plural(counts.starred, 'starred repo')}: new issues and pull requests.</li> : null}
                </ul>
              ) : (
                <p>Working out your repos and threads…</p>
              )}
              {lastFeeds ? (
                <p>
                  {lastFeeds.read} of {plural(lastFeeds.total, 'feed')} this round{lastFeeds.failed ? `, ${lastFeeds.failed} failed (retried next round)` : ''}. Your own actions never notify you.
                </p>
              ) : null}
            </div>
          </details>
        </section>
      </div>
    </AppShell>
  )
}

function ThreadRow({
  thread,
  state,
  newChip,
  reason,
  onRead,
}: {
  thread: InboxThread
  state: RowState | undefined
  /** The "new" chip: on the All tab only (every Unread row is new, and tinted). */
  newChip: boolean
  reason: ThreadReason | null
  onRead: () => void
}): JSX.Element {
  const latest = thread.items[0] as InboxItem
  const more = thread.items.length - 1
  const unread = thread.unread > 0
  return (
    <li className={cn('flex items-start gap-3 px-3 py-2.5 sm:px-4', unread ? 'bg-forge-500/5' : 'bg-transparent')} data-read={!unread} data-testid="inbox-thread" data-events={thread.items.length}>
      <ThreadIcon thread={thread} state={state} />
      {/* Touch: the thread link covers its whole text column (the meta line holds no links). */}
      <div className="relative min-w-0 flex-1">
        <Link href={inboxHref(latest)} onClick={onRead} className="block text-dense hover:underline coarse:after:absolute coarse:after:inset-x-0 coarse:after:-inset-y-2.5 coarse:after:content-['']">
          <span className="font-mono text-anvil-500 dark:text-anvil-400">{thread.repo.name}</span>
          {thread.target ? (
            <>
              {' '}
              <span className="font-mono text-anvil-500 dark:text-anvil-400">#{thread.target.number}</span>{' '}
              <span className="font-medium text-anvil-900 dark:text-anvil-50">{thread.target.title}</span>
            </>
          ) : null}
        </Link>
        <p className="mt-0.5 text-[12px] leading-5 text-anvil-500 dark:text-anvil-400">
          <Author identityId={latest.actor} link={false} className="align-middle" /> <WithAge text={latest.what} age={timeAgo(latest.at)} />
          {more > 0 ? <span className="whitespace-nowrap"> · {plural(more, 'earlier event')}</span> : null}
          {reason !== null ? (
            <span className="ml-1.5 whitespace-nowrap rounded-full border border-anvil-200 px-1.5 align-middle text-[10px] text-anvil-600 dark:border-anvil-750 dark:text-anvil-300" data-testid="inbox-reason">
              {REASON_LABEL[reason]}
            </span>
          ) : null}
          {unread && newChip ? (
            <span className="ml-1.5 whitespace-nowrap rounded bg-forge-700 px-1 align-middle text-[10px] font-semibold uppercase text-white" data-testid="inbox-new">
              {thread.unread > 1 ? `${thread.unread} new` : 'new'}
            </span>
          ) : null}
        </p>
      </div>
      {unread ? (
        <Button variant="ghost" size="sm" onClick={onRead} aria-label={`Mark read: ${thread.target ? `#${thread.target.number} ${thread.target.title}` : latest.kind === 'repoPublic' ? `${thread.repo.name} made public` : `pushes to ${thread.repo.name}`}`}>
          <CheckCheck className="h-3.5 w-3.5" aria-hidden /> <span className="hidden sm:inline">Read</span>
        </Button>
      ) : null}
    </li>
  )
}
