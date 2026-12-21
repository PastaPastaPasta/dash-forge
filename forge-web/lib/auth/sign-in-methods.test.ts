import { describe, expect, it } from 'vitest'
import { signInMethods, walletLeads, type SignInContext } from './sign-in-methods'

const order = (ctx: Partial<SignInContext>): string[] =>
  signInMethods({ network: 'testnet', walletV2: true, creating: false, ...ctx }).map((m) => `${m.group}:${m.id}${m.recommended ? '*' : ''}`)

const TESTNET_LEADS = ['primary:wallet*', 'primary:create', 'primary:passkey', 'more:import', 'more:dg', 'advanced:raw-key']
const MAINNET_LEADS = ['primary:wallet*', 'primary:get-dashpay', 'primary:passkey', 'advanced:import', 'more:dg', 'advanced:create', 'advanced:raw-key']

describe('signInMethods', () => {
  it('testnet: the wallet (recommended), creating an identity and the passkey show; everything else is under Other ways', () => {
    expect(order({})).toEqual(TESTNET_LEADS)
  })

  it('mainnet: the wallet and the passkey show, with Get DashPay under the wallet; every recovery-phrase path is under Advanced', () => {
    expect(order({ network: 'mainnet' })).toEqual(MAINNET_LEADS)
  })

  it('the wallet still leads before the chain answers, or when it could not be read: the flow names what failed', () => {
    expect(order({ walletV2: null })).toEqual(TESTNET_LEADS)
    expect(order({ network: 'mainnet', walletV2: null })).toEqual(MAINNET_LEADS)
  })

  it('where the chain says App Connect v2 is not on offer, creating leads and there is no wallet tile (no older code to fall back on)', () => {
    expect(order({ walletV2: false })).toEqual(['primary:create*', 'primary:passkey', 'more:import', 'more:dg', 'advanced:raw-key'])
    expect(order({ network: 'mainnet', walletV2: false })).toEqual(['primary:create*', 'primary:passkey', 'advanced:import', 'more:dg', 'advanced:raw-key'])
  })

  it('on a devnet creating (recommended) leads and the wallet is under Other ways: released wallets carry no devnet settings', () => {
    expect(order({ network: 'devnet' })).toEqual(['primary:create*', 'primary:passkey', 'more:import', 'more:dg', 'more:wallet', 'advanced:raw-key'])
    expect(order({ network: 'devnet', walletV2: null })).toEqual(order({ network: 'devnet' }))
    expect(order({ network: 'devnet', walletV2: false })).toEqual(['primary:create*', 'primary:passkey', 'more:import', 'more:dg', 'advanced:raw-key'])
  })

  it('an unfinished creation comes first, and nothing is recommended meanwhile', () => {
    expect(order({ creating: true })).toEqual(['primary:resume-create', 'primary:wallet', 'primary:create', 'primary:passkey', 'more:import', 'more:dg', 'advanced:raw-key'])
    expect(order({ network: 'mainnet', creating: true })).toEqual([
      'primary:resume-create',
      'primary:wallet',
      'primary:get-dashpay',
      'primary:passkey',
      'advanced:import',
      'more:dg',
      'advanced:create',
      'advanced:raw-key',
    ])
  })

  it('the recovery phrase or identity file, dg, raw key paste and in-page create stay on every network', () => {
    for (const network of ['mainnet', 'testnet', 'devnet'] as const) {
      for (const walletV2 of [true, false, null]) {
        expect(order({ network, walletV2 }).map((m) => m.replace(/^\w+:|\*$/g, ''))).toEqual(expect.arrayContaining(['create', 'import', 'dg', 'raw-key']))
      }
    }
  })

  it('walletLeads: on mainnet and testnet unless the chain says v2 is not on offer, never on a devnet', () => {
    for (const network of ['mainnet', 'testnet'] as const) {
      expect(walletLeads({ network, walletV2: true })).toBe(true)
      expect(walletLeads({ network, walletV2: null })).toBe(true)
      expect(walletLeads({ network, walletV2: false })).toBe(false)
    }
    expect(walletLeads({ network: 'devnet', walletV2: true })).toBe(false)
  })
})
