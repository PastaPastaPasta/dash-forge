'use client'

/**
 * A branch's or tag's activity (epic E5): every push, force-push, move and deletion of the ref,
 * and every change to whether it is protected, newest first (`lib/rules/refHistory.ts`). The
 * history comes from the repo chrome store this tab usually holds already (`readRefHistory`), so
 * the list itself costs no request. Whether a branch move kept the old tip is git knowledge: the
 * newest {@link CONTAINS_CHECKED} moves are checked through the browse reader, a bounded walk
 * each; a move that cannot be checked reads "updated", never a guess.
 *
 * A bot's push (phase 4E) reads "@ci-bot (bot)", and one readers mark outside its access (a grant
 * older than its current member row, or pushed while a maintainer had suspended it; §24.5) says
 * "Outside the access @ci-bot was given". Read only where the contract has push grants.
 */

import Link from 'next/link'
import { useMemo } from 'react'
import { ArrowLeft, GitBranch, GitCommitHorizontal, Lock, LockOpen, Tag, Trash2, TriangleAlert } from 'lucide-react'
import { Author } from '@/components/author'
import { Time } from '@/components/repo/byline'
import { Oid } from '@/components/ui/oid'
import { EmptyState, ErrorState, LoadingBlock } from '@/components/ui/states'
import { repoHref, type RepoAddress } from '@/hooks/use-query-param'
import { useAsync } from '@/hooks/use-async'
import { useBrowse } from '@/hooks/use-browse'
import { useSdk } from '@/hooks/use-sdk'
import { useTrustView } from '@/hooks/use-trust-view'
import { repoContractIds, repoKey } from '@/lib/repo'
import { readRefHistory } from '@/lib/repo/ref-history'
import { readBotPushMarks } from '@/lib/repo/push-grants'
import type { PushMark } from '@/lib/rules/push-grant'
import { useHandle } from '@/components/repo/bot-handle'
import { refHistory, type RefEvent } from '@/lib/rules/refHistory'
import type { RepoHome } from '@/lib/view'
import { plural } from '@/lib/view'
import { tipContains } from '@/lib/view/head-updates'
import { cn } from '@/lib/utils'

/** How many of the newest branch moves are checked for a force-push. */
export const CONTAINS_CHECKED = 20
/** Commits read in all, across those checks: the worst case a page makes (each check stops at 500). */
export const CONTAINS_COMMITS = 1000
/** How many entries the page lists, newest first. */
export const ACTIVITY_SHOWN = 100

const pairKey = (from: string, to: string): string => `${from}:${to}`

function Badge({ tone, children }: { tone: 'danger' | 'caution' | 'verify' | 'plain'; children: React.ReactNode }): JSX.Element {
  return (
    <span
      className={cn(
        'shrink-0 rounded-full border px-1.5 text-[11px] font-medium leading-[18px]',
        tone === 'danger' && 'border-danger/40 bg-danger/5 text-danger-700 dark:text-danger-400',
        tone === 'caution' && 'border-caution/40 bg-caution/5 text-caution-700 dark:text-caution-400',
        tone === 'verify' && 'border-verify/40 bg-verify/5 text-verify-700 dark:text-verify-400',
        tone === 'plain' && 'border-anvil-300 text-anvil-600 dark:border-anvil-700 dark:text-anvil-300',
      )}
      data-testid="activity-badge"
    >
      {children}
    </span>
  )
}

function CommitLink({ addr, oid }: { addr: RepoAddress; oid: string }): JSX.Element {
  return (
    <Link href={repoHref('/repo/commit', addr, { oid })} className="hit-area hover:text-forge-800 dark:hover:text-forge-400">
      <Oid value={oid} copyable={false} />
    </Link>
  )
}

/** "Outside the access @ci-bot was given" (§24.5). */
function OutsideBadge({ bot }: { bot: string }): JSX.Element {
  return <Badge tone="caution">Outside the access {useHandle(bot)} was given</Badge>
}

