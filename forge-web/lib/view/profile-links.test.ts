/** Profile addresses (D-222) and link labels. */

import { describe, expect, it } from 'vitest'

import { declaredOrgLink, orgNetworkName } from '../org/gate'
import { declaredOrg, identityHref, linkLabel, shownProfileLinks } from './profile-links'

describe('identityHref', () => {
  it('addresses a profile and its follow lists by identity id', () => {
    expect(identityHref('abc')).toBe('/u/?id=abc')
    expect(identityHref('abc', 'followers')).toBe('/u/followers/?id=abc')
    expect(identityHref('abc', 'following')).toBe('/u/following/?id=abc')
  })
})

describe('linkLabel', () => {
  it('drops the scheme and a lone trailing slash', () => {
    expect(linkLabel('https://alice.dev/')).toBe('alice.dev')
    expect(linkLabel('https://alice.dev/blog/')).toBe('alice.dev/blog/')
    expect(linkLabel('https://mastodon.social/@alice')).toBe('mastodon.social/@alice')
  })
})

describe('declaredOrg', () => {
  it("reads an organization's signers from its declared link for this network, else null", () => {
    expect(declaredOrg(['https://acme.dev', declaredOrgLink(orgNetworkName(), 2, 3)])).toEqual({ threshold: 2, size: 3 })
    expect(declaredOrg(['https://acme.dev', declaredOrgLink('some-other-net', 2, 3)])).toBeNull()
    expect(declaredOrg([])).toBeNull()
  })
})

describe('shownProfileLinks', () => {
  it("hides an organization's declared link and keeps the rest", () => {
    expect(shownProfileLinks(['https://acme.dev', 'https://multisig.dashhq.org/?network=testnet#org=2of2', 'https://multisig.dashhq.org/'])).toEqual([
      'https://acme.dev',
      'https://multisig.dashhq.org/',
    ])
  })
})
