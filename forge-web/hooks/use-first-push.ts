'use client'

/**
 * The empty repo page waits for its first push: a light read every {@link FIRST_PUSH_POLL_MS} while
 * the tab is visible, and as soon as it is shown again (the reader was in a terminal). When a push
 * is there, `onPushed` re-reads the page. It stops after {@link FIRST_PUSH_WAIT_MS}, and after
 * {@link MAX_RELOADS} re-reads that still found nothing to show (a ref update the resolver ignores).
 */

import { useEffect, useRef } from 'react'

import { useSdk } from '@/hooks/use-sdk'
import type { RepoRef } from '@/lib/repo'
import { hasAnyPush } from '@/lib/repo/first-push'

export const FIRST_PUSH_POLL_MS = 10_000
export const FIRST_PUSH_WAIT_MS = 60 * 60_000
export const MAX_RELOADS = 4

export function useFirstPush(repo: RepoRef, enabled: boolean, onPushed: () => void): void {
  const { sdk, ready } = useSdk()
  const latest = useRef({ repo, onPushed })
  latest.current = { repo, onPushed }

  useEffect(() => {
    if (!enabled || !ready || sdk === null) return
    const start = Date.now()
    let cancelled = false
    let inFlight = false
    let reloads = 0
    let last = start
    const run = async (): Promise<void> => {
      if (cancelled || inFlight || document.visibilityState !== 'visible') return
      if (reloads >= MAX_RELOADS || Date.now() - start > FIRST_PUSH_WAIT_MS) return
      inFlight = true
      last = Date.now()
      try {
        const pushed = await hasAnyPush(sdk, latest.current.repo)
        if (!cancelled && pushed) {
          reloads += 1
          latest.current.onPushed()
        }
      } catch {
        // A failed read is no news: the next one asks again.
      } finally {
        inFlight = false
      }
    }
    const onShown = (): void => {
      if (Date.now() - last >= FIRST_PUSH_POLL_MS / 2) void run()
    }
    const timer = setInterval(() => void run(), FIRST_PUSH_POLL_MS)
    document.addEventListener('visibilitychange', onShown)
    return () => {
      cancelled = true
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onShown)
    }
  }, [sdk, ready, enabled, repo.repoId])
}
