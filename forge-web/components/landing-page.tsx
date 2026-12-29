'use client'

/**
 * Landing + discovery. The hero says what Dash Forge is in plain words, with "Mirror a GitHub
 * repo" first (CJ-2) and the verification chip beside the calls to action (whether this session's
 * Platform connection actually proof-checks reads). Three "why" tiles back the claim, "How it
 * works" explains identities, credits and test DASH with links to the guides (QW-013), the
 * network's showcase repos come first (QW-045), then up to six recent repos, described ones
 * first (CJ-1; the rest on Explore), a clear empty/error state otherwise.
 */

import Link from 'next/link'
import { BookOpen, Coins, CopyPlus, ExternalLink, KeyRound, Lock, Plus, ShieldCheck, Upload } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { FiatNote } from '@/components/ui/fiat-note'
import { creditsAsDash } from '@/lib/view/format'
import { RepoCard } from '@/components/repo-card'
import { buttonClass } from '@/components/ui/button'
import { VerificationChip } from '@/components/ui/verification-chip'
import { CardGridSkeleton, ErrorState, Spinner } from '@/components/ui/states'
import { SeenCards, SeenNote, useKeepSeenRepos, useSeenRepos } from '@/components/seen-repos'
import { ForgeIntro } from '@/components/forge-intro'
import { DownloadProgressBar, UnreachableBanner } from '@/components/ui/platform-status'
import { NotDeployedState, isForgeDeployed } from '@/components/ui/network-badge'
import { useSdk } from '@/hooks/use-sdk'
import { useAsync } from '@/hooks/use-async'
import { useQuorumCheck } from '@/hooks/use-quorum-check'
import { deriveConnectionTrust, type DiscoveredRepo } from '@/lib/view'
import { dropTestFixtures, landingRecent, listShowcaseRepos, recentFeed, showcaseFor, type RecentFeed } from '@/lib/view/showcase'
import { creditsToDash, typicalIssueCredits } from '@/lib/sdk'
import { PushCostShort } from '@/components/ui/push-cost-text'
import { TestCreditsBadge, isTestNetwork } from '@/components/ui/test-credits'
import { ACTIVE_NETWORK, networkName } from '@/lib/constants'
import { DOCS } from '@/lib/docs-links'
import { faucetUrl } from '@/components/top-up-sheet'
import { verifyGuideUrl } from '@/lib/build-info'
import { cn } from '@/lib/utils'

/**
 * The landing's body. `data-landing`: hidden before the first paint in a browser that signed in
 * before, until the app knows whether to show the home instead (`components/home-page.tsx`).
 */
