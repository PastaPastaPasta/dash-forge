'use client'

import { AlertTriangle } from 'lucide-react'
import { FiatNote } from '@/components/ui/fiat-note'
import { Button } from '@/components/ui/button'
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
const CHOICE_LABELS: Readonly<Record<ChoiceCost['kind'], string>> = { bucket: 'Pinata or your own bucket', platform: 'Dash Platform' }

/**
 * The whole mirror's price, one total per storage choice, the cheaper one named, details folded.
 * The code backup (code and releases, the default) leads; issues and PRs are an optional add-on.
 * `records`: issues and PRs are (true) or are not (false) part of the mirror, or not chosen yet.
 * `only`: show just the chosen storage. `onPickBucket`: a button that picks the cheaper choice.
 */
export function MirrorCostSummary({
  github,
  state,
  records,
  only,
  onPickBucket,
  heading = 'The mirror itself',
}: {
  github: GithubRepo
  state: MirrorCostState
  records?: boolean
  only?: 'bucket' | 'platform'
  onPickBucket?: () => void
  heading?: string
}): JSX.Element {
  const { cost, activity, loading, uncounted, retry } = state
  const atLeast = !cost.counted && !loading
  const choices: ChoiceCost[] = only ? [cost[only]] : [cost.bucket, cost.platform]
  const showRecords = records !== false && (cost.counted || loading)
  const saving = cost.platform.codeTotal - cost.bucket.codeTotal
  const expensiveCode = !only && cost.platform.codeTotal >= EXPENSIVE_DASH
  const recordsOf = only ? cost[only] : cost.bucket
  const expensiveRecords = records !== false && cost.counted && recordsOf.recordsDash >= EXPENSIVE_DASH
  // Comments GitHub was not asked to count in full make every total with them a lower bound.
  const partial = activity?.commentsAtLeast === true
  const chosen = only ? cost[only] : null
  const firstRun = chosen ? Number(firstRunCap(chosen, records === true)) : null
  return (
    <section className="space-y-2 rounded-md border border-anvil-200 p-3 text-dense dark:border-anvil-750" aria-label={heading} data-testid="mirror-cost">
      <p className="font-medium">
        {heading}: github.com/{github.owner}/{github.name}
        <span className="block text-[12px] font-normal text-fg-muted">Paid by the mirror&apos;s runs, separately from any fee on this page.</span>
      </p>
      <ul className="space-y-1.5">
        {choices.map((c) => (
          <li key={c.kind} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5" data-testid={`mirror-cost-${c.kind}`}>
            <span>
              <span className="font-medium">{CHOICE_LABELS[c.kind]}</span>
              <span className="text-fg-muted"> · {records === true ? 'total' : 'code backup'}</span>
              {!only && c.kind === 'bucket' && saving > 0.001 ? <span className="ml-1.5 text-[12px] text-verify-700 dark:text-verify-400">cheapest</span> : null}
            </span>
            {loading ? <span className="font-mono text-fg-muted">…</span> : <Dash dash={records === true ? c.fullTotal : c.codeTotal} strong atLeast={atLeast || (records === true && partial)} />}
          </li>
        ))}
        {showRecords && records !== true ? (
          <li className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 text-fg-muted" data-testid="mirror-cost-records">
            <span>Optional: add issues, PRs and comments</span>
            <span>+{loading ? '…' : <Dash dash={recordsOf.recordsDash} atLeast={partial} />}</span>
          </li>
        ) : null}
      </ul>
      <p className="text-[12px] text-fg-muted">
        Then about {formatDashAmount((only ? cost[only] : cost.bucket).perPushDash)} DASH a push{only === 'platform' ? `, plus ${PUSH_COST_DASH.perMib} DASH per MiB of new code` : !only ? ` with your own storage, ${formatDashAmount(cost.platform.perPushDash)} plus ${PUSH_COST_DASH.perMib} per new MiB on Platform` : ''}. A run with nothing new costs nothing.
      </p>
      {loading ? <p className="text-[12px] text-fg-muted">Reading the repository&apos;s issues and comments from GitHub…</p> : null}
      {partial && retry ? (
        <p className="text-[12px] text-fg-muted" data-testid="mirror-cost-partial">
          GitHub&apos;s anonymous lookups ran low, so not every comment was counted.{' '}
          <button type="button" className="underline" onClick={retry}>Count again</button>
        </p>
      ) : null}
      {uncounted ? (
        <p className="text-[12px] text-caution-700 dark:text-caution-400" data-testid="mirror-cost-uncounted">
          {uncounted}{' '}
          {retry ? <button type="button" className="underline" onClick={retry}>Try again</button> : <>dg import --dry-run gives dg&apos;s own estimate, an upper bound.</>}
        </p>
      ) : null}

      {expensiveCode ? (
        <p className="flex gap-1.5 text-caution-700 dark:text-caution-400" data-testid="mirror-cost-warning">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>
            Storing this code on Dash Platform costs {atLeast ? '' : 'about '}<Dash dash={cost.platform.codeTotal} atLeast={atLeast} />, permanently. Pinata or your own bucket does the same first upload for {atLeast ? '' : 'about '}<Dash dash={cost.bucket.codeTotal} atLeast={atLeast} />.
          </span>
        </p>
      ) : null}
      {expensiveRecords ? (
        <p className="flex gap-1.5 text-caution-700 dark:text-caution-400" data-testid="mirror-cost-records-warning">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>
            Issues, pull requests and their comments add {partial ? '' : 'about '}<Dash dash={recordsOf.recordsDash} atLeast={partial} />{only ? '' : ' with your own storage, more on Platform'}. A code backup leaves them out, and that is the default.
          </span>
        </p>
      ) : null}
      {firstRun !== null && firstRun > RUNNER_KEY_MAX_DASH ? (
        <p className="flex gap-1.5 text-caution-700 dark:text-caution-400" data-testid="mirror-cost-key-warning">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>
            The first run can need up to about <Dash dash={firstRun} />, more than a runner key can hold ({RUNNER_KEY_MAX_DASH} DASH). {only === 'platform' ? 'Use Pinata or your own bucket, or ' : ''}{records ? 'leave issues and PRs out, or ' : ''}do the first copy with dg import from your computer, then let the Action keep it in sync.
          </span>
        </p>
      ) : null}
      {onPickBucket && expensiveCode ? (
        <Button variant="outline" size="sm" onClick={onPickBucket} data-testid="mirror-cost-pick-bucket">
          Connect Pinata or a bucket (cheapest)
        </Button>
      ) : null}

      <details className="text-[12px]" data-testid="mirror-cost-details">
        <summary className="cursor-pointer text-fg-muted">What&apos;s in these totals</summary>
        <div className="mt-2 space-y-3">
          {choices.map((c) => (
            <div key={c.kind} className="space-y-1">
              <p className="font-medium">First upload, {c.kind === 'bucket' ? 'Pinata or your own bucket' : 'Dash Platform'}</p>
              <Lines lines={c.firstUpload} />
              <p className="text-fg-muted">
                Then about {formatDashAmount(c.perPushDash)} DASH a push
                {c.kind === 'platform' ? `, plus ${PUSH_COST_DASH.perMib} DASH for each MiB of new code` : ''}. A run with nothing new costs nothing.
              </p>
            </div>
          ))}
          {cost.counted && recordsOf.records.length > 0 ? (
            <div className="space-y-1">
              <p className="font-medium">Issues and PRs, if you include them{only === 'platform' ? '' : ' (Pinata or your own bucket)'}</p>
              <Lines lines={recordsOf.records} />
              {activity?.commentsAtLeast ? <p className="text-fg-muted">This repository has even more comments than were counted here.</p> : null}
              <p className="text-fg-muted">Then each new issue, comment or review costs about 0.0005–0.0013 DASH.</p>
            </div>
          ) : null}
          <p className="text-fg-muted">
            Based on Dash Platform fees measured on testnet and GitHub&apos;s counts. Pinata or your bucket provider bills its own storage. dg import --dry-run gives dg&apos;s own estimate, an upper bound, before anything is written.
          </p>
        </div>
      </details>
    </section>
  )
}

