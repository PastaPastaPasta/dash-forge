/**
 * Repo cards on the landing page and Explore (QA wave bonsia, QW-045): a fork's default
 * description names its parent by identity id, which read as a raw 44-character string. The card
 * shortens ids the way the owner chip does, and keeps the full text in the title.
 */

import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/components/author', () => ({
  Author: ({ identityId, fallbackName }: { identityId: string; fallbackName?: string | null }) => <span data-owner={identityId} data-fallback={fallbackName ?? ''} />,
}))
vi.mock('@/lib/view/listed-orgs', () => ({ listedOrgName: (_n: string, id: string) => (id === 'ORG' ? 'W8 Walk Guild' : null) }))
vi.mock('next/link', () => ({ default: (props: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props} /> }))

import type { DiscoveredRepo } from '@/lib/view'
import { RepoCard, shortenIds } from './repo-card'
import { SHOWCASE, showcaseFor } from '@/lib/view/showcase'

describe('shortenIds', () => {
  it("shortens a fork's parent id and leaves the rest alone", () => {
    const text = 'fork of Gv6vLDkDqF4w6Kc4QvY9pZbN3sZ5aJmXxT1r2yH8uW6/forge-v2-demo'
    expect(shortenIds(text)).toBe('fork of Gv6vLD…yH8uW6/forge-v2-demo')
    expect(shortenIds('A small demo project')).toBe('A small demo project')
  })
})

describe('the showcase (QW-045)', () => {
  it('has a testnet entry, empty until its repos are pinned, and nothing on a network without one', () => {
    expect(Object.keys(SHOWCASE)).toEqual(['testnet'])
    expect(showcaseFor('testnet')).toEqual([])
    expect(showcaseFor('devnet-sakura')).toEqual([])
    expect(showcaseFor('mainnet')).toEqual([])
  })
})

// QW2-065: a card with one star read "1 stars".
describe('RepoCard star count', () => {
  const card = (stars: number): string => {
    const repo = { key: 'k', ownerId: 'o', name: 'n', slug: 'n', description: '', createdAt: 0, visibility: 'public', stars, issues: null, pushedAt: null } as unknown as DiscoveredRepo
    return renderToStaticMarkup(<RepoCard repo={repo} />).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
  }
  it('says "1 star" and "2 stars"', () => {
    expect(card(1)).toContain('1 star ')
    expect(card(1)).not.toContain('1 stars')
    expect(card(2)).toContain('2 stars')
  })
})

// Wave 8: an organization owner read as its short id on Landing and Explore cards.
describe('RepoCard owner', () => {
  const repo = { key: 'k', ownerId: 'ORG', name: 'n', slug: 'n', description: '', createdAt: 0, visibility: 'public', stars: null, issues: null, pushedAt: null } as unknown as DiscoveredRepo
  it("names an organization owner by the name its list read, with no read of its own", () => {
    expect(renderToStaticMarkup(<RepoCard repo={repo} />)).toContain('data-owner="ORG" data-fallback="W8 Walk Guild"')
  })
  it("leaves it out on the owner's own profile", () => {
    expect(renderToStaticMarkup(<RepoCard repo={repo} showOwner={false} />)).not.toContain('data-owner')
  })
})

describe('RepoCard badge', () => {
  const repo = { key: 'k', ownerId: 'o', name: 'very-long-repository-name', slug: 'very-long-repository-name', description: '', createdAt: 0, visibility: 'public', stars: null, issues: null, pushedAt: null } as unknown as DiscoveredRepo
  it('shows the Private badge only on private repos', () => {
    expect(renderToStaticMarkup(<RepoCard repo={{ ...repo, visibility: 'private' }} />)).toContain('>Private<')
    expect(renderToStaticMarkup(<RepoCard repo={repo} />)).not.toContain('>Private<')
  })

  it('renders an inline header badge cleanly without absolute positioning', () => {
    const html = renderToStaticMarkup(<RepoCard repo={repo} badge={<span data-testid="rank-badge">#1 · 5 stars</span>} />)
    expect(html).toContain('data-testid="rank-badge"')
    expect(html).toContain('#1 · 5 stars')
    expect(html).not.toContain('absolute')
  })
})
