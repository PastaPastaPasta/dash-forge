'use client'

import { ThemeProvider } from 'next-themes'
import { useEffect, type ReactNode } from 'react'
import { AuthProvider } from '@/contexts/auth-context'
import { InboxPoller } from '@/hooks/use-inbox'
import { OrgPoller } from '@/hooks/use-orgs'
import { UserSyncDriver } from '@/hooks/use-user-sync'
import { dapiReadAddresses, DEFAULT_NETWORK, NETWORKS } from '@/lib/constants'
import { installDapiFetchGate } from '@/lib/sdk/budget'
import { keptNodeSet, preconnectNodes } from '@/lib/sdk/node-set'
import { stopPrehydrationCatcher } from '@/lib/prehydration'
import { installHashLinkHistory } from '@/lib/hash-links'
import { installSamePageLinks } from '@/hooks/use-route'

// Before any component runs: every DAPI request of this page, including the Core-over-DAPI
// calls sign-in makes before the SDK connects, goes through the shared request budget.
installDapiFetchGate(dapiReadAddresses(NETWORKS[DEFAULT_NETWORK]))
// The nodes this browser read from last time (`node-set.ts`): connect now, while the SDK downloads.
preconnectNodes(keptNodeSet(NETWORKS[DEFAULT_NETWORK]))
// A repo page (under any base path) reads Platform first thing: start the SDK (compile, quorum keys, connect) now, beside
// the page's own code, instead of from the first component's effect after hydration.
if (typeof window !== 'undefined' && process.env.NODE_ENV !== 'test' && window.location.pathname.includes('/repo/')) {
  void import('@/lib/sdk')
    .then(({ evoSdkService, preloadContractIds }) => evoSdkService.initialize({ network: DEFAULT_NETWORK, contractIds: preloadContractIds(DEFAULT_NETWORK), timeoutMs: 15000 }))
    .catch(() => undefined)
}

/**
 * App-wide client providers. The theme follows the OS (`prefers-color-scheme`) until the user
 * picks one, which is kept (owner decision on L-66); `next-themes` toggles the `class` on <html>. {@link AuthProvider}
 * wraps the headless identity session so `useAuth()` works anywhere in the tree; the local
 * notifications poller runs once under it.
 */
export function Providers({ children }: { children: ReactNode }): JSX.Element {
  // The app is up: taps now reach the buttons' own handlers. A tap caught before this is acted
  // on by the component that owns its button, in its own mount effect (`consumePrehydrationIntent`);
  // this only ends the catching and keeps the intent, whichever of the two effects runs first.
  useEffect(() => {
    stopPrehydrationCatcher()
  }, [])
  // In-page `#fragment` links go through the router's history, so Back after one works (QW4-005).
  useEffect(() => installHashLinkHistory(), [])
  // A link to the page open while the address bar shows its short URL adds no entry (CJ-6).
  useEffect(() => installSamePageLinks(), [])
  return (
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      disableTransitionOnChange
    >
      <AuthProvider>
        {/* Once, app-wide: page navigations remount the header, never the poller. */}
        <InboxPoller />
        <OrgPoller />
        <UserSyncDriver />
        {children}
      </AuthProvider>
    </ThemeProvider>
  )
}