/** One entry: who, what, from and to, when; a bot's push says so, and whether it was outside its access. */
function EventRow({ e, addr, configAuthor, bot = false, mark }: { e: RefEvent; addr: RepoAddress; configAuthor: string | undefined; bot?: boolean; mark?: PushMark | undefined }): JSX.Element {
  const who = e.by ?? configAuthor
  const icon =
    e.kind === 'deleted' ? (
      <Trash2 className="h-3.5 w-3.5" aria-hidden />
    ) : e.kind === 'forcePushed' || e.kind === 'moved' ? (
      <TriangleAlert className="h-3.5 w-3.5 text-danger-700 dark:text-danger-400" aria-hidden />
    ) : e.kind === 'diverged' ? (
      <TriangleAlert className="h-3.5 w-3.5 text-caution-700 dark:text-caution-400" aria-hidden />
    ) : e.kind === 'protectionLifted' ? (
      <LockOpen className="h-3.5 w-3.5 text-caution-700 dark:text-caution-400" aria-hidden />
    ) : e.kind === 'protectionAdded' || e.kind === 'protectionRestored' ? (
      <Lock className="h-3.5 w-3.5 text-verify-700 dark:text-verify-400" aria-hidden />
    ) : (
      <GitCommitHorizontal className="h-3.5 w-3.5" aria-hidden />
    )
  // The badge carries the meaning where there is one; the verb stays neutral beside it.
  const verb: Record<RefEvent['kind'], string> = {
    created: 'created it at',
    pushed: 'pushed',
    forcePushed: 'pushed',
    updated: 'pushed',
    moved: 'pushed',
    diverged: 'pushed',
    deleted: 'deleted it',
    protectionAdded: 'protected it',
    protectionLifted: 'changed the settings',
    protectionRestored: 'changed the settings',
  }
  const badge =
    e.kind === 'forcePushed' ? (
      <Badge tone="danger">force-pushed</Badge>
    ) : e.kind === 'moved' ? (
      <Badge tone="danger">moved</Badge>
    ) : e.kind === 'diverged' ? (
      <Badge tone="caution">diverged</Badge>
    ) : e.kind === 'protectionLifted' ? (
      <Badge tone="caution">protection lifted</Badge>
    ) : e.kind === 'protectionRestored' ? (
      <Badge tone="verify">protection restored</Badge>
    ) : null
  return (
    <li className="flex flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-anvil-100 px-4 py-2.5 text-dense last:border-b-0 dark:border-anvil-850" data-kind={e.kind}>
      <span className="text-anvil-500 dark:text-anvil-400">{icon}</span>
      {who ? <Author identityId={who} /> : <span className="text-anvil-600 dark:text-anvil-300">A maintainer</span>}
      {bot ? (
        <span className="text-anvil-500 dark:text-anvil-400" data-testid="activity-bot">
          (bot)
        </span>
      ) : null}
      <span>{verb[e.kind]}</span>
      {e.kind === 'created' && e.to !== null ? <CommitLink addr={addr} oid={e.to} /> : null}
      {e.from !== null && e.to !== null ? (
        <span className="inline-flex items-center gap-1">
          <CommitLink addr={addr} oid={e.from} />
          <span aria-hidden>→</span>
          <span className="sr-only">to</span>
          <CommitLink addr={addr} oid={e.to} />
        </span>
      ) : null}
      {e.kind === 'deleted' && e.from !== null ? (
        <span className="inline-flex items-center gap-1 text-anvil-600 dark:text-anvil-300">
          (was <CommitLink addr={addr} oid={e.from} />)
        </span>
      ) : null}
      {badge}
      {bot && mark === 'outside' && who ? <OutsideBadge bot={who} /> : null}
      <span className="ml-auto text-[12px] text-anvil-500 dark:text-anvil-400">
        <Time ms={e.at} withDate />
      </span>
    </li>
  )
}

