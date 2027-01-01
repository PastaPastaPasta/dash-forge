'use client'

/**
 * RepoHomeContent — the Code tab landing (`ux-dx-spec.md` §5.3): the ref bar (branch switcher,
 * `n commits`, Go to file), the root file list with a lazily loaded commit column, and the
 * README. Reads are size-independent (locator ranged object reads); `flatIndex` is never
 * loaded here ({@link GoToFile} lists the files from the history index, then a walk). A repo with no refs shows the empty state (§5.5); a private repo the viewer
 * cannot decrypt never reaches here (the scaffold shows `PrivateRepoState`); unreadable storage degrades via
 * {@link BrowseBoundary}.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { FileText, GitBranch, GitCommit, Loader2, Plus, Rocket } from 'lucide-react'
import { CopyRow } from '@/components/ui/copy-row'
import { ACTIVE_NETWORK } from '@/lib/constants'
import { dashRange, PUSH_COST_DASH } from '@/lib/sdk/cost'
import { firstPushCommand, INSTALL_COMMAND, repoCommands, shellWord } from '@/lib/view/repo-commands'
import type { BrowseReader } from '@/lib/browse'
import { loadRepoFacts } from '@/lib/view/repo-facts'
import { repoKey } from '@/lib/repo'
import type { RepoHome, SelectedRef } from '@/lib/view'
import {
  commitRootTree,
  decodeTextBlob,
  isLive,
  neverPushed,
  peekBrowseState,
  pickReadme,
  readBlob,
  readTree,
  refParamFor,
  selectRef,
  selectedTip,
  type TreeEntry,
} from '@/lib/view'
import { isSealedSelectedRef, isSealedView, sealMembersOids } from '@/lib/view/private-nav'
import { historyWalker } from '@/lib/view/commit-log'
import {
  CommitCell,
  commitCountLabel,
  commitCountTitle,
  countWithHistory,
  SearchOlderHistory,
  useLastCommits,
} from '@/components/repo/commit-column'
import { useAsync } from '@/hooks/use-async'
import { useAuth } from '@/contexts/auth-context'
import { useViewerRole } from '@/hooks/use-repo-chrome'
import { BrowseBoundary } from '@/components/repo/browse-boundary'
import { ResolvedTip } from '@/components/repo/resolved-tip'
import { StorageUnreachableCard } from '@/components/repo/storage-unreachable'
import { PackUnavailableError, unavailableOf } from '@/lib/view/browse-source'
import { FileList } from '@/components/repo/file-list'
import { LatestCommit } from '@/components/repo/latest-commit'
import { RefDeletedState, RefNotFoundState, RefSwitcher } from '@/components/repo/ref-switcher'
import { MarkdownView, type MarkdownRepoContext } from '@/components/markdown-view'
import { ErrorState, LoadingBlock } from '@/components/ui/states'
import { GoToFile } from '@/components/repo/go-to-file'
import { repoHref, type RepoAddress } from '@/hooks/use-query-param'
import { pinnedHref, usePermalinkKey } from '@/components/repo/permalink'
import { ForkSyncBar } from '@/components/repo/fork-sync'
import { RecentPushBanner } from '@/components/repo/recent-push-banner'
import { ownerLabel } from '@/lib/page-title'
import { useOwnerName } from '@/components/org/owner-name'
import { BeingMadePublicState } from '@/components/repo/conversion-status'
import { UnfinishedFork } from '@/components/repo/unfinished-fork'
import { FiatNote } from '@/components/ui/fiat-note'
import { DOCS } from '@/lib/docs-links'
import { PhoneCloneBox } from '@/components/repo/phone-clone'
import { expectCliKey } from '@/lib/auth/key-watch'
import { useOrgRecords } from '@/hooks/use-orgs'
import { asksOrgForMaintain, askMaintainHref, branchProtected, orgMemberRequestsApply } from '@/lib/org/repo-access'
import { buttonClass } from '@/components/ui/button'
import { useFirstPush } from '@/hooks/use-first-push'
import type { ReloadHome } from '@/hooks/use-repo'
import { fileEditAccess } from '@/components/repo/file-edit-access'
import { CachedRootView, FirstRootView, previewFits, UpdatedNote, useUpdatedNote, type RootPreview } from '@/components/repo/cached-root'
import { rootCacheable, writeRootCache } from '@/lib/view/root-cache'
import { loadFirstRoot } from '@/lib/view/first-root'
import type { CommitObject } from '@/lib/view/git-objects'
import { useSdk } from '@/hooks/use-sdk'

/** The ref bar counts at most this many commits (one read each), then shows `100+`. */
const HOME_COMMIT_COUNT_CAP = 100

