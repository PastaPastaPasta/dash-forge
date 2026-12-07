import { describe, expect, it, vi } from 'vitest'

import { consumePrehydrationIntent, INTENT_TTL_MS, PREHYDRATION_KEY, prehydrationScript, stopPrehydrationCatcher, takeKuboPair } from './prehydration'

/**
 * A window holding the inline script's state, with the script's own `stop` (the script itself
 * runs in the browser specs): it stops catching and clears the busy look, keeping the intent.
 */
function win(intent: string | null, at: number): { w: Window; stops: () => number } {
  // Run the real inline script against a minimal window and document to get its `stop`.
  const noop = { addEventListener: () => undefined, removeEventListener: () => undefined }
  const w: Record<string, unknown> = { ...noop }
  new Function('window', 'document', 'setTimeout', 'clearTimeout', 'location', prehydrationScript())(w, noop, () => 0, () => undefined, { hash: '' })
  const state = w[PREHYDRATION_KEY] as { intent: string | null; at: number; stop: () => void }
  state.intent = intent
  state.at = at
  let stops = 0
  const stop = state.stop
  state.stop = () => {
    stops += 1
    stop()
  }
  return { w: w as unknown as Window, stops: () => stops }
}

describe('a tap caught before hydration', () => {
  it('is acted on once, whichever of the two mount effects runs first', () => {
    // Providers first (it only stops the catcher), then the header.
    const a = win('sign-in', 1_000)
    stopPrehydrationCatcher(a.w as never)
    expect(consumePrehydrationIntent('sign-in', a.w as never, 2_000)).toBe(true)
    expect(consumePrehydrationIntent('sign-in', a.w as never, 2_000)).toBe(false)
    // The header first, then Providers.
    const b = win('sign-in', 1_000)
    expect(consumePrehydrationIntent('sign-in', b.w as never, 2_000)).toBe(true)
    stopPrehydrationCatcher(b.w as never)
    expect(consumePrehydrationIntent('sign-in', b.w as never, 2_000)).toBe(false)
    expect(a.stops()).toBeGreaterThan(0)
  })

  it('is ignored when stale, and a different or missing intent opens nothing', () => {
    expect(consumePrehydrationIntent('sign-in', win('sign-in', 0).w as never, INTENT_TTL_MS + 1)).toBe(false)
    expect(consumePrehydrationIntent('sign-in', win('other', 0).w as never, 1)).toBe(false)
    expect(consumePrehydrationIntent('sign-in', win(null, 0).w as never, 1)).toBe(false)
    expect(consumePrehydrationIntent('sign-in', {} as never, 1)).toBe(false)
  })
})

describe('what stops the catcher early', () => {
  /** The real inline script on a fake window: its error listener, and a count of its stops. */
  function withErrors(): { fire: (src: string, tag?: string) => void; stopped: () => boolean } {
    const listeners: Record<string, (e: unknown) => void> = {}
    const w: Record<string, unknown> = {
      addEventListener: (type: string, fn: (e: unknown) => void) => void (listeners[type] = fn),
      removeEventListener: (type: string) => void delete listeners[type],
    }
    const doc = { addEventListener: () => undefined, removeEventListener: () => undefined, querySelectorAll: () => [] }
    const location = { origin: 'https://forge.example', hash: '' }
    new Function('window', 'document', 'setTimeout', 'clearTimeout', 'location', prehydrationScript())(w, doc, () => 0, () => undefined, location)
    return {
      fire: (src, tag = 'SCRIPT') => listeners['error']?.({ target: { tagName: tag, src } }),
      stopped: () => listeners['error'] === undefined,
    }
  }

  it("the host's own injected script being refused does not stop it (seen on forge.dashhq.org)", () => {
    const c = withErrors()
    c.fire('https://static.cloudflareinsights.com/beacon.min.js/v1')
    c.fire('https://forge.example/cdn-cgi/other.js')
    c.fire('https://forge.example/_next/image.png', 'IMG')
    expect(c.stopped()).toBe(false)
  })

  it("one of the app's own scripts failing does", () => {
    const c = withErrors()
    c.fire('https://forge.example/_next/static/chunks/main-app.js')
    expect(c.stopped()).toBe(true)
  })

  it('so does one of its scripts under an IPFS path gateway prefix, but not a same-named one elsewhere', () => {
    const c = withErrors()
    c.fire('https://elsewhere.example/ipfs/bafy/_next/static/chunks/main-app.js')
    expect(c.stopped()).toBe(false)
    c.fire('https://forge.example/ipfs/bafy/_next/static/chunks/main-app.js')
    expect(c.stopped()).toBe(true)
  })
})