export function LandingContent(): JSX.Element {
  const { sdk, ready, connection, network, status: sdkStatus, retry: retrySdk } = useSdk()
  // Not while Platform is unreachable: a comparison run then only reports that it could not run.
  const quorum = useQuorumCheck(network, connection === 'trusted')
  const proofs = deriveConnectionTrust(network, connection, quorum)
  const deployed = isForgeDeployed()
  const featured = showcaseFor(ACTIVE_NETWORK.key).length > 0
  const showcase = useAsync(
    () => listShowcaseRepos(sdk!, network, ACTIVE_NETWORK.key),
    [ready, network],
    { enabled: deployed && featured && ready && sdk !== null },
  )
  // The recent feed without the featured repos (they are shown above it), once the featured read
  // has settled, so a featured card never shows in the feed and then leaves it.
  const shown = new Set((showcase.data ?? []).map((r) => r.key))
  // Described repos first (CJ-1), at most two per owner (ABU-V-03): one identity creating repos in
  // bulk must not own the front page.
  const listOf = (page: RecentFeed) => landingRecent(page.repos, { exclude: shown, now: Date.now() })
  // The feed may read several pages, one after another: once a page leaves cards to show, they are
  // shown while the rest are read (the spinner stays, the "more" notes wait for the last page).
  const [partialFeed, setPartialFeed] = useState<RecentFeed | null>(null)
  const feedRun = useAsync(
    (signal) => {
      setPartialFeed(null)
      return recentFeed(sdk!, { network, limit: 24, onPage: (soFar) => signal.aborted || setPartialFeed(soFar) })
    },
    [ready, network],
    { enabled: deployed && ready && sdk !== null },
  )
  const showcaseSettled = !(featured && showcase.loading)
  // Not over last-seen cards: those stay until the whole list is in.
  const seen = useSeenRepos('landing', showcaseSettled && feedRun.data !== null)
  const partialShown = seen === null && feedRun.loading && feedRun.data === null && partialFeed !== null && showcaseSettled && listOf(partialFeed).shown.length > 0
  const feedPage = partialShown ? { ...feedRun, data: partialFeed } : feedRun
  const feed = { ...feedPage, data: feedPage.data?.repos ?? null }
  const settledFeed = showcaseSettled && feedPage.data !== null ? feedPage.data : null
  const listed = settledFeed === null ? null : listOf(settledFeed)
  const recent = listed?.shown ?? null
  useKeepSeenRepos('landing', partialShown ? null : recent)
  const seenShown = feed.error === null ? seen : null
  // The rows the feed can show at all: the test fixtures never are (landingRecent).
  const realRows = feed.data === null ? null : dropTestFixtures(feed.data)
  const feedNotFeatured = settledFeed === null ? null : dropTestFixtures(settledFeed.repos).filter((r) => !shown.has(r.key))
  const faucet = faucetUrl()
  const testNetwork = isTestNetwork()

  return (
    <div data-landing="">
      {/* Hero */}
      <section className="mx-auto max-w-3xl pb-2 pt-6 text-center sm:pt-10">
        <h1 className="text-3xl leading-tight tracking-tight sm:text-5xl">
          A git forge with <span className="text-forge-700 dark:text-forge-500">no server to trust.</span>
        </h1>
        <p className="mx-auto mt-3 max-w-xl text-prose text-anvil-600 dark:text-anvil-300">
          Git repositories, issues and pull requests on Dash Platform, verified in your browser. Reading and cloning are free.
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
          <Link href="/mirror/" className={buttonClass({ variant: 'primary', size: 'lg' })} data-testid="hero-mirror">
            <CopyPlus className="h-4 w-4" aria-hidden /> Mirror a GitHub repo
          </Link>
          <Link href="/new/" className={buttonClass({ variant: 'outline', size: 'lg' })} data-testid="hero-new">
            <Plus className="h-4 w-4" aria-hidden /> New repository
          </Link>
          <Link href="/start/" className={buttonClass({ variant: 'ghost', size: 'lg' })} data-testid="hero-getting-started">
            <BookOpen className="h-4 w-4" aria-hidden /> Getting started
          </Link>
          <Link href="/docs/verify-forge/" className="inline-flex rounded-md hover:underline" title="How your browser verifies reads">
            <VerificationChip
              segments={[
                {
                  label: `${network} reads`,
                  state: proofs.state,
                  detail: sdkStatus.phase === 'error' ? 'Not connected' : proofs.checking ? 'Checking…' : undefined,
                },
              ]}
            />
          </Link>
        </div>
      </section>

      {/* Featured */}
      {deployed && featured && (showcase.data?.length ?? 0) > 0 ? (
        <section className="mt-10" aria-labelledby="featured-repos" data-testid="featured-repos">
          <h2 id="featured-repos" className="mb-3 text-xl">Featured repos</h2>
          <RepoGrid repos={showcase.data ?? []} />
        </section>
      ) : null}

      {/* Discovery */}
      <section className="mt-10">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className="text-xl">Recent repos</h2>
          <div className="flex items-center gap-3">
            {seenShown !== null ? (
              <SeenNote at={seenShown.at} checking={sdkStatus.phase !== 'error'} />
            ) : feed.loading ? (
              <Spinner label="Loading recent repos" />
            ) : null}
            <Link href="/explore/" className="hit-area text-dense text-forge-700 underline dark:text-forge-300">
              Explore more
            </Link>
          </div>
        </div>

        {!deployed ? (
          <NotDeployedState />
        ) : sdkStatus.phase === 'error' ? (
          <UnreachableBanner status={sdkStatus} onRetry={retrySdk} cached={feed.data !== null || seenShown !== null} />
        ) : null}
        {!deployed ? null : feed.error ? (
          <ErrorState message={feed.error} onRetry={feed.reload} />
        ) : realRows && realRows.length === 0 && feedPage.data?.more ? (
          <p className="text-dense text-anvil-500 dark:text-anvil-400" data-testid="landing-recent-hidden">
            None of the newest repos are shown on this site.{' '}
            <Link href="/explore/" className="hit-area text-forge-700 underline dark:text-forge-300">
              Explore
            </Link>{' '}
            lists older ones.
          </p>
        ) : realRows && realRows.length === 0 ? (
          <ForgeIntro title="The forge is quiet: be the first project here" testId="landing-intro" />
        ) : feedNotFeatured && feedNotFeatured.length === 0 ? (
          <p className="text-dense text-anvil-500 dark:text-anvil-400">The newest repos are the featured ones above.</p>
        ) : recent ? (
          recent.length === 0 && feedPage.data?.more ? (
            <p className="text-dense text-anvil-500 dark:text-anvil-400" data-testid="landing-recent-hidden">
              None of the newest repos has code yet.{' '}
              <Link href="/explore/" className="hit-area text-forge-700 underline dark:text-forge-300">
                Explore
              </Link>{' '}
              lists older ones.
            </p>
          ) : recent.length === 0 ? (
            <ForgeIntro title="No projects with code yet: be the first" testId="landing-intro" />
          ) : (
            <RepoGrid repos={recent} />
          )
        ) : seenShown !== null ? (
          <SeenCards checking={sdkStatus.phase !== 'error'}>
            <RepoGrid repos={seenShown.repos} />
          </SeenCards>
        ) : sdkStatus.phase === 'error' ? null : (
          <CardGridSkeleton overlay={sdkStatus.phase === 'downloading' ? <DownloadProgressBar status={sdkStatus} /> : undefined} />
        )}
      </section>

      {/* Why & how it works — one concise strip instead of six repeated cards. */}
      <section aria-label="How Dash Forge works" className="mt-12 border-t border-anvil-200 pt-8 dark:border-anvil-800" data-testid="why-tiles">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <Feature
            icon={<ShieldCheck className="h-4 w-4 text-forge-500" aria-hidden />}
            title="No server to trust"
            body="Your browser verifies every branch and file against Dash Platform."
            link={{ href: verifyGuideUrl(), label: 'Verify this build' }}
          />
          <Feature
            icon={<Lock className="h-4 w-4 text-forge-500" aria-hidden />}
            title="Private means encrypted"
            body="Private code, issues and comments encrypt on your device."
            link={{ href: '/private/', label: 'What stays visible' }}
          />
          <Feature
            icon={<Coins className="h-4 w-4 text-forge-500" aria-hidden />}
            title="Small fee to write"
            body={
              testNetwork ? (
                <>
                  <TestCreditsBadge className="mr-1" />
                  Reading is free. Writes use free test DASH on {networkName()}.
                </>
              ) : (
                <>Reading is free. An issue costs ~{creditsAsDash(typicalIssueCredits())} DASH<FiatNote dash={creditsToDash(typicalIssueCredits())} network="mainnet" />.</>
              )
            }
            link={faucet ? { href: faucet, label: `${networkName()} faucet` } : { href: DOCS.costs, label: 'What it costs' }}
          />
        </div>
        <details className="mt-4 text-dense text-anvil-600 dark:text-anvil-400" data-testid="how-it-works">
          <summary className="w-fit cursor-pointer font-medium text-anvil-700 hover:text-anvil-900 coarse:inline-flex coarse:min-h-11 coarse:items-center dark:text-anvil-300 dark:hover:text-anvil-100">
            How identities, costs and pushing work
          </summary>
          <ol className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Step
              icon={<KeyRound className="h-4 w-4 text-forge-500" aria-hidden />}
              title="1. Get a Dash identity"
              body="Your identity is your account. A Dash wallet app or a 12-word recovery phrase holds it. Reading needs none."
              link={{ href: DOCS.identity, label: 'Identities and keys' }}
            />
            <Step
              icon={<Coins className="h-4 w-4 text-forge-500" aria-hidden />}
              title="2. Fund writes"
              body={<>Every write shows its fee first: an issue ~{creditsAsDash(typicalIssueCredits())} DASH<FiatNote dash={creditsToDash(typicalIssueCredits())} network={network} />, <PushCostShort network={network} />.</>}
              link={{ href: DOCS.costs, label: 'What it costs' }}
            />
            <Step
              icon={<Upload className="h-4 w-4 text-forge-500" aria-hidden />}
              title="3. Push with git"
              body="Create a repo here or with dg, then git push to its dash:// remote. Your code goes to your storage or to Platform."
              link={{ href: DOCS.quickStart, label: 'Quick start' }}
            />
          </ol>
        </details>
      </section>
    </div>
  )
}

