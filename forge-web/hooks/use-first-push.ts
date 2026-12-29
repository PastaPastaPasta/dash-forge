'use client'

/**
 * The empty repo page waits for its first push: a light read every {@link FIRST_PUSH_POLL_MS} while
 * the tab is visible, and as soon as it is shown again (the reader was in a terminal). When a push
 * is there, `onPushed` re-reads the page; a re-read it says failed (`false`) is not counted, and is
 * tried again at the next look. It pauses after {@link FIRST_PUSH_WAIT_MS} in view, and
 * showing the tab again starts it over. It ends after {@link MAX_RELOADS} re-reads that still found
 * nothing to show (a ref update this page cannot list). The count and the rest between re-reads are
 * kept per repo for the tab, because a private repo's re-read unmounts the page.
 *
 * Returns whether it is still waiting, so the page says so only while it is true.
 */

import { useEffect, useRef, useState } from 'react'

import { useSdk } from '@/hooks/use-sdk'
import type { RepoRef } from '@/lib/repo'
import { hasAnyPush } from '@/lib/repo/first-push'

export const FIRST_PUSH_POLL_MS = 10_000
export const FIRST_PUSH_WAIT_MS = 60 * 60_000
/** After a re-read starts, the next look waits this long: a slow re-read is not restarted. */
export const RELOAD_REST_MS = 45_000
export const MAX_RELOADS = 4

/** Per repo: re-reads spent, and when the next look may be. */
const reloadsOf = new Map<string, { readonly count: number; readonly nextAt: number }>()

export function useFirstPush(repo: RepoRef, enabled: boolean, onPushed: () => void | Promise<boolean>): boolean {
  const { sdk, ready } = useSdk()
  const { repoId } = repo
  const [paused, setPaused] = useState(false)
  const latest = useRef({ repo, onPushed })
  latest.current = { repo, onPushed }

  useEffect(() => {
    if (!enabled || !ready || sdk === null) return
    let since = Date.now()
    let next = Math.max(since + FIRST_PUSH_POLL_MS / 2, reloadsOf.get(repoId)?.nextAt ?? 0)
    let cancelled = false
    let inFlight = false
    const spent = (): boolean => (reloadsOf.get(repoId)?.count ?? 0) >= MAX_RELOADS
    setPaused(spent())
    const run = async (): Promise<void> => {
      const now = Date.now()
      if (cancelled || inFlight || document.visibilityState !== 'visible' || now < next || spent()) return
      if (now - since > FIRST_PUSH_WAIT_MS) {
        setPaused(true)
        return
      }
      inFlight = true
      // Half an interval: a tick that fires a little early is not skipped.
      next = now + FIRST_PUSH_POLL_MS / 2
      try {
        const pushed = await hasAnyPush(sdk, latest.current.repo)
        if (!cancelled && pushed) {
          const count = reloadsOf.get(repoId)?.count ?? 0
          next = Date.now() + RELOAD_REST_MS
          reloadsOf.set(repoId, { count: count + 1, nextAt: next })
          if (spent()) setPaused(true)
          if ((await latest.current.onPushed()) === false) {
            next = Date.now() + FIRST_PUSH_POLL_MS / 2
            reloadsOf.set(repoId, { count, nextAt: next })
            if (!cancelled) setPaused(false)
          }
        }
      } catch {
        // A failed read is no news: the next one asks again.
      } finally {
        inFlight = false
      }
    }
    const onShown = (): void => {
      if (document.visibilityState !== 'visible' || spent()) return
      since = Date.now()
      setPaused(false)
      void run()
    }
    const timer = setInterval(() => void run(), FIRST_PUSH_POLL_MS)
    document.addEventListener('visibilitychange', onShown)
    return () => {
      cancelled = true
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onShown)
    }
  }, [sdk, ready, enabled, repoId])

  return enabled && !paused
}
