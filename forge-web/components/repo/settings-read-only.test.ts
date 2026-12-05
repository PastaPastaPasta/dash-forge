/** The note above a repo's Settings: read-only for outsiders, requests for the owning organization's members. */

import { describe, expect, it } from 'vitest'

import { ORG_REQUESTS_TEXT, settingsReadOnlyText } from './settings-read-only'

describe('settingsReadOnlyText', () => {
  it('tells a signed-in member of the owning organization that changes become requests, not that the page is read-only', () => {
    for (const role of [null, 'writer', 'reader'] as const) {
      const text = settingsReadOnlyText({ kind: 'signedIn', role }, true)
      expect(text).toBe(ORG_REQUESTS_TEXT)
      expect(text).not.toMatch(/read-only/)
    }
  })

  it('shows a maintainer nothing, organization or not', () => {
    expect(settingsReadOnlyText({ kind: 'signedIn', role: 'maintainer' }, true)).toBeNull()
    expect(settingsReadOnlyText({ kind: 'signedIn', role: 'maintainer' })).toBeNull()
  })

  it('keeps the read-only note for an outsider and for anyone not signed in', () => {
    expect(settingsReadOnlyText({ kind: 'signedIn', role: null })).toMatch(/read-only: only its maintainers can change them/)
    expect(settingsReadOnlyText({ kind: 'signedOut' }, true)).toMatch(/Sign in as one of its maintainers/)
    expect(settingsReadOnlyText({ kind: 'locked', owner: false }, true)).toMatch(/Unlock to change them/)
  })
})
