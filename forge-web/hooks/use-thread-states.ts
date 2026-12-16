'use client'

import { useEffect, useMemo, useState } from 'react'
import { NETWORKS } from '@/lib/constants'
import { useSdk } from '@/hooks/use-sdk'
import type { InboxThread, Subscriptions } from '@/lib/view/inbox'
import { readRowStates, stateWants, type RowState } from '@/lib/view/thread-state'

/** How long a read state stands with nothing new in its thread. */
const STATE_TTL_MS = 5 * 60_000

interface Known {
  readonly state: RowState
  /** The thread's newest item when it was read: a newer one (a merge, a reopen) reads it again. */
  readonly newest: number
  readonly readAt: number
}

/** By `network:threadKey`, for the tab's life: the home and the inbox share it. */
const known = new Map<string, Known>()

/**
 * The current state of each issue and PR thread in `threads`, by thread key: what is known at
 * once, the rest as its repo's read lands. A thread not read (yet, or a failed read) is absent:
 * its row keeps the plain icon.
 */
export function useThreadStates(threads: readonly InboxThread[], subs: Subscriptions | null): ReadonlyMap<string, RowState> {
  const { sdk, ready, network } = useSdk()
  const [version, setVersion] = useState(0)
  const newestOf = (t: InboxThread): number => t.items[0]?.at ?? 0
  const signature = threads.map((t) => `${t.key}@${newestOf(t)}`).join(',')

  useEffect(() => {
    const forge = NETWORKS[network].v2
    if (!ready || sdk === null || forge === null) return
    let cancelled = false
    const now = Date.now()
    const newest = new Map(threads.map((t) => [t.key, newestOf(t)]))
    const fresh = (key: string): boolean => {
      const k = known.get(`${network}:${key}`)
      return k !== undefined && k.newest >= (newest.get(key) ?? 0) && now - k.readAt < STATE_TTL_MS
    }
    const repos = stateWants(threads, subs, fresh)
    for (const r of repos) {
      readRowStates(sdk, forge, r)
        .then((states) => {
          for (const [key, state] of states) known.set(`${network}:${key}`, { state, newest: newest.get(key) ?? 0, readAt: now })
          if (!cancelled && states.size > 0) setVersion((v) => v + 1)
        })
        .catch(() => {})
    }
    return () => {
      cancelled = true
    }
    // `signature` stands for `threads` (a new item, or another thread); subs only add ids.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, subs, sdk, ready, network])

  return useMemo(() => {
    const out = new Map<string, RowState>()
    for (const t of threads) {
      const k = known.get(`${network}:${t.key}`)
      if (k !== undefined) out.set(t.key, k.state)
    }
    return out
    // `version` marks a read landing in the module cache.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threads, network, version])
}
