import { afterEach, describe, expect, it } from 'vitest'

import { forgetPrivateNav, isExpiredToken, isSealedMembersRef, openParam, sealMembersRefs, sealParams, sealRepoUrls } from './private-nav'

const PRIVATE = { owner: 'alice', name: 'secret' }
const PUBLIC = { owner: 'alice', name: 'open' }

describe('private route params', () => {
  afterEach(forgetPrivateNav)

  it('a sealed repo carries tokens for path, ref and oid; other params and repos are untouched', () => {
    sealRepoUrls(PRIVATE)
    const sealed = sealParams(PRIVATE, { path: 'src/secret.rs', ref: 'feature/x', oid: 'ab'.repeat(20), number: '3' })
    expect(sealed['number']).toBe('3')
    for (const k of ['path', 'ref', 'oid']) {
      expect(sealed[k]).toMatch(/^~[0-9a-f]{16}$/)
    }
    expect(JSON.stringify(sealed)).not.toContain('secret')
    expect(openParam('path', sealed['path'] as string)).toBe('src/secret.rs')
    expect(sealParams(PRIVATE, { path: 'src/secret.rs' })['path']).toBe(sealed['path'])
    expect(sealParams(PUBLIC, { path: 'src/main.rs' })).toEqual({ path: 'src/main.rs' })
  })

  it('a token from another tab, or after a lock, opens nothing', () => {
    sealRepoUrls(PRIVATE)
    const token = sealParams(PRIVATE, { path: 'src/secret.rs' })['path'] as string
    forgetPrivateNav()
    expect(openParam('path', token)).toBe(token)
    expect(isExpiredToken('path', token)).toBe(true)
    // A public repo's file really named like a token, or another param, is left alone.
    expect(isExpiredToken('number', '~0123456789abcdef')).toBe(false)
    expect(openParam('path', 'src/main.rs')).toBe('src/main.rs')
    expect(isExpiredToken('path', 'src/main.rs')).toBe(false)
  })

  it('seals members-only branch, tag, compare, and tip-oid routes on a public repo while leaving public branches shareable', () => {
    const tip = 'cd'.repeat(20)
    sealMembersRefs(PUBLIC, ['refs/heads/embargo-fix', 'refs/tags/v1-embargo'], [tip])
    expect(isSealedMembersRef(PUBLIC, 'embargo-fix')).toBe(true)
    expect(isSealedMembersRef(PUBLIC, 'refs/heads/embargo-fix')).toBe(true)
    expect(isSealedMembersRef(PUBLIC, 'tags/v1-embargo')).toBe(true)
    expect(isSealedMembersRef(PUBLIC, tip.toUpperCase())).toBe(true)
    expect(isSealedMembersRef(PUBLIC, 'main')).toBe(false)

    // Public branch on the same public repo stays unsealed.
    expect(sealParams(PUBLIC, { ref: 'main', path: 'README.md' })).toEqual({ ref: 'main', path: 'README.md' })

    // Members-only branch seals both ref and path.
    const sealed = sealParams(PUBLIC, { ref: 'embargo-fix', path: 'cve/exploit.txt' })
    expect(sealed['ref']).toMatch(/^~[0-9a-f]{16}$/)
    expect(sealed['path']).toMatch(/^~[0-9a-f]{16}$/)
    expect(JSON.stringify(sealed)).not.toContain('embargo')
    expect(JSON.stringify(sealed)).not.toContain('exploit')
    expect(openParam('ref', sealed['ref'] as string)).toBe('embargo-fix')
    expect(openParam('path', sealed['path'] as string)).toBe('cve/exploit.txt')

    // Comparing a public base against a members-only head seals both compare params.
    const cmp = sealParams(PUBLIC, { base: 'main', head: 'embargo-fix' })
    expect(cmp['base']).toMatch(/^~[0-9a-f]{16}$/)
    expect(cmp['head']).toMatch(/^~[0-9a-f]{16}$/)

    // Commit view on a members-only tip oid seals oid.
    const commit = sealParams(PUBLIC, { oid: tip })
    expect(commit['oid']).toMatch(/^~[0-9a-f]{16}$/)

    // Vault lock wipes members-only ref tables too.
    forgetPrivateNav()
    expect(isSealedMembersRef(PUBLIC, 'embargo-fix')).toBe(false)
    expect(isSealedMembersRef(PUBLIC, tip)).toBe(false)
  })
})