/** One line for the side panel: the cheapest full total and the Platform one. */
export function MirrorCostRail({ state }: { state: MirrorCostState }): JSX.Element {
  const { cost } = state
  return (
    <span data-testid="mirror-cost-rail">
      {cost.counted ? 'from' : 'at least'} {formatDashAmount(cost.bucket.codeTotal)} DASH with Pinata or a bucket, {formatDashAmount(cost.platform.codeTotal)} on Platform
      {cost.counted && cost.bucket.recordsDash > 0 ? `; issues and PRs add ${state.activity?.commentsAtLeast ? 'at least ' : ''}${formatDashAmount(cost.bucket.recordsDash)}` : ''}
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
    <span className={cn('block text-[12px]', Math.max(own, kind ? own : cost.platform.recordsDash) >= EXPENSIVE_DASH ? 'font-medium text-caution-700 dark:text-caution-400' : 'text-fg-muted')} data-testid="mirror-records-price">
      Adds {partial ? '' : 'about '}<Dash dash={own} atLeast={partial} />
      {kind ? '' : <> with your own storage, {partial ? '' : 'about '}<Dash dash={cost.platform.recordsDash} atLeast={partial} /> on Platform</>} for this repository&apos;s issues, PRs, comments and reviews.
    </span>
  )
}