interface RootView {
  /** The commit whose root this is. */
  readonly tip: string
  readonly tree: string
  readonly entries: TreeEntry[]
}

/** The root listing: the list paints as soon as it is read, before the README and the commit column. */
async function loadRoot(reader: BrowseReader, tipOid: string): Promise<RootView> {
  const { tree } = await commitRootTree(reader, tipOid)
  return { tip: tipOid, tree, entries: await readTree(reader, tree) }
}

/** The README shown under the list, or null (none, or unreadable: the list still stands). */
async function loadReadme(reader: BrowseReader, entries: readonly TreeEntry[]): Promise<{ name: string; text: string } | null> {
  const entry = pickReadme(entries)
  if (!entry) return null
  try {
    const text = decodeTextBlob(await readBlob(reader, entry.oid))
    return text === null ? null : { name: entry.name, text }
  } catch {
    return null
  }
}

export function RepoHomeContent({
  home,
  addr,
  refParam = '',
  reload,
  preview = null,
}: {
  home: RepoHome
  addr: RepoAddress
  refParam?: string
  /** Re-read the repo home (after this page moved a branch: a fork's sync). */
  reload?: ReloadHome
  /** The list this browser last showed here (`cached-root.tsx`): shown while the fresh one is read. */
  preview?: RootPreview | null
}): JSX.Element {
  // Only this repo's, and only while it is public (the scaffold drops one that no longer fits).
  const usable = previewFits(preview, home) ? preview : null
  const cached = usable === null ? null : <CachedRootView preview={usable} addr={addr} refParam={refParam} onRetry={reload} />

  const selected = selectRef(home.branches, home.tags, home.defaultBranch, refParam)
  if (refParam && !selected.ref && !selected.pinned) {
    return <RefNotFoundState addr={addr} refParam={refParam} defaultBranch={home.defaultBranch} />
  }
  const tipOid = selectedTip(selected)
  // An enumerated ref with no tip was deleted (null-oid update), even the default branch.
  // Only a ref with no entry at all (fresh repo) gets the empty-repo invitation below.
  if (!tipOid && selected.ref) {
    return <RefDeletedState addr={addr} name={selected.name} defaultBranch={home.defaultBranch} />
  }

  // The default branch was never pushed, but other refs were (a repo pushed only to feature
  // branches): never call it empty; list what it does have.
  const liveRefs = [...home.branches, ...home.tags].filter(isLive)
  const unborn = !refParam && liveRefs.length > 0 ? <DefaultBranchUnbornState home={home} addr={addr} /> : <EmptyRepoState home={home} addr={addr} branch={selected.name} reload={reload} />

  // A repo being made public has no public branch until its code is published: say so to everyone
  // rather than invite them to push to an empty repo (DESIGN §4.10).
  // A fork writes its default branch last: without one it is unfinished, even when a tag of the same
  // name gives the page a tip.
  const unfinished = !refParam && Boolean(home.v2.forkOf) && home.refsPending !== true && !home.branches.some((b) => b.refName === `refs/heads/${home.defaultBranch}`)
  if (!tipOid || unfinished) return <BeingMadePublicState home={home} empty={home.v2.forkOf ? <UnfinishedFork home={home} reload={reload} otherwise={unborn} /> : unborn} loading={<LoadingBlock label="Reading this repo" />} />

  return <RootFromPacks {...{ home, addr, selected, tipOid, refParam, reload, usable, cached }} />
}

