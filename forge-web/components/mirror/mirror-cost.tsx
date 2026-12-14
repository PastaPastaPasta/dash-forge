'use client'

import { FiatNote } from '@/components/ui/fiat-note'
import { useAsync } from '@/hooks/use-async'
import { PUSH_COST_DASH } from '@/lib/sdk/cost'
import {
  EXPENSIVE_DASH,
  firstRunCap,
  RUNNER_KEY_MAX_DASH,
  estimateMirrorCost,
  formatDashAmount,
  githubActivity,
  type ChoiceCost,
  type CostLine,
  type GithubActivity,
  type MirrorCost,
} from '@/lib/mirror/cost'
import type { GithubRepo } from '@/lib/mirror/wizard'
import { cn } from '@/lib/utils'

export interface MirrorCostState {
  readonly cost: MirrorCost
  readonly activity: GithubActivity | null
  readonly loading: boolean
  /** GitHub did not give the counts (a private repository, or the anonymous lookups ran out). */
  readonly uncounted: string | null
  /** Read GitHub's counts again, after a failure. */
  readonly retry?: () => void
}

/** A settled {@link MirrorCostState} (tests, and counts read elsewhere). */
export function staticMirrorCost(sizeKib: number, activity: GithubActivity | null = null): MirrorCostState {
  return { cost: estimateMirrorCost(sizeKib, activity), activity, loading: false, uncounted: null }
}

/** The whole mirror's price for `github`, from GitHub's counts once they are read. */
export function useMirrorCost(github: GithubRepo | null): MirrorCostState {
  const isPrivate = github?.private === true
  const read = useAsync(() => githubActivity(github!), [github?.owner ?? '', github?.name ?? ''], { enabled: github !== null && !isPrivate })
  const activity = github !== null && read.data ? read.data : null
  const cost = estimateMirrorCost(github?.sizeKib ?? 0, activity)
  const uncounted = isPrivate
    ? 'GitHub doesn’t tell this browser a private repository’s size or counts, so the totals are lower bounds.'
    : read.error
      ? `GitHub didn’t give the repository’s counts (${read.error}), so its branches, tags, releases, issues and comments aren’t priced yet and the totals are lower bounds.`
      : null
  return { cost, activity, loading: github !== null && !isPrivate && !read.settled, uncounted, retry: read.error || activity?.commentsAtLeast ? read.reload : undefined }
}

function Dash({ dash, strong = false, atLeast = false }: { dash: number; strong?: boolean; atLeast?: boolean }): JSX.Element {
  return (
    <span>
      {atLeast ? 'at least ' : null}
      <span className={cn('whitespace-nowrap font-mono', strong && 'font-medium text-dash-600 dark:text-dash-400')}>{formatDashAmount(dash)} DASH</span>
      <FiatNote dash={dash} />
    </span>
  )
}

function Lines({ lines }: { lines: readonly CostLine[] }): JSX.Element {
  return (
    <ul className="space-y-0.5">
      {lines.map((l) => (
        <li key={l.key} className="flex flex-wrap justify-between gap-x-3">
          <span>
            {l.label}
            {l.count !== undefined ? <span className="text-fg-muted"> · {l.count.toLocaleString('en-US')}</span> : null}
          </span>
          <span className="font-mono">{l.dash === 0 ? '0 (off Platform)' : `${formatDashAmount(l.dash)} DASH`}</span>
        </li>
      ))}
    </ul>
  )
}

/** What each storage choice is called. Storage of your own (a bucket or an IPFS pin) prices as `bucket`. */
export const CHOICE_LABELS: Readonly<Record<ChoiceCost['kind'], string>> = { bucket: 'Pinata or your own bucket', platform: 'Dash Platform' }

/** The chosen storage's mirror total, as on its option. `records`: with issues and PRs. */
export function ChoicePrice({ state, kind, records = false }: { state: MirrorCostState; kind: ChoiceCost['kind']; records?: boolean }): JSX.Element {
  const { cost, activity, loading } = state
  if (loading) return <span className="font-mono text-fg-muted">…</span>
  const c = cost[kind]
  return <Dash dash={records ? c.fullTotal : c.codeTotal} strong atLeast={(!cost.counted) || (records && activity?.commentsAtLeast === true)} />
}

