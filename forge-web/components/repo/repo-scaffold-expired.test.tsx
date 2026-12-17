import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { RepoScaffold } from './repo-scaffold'

let pathname = ''
let query = ''
let visibility: 'public' | 'private' = 'private'
vi.mock('next/link', () => ({ default: (props: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props} /> }))
vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(query),
}))
vi.mock('@/components/ui/network-badge', () => ({ isForgeDeployed: () => true }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ status: { phase: 'ready' } }) }))
vi.mock('@/hooks/use-repo', () => ({ useRepoHome: () => ({ ready: true, error: null, data: { repo: {}, backend: { kind: 'platform' } } }) }))
vi.mock('@/hooks/use-public-view', () => ({ usePublicView: () => [false] }))
vi.mock('@/hooks/use-private-home', () => ({ usePrivateHome: () => ({ home: { repo: { visibility } } }) }))
vi.mock('@/components/repo/repo-header', () => ({ RepoHeader: () => null }))

describe('expired private links', () => {
  it.each([
    ['/repo/blob/', 'path=~0011223344556677', '/repo/tree/', 'Browse files'],
    ['/repo/pull/', 'tab=files&number=7&ref=~0011223344556677', '/repo/pull/', 'Open pull request #7'],
    ['/repo/pull/', 'number=bogus&ref=~0011223344556677', '/repo/pulls/', 'Browse pull requests'],
    ['/repo/commit/', 'oid=~0011223344556677', '/repo/commits/', 'Browse commits'],
  ])('recovers %s (%s) without carrying any private parameters forward', (path, params, expected, label) => {
    pathname = path
    query = params
    const html = renderToStaticMarkup(<RepoScaffold addr={{ owner: 'alice', name: 'demo', repoId: 'R' }}>{() => null}</RepoScaffold>)
    const number = label.includes('#7') ? '&amp;number=7' : ''
    expect(html).toContain(`href="${expected}?owner=alice&amp;name=demo&amp;repo=R${number}"`)
    expect(html).toContain(label)
    expect(html).not.toContain('0011223344556677')
  })

  it.each([
    ['private', 'This private link expired', 'private file and branch names'],
    ['public', 'This link expired', 'members-only file and branch names'],
  ] as const)('names what a %s repo keeps out of links', (kind, title, body) => {
    visibility = kind
    pathname = '/repo/blob/'
    query = 'path=~0011223344556677'
    const html = renderToStaticMarkup(<RepoScaffold addr={{ owner: 'alice', name: 'demo', repoId: 'R' }}>{() => null}</RepoScaffold>)
    expect(html).toContain(`>${title}<`)
    expect(html).toContain(body)
    visibility = 'private'
  })
})
