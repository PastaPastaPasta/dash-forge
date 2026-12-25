/**
 * The search results view (`/explore/?q=`), which the header's Enter opens for anything that
 * is not a path or an id: what to look up for a typed text, and how to match it against what
 * the page already holds (no reads of its own).
 */

import { isIdentityId } from '../utils'
import type { DiscoveredRepo } from './discovery'
import { searchPrefix } from './discovery'

/** The Explore search box's label and placeholder: organizations only where they are on (never mainnet). */
export function searchBoxText(orgsOn: boolean): { readonly label: string; readonly placeholder: string } {
  return orgsOn
    ? { label: 'Search repos, profiles and organizations', placeholder: 'Search repos, people, orgs…' }
    : { label: 'Search repos and profiles', placeholder: 'Search repos and people…' }
}

/** A DPNS label (3-63 of a-z, 0-9 and inner dashes): the only text worth one `resolveName`. */
const DPNS_LABEL = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/

export interface SearchTerms {
  /** What was typed, trimmed. */
  readonly text: string
  /** Lowercased, a leading `@` dropped: matched inside repo names and organization labels. */
  readonly needle: string
  /** The repo-name index prefix (see {@link searchPrefix}), or null when no repo name can start so. */
  readonly prefix: string | null
  /** The text as a DPNS label to resolve exactly, or null when it cannot be one. */
  readonly dpnsLabel: string | null
  /** The text is an identity id: its profile, without a read. */
  readonly identityId: string | null
}

export function searchTerms(q: string): SearchTerms {
  const text = q.trim()
  const needle = text.replace(/^@/, '').toLowerCase()
  const label = needle.endsWith('.dash') ? needle.slice(0, -'.dash'.length) : needle
  return {
    text,
    needle,
    // Text with a slash is not one repo name (the header jumps owner/name straight there).
    prefix: needle.includes('/') ? null : searchPrefix(needle),
    dpnsLabel: DPNS_LABEL.test(label) ? label : null,
    identityId: isIdentityId(text) ? text : null,
  }
}

const repoHas = (r: DiscoveredRepo, needle: string): boolean => r.slug.toLowerCase().includes(needle) || r.name.toLowerCase().includes(needle)

/**
 * The repo results, each repo once: exact names, then names containing the text among the repos
 * already read (`known`: mine and the recent page), then the rest of the name-index page, then the
 * known repos of the profile the text names (`ownerId`), then those whose description contains it.
 */
export function repoResults(indexed: readonly DiscoveredRepo[], known: readonly DiscoveredRepo[], needle: string, ownerId: string | null = null): DiscoveredRepo[] {
  if (needle === '') return []
  const seen = new Set<string>()
  const take = (rows: readonly DiscoveredRepo[], keep: (r: DiscoveredRepo) => boolean): DiscoveredRepo[] =>
    rows.filter((r) => {
      if (seen.has(r.key) || !keep(r)) return false
      seen.add(r.key)
      return true
    })
  const exact = take([...indexed, ...known], (r) => r.slug.toLowerCase() === needle)
  const containing = take(known, (r) => repoHas(r, needle))
  return [
    ...exact,
    ...containing,
    ...take(indexed, () => true),
    ...take(known, (r) => r.ownerId === ownerId),
    ...take(known, (r) => r.description.toLowerCase().includes(needle)),
  ]
}

/** The organizations remembered here whose name contains the text, or whose id it is. */
export function orgResults<T extends { readonly orgId: string; readonly label: string }>(records: readonly T[], terms: SearchTerms): T[] {
  if (terms.needle === '') return []
  return records.filter((r) => r.orgId === terms.text || r.label.toLowerCase().includes(terms.needle))
}
