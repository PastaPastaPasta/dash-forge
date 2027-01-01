'use client'

/**
 * AppShell — the chrome every page renders inside: header, the (globally mounted) login modal,
 * a max-width content column, and the footer. Pages pass their body as children, under the
 * trust-anchor gate: a quorum-key mismatch withholds any page under a banner.
 */

import type { ReactNode } from 'react'
import { AppHeader } from '@/components/app-header'
import { AppFooter } from '@/components/app-footer'
import { DevnetNoticeBanner } from '@/components/devnet-notice-banner'
import { MainnetLiveBanner } from '@/components/mainnet-live-banner'
import { NewBuildBanner } from '@/components/new-build-banner'
import { PagesNoticeBanner } from '@/components/pages-notice-banner'
import { NewKeyAlert } from '@/components/new-key-alert'
import { ContractsMissingState } from '@/components/ui/contracts-missing'
import { useContractsMissing } from '@/hooks/use-sdk'
import { useOfflineNavigation } from '@/hooks/use-offline-navigation'
import { PAGES_NOTICE } from '@/lib/pages-notice'
import { LowFundsBanner } from '@/components/low-funds-banner'
import { PasskeyOffer } from '@/components/passkey-offer'
import { ClockSkewBanner } from '@/components/clock-skew-banner'
import { OfflineBanner } from '@/components/offline-banner'
import { LoginModal } from '@/components/login-modal'
import { PlatformBusy } from '@/components/platform-busy'
import { WriteInFlight } from '@/components/write-progress'
import { StorageUpdated } from '@/components/storage-updated'
import { TopUpSheet } from '@/components/top-up-sheet'
import { Toaster } from '@/components/ui/toaster'
import { KeyboardShortcuts } from '@/components/keyboard-shortcuts'
import { TrustAnchorGate } from '@/components/ui/trust-alert'

export function AppShell({
  children,
  wide = false,
  staticContent = false,
}: {
  children: ReactNode
  /** Use the full 1280px column (repo pages) vs a narrower reading column. */
  wide?: boolean
  /**
   * The page shows only what the build contains (the docs hub), never a Platform read: it stays
   * readable when the network lacks this build's contracts, where the "moved" state links to it.
   */
  staticContent?: boolean
}): JSX.Element {
  // The network does not have this build's contracts (a devnet reset): one state for the whole
  // app, not a read error in every view.
  const contractsMissing = useContractsMissing()
  useOfflineNavigation()
  return (
    <div className="flex min-h-screen flex-col">
      {/* First Tab stop: skip the header's controls (WCAG 2.4.1). */}
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[60] focus:rounded-md focus:bg-white focus:px-3 focus:py-2 focus:text-dense focus:font-medium focus:text-anvil-900 focus:shadow-lg dark:focus:bg-anvil-900 dark:focus:text-anvil-50"
      >
        Skip to content
      </a>
      <AppHeader />
      {/* The operator's notice (any network) takes the strip; the devnet-move notice shows when there is none. */}
      {PAGES_NOTICE !== null ? <PagesNoticeBanner /> : <DevnetNoticeBanner />}
      <MainnetLiveBanner />
      <NewBuildBanner />
      <NewKeyAlert />
      <OfflineBanner />
      <ClockSkewBanner />
      <LowFundsBanner />
      <PasskeyOffer />
      {/* A screen high on phones: the footer never shows under a page still loading, then jumps away. */}
      <main
        id="main"
        tabIndex={-1}
        className={`mx-auto w-full flex-1 max-lg:min-h-screen px-4 py-6 outline-none sm:px-6 ${wide ? 'max-w-[1280px]' : 'max-w-[1080px]'}`}
      >
        {/* A failed trust anchor heads every page and withholds it (QW-004). */}
        {contractsMissing !== null && !staticContent ? <ContractsMissingState detail={contractsMissing} /> : <TrustAnchorGate>{children}</TrustAnchorGate>}
      </main>
      <AppFooter />
      <LoginModal />
      <TopUpSheet />
      <Toaster />
      <PlatformBusy />
      <WriteInFlight />
      <StorageUpdated />
      <KeyboardShortcuts />
    </div>
  )
}
