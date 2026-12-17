'use client'

import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { NETWORKS } from '@/lib/constants'
import { useSdk } from '@/hooks/use-sdk'
import { onRepoInvalidated } from '@/lib/repo/issues'
import type { InboxThread, Subscriptions } from '@/lib/view/inbox'
import { RowStateCache, readRowStates, stateWants, type RowState } from '@/lib/view/thread-state'

/** For the tab's life: the home and the inbox share it. */
const cache = new RowStateCache()
let generation = 0
const listeners = new Set<() => void>()
const bump = (): void => {
  generation++
  for (const l of listeners) l()
}
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

// My own close, merge or reopen is no inbox item: a write to the repo reads its rows again.
onRepoInvalidated((repo) => {
  if (cache.dropRepo(repo.repoId, Date.now())) bump()
})

/**
 * The current state of each issue and PR thread in `threads`, by thread key: what is known at
 * once, the rest as its repo's read lands. A thread not read (yet, or unreadable) is absent: its
 * row keeps the plain icon.
 */
export function useThreadStates(threads: readonly InboxThread[], subs: Subscriptions | null): ReadonlyMap<string, RowState> {
  return useThreadStatesRead(threads, subs).states
}

/** {@link useThreadStates}, and the keys whose read came back since their newest item (`read`, with a state or none). */
export function useThreadStatesRead(
  threads: readonly InboxThread[],
  subs: Subscriptions | null,
): { readonly states: ReadonlyMap<string, RowState>; readonly read: ReadonlySet<string> } {
  const { sdk, ready, network } = useSdk()
  const gen = useSyncExternalStore(subscribe, () => generation, () => 0)
  const newestOf = (t: InboxThread): number => t.items[0]?.at ?? 0
  const signature = threads.map((t) => `${t.key}@${newestOf(t)}`).join(',')
  // Subscriptions only name thread ids: a new object with the same threads reads nothing again.
  const subsKey = subs?.threads.map((t) => t.id).join(',') ?? ''

  useEffect(() => {
    const forge = NETWORKS[network].v2
    if (!ready || sdk === null || forge === null) return
    const now = Date.now()
    const newest = new Map(threads.map((t) => [t.key, newestOf(t)]))
    const ck = (key: string): string => `${network}:${key}`
    for (const r of stateWants(threads, subs, (key) => !cache.wants(ck(key), newest.get(key) ?? 0, now))) {
      const keys = r.wants.map((w) => w.key)
      cache.begin(keys.map(ck))
      readRowStates(sdk, forge, r)
        .then(
          (states) => {
            for (const k of keys) cache.settle(ck(k), r.repo.id, newest.get(k) ?? 0, now, states.get(k) ?? null)
          },
          () => {
            for (const k of keys) cache.settle(ck(k), r.repo.id, newest.get(k) ?? 0, now, null)
          },
        )
        .finally(bump)
    }
    // The earliest state to read again (a failed read, one just after a write, an expiry): one
    // timer, so it is re-read without waiting for another render.
    const next = cache.nextExpiry(threads.map((t) => ck(t.key)))
    if (next === null) return
    const timer = setTimeout(bump, Math.max(0, next - now) + 1)
    return () => clearTimeout(timer)
    // `signature` and `subsKey` stand for `threads` and `subs`; `gen` re-reads what a write dropped.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, subsKey, sdk, ready, network, gen])

  return useMemo(() => {
    const states = new Map<string, RowState>()
    const read = new Set<string>()
    for (const t of threads) {
      const ck = `${network}:${t.key}`
      if (cache.covers(ck, newestOf(t))) read.add(t.key)
      const s = cache.get(ck)
      if (s !== undefined) states.set(t.key, s)
    }
    return { states, read }
    // `gen` marks a read landing in the module cache.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, network, gen])
}
