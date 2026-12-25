/**
 * Keep a private repo's decrypted names out of URLs (`docs/security/private-repos.md` §1, §4.3:
 * file paths and ref names are encrypted content; commit ids are visible metadata under §7, and
 * are tokenized too only so every sealed route behaves the same).
 *
 * Routes are query-param (`?path=src/secret.rs&ref=feature/x&oid=…`), and a URL ends up in the
 * browser history, in bookmarks, and in the request a reload sends to whoever hosts the app. For a
 * private repo a member reads, those values are replaced by random per-tab tokens (`~` + 16 hex)
 * that this module resolves in memory. A token means nothing outside the tab that made it: a
 * reload or a copied link offers a route back without the expired tokens.
 */

const TOKEN = /^~[0-9a-f]{16}$/

/**
 * The params whose values are decrypted names in a private repo (`base` / `head`: a comparison's
 * refs), or text about its content (`query`: a code search, which names what the files hold).
 */
export const SEALED_PARAMS: ReadonlySet<string> = new Set(['path', 'ref', 'oid', 'base', 'head', 'query', 'branch'])

interface MembersRefTable {
  readonly membersBranches: Set<string>
  readonly membersTags: Set<string>
  readonly publicBranches: Set<string>
  readonly publicTags: Set<string>
}

/** Repos (by address key) whose URLs are sealed in this tab. */
const sealedRepos = new Set<string>()
/** Members-only and public ref namespaces per public repo address key whose URLs are sealed in this tab. */
const sealedMembersRefs = new Map<string, MembersRefTable>()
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

/**
 * Strip a git ancestry suffix (`~5`, `^2`, `~`, `^`) from a ref or oid expression so
 * `embargo-fix~5` and `HEAD^` resolve to their base ref before matching.
 */
function stripAncestry(raw: string): string {
  const cut = raw.search(/[~^]/)
  return cut === -1 ? raw : raw.slice(0, cut)
}

/** Parse a ref name into its explicit namespace (`branch`, `tag`) or bare form, matching `selectRef`. */
function parseRefNamespace(raw: string): { readonly kind: 'branch' | 'tag' | 'bare'; readonly name: string } | null {
  const base = stripAncestry(raw)
  if (base === '') return null
  if (base.startsWith('refs/heads/')) return { kind: 'branch', name: base.slice('refs/heads/'.length) }
  if (base.startsWith('heads/')) return { kind: 'branch', name: base.slice('heads/'.length) }
  if (base.startsWith('refs/tags/')) return { kind: 'tag', name: base.slice('refs/tags/'.length) }
  if (base.startsWith('tags/')) return { kind: 'tag', name: base.slice('tags/'.length) }
  return { kind: 'bare', name: base }
}

const HEX_PREFIX = /^[0-9a-f]{4,64}$/

/**
 * Register a public repo's members-only refs and tip OIDs so links targeting those branches/tags
 * seal their route params into per-tab tokens just like a private repo, while public branches keep
 * shareable URLs. Seen OIDs accumulate across refreshes (cleared on vault lock) so a push to a
 * members-only branch never unseals its previous tip; any OID in `publicOids` is excluded (and
 * removed if it became public) so public branch tips never lose shareable links. Passing
 * `publicRefs` preserves `selectRef`'s branch-before-tag precedence when a public branch shares a
 * bare name with a members-only tag (or a 4+ hex commit prefix).
 */
export function sealMembersRefs(
  addr: { readonly owner: string; readonly name: string; readonly repoId?: string },
  refs: Iterable<string>,
  oids: Iterable<string> = [],
  publicOids: Iterable<string> = [],
  publicRefs: Iterable<string> = [],
): void {
  const key = addressKey(addr)
  const membersBranches = new Set<string>()
  const membersTags = new Set<string>()
  for (const r of refs) {
    const parsed = parseRefNamespace(r)
    if (parsed === null || parsed.name === '') continue
    if (parsed.kind === 'tag') membersTags.add(parsed.name)
    else membersBranches.add(parsed.name)
  }
  const publicBranches = new Set<string>()
  const publicTags = new Set<string>()
  for (const r of publicRefs) {
    const parsed = parseRefNamespace(r)
    if (parsed === null || parsed.name === '') continue
    if (parsed.kind === 'tag') publicTags.add(parsed.name)
    else publicBranches.add(parsed.name)
  }
  if (membersBranches.size > 0 || membersTags.size > 0 || publicBranches.size > 0 || publicTags.size > 0) {
    sealedMembersRefs.set(key, { membersBranches, membersTags, publicBranches, publicTags })
  } else {
    sealedMembersRefs.delete(key)
  }

  const pubSet = new Set<string>()
  for (const p of publicOids) {
    const norm = stripAncestry(p).toLowerCase()
    if (norm !== '') pubSet.add(norm)
  }
  const filtered: string[] = []
  for (const o of oids) {
    const norm = stripAncestry(o).toLowerCase()
    if (norm !== '' && !pubSet.has(norm)) filtered.push(norm)
  }
  sealMembersOids(addr, filtered)
  if (pubSet.size > 0) {
    const cur = sealedMembersOids.get(key)
    if (cur !== undefined) {
      for (const p of pubSet) cur.delete(p)
      if (cur.size === 0) sealedMembersOids.delete(key)
    }
  }
}

