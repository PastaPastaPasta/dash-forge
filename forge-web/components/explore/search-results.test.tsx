// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { DiscoveredRepo } from '@/lib/view/discovery'
import { searchTerms } from '@/lib/view/search'

vi.mock('@/components/repo-card', () => ({
  RepoCard: ({ repo }: { repo: DiscoveredRepo }) => <a data-repo={repo.slug}>{repo.slug}</a>,
}))

const { SearchResults } = await import('./search-results')
type Props = Parameters<typeof SearchResults>[0]

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PROFILE = '7Ej2YTftCL23mVwvhviak8ZJMmpqcsVj7CU5KPxzyy4h'
const ORG = 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr'
const noop = (): void => {}
const repo = (slug: string): DiscoveredRepo => ({ key: slug, ownerId: ORG, name: slug, slug, description: '', createdAt: 0, visibility: 'public' })
const repos = (over: Partial<Props['repos']> = {}): Props['repos'] => ({
  rows: [],
  settled: true,
  firstPageRead: true,
  incomplete: false,
  loading: false,
  error: null,
  hasMore: false,
  loadMore: noop,
  reload: noop,
  ...over,
})
const profile = (over: Partial<Props['profile']> = {}): Props['profile'] => ({ id: null, settled: true, error: null, reload: noop, ...over })

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function render(q: string, over: Partial<Props> = {}): void {
  const props: Props = { terms: searchTerms(q), repos: repos(), profile: profile(), orgs: [], onClear: noop, ...over }
  act(() => root.render(<SearchResults {...props} />))
}

const status = (): string | null => host.querySelector('[role="status"]')?.textContent ?? null

it('lists the repo, and the exact-name profile as one result rather than a jump', () => {
  render('hello', { repos: repos({ rows: [repo('w8-hello')] }), profile: profile({ id: PROFILE }) })
  expect(host.querySelector('h2')?.textContent).toContain('Results for “hello”')
  expect(host.querySelector('[data-repo="w8-hello"]')).not.toBeNull()
  const link = host.querySelector<HTMLAnchorElement>('[data-testid="search-profile"] a')
  expect(link?.textContent).toBe('@hello')
  expect(link?.getAttribute('href')).toMatch(new RegExp(`^/u/?\\?id=${PROFILE}$`))
  expect(status()).toBeNull()
})

it('finds an organization by its name', () => {
  render('W8 Walk Guild', { orgs: [{ orgId: ORG, label: 'W8 Walk Guild' }] })
  const link = host.querySelector<HTMLAnchorElement>('[data-testid="search-orgs"] a')
  expect(link?.textContent).toBe('W8 Walk Guild')
  expect(link?.getAttribute('href')).toMatch(new RegExp(`^/org/?\\?id=${ORG}$`))
  expect(status()).toBeNull()
})

it('says "No results" with one next step, and never while a read is pending or failed', () => {
  const onClear = vi.fn()
  render('zz-nothing', { onClear })
  expect(status()).toBe('No results for “zz-nothing”. Clear search')
  act(() => host.querySelector<HTMLButtonElement>('[role="status"] button')!.click())
  expect(onClear).toHaveBeenCalledOnce()

  render('zz-nothing', { profile: profile({ settled: false }) })
  expect(status()).toBeNull()
  render('zz-nothing', { repos: repos({ error: 'node down' }) })
  expect(status()).toBeNull()
  expect(host.textContent).toContain('node down')
  render('zz-nothing', { profile: profile({ error: 'dpns down' }) })
  expect(status()).toBeNull()
  expect(host.querySelector('[data-testid="search-profile-failed"]')?.textContent).toContain('@zz-nothing')
})

it('lists repos before the profile, so an unrelated name never sits above my repo', () => {
  render('hello', { repos: repos({ rows: [repo('w8-hello')] }), profile: profile({ id: PROFILE }) })
  const order = [...host.querySelectorAll('[data-testid="search-repos"], [data-testid="search-profile"]')].map((e) => e.getAttribute('data-testid'))
  expect(order).toEqual(['search-repos', 'search-profile'])
})

it('retries the first index page (not "load more") when it failed, even with my repos listed', () => {
  const reload = vi.fn()
  const loadMore = vi.fn()
  render('hello', { repos: repos({ rows: [repo('w8-hello')], error: 'node down', firstPageRead: false, reload, loadMore }) })
  const buttons = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="search-repos"] button')]
  expect(buttons).toHaveLength(1)
  act(() => buttons[0]!.click())
  expect(reload).toHaveBeenCalledOnce()
  expect(loadMore).not.toHaveBeenCalled()
})

it('never says "No results" when my repos or the newest repos could not be read', () => {
  render('hello', { repos: repos({ incomplete: true }) })
  expect(status()).toBeNull()
  expect(host.querySelector('[data-testid="search-repos-incomplete"]')).not.toBeNull()
})

it('on mainnet (organizations off) says nothing about organizations', () => {
  render('W8 Walk Guild', { orgs: null })
  expect(host.querySelector('[data-testid="search-orgs"]')).toBeNull()
  expect(status()).toBe('No results for “W8 Walk Guild”. Clear search')
  expect(host.textContent).not.toMatch(/Organizations/)
})