/** Columns at the `sm` and `lg` widths, as static class names for Tailwind. */
const SM_COLS = ['', 'sm:grid-cols-1', 'sm:grid-cols-2'] as const
const LG_COLS = ['', 'lg:grid-cols-1', 'lg:grid-cols-2', 'lg:grid-cols-3'] as const

/**
 * The repo cards in full rows: as many columns as there are cards, up to two (`sm`) or three
 * (`lg`), and the cards past the last full row left out at that width, so no card sits alone
 * beside empty space. One column on phones shows them all.
 */
function RepoGrid({ repos }: { repos: readonly DiscoveredRepo[] }): JSX.Element | null {
  const n = repos.length
  if (n === 0) return null
  const sm = Math.min(n, 2)
  const lg = Math.min(n, 3)
  const fullRows = (cols: number): number => Math.floor(n / cols) * cols
  return (
    <div className={cn('grid grid-cols-1 gap-3 sm:auto-rows-fr', SM_COLS[sm], LG_COLS[lg])}>
      {repos.map((r, i) => (
        <div key={r.key} className={cn(i >= fullRows(sm) && 'sm:max-lg:hidden', i >= fullRows(lg) && 'lg:hidden')}>
          <RepoCard repo={r} />
        </div>
      ))}
    </div>
  )
}