/**
 * What goes with the chosen storage's total: the price of a later push, notes on how complete the
 * counts are, and the comparison with the other choice and the itemised total, folded.
 * `runnerKey`: the Action's path, where a first run must fit one runner key.
 */
export function MirrorCostNotes({ state, kind, records = false, runnerKey = false }: { state: MirrorCostState; kind: ChoiceCost['kind']; records?: boolean; runnerKey?: boolean }): JSX.Element {
  const { cost, activity, loading, uncounted, retry } = state
  const chosen = cost[kind]
  const other = cost[kind === 'bucket' ? 'platform' : 'bucket']
  const atLeast = !cost.counted && !loading
  const partial = activity?.commentsAtLeast === true
  const firstRun = runnerKey && !loading ? Number(firstRunCap(chosen, records)) : null
  return (
    <>
      <p className="text-[12px] text-fg-muted">
        Then about {formatDashAmount(chosen.perPushDash)} DASH a push{kind === 'platform' ? `, plus ${PUSH_COST_DASH.perMib} DASH per MiB of new code` : ''}. A run with nothing new costs nothing.
      </p>
      {loading ? <p className="text-[12px] text-fg-muted">Reading the repository&apos;s issues and comments from GitHub…</p> : null}
      {partial && retry ? (
        <p className="text-[12px] text-fg-muted" data-testid="mirror-cost-partial">
          GitHub&apos;s anonymous lookups ran low, so not every comment was counted.{' '}
          <button type="button" className="underline" onClick={retry}>Count again</button>
        </p>
      ) : null}
      {uncounted ? (
        <p className="text-[12px] text-fg-muted" data-testid="mirror-cost-uncounted">
          {uncounted}{' '}
          {retry ? <button type="button" className="underline" onClick={retry}>Try again</button> : <>dg import --dry-run gives dg&apos;s own estimate, an upper bound.</>}
        </p>
      ) : null}
      {firstRun !== null && firstRun > RUNNER_KEY_MAX_DASH ? (
        <p className="text-[12px]" data-testid="mirror-cost-key-note">
          The first run can need up to about {formatDashAmount(firstRun)} DASH, more than a runner key holds ({RUNNER_KEY_MAX_DASH} DASH): {kind === 'platform' ? 'pick Pinata or your own bucket, or ' : ''}{records ? 'leave issues and PRs out, or ' : ''}do the first copy with dg import from your computer, then let the Action keep it in sync.
        </p>
      ) : null}
      <details className="text-[12px]" data-testid="mirror-cost-details">
        <summary className="w-fit cursor-pointer text-fg-muted coarse:inline-flex coarse:min-h-11 coarse:items-center">Compare, and what&apos;s in this price</summary>
        <div className="mt-2 space-y-3">
          {loading ? null : (
            <p data-testid="mirror-cost-compare">
              {CHOICE_LABELS[other.kind]} instead: <Dash dash={records ? other.fullTotal : other.codeTotal} atLeast={atLeast || (records && partial)} />
              {records ? '' : ' for the code backup'}.
            </p>
          )}
          <div className="space-y-1">
            <p className="font-medium">First upload, {CHOICE_LABELS[kind]}</p>
            <Lines lines={chosen.firstUpload} />
          </div>
          {cost.counted && chosen.records.length > 0 ? (
            <div className="space-y-1">
              <p className="font-medium">Issues and PRs, if you include them</p>
              <Lines lines={chosen.records} />
              {partial ? <p className="text-fg-muted">This repository has even more comments than were counted here.</p> : null}
              <p className="text-fg-muted">Then each new issue, comment or review costs about 0.0005–0.0013 DASH.</p>
            </div>
          ) : null}
          <p className="text-fg-muted">
            Based on Dash Platform fees measured on testnet and GitHub&apos;s counts. Pinata or your bucket provider bills its own storage. dg import --dry-run gives dg&apos;s own estimate, an upper bound, before anything is written.
          </p>
        </div>
      </details>
    </>
  )
}

/**
 * The whole mirror's price with the chosen storage; the other choice is folded into "Compare".
 * The code backup (code and releases, the default) leads; issues and PRs are an optional add-on.
 * `records`: issues and PRs are (true) or are not (false) part of the mirror, or not chosen yet.
 * `label`: what the chosen storage is called here (default: {@link CHOICE_LABELS}).
 */
