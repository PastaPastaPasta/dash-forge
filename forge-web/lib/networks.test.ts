import { describe, expect, it } from 'vitest'

import { DEPLOYMENTS } from './deployments'
import { networkRows } from './networks'

const registered = { status: 'registered', contractId: 'x' }
const live = { v2: { forgeCore: registered, forgeCollab: registered, forgeCommunity: registered, contractGroupId: 'g' } }

describe('networkRows', () => {
  it('lists live networks first, then those not deployed yet, and leaves retired devnets out', () => {
    const rows = networkRows({
      mainnet: {},
      'devnet-old': { ...live, retired: true },
      testnet: {},
      'devnet-new': live,
    })
    expect(rows.map((r) => [r.label, r.standing, r.test])).toEqual([
      ['Devnet new', 'live', true],
      ['Testnet', 'not-yet', true],
      ['Mainnet', 'not-yet', false],
    ])
  })

  it('counts a half-finished deploy as not deployed', () => {
    const rows = networkRows({ testnet: { v2: { forgeCore: registered } } })
    expect(rows[0]?.standing).toBe('not-yet')
  })

  it('has a row for every bundled deployment file that is not retired', () => {
    const current = Object.entries(DEPLOYMENTS).filter(([, f]) => f.retired !== true).map(([k]) => k)
    expect(networkRows().map((r) => r.key).sort()).toEqual(current.sort())
    expect(current).toEqual(expect.arrayContaining(['mainnet', 'testnet']))
  })
})
