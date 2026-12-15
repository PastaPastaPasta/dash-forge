import { describe, expect, it, vi } from 'vitest'
import type { PullChange } from './pull-changed'

const change: PullChange = { network: 'testnet', repoId: 'R1', number: 5, state: 'merged' }

async function tab(): Promise<typeof import('./pull-changed')> {
  vi.resetModules()
  return import('./pull-changed')
}

describe('pull-changed', () => {
  it("tells another tab that a PR changed, and never the tab's own listener", async () => {
    const a = await tab()
    const b = await tab()
    const heardA = vi.fn()
    const heardB = vi.fn()
    const stopA = a.onPullChanged(heardA)
    const stopB = b.onPullChanged(heardB)
    a.announcePullChanged(change)
    await vi.waitFor(() => expect(heardB).toHaveBeenCalledWith(expect.objectContaining(change)))
    await new Promise((r) => setTimeout(r, 20))
    expect(heardA).not.toHaveBeenCalled()
    stopA()
    stopB()
  })

  it('names where a PR stands', async () => {
    const { standingOf } = await tab()
    expect(standingOf({ open: true, merged: false })).toBe('open')
    expect(standingOf({ open: false, merged: false })).toBe('closed')
    expect(standingOf({ open: false, merged: true })).toBe('merged')
  })
})