export function RefActivityContent({ home, addr, refName }: { home: RepoHome; addr: RepoAddress; refName: string }): JSX.Element {
  const { sdk, ready, network } = useSdk(repoContractIds(home.repo))
  const isTag = refName.startsWith('refs/tags/')
  const shortName = refName.replace(/^refs\/(heads|tags)\//, '')
  // A private repo's branch and tag names are sealed: not listed here (they would sit in the URL).
  const readable = home.repo.visibility === 'public' && shortName !== ''
  const history = useAsync(() => readRefHistory(sdk!, home.repo, refName), [ready, repoKey(home.repo), network, refName], {
    enabled: ready && sdk !== null && readable,
  })
  const h = history.data
  // First without git: the ancestry questions the walk asks (a branch's only).
  const pairs = useMemo(() => {
    if (h === null || isTag) return []
    const asked: (readonly [string, string])[] = []
    refHistory(refName, h.refNameHash, h.updates, h.configs, (from, to) => {
      if (!asked.some(([f, t]) => f === from && t === to)) asked.push([from, to])
      return null
    })
    return asked.slice(-CONTAINS_CHECKED)
  }, [h, refName, isTag])
  const browse = useBrowse(pairs.length > 0 ? home.repo : null)
  const view = useTrustView()
  const shared = browse.data?.kind === 'ready' ? browse.data.context.reader : null
  const reader = useMemo(() => shared?.forView(view) ?? null, [shared, view])
  const checked = useAsync(
    async () => {
      const out = new Map<string, boolean | null>()
      const budget = { left: CONTAINS_COMMITS }
      // Newest first: the budget goes to the moves a reader sees first.
      for (const [from, to] of [...pairs].reverse()) out.set(pairKey(from, to), await tipContains(reader!, from, to, undefined, budget))
      return out
    },
    [reader, pairs.map(([f, t]) => pairKey(f, t)).join(',')],
    { enabled: reader !== null && pairs.length > 0 },
  )
  const events = useMemo(() => {
    if (h === null) return []
    const known = checked.data
    const all = refHistory(refName, h.refNameHash, h.updates, h.configs, (from, to) => known?.get(pairKey(from, to)) ?? null)
    return all.reverse()
  }, [h, refName, checked.data])
  const configAuthors = useMemo(() => new Map((h?.configs ?? []).map((c) => [c.id ?? '', c.author])), [h])
  // the repo's bots and the marks on their pushes (nothing read before the registration)
  const bots = useAsync(() => readBotPushMarks(sdk!, home.repo, h!.updates), [h, ready, network], { enabled: h !== null && ready && sdk !== null })

  const back = isTag ? '/repo/tags' : '/repo/branches'
  const Icon = isTag ? Tag : GitBranch
  const header = (
    <div className="flex flex-wrap items-center gap-2">
      <Link href={repoHref(back, addr)} className="hit-area inline-flex items-center gap-1 text-dense text-anvil-600 hover:text-forge-800 dark:text-anvil-300 dark:hover:text-forge-400">
        <ArrowLeft className="h-3.5 w-3.5" aria-hidden /> {isTag ? 'Tags' : 'Branches'}
      </Link>
      <h1 className="flex min-w-0 items-center gap-1.5 text-base font-semibold">
        <Icon className="h-4 w-4 shrink-0 text-anvil-500 dark:text-anvil-400" aria-hidden />
        <span className="truncate font-mono">{shortName}</span>
        <span className="font-normal text-anvil-500 dark:text-anvil-400">activity</span>
      </h1>
    </div>
  )
  if (!readable) {
    return (
      <div className="space-y-4">
        {shortName !== '' ? header : null}
        <EmptyState
          heading={shortName === '' ? 'h1' : 'h3'}
          icon={Icon}
          title={shortName === '' ? 'Choose a branch or tag' : 'Not available for private repositories yet'}
          body={shortName === '' ? 'Open a branch or tag from the Branches or Tags page to see its activity.' : 'Activity is shown for public repositories only for now.'}
        />
      </div>
    )
  }
  if (history.error !== null) {
    return (
      <div className="space-y-4">
        {header}
        <ErrorState title="Couldn't read this ref's history" message={history.error} onRetry={history.reload} />
      </div>
    )
  }
  if (h === null) {
    return (
      <div className="space-y-4">
        {header}
        <LoadingBlock label="Reading the history…" />
      </div>
    )
  }
  // A ref that never existed has no pushes, whatever its protection did.
  if (!events.some((e) => e.by !== null)) {
    return (
      <div className="space-y-4">
        {header}
        <EmptyState icon={Icon} title="No activity" body={`Nothing has ever been pushed to ${shortName}.`} />
      </div>
    )
  }
  const shown = events.slice(0, ACTIVITY_SHOWN)
  return (
    <div className="space-y-4">
      {header}
      <p className="text-[12px] text-anvil-500 dark:text-anvil-400">
        {plural(events.length, 'entry', 'entries')}, newest first, from the history on Platform.
        {checked.loading ? ' Checking which pushes kept the old commit…' : null}
      </p>
      <ol className="overflow-hidden rounded-lg border border-anvil-200 dark:border-anvil-800" data-testid="ref-activity">
        {shown.map((e) => (
          <EventRow
            key={`${e.kind}:${e.id}`}
            e={e}
            addr={addr}
            configAuthor={configAuthors.get(e.id)}
            bot={e.by !== null && bots.data?.bots.has(e.by) === true}
            mark={bots.data?.marks.get(e.id)}
          />
        ))}
      </ol>
      {events.length > shown.length ? (
        <p className="text-[12px] text-anvil-500 dark:text-anvil-400">
          Showing the newest {ACTIVITY_SHOWN}. <code className="font-mono">dg repo activity</code> lists them all.
        </p>
      ) : null}
    </div>
  )
}
