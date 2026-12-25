'use client'

/**
 * CompareContent — `/repo/compare?base=<ref>&head=<ref>` (L-30): what `head` has that `base` does
 * not, between any two branches, tags or commits of the repo, as GitHub's `base...head`: the
 * commits (`git log base..head`) and the diff from their merge base (`git diff -M base...head`).
 * Short names work (`?base=v22.0.0&head=develop`); a pair of branches offers "Create pull request".
 * The merge-base search reports how far it got and can be stopped, as on a PR.
 */

import Link from 'next/link'
import { useRef, useState } from 'react'
import { ArrowUpDown, GitBranch, GitCompare, GitPullRequest } from 'lucide-react'

import type { BrowseReader } from '@/lib/browse'
import { repoKey } from '@/lib/repo'
import { branchName, branchParam, isLive, plural, selectedTip, selectRef, shortOid, type RepoHome, type SelectedRef } from '@/lib/view'
import { isSealedMembersRef, isSealedRepo, isSealedSelectedRef, isSealedView, sealMembersOids } from '@/lib/view/private-nav'
import { loadComparison } from '@/lib/view/compare'
import { MergeBaseCancelledError } from '@/lib/view/pull-diff'
import { resolveTip, type PeeledTip } from '@/lib/view/tip'
import { AncestryError, parseAncestry, walkAncestry, type Ancestry, type AncestryStep } from '@/lib/view/ancestry'
import { useAsync } from '@/hooks/use-async'
import { repoHref, useParam, type RepoAddress } from '@/hooks/use-query-param'
import { BrowseBoundary } from '@/components/repo/browse-boundary'
import { GoToFileHotkey } from '@/components/repo/go-to-file'
import { DiffView } from '@/components/repo/diff-view'
import { CommitList } from '@/components/repo/pull-tabs'
import { ReadErrorState } from '@/components/repo/resolved-tip'
import { RefSwitcher } from '@/components/repo/ref-switcher'
import { Button, buttonClass } from '@/components/ui/button'
import { CopyLinkButton } from '@/components/ui/copy-link'
import { Oid } from '@/components/ui/oid'
import { EmptyState, ErrorState, Spinner } from '@/components/ui/states'
import { RepoVerification } from '@/components/repo/repo-scaffold'
import { cn } from '@/lib/utils'

/** Branches offered as buttons before a side is chosen. */
const SUGGESTED_BRANCHES = 5

export function CompareContent({ home, addr }: { home: RepoHome; addr: RepoAddress }): JSX.Element {
  const baseGiven = useParam('base')
  const defaultParam = branchParam(home.defaultBranch)
  const baseParam = baseGiven || defaultParam
  const headParam = useParam('head')
  // `master~5`, `HEAD^`: the ref they start from, then steps back through its history (QW3-046).
  const baseAncestry = parseAncestry(baseParam, defaultParam)
  const headAncestry = parseAncestry(headParam, defaultParam)
  const base = shownAs(selectRef(home.branches, home.tags, home.defaultBranch, baseAncestry.rev), baseParam, baseAncestry)
  const head = headParam ? shownAs(selectRef(home.branches, home.tags, home.defaultBranch, headAncestry.rev), headParam, headAncestry) : null
  const missing = [base, head].find((s): s is SelectedRef => s !== null && selectedTip(s) === null)
  const baseSealed = isSealedView(addr, home.repo.visibility, base)
  const headSealed = head !== null && isSealedView(addr, home.repo.visibility, head)
  const sealedCompare = baseSealed || headSealed
  const includeBase = baseGiven !== '' || baseSealed
  const canSealCompare =
    isSealedRepo(addr) ||
    isSealedMembersRef(addr, headParam) ||
    (includeBase && isSealedMembersRef(addr, baseParam))
  const sealedCompareHref =
    sealedCompare && headParam
      ? canSealCompare
        ? repoHref('/repo/compare', addr, { head: headParam, ...(includeBase ? { base: baseParam } : {}) })
        : null
      : undefined
  return (
    <div className="flex min-w-0 flex-col gap-4 [&>*]:min-w-0">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="flex items-center gap-2 text-xl">
            <GitCompare className="h-5 w-5 text-anvil-500 dark:text-anvil-400" aria-hidden /> Compare changes
          </h1>
          {/* GitHub's `/owner/name/compare/base...head` (QW-058); sealed compares use tokenized canonical links. */}
          {headParam && sealedCompareHref !== null ? (
            <CopyLinkButton
              repo={addr}
              target={{ kind: 'compare', head: headParam, ...(baseGiven ? { base: baseGiven } : {}) }}
              visibility={sealedCompare ? 'private' : home.repo.visibility}
              sealedHref={sealedCompareHref}
              className="ml-auto"
            />
          ) : null}
        </div>
      </div>
      <ComparePicker home={home} addr={addr} base={base} head={head} params={[baseParam, headParam]} />
      {/* The page has no rail (the diff takes the width), so its Verification card sits here,
          collapsed to its one line, as on every other code page (QW2-042); on a phone it follows the
          diff. It attests the compare side: the ref whose changes are shown. */}
      {head !== null && missing === undefined && headAncestry.steps.length === 0 ? (
        <div className="order-last lg:order-none">
          <RepoVerification home={home} selected={head} />
        </div>
      ) : null}
      {head === null ? (
        <ChooseHead home={home} addr={addr} base={base} baseParam={baseParam} />
      ) : missing !== undefined ? (
        <EmptyState icon={GitCompare} title="Nothing to compare" body={`No branch, tag or commit named ${missing.name} in ${home.repo.name}.`} />
      ) : (
        <BrowseBoundary repo={home.repo} addr={addr}>
          {(reader, retry) => (
            <Resolve reader={reader} retry={retry} home={home} addr={addr} base={base} head={head} params={[baseParam, headParam]} steps={[baseAncestry.steps, headAncestry.steps]} />
          )}
        </BrowseBoundary>
      )}
    </div>
  )
}

