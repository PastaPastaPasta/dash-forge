import { describe, expect, it } from 'vitest'

import { backLabel, safeNext, syncSettingsHref } from './settings-links'

describe('safeNext', () => {
  it('keeps a route of this site, query and fragment included', () => {
    expect(safeNext('/org/?id=Org1&join=c1')).toBe('/org/?id=Org1&join=c1')
    expect(safeNext('/org/#members')).toBe('/org/#members')
  })

  it.each([null, undefined, '', 'org/', 'https://evil.example/', '//evil.example/x', '/\\evil.example', '/\\/evil.example', 'javascript:alert(1)', '/org/\n//evil.example', ' /org/', '/..//evil.example', '/%2e%2e//evil.example', '/org/..//evil.example/'])('refuses %j', (raw) => {
    expect(safeNext(raw)).toBeNull()
  })
})

describe('syncSettingsHref', () => {
  it('opens the sync note and carries the way back', () => {
    expect(syncSettingsHref('/org/?id=Org1&join=c1')).toBe('/settings/storage/?next=%2Forg%2F%3Fid%3DOrg1%26join%3Dc1#sync')
    expect(syncSettingsHref()).toBe('/settings/storage/#sync')
    expect(syncSettingsHref('https://evil.example/')).toBe('/settings/storage/#sync')
  })
})

describe('backLabel', () => {
  it('names where it goes', () => {
    expect(backLabel('/org/?id=Org1&join=c1')).toBe('Back to the invitation')
    expect(backLabel('/org/?id=Org1')).toBe('Back to your organization')
    expect(backLabel('/org/')).toBe('Back to Organizations')
    expect(backLabel('/repo/?owner=a&name=b')).toBe('Back to the page you were on')
  })
})