/** The branch's files once its packs can be browsed; until then the last-seen list, or the one its last push holds. */
function RootFromPacks({
  home,
  addr,
  selected,
  tipOid,
  refParam,
  reload,
  usable,
  cached,
}: {
  home: RepoHome
  addr: RepoAddress
  selected: SelectedRef
  tipOid: string
  refParam: string
  reload?: ReloadHome
  usable: RootPreview | null
  cached: JSX.Element | null
}): JSX.Element {
  const { sdk, ready } = useSdk()
  const { repo } = home
  // Not once the packs can be browsed (another page's context, a retired last-seen list): the list is read there.
  const first = useAsync(
    async () => (peekBrowseState(repoKey(repo)) === undefined ? loadFirstRoot(sdk!, repo, tipOid) : null),
    [repo.repoId, tipOid, ready],
    { enabled: cached === null && ready && sdk !== null && !selected.pinned },
  ).data
  const meanwhile = cached ?? (first === null ? null : <FirstRootView root={first} refName={selected.name} addr={addr} refParam={refParam} />)
  return (
    <BrowseBoundary repo={repo} addr={addr} loading={meanwhile} loadingClassName="max-lg:min-h-screen">
      {(reader, retry) => (
        // An annotated tag (a release) is peeled to its commit first (L-01): the listing, the
        // commit count and the commit column all key on the commit.
        <ResolvedTip reader={reader} retry={retry} repo={home.repo} tip={tipOid} pinned={selected.pinned !== undefined} name={selected.name} addr={addr} refParam={refParam} accepts="commit" label="Reading root tree" loading={meanwhile ?? <LoadingBlock fill label="Reading root tree" />}>
          {(tip) => <RootBody reader={reader} retry={retry} tipOid={tip.oid} home={home} addr={addr} selected={selected} refParam={refParam} reloadHome={reload} preview={usable} cached={meanwhile} known={first?.tip === tip.oid ? first.commit : undefined} />}
        </ResolvedTip>
      )}
    </BrowseBoundary>
  )
}