/** A selected ref under the name the URL gave it when it carries ancestry steps (`master~5`). */
function shownAs(selected: SelectedRef, param: string, ancestry: Ancestry): SelectedRef {
  return ancestry.steps.length === 0 ? selected : { ...selected, name: param }
}

/** The two sides, each chosen from the repo's branches and tags or typed as a commit; choosing one compares at once. */
function ComparePicker({
  home,
  addr,
  base,
  head,
  params: [baseParam, headParam],
}: {
  home: RepoHome
  addr: RepoAddress
  base: SelectedRef
  head: SelectedRef | null
  /** The sides as the URL names them ('' while the head is not chosen). */
  params: readonly [string, string]
}): JSX.Element {
  const hrefOf = (b: string, h: string): string => repoHref('/repo/compare', addr, { base: b, ...(h !== '' ? { head: h } : {}) })
  const side = (label: string, current: SelectedRef | null, hrefFor: (ref: string) => string): JSX.Element => (
    <div className="flex min-w-0 max-w-full items-center gap-2">
      <span className="w-16 shrink-0 text-[12px] font-medium text-anvil-600 sm:w-auto dark:text-anvil-300" aria-hidden>
        {label}
      </span>
      <div className="min-w-0 flex-1">
        <RefSwitcher home={home} addr={addr} current={current} pick={{ label, hrefFor }} />
      </div>
    </div>
  )
  return (
    <div role="group" aria-label="Refs to compare" className="flex items-center gap-2 rounded-lg border border-anvil-200 p-3 dark:border-anvil-800">
      <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-initial sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-4">
        {side('Base', base, (ref) => hrefOf(ref, headParam))}
        {side('Compare', head, (ref) => hrefOf(baseParam, ref))}
      </div>
      {head !== null ? (
        <Link href={hrefOf(headParam, baseParam)} className={cn(buttonClass({ variant: 'ghost' }), 'shrink-0')} aria-label="Swap base and compare" title="Swap base and compare" data-testid="compare-swap">
          <ArrowUpDown className="h-3.5 w-3.5 sm:rotate-90" aria-hidden />
        </Link>
      ) : null}
    </div>
  )
}

/** Nothing chosen to compare yet: the repo's other branches, one tap away. */
function ChooseHead({ home, addr, base, baseParam }: { home: RepoHome; addr: RepoAddress; base: SelectedRef; baseParam: string }): JSX.Element {
  const others = home.branches.filter((b) => isLive(b) && (base.isTag || branchName(b.refName) !== base.name)).slice(0, SUGGESTED_BRANCHES)
  return (
    <EmptyState
      icon={GitCompare}
      title={`What do you want to compare with ${base.name}?`}
      body={others.length > 0 ? 'Choose a branch, or pick any tag or commit above.' : 'Pick a tag or commit above.'}
      action={
        others.length > 0 ? (
          <div className="flex flex-wrap justify-center gap-2" data-testid="compare-suggestions">
            {others.map((b) => {
              const name = branchName(b.refName)
              return (
                <Link key={b.refName} href={repoHref('/repo/compare', addr, { base: baseParam, head: branchParam(name) })} className={cn(buttonClass({ variant: 'outline' }), 'max-w-full')}>
                  <GitBranch className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span className="truncate font-mono">{name}</span>
                </Link>
              )
            })}
          </div>
        ) : undefined
      }
    />
  )
}

