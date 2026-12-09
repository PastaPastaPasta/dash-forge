import { describe, expect, it } from 'vitest'
import { passkeyUserName } from './vault'

describe('passkeyUserName', () => {
  it('is the DPNS name as people know it', () => {
    expect(passkeyUserName('alice.dash', '9r27eDsuXEqoMNymW1A2MKFrpBhzSkepVKwXrGzq9dUD')).toBe('alice.dash')
  })
  it('falls back to the short identity id when the identity has no name', () => {
    expect(passkeyUserName(null, '9r27eDsuXEqoMNymW1A2MKFrpBhzSkepVKwXrGzq9dUD')).toBe('9r27eDs…q9dUD')
    expect(passkeyUserName(undefined, '9r27eDsuXEqoMNymW1A2MKFrpBhzSkepVKwXrGzq9dUD')).toBe('9r27eDs…q9dUD')
  })
  it('is the site name before any identity exists', () => {
    expect(passkeyUserName(null, '')).toBe('Dash Forge')
    expect(passkeyUserName(null)).toBe('Dash Forge')
  })
})