function RootBody({
  reader,
  retry,
  tipOid,
  home,
  addr,
  selected,
  refParam,
  reloadHome,
  preview,
  cached,
  known,
}: {
  reader: BrowseReader
  /** Re-resolve the browse context ({@link BrowseBoundary}): a tip newer than the reader (L-09). */
  retry: () => void
  tipOid: string
  home: RepoHome
  addr: RepoAddress
  selected: SelectedRef
  refParam: string
  reloadHome?: () => void
  preview: RootPreview | null
  /** The list shown until this one is read: the last-seen one, or the last push's. */
  cached: JSX.Element | null
  /** The tip commit, when it was read already. */
  known?: CommitObject
}): JSX.Element {
  const { role } = useViewerRole(home.repo)
  const editAccess = fileEditAccess({ home, role, selected })
  const key = repoKey(home.repo)
  const { data, loading, error, cause, reload } = useAsync(() => loadRoot(reader, tipOid), [key, tipOid])
  const updated = useUpdatedNote(preview, tipOid, data !== null)
  const sealedRef = isSealedSelectedRef(addr, selected)
  if (sealedRef && reader.isMembersOnlyObject?.(tipOid) === true) {
    sealMembersOids(addr, [tipOid])
  }
  const sealedView = isSealedView(addr, home.repo.visibility, selected)
  // `y` pins the home to this commit (README and all), as GitHub's `/tree/<oid>` does.
  usePermalinkKey(pinnedHref(addr, 'home', tipOid, '', sealedView))
  // The README, the commit column and the count load after the list paints and never block it.
  const names = useMemo(() => (data === null ? null : data.entries.map((e) => e.name)), [data])
  const readme = useAsync(() => loadReadme(reader, data?.entries ?? []), [key, data?.tree ?? ''], { enabled: data !== null })
  // The last-seen README stands in while this one is read, only for the very commit it was seen at.
  const [seenRoot] = useState(() => preview?.entry)
  const seenReadme = seenRoot?.readme
  const readmeStandIn =
    readme.loading && data !== null && seenReadme !== undefined && seenRoot?.commit === data.tip && pickReadme(data.entries)?.name === seenReadme.name ? seenReadme : null
  // One read-ahead walker for both walks of the history, so they share its blocks.
  // Keyed to the tip too: a new tip's walk starts with an empty read-ahead cache.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const walker = useMemo(() => historyWalker(reader), [reader, tipOid])
  const lastCommits = useLastCommits(reader, tipOid, '', names, walker)
  if (sealedRef && lastCommits.found.size > 0) {
    sealMembersOids(
      addr,
      [...lastCommits.found.values()].map((c) => c.oid).filter((o) => reader.isMembersOnlyObject(o)),
    )
  }
  const commits = useAsync(
    (signal) => countWithHistory(reader, tipOid, HOME_COMMIT_COUNT_CAP, { walker, signal }),
    [tipOid],
    { enabled: data !== null },
  )
  const rootTreeOf = useCallback(() => Promise.resolve(data?.tree ?? ''), [data?.tree])
  const readmeRepo = useMemo<MarkdownRepoContext>(() => ({ addr, refParam, dir: '', reader, tipOid }), [addr, refParam, reader, tipOid])
  // The About card's LICENSE and language bar (F-5): worked out only once everything the page
  // shows has settled (list, README, commit count and column), so they never delay it.
  // The count settles when it fails too (it would never have data): the facts do not wait on it.
  const settled = data !== null && !readme.loading && !commits.loading && lastCommits.done
  // What this page shows of a public repo's branch or tag, kept for the next visit's first paint.
  // The address's owner and name find it from a link with no `repo=`, while they name this repo.
  const keep = rootCacheable(home.repo) && selected.pinned === undefined && !sealedRef
  const readmeShown = readme.loading ? undefined : readme.data
  const { owner, name } = addr
  const { repoId, ownerId, name: repoName } = home.repo
  const { description } = home
  useEffect(() => {
    if (!keep || data === null || readmeShown === undefined) return
    writeRootCache(ACTIVE_NETWORK.key, name === repoName ? { owner, name } : null, {
      repoId,
      ownerId,
      ref: refParam,
      refName: selected.name,
      commit: data.tip,
      entries: data.entries,
      ...(readmeShown === null ? {} : { readme: readmeShown }),
      ...(description ? { description } : {}),
      at: Date.now(),
    })
  }, [keep, data, readmeShown, owner, name, repoId, ownerId, repoName, refParam, selected.name, description])
  useEffect(() => {
    if (!settled || data === null) return
    const stop = new AbortController()
    void loadRepoFacts(key, tipOid, reader, data.tree, data.entries, stop.signal).catch(() => undefined)
    return () => stop.abort()
  }, [settled, key, tipOid, reader, data])

  if (loading && !data) return cached ?? <LoadingBlock fill label="Reading root tree" />
  if (cause instanceof PackUnavailableError) {
    // An indexed repo whose storage stopped answering: the same card as the fallback clone's.
    return <StorageUnreachableCard repo={home.repo} addr={addr} packs={[unavailableOf(cause)]} retry={reload} />
  }
  if (error) return <ErrorState message={error} onRetry={retry} />
  if (!data) return cached ?? <LoadingBlock />

  const commitsHref = repoHref('/repo/commits', addr, refParam ? { ref: refParam } : {})
  // The README's relative links and images resolve against the repo root at this commit.
  return (
    <div className="space-y-4">
      <RecentPushBanner home={home} addr={addr} />
      <div className="flex flex-wrap items-center gap-2 text-dense text-anvil-500 dark:text-anvil-400">
        <RefSwitcher home={home} addr={addr} current={selected} onRetry={reloadHome} />
        <Link
          href={commitsHref}
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-anvil-700 hover:bg-anvil-100 coarse:min-h-11 dark:text-anvil-200 dark:hover:bg-anvil-800"
          data-testid="commit-count"
          title={commitCountTitle(commits.data)}
        >
          <GitCommit className="h-3.5 w-3.5" aria-hidden />
          {commitCountLabel(commits.data)}
        </Link>
        <UpdatedNote oid={updated} />
        <div className="flex basis-full items-center gap-2 sm:ml-auto sm:basis-auto">
          <GoToFile reader={reader} repoKey={key} tipOid={tipOid} rootTree={rootTreeOf} addr={addr} refParam={refParam} className="min-w-0 flex-1 sm:flex-none" />
          {editAccess.allowed ? (
            <Link
              href={repoHref('/repo/new', addr, refParam ? { ref: refParam } : {})}
              data-testid="add-file"
              className="inline-flex h-8 items-center gap-1 rounded-md border border-anvil-300 bg-white px-2.5 text-dense font-medium text-anvil-700 hover:bg-anvil-100 hover:text-anvil-900 coarse:min-h-11 coarse:px-3 dark:border-anvil-700 dark:bg-anvil-900 dark:text-anvil-200 dark:hover:bg-anvil-800 dark:hover:text-anvil-50"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden /> Add file
            </Link>
          ) : null}
        </div>
      </div>

      {/* A fork's default branch against its parent's (GitHub's "Sync fork" bar). The fork's
          own tip: the selected ref's, never a pinned commit's. */}
      {home.v2.forkOf !== null && selected.pinned === undefined && !selected.isTag && selected.name === home.defaultBranch ? (
        <ForkSyncBar home={home} addr={addr} forkReader={reader} forkTip={tipOid} reload={reloadHome} />
      ) : null}

      <FileList
        entries={data.entries}
        addr={addr}
        basePath=""
        refParam={refParam}
        header={<LatestCommit reader={reader} tipOid={tipOid} addr={addr} known={known} />}
        commitColumn={(name) => <CommitCell commit={lastCommits.found.get(name)} column={lastCommits} addr={addr} />}
      />
      <SearchOlderHistory column={lastCommits} />
      <PhoneCloneBox home={home} addr={addr} selected={selected} />

      {readme.data ? (
        <ReadmeSection readme={readme.data} repo={readmeRepo} images={sealedView ? 'ask' : 'auto'} />
      ) : readmeStandIn ? (
        <ReadmeSection readme={readmeStandIn} repo={readmeRepo} images={sealedView ? 'ask' : 'auto'} />
      ) : readme.loading ? (
        <LoadingBlock label="Reading README" />
      ) : null}
    </div>
  )
}

