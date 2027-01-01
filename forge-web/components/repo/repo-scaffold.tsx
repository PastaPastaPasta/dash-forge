'use client'

/**
 * RepoScaffold — the shared repo-page frame. Resolves the repo home view-model, handles the
 * loading / not-found / error states once, and lays out the header + content + right rail so
 * each route only supplies its own body via a render prop.
 */

import { usePathname } from '@/hooks/use-route'
import { useCallback, useEffect, useRef, type ReactNode } from 'react'
import { GitBranch } from 'lucide-react'
import Link from 'next/link'
import { EmptyState, ErrorState, LoadingBlock } from '@/components/ui/states'
import { NotDeployedState, isForgeDeployed } from '@/components/ui/network-badge'
import { buttonClass } from '@/components/ui/button'
import { UnreachableBanner } from '@/components/ui/platform-status'
import { RepoLoading } from '@/components/repo/repo-loading'
import { RepoHeader } from '@/components/repo/repo-header'
import { RepoShellHeader } from '@/components/repo/repo-shell-header'
import { RepoRail } from '@/components/repo/repo-rail'
import { PhoneCloneProvider } from '@/components/repo/phone-clone'
import { useRepoHome, type PageReads, type ReloadHome } from '@/hooks/use-repo'
import { useSdk } from '@/hooks/use-sdk'
import { usePrivateHome } from '@/hooks/use-private-home'
import { PrivateBanner } from '@/components/repo/private-banner'
import { InviteBanner } from '@/components/repo/invite-banner'
import { PrivateRepoState } from '@/components/repo/private-repo-state'
import { RepoNotFound } from '@/components/repo/repo-not-found'
import { HiddenNotice } from '@/components/hidden-notice'
import { MirrorTrustProvider } from '@/components/repo/mirror-trust'
import { failedRows, readGateways, selectRef, type RepoHome, type RepoHomeRefs, type SelectedRef } from '@/lib/view'
import { useRepoTrust } from '@/hooks/use-repo-trust'
import { TrustFailureBanner } from '@/components/ui/trust-alert'
import { TrustPanel } from '@/components/ui/trust-panel'
import { parseItemNumber, repoHref, useExpiredLink, useParam, type RepoAddress } from '@/hooks/use-query-param'
import { SignedOutView } from '@/contexts/auth-context'
import { usePublicView } from '@/hooks/use-public-view'
import { MembersOnlyCreateNotice, PublicViewBanner, ViewAsPublicButton } from '@/components/repo/audience'
import { ConversionStalledBanner } from '@/components/repo/conversion-status'
import { preconnectNodes } from '@/lib/sdk/node-set'
import { warmPeer } from '@/lib/storage/p2p'

