/**
 * Organization owners' names, read in the same composite as a list's repos (Landing, Explore):
 * the `org` roster of each owner on the page and, bound to those, the organizations' profiles.
 * A repo card names its owner from here and reads nothing of its own, however many cards a list
 * shows; an owner not read this way shows its DPNS name or short id, as before.
 *
 * The name is the owner's own profile display name, shown as a chosen name (never over a DPNS
 * name), the same text its profile page heads with. Unlike `detectOwnerKind` it does not read
 * the identity's keys (that is a read per owner), so it trusts the roster and the declared link
 * an identity wrote for itself.
 */

import type { Network } from '../constants'
import { orgNetworkName, parseDeclaredOrg } from '../org/gate'
import { profileFromDoc } from '../repo/profile'
import type { PlainDocument } from '../sdk'

const names = new Map<string, string>()
const keyOf = (network: Network, ownerId: string): string => `${network}:${ownerId}`

/**
 * Record what one list read of its `owners`: the names of those that are organizations (an `org`
 * roster on Platform and a profile declaring it for this network, named by the profile), and
 * none for the rest, so a name an organization dropped since is not kept.
 */
export function seedListedOrgs(network: Network, owners: readonly string[], rosters: readonly PlainDocument[], profiles: readonly PlainDocument[]): void {
  for (const owner of owners) names.delete(keyOf(network, owner))
  const withRoster = new Set(rosters.map((d) => String(d['$ownerId'] ?? '')))
  for (const doc of profiles) {
    const profile = profileFromDoc(doc)
    const name = profile.fields.displayName?.trim()
    if (!name || !withRoster.has(profile.owner)) continue
    if (!(profile.fields.links ?? []).some((l) => parseDeclaredOrg(l, orgNetworkName()) !== null)) continue
    names.set(keyOf(network, profile.owner), name)
  }
}

/** The organization name a list read for `ownerId`, or null (not an organization, or not read). */
export function listedOrgName(network: Network, ownerId: string): string | null {
  return names.get(keyOf(network, ownerId)) ?? null
}

/** Tests only. */
export function clearListedOrgs(): void {
  names.clear()
}
