import { afterEach, describe, expect, it, vi } from 'vitest'

import { consumePrehydrationIntent, INTENT_TTL_MS, PREHYDRATION_KEY, prehydrationScript, RELOAD_AFTER_MS, STOP_AFTER_MS, stopPrehydrationCatcher, takeKuboPair } from './prehydration'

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
    const docListeners: Record<string, unknown> = {}
    const doc = {
      addEventListener: (type: string, fn: unknown) => void (docListeners[type] = fn),
      removeEventListener: (type: string) => void delete docListeners[type],
      querySelectorAll: () => [],
    }
    const location = { origin: 'https://forge.example', hash: '' }
    new Function('window', 'document', 'setTimeout', 'clearTimeout', 'location', prehydrationScript())(w, doc, () => 0, () => undefined, location)
    return {
      fire: (src, tag = 'SCRIPT') => listeners['error']?.({ target: { tagName: tag, src } }),
      // The tap catcher stopped (the load error itself is still watched, for the reload).
      stopped: () => docListeners['click'] === undefined,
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

// Wave 15: one 503 on one of the page's own scripts (seen live on forge.dashhq.org) left the static
// "Reading from Platform…" page up forever: React never started, so nothing could retry.
describe('one of the app’s own scripts failing before the app is up', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })
  const OWN = 'https://forge.example/_next/static/chunks/7202-918ece5f09cfc949.js'
  /** The real inline script on a fake window with storage, timers and a body. */
  function page(reloads: number[] = [], opts: { noBody?: boolean; hash?: string } = {}) {
    const docListeners: Record<string, () => void> = {}
    const listeners: Record<string, (e: unknown) => void> = {}
    const store = new Map<string, string>([['forge.autoReloads', JSON.stringify(reloads)]])
    const timers: { at: number; fn: () => void }[] = []
    let now = 0
    const body: { children: unknown[]; appendChild: (c: unknown) => void } = { children: [], appendChild: (c) => void body.children.push(c) }
    const el = (tag: string) => {
      const node: Record<string, unknown> = { tag, children: [] as unknown[], attrs: {} as Record<string, string>, text: '' }
      node.setAttribute = (k: string, v: string) => void ((node.attrs as Record<string, string>)[k] = v)
      node.appendChild = (c: unknown) => void (node.children as unknown[]).push(c)
      node.addEventListener = (_t: string, fn: () => void) => void (node.onclick = fn)
      return node
    }
    const doc: Record<string, unknown> = {
      body: opts.noBody ? null : body,
      addEventListener: (type: string, fn: () => void) => void (docListeners[type] = fn),
      removeEventListener: () => undefined,
      getElementById: (id: string) => body.children.find((c) => (c as { id?: string }).id === id) ?? null,
      createElement: el,
      createTextNode: (text: string) => ({ text }),
    }
    body.children = []
    ;(body as unknown as { removeChild: (c: unknown) => void }).removeChild = (c) => void body.children.splice(body.children.indexOf(c), 1)
    const realAppend = body.appendChild
    body.appendChild = (c) => {
      ;(c as { parentNode?: unknown }).parentNode = body
      realAppend(c)
    }
    const navigator = { onLine: true }
    const w: Record<string, unknown> = {
      navigator,
      addEventListener: (type: string, fn: (e: unknown) => void) => void (listeners[type] = fn),
      removeEventListener: (type: string) => void delete listeners[type],
      sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
    }
    const reload = vi.fn()
    const location = { origin: 'https://forge.example', pathname: '/settings/storage/', search: '', hash: opts.hash ?? '', reload }
    const history = { replaceState: (_s: unknown, _t: string, url: string) => void (location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : '') }
    const setT = (fn: () => void, ms: number) => timers.push({ at: now + ms, fn }) - 1
    const clearT = (id: number) => {
      if (timers[id]) timers[id] = { at: Infinity, fn: () => undefined }
    }
    vi.spyOn(Date, 'now').mockImplementation(() => 1_000_000 + now)
    new Function('window', 'document', 'setTimeout', 'clearTimeout', 'location', 'history', prehydrationScript())(w, doc, setT, clearT, location, history)
    return {
      reload,
      location,
      w,
      domReady: () => {
        doc.body = body
        docListeners['DOMContentLoaded']?.()
      },
      body,
      store,
      fire: (src: string) => listeners['error']?.({ target: { tagName: 'SCRIPT', src } }),
      goOffline: () => void (navigator.onLine = false),
      goOnline: () => {
        navigator.onLine = true
        listeners['online']?.({})
      },
      advance(ms: number) {
        now += ms
        for (const t of timers) if (t.at <= now) {
          const fn = t.fn
          t.at = Infinity
          fn()
        }
      },
      appUp: () => (w[PREHYDRATION_KEY] as { stop: () => void }).stop(),
    }
  }

  it('reloads the page, counting the reload in the error boundaries’ budget', () => {
    const p = page()
    p.fire(OWN)
    p.advance(RELOAD_AFTER_MS - 1)
    expect(p.reload).not.toHaveBeenCalled()
    p.advance(1)
    expect(p.reload).toHaveBeenCalledTimes(1)
    expect(JSON.parse(p.store.get('forge.autoReloads') ?? '[]')).toHaveLength(1)
  })

  it('still reloads for a script that fails after STOP_AFTER_MS, while the app is not up', () => {
    const p = page()
    p.advance(STOP_AFTER_MS + 30_000)
    p.fire(OWN)
    p.advance(RELOAD_AFTER_MS)
    expect(p.reload).toHaveBeenCalledTimes(1)
  })

  it('once the budget is spent, says the page did not finish loading, with a Reload button', () => {
    const p = page([1_000_000 - 60_000, 1_000_000 - 30_000])
    p.fire(OWN)
    p.advance(RELOAD_AFTER_MS)
    expect(p.reload).not.toHaveBeenCalled()
    const notice = p.body.children[0] as { attrs: Record<string, string>; children: { text?: string; textContent?: string; onclick?: () => void }[] }
    expect(notice.attrs.role).toBe('status')
    expect(notice.children[0]?.text).toMatch(/didn.t finish loading/)
    expect(notice.children[1]?.textContent).toBe('Reload')
    notice.children[1]?.onclick?.()
    expect(p.reload).toHaveBeenCalledTimes(1)
    // The app came up after all: the notice goes.
    p.appUp()
    expect(p.body.children).toHaveLength(0)
  })

  it('does not reload for a chunk the app can do without: it comes up within RELOAD_AFTER_MS', () => {
    const p = page()
    p.fire('https://forge.example/_next/static/chunks/evo-sdk.1b744cb94a395ac3.js')
    p.advance(RELOAD_AFTER_MS - 1)
    p.appUp()
    p.advance(RELOAD_AFTER_MS)
    expect(p.reload).not.toHaveBeenCalled()
    expect(p.store.get('forge.autoReloads')).toBe('[]')
  })

  it('waits for the browser to be back online before reloading', () => {
    const p = page()
    p.goOffline()
    p.fire(OWN)
    p.advance(RELOAD_AFTER_MS * 3)
    expect(p.reload).not.toHaveBeenCalled()
    p.goOnline()
    expect(p.reload).toHaveBeenCalledTimes(1)
  })

  it('reloads for its own chunk under an IPFS path gateway prefix', () => {
    const p = page()
    p.fire('https://forge.example/ipfs/bafy/_next/static/chunks/main-app.js')
    p.advance(RELOAD_AFTER_MS)
    expect(p.reload).toHaveBeenCalledTimes(1)
  })

  it('adds no notice when the app came up before the page body was parsed', () => {
    const p = page([1_000_000 - 60_000, 1_000_000 - 30_000], { noBody: true })
    p.fire(OWN)
    p.advance(RELOAD_AFTER_MS)
    p.appUp()
    p.domReady()
    expect(p.body.children).toHaveLength(0)
  })

  it('keeps a pending Kubo pairing link across the recovery reload, without storing it', () => {
    const pair = '#kubo=5001.7KQ2-M9XD-PF4C'
    const p = page([], { hash: pair })
    expect(p.location.hash).toBe('')
    p.fire(OWN)
    p.advance(RELOAD_AFTER_MS)
    expect(p.reload).toHaveBeenCalledTimes(1)
    expect(p.location.hash).toBe(pair)
    expect([...p.store.values()].join()).not.toContain('kubo')
  })

  it('does nothing once the app is up, or for scripts that are not the app’s', () => {
    const p = page()
    p.fire('https://static.cloudflareinsights.com/beacon.min.js/v1')
    p.advance(RELOAD_AFTER_MS)
    expect(p.reload).not.toHaveBeenCalled()
    p.appUp()
    p.fire(OWN)
    p.advance(RELOAD_AFTER_MS)
    expect(p.reload).not.toHaveBeenCalled()
    expect(p.body.children).toHaveLength(0)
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
