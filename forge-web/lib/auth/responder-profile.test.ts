import type { EvoSDK } from '@dashevo/evo-sdk'
import { describe, expect, it } from 'vitest'

import { responderProfile, responderWarnings } from './responder-profile'

const ALICE = 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr'
const MALLORY = 'CJao2MVHL4x3f2Ko2xTUibnZ8G1t9exTPtvJnCbHAgDH'

describe('who answered: the confirmation warnings', () => {
  it('says nothing for a named identity this device knows, however new the name', () => {
    expect(responderWarnings({ identityId: ALICE, name: 'alice.dash' }, [ALICE])).toEqual([])
    expect(responderWarnings({ identityId: ALICE, name: 'a1ice.dash' }, [])).toEqual([])
  })

  it('flags an identity other than the one this device holds, first', () => {
    const w = responderWarnings({ identityId: MALLORY, name: null }, [ALICE])
    expect(w[0]).toMatch(/Not the identity this browser already knows/)
    expect(w).toHaveLength(2)
  })

  it('flags no username', () => {
    expect(responderWarnings({ identityId: ALICE, name: null }, [])[0]).toMatch(/no username/)
  })
})

describe('who answered: the name shown', () => {
  it('is the contested name when the identity also holds others', async () => {
    const doc = (label: string, at: number) => ({ toJSON: () => ({ label, normalizedParentDomainName: 'dash', records: { identity: ALICE }, $createdAt: at }) })
    const sdk = { documents: { query: async () => new Map([['1', doc('pa5ta', 2)], ['2', doc('pasta', 1)]]) }, version: () => 14 } as unknown as EvoSDK
    const p = await responderProfile(sdk, ALICE, 'devnet', [ALICE])
    expect(p.name).toBe('pasta.dash')
    expect(p.namedAt).toBe(1)
  })
})