/** The README under the list; its relative links and images resolve against `repo`. */
function ReadmeSection({
  readme,
  repo,
  images,
}: {
  readme: { readonly name: string; readonly text: string }
  repo: MarkdownRepoContext
  images: 'auto' | 'ask'
}): JSX.Element {
  return (
    <section aria-label="README" className="overflow-hidden rounded-lg border border-anvil-200 dark:border-anvil-800">
      <div className="flex items-center gap-2 border-b border-anvil-200 bg-anvil-50 px-4 py-2 text-dense font-medium dark:border-anvil-800 dark:bg-anvil-900">
        <FileText className="h-3.5 w-3.5 text-anvil-500 dark:text-anvil-400" aria-hidden />
        {readme.name}
      </div>
      <div className="px-5 py-4">
        {/\.(md|markdown)$/i.test(readme.name) ? (
          <MarkdownView source={readme.text} images={images} repo={repo} className="[&>:first-child]:mt-0" />
        ) : (
          <pre className="whitespace-pre-wrap font-mono text-[13px] leading-relaxed text-anvil-700 dark:text-anvil-200">
            {readme.text}
          </pre>
        )}
      </div>
    </section>
  )
}

/** How many branches the unborn-default state links before pointing at the Branches page. */
const UNBORN_DEFAULT_BRANCHES = 6

/**
 * A repo whose default branch has no commit while other branches or tags do: its refs, to open one.
 */
