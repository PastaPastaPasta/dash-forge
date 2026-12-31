'use client'

/**
 * CommitContent — a single commit: metadata + its patch against its first parent (browse-plane
 * tree diff, then per-file line diffs through the shared {@link DiffView}). A root commit shows
 * every file as added. Each changed path links to its blob at this commit (L-28). An annotated
 * tag's id (the tags list's chips) shows the commit it names, and says which tag it came through.
 * Below the header, the commit's check runs (CI results, `checkRun`): what `dg ci report` and the
 * GitHub Action link to; for a member, a members-only branch's runs on this commit too.
 */

import Link from 'next/link'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { FolderOpen, GitCommit, ListChecks, Tag } from 'lucide-react'
import type { BrowseReader } from '@/lib/browse'
import { membersLane, readMembershipsCached, repoContractIds, repoKey, type RepoRef } from '@/lib/repo'
import { readCheckRuns, summarizeChecks } from '@/lib/repo/checks'
import { blindBook } from '@/lib/repo/members-blinds'
import { isApprover } from '@/lib/rules/v2'
import type { DiffSides, RepoHome } from '@/lib/view'
import { CommitIdError, commitSubject, loadCommitChanges, PackUnavailableError, type CommitObject } from '@/lib/view'
import { sealMembersOids } from '@/lib/view/private-nav'
import { commitPeople } from '@/lib/view/commit-people'
import { Time } from '@/components/repo/byline'
import { useAsync } from '@/hooks/use-async'
import { useSdk } from '@/hooks/use-sdk'
import { BrowseBoundary } from '@/components/repo/browse-boundary'
import { GoToFileHotkey } from '@/components/repo/go-to-file'
import { DiffView } from '@/components/repo/diff-view'
import { ChecksTab } from '@/components/repo/pull-tabs'
import { SignatureBadge } from '@/components/repo/signature-badge'
import { useCommitSignatures } from '@/hooks/use-commit-signatures'
import { useCommitReachCheck } from '@/hooks/use-commit-reach'
import { ReadErrorState } from '@/components/repo/resolved-tip'
import { buttonClass } from '@/components/ui/button'
import { Oid } from '@/components/ui/oid'
import { EmptyState, LoadingBlock } from '@/components/ui/states'
import { repoHref, useParam, type RepoAddress } from '@/hooks/use-query-param'
import { LinkifiedText } from '@/components/markdown-view'
import { sourceUrl, useRepoLinks } from '@/components/repo/target-href'
import { cn } from '@/lib/utils'

/** `onMissing`: told when the id names no commit here (the page then has nothing for Verification to attest). */
export function CommitContent({ home, addr, oid, onMissing }: { home: RepoHome; addr: RepoAddress; oid: string; onMissing?: (missing: boolean) => void }): JSX.Element {
  if (!oid) return <EmptyState icon={GitCommit} title="No commit addressed" body="Add &oid= to the URL." />
  return (
    <BrowseBoundary
      repo={home.repo}
      addr={addr}
      unreachable={(card) => <CodeUnreadable oid={oid} repo={home.repo} notice={card} />}
      whileLoading={<ReachHold home={home} oid={oid} />}
    >
      {(reader, retry) => <Body reader={reader} retry={retry} oid={oid} addr={addr} home={home} onMissing={onMissing} />}
    </BrowseBoundary>
  )
}

/** The Verification card says Checking… while the repo's reader resolves, not Partly verified for a moment. */
function ReachHold({ home, oid }: { home: RepoHome; oid: string }): null {
  useCommitReachCheck(null, home, oid, { loading: true })
  return null
}

/** A full commit id (SHA-1 or SHA-256 hex): what check runs are recorded under. */
const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

/**
 * The commit page when its code can't be read (QW4-031): the packs are at addresses a browser
 * can't fetch, or the commit could not be read. The message and changes are in those packs, but
 * the check runs are Platform data, so they still show — what `dg ci report`'s link is for —
 * with `notice` (why the code isn't here) in place of the diff.
 */
