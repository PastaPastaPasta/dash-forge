/**
 * Per-page `<title>` (L-59). The static export ships one `<title>` for every route, so the title
 * is set on the client from the route and its query: GitHub's shapes, e.g.
 * `Issues · alice/project`, `src/main.rs at main · alice/project`, `alice · Dash Forge`.
 *
 * Pure: {@link pageTitle} maps a pathname and query (and an owner's display name, when known) to
 * the title; the header's `DocumentTitle` applies it.
 */

import { isIdentityId, shortId } from './utils'
import { docBySlug } from './docs/catalog'

export const SITE_TITLE = 'Dash Forge'

/** A route without the static export's trailing slash (`/repo/issues/` → `/repo/issues`). */
export function bareRoute(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p
}

/** An owner as people read it: the DPNS name when resolved, else a shortened identity id. */
export function ownerLabel(owner: string, ownerName?: string | null): string {
  if (ownerName) return ownerName
  return isIdentityId(owner) ? shortId(owner) : owner
}

/** The query's params (a `URLSearchParams`, or Next's read-only one). */
type Query = Pick<URLSearchParams, 'get'>

/** ` at <ref>` when the query names one. */
const at = (q: Query): string => (q.get('ref') ? ` at ${q.get('ref')}` : '')

/** Route (no trailing slash) → how its title reads. `repo` is `owner/name`. */
const REPO_TITLES: Readonly<Record<string, (q: Query, repo: string) => string>> = {
  '/repo': (q, repo) => `${repo}${at(q)}`,
  '/repo/tree': (q, repo) => `${q.get('path') || '/'}${at(q)} · ${repo}`,
  '/repo/blob': (q, repo) => `${q.get('path') || 'File'}${at(q)} · ${repo}`,
  '/repo/edit': (q, repo) => `Edit ${q.get('path') || 'file'}${at(q)} · ${repo}`,
  '/repo/new': (q, repo) => `New file${at(q)} · ${repo}`,
  '/repo/blame': (q, repo) => `Blame ${q.get('path') ?? ''} · ${repo}`,
  '/repo/search': (q, repo) => (q.get('query') ? `${q.get('query')} · Code search · ${repo}` : `Code search · ${repo}`),
  '/repo/commits': (q, repo) => (q.get('path') ? `History for ${q.get('path')} · ${repo}` : `Commits · ${repo}`),
  '/repo/commit': (q, repo) => `Commit ${(q.get('oid') ?? '').slice(0, 7)} · ${repo}`,
  '/repo/compare': (q, repo) => (q.get('head') ? `Comparing ${q.get('base') ?? ''}...${q.get('head')} · ${repo}` : `Compare · ${repo}`),
  '/repo/issues': (_q, repo) => `Issues · ${repo}`,
  '/repo/issue': (q, repo) => `Issue #${q.get('number') ?? ''} · ${repo}`,
  '/repo/pulls': (_q, repo) => `Pull requests · ${repo}`,
  '/repo/pulls/new': (_q, repo) => `New pull request · ${repo}`,
  '/repo/pull': (q, repo) => `Pull request #${q.get('number') ?? ''} · ${repo}`,
  '/repo/releases': (_q, repo) => `Releases · ${repo}`,
  '/repo/release': (q, repo) => `${q.get('tag') ?? 'Release'} · ${repo}`,
  '/repo/branches': (_q, repo) => `Branches · ${repo}`,
  '/repo/tags': (_q, repo) => `Tags · ${repo}`,
  // Never the ref's name: a private repo's would be sealed.
  '/repo/activity': (_q, repo) => `Activity · ${repo}`,
  '/repo/stargazers': (_q, repo) => `Stargazers · ${repo}`,
  '/repo/security': (_q, repo) => `Security policy · ${repo}`,
  '/repo/labels': (_q, repo) => `Labels · ${repo}`,
  '/repo/milestones': (_q, repo) => `Milestones · ${repo}`,
  '/repo/boards': (_q, repo) => `Boards · ${repo}`,
  // Never the board's name: a private repo's is encrypted.
  '/repo/board': (_q, repo) => `Board · ${repo}`,
  '/repo/board/settings': (_q, repo) => `Board settings · ${repo}`,
  '/repo/settings': (_q, repo) => `Settings · ${repo}`,
  '/repo/settings/environments': (_q, repo) => `Environments · ${repo}`,
  '/repo/settings/bots': (_q, repo) => `Bots and runners · ${repo}`,
}

const SITE_TITLES: Readonly<Record<string, string>> = {
  '/': SITE_TITLE,
  '/explore': 'Explore',
  '/new': 'New repository',
  '/mirror': 'Mirror a GitHub repository',
  '/notifications': 'Notifications',
  '/org': 'Organizations',
  '/settings': 'Settings',
  '/settings/storage': 'Storage settings',
  '/settings/profile': 'Public profile',
  '/login': 'Sign in',
  '/connect': 'Finishing wallet sign-in',
  '/start': 'Getting started',
  '/github.com': 'Find a GitHub repo’s mirror',
  '/private': 'Private repositories',
  '/networks': 'Networks',
  '/licenses': 'Third-party licenses',
}

const PROFILE_TITLES: Readonly<Record<string, (label: string) => string>> = {
  '/u': (label) => label,
  '/u/followers': (label) => `Followers · ${label}`,
  '/u/following': (label) => `Following · ${label}`,
}

const withSite = (t: string): string => (t === SITE_TITLE ? t : `${t} · ${SITE_TITLE}`)

/**
 * The title for `pathname` + `query`. A private repo's sealed paths and refs (`~` tokens,
 * `lib/view/private-nav.ts`) are left out: the title is then the repo name alone.
 */
export function pageTitle(pathname: string, query: Query, ownerName?: string | null): string {
  const path = bareRoute(pathname)
  const route = REPO_TITLES[path]
  const owner = query.get('owner') ?? ''
  const name = query.get('name') ?? ''
  if (route !== undefined && owner !== '' && name !== '') {
    // A private repo's or members-only branch's path, ref, base/head and oid travel as `~…`
    // tokens: its title is the repo name alone, with no view, path, ref or owner (a tab title
    // ends up in history and screen shares).
    const sealed = ['path', 'ref', 'oid', 'base', 'head', 'query'].some((k) => query.get(k)?.startsWith('~'))
    return withSite(sealed ? name : route(query, `${ownerLabel(owner, ownerName)}/${name}`))
  }
  const profile = PROFILE_TITLES[path]
  const who = query.get('id') || query.get('name')
  if (profile !== undefined && who) return withSite(profile(ownerLabel(who, ownerName)))
  if (path === '/docs' || path.startsWith('/docs/')) {
    const doc = docBySlug(path.slice('/docs/'.length))
    return withSite(doc === undefined || doc.slug === '' ? 'Docs' : `${doc.title} · Docs`)
  }
  if (path === '/explore' && query.get('q')) return withSite(`Search “${query.get('q')}”`)
  return withSite(SITE_TITLES[path] ?? SITE_TITLE)
}
