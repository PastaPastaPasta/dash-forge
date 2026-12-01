/**
 * What a home load starts the moment its repo resolves: the browse context for a code page, and
 * the rail's About totals for a page with a rail, so neither waits for the home to render.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => ({ browse: vi.fn(async () => ({ kind: 'no-packs' })), totals: vi.fn(async () => ({ releases: 0, gitPacks: null })) }))
vi.mock('@/lib/view', async (orig) => ({ ...(await orig<typeof import('@/lib/view')>()), loadBrowseContextCached: calls.browse }))
vi.mock('@/lib/view/repo-facts', async (orig) => ({ ...(await orig<typeof import('@/lib/view/repo-facts')>()), readAboutTotals: calls.totals }))

import { onFound } from './use-repo'
import type { RepoRef } from '@/lib/repo'

const sdk = {} as EvoSDK
const repo = { repoId: 'R', ownerId: 'O', name: 'r', visibility: 'public' } as unknown as RepoRef

beforeEach(() => {
  calls.browse.mockClear()
  calls.totals.mockClear()
})

describe('onFound', () => {
  it('a page with a rail starts its totals on resolve; a code page its browse context', async () => {
    onFound(sdk, 'testnet', true, true)!(repo)
    expect(calls.browse).toHaveBeenCalledWith(sdk, repo)
    await vi.waitFor(() => expect(calls.totals).toHaveBeenCalledWith(sdk, repo, 'testnet'))
  })

  it('a list page (no rail, no code) starts nothing', () => {
    expect(onFound(sdk, 'testnet', false, false)).toBeUndefined()
  })

  it('a private repo starts its totals but not the browse context (it needs the session)', async () => {
    onFound(sdk, 'testnet', true, true)!({ ...repo, visibility: 'private' } as RepoRef)
    expect(calls.browse).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(calls.totals).toHaveBeenCalled())
  })
})
