import { describe, expect, it } from 'vitest'

import { provenanceLook } from './release-provenance'

const base = { altered: false, restored: false, lateTag: false, tagsProtected: true as boolean | null, sig: { kind: 'lightweight' } as const }
const unknownKey = { status: 'unverified', reason: 'unknown_key', format: 'openpgp', key: 'AB', signer: null } as const

describe('provenanceLook', () => {
  it('folds an intact release on a protected lightweight or unsigned tag: no warning for an unsigned tag', () => {
    expect(provenanceLook(base)).toBe('folded')
    expect(provenanceLook({ ...base, sig: { kind: 'unsigned' } })).toBe('folded')
    expect(provenanceLook({ ...base, sig: { kind: 'signed', state: { ...unknownKey, status: 'verified', reason: null, signer: 'M' } } })).toBe('folded')
  })
  it('stays open while protection or the signature is unknown', () => {
    expect(provenanceLook({ ...base, tagsProtected: null })).toBe('open')
    expect(provenanceLook({ ...base, sig: null })).toBe('open')
    expect(provenanceLook({ ...base, sig: { kind: 'unknown' } })).toBe('open')
    expect(provenanceLook({ ...base, sig: { kind: 'signed', state: 'checking' } })).toBe('open')
  })
  it('cautions on unprotected tags, a moved-back or late tag, or a signature that fails', () => {
    expect(provenanceLook({ ...base, tagsProtected: false })).toBe('caution')
    expect(provenanceLook({ ...base, restored: true })).toBe('caution')
    expect(provenanceLook({ ...base, lateTag: true })).toBe('caution')
    expect(provenanceLook({ ...base, sig: { kind: 'signed', state: unknownKey } })).toBe('caution')
    expect(provenanceLook({ ...base, sig: { kind: 'signed', state: 'error' } })).toBe('caution')
  })
  it('is altered before anything else', () => {
    expect(provenanceLook({ ...base, altered: true, tagsProtected: false })).toBe('altered')
  })
})
