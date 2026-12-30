'use client'

import { useCallback, useEffect, useState } from 'react'
import { useAsync } from '@/hooks/use-async'
import { checkInbox } from '@/hooks/use-inbox'
import { useSdk } from '@/hooks/use-sdk'
import type { DiscoveredRepo } from '@/lib/view'
import { loadInviteMarks, markInviteHandled, readPendingInvites, type PendingInviteRow } from '@/lib/view/home-invites'

/**
 * The invitees who accepted an invitation to one of `me`'s recent repos and are not members yet
 * (`lib/view/home-invites.ts`), read once `owned` is known, and again when the tab is shown (the
 * reads are cached, so that costs nothing for a few minutes). `dismiss` hides a row for good in
 * this browser.
 */
export function usePendingInvites(me: string, owned: readonly DiscoveredRepo[] | null, enabled: boolean): { readonly rows: readonly PendingInviteRow[]; readonly dismiss: (row: PendingInviteRow) => void } {
  const { sdk, ready, network } = useSdk()
  const ownedKey = owned?.map((r) => r.key).join(',') ?? ''
  const state = useAsync(
    async () => readPendingInvites(sdk!, network, me, owned ?? [], await loadInviteMarks(network, me)),
    [me, network, ready, ownedKey],
    { enabled: enabled && ready && sdk !== null && owned !== null && owned.length > 0 },
  )
  const { reload } = state
  useEffect(() => {
    if (!enabled) return
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') reload()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [enabled, reload])
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const dismiss = useCallback(
    (row: PendingInviteRow) => {
      setHidden((h) => new Set(h).add(`${row.repo.key}:${row.identity}`))
      // Never before the consent itself, whatever this browser's clock says (it is compared with chain time).
      void markInviteHandled(network, me, row.repo.key, row.identity, Math.max(Date.now(), row.at)).then(checkInbox)
    },
    [network, me],
  )
  const rows = (enabled ? state.data ?? [] : []).filter((r) => !hidden.has(`${r.repo.key}:${r.identity}`))
  return { rows, dismiss }
}
