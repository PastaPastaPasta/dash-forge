// @vitest-environment jsdom
/** Compare's "Create pull request": offered between two branches with something to merge, and names both. */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const params: Record<string, string> = {}
const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => undefined, replace: () => undefined }) }))
vi.mock('@/hooks/use-route', () => ({ usePathname: () => '/repo/compare/', useSearchParams: () => new URLSearchParams() }))
vi.mock('@/hooks/use-query-param', async (orig) => ({ ...(await orig<typeof import('@/hooks/use-query-param')>()), useParam: (k: string) => params[k] ?? '' }))
vi.mock('@/components/repo/browse-boundary', () => ({ BrowseBoundary: ({ children }: { children: (reader: unknown, retry: () => void) => JSX.Element }) => children({}, () => undefined) }))
vi.mock('@/components/repo/repo-scaffold', () => ({ RepoVerification: () => null }))
vi.mock('@/components/repo/go-to-file', () => ({ GoToFileHotkey: () => null }))
vi.mock('@/components/repo/diff-view', () => ({ DiffView: () => null }))
vi.mock('@/components/repo/pull-tabs', () => ({ CommitList: () => null }))
vi.mock('@/lib/view/tip', async (orig) => ({ ...(await orig<typeof import('@/lib/view/tip')>()), resolveTip: async (_reader: unknown, oid: string) => ({ type: 'commit', oid }) }))
vi.mock('@/lib/view/compare', () => ({
  loadComparison: async (_reader: unknown, base: string, head: string) =>
    base === head ? { kind: 'identical' } : { kind: 'diff', mergeBase: base, diff: { changes: [], truncated: false }, commits: { commits: [], total: 1 } },
}))

import type { RepoHome } from '@/lib/view'
import { CompareContent } from './compare-content'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ref = (refName: string, oid: string) => ({ refName, refNameHash: '', state: { state: 'resolved', oid, author: 'O', createdAt: 1 } })
const home = {
  repo: { repoId: 'R', name: 'p', visibility: 'public' },
  defaultBranch: 'main',
  branches: [ref('refs/heads/main', BASE), ref('refs/heads/dev', HEAD), ref('refs/heads/tags/v1', HEAD)],
  tags: [ref('refs/tags/v2', HEAD)],
} as unknown as RepoHome

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  for (const k of Object.keys(params)) delete params[k]
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

async function createPr(p: Record<string, string>): Promise<HTMLAnchorElement | null> {
  Object.assign(params, p)
  act(() => root.render(<CompareContent home={home} addr={{ owner: 'o', name: 'p' }} />))
  for (let i = 0; i < 6; i++) await act(async () => Promise.resolve())
  return el.querySelector<HTMLAnchorElement>('[data-testid="compare-create-pr"]')
}

describe('Compare: Create pull request', () => {
  it('opens the new pull request form with both branches by their full names', async () => {
    const link = await createPr({ base: 'main', head: 'dev' })
    expect(link?.textContent).toContain('Create pull request')
    const url = new URL(link!.getAttribute('href')!, 'https://x.test')
    expect(url.pathname).toBe('/repo/pulls/new')
    expect(Object.fromEntries(url.searchParams)).toEqual({ owner: 'o', name: 'p', base: 'refs/heads/main', head: 'refs/heads/dev' })
  })

  it('keeps a branch named tags/… a branch', async () => {
    const link = await createPr({ base: 'main', head: 'refs/heads/tags/v1' })
    expect(new URL(link!.getAttribute('href')!, 'https://x.test').searchParams.get('head')).toBe('refs/heads/tags/v1')
  })

  it.each([
    ['a tag', { base: 'main', head: 'tags/v2' }],
    ['a commit', { base: 'main', head: HEAD }],
    ['the same branch', { base: 'main', head: 'main' }],
  ])('is not offered for %s', async (_what, p) => {
    expect(await createPr(p)).toBeNull()
    expect(el.textContent).toMatch(/changed|same commit/)
  })
})
