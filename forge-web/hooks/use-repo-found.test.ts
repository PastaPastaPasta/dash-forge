/**
 * What a home load starts the moment its repo resolves: the browse context for a code page, and
 * the rail's About totals for a page with a rail, so neither waits for the home to render.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const own = vi.hoisted(() => ({ awaiting: false }))
const calls = vi.hoisted(() => ({ browse: vi.fn(async () => ({ kind: 'no-packs' })), totals: vi.fn(async () => ({ releases: 0, gitPacks: null })) }))
vi.mock('@/lib/view', async (orig) => ({ ...(await orig<typeof import('@/lib/view')>()), loadBrowseContextCached: calls.browse }))
vi.mock('@/lib/view/own-ref-moves', async (orig) => ({ ...(await orig<typeof import('@/lib/view/own-ref-moves')>()), awaitingOwnRefMoves: () => own.awaiting }))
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

  it('tells the page the repo, so its own first read starts beside the home', () => {
    const also = vi.fn()
    onFound(sdk, 'testnet', false, false, also)!(repo)
    expect(also).toHaveBeenCalledWith(sdk, repo, 'testnet')
    // Each re-read for this tab's own push would start it over.
    own.awaiting = true
    onFound(sdk, 'testnet', false, false, also)!(repo)
    own.awaiting = false
    expect(also).toHaveBeenCalledTimes(1)
  })

  it('a private repo starts neither (the browse context needs the session, the card is members-only)', async () => {
    onFound(sdk, 'testnet', true, true)!({ ...repo, visibility: 'private' } as RepoRef)
    await new Promise((r) => setTimeout(r, 10))
    expect(calls.browse).not.toHaveBeenCalled()
    expect(calls.totals).not.toHaveBeenCalled()
  })

  it('not while this tab waits to see its own push (the size would be the one before it)', async () => {
    own.awaiting = true
    onFound(sdk, 'testnet', true, true)!(repo)
    await new Promise((r) => setTimeout(r, 10))
    expect(calls.totals).not.toHaveBeenCalled()
    own.awaiting = false
  })
})
