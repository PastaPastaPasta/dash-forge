import { useEffect, useSyncExternalStore } from 'react'
import { autoReload, isLoadFailure } from '@/lib/auto-reload'
import { isOffline, subscribeOnlineStatus } from '@/lib/online'
import { isUnreachableError } from '@/lib/sdk/unreachable'
import { scheduleReconnect } from '@/lib/view/reconnect'

export function usePageError(error: Error) {
  const offline = useSyncExternalStore(subscribeOnlineStatus, isOffline, () => false)
  const chunk = isLoadFailure(error)
  useEffect(() => {
    if (chunk || isOffline()) return scheduleReconnect(autoReload)
  }, [error, chunk])

  if (offline) return { offline, reload: true, title: "You're offline", body: "This page reloads when you're back online." }
  if (chunk) return { offline, reload: true, title: "Couldn't load this page", body: 'A newer version of Forge may be out. Reload to get it.' }
  if (isUnreachableError(error)) return { offline, reload: true, title: "Couldn't load page data", body: 'Try again in a moment.' }
  return { offline, reload: false, title: 'Something went wrong', body: "This page couldn't finish loading." }
}