export function RepoScaffold({
  addr,
  children,
  rail = true,
  phoneRail = 'verification',
  verification = false,
  refParam = '',
  sealedOk = false,
  browse = false,
  refs = 'all',
  pending,
  pendingDescription,
  onResolved,
  reads,
}: {
  addr: RepoAddress
  /** The page body; `reload` re-reads the repo home (after a write that changes it). */
  children: (home: RepoHome, reload: ReloadHome) => ReactNode
  rail?: boolean
  /** What of the rail follows the content on a phone ({@link RepoRail}): the repo home shows all of it. */
  phoneRail?: 'all' | 'verification'
  /**
   * With no rail: lead the page with the rail's Verification card, collapsed to one line (code
   * pages give the width to the code and keep the card). On a phone it follows the content.
   */
  verification?: boolean
  /** The `?ref=` selection of a ref-aware route — the rail's assay attests this ref's tip. */
  refParam?: string
  /**
   * The page renders for a private repo the viewer cannot decrypt (Settings: the member list is
   * public). Every other page shows the private state instead of its content (§6.3).
   */
  sealedOk?: boolean
  /** The page reads code (home, tree, blob, commits): start the browse index with the refs. */
  browse?: boolean
  /**
   * `default`: the page shows no ref but the default branch (the issue and PR lists), so its home
   * resolves that branch alone; `first`: it opens on that branch and shows the others once they are
   * read ({@link RepoHomeRefs}).
   */
  refs?: RepoHomeRefs
  /**
   * What the page body shows while the repo resolves (`home` null) or its access is worked out,
   * instead of the loading steps: the repo home's last-seen file list (`cached-root.tsx`), labelled
   * as not yet re-checked. Null: the usual loading state. `retry` re-reads what is loading.
   */
  pending?: (home: RepoHome | null, retry: (() => void) | undefined) => ReactNode
  /** The description the header shows over the `pending` body until the repo resolves (the one kept with it). */
  pendingDescription?: string
  /** Told what the address resolved to (null: not found) each time a read of it settles. */
  onResolved?: (home: RepoHome | null) => void
  /** The page's own first read: begun with the repo's, and once its document is read, before its refs. */
  reads?: PageReads
}): JSX.Element {
  const repoHome = useRepoHome(addr, { browse, totals: rail, refs, page: reads })
  // A page that reads code dials the IPFS peers and gateway once its repo is known to store packs
  // there, so the connection is up by the time the first one is read. Not before: loading the peer
  // client then takes a phone's CPU and connection from finding the repo itself.
  const backendKind = repoHome.data?.backend.kind
  useEffect(() => {
    if (!browse || backendKind === undefined || backendKind === 'platform' || backendKind === 's3' || backendKind === 'https') return
    void warmPeer()
    // The gateway its files come from when no peer serves them.
    preconnectNodes(readGateways().slice(0, 1).map((g) => new URL(g).origin))
  }, [browse, backendKind])
  // "View as public" (DESIGN §10): the whole page, the repo's own state included, read signed out.
  const [publicView, setPublicView] = usePublicView(repoHome.data?.repo.repoId ?? '')
  const body = <ScaffoldBody {...{ addr, children, rail, phoneRail, verification, refParam, sealedOk, repoHome, pending, pendingDescription, onResolved }} />
  if (!publicView) return body
  return (
    <>
      <PublicViewBanner repoId={repoHome.data?.repo.repoId ?? ''} onExit={() => setPublicView(false)} />
      <SignedOutView>{body}</SignedOutView>
    </>
  )
}

