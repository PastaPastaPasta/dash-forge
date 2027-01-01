/**
 * The reads a page is waiting for, so work nobody is waiting for can start after them.
 *
 * On a phone connection everything shares one thin pipe: the rest of the SDK, every other branch or
 * a button's own check took seconds from the list or file the page was opened for. `useAsync` counts
 * its reads here; {@link pageReadsDone} tells when none is left.
 */

/**
 * `content`: what a page shows. `repo`: the repo the page is of, which may itself wait for the
 * content ({@link pageReadsDone} `content`). `none`: nobody waits for it.
 */
export type ReadWeight = 'content' | 'repo' | 'none'

/** A page starts its next read a render after the last one: nothing for this long is done. */
const SETTLED_MS = 300

const going = { content: 0, repo: 0 }
const listeners = new Set<() => void>()

/** A read of a page began; call the answer once it ended. */
export function noteRead(weight: ReadWeight): () => void {
  if (weight === 'none') return () => undefined
  going[weight] += 1
  for (const l of [...listeners]) l()
  let ended = false
  return () => {
    if (ended) return
    ended = true
    going[weight] -= 1
    for (const l of [...listeners]) l()
  }
}

/** Whether a page read is going (`of: 'content'`: the repo's own does not count). */
export function pageReading(of: 'all' | 'content' = 'all'): boolean {
  return going.content + (of === 'all' ? going.repo : 0) > 0
}

/**
 * Resolves once no page read is going (`of: 'content'`: the repo's own may be), or after `maxMs`.
 * An aborted `signal` ends the wait too.
 */
export function pageReadsDone({ of = 'all', maxMs, signal }: { readonly of?: 'all' | 'content'; readonly maxMs: number; readonly signal?: AbortSignal }): Promise<void> {
  if (signal?.aborted === true) return Promise.resolve()
  return new Promise((resolve) => {
    let settle: ReturnType<typeof setTimeout> | undefined
    const finish = (): void => {
      clearTimeout(settle)
      clearTimeout(latest)
      listeners.delete(check)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const check = (): void => {
      clearTimeout(settle)
      if (!pageReading(of)) settle = setTimeout(finish, SETTLED_MS)
    }
    const latest = setTimeout(finish, maxMs)
    listeners.add(check)
    signal?.addEventListener('abort', finish, { once: true })
    check()
  })
}

/** Test hook: forget every read. */
export function resetPageReads(): void {
  going.content = 0
  going.repo = 0
}
