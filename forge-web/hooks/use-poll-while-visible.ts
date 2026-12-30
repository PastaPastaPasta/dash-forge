'use client'

import { useEffect, useRef } from 'react'

/** How soon a page waiting on someone else reads again. */
export const POLL_FIRST_MS = 10_000
/** The longest wait between those reads once nothing new has turned up for a while. */
export const POLL_MAX_MS = 60_000

/**
 * Run `read` again while `active` and the page is visible: after {@link POLL_FIRST_MS}, then
 * doubling up to {@link POLL_MAX_MS} while nothing new turns up. A new `found`, or the page shown
 * again (which reads at once), starts over.
 */
export function usePollWhileVisible(active: boolean, read: () => void, found: unknown): void {
  const readRef = useRef(read)
  readRef.current = read
  useEffect(() => {
    if (!active) return
    let delay = POLL_FIRST_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = (): void => {
      timer = setTimeout(() => {
        if (document.visibilityState === 'visible') readRef.current()
        delay = Math.min(delay * 2, POLL_MAX_MS)
        schedule()
      }, delay)
    }
    const onVisibility = (): void => {
      if (document.visibilityState !== 'visible') return
      clearTimeout(timer)
      delay = POLL_FIRST_MS
      readRef.current()
      schedule()
    }
    schedule()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [active, found])
}
