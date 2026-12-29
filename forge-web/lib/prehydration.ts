/**
 * Taps before hydration. The static page shows its buttons a second or more before React
 * attaches their handlers (longer on a slow phone); without this, a tap on "Sign in" in that
 * window does nothing and the site looks broken.
 *
 * {@link prehydrationScript} runs inline in <head>, before the body is parsed. It catches a
 * click on a button that names an intent (`data-replay="sign-in"`) and keeps the newest intent,
 * marking that button busy (`aria-busy`, a progress cursor). The component that owns the button
 * consumes the intent in its own mount effect ({@link consumePrehydrationIntent}) and acts on it
 * (the header opens the sign-in sheet). The intent is a name, not a node: it does not depend on
 * which DOM node React keeps. Stopping the catcher (Providers, whichever effect runs first) never
 * drops a recorded intent; an intent older than {@link INTENT_TTL_MS} is ignored instead, so a
 * header that mounts much later (behind a slow boundary, or after a navigation) cannot act on a
 * stale tap. Keep the header out of any Suspense boundary all the same (`QueryPage`).
 *
 * - Only buttons with `data-replay` are caught; any other tap before hydration does what it did
 *   before (nothing for a button, navigation for a link). An intent is only for a button whose
 *   action is safe to do a moment later: it opens something, it never writes.
 * - After {@link STOP_AFTER_MS}, or when one of the app's own scripts (same-origin, under
 *   `_next/static/` at any depth: an IPFS path gateway serves the app under `/ipfs/<cid>/`)
 *   fails to load, the catcher stops and the busy state clears, so a page that never hydrates
 *   does not keep a spinner forever. Other scripts failing do not stop it: a host may inject
 *   its own (an analytics beacon Cloudflare adds at the edge, refused by the page CSP), or a
 *   visitor may block forge.dashhq.org's own beacon, and neither says anything about the app.
 * - One of the app's own scripts failing before the app is up (a single 503 from the host, seen
 *   live on forge.dashhq.org) leaves the static page, "Reading from Platform…" and all, up
 *   forever: React never starts, so no error boundary or retry can run. When the app is still
 *   not up {@link RELOAD_AFTER_MS} later, the page is reloaded (once the browser is online), from
 *   the error boundaries' budget (`auto-reload.ts`: {@link MAX_AUTO_RELOADS} per
 *   {@link RELOAD_WINDOW_MS}); once that is spent it says the page did not finish loading, with a
 *   Reload button, which the app coming up after all removes. Watched until the app stops it,
 *   not only for {@link STOP_AFTER_MS}.
 * - The replayed action runs in an effect, without the user's click: browser APIs that need a
 *   fresh user activation (a popup, the clipboard, a passkey prompt) may refuse it. The sign-in
 *   sheet needs none; it asks for any of those on the user's next click inside it.
 * - A capture-phase click handler added later (`onClickCapture`) on an ancestor of a replay
 *   button would never see a caught tap: this listener stops it first, on the document.
 *
 * CSP: it is an inline script, allowed in production by its hash like Next's own inline scripts
 * (scripts/csp-hashes.mjs adds a policy with every page's hashes after export); `next dev`
 * allows `'unsafe-inline'`.
 */

import { MAX_AUTO_RELOADS, RELOAD_WINDOW_MS, RELOADS_KEY } from './auto-reload'

/** The window property the inline script keeps its state on. */
export const PREHYDRATION_KEY = '__forgePrehydration'

/** Set to '1' once the reader closed the "mainnet is live" strip (`components/mainnet-live-banner.tsx`). */
export const MAINNET_LIVE_DISMISS_KEY = 'forge.mainnet-live-banner.dismissed'

/** How long the catcher waits for the app before giving up (and clearing the busy look). */
export const STOP_AFTER_MS = 12_000

/**
 * How long after one of its scripts failed the page waits for the app to come up before it is
 * reloaded: a chunk the app can do without (the SDK, imported at module scope and retried by the
 * app itself) fails before hydration too, and the page then comes up on its own.
 */
export const RELOAD_AFTER_MS = 4000

/** How long a caught tap stays actionable. */
export const INTENT_TTL_MS = 15_000

/** The intents a button can carry (`data-replay`). */
export type PrehydrationIntent = 'sign-in'

interface PrehydrationState {
  intent: string | null
  at: number
  stop: () => void
}

const IPFS_BASE_PATH = /^\/ip[fn]s\/[^/]+/

