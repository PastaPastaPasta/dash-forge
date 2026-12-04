import { ACTIVE_NETWORK, networkName, type NetworkConfig } from '../constants'

export const RELAY_ORIGIN = 'https://multisig.dashhq.org'

/**
 * Organizations are on exactly where the build's deployment record holds a registered forge-org
 * (`org` with status `registered`, in Forge's group: `ForgeIds.org`). That record is the only
 * switch: adding it turns every organization page, menu entry, badge and read on; without it
 * none of them run (parity with forge-core `org::enabled`).
 */
export function orgsEnabled(config: Pick<NetworkConfig, 'v2'>): boolean {
  return config.v2?.org !== undefined
}

/** What the organization page says where organizations are off. */
export function orgsOffMessage(config: Pick<NetworkConfig, 'network' | 'devnetName' | 'key'> = ACTIVE_NETWORK): string {
  return `Organizations are not available on ${networkName(config)} yet.`
}

/** The query that opens the Organizations page on its "New organization" step. */
export const NEW_ORG_PARAM = 'new'

/** Organizations, with the "New organization" step open (the header's New ▾ links here). */
export const NEW_ORG_HREF = `/org/?${NEW_ORG_PARAM}=1`

export function orgNetworkName(): string {
  return ACTIVE_NETWORK.key
}

export function multisigAppUrl(network = orgNetworkName()): string {
  return `${RELAY_ORIGIN}/?network=${encodeURIComponent(network)}`
}

export function declaredOrgLink(network: string, threshold: number, size: number): string {
  return `${RELAY_ORIGIN}/?network=${network}#org=${threshold}of${size}`
}

const decodedOrNull = (s: string): string | null => {
  try {
    return decodeURIComponent(s)
  } catch {
    return null
  }
}

export function parseDeclaredOrg(link: string, network: string): { threshold: number; size: number } | null {
  const m = /^https:\/\/multisig\.dashhq\.org\/\?network=([^#&]+)#org=(\d{1,2})of(\d{1,2})$/.exec(link.trim())
  if (!m || decodedOrNull(m[1] as string) !== network) return null
  const threshold = Number(m[2])
  const size = Number(m[3])
  return threshold >= 1 && threshold <= size && size <= 64 ? { threshold, size } : null
}

/** Whether `link` claims to declare an organization, whatever its network and counts. */
export const isDeclaredLink = (link: unknown): link is string => typeof link === 'string' && link.trim().startsWith(`${RELAY_ORIGIN}/`) && link.includes('#org=')
