/**
 * Where a build's network gets test DASH (OD-12). Nothing is sponsored: these are other people's
 * faucets, linked and never proxied.
 *
 * - devnet: the devnet's own faucet (`faucet.<name>.networks.dash.org`);
 * - testnet: the Dash Core Group faucet first, then `faucet.thepasta.org` as the second source;
 * - mainnet: none (real DASH).
 */

import { ACTIVE_NETWORK, type NetworkConfig } from './constants'

export const TESTNET_FAUCETS: readonly string[] = ['https://faucet.testnet.networks.dash.org', 'https://faucet.thepasta.org']

/** Every faucet link for `config`, best first; empty on mainnet. */
export function faucetUrls(config: Pick<NetworkConfig, 'network' | 'devnetName'> = ACTIVE_NETWORK): readonly string[] {
  if (config.network === 'devnet') return config.devnetName === null ? [] : [`https://faucet.${config.devnetName}.networks.dash.org`]
  if (config.network === 'testnet') return TESTNET_FAUCETS
  return []
}

/** The faucets whose page opens its form with `?address=` (and `?amount=`) filled in. */
const FILLS_ADDRESS: ReadonlySet<string> = new Set(['https://faucet.thepasta.org'])

/** Whether `url`'s faucet takes the address in its link. */
export function fillsAddress(url: string): boolean {
  return FILLS_ADDRESS.has(url)
}

/**
 * What the one-tap faucet button asks for (DASH): enough for a new identity's whole walk (repos,
 * pushes, settings sync, an organization's deposit and joins), where 0.05 ran out before orgs.
 * faucet.thepasta.org pays up to 10 per request with its light check (`/api/status`
 * `amountLimits.turnstileAbove`; 100 with a full captcha).
 */
export const FAUCET_REQUEST_DASH = 0.2

/** `url` with `address` and `amountDash` in the query, for a faucet that {@link fillsAddress}. */
export function faucetFillUrl(url: string, address: string, amountDash: number): string {
  const u = new URL(url)
  u.searchParams.set('address', address)
  u.searchParams.set('amount', String(amountDash))
  return u.href
}

/** What a link reads as: the host (`faucet.thepasta.org`). */
export function faucetHost(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/\/+$/, '')
}
