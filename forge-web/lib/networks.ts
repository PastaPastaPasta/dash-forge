/**
 * The networks Forge has a deployment record for, and where each stands, for the Networks page
 * (`/networks`). Read from the bundled `forge-contracts/deployments/*.json`, the same files that
 * pick the contracts, so the page cannot drift from what the app and `dg` actually use.
 */

import { DEPLOYMENTS, forgeV2Ids, type DeploymentFile } from './deployments'

export type NetworkStanding = 'live' | 'not-yet'

export interface NetworkRow {
  /** Deployment key: `devnet-sakura`, `testnet`, `mainnet`. */
  readonly key: string
  /** `Devnet sakura`, `Testnet`, `Mainnet`. */
  readonly label: string
  readonly standing: NetworkStanding
  /** A test network: its DASH has no value and it may be reset. */
  readonly test: boolean
}

/** `Devnet sakura`, `Testnet`, `Mainnet`: a deployment key as a name. */
export function networkLabel(key: string): string {
  if (key.startsWith('devnet-')) return `Devnet ${key.slice('devnet-'.length)}`
  return key.charAt(0).toUpperCase() + key.slice(1)
}

function standingOf(file: DeploymentFile): NetworkStanding {
  return forgeV2Ids(file) === null ? 'not-yet' : 'live'
}

const ORDER: Readonly<Record<NetworkStanding, number>> = { live: 0, 'not-yet': 1 }
/** Within a standing: devnets, then testnet, then mainnet. */
const KIND = (key: string): number => (key === 'mainnet' ? 2 : key === 'testnet' ? 1 : 0)

/** Every recorded network a user can use (retired devnets left out): live ones first, then those Forge is not on yet. */
export function networkRows(deployments: Readonly<Record<string, DeploymentFile>> = DEPLOYMENTS): NetworkRow[] {
  return Object.entries(deployments)
    .filter(([, file]) => file.retired !== true)
    .map(([key, file]) => ({ key, label: networkLabel(key), standing: standingOf(file), test: key !== 'mainnet' }))
    .sort((a, b) => ORDER[a.standing] - ORDER[b.standing] || KIND(a.key) - KIND(b.key) || a.key.localeCompare(b.key))
}