function ScaffoldBody({
  addr,
  children,
  rail,
  phoneRail,
  verification,
  refParam,
  sealedOk,
  repoHome,
  pending,
  pendingDescription,
  onResolved,
}: {
  addr: RepoAddress
  children: (home: RepoHome, reload: ReloadHome) => ReactNode
  rail: boolean
  phoneRail: 'all' | 'verification'
  verification: boolean
  refParam: string
  sealedOk: boolean
  repoHome: ReturnType<typeof useRepoHome>
  pending?: (home: RepoHome | null, retry: (() => void) | undefined) => ReactNode
  pendingDescription?: string
  onResolved?: (home: RepoHome | null) => void
}): JSX.Element {
  const { data, loading, error, cause, settled, ready, reload: rereadHome } = repoHome
  // Not a list page's early home (`refsPending`): its own read is still going.
  const resolved = settled && error === null && data?.refsPending !== true ? data : undefined
  useEffect(() => {
    if (resolved !== undefined) onResolved?.(resolved)
  }, [resolved, onResolved])
  const { status: sdkStatus, retry: retrySdk } = useSdk()
  // A private repo is re-read through the viewer's decryption session (or shown as sealed).
  // A repo this build hides is never opened: no membership, keys or content are read after it resolved.
  const privateHome = usePrivateHome(data?.hidden ? null : (data ?? null), addr)
  const renew = useRef(privateHome?.renew)
  renew.current = privateHome?.renew
  const reload = useCallback<ReloadHome>((options) => rereadHome({ ...options, prepare: async (home) => renew.current?.(home) }), [rereadHome])
  const expiredLink = useExpiredLink()

  if (!addr.owner || (!addr.name && !addr.repoId)) {
    return (
      <>
        <EmptyState
          icon={GitBranch}
          title="No repo addressed"
          body="This page needs ?owner= and &name= in the URL."
          action={<Link href="/" className={buttonClass({ variant: 'primary' })}>Discover repos</Link>}
        />
      </>
    )
  }

  if (!isForgeDeployed()) {
    return (
      <>
        <NotDeployedState />
      </>
    )
  }

  // Platform unreachable (D-058): keep what this tab already read (the home cache) under a
  // banner that says it is not being re-checked; with nothing cached, the banner alone. Either
  // way the connection retries with backoff, and "Try again" reconnects now.
  const offline = sdkStatus.phase === 'error' ? <UnreachableBanner status={sdkStatus} onRetry={retrySdk} cached={data != null} /> : null
  if (offline !== null && data == null) {
    return offline
  }

  // While the SDK connects (or a cold resolve is in flight) show the shell — never flash
  // "not found" before the query has had a chance to run. A warm navigation is seeded
  // synchronously from the home cache (`settled`, including a cached not-found) and renders
  // its real state immediately, even while a background revalidation is still loading.
  if (offline === null && (!ready || (loading && !settled))) {
    // No retry before the SDK is up: there is nothing to re-read yet (as the loading steps).
    const body = pending?.(null, ready ? () => reload() : undefined)
    if (body) return <PendingFrame addr={addr} rail={rail} description={pendingDescription}>{body}</PendingFrame>
    // The repo's name and tabs from its address, while the SDK downloads or the repo resolves
    // (L-54): a slow link shows what it is loading, not a bare spinner.
    return <RepoLoading addr={addr} ready={ready} stage={repoHome.stage} sdkStatus={sdkStatus} onRetry={() => reload()} />
  }

  if (error) {
    return (
      <>
        <ErrorState message={error} cause={cause} onRetry={() => reload()} />
      </>
    )
  }

  if (data === null) return <RepoNotFound addr={addr} />
  if (data.hidden) return <HiddenNotice what="repo" repoId={data.repo.repoId} />

  if (privateHome?.error) {
    return (
      <>
        <ErrorState title="Couldn't open this private repo" message={privateHome.error} onRetry={privateHome.retry} />
      </>
    )
  }
  if (privateHome === null || privateHome.pending) {
    const body = pending?.(data, privateHome?.retry ?? (() => reload()))
    if (body) return <PendingFrame addr={addr} rail={rail} description={data.description}>{body}</PendingFrame>
    return (
      <>
        <RepoShellHeader addr={addr} />
        <LoadingBlock label="Checking membership and keys" onRetry={privateHome?.retry} />
      </>
    )
  }
  const home = privateHome.home

  // A private repo's file and branch links carry tokens that only mean something in the tab
  // that made them (`lib/view/private-nav.ts`).
  if (expiredLink) {
    return (
      <>
        {offline}
        <RepoHeader home={home} addr={addr} hasBody={false} />
        <ExpiredPrivateLink addr={addr} isPrivate={home.repo.visibility === 'private'} />
      </>
    )
  }

  // The rail's assay attests the ref the page shows: the `?ref=` selection, else the
  // default branch.
  const selected = selectRef(home.branches, home.tags, home.defaultBranch, refParam)

  // A private repo the viewer cannot decrypt: only what is public (`ux-dx-spec.md` §6.3). No
  // decrypted string exists to render, and no page reads content for it.
  const sealed = home.repo.visibility === 'private' && home.private?.access !== 'member'
  if (sealed && !sealedOk) {
    return (
      <>
        {offline}
        <RepoHeader home={home} addr={addr} hasBody={false} />
        <InviteBanner repo={home.repo} />
        <PrivateBanner home={home} />
        <PrivateRepoState repo={home.repo} addr={addr} access={home.private?.access ?? 'outsider'} />
      </>
    )
  }

  return (
    <MirrorTrustProvider home={home}>
      {offline}
      <RepoTrustBanner home={home} selected={selected} />
      <RepoHeader home={home} addr={addr} />
      <InviteBanner repo={home.repo} />
      <PrivateBanner home={home} />
      <ConversionStalledBanner home={home} addr={addr} />
      <MembersOnlyCreateNotice home={home} />
      <ViewAsPublicButton home={home} />
      {rail ? (
        <PhoneCloneProvider>
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_296px]">
            <div className="min-w-0">{children(home, reload)}</div>
            <RepoRail home={home} addr={addr} selected={selected} onPhones={phoneRail} />
          </div>
        </PhoneCloneProvider>
      ) : (
        // On a phone the content comes first and Verification follows it, as the rail does; a failed
        // check still leads the page (RepoTrustBanner).
        <div className="flex min-w-0 flex-col gap-4">
          {verification ? (
            <div className="order-last min-w-0 lg:order-none">
              <RepoVerification home={home} selected={selected} />
            </div>
          ) : null}
          <div className="min-w-0">{children(home, reload)}</div>
        </div>
      )}
    </MirrorTrustProvider>
  )
}