/** The inline <head> script (a string: it runs before any bundle loads). */
export function prehydrationScript(basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? ''): string {
  return `(function(){
  if(location.hash.indexOf('#kubo=')===0){
    var p=location.pathname||'';
    var b=${JSON.stringify(basePath)}||((/^\\/ip[fn]s\\/[^/]+/.exec(p)||[''])[0]);
    if(p===b+'/settings/storage'||p===b+'/settings/storage/'){
      Object.defineProperty(window,'__forgeKuboPair',{value:location.hash,configurable:true});
      history.replaceState(null,'',p+location.search);
    }
  }
  try {
    if (window.localStorage.getItem(${JSON.stringify(MAINNET_LIVE_DISMISS_KEY)}) === '1') document.documentElement.setAttribute('data-mainnet-notice', 'closed');
  } catch (_) {}
  var KEY=${JSON.stringify(PREHYDRATION_KEY)};
  if (window[KEY]) return;
  var busy = null, prior = null;
  function clearBusy(){
    if (!busy) return;
    if (prior === null) busy.removeAttribute('aria-busy'); else busy.setAttribute('aria-busy', prior);
    busy.removeAttribute('data-prehydrate-pending');
    busy = null; prior = null;
  }
  var state = { intent: null, at: 0, stop: function(){} };
  function onClick(e){
    var t = e.target;
    var b = t && t.closest ? t.closest('button[data-replay]') : null;
    if (!b || b.disabled) return;
    e.preventDefault();
    e.stopPropagation();
    clearBusy();
    state.intent = b.getAttribute('data-replay');
    state.at = Date.now();
    busy = b; prior = b.getAttribute('aria-busy');
    b.setAttribute('aria-busy','true');
    b.setAttribute('data-prehydrate-pending','');
  }
  function stopCatching(){
    clearTimeout(timer);
    document.removeEventListener('click', onClick, true);
    clearBusy();
  }
  function reload(){
    var k = window.__forgeKuboPair;
    if (k) history.replaceState(null, '', location.pathname + location.search + k);
    location.reload();
  }
  function notLoaded(){
    var add = function(){
      if (up || !document.body || document.getElementById('forge-not-loaded')) return;
      var d = document.createElement('div');
      d.id = 'forge-not-loaded';
      d.setAttribute('role', 'status');
      d.className = 'fixed bottom-4 left-4 z-[60] flex items-center gap-2 rounded-full border border-caution/40 bg-white px-3 py-1.5 text-dense text-anvil-700 shadow-lg dark:bg-anvil-900 dark:text-anvil-200';
      d.appendChild(document.createTextNode('This page didn\u2019t finish loading. '));
      var r = document.createElement('button');
      r.type = 'button';
      r.className = 'font-medium underline';
      r.textContent = 'Reload';
      r.addEventListener('click', reload);
      d.appendChild(r);
      document.body.appendChild(d);
    };
    if (document.body) add(); else document.addEventListener('DOMContentLoaded', add);
  }
  var up = false, failed = false;
  function reloadOrSay(){
    if (up) return;
    if (window.navigator && window.navigator.onLine === false) {
      var back = function(){ window.removeEventListener('online', back); reloadOrSay(); };
      window.addEventListener('online', back);
      return;
    }
    var now = Date.now(), recent = null;
    try {
      recent = JSON.parse(window.sessionStorage.getItem(${JSON.stringify(RELOADS_KEY)}) || '[]').filter(function(t){ return now - t < ${RELOAD_WINDOW_MS}; });
      if (recent.length < ${MAX_AUTO_RELOADS}) {
        window.sessionStorage.setItem(${JSON.stringify(RELOADS_KEY)}, JSON.stringify(recent.concat([now])));
        reload();
        return;
      }
    } catch (_) {}
    notLoaded();
  }
  function onError(e){
    var t = e.target;
    if (!t || t.tagName !== 'SCRIPT') return;
    var src = t.src || '';
    if (src.indexOf(location.origin + '/') !== 0 || !/\\/_next\\/static\\//.test(src)) return;
    stopCatching();
    if (failed) return;
    failed = true;
    setTimeout(reloadOrSay, ${RELOAD_AFTER_MS});
  }
  var timer = setTimeout(stopCatching, ${STOP_AFTER_MS});
  document.addEventListener('click', onClick, true);
  window.addEventListener('error', onError, true);
  state.stop = function(){
    up = true;
    stopCatching();
    window.removeEventListener('error', onError, true);
    var n = document.getElementById && document.getElementById('forge-not-loaded');
    if (n && n.parentNode) n.parentNode.removeChild(n);
  };
  window[KEY] = state;
})();`
}

type WithState = Window & { [PREHYDRATION_KEY]?: PrehydrationState }

/**
 * Whether a tap before hydration asked for `intent`; true at most once per page load (the first
 * caller takes it). Also stops the catcher: from now on a tap reaches the button's own handler.
 * Call it from the owning component's mount effect.
 */
export function consumePrehydrationIntent(intent: PrehydrationIntent, win: WithState = window as WithState, now = Date.now()): boolean {
  const state = win[PREHYDRATION_KEY]
  if (state === undefined) return false
  state.stop()
  const wanted = state.intent === intent && now - state.at <= INTENT_TTL_MS
  if (state.intent === intent) state.intent = null
  return wanted
}

/** Stop catching (the app is up): a tap now reaches the buttons' handlers. The busy look clears. */
export function stopPrehydrationCatcher(win: WithState = window as WithState): void {
  win[PREHYDRATION_KEY]?.stop()
}

/** Consume the pre-hydration pairing nonce once; it is never persisted. */
export function consumeKuboPair(win: Window & { __forgeKuboPair?: string } = window): string | null {
  const value = win.__forgeKuboPair ?? null
  delete win.__forgeKuboPair
  return value
}

/** Take a pairing link on Storage, preferring a new URL over a stale initial-load stash. */
export function takeKuboPair(win: Window & { __forgeKuboPair?: string } = window, basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? ''): string | null {
  const { pathname, search, hash } = win.location
  const base = basePath || (IPFS_BASE_PATH.exec(pathname)?.[0] ?? '')
  const storage = `${base}/settings/storage`
  if (pathname !== storage && pathname !== `${storage}/`) return null
  const pending = consumeKuboPair(win)
  if (!hash.startsWith('#kubo=')) return pending
  // Preserve Next's router tree and marker so stripping a hash does not restore another route.
  win.history.replaceState(win.history.state, '', pathname + search)
  return hash
}