function Step({ icon, title, body, link }: { icon: ReactNode; title: string; body: ReactNode; link: { href: string; label: string } }): JSX.Element {
  return (
    <li className="flex flex-col rounded-lg border border-anvil-200 bg-white p-4 dark:border-anvil-800 dark:bg-anvil-900">
      <div className="flex items-center gap-2">
        {icon}
        <h3 className="text-dense font-semibold">{title}</h3>
      </div>
      <p className="mt-2 flex-1 text-dense text-anvil-600 dark:text-anvil-400">{body}</p>
      <MaybeExternal href={link.href} className="hit-area mt-2 inline-flex items-center gap-1 text-dense text-forge-700 underline dark:text-forge-300">
        {link.label}
      </MaybeExternal>
    </li>
  )
}

/** An in-app route (`/…`) as a client-side link; anything else opens in a new tab, marked as such. */
function MaybeExternal({ href, className, children }: { href: string; className: string; children: ReactNode }): JSX.Element {
  if (href.startsWith('/')) {
    return (
      <Link href={href} className={className}>
        {children}
      </Link>
    )
  }
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className={className}>
      {children} <ExternalLink className="h-3 w-3" aria-hidden />
    </a>
  )
}

function Feature({ icon, title, body, link }: { icon: ReactNode; title: string; body: ReactNode; link: { href: string; label: string } }): JSX.Element {
  const linkClass = 'hit-area mt-2 inline-flex items-center gap-1 text-dense text-forge-700 underline dark:text-forge-300'
  return (
    <div className="flex flex-col rounded-lg border border-anvil-200 bg-anvil-50 p-4 dark:border-anvil-800 dark:bg-anvil-900">
      <div className="flex items-center gap-2">
        {icon}
        <h3 className="text-dense font-semibold">{title}</h3>
      </div>
      <p className="mt-2 flex-1 text-dense text-anvil-600 dark:text-anvil-400">{body}</p>
      <MaybeExternal href={link.href} className={linkClass}>
        {link.label}
      </MaybeExternal>
    </div>
  )
}