function CodeUnreadable({ oid, repo, notice }: { oid: string; repo: RepoRef; notice: ReactNode }): JSX.Element {
  return (
    <div className="space-y-4" data-testid="commit-unreadable">
      <div className="rounded-lg border border-anvil-200 bg-white p-4 dark:border-anvil-750 dark:bg-anvil-900">
        <h1 className="flex flex-wrap items-center gap-2 text-prose font-semibold">
          <GitCommit className="h-4 w-4 text-anvil-500 dark:text-anvil-400" aria-hidden /> Commit <Oid value={oid} chars={9} />
        </h1>
        <p className="mt-1 text-[12px] text-anvil-500 dark:text-anvil-400">Its message and changes are in the repo&apos;s stored files, which this page can&apos;t read (below). Its check runs are on Platform.</p>
      </div>
      {FULL_OID.test(oid) ? (
        <CommitChecks repo={repo} oid={oid.toLowerCase()} />
      ) : (
        <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="commit-checks-need-full-id">
          Check runs are recorded under the full commit id: open the commit by its full id to see them.
        </p>
      )}
      {notice}
    </div>
  )
}

function Body({ reader, retry, oid, addr, home, onMissing }: { reader: BrowseReader; retry: () => void; oid: string; addr: RepoAddress; home: RepoHome; onMissing?: (missing: boolean) => void }): JSX.Element {
  const repo = home.repo
  const links = useRepoLinks(addr, home.description)
  // The branch this commit was opened from (the log's links): its parents are looked for there too.
  const branch = useParam('branch')
  const { data, loading, error, cause } = useAsync(() => loadCommitChanges(reader, oid), [oid])
  const noCommit = !loading && cause instanceof CommitIdError
  useEffect(() => {
    onMissing?.(noCommit)
    return () => onMissing?.(false)
  }, [noCommit, onMissing])
  // Whether the commit is in the proven history of the branch it was opened from (else the default), for the Verification card.
  useCommitReachCheck(reader, home, oid, { loading, ...(data && !error ? { full: data.oid } : {}) })
  const sides = useMemo<DiffSides>(() => ({ base: reader, head: reader }), [reader])
  // The commit's Verified / Unverified badge (P1-7), when it is signed.
  const signable = useMemo(() => (data ? [{ oid: data.oid, ...(data.commit.signed ? { signed: data.commit.signed } : {}) }] : []), [data])
  const signatures = useCommitSignatures(repo, signable)
  if (loading) return <LoadingBlock label="Reconstructing commit" />
  if (error) {
    const state = <ReadErrorState cause={cause} retry={retry} addr={addr} repo={repo} />
    // A pack that can't be fetched hides the commit, not its check runs; an id this repo does not
    // hold (or a tree, a blob, an ambiguous prefix) is no commit to show checks for.
    return cause instanceof PackUnavailableError ? <CodeUnreadable oid={oid} repo={repo} notice={state} /> : state
  }
  if (!data) return <LoadingBlock />

  const { commit, changes, truncated, tags } = data
  const missing = new Set(data.missingParents ?? [])
  const firstParentMissing = commit.parents[0] !== undefined && missing.has(commit.parents[0])
  const full = data.oid
  if (reader.isMembersOnlyObject(full)) {
    sealMembersOids(
      addr,
      [full, ...commit.parents.filter((p) => reader.isMembersOnlyObject(p))],
    )
  }
  const tagNames = tags.map((t) => t.tag).filter((t) => t !== '')
  const body = commit.message.split('\n').slice(1).join('\n').trim()

  return (
    <div className="space-y-4">
      {/* `t`: the files at this commit (QW2-043). */}
      <GoToFileHotkey reader={reader} repo={repo} tip={{ oid: full, type: 'commit' }} addr={addr} refParam={full} />
      <div className="rounded-lg border border-anvil-200 bg-white p-4 dark:border-anvil-750 dark:bg-anvil-900">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <h1 className="min-w-0 text-prose font-semibold [overflow-wrap:anywhere] sm:flex-1" data-testid="commit-subject">
            {commitSubject(commit.message) ? <LinkifiedText text={commitSubject(commit.message)} links={links} imported={sourceUrl(links)} /> : '(no message)'}
          </h1>
          <Link href={repoHref('/repo/tree', addr, { ref: full })} className={cn(buttonClass({ variant: 'outline', size: 'sm' }), 'shrink-0 max-sm:order-last')} data-testid="commit-browse">
            <FolderOpen className="h-3.5 w-3.5" aria-hidden /> Browse files
          </Link>
        </div>
        {body ? <CommitBody body={body} links={links} /> : null}
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] coarse:gap-y-3 text-anvil-500 dark:text-anvil-400">
          <CommitByline commit={commit} />
          <span className="flex items-center gap-1">commit <Oid value={full} chars={9} /></span>
          <SignatureBadge state={signatures.get(full)} />
          {tagNames.length > 0 ? (
            <span className="flex items-center gap-1" data-testid="commit-via-tag">
              <Tag className="h-3 w-3" aria-hidden /> tagged {tagNames.join(' → ')}
            </span>
          ) : null}
          {commit.parents.map((p) =>
            missing.has(p) ? (
              <span key={p} className="flex items-center gap-1" data-testid="commit-parent-missing">
                parent <Oid value={p} chars={7} copyable={false} /> (not public)
              </span>
            ) : (
              <Link key={p} href={repoHref('/repo/commit', addr, branch !== '' ? { oid: p, branch } : { oid: p })} className="hit-area flex items-center gap-1 hover:text-forge-800 dark:hover:text-forge-400">
                parent <Oid value={p} chars={7} copyable={false} />
              </Link>
            ),
          )}
        </div>
        {missing.size > 0 ? (
          <p className="mt-2 rounded-md border border-caution/40 bg-caution/5 px-3 py-2 text-[12px] text-anvil-700 dark:text-anvil-200" data-testid="history-incomplete">
            History incomplete: {missing.size === 1 ? 'a parent of this commit isn\'t' : 'parents of this commit aren\'t'} public here (members-only, or never stored).
            {firstParentMissing ? ' What it changed can\'t be shown.' : ''}
          </p>
        ) : null}
        {commit.parents.length > 1 ? (
          <p className="mt-2 text-[12px] text-anvil-500 dark:text-anvil-400">
            Merge commit · diff against first parent.
          </p>
        ) : null}
      </div>

      <CommitChecks repo={repo} oid={full} hideEmpty />

      {changes.length === 0 && !truncated && !firstParentMissing ? (
        <EmptyState title="No file changes" body="This commit touches no tree paths (e.g. a merge with no diff to its first parent)." />
      ) : (
        <DiffView
          key={full}
          sides={sides}
          changes={changes}
          truncated={truncated}
          renameLimit={data.renameLimit}
          fileHref={(path) => repoHref('/repo/blob', addr, { path, ref: full })}
        />
      )}
    </div>
  )
}

