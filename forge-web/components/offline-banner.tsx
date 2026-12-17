'use client'

/**
 * Mid-session offline banner (mainnet QA carry-over): one calm line under the header whenever
 * `navigator.onLine` turns false so tabs do not silently stop responding when a connection drops.
 * Disappears automatically on the browser's `online` event.
 */

import { useSyncExternalStore } from 'react'
import { WifiOff } from 'lucide-react'

import { isOffline, subscribeOnlineStatus } from '@/lib/online'

export function OfflineBanner(): JSX.Element | null {
  const offline = useSyncExternalStore(subscribeOnlineStatus, isOffline, () => false)
  if (!offline) return null
  return (
    <div role="status" data-testid="offline-banner" className="border-b border-caution/40 bg-caution/10">
      <div className="mx-auto flex max-w-[1280px] items-center gap-2.5 px-4 py-2 text-dense sm:px-6">
        <WifiOff className="h-4 w-4 shrink-0 text-caution-700 dark:text-caution-400" aria-hidden />
        <p className="min-w-0 flex-1 text-anvil-800 dark:text-anvil-100">
          You&apos;re offline. Open pages stay readable; links you click open when you&apos;re back online. Saving needs a connection.
        </p>
      </div>
    </div>
  )
}
