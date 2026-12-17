/**
 * Deep links into Settings. A page that tells a member to add their encryption key links to
 * the Members-only and private content card itself, not the top of a long page (QW2-016).
 */

/** The Members-only and private content card's element id on /settings/ (`EncryptionKeyPanel`). */
// The id predates the card's name; kept so existing links keep working.
export const PRIVATE_REPOS_ANCHOR = 'private-repos'

/** Settings → Members-only and private content. */
export const PRIVATE_REPOS_SETTINGS = `/settings/#${PRIVATE_REPOS_ANCHOR}`

/** A repo's Settings → Danger zone section id (`repo-settings-sections.tsx`): "Make this repo public…" lives there. */
export const REPO_DANGER_ANCHOR = 'danger'

/** The settings sync note's element id on /settings/storage/ (`SyncNote`): it opens itself when linked to. */
export const SYNC_ANCHOR = 'sync'

/** The sync note's action that gives this browser the identity's current sync key, and every link to it. */
export const ADD_SYNC_KEY = 'Add the sync key'

const ORIGIN = 'https://forge.invalid'

/**
 * `next` as a route of this site (`/org/?id=…`), or null: anything that could leave it (a scheme,
 * `//host`, a backslash, a control character) is refused rather than repaired.
 */
export function safeNext(raw: string | null | undefined): string | null {
  // eslint-disable-next-line no-control-regex -- refusing control characters is the point
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(raw)) return null
  try {
    const url = new URL(raw, ORIGIN)
    const path = `${url.pathname}${url.search}${url.hash}`
    // Dot segments can normalize to `//host` (`/..//evil.example`): check what is returned, not only what came in.
    return url.origin === ORIGIN && path.startsWith('/') && !path.startsWith('//') ? path : null
  } catch {
    return null
  }
}

/** Settings → Storage with the sync note open, and a way back to `next` (a route of this site) once sync is on. */
export function syncSettingsHref(next?: string): string {
  const back = safeNext(next)
  return `/settings/storage/${back === null ? '' : `?next=${encodeURIComponent(back)}`}#${SYNC_ANCHOR}`
}

/** The fragment a repo page reads to reopen its Pin dialog, once storage is set up. */
export const PIN_ANCHOR = 'pin'

/** Settings → Storage, and a way back to `next` (a route of this site) once a profile others can read is saved. */
export function storageSetupHref(next: string): string {
  const back = safeNext(next)
  return `/settings/storage/${back === null ? '' : `?next=${encodeURIComponent(back)}`}`
}

/** Whether `next` returns to a repo's Pin dialog (the storage page's own note offers that way back). */
export function isPinReturn(next: string): boolean {
  return new URL(next, ORIGIN).hash === `#${PIN_ANCHOR}`
}

/** The "Back to …" step for a {@link safeNext} route: the invitation, the organization, or the page. */
export function backLabel(next: string): string {
  const url = new URL(next, ORIGIN)
  if (isPinReturn(next)) return 'Back to pinning'
  if (url.pathname.replace(/\/+$/, '') !== '/org') return 'Back to the page you were on'
  if (url.searchParams.has('join')) return 'Back to the invitation'
  return url.searchParams.has('id') ? 'Back to your organization' : 'Back to Organizations'
}
