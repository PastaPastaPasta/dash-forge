import { afterEach, describe, expect, it } from 'vitest'

import {
  forgetPrivateNav,
  isExpiredToken,
  isSealedMembersRef,
  isSealedSelectedRef,
  isSealedView,
  openParam,
  sealMembersOids,
  sealMembersRefs,
  sealParams,
  sealRepoUrls,
} from './private-nav'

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

  it('seals a members-only branch named like a tag, in full or by its bare name', () => {
    sealMembersRefs(PUBLIC, ['refs/heads/tags/secret'], [], [], ['refs/heads/main', 'refs/tags/v1'])
    expect(isSealedMembersRef(PUBLIC, 'refs/heads/tags/secret')).toBe(true)
    expect(isSealedMembersRef(PUBLIC, 'tags/secret')).toBe(true)
    expect(isSealedMembersRef(PUBLIC, 'tags/v1')).toBe(false)
    expect(sealParams(PUBLIC, { base: 'main', head: 'refs/heads/tags/secret' })['head']).not.toContain('secret')
  })

  it('seals ?branch= by the branch it names, even one named like a tag (tags/x)', () => {
    sealMembersRefs(PUBLIC, ['refs/heads/tags/secret', 'refs/heads/embargo-fix'], [])
    expect(sealParams(PUBLIC, { oid: 'ab'.repeat(20), branch: 'tags/secret' })['branch']).not.toBe('tags/secret')
    expect(sealParams(PUBLIC, { oid: 'ab'.repeat(20), branch: 'embargo-fix' })['branch']).not.toBe('embargo-fix')
    expect(sealParams(PUBLIC, { oid: 'ab'.repeat(20), branch: 'main' })['branch']).toBe('main')
  })

  it('seals members-only branch, tag, compare, ancestry, and tip/historical OID routes on a public repo while leaving public branches shareable', () => {
    const tip = 'cd'.repeat(20)
    const older = 'ab'.repeat(20)
    const nextTip = 'ef'.repeat(20)
    sealMembersRefs(PUBLIC, ['refs/heads/embargo-fix', 'refs/tags/v1-embargo'], [tip])
    expect(isSealedMembersRef(PUBLIC, 'embargo-fix')).toBe(true)
    expect(isSealedMembersRef(PUBLIC, 'heads/embargo-fix')).toBe(true)
    expect(isSealedMembersRef(PUBLIC, 'refs/heads/embargo-fix')).toBe(true)
    expect(isSealedMembersRef(PUBLIC, 'embargo-fix~5')).toBe(true)
    expect(isSealedMembersRef(PUBLIC, 'heads/embargo-fix^2')).toBe(true)
    expect(isSealedMembersRef(PUBLIC, 'tags/v1-embargo')).toBe(true)
    expect(isSealedMembersRef(PUBLIC, tip.toUpperCase())).toBe(true)
    expect(isSealedMembersRef(PUBLIC, tip.slice(0, 9))).toBe(true)
    expect(isSealedMembersRef(PUBLIC, 'main')).toBe(false)

    // Public branch on the same public repo stays unsealed.
    expect(sealParams(PUBLIC, { ref: 'main', path: 'README.md' })).toEqual({ ref: 'main', path: 'README.md' })

    // Members-only branch (including `heads/` and ancestry) seals both ref and path.
    for (const ref of ['embargo-fix', 'heads/embargo-fix', 'embargo-fix~2']) {
      const sealed = sealParams(PUBLIC, { ref, path: 'cve/exploit.txt' })
      expect(sealed['ref']).toMatch(/^~[0-9a-f]{16}$/)
      expect(sealed['path']).toMatch(/^~[0-9a-f]{16}$/)
      expect(JSON.stringify(sealed)).not.toContain('embargo')
      expect(JSON.stringify(sealed)).not.toContain('exploit')
      expect(openParam('ref', sealed['ref'] as string)).toBe(ref)
      expect(openParam('path', sealed['path'] as string)).toBe('cve/exploit.txt')
    }

    // Comparing a public base against a members-only head seals both compare params.
    const cmp = sealParams(PUBLIC, { base: 'main', head: 'embargo-fix~1' })
    expect(cmp['base']).toMatch(/^~[0-9a-f]{16}$/)
    expect(cmp['head']).toMatch(/^~[0-9a-f]{16}$/)

    // Pinned views (such as after pressing `y` on a members-only branch or opening a historical
    // commit's file) remain sealed for both external-image gating and links.
    expect(isSealedSelectedRef(PUBLIC, { ref: undefined, pinned: tip })).toBe(true)
    expect(isSealedView(PUBLIC, 'public', { ref: undefined, pinned: tip })).toBe(true)
    expect(isSealedView(PUBLIC, 'public', { ref: { audience: 'members' }, pinned: undefined })).toBe(true)
    expect(isSealedView(PUBLIC, 'public', { ref: { audience: undefined }, pinned: undefined })).toBe(false)

    // Historical OIDs accumulated while browsing stay sealed, and a push that replaces the branch
    // tip does NOT drop the previous tip from the sealed OID set.
    sealMembersOids(PUBLIC, [older])
    sealMembersRefs(PUBLIC, ['refs/heads/embargo-fix'], [nextTip])
    expect(isSealedMembersRef(PUBLIC, older)).toBe(true)
    expect(isSealedMembersRef(PUBLIC, tip)).toBe(true)
    expect(isSealedMembersRef(PUBLIC, nextTip)).toBe(true)
    const oldCommitFile = sealParams(PUBLIC, { path: 'cve/exploit.txt', ref: older })
    expect(oldCommitFile['path']).toMatch(/^~[0-9a-f]{16}$/)
    expect(oldCommitFile['ref']).toMatch(/^~[0-9a-f]{16}$/)

    // Public tip OIDs passed to sealMembersRefs are never sealed (even if a new members-only branch
    // starts at main's tip or a commit is later published to main), keeping public permalinks shareable.
    const mainTip = '11'.repeat(20)
    sealMembersRefs(PUBLIC, ['refs/heads/embargo-fix'], [nextTip, mainTip], [mainTip])
    expect(isSealedMembersRef(PUBLIC, mainTip)).toBe(false)
    expect(isSealedView(PUBLIC, 'public', { ref: undefined, pinned: mainTip })).toBe(false)
    expect(sealParams(PUBLIC, { ref: mainTip, path: 'README.md' })).toEqual({ ref: mainTip, path: 'README.md' })
    // Publishing a previously-members-only tip to a public branch unseals that OID.
    sealMembersRefs(PUBLIC, ['refs/heads/embargo-fix'], [], [nextTip])
    expect(isSealedMembersRef(PUBLIC, nextTip)).toBe(false)

    // Deleting the last members-only ref clears ref-name registration while keeping seen OIDs sealed
    // until vault lock.
    sealMembersRefs(PUBLIC, [], [])
    expect(isSealedMembersRef(PUBLIC, 'embargo-fix')).toBe(false)
    expect(isSealedMembersRef(PUBLIC, older)).toBe(true)

    // Vault lock wipes members-only ref and OID tables completely.
    forgetPrivateNav()
    expect(isSealedMembersRef(PUBLIC, 'embargo-fix')).toBe(false)
    expect(isSealedMembersRef(PUBLIC, tip)).toBe(false)
    expect(isSealedMembersRef(PUBLIC, older)).toBe(false)
  })

  it('matches 4-to-6 char OID prefixes and preserves branch/tag namespaces', () => {
    const secretOid = 'deadbeef'.repeat(5)
    sealMembersRefs(
      PUBLIC,
      ['refs/tags/release', 'refs/heads/secret-branch'],
      [secretOid],
      [],
      ['refs/heads/release', 'refs/heads/dead'],
    )
    // 4-to-6 char OID prefixes accepted by selectRef/resolveCommitOid are sealed.
    expect(isSealedMembersRef(PUBLIC, 'deadbe')).toBe(true)
    expect(isSealedSelectedRef(PUBLIC, { ref: undefined, pinned: 'deadbe' })).toBe(true)
    expect(isSealedMembersRef(PUBLIC, 'deadb')).toBe(true)
    // A public branch literally named `dead` shadows the 4-char OID prefix, matching selectRef.
    expect(isSealedMembersRef(PUBLIC, 'dead')).toBe(false)
    expect(isSealedMembersRef(PUBLIC, 'heads/dead')).toBe(false)
    // Explicit branch vs tag namespace: public branch `refs/heads/release` stays shareable even
    // when a members-only tag `refs/tags/release` shares the bare name.
    expect(isSealedMembersRef(PUBLIC, 'refs/heads/release')).toBe(false)
    expect(isSealedMembersRef(PUBLIC, 'heads/release')).toBe(false)
    expect(isSealedMembersRef(PUBLIC, 'release')).toBe(false)
    expect(isSealedMembersRef(PUBLIC, 'refs/tags/release')).toBe(true)
    expect(isSealedMembersRef(PUBLIC, 'tags/release')).toBe(true)
    // Explicit tag does not match a members-only branch of the same name.
    expect(isSealedMembersRef(PUBLIC, 'tags/secret-branch')).toBe(false)
    expect(isSealedMembersRef(PUBLIC, 'heads/secret-branch')).toBe(true)
    expect(isSealedMembersRef(PUBLIC, 'secret-branch')).toBe(true)
  })
})