/**
 * The newest check run per name on this commit, trusted when its reporter is a current
 * maintainer, role-1 writer or runner. Private repositories' check runs are plaintext on chain too
 * (private-repos.md §7), so they read the same way. A member also reads the runs a members-only
 * branch reported on this commit's blinds that their session verified (§19.9; `dg ci status`), each
 * by its real name once its log opens.
 */
function CommitChecks({ repo, oid, hideEmpty = false }: { repo: RepoRef; oid: string; hideEmpty?: boolean }): JSX.Element | null {
  const { sdk, ready, network } = useSdk(repoContractIds(repo))
  const lane = membersLane(repo)
  const blinds = lane === undefined ? [] : blindBook(lane.ctx).blindsOf(oid)
  const checks = useAsync(
    async () => {
      const members = await readMembershipsCached(sdk!, repo, network).then(
        // Trusted reporters: maintainers and role-1 writers (never triage or readers), and runners.
        (ms) => ({ known: true, ids: new Set(ms.filter((m) => isApprover(m.role)).map((m) => m.identity)) }),
        () => ({ known: false, ids: new Set<string>() }),
      )
      const read = await Promise.all([oid, ...blinds].map((head) => readCheckRuns(sdk!, repo, head, members.ids)))
      const runs = read.flatMap((r) => r.runs)
      return { runs, summary: summarizeChecks(runs, members.known) }
    },
    [ready, repoKey(repo), oid, network, blinds.join(',')],
    { enabled: ready && sdk !== null && oid !== '' },
  )
  if (checks.error === null && checks.data?.runs.length === 0) {
    if (hideEmpty) return null
    return (
      <section aria-label="Checks" data-testid="commit-checks" className="flex items-center gap-2 text-dense text-anvil-500 dark:text-anvil-400">
        <ListChecks className="h-4 w-4 shrink-0" aria-hidden />
        <span data-testid="commit-checks-none">
          No checks reported for <Oid value={oid} chars={7} copyable={false} />
        </span>
      </section>
    )
  }
  return (
    <section aria-label="Checks" data-testid="commit-checks">
      <h2 className="mb-2 text-dense font-semibold text-anvil-700 dark:text-anvil-200">Checks</h2>
      <ChecksTab
        runs={checks.data?.runs ?? null}
        summary={checks.data?.summary ?? null}
        headOid={oid}
        error={checks.error}
        onRetry={checks.reload}
        subject="commit"
        members={lane}
      />
    </section>
  )
}