/** The page frame around {@link RepoScaffold}'s `pending` body: the rail's column kept, so the body does not move when it fills. */
function PendingFrame({ addr, rail, description, children }: { addr: RepoAddress; rail: boolean; description?: string; children: ReactNode }): JSX.Element {
  return (
    <>
      <RepoShellHeader addr={addr} description={description} />
      {rail ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_296px]">
          <div className="min-w-0">{children}</div>
          <div aria-hidden className="hidden lg:block" />
        </div>
      ) : (
        <div className="min-w-0">{children}</div>
      )}
    </>
  )
}

/**
 * The Verification card of a page with no rail (code pages, compare): a leaf, so a content check
 * re-renders only it.
 */
export function RepoVerification({ home, selected }: { home: RepoHome; selected: SelectedRef }): JSX.Element {
  return <TrustPanel report={useRepoTrust(home, selected)} />
}

/**
 * The Verification card's rows a repo page leads with. Not chain data: the app shell heads every
 * page with it. Not "where the bytes came from": it is Failed only when the content check failed,
 * which is listed already (no storage answering is an outage, "Couldn't verify", which the
 * page's own "Code unavailable" state reports).
 */
const REPO_ROWS = ['tip', 'content'] as const

/**
 * Any Failed row of the Verification card, at the top of a repo page (QW-004): the card sits in
 * the rail, which a phone lays out under the content and some pages do not show at all. A leaf,
 * so a content check re-renders only this and the rail.
 */
function RepoTrustBanner({ home, selected }: { home: RepoHome; selected: SelectedRef }): JSX.Element | null {
  const failures = failedRows(useRepoTrust(home, selected), REPO_ROWS)
  if (failures.length === 0) return null
  return <TrustFailureBanner lead="Nothing that failed its check is shown on this page." failures={failures} />
}

function ExpiredPrivateLink({ addr, isPrivate }: { addr: RepoAddress; isPrivate: boolean }): JSX.Element {
  const path = usePathname().replace(/\/$/, '')
  const number = parseItemNumber(useParam('number'))
  let href = repoHref('/repo/tree', addr)
  let label = 'Browse files'
  if (path === '/repo/pull') {
    const valid = Number.isFinite(number)
    href = valid ? repoHref('/repo/pull', addr, { number: String(number) }) : repoHref('/repo/pulls', addr)
    label = valid ? `Open pull request #${number}` : 'Browse pull requests'
  } else if (path === '/repo/commits' || path === '/repo/commit') {
    href = repoHref('/repo/commits', addr)
    label = 'Browse commits'
  } else if (path === '/repo/search') {
    href = repoHref('/repo/search', addr)
    label = 'Search again'
  } else if (path === '/repo/compare') {
    href = repoHref('/repo/compare', addr)
    label = 'Choose branches'
  }
  return (
    <EmptyState
      icon={GitBranch}
      title={isPrivate ? 'This private link expired' : 'This link expired'}
      body={`Forge keeps ${isPrivate ? 'private' : 'members-only'} file and branch names out of links. Reloading or opening a new tab clears the selection.`}
      action={<Link href={href} className={buttonClass({ variant: 'primary' })}>{label}</Link>}
    />
  )
}