export function MirrorCostSummary({
  github,
  state,
  kind,
  label,
  records,
  runnerKey = false,
  heading = 'The mirror itself',
}: {
  github: GithubRepo
  state: MirrorCostState
  kind: ChoiceCost['kind']
  label?: string
  records?: boolean
  runnerKey?: boolean
  heading?: string
}): JSX.Element {
  const { cost, activity, loading } = state
  const chosen = cost[kind]
  // A step with the issues box prices them beside it.
  const showRecords = records === undefined && (cost.counted || loading)
  return (
    <section className="space-y-2 rounded-md border border-anvil-200 p-3 text-dense dark:border-anvil-750" aria-label={heading} data-testid="mirror-cost">
      <p className="font-medium">
        {heading}: github.com/{github.owner}/{github.name}
        <span className="block text-[12px] font-normal text-fg-muted">Paid by the mirror&apos;s runs, separately from any fee on this page.</span>
      </p>
      <ul className="space-y-1.5">
        <li className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5" data-testid={`mirror-cost-${kind}`}>
          <span>
            <span className="font-medium">{label ?? CHOICE_LABELS[kind]}</span>
            <span className="text-fg-muted"> · {records === true ? 'total' : 'code backup'}</span>
          </span>
          <ChoicePrice state={state} kind={kind} records={records === true} />
        </li>
        {showRecords ? (
          <li className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 text-fg-muted" data-testid="mirror-cost-records">
            <span>Optional: add issues, PRs and comments</span>
            <span>+{loading ? '…' : <Dash dash={chosen.recordsDash} atLeast={activity?.commentsAtLeast === true} />}</span>
          </li>
        ) : null}
      </ul>
      <MirrorCostNotes state={state} kind={kind} records={records === true} runnerKey={runnerKey} />
    </section>
  )
}

/** One line for the side panel: the chosen storage's total, or both before one is chosen. */
export function MirrorCostRail({ state, kind = null, label }: { state: MirrorCostState; kind?: ChoiceCost['kind'] | null; label?: string }): JSX.Element {
  const { cost } = state
  const prefix = cost.counted ? 'about' : 'at least'
  const records = kind ? cost[kind].recordsDash : cost.bucket.recordsDash
  return (
    <span data-testid="mirror-cost-rail">
      {kind
        ? `${prefix} ${formatDashAmount(cost[kind].codeTotal)} DASH with ${label ?? CHOICE_LABELS[kind]}`
        : `${cost.counted ? 'from' : 'at least'} ${formatDashAmount(cost.bucket.codeTotal)} DASH with Pinata or a bucket, ${formatDashAmount(cost.platform.codeTotal)} on Platform`}
      {cost.counted && records > 0 ? `. Issues and PRs add ${state.activity?.commentsAtLeast ? 'at least ' : ''}${formatDashAmount(records)} DASH` : ''}
    </span>
  )
}

/**
 * The price of adding issues and PRs, shown beside the box that turns them on. `kind`: the chosen
 * storage; without one (the command line, where dg may still store on Platform) both are given.
 */
export function RecordsPrice({ state, kind }: { state: MirrorCostState; kind?: ChoiceCost['kind'] }): JSX.Element {
  const { cost, activity, loading } = state
  const muted = 'block text-[12px] text-fg-muted'
  if (loading) return <span className={muted} data-testid="mirror-records-price">Adds … (reading GitHub&apos;s counts)</span>
  if (!cost.counted) return <span className={muted} data-testid="mirror-records-price">Not priced: GitHub didn&apos;t give this repository&apos;s counts. dg import --dry-run gives dg&apos;s estimate.</span>
  const own = cost[kind ?? 'bucket'].recordsDash
  if (own === 0) return <span className={muted} data-testid="mirror-records-price">Adds nothing: there are no issues or PRs to copy.</span>
  const partial = activity?.commentsAtLeast === true
  return (
    <span className={cn('block text-[12px]', Math.max(own, kind ? own : cost.platform.recordsDash) >= EXPENSIVE_DASH ? 'font-medium' : 'text-fg-muted')} data-testid="mirror-records-price">
      Adds {partial ? '' : 'about '}<Dash dash={own} atLeast={partial} />
      {kind ? '' : <> with your own storage, {partial ? '' : 'about '}<Dash dash={cost.platform.recordsDash} atLeast={partial} /> on Platform</>} for this repository&apos;s issues, PRs, comments and reviews.
    </span>
  )
}
