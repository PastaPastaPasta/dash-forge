/**
 * Keep a private repo's decrypted names out of URLs (`docs/security/private-repos.md` §1, §4.3:
 * file paths and ref names are encrypted content; commit ids are visible metadata under §7, and
 * are tokenized too only so every sealed route behaves the same).
 *
 * Routes are query-param (`?path=src/secret.rs&ref=feature/x&oid=…`), and a URL ends up in the
 * browser history, in bookmarks, and in the request a reload sends to whoever hosts the app. For a
 * private repo a member reads, those values are replaced by random per-tab tokens (`~` + 16 hex)
 * that this module resolves in memory. A token means nothing outside the tab that made it: a
 * reload or a copied link opens the repo root instead.
 */

const TOKEN = /^~[0-9a-f]{16}$/

/**
 * The params whose values are decrypted names in a private repo (`base` / `head`: a comparison's
 * refs), or text about its content (`query`: a code search, which names what the files hold).
 */
export const SEALED_PARAMS: ReadonlySet<string> = new Set(['path', 'ref', 'oid', 'base', 'head', 'query'])

/** Repos (by address key) whose URLs are sealed in this tab. */
const sealedRepos = new Set<string>()
/** Members-only ref names (normalized) per public repo address key whose URLs are sealed in this tab. */
const sealedMembersRefs = new Map<string, Set<string>>()
/** Members-only tip OIDs (lowercase) per public repo address key whose URLs are sealed in this tab. */
const sealedMembersOids = new Map<string, Set<string>>()
const byValue = new Map<string, string>()
const byToken = new Map<string, string>()

/** The address key of a repo route (`owner/name`, plus the `?repo=` pin). */
export function addressKey(addr: { readonly owner: string; readonly name: string; readonly repoId?: string }): string {
  return `${addr.owner}/${addr.name}/${addr.repoId ?? ''}`
}

/** Seal this repo's route params in this tab (a member reading a private repo). */
export function sealRepoUrls(addr: { readonly owner: string; readonly name: string; readonly repoId?: string }): void {
  sealedRepos.add(addressKey(addr))
}

/** Whether this repo's route params are sealed in this tab. */
export function isSealedRepo(addr: { readonly owner: string; readonly name: string; readonly repoId?: string }): boolean {
  return sealedRepos.has(addressKey(addr))
}

/** Normalized forms of a ref name (`refs/heads/foo`, `refs/tags/v1`, `tags/v1`, `foo`). */
function refForms(raw: string): string[] {
  if (raw === '') return []
  const forms = [raw]
  if (raw.startsWith('refs/heads/')) forms.push(raw.slice('refs/heads/'.length))
  else if (raw.startsWith('refs/tags/')) {
    const short = raw.slice('refs/tags/'.length)
    forms.push(`tags/${short}`, short)
  } else if (raw.startsWith('tags/')) {
    forms.push(raw.slice('tags/'.length), `refs/${raw}`)
  }
  return forms
}

/**
 * Register a public repo's members-only refs and tip OIDs so links targeting those branches/tags
 * seal their route params into per-tab tokens just like a private repo, while public branches keep
 * shareable URLs.
 */
export function sealMembersRefs(
  addr: { readonly owner: string; readonly name: string; readonly repoId?: string },
  refs: Iterable<string>,
  oids: Iterable<string> = [],
): void {
  const key = addressKey(addr)
  const refSet = new Set<string>()
  for (const r of refs) {
    for (const f of refForms(r)) refSet.add(f)
  }
  if (refSet.size > 0) sealedMembersRefs.set(key, refSet)
  else sealedMembersRefs.delete(key)

  const oidSet = new Set<string>()
  for (const o of oids) {
    if (o !== '') oidSet.add(o.toLowerCase())
  }
  if (oidSet.size > 0) sealedMembersOids.set(key, oidSet)
  else sealedMembersOids.delete(key)
}

/** Whether `raw` (a ref name or commit OID) belongs to a registered members-only lane of `addr`. */
export function isSealedMembersRef(
  addr: { readonly owner: string; readonly name: string; readonly repoId?: string },
  raw: string,
): boolean {
  if (raw === '') return false
  const key = addressKey(addr)
  const refs = sealedMembersRefs.get(key)
  if (refs !== undefined && refForms(raw).some((f) => refs.has(f))) return true
  const oids = sealedMembersOids.get(key)
  if (oids !== undefined && oids.has(raw.toLowerCase())) return true
  return false
}

/** The token standing for `value` in this tab (the same value keeps its token). */
function tokenFor(value: string): string {
  const hit = byValue.get(value)
  if (hit !== undefined) return hit
  const token = `~${[...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('')}`
  byValue.set(value, token)
  byToken.set(token, value)
  return token
}

/** `extra` with its sealed params replaced by tokens, when `addr` is sealed or targets a members-only ref. */
export function sealParams(
  addr: { readonly owner: string; readonly name: string; readonly repoId?: string },
  extra: Readonly<Record<string, string>>,
): Record<string, string> {
  const shouldSeal =
    isSealedRepo(addr) ||
    (['ref', 'base', 'head', 'oid'] as const).some((k) => {
      const v = extra[k]
      return v !== undefined && isSealedMembersRef(addr, v)
    })
  if (!shouldSeal) return { ...extra }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(extra)) out[k] = SEALED_PARAMS.has(k) && v !== '' ? tokenFor(v) : v
  return out
}

/**
 * The value route param `name` stands for: a token this tab issued resolves to its value;
 * anything else (another param, a public repo's file literally named like a token, a token from
 * another tab) is returned as it is. See {@link isExpiredToken} for the last case.
 */
export function openParam(name: string, raw: string): string {
  if (!SEALED_PARAMS.has(name)) return raw
  return byToken.get(raw) ?? raw
}

/** A sealed param holding a token this tab did not issue (a reload, a copied link, a lock). */
export function isExpiredToken(name: string, raw: string): boolean {
  return SEALED_PARAMS.has(name) && TOKEN.test(raw) && !byToken.has(raw)
}

/** Forget every token and sealed repo (vault lock: nothing decrypted outlives it). */
export function forgetPrivateNav(): void {
  sealedRepos.clear()
  sealedMembersRefs.clear()
  sealedMembersOids.clear()
  byValue.clear()
  byToken.clear()
}
