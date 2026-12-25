// @vitest-environment jsdom
/** A large repo's code search asks before it reads: Search is the yes while the card that says how much is showing. */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const build = vi.hoisted(() => vi.fn(() => new Promise(() => undefined)))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => undefined, replace: () => undefined }) }))
vi.mock('@/components/repo/browse-boundary', () => ({ BrowseBoundary: ({ children }: { children: (reader: unknown, retry: () => void) => JSX.Element }) => children({}, () => undefined) }))
vi.mock('@/components/repo/resolved-tip', () => ({ ResolvedTip: ({ children }: { children: (tip: unknown) => JSX.Element }) => children({ type: 'commit', oid: 'a'.repeat(40) }) }))
vi.mock('@/components/repo/ref-switcher', () => ({ RefSwitcher: () => null, RefDeletedState: () => null, unknownRefState: () => null }))
vi.mock('@/lib/view/code-index', async (orig) => ({
  ...(await orig<typeof import('@/lib/view/code-index')>()),
  codeSearchTarget: () => ({ scope: 's', tip: 'a'.repeat(40), ref: 'main', defaultBranch: true, persist: true }),
  openCodeIndex: async () => ({ state: 'none' }),
  latestCodeIndex: async () => null,
  planCodeIndex: async () => ({ files: [], toRead: [{}], readPaths: 5174, readBytes: 31_000_000, unsized: 0, cached: 0, large: true, tooLarge: false }),
  planAllowed: () => true,
  planAutoBuilds: () => false,
  searchCode: () => new Promise(() => undefined),
  buildCodeIndex: build,
}))

import type { RepoHome } from '@/lib/view'
import { CodeSearchContent } from './code-search-content'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  build.mockClear()
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

const home = {
  repo: { repoId: 'R', ownerId: 'O', name: 'p', visibility: 'public' },
  defaultBranch: 'main',
  branches: [{ refName: 'refs/heads/main', refNameHash: '', state: { state: 'resolved', oid: 'a'.repeat(40), author: 'O', createdAt: 1 } }],
  tags: [],
} as unknown as RepoHome
const search = async (): Promise<void> => act(async () => el.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click())

async function open(initialQuery: string): Promise<void> {
  await act(async () => root.render(<CodeSearchContent home={home} addr={{ owner: 'o', name: 'p' }} refParam="" initialQuery={initialQuery} />))
  for (let i = 0; i < 6; i++) await act(async () => Promise.resolve())
  expect(el.querySelector('[data-testid="code-search-plan"]')?.textContent).toContain('5,174 files')
  expect(build).not.toHaveBeenCalled()
}

it('Search with something typed builds the index it asked about', async () => {
  await open('branchParam')
  await search()
  expect(build).toHaveBeenCalledTimes(1)
})

it('Search with nothing typed still reads nothing', async () => {
  await open('')
  await search()
  expect(build).not.toHaveBeenCalled()
})