/**
 * Who made the commit and when (L-26, L-27): the author with the author date, then the committer
 * with the commit date when that is someone else or another time, and the co-authors its trailers
 * name. Each date is a `<time>` with the exact time on hover.
 */
function CommitByline({ commit }: { commit: CommitObject }): JSX.Element {
  const { author, committer, committerIsAuthor, coAuthors } = commitPeople(commit)
  const name = (n: string): JSX.Element => <span className="font-medium text-anvil-700 dark:text-anvil-200">{n || 'unknown'}</span>
  return (
    <span className="flex flex-wrap items-center gap-x-1.5" data-testid="commit-byline">
      {name(author.name)}
      {coAuthors.length > 0 ? (
        <span title={coAuthors.map((p) => `${p.name} <${p.email}>`).join('\n')} data-testid="commit-coauthors">
          and {coAuthors.map((p) => p.name).join(', ')}
        </span>
      ) : null}
      <span data-testid="commit-authored">
        {committer === null ? 'committed' : 'authored'} <Time ms={author.when} withDate />
      </span>
      {committer !== null ? (
        <span data-testid="commit-committed">
          · {committerIsAuthor ? null : <>{name(committer.name)} </>}committed <Time ms={committer.when} withDate />
        </span>
      ) : null}
    </span>
  )
}

/** A body longer than this many lines (or characters) starts collapsed, at every width. */
const LONG_BODY_LINES = 4
const LONG_BODY_CHARS = 360

/** Whether a commit body is long enough to start collapsed (QW-061f, T-7). */
export function longCommitBody(body: string): boolean {
  return body.split('\n').length > LONG_BODY_LINES || body.length > LONG_BODY_CHARS
}

/**
 * The commit message's body, in mono (commit bodies are hard-wrapped at 72 columns). A long one (a
 * squash's list of commits, a release's changelog) starts at its first 3 lines with "Show full
 * message", so the diff is not screens away. Collapsed, the rest is not rendered at all (not just
 * clipped), so its links take no keyboard focus and a screen reader reads what is shown.
 */
export function CommitBody({ body, links }: { body: string; links: ReturnType<typeof useRepoLinks> }): JSX.Element {
  const [open, setOpen] = useState(false)
  const long = longCommitBody(body)
  const clamped = long && !open
  const shown = clamped ? body.split('\n').slice(0, 3).join('\n') : body
  return (
    <div className="mt-2">
      <pre id="commit-body" className={cn('whitespace-pre-wrap font-mono text-[13px] leading-5 text-anvil-600 [overflow-wrap:anywhere] dark:text-anvil-300', clamped && 'line-clamp-3')} data-testid="commit-body" data-clamped={clamped || undefined}>
        <LinkifiedText text={shown} links={links} imported={sourceUrl(links)} />
      </pre>
      {long ? (
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-controls="commit-body" className="mt-1 text-[12px] font-medium text-forge-700 underline-offset-2 hover:underline coarse:min-h-11 dark:text-forge-400" data-testid="commit-body-toggle">
          {open ? 'Show less' : 'Show full message'}
        </button>
      ) : null}
    </div>
  )
}
