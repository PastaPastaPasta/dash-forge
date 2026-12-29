import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepoRef } from '../repo'

const load = vi.hoisted(() => vi.fn())
vi.mock('./issues-view', () => ({ loadPullOrMembersOnly: load }))
const { readPullAhead, takePullAhead } = await import('./pull-ahead')

const SDK = {} as never
const repo = (over: Partial<RepoRef> = {}): RepoRef => ({ forge: { core: 'c' }, repoId: 'r', ownerId: 'o', name: 'n', visibility: 'public', ...over }) as RepoRef

beforeEach(() => {
  vi.useRealTimers()
  load.mockReset().mockResolvedValue('thread')
  takePullAhead(repo(), 3, 'testnet')
})

describe('a PR read ahead of its page', () => {
  it('answers that PR once', async () => {
    readPullAhead(SDK, repo(), 3, 'testnet')
    expect(takePullAhead(repo(), 4, 'testnet')).toBeNull()
    expect(takePullAhead(repo(), 3, 'mainnet')).toBeNull()
    expect(await takePullAhead(repo(), 3, 'testnet')).toBe('thread')
    expect(takePullAhead(repo(), 3, 'testnet')).toBeNull()
    expect(load).toHaveBeenCalledOnce()
  })

  it('reads nothing for a private repo or an address with no number', () => {
    readPullAhead(SDK, repo({ visibility: 'private' }), 3, 'testnet')
    readPullAhead(SDK, repo(), Number.NaN, 'testnet')
    expect(load).not.toHaveBeenCalled()
  })

  it('is not used once it is old', () => {
    vi.useFakeTimers()
    readPullAhead(SDK, repo(), 3, 'testnet')
    vi.advanceTimersByTime(30_000)
    expect(takePullAhead(repo(), 3, 'testnet')).toBeNull()
  })

  it('a failure reaches only the page that takes it', async () => {
    load.mockRejectedValue(new Error('no answer'))
    readPullAhead(SDK, repo(), 3, 'testnet')
    await expect(takePullAhead(repo(), 3, 'testnet')).rejects.toThrow('no answer')
  })
})