describe('pairing nonce capture before hydration', () => {
  it('strips the fragment immediately, keeps it non-enumerable, and consumes it once', async () => {
    const { consumeKuboPair } = await import('./prehydration')
    const noop = { addEventListener: () => undefined, removeEventListener: () => undefined }
    const w = { ...noop }
    const location = { hash: '#kubo=5001.7KQ2-M9XD-PF4C', pathname: '/settings/storage/', search: '?x=1' }
    const calls: unknown[][] = []
    const history = { replaceState: (...args: unknown[]) => { calls.push(args); location.hash = '' } }
    new Function('window', 'document', 'setTimeout', 'clearTimeout', 'location', 'history', prehydrationScript())(w, noop, () => 0, () => undefined, location, history)
    expect(calls).toEqual([[null, '', '/settings/storage/?x=1']])
    expect(location.hash).toBe('')
    expect(Object.keys(w)).not.toContain('__forgeKuboPair')
    expect(consumeKuboPair(w as unknown as Window)).toBe('#kubo=5001.7KQ2-M9XD-PF4C')
    expect(consumeKuboPair(w as unknown as Window)).toBeNull()
  })
})


it.each([
  ['/settings/storage', '', true],
  ['/settings/storage/', '', true],
  ['/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/settings/storage', '', true],
  ['/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/settings/storage/', '', true],
  ['/ipns/forge.example/settings/storage/', '', true],
  ['/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/other/settings/storage/', '', false],
  ['/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/settings/storage/extra', '', false],
  ['/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/settings/storage/', '/forge', false],
  ['/forge/settings/storage/', '/forge', true],
  ['/forge/settings/storage', '/forge', true],
  ['/settings/storage', '/forge', false],
  ['/repo/', '', false],
  ['/other/settings/storage/', '', false],
  ['/settings/storage/extra', '', false],
])('captures a pairing fragment only on the configured storage route %s (%s)', async (pathname, base, captured) => {
  const { consumeKuboPair } = await import('./prehydration')
  const noop = { addEventListener: () => undefined, removeEventListener: () => undefined }
  const w = { ...noop }
  const location = { hash: '#kubo=5001.7KQ2-M9XD-PF4C', pathname, search: '' }
  const replaceState = vi.fn()
  new Function('window', 'document', 'setTimeout', 'clearTimeout', 'location', 'history', prehydrationScript(base))(w, noop, () => 0, () => undefined, location, { replaceState })
  expect(replaceState).toHaveBeenCalledTimes(captured ? 1 : 0)
  expect(consumeKuboPair(w as unknown as Window) !== null).toBe(captured)
})

describe('pairing links after hydration', () => {
  it.each([
    ['/settings/storage', '', true],
    ['/settings/storage/', '', true],
    ['/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/settings/storage', '', true],
    ['/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/settings/storage/', '', true],
    ['/ipns/forge.example/settings/storage/', '', true],
    ['/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/other/settings/storage/', '', false],
    ['/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/settings/storage/', '/forge', false],
    ['/forge/settings/storage/', '/forge', true],
    ['/forge/settings/storage', '/forge', true],
    ['/settings/storage/', '/forge', false],
    ['/repo/', '', false],
    ['/other/settings/storage/', '', false],
    ['/settings/storage/extra', '', false],
  ])('captures only the storage route %s (%s)', (pathname, basePath, captured) => {
    const hash = '#kubo=5002.7KQ2-M9XD-PF4C'
    const location = { pathname, search: '?keep=1', hash }
    const state = { __NA: true, tree: 'router-tree' }
    const replaceState = vi.fn(() => { location.hash = '' })
    const w = { location, history: { state, replaceState } } as unknown as Window
    expect(takeKuboPair(w, basePath)).toBe(captured ? hash : null)
    expect(location.hash).toBe(captured ? '' : hash)
    if (captured) expect(replaceState).toHaveBeenCalledWith(state, '', `${pathname}?keep=1`)
    else expect(replaceState).not.toHaveBeenCalled()
    expect(takeKuboPair(w, basePath)).toBeNull()
  })
  it('prefers a fresh URL, consumes a stale stash once, and leaves other hashes alone', () => {
    const location = { pathname: '/settings/storage/', search: '', hash: '#kubo=5002.7KQ2-M9XD-PF4C' }
    const w = { location, history: { state: null, replaceState: vi.fn(() => { location.hash = '' }) }, __forgeKuboPair: '#kubo=5001.7KQ2-M9XD-PF4C' }
    expect(takeKuboPair(w as unknown as Window)).toBe('#kubo=5002.7KQ2-M9XD-PF4C')
    expect(w).not.toHaveProperty('__forgeKuboPair')
    expect(takeKuboPair(w as unknown as Window)).toBeNull()
    location.hash = '#help'
    expect(takeKuboPair(w as unknown as Window)).toBeNull()
    expect(location.hash).toBe('#help')
    expect(w.history.replaceState).toHaveBeenCalledOnce()
  })
})
