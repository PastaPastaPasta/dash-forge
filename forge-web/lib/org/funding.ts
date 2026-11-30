/**
 * Funding a new organization (§12.5 step 2) with the same Core plumbing identity creation uses
 * (`lib/auth/asset-lock`): the deposit goes to the member phrase's registration key, is turned into
 * an asset lock, and the lock's InstantSend (or chain) proof registers the organization.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'

import { buildAssetLock, coreEndpoints, currentHeight, sendAndProveLock, waitForDeposit, wifBytes } from '../auth/asset-lock'
import { platformClh } from '../auth/create-identity'
import { deriveAt } from '../auth/hd'
import type { Network } from '../constants'
import { registrationPath, type Funding } from './grow-service'
import { hex, unhex } from './util'

/** What a new organization's deposit must hold (duffs): its identity, keys and first writes. */
export const ORG_DEPOSIT_DUFFS = 2_000_000
/** What the faucet button asks for (DASH). */
export const ORG_DEPOSIT_DASH = 0.05

export function coreFunding(sdk: EvoSDK, network: Network, networkKey: string, phrase: string): Funding {
  const ep = coreEndpoints(network)
  return {
    async key(index) {
      const k = await deriveAt(phrase, registrationPath(networkKey, index), network)
      return { address: k.address, wif: k.wif, privateKey: wifBytes(k.wif) }
    },
    startHeight: () => currentHeight(ep),
    async lock(address, privateKey, from, onSeen) {
      const utxos = await waitForDeposit(ep, address, ORG_DEPOSIT_DUFFS, { from, ...(onSeen ? { onSeen } : {}) })
      const lock = buildAssetLock(utxos, privateKey)
      return { txid: lock.txid, raw: hex(lock.raw) }
    },
    async prove(lock, onStatus) {
      const p = await sendAndProveLock(ep, { txid: lock.txid, raw: unhex(lock.raw) }, () => platformClh(sdk), onStatus ? { onStatus } : {})
      return p.type === 'instant' ? { type: 'instant', islock: p.islock, raw: p.raw, vout: 0 } : { type: 'chain', height: p.height, txid: p.txid, vout: 0 }
    },
  }
}
