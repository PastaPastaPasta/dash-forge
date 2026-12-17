import { describe, expect, it } from 'vitest'

import { exploreSubtitle } from './client'

describe('exploreSubtitle', () => {
  it('claims browser verification only when the Platform connection is trusted', () => {
    expect(exploreSubtitle('trusted', 'mainnet')).toBe('Verified in your browser on mainnet.')
    expect(exploreSubtitle('connecting', 'mainnet')).not.toContain('Verified')
    expect(exploreSubtitle('connecting', 'mainnet', 'retrying')).toBe('Could not reach mainnet — retrying.')
    expect(exploreSubtitle('connecting', 'mainnet', 'stopped')).toBe('Could not reach mainnet.')
    expect(exploreSubtitle('untrusted', 'mainnet')).toContain('proofs could not be verified')
    expect(exploreSubtitle('offline', 'mainnet')).toContain('Offline')
    expect(exploreSubtitle('clock', 'mainnet')).toContain('clock')
  })
})