/**
 * Accumulate additional commit or tag OIDs discovered while browsing a members-only lane (peeled
 * annotated tags, commit log entries, parent links, compare ranges) so links to historical
 * members-only commits and their changed files stay sealed in this tab until vault lock.
 */
export function sealMembersOids(
  addr: { readonly owner: string; readonly name: string; readonly repoId?: string },
  oids: Iterable<string>,
): void {
  const key = addressKey(addr)
  let oidSet = sealedMembersOids.get(key)
  for (const o of oids) {
    const norm = stripAncestry(o).toLowerCase()
    if (norm === '') continue
    if (oidSet === undefined) {
      oidSet = new Set<string>()
      sealedMembersOids.set(key, oidSet)
    }
    oidSet.add(norm)
  }
}

/** Whether `raw` (a ref name, ancestry expression, full or short commit OID) belongs to a registered members-only lane of `addr`. */
export function isSealedMembersRef(
  addr: { readonly owner: string; readonly name: string; readonly repoId?: string },
  raw: string,
): boolean {
  if (raw === '') return false
  const parsed = parseRefNamespace(raw)
  if (parsed === null || parsed.name === '') return false
  const key = addressKey(addr)
  const refs = sealedMembersRefs.get(key)
  if (refs !== undefined) {
    if (parsed.kind !== 'bare') {
      const [members, open] = parsed.kind === 'branch' ? [refs.membersBranches, refs.publicBranches] : [refs.membersTags, refs.publicTags]
      if (members.has(parsed.name)) return true
      // `tags/x` with no such tag opens the branch so named (`selectRef`).
      return !open.has(parsed.name) && !raw.startsWith('refs/') && refs.membersBranches.has(stripAncestry(raw))
    }
    // Bare name: branch before tag, matching `selectRef` (`lib/view/refs.ts`).
    if (refs.membersBranches.has(parsed.name)) return true
    if (refs.publicBranches.has(parsed.name)) return false
    if (refs.membersTags.has(parsed.name)) return true
    if (refs.publicTags.has(parsed.name)) return false
  } else if (parsed.kind !== 'bare') {
    return false
  }
  const oids = sealedMembersOids.get(key)
  if (oids !== undefined) {
    const base = parsed.name.toLowerCase()
    if (oids.has(base)) return true
    if (HEX_PREFIX.test(base)) {
      for (const oid of oids) {
        if (oid.startsWith(base)) return true
      }
    }
  }
  return false
}

/** Whether a selected ref or pinned commit targets a members-only lane of `addr`. */
export function isSealedSelectedRef(
  addr: { readonly owner: string; readonly name: string; readonly repoId?: string },
  selected: { readonly ref?: { readonly audience?: unknown }; readonly pinned?: string },
): boolean {
  if (selected.ref !== undefined && selected.ref.audience !== undefined) return true
  if (selected.pinned !== undefined && isSealedMembersRef(addr, selected.pinned)) return true
  return false
}

/** Whether a browse view on a repo with `visibility` targeting `selected` shows private or members-only content. */
export function isSealedView(
  addr: { readonly owner: string; readonly name: string; readonly repoId?: string },
  visibility: 'public' | 'private',
  selected: { readonly ref?: { readonly audience?: unknown }; readonly pinned?: string },
): boolean {
  return visibility === 'private' || isSealedSelectedRef(addr, selected)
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
    }) ||
    // `branch` names a branch only: `tags/x` is a branch so named, not tag x.
    (extra['branch'] !== undefined && extra['branch'] !== '' && isSealedMembersRef(addr, `refs/heads/${extra['branch']}`))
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