/** Both sides peeled to commits (a tag names one; a short id resolves), then compared. */
function Resolve({
  reader,
  retry,
  home,
  addr,
  base,
  head,
  params,
  steps,
}: {
  reader: BrowseReader
  retry: () => void
  home: RepoHome
  addr: RepoAddress
  base: SelectedRef
  head: SelectedRef
  /** The refs as the URL names them (`tags/v1`, a full commit id), for links that keep them. */
  params: readonly [string, string]
  /** Each side's ancestry steps back from its ref (`~5`), none for a plain ref. */
  steps: readonly [readonly AncestryStep[], readonly AncestryStep[]]
}): JSX.Element {
  const key = repoKey(home.repo)
  const baseTip = selectedTip(base) as string
  const headTip = selectedTip(head) as string
  const tips = useAsync(async () => {
    const side = async (tip: string, selected: SelectedRef, back: readonly AncestryStep[]): Promise<PeeledTip> => {
      const t = await resolveTip(reader, tip, { repoKey: key, pinned: selected.pinned !== undefined })
      return back.length === 0 || t.type !== 'commit' ? t : { type: 'commit', oid: await walkAncestry(reader, t.oid, back, selected.name) }
    }
    try {
      return await Promise.all([side(baseTip, base, steps[0]), side(headTip, head, steps[1])])
    } catch (e) {
      if (e instanceof AncestryError) return e
      throw e
    }
  }, [baseTip, headTip, key, params[0], params[1]])
  if (tips.error !== null) return <ReadErrorState cause={tips.cause} retry={retry} addr={addr} repo={home.repo} />
  if (tips.data === null) return <Progress label="Reading both refs" />
  if (tips.data instanceof AncestryError) return <EmptyState icon={GitCompare} title="Nothing to compare" body={tips.data.message} />
  const [b, h] = tips.data
  const notCommit = ([[b, base], [h, head]] as const).find(([tip]) => tip.type !== 'commit')?.[1]
  if (notCommit !== undefined) return <EmptyState icon={GitCompare} title={`${notCommit.name} is not a commit`} body="Only commits (a branch, a tag of a commit, a commit id) have a history to compare." />
  const baseSealed = isSealedSelectedRef(addr, base)
  const headSealed = isSealedSelectedRef(addr, head)
  const sealedSide = baseSealed || headSealed
  if (baseSealed && reader.isMembersOnlyObject(b.oid)) sealMembersOids(addr, [b.oid])
  if (headSealed && reader.isMembersOnlyObject(h.oid)) sealMembersOids(addr, [h.oid])
  // Other pages take no ancestry suffix: their links name a stepped-back side by its commit id.
  const linked = [steps[0].length > 0 ? b.oid : params[0], steps[1].length > 0 ? h.oid : params[1]] as const
  // A stepped-back side is a commit, not its branch: no pull request is offered from or into it.
  const [shownBase, shownHead] = [steps[0].length > 0 ? { ...base, ref: undefined } : base, steps[1].length > 0 ? { ...head, ref: undefined } : head]
  return (
    <>
      {/* `t`: a file at the head side (QW2-043). */}
      <GoToFileHotkey reader={reader} repo={home.repo} tip={h} addr={addr} refParam={linked[1]} />
      <Compared key={`${b.oid}...${h.oid}`} reader={reader} addr={addr} base={shownBase} head={shownHead} params={linked} baseOid={b.oid} headOid={h.oid} sealedSide={sealedSide} />
    </>
  )
}

function Progress({ label, onStop }: { label: string; onStop?: () => void }): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-center gap-3 rounded-lg border border-anvil-200 px-4 py-6 dark:border-anvil-800" data-testid="compare-progress">
      <Spinner label={label} />
      {onStop ? (
        <Button size="sm" variant="ghost" onClick={onStop}>
          Stop
        </Button>
      ) : null}
    </div>
  )
}

