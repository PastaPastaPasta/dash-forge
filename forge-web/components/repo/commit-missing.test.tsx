// @vitest-environment jsdom
/** The commit page tells its frame when the id names no commit, so Verification has nothing to caution about (w30). */

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'

const load = vi.fn()
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: null, ready: false, network: 'testnet' }) }))
vi.mock('@/hooks/use-query-param', async (orig) => ({ ...(await orig<typeof import('@/hooks/use-query-param')>()), useParam: () => '' }))
vi.mock('@/hooks/use-commit-reach', () => ({ useCommitReachCheck: () => undefined }))
vi.mock('@/hooks/use-commit-signatures', () => ({ useCommitSignatures: () => new Map() }))
vi.mock('@/components/repo/browse-boundary', () => ({ BrowseBoundary: ({ children }: { children: (r: unknown, retry: () => void) => React.ReactNode }) => <>{children({}, () => undefined)}</> }))
vi.mock('@/components/repo/resolved-tip', () => ({ ReadErrorState: () => <p>error</p> }))
vi.mock('@/lib/view', async (orig) => ({ ...(await orig<typeof import('@/lib/view')>()), loadCommitChanges: () => load() }))

import { CommitIdError, type RepoHome } from '@/lib/view'
import { CommitContent } from './commit-content'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const home = { repo: { repoId: 'R', name: 'p', ownerId: 'O', visibility: 'public', forge: {} }, description: '' } as unknown as RepoHome

it.each([
  ['an unknown commit', new CommitIdError('not-found', 'No commit x'), true],
  ['a failed read', new Error('offline'), false],
])('%s', async (_what, error, missing) => {
  load.mockRejectedValue(error)
  const onMissing = vi.fn()
  const root = createRoot(document.createElement('div'))
  await act(async () => root.render(<CommitContent home={home} addr={{ owner: 'o', name: 'p' }} oid={'b'.repeat(40)} onMissing={onMissing} />))
  await act(async () => new Promise((r) => setTimeout(r, 0)))
  expect(onMissing).toHaveBeenLastCalledWith(missing)
  act(() => root.unmount())
  expect(onMissing).toHaveBeenLastCalledWith(false)
})
