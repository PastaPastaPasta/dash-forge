// @vitest-environment jsdom
/**
 * A fork whose default branch never arrived says it is not finished, never "is empty": its owner
 * finishes it, anyone else is sent to the original. A fork with nothing left to copy is an
 * ordinary empty repo.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepoHome } from '@/lib/view'

const s = vi.hoisted(() => ({ identity: null as string | null, parent: null as unknown, tip: null as string | null, dialog: null as null | { finish: { name: string; onDone: () => void } }, fail: false, unreferenceable: [] as unknown[], run: null as null | ((running: boolean) => void) }))
const SDK = {}
vi.mock('next/link', () => ({ default: (props: React.ComponentProps<'a'>) => <a {...props} /> }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: SDK, ready: true }) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: s.identity }) }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ check: () => true, disabledReason: null }) }))
vi.mock('@/components/repo/fork-button', () => ({
  ForkDialog: (props: { finish: { name: string; onDone: () => void } }) => {
    s.dialog = props
    return <div data-testid="dialog" />
  },
}))
vi.mock('@/lib/repo', async (orig) => ({
  ...(await orig<object>()),
  readForkParent: async () => {
    if (s.fail) throw new Error('bad proof')
    return s.parent
  },
  readTipToCopy: async () => s.tip,
  readSyncManifests: async () => ({ manifests: [], unreferenceable: s.unreferenceable }),
  watchForkRun: (_fork: unknown, onChange: (running: boolean) => void) => {
    s.run = onChange
    return () => undefined
  },
}))

const { UnfinishedFork } = await import('./unfinished-fork')
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const live = (refName: string) => ({ refName, refNameHash: '', state: { state: 'resolved', oid: 'a'.repeat(40) } })
const home = (branches: string[] = []): RepoHome =>
  ({ repo: { repoId: 'f', ownerId: 'me', name: 'my-fork', visibility: 'public', forge: { core: 'c' } }, v2: { forkOf: 'p' }, defaultBranch: 'main', branches: branches.map(live), tags: [] }) as unknown as RepoHome

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  Object.assign(s, { identity: null, parent: { repoId: 'p', ownerId: 'them', name: 'proj', visibility: 'public', forge: { core: 'c' } }, tip: 'b'.repeat(40), dialog: null, fail: false, unreferenceable: [] })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})
const render = async (h = home(), reload = vi.fn(async () => true)): Promise<typeof reload> => {
  await act(async () => root.render(<UnfinishedFork home={h} reload={reload} otherwise={<p>is empty</p>} />))
  await act(async () => undefined)
  return reload
}

describe('UnfinishedFork', () => {
  it('gives the owner one button, which finishes the fork under its own name and re-reads the page', async () => {
    s.identity = 'me'
    const reload = await render()
    expect(host.querySelector('h2')?.textContent).toBe("This fork isn't finished")
    expect(host.textContent).toContain('Copying proj stopped part-way')
    expect(host.querySelector('details')?.open).toBe(false)
    expect(host.querySelector('summary')?.textContent).toBe('Push your own code instead')
    await act(async () => host.querySelector('button')!.click())
    expect(s.dialog?.finish.name).toBe('my-fork')
    s.dialog?.finish.onDone()
    expect(reload).toHaveBeenCalledWith({ quiet: true })
  })

  it('does not offer to finish what no press can: the owner is told to push from a clone', async () => {
    s.identity = 'me'
    s.unreferenceable = [{}]
    await render()
    expect(host.textContent).toContain("it can't be finished here")
    expect(host.textContent).not.toContain('Finish the fork')
    expect(host.querySelector('details')?.open).toBe(true)
  })

  it('sends anyone else to the original, with what is here so far folded', async () => {
    await render()
    expect(host.querySelector('button')).toBeNull()
    const link = host.querySelector('a')
    expect([link?.textContent, link?.getAttribute('href')]).toEqual(['Open the original', '/repo/?owner=them&name=proj'])
    expect(host.textContent).not.toContain('is empty')
    await render(home(['refs/heads/dev']))
    expect(host.querySelector('summary')?.textContent).toBe('See what is here so far')
  })

  it('offers nothing to press while the copy still runs, and re-reads the page when it ends', async () => {
    s.identity = 'me'
    const reload = await render()
    await act(async () => s.run!(true))
    expect(host.querySelector('h2')?.textContent).toBe('Copying proj…')
    expect(host.querySelector('button')).toBeNull()
    await act(async () => s.run!(false))
    expect(reload).toHaveBeenCalledWith({ quiet: true })
    expect(host.querySelector('button')?.textContent).toBe('Finish the fork')
    // Another fork opened in place of one that is copying starts from its own state.
    await act(async () => s.run!(true))
    const other = home()
    await render({ ...other, repo: { ...other.repo, repoId: 'g', name: 'other-fork' } })
    expect(host.querySelector('button')?.textContent).toBe('Finish the fork')
  })

  it('is an ordinary empty repo when the original has no such branch or is not public', async () => {
    s.tip = null
    await render()
    expect(host.textContent).toBe('is empty')
    act(() => root.unmount())
    root = createRoot(host)
    s.parent = null
    await render()
    expect(host.textContent).toBe('is empty')
  })

  it('never calls the fork empty when the original could not be read', async () => {
    s.fail = true
    await render()
    expect(host.textContent).toContain('bad proof')
    expect(host.textContent).not.toContain('is empty')
  })
})
