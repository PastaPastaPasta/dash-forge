'use client'

/**
 * A discovery list's last-seen cards (`lib/view/seen-repos.ts`): painted at once on a repeat visit
 * while the list is read again, under a note that says they are not yet re-checked.
 */

import { useEffect, useRef, useState } from 'react'
import { useSlow } from '@/components/ui/states'
import { ACTIVE_NETWORK, DEFAULT_NETWORK } from '@/lib/constants'
import type { DiscoveredRepo } from '@/lib/view/discovery'
import { cachedDpnsName } from '@/lib/view/dpns'
import { timeAgo } from '@/lib/view/format'
import { keepSeenRepos, readSeenRepos, type SeenList, type SeenRepos } from '@/lib/view/seen-repos'

/** The cards `list` last showed here, or null. Read after hydration: the static page is built without them. */
export function useSeenRepos(list: SeenList): SeenRepos | null {
  const [seen, setSeen] = useState<SeenRepos | null>(null)
  useEffect(() => setSeen(readSeenRepos(ACTIVE_NETWORK.key, list, Date.now())), [list])
  return seen
}

/** Keep `fresh`, the cards `list` shows once its read has settled (null until then), for the next visit. */
export function useKeepSeenRepos(list: SeenList, fresh: readonly DiscoveredRepo[] | null): void {
  const latest = useRef(fresh)
  latest.current = fresh
  // The caller derives the array on every render: keep it again only when a card changed.
  const shown = fresh === null ? null : fresh.map((r) => [r.key, r.pushedAt, r.stars, r.issues].join(':')).join()
  useEffect(() => {
    if (shown === null || latest.current === null) return
    keepSeenRepos(ACTIVE_NETWORK.key, list, latest.current, (id) => cachedDpnsName(DEFAULT_NETWORK, id) ?? undefined, Date.now())
  }, [list, shown])
}

/** The note beside the list's title while its last-seen cards show. `checking`: a read is running. */
export function SeenNote({ at, checking }: { at: number; checking: boolean }): JSX.Element {
  const slow = useSlow(String(checking))
  return (
    <span role="status" className="text-dense text-anvil-500 dark:text-anvil-400" data-testid="seen-repos-note">
      Last seen {timeAgo(at)}
      {checking ? (slow ? ' · still checking…' : ' · checking…') : ''}
    </span>
  )
}
