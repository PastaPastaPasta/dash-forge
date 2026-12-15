// @vitest-environment jsdom
/**
 * w18: a reader who can't push edits a file in their fork, forking first when they have none.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepoHome } from '@/lib/view'

const { forksBox, authBox, guardCheck, dialogProps, pushMock } = vi.hoisted(() => ({
  pushMock: vi.fn(),
  forksBox: { forks: [] as { repoId: string; ownerId: string; name: string }[], pending: false },
  authBox: { identity: 'BOB' as string | null },
  guardCheck: vi.fn(() => true),
  dialogProps: { last: null as null | { then?: (f: { owner: string; name: string }) => string; lead?: string } },
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: pushMock }) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: authBox.identity }) }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true }) }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ check: guardCheck, failed: vi.fn(), disabledReason: null }) }))
vi.mock('@/lib/repo', async (orig) => ({
  ...(await orig<typeof import('@/lib/repo')>()),
  findForks: () => (forksBox.pending ? new Promise(() => undefined) : Promise.resolve(forksBox.forks)),
}))
vi.mock('@/components/repo/fork-button', () => ({
  ForkDialog: (props: { then?: (f: { owner: string; name: string }) => string; lead?: string }) => {
    dialogProps.last = props
    return <div data-testid="fork-dialog" />
  },
}))

const { ProposeEditButton } = await import('./propose-edit')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const home = {
  repo: { repoId: 'P1', ownerId: 'MAINT', name: 'calc', visibility: 'public', forge: {} },
  defaultBranch: 'main',
  description: 'A calculator',
} as unknown as RepoHome

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  forksBox.forks = []
  forksBox.pending = false
  authBox.identity = 'BOB'
  guardCheck.mockReset().mockReturnValue(true)
  dialogProps.last = null
  pushMock.mockReset()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

async function render(): Promise<void> {
  await act(async () => {
    root.render(<ProposeEditButton home={home} path="src/calc.js" className="btn" />)
    await Promise.resolve()
  })
}
const edit = (): HTMLElement | null => host.querySelector('[data-testid="blob-propose-edit"]')

describe('ProposeEditButton', () => {
  it("opens the file's editor in the reader's fork when they have one, read on the click", async () => {
    forksBox.forks = [{ repoId: 'F1', ownerId: 'BOB', name: 'calc-fork' }]
    await render()
    expect(edit()?.tagName).toBe('BUTTON')
    await act(async () => edit()?.click())
    expect(pushMock).toHaveBeenCalledWith('/repo/edit/?owner=BOB&name=calc-fork&path=src%2Fcalc.js')
    expect(host.querySelector('[data-testid="fork-dialog"]')).toBeNull()
  })

  it('forks first, then opens the editor in the new fork', async () => {
    await render()
    await act(async () => edit()?.click())
    expect(host.querySelector('[data-testid="fork-dialog"]')).not.toBeNull()
    expect(dialogProps.last?.then?.({ owner: 'BOB', name: 'calc' })).toBe('/repo/edit/?owner=BOB&name=calc&path=src%2Fcalc.js')
    expect(dialogProps.last?.lead).toContain('fork it first')
    expect(pushMock).not.toHaveBeenCalled()
  })

  it('is there at once and waits while the forks are read', async () => {
    forksBox.pending = true
    await render()
    expect(edit()).not.toBeNull()
    await act(async () => edit()?.click())
    expect((edit() as HTMLButtonElement).disabled).toBe(true)
  })

  it('asks a signed-out reader to sign in, opening no dialog', async () => {
    authBox.identity = null
    guardCheck.mockReturnValue(false)
    await render()
    await act(async () => edit()?.click())
    expect(guardCheck).toHaveBeenCalled()
    expect(host.querySelector('[data-testid="fork-dialog"]')).toBeNull()
  })
})
