'use client'

import { useEffect, useRef } from 'react'
import { invalidateRepoFeed, type RepoRef } from '@/lib/repo'
import { STALE_AFTER_HIDDEN_MS } from '@/lib/view/pull-changed'

/** Call `reread` each time the tab is shown again after {@link STALE_AFTER_HIDDEN_MS} in the background; returns the stop. */
export function onShownAgain(reread: () => void): () => void {
  let hiddenAt: number | null = document.visibilityState === 'hidden' ? Date.now() : null
  const onVisibility = (): void => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now()
      return
    }
    const away = hiddenAt === null ? 0 : Date.now() - hiddenAt
    hiddenAt = null
    if (away >= STALE_AFTER_HIDDEN_MS) reread()
  }
  document.addEventListener('visibilitychange', onVisibility)
  return () => document.removeEventListener('visibilitychange', onVisibility)
}

/** {@link onShownAgain} while the page is up and `enabled`. */
export function useStaleWhenShown(reread: () => void, enabled: boolean): void {
  useEffect(() => (enabled ? onShownAgain(reread) : undefined), [enabled, reread])
}

/**
 * The open counts in the repo's tabs, and its lists, read again once thread `key` on the page is
 * seen closed or reopened by someone else (this tab's own writes already do it).
 */
export function useCountsFollow(repo: RepoRef, key: string, open: boolean | null): void {
  const last = useRef<{ readonly key: string; readonly open: boolean } | null>(null)
  useEffect(() => {
    if (open === null) return
    const before = last.current
    last.current = { key, open }
    if (before !== null && before.key === key && before.open !== open) invalidateRepoFeed(repo)
  }, [repo, key, open])
}
