import { describe, expect, it } from 'vitest'

import { foldedSignatureNote, provenanceLook } from './release-provenance'

const base = { altered: false, restored: false, lateTag: false, tagsProtected: true as boolean | null, sig: { kind: 'lightweight' } as const }
const unknownKey = { status: 'unverified', reason: 'unknown_key', format: 'openpgp', key: 'AB', signer: null } as const

describe('provenanceLook', () => {
  it('folds an intact release on a protected lightweight or unsigned tag: no warning for an unsigned tag', () => {
    expect(provenanceLook(base)).toBe('folded')
    expect(provenanceLook({ ...base, sig: { kind: 'unsigned' } })).toBe('folded')
    expect(provenanceLook({ ...base, sig: { kind: 'signed', state: { ...unknownKey, status: 'verified', reason: null, signer: 'M' } } })).toBe('folded')
  })
  it('folds from the first paint on protected tags while the signature is still read, so the card never opens then folds (w25)', () => {
    expect(provenanceLook({ ...base, sig: null })).toBe('folded')
    expect(provenanceLook({ ...base, sig: { kind: 'signed', state: 'checking' } })).toBe('folded')
    expect(provenanceLook({ ...base, sig: { kind: 'unknown' } })).toBe('folded')
  })
  it('stays open while protection is unknown', () => {
    expect(provenanceLook({ ...base, tagsProtected: null })).toBe('open')
    expect(provenanceLook({ ...base, tagsProtected: null, sig: null })).toBe('open')
  })
  it('notes in the folded line a signature still being read, or not read', () => {
    expect(foldedSignatureNote(null)).toBe('Checking the signature…')
    expect(foldedSignatureNote({ kind: 'signed', state: 'checking' })).toBe('Checking the signature…')
    expect(foldedSignatureNote({ kind: 'unknown' })).toBe('Signature not checked.')
    expect(foldedSignatureNote({ kind: 'lightweight' })).toBeNull()
    expect(foldedSignatureNote({ kind: 'unsigned' })).toBeNull()
    expect(foldedSignatureNote({ kind: 'signed', state: { ...unknownKey, status: 'verified', reason: null, signer: 'M' } })).toBeNull()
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