function DefaultBranchUnbornState({ home, addr }: { home: RepoHome; addr: RepoAddress }): JSX.Element {
  const branches = home.branches.filter(isLive).map((b) => b.refName.replace(/^refs\/heads\//, ''))
  const tags = home.tags.filter(isLive).length
  const shown = branches.slice(0, UNBORN_DEFAULT_BRANCHES)
  const counted = [branches.length > 0 ? `${branches.length} ${branches.length === 1 ? 'branch' : 'branches'}` : null, tags > 0 ? `${tags} ${tags === 1 ? 'tag' : 'tags'}` : null].filter((x) => x !== null).join(' and ')
  return (
    <section
      aria-labelledby="unborn-default-heading"
      className="rounded-lg border border-anvil-200 bg-white p-5 dark:border-anvil-750 dark:bg-anvil-900"
      data-testid="default-branch-unborn"
    >
      <div className="mb-2 flex items-center gap-2">
        <GitBranch className="h-5 w-5 text-fg-muted" aria-hidden />
        <h2 id="unborn-default-heading" className="text-prose">
          The default branch <span className="font-mono">{home.defaultBranch}</span> has no commits yet
        </h2>
      </div>
      <p className="text-dense text-anvil-600 dark:text-anvil-300">
        This repo has {counted}. Pick one to browse its code.
      </p>
      {shown.length > 0 ? (
        <ul aria-label="Branches" className="mt-3 flex flex-wrap gap-x-2 gap-y-3 coarse:gap-y-5">
          {shown.map((name) => (
            <li key={name}>
              <Link
                href={repoHref('/repo', addr, { ref: refParamFor(name, false, home.defaultBranch) })}
                className="hit-area inline-flex max-w-full items-center gap-1 rounded-md border border-anvil-200 px-2 py-1 font-mono text-[12px] text-forge-700 hover:bg-anvil-50 dark:border-anvil-750 dark:text-forge-400 dark:hover:bg-anvil-850"
              >
                <GitBranch className="h-3 w-3 shrink-0" aria-hidden />
                <span className="truncate">{name}</span>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="mt-3 flex flex-wrap gap-x-4 text-dense">
        {branches.length > 0 ? (
          <Link href={repoHref('/repo/branches', addr)} className="hit-area text-forge-700 underline dark:text-forge-400">
            All branches →
          </Link>
        ) : null}
        {tags > 0 ? (
          <Link href={repoHref('/repo/tags', addr)} className="hit-area text-forge-700 underline dark:text-forge-400">
            Tags →
          </Link>
        ) : null}
      </p>
    </section>
  )
}

/** Whether the viewer pushes here, so its storage warning is theirs: the owner, a maintainer or a writer (false until the role is read). */
function useCanConfigureStorage(home: RepoHome): boolean {
  const { identity } = useAuth()
  const { role } = useViewerRole(home.repo)
  return identity !== null && (identity === home.repo.ownerId || role === 'maintainer' || role === 'writer')
}

/** Set once this browser's user has the tools (they folded the step, or pushed with the command shown here): later empty repos start with it folded. */
const TOOLS_READY_KEY = 'forge:cli-tools-ready'

function toolsReady(): boolean {
  try {
    return globalThis.localStorage?.getItem(TOOLS_READY_KEY) === '1'
  } catch {
    return false
  }
}

function setToolsReady(on: boolean): void {
  try {
    if (on) globalThis.localStorage?.setItem(TOOLS_READY_KEY, '1')
    else globalThis.localStorage?.removeItem(TOOLS_READY_KEY)
  } catch {
    /* storage blocked: the step just starts open next time */
  }
}

function EmptyRepoState({ home, addr, branch, reload }: { home: RepoHome; addr: RepoAddress; branch: string; reload?: ReloadHome }): JSX.Element {
  const cmd = repoCommands(addr.owner, addr.name)
  const configured = home.backend.kind !== 'platform' || home.backend.uris.length > 0
  const canConfigure = useCanConfigureStorage(home)
  const { identity, origin, storage, unlimitedKey } = useAuth()
  // Copying a `dg auth login` here tells the new-key alert that a dg key may follow (TS-07).
  const expectDgKey = (): void => expectCliKey(ACTIVE_NETWORK.network, identity)
  const shortBranch = branch.replace(/^refs\/heads\//, '')
  const branchName = shellWord(shortBranch)
  const repoName = home.repo.name || addr.name
  const ownerName = useOwnerName(home.repo.ownerId).name
  const { role, known, failed } = useViewerRole(home.repo)
  const orgMember = useOrgRecords().some((r) => r.orgId === home.repo.ownerId)
  // The organization is the repo's only maintainer, and only a maintainer pushes to its protected default branch.
  const orgAsk = asksOrgForMaintain({
    orgMember,
    requestsApply: orgMemberRequestsApply(home),
    viewer: identity,
    ownerId: home.repo.ownerId,
    role,
    roleKnown: known,
    roleFailed: failed,
    protectedBranch: branchProtected(home, shortBranch),
  })
  // While an org member's role is read, neither the push steps nor the ask: one of them would jump away.
  const askOrg = orgAsk !== null
  const emptyRole = role ?? (identity !== null && identity === home.repo.ownerId ? 'maintainer' : null)
  const emptyEditAccess = fileEditAccess({
    home,
    role: emptyRole,
    selected: { name: home.defaultBranch, ref: undefined, isTag: false },
    allowEmptyRepo: true,
  })
  const note = 'text-[12px] text-anvil-600 dark:text-anvil-300'
  // The steps are for whoever pushes here. Signed out, or with the role unread, the viewer may be
  // that person: folded. Anyone else has nothing to do with an empty repo.
  // A writer cannot push to a protected default branch: the first push is a maintainer's.
  const maintainerFirst = !askOrg && role === 'writer' && identity !== home.repo.ownerId && home.config !== null && branchProtected(home, shortBranch)
  const pushes = (canConfigure && !maintainerFirst) || askOrg
  const mayPush = identity === null || failed
  // This browser's key was registered here with 12 words or an identity file, not by a wallet (an
  // older wallet grant is unlimited) nor pasted: `dg` takes the same words.
  const wordsFirst = identity !== null && origin === null && storage === 'vault' && !unlimitedKey
  const [toolsPicked, setToolsPicked] = useState<boolean | null>(() => (toolsReady() ? false : null))
  const toolsOpen = canConfigure && (toolsPicked ?? origin !== 'dg')
  const pushCopied = useRef(false)
  const onPushCopied = (): void => {
    pushCopied.current = true
  }
  const waiting = useFirstPush(home.repo, canConfigure && !askOrg && reload !== undefined && neverPushed(home), () => {
    // Someone else may have pushed: only a reader who took the command from here has the tools.
    if (pushCopied.current) setToolsReady(true)
    return reload?.({ quiet: true })
  })
  const steps = (
    <>
      <details
        className="text-dense"
        data-testid="empty-repo-tools"
        open={toolsOpen}
        onToggle={(e) => {
          const { open } = e.currentTarget
          if (!canConfigure || open === toolsOpen) return
          setToolsPicked(open)
          setToolsReady(!open)
        }}
      >
        <summary className="hit-area cursor-pointer select-none font-medium text-anvil-700 hover:text-anvil-900 dark:text-anvil-200 dark:hover:text-anvil-50">
          First time? Install tools &amp; sign in
        </summary>
        <div className="mt-2 space-y-2">
          <CopyRow text={INSTALL_COMMAND} label="Copy the install command" />
          <p className={note}>
            Installs <span className="font-mono">dg</span> and <span className="font-mono">git-remote-dash</span> on Linux and macOS.{' '}
            <Link href={DOCS.install} className="hit-area text-forge-700 underline dark:text-forge-400">
              Other systems →
            </Link>
          </p>
          <CopyRow text={wordsFirst ? cmd.authLoginWords : cmd.authLogin} label="Copy the sign-in command" onCopied={expectDgKey} />
          <p className={note} data-testid="empty-repo-sign-in">
            {wordsFirst ? (
              <>
                Type your 12 words when <span className="font-mono">dg</span> asks: it uses them once to give this computer its own key. Identity in DashPay? Use <span className="font-mono">{cmd.authLogin}</span>.
              </>
            ) : (
              <>
                Scan the QR code with {ACTIVE_NETWORK.network === 'testnet' ? 'the DashPay 12.1.0 Android testnet build' : 'DashPay for Android or Dash Wallet for iOS'}, or use your recovery phrase with{' '}
                <span className="font-mono">{cmd.authLoginWords}</span>.{identity === null ? <> New identity: <span className="font-mono">{cmd.authNew}</span>.</> : null}
              </>
            )}
          </p>
        </div>
      </details>

      {askOrg ? null : (
        <div className="space-y-1.5">
          <h3 className="text-dense font-medium">Push an existing repository</h3>
          <p className={note}>
            Add a remote named <span className="font-mono">forge</span> and push your current commit to <span className="font-mono [overflow-wrap:anywhere]">{shortBranch}</span>. Your local branch and upstream stay the same.
          </p>
          <CopyRow text={firstPushCommand(home.repo.repoId, shortBranch)} label="Copy the push command" onCopied={onPushCopied} />
          <details className="text-dense">
            <summary className="hit-area w-fit cursor-pointer select-none text-[12px] text-anvil-600 hover:text-anvil-900 dark:text-anvil-300 dark:hover:text-anvil-50">
              Already connected or retrying?
            </summary>
            <p className={`mt-1.5 ${note}`}>
              Check the push URL with <span className="font-mono">git remote -v</span>. Run only the part after <span className="font-mono">&amp;&amp;</span> with your existing remote’s name to keep its storage and spending limits.
            </p>
          </details>
        </div>
      )}

      <div className="space-y-2 border-t border-anvil-100 pt-3 dark:border-anvil-850">
        <details className="text-dense">
          <summary className="hit-area cursor-pointer select-none font-medium text-anvil-700 hover:text-anvil-900 dark:text-anvil-200 dark:hover:text-anvil-50">
            Start from scratch
          </summary>
          <div className="mt-2 space-y-1.5">
            <CopyRow text={`${cmd.dgClone} && cd ${shellWord(addr.name)}`} label="Copy the clone command" />
            <CopyRow
              text={`echo ${shellWord(`# ${repoName}`)} > README.md && git add README.md && git commit -m 'First commit' && git push -u origin HEAD:${branchName}`}
              label="Copy the first commit and push commands"
              onCopied={onPushCopied}
            />
          </div>
        </details>

        <details className="text-dense">
          <summary className="hit-area cursor-pointer select-none font-medium text-anvil-700 hover:text-anvil-900 dark:text-anvil-200 dark:hover:text-anvil-50">
            Storage &amp; push cost
          </summary>
          <div className={`mt-2 space-y-1.5 ${note}`}>
            <p data-testid="empty-repo-network">
              Network: <span className="font-mono">{ACTIVE_NETWORK.key}</span>.
            </p>
            <p>
              Storage: packs go to <span className="font-mono">{configured ? home.backend.kind : 'Platform'}</span>
              {configured
                ? <> · ~{dashRange(PUSH_COST_DASH.byo)} DASH per push<FiatNote dash={PUSH_COST_DASH.byo.max} range={PUSH_COST_DASH.byo.min} /></>
                : <> · a small push ≈ {dashRange(PUSH_COST_DASH.platform)} DASH<FiatNote dash={PUSH_COST_DASH.platform.max} range={PUSH_COST_DASH.platform.min} /> ({dashRange(PUSH_COST_DASH.byo)} with your own storage<FiatNote dash={PUSH_COST_DASH.byo.max} range={PUSH_COST_DASH.byo.min} />)</>}
            </p>
            {!configured && canConfigure && !askOrg ? (
              <p>
                No storage configured (~{PUSH_COST_DASH.perMib} DASH/MiB on Platform<FiatNote dash={PUSH_COST_DASH.perMib} />).{' '}
                <Link href="/settings/storage/" className="hit-area font-medium text-forge-700 underline dark:text-forge-400">
                  Configure storage →
                </Link>
              </p>
            ) : null}
          </div>
        </details>
      </div>
    </>
  )
  return (
    <section
      aria-label="Empty repository"
      className="space-y-4 rounded-lg border border-anvil-200 bg-white p-5 dark:border-anvil-750 dark:bg-anvil-900"
    >
      <div>
        <div className="flex items-center gap-2">
          <Rocket className="h-5 w-5 text-fg-muted" aria-hidden />
          <h2 className="text-prose">
            <span className="break-words font-mono">
              {ownerLabel(addr.owner, ownerName)}/{repoName}
            </span>{' '}
            is empty.
          </h2>
        </div>
        {orgAsk === 'ask' && identity !== null ? (
          <div className="mt-1 space-y-3" data-testid="empty-repo-ask-org">
            <p className={note}>
              {ownerLabel(addr.owner, ownerName)} maintains this repo. Ask it to make you a maintainer to push to {shortBranch}.
            </p>
            <Link href={askMaintainHref(addr, identity)} className={buttonClass({ variant: 'primary', size: 'sm' })}>
              Ask to be a maintainer
            </Link>
          </div>
        ) : orgAsk === 'pending' ? null : (
          <div className="mt-1 flex flex-wrap items-center gap-3">
            <p className={note}>
              {maintainerFirst
                ? `Nothing has been pushed yet. Only maintainers can push to ${shortBranch}, so the first push is theirs. Then push your own branch and open a pull request.`
                : canConfigure
                  ? 'Push your code to get started.'
                  : 'Nothing has been pushed yet.'}
            </p>
            {emptyEditAccess.allowed && !maintainerFirst ? (
              <Link
                href={repoHref('/repo/new', addr)}
                className={buttonClass({ variant: 'primary', size: 'sm' })}
                data-testid="empty-create-file"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden /> Create a new file
              </Link>
            ) : null}
          </div>
        )}
      </div>

      {pushes ? (
        steps
      ) : mayPush ? (
        <details className="text-dense" data-testid="empty-push-steps">
          <summary className="hit-area cursor-pointer select-none font-medium text-anvil-700 hover:text-anvil-900 dark:text-anvil-200 dark:hover:text-anvil-50">
            Is this your repo? Push to it
          </summary>
          <div className="mt-3 space-y-4">{steps}</div>
        </details>
      ) : null}

      {waiting ? (
        <p className={`flex items-center gap-2 border-t border-anvil-100 pt-3 dark:border-anvil-850 ${note}`} role="status" data-testid="empty-repo-waiting">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />
          {maintainerFirst ? 'Waiting for the first push. The code shows here when it arrives.' : 'Waiting for your first push. Your code shows here when it arrives.'}
        </p>
      ) : null}
      {home.repo.visibility === 'private' && identity !== null && identity === home.repo.ownerId ? (
        <p className={note} data-testid="empty-repo-invite">
          Working with someone?{' '}
          <Link href={`${repoHref('/repo/settings', addr)}#collaborators`} className="hit-area font-medium text-forge-700 underline dark:text-forge-400">
            Invite them
          </Link>
        </p>
      ) : null}
    </section>
  )
}
