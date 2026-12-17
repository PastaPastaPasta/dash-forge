/**
 * Permalinks (F-5): the link a browse view copies pins the commit, travels as a GitHub-style short
 * URL the 404 shim expands back to the same view (with its `#L` range), and never puts a private
 * repo's decrypted path into an address.
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(), useRouter: () => ({ replace: () => undefined }) }))

import { RESERVED_SEGMENTS, shortUrlShimScript } from '@/lib/short-url'
import { forgetPrivateNav, sealMembersOids, sealMembersRefs, sealRepoUrls } from '@/lib/view/private-nav'
import { permalinkPath, pinnedHref } from './permalink'

const OID = '0123456789abcdef0123456789abcdef01234567'
const ALICE = { owner: 'alice', name: 'project' }

/** A route's pathname, params (order- and encoding-independent) and fragment. */
function route(href: string | null): { path: string; params: Record<string, string>; hash: string } | null {
  if (href === null) return null
  const u = new URL(href, 'https://x.invalid')
  return { path: u.pathname, params: Object.fromEntries(u.searchParams), hash: u.hash }
}

/**
 * Open `pathname` + `hash` as a browser would: the URL parser resolves the path (dot segments
 * included), then a static host serves 404.html, whose shim rewrites it.
 */
function viaShim(pathname: string, hash = ''): string | null {
  const resolved = new URL(pathname, 'https://x.invalid').pathname
  const replaced: string[] = []
  const location = { pathname: resolved, search: '', hash, replace: (to: string) => replaced.push(to) }
  new Function('location', 'document', shortUrlShimScript(''))(location, { documentElement: { setAttribute: () => undefined } })
  return replaced[0] ?? null
}

describe('permalinkPath', () => {
  it('is the short blob URL at the commit, and the shim expands it to the pinned route', () => {
    const short = permalinkPath(ALICE, 'blob', OID, 'src/a b.rs', false) as string
    expect(short).toBe(`/alice/project/blob/${OID}/src/a%20b.rs`)
    // The `#L` range survives the rewrite, so the expanded page selects and scrolls to it.
    expect(route(viaShim(short, '#L10-L20'))).toEqual(route(`${pinnedHref(ALICE, 'blob', OID, 'src/a b.rs', false)}#L10-L20`))
  })

  it('pins a directory, and the repo root, the same way', () => {
    expect(permalinkPath(ALICE, 'tree', OID, 'crates/core', false)).toBe(`/alice/project/tree/${OID}/crates/core`)
    expect(route(viaShim(permalinkPath(ALICE, 'tree', OID, '', false) as string))).toEqual(route(pinnedHref(ALICE, 'tree', OID, '', false)))
  })

  it('keeps the canonical route for an address the short form cannot carry', () => {
    // A `?repo=` pin, and an owner that is one of the app's own routes.
    for (const addr of [{ ...ALICE, repoId: 'R' }, { owner: RESERVED_SEGMENTS[0] as string, name: 'x' }]) {
      const link = permalinkPath(addr, 'blob', OID, 'a.rs', false)
      expect(link).toBe(pinnedHref(addr, 'blob', OID, 'a.rs', false))
      expect(link).toContain(`ref=${OID}`)
    }
  })

  it('gives an owner written as a full DPNS name (`alice.dash`) the short form, which expands back (L-82)', () => {
    const addr = { owner: 'alice.dash', name: 'project' }
    const short = permalinkPath(addr, 'blob', OID, 'a.rs', false) as string
    expect(short).toBe(`/alice.dash/project/blob/${OID}/a.rs`)
    expect(route(viaShim(short))).toEqual(route(pinnedHref(addr, 'blob', OID, 'a.rs', false)))
  })

  it('keeps the canonical route for a path with a `.` or `..` segment (a browser would resolve it into another repo)', () => {
    const path = 'src/../../../../../bob/x'
    // As a short URL, the browser would open bob/x instead.
    expect(route(viaShim(`/alice/project/blob/${OID}/${path}`))?.params).toMatchObject({ owner: 'bob', name: 'x' })
    const link = permalinkPath(ALICE, 'blob', OID, path, false) as string
    expect(route(link)).toEqual(route(pinnedHref(ALICE, 'blob', OID, path, false)))
    expect(route(link)?.params['path']).toBe(path)
  })

  it('never puts a private repo’s file name in the link', () => {
    const secret = { owner: 'bob', name: 'vault' }
    // A private repo whose URLs are not sealed (the vault just locked): no link at all.
    expect(permalinkPath(secret, 'blob', OID, 'plans/secret.md', true)).toBeNull()
    expect(pinnedHref(secret, 'blob', OID, 'plans/secret.md', true)).toBeNull()
    sealRepoUrls(secret)
    for (const link of [permalinkPath(secret, 'blob', OID, 'plans/secret.md', true), pinnedHref(secret, 'blob', OID, 'plans/secret.md', true)]) {
      expect(link).not.toContain('secret.md')
      const parsed = route(link)
      expect(parsed?.path).toBe('/repo/blob/')
      expect(parsed?.params['path']).toMatch(/^~[0-9a-f]{16}$/)
      expect(parsed?.params['ref']).toMatch(/^~[0-9a-f]{16}$/)
    }
  })

  it('pins the repo home to the home route, so `y` keeps the README', () => {
    expect(route(pinnedHref(ALICE, 'home', OID, '', false))).toEqual({ path: '/repo/', params: { owner: 'alice', name: 'project', ref: OID }, hash: '' })
  })

  it('seals permalinks for a members-only branch commit on a public repo', () => {
    const pub = { owner: 'alice', name: 'mixed' }
    const membersTip = 'fe'.repeat(20)
    sealMembersRefs(pub, ['refs/heads/embargo-fix'], [membersTip])
    try {
      const link = permalinkPath(pub, 'blob', membersTip, 'cve/exploit.txt', true)
      expect(link).not.toBeNull()
      expect(link).not.toContain('exploit.txt')
      expect(link).not.toContain(membersTip)
      const parsed = route(link)
      expect(parsed?.path).toBe('/repo/blob/')
      expect(parsed?.params['path']).toMatch(/^~[0-9a-f]{16}$/)
      expect(parsed?.params['ref']).toMatch(/^~[0-9a-f]{16}$/)
      // Peeled annotated tag or historical commit OID registered via `sealMembersOids` also gets a sealed permalink.
      const peeledCommit = 'dc'.repeat(20)
      sealMembersOids(pub, [peeledCommit])
      const peeledLink = permalinkPath(pub, 'blob', peeledCommit, 'cve/exploit.txt', true)
      expect(peeledLink).not.toBeNull()
      expect(peeledLink).not.toContain('exploit.txt')
      expect(route(peeledLink)?.params['ref']).toMatch(/^~[0-9a-f]{16}$/)

      // An unregistered historical commit on a members-only view fails closed rather than leaking a short URL.
      expect(permalinkPath(pub, 'blob', OID, 'cve/exploit.txt', true)).toBeNull()
    } finally {
      forgetPrivateNav()
    }
  })
})
