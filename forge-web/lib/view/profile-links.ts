/**
 * Profile addresses (D-222): `/u/?id=<identity id>` names an identity exactly; `/u/?name=` takes a
 * DPNS name (and, as before, an identity id). Links built from an identity id use `?id=`, so a
 * DPNS label that happens to look like an id can never stand in for one.
 */

import { DEFAULT_NETWORK } from '../constants'
import { isDeclaredLink, orgNetworkName, orgsEnabled, parseDeclaredOrg } from '../org/gate'

/** A profile by identity id. */
export function identityHref(identityId: string, page: '' | 'followers' | 'following' = ''): string {
  return `/u/${page === '' ? '' : `${page}/`}?id=${encodeURIComponent(identityId)}`
}

/** A profile link's text: the URL without `https://` and a lone trailing `/`. */
export function linkLabel(url: string): string {
  return url.replace(/^https:\/\//, '').replace(/^([^/?#]+)\/$/, '$1')
}

/**
 * The profile links a reader sees: an organization's declared link (`multisig.dashhq.org/…#org=2of2`)
 * is a marker Forge reads to know it is one, said by its owner chip, and opens nothing of its own.
 */
export function shownProfileLinks(links: readonly string[]): string[] {
  return links.filter((l) => !isDeclaredLink(l))
}

/**
 * The organization a profile declares itself on this network (its signers, from the declared
 * link), or null: what the profile page says of it from the profile it reads anyway, no read of
 * the identity's keys.
 */
export function declaredOrg(links: readonly string[]): { threshold: number; size: number } | null {
  if (!orgsEnabled(DEFAULT_NETWORK)) return null
  for (const l of links) {
    const org = parseDeclaredOrg(l, orgNetworkName())
    if (org !== null) return org
  }
  return null
}