function Compared({
  reader,
  addr,
  base,
  head,
  params: [baseParam, headParam],
  baseOid,
  headOid,
  sealedSide,
}: {
  reader: BrowseReader
  addr: RepoAddress
  base: SelectedRef
  head: SelectedRef
  params: readonly [string, string]
  baseOid: string
  headOid: string
  sealedSide: boolean
}): JSX.Element {
  const [read, setRead] = useState(0)
  const [searching, setSearching] = useState(true)
  const stop = useRef<AbortController | null>(null)
  const cmp = useAsync(
    (signal) => {
      const c = new AbortController()
      stop.current = c
      signal.addEventListener('abort', () => c.abort())
      setRead(0)
      setSearching(true)
      return loadComparison(reader, baseOid, headOid, {
        signal: c.signal,
        onProgress: (n) => c.signal.aborted || setRead(n),
        onMergeBase: () => c.signal.aborted || setSearching(false),
      })
    },
    [baseOid, headOid],
  )
  if (cmp.error !== null) {
    const stopped = cmp.cause instanceof MergeBaseCancelledError
    return <ErrorState title={stopped ? 'Comparison stopped' : undefined} message={cmp.error} onRetry={cmp.reload} />
  }
  const data = cmp.data
  if (data === null) {
    return searching && read > 0 ? (
      <Progress label={`Finding where the histories meet: ${read.toLocaleString('en-US')} commits read`} onStop={() => stop.current?.abort()} />
    ) : (
      <Progress label={searching ? 'Comparing' : 'Reading the commits and changed files'} />
    )
  }
  if (data.kind === 'identical') return <EmptyState icon={GitCompare} title="Nothing to compare" body={`${base.name} and ${head.name} are the same commit.`} />
  if (data.kind === 'unrelated') return <EmptyState icon={GitCompare} title="Nothing to compare" body={`${base.name} and ${head.name} have entirely different histories.`} />
  if (data.kind === 'up-to-date') {
    return (
      <EmptyState
        icon={GitCompare}
        title="There isn't anything to compare"
        body={`${base.name} is up to date with all commits from ${head.name}.`}
        action={
          <Link href={repoHref('/repo/compare', addr, { base: headParam, head: baseParam })} className="text-dense font-medium text-forge-700 underline underline-offset-2 dark:text-forge-400">
            Compare {head.name}...{base.name} instead
          </Link>
        }
      />
    )
  }
  const { diff, commits, mergeBase } = data
  if (sealedSide && commits.commits.length > 0) {
    sealMembersOids(
      addr,
      commits.commits.map((c) => c.oid).filter((o) => reader.isMembersOnlyObject(o)),
    )
  }
  const commitCount = plural(commits.total ?? `${commits.commits.length}+`, 'commit')
  const branches = base.ref !== undefined && !base.isTag && head.ref !== undefined && !head.isTag && base.ref.refName !== head.ref.refName
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-anvil-200 px-4 py-3 text-dense dark:border-anvil-800" data-testid="compare-summary">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-anvil-600 dark:text-anvil-300">
          <span className="font-medium text-anvil-800 dark:text-anvil-100">{commitCount}</span>
          <span>{plural(diff.truncated ? `${diff.changes.length.toLocaleString('en-US')}+` : diff.changes.length, 'file')} changed</span>
          <span className="flex items-center gap-1 text-[12px]">
            from merge base <Oid value={mergeBase} chars={7} copyable={false} />
          </span>
        </div>
        {branches ? (
          <Link
            href={repoHref('/repo/pulls/new', addr, { base: base.ref?.refName ?? baseParam, head: head.ref?.refName ?? headParam })}
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-forge-700 px-3 text-dense font-medium text-white hover:bg-forge-800"
            data-testid="compare-create-pr"
          >
            <GitPullRequest className="h-3.5 w-3.5" aria-hidden /> Create pull request
          </Link>
        ) : null}
      </div>
      <details open={commits.commits.length <= 10} className="group">
        <summary className="mb-2 cursor-pointer text-dense font-semibold text-anvil-700 coarse:py-3 dark:text-anvil-200">
          Commits ({commitCount})
        </summary>
        <CommitList commits={commits} addr={addr} allHint={`Clone the repo and run git log ${shortOid(mergeBase)}..${shortOid(headOid)} to see them all.`} />
      </details>
      <DiffView
        key={`${mergeBase}...${headOid}`}
        sides={{ base: reader, head: reader }}
        changes={diff.changes}
        truncated={diff.truncated}
        renameLimit={diff.renameLimit}
        fileHref={(path) => repoHref('/repo/blob', addr, { path, ref: headOid })}
      />
    </div>
  )
}
