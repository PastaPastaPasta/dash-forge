'use client'

import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { useAuth } from '@/contexts/auth-context'
import { useSdk } from '@/hooks/use-sdk'
import { encryptionOps } from '@/lib/auth/encryption-key'
import { NETWORKS } from '@/lib/constants'
import { DOC, contractOf } from '@/lib/repo'
import { loadPrivateSessionCached, onPrivateSessionsClosed, privateSessionGeneration, sessionUnwrapper } from '@/lib/repo/private-session'
import { threadKeyOf, type InboxThread } from '@/lib/view/inbox'
import { privateRepoRef, readPrivateTitles, titleWants, withTitles } from '@/lib/view/private-titles'

/** How long a thread whose title did not open waits before it is tried again. */
const RETRY_MS = 60_000

/** For the tab's life, or until it locks: decrypted titles are never stored. */
const titles = new Map<string, string>()
const triedAt = new Map<string, number>()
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

onPrivateSessionsClosed(() => {
  titles.clear()
  triedAt.clear()
  bump()
})

/** `threads` naming private issues and PRs by their real titles, once read; only in a tab that is unlocked. */
export function usePrivateTitles(threads: readonly InboxThread[]): readonly InboxThread[] {
  const { identity, unlockScope } = useAuth()
  const { sdk, ready, network } = useSdk()
  const gen = useSyncExternalStore(subscribe, () => generation, () => 0)
  const open = identity !== null && unlockScope === 'full'
  const prefix = `${network}:${identity ?? ''}:`

  useEffect(() => {
    const forge = NETWORKS[network].v2
    if (!open || identity === null || !ready || sdk === null || forge === null) return
    const now = Date.now()
    const newest = new Map(threads.map((t) => [t.key, t.items[0]?.at ?? 0]))
    // One known is read again after newer activity: it may have been renamed.
    const wants = titleWants(threads, (key) => {
      const tried = triedAt.get(prefix + key) ?? -Infinity
      return now - tried < RETRY_MS || (titles.has(prefix + key) && tried >= (newest.get(key) ?? 0))
    })
    for (const want of wants) {
      const keys = [...want.issues.map((n) => ['issue', n] as const), ...want.pulls.map((n) => ['pull', n] as const)]
      for (const [kind, n] of keys) triedAt.set(prefix + threadKeyOf(want.repo.id, kind, n), now)
      const started = privateSessionGeneration()
      const ref = privateRepoRef(forge, want.repo)
      void (async () => {
        const ops = await encryptionOps(sdk, network, identity, contractOf(forge, DOC.repoKey))
        if (ops === null) return
        const session = await loadPrivateSessionCached(sdk, ref, network, identity, sessionUnwrapper(ops))
        const read = await readPrivateTitles(sdk, ref, session, want)
        // Locked meanwhile: nothing decrypted is kept.
        if (started !== privateSessionGeneration()) return
        for (const [kind, n] of keys) {
          const title = read.get(`${kind}:${n}`)
          if (title !== undefined) titles.set(prefix + threadKeyOf(want.repo.id, kind, n), title)
        }
        bump()
      })().catch(() => undefined)
    }
  }, [threads, open, identity, sdk, ready, network, prefix, gen])

  return useMemo(() => {
    if (!open || titles.size === 0) return threads
    return withTitles(threads, new Map(threads.flatMap((t) => (titles.has(prefix + t.key) ? [[t.key, titles.get(prefix + t.key)!] as const] : []))))
    // `gen` marks a read landing in, or a lock clearing, the module cache.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threads, open, prefix, gen])
}
