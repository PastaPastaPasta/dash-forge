/** Organization owners named from a list's own composite, with no read per card. */

import { beforeEach, describe, expect, it } from 'vitest'

import { declaredOrgLink, orgNetworkName } from '../org/gate'
import { clearListedOrgs, listedOrgName, seedListedOrgs } from './listed-orgs'

const ORG = 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr'
const PERSON = 'Ehyw8VygZh5LjjYHUbKqgyJamgetiVPLFnJewrfmgQUs'
const roster = (owner: string) => ({ $ownerId: owner, threshold: 2 })
const profile = (owner: string, displayName: string, links: string[]) => ({ $id: `p-${owner}`, $ownerId: owner, displayName, links })

beforeEach(() => clearListedOrgs())

describe('seedListedOrgs', () => {
  it('names an owner with a roster and a profile declaring it an organization on this network', () => {
    seedListedOrgs('testnet', [ORG, PERSON], [roster(ORG)], [profile(ORG, ' W8 Walk Guild ', [declaredOrgLink(orgNetworkName(), 2, 2)])])
    expect(listedOrgName('testnet', ORG)).toBe('W8 Walk Guild')
  })

  it('names nobody without the roster, without the declared link, or for another network', () => {
    seedListedOrgs('testnet', [ORG, PERSON], [], [profile(PERSON, 'Alice', [declaredOrgLink(orgNetworkName(), 1, 1)])])
    seedListedOrgs('testnet', [ORG, PERSON], [roster(ORG)], [profile(ORG, 'Acme', ['https://acme.dev'])])
    expect(listedOrgName('testnet', PERSON)).toBeNull()
    expect(listedOrgName('testnet', ORG)).toBeNull()
    seedListedOrgs('testnet', [ORG, PERSON], [roster(ORG)], [profile(ORG, 'Acme', [declaredOrgLink('some-other-net', 1, 1)])])
    expect(listedOrgName('testnet', ORG)).toBeNull()
  })

  it('forgets a name a later read of the same owner no longer finds, and keeps owners it did not read', () => {
    seedListedOrgs('testnet', [ORG], [roster(ORG)], [profile(ORG, 'Acme', [declaredOrgLink(orgNetworkName(), 2, 2)])])
    seedListedOrgs('testnet', [PERSON], [], [])
    expect(listedOrgName('testnet', ORG)).toBe('Acme')
    seedListedOrgs('testnet', [ORG], [roster(ORG)], [profile(ORG, 'Acme', [])])
    expect(listedOrgName('testnet', ORG)).toBeNull()
  })
})
