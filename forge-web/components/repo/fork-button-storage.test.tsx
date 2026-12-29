// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoRef } from '@/lib/repo/contract'

const R2 = { name: 'r2', settings: { kind: 's3', provider: 'r2', endpoint: 'https://a.r2.cloudflarestorage.com', region: 'auto', bucket: 'forge', pathStyle: true, publicUrl: 'https://cdn.example', prefix: '' }, secrets: { accessKeyId: 'k', secretAccessKey: 's' } }
const state = vi.hoisted(() => ({ fork: vi.fn(), push: vi.fn(), storage: null as unknown, needsUnlock: false, error: null as string | null, reload: vi.fn(), check: vi.fn(), refs: [] as { refName: string; oid: string }[], parentRefs: [] as { refName: string }[], forkRefs: [] as string[], plan: {} as object, onCopy: null as null | ((hash: string, state: string, why?: string) => void) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: 'me', signer: { identityId: 'me' } }) }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ check: () => true, disabledReason: null, failed: () => 'fork failed' }) }))
const SDK = {}
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: SDK, ready: true }) }))
const MANIFESTS = [
  { packHash: 'aa'.repeat(32), kind: 0, sizeBytes: 3 * 1048576, objectCount: 1, chunkCount: 0, storage: 1, uris: ['https://parent.example/a'] },
  { packHash: 'bb'.repeat(32), kind: 0, sizeBytes: 1048576, objectCount: 1, chunkCount: 0, storage: 1, uris: ['platform://core/r/owner/bb'] },
]
vi.mock('@/hooks/use-async', () => ({ useAsync: () => ({ data: { manifests: MANIFESTS, refs: state.refs, parentRefs: state.parentRefs, forkRefs: state.forkRefs, created: true, unreferenceable: [], onPlatform: new Set(['bb'.repeat(32)]), ...state.plan }, error: null }) }))
vi.mock('@/hooks/use-storage-config', () => ({
  useStorageConfig: () => ({ config: state.storage, usable: state.storage, needsUnlock: state.needsUnlock, sealed: state.needsUnlock, error: state.error, loading: false, reload: state.reload }),
}))
vi.mock('@/lib/storage/pin-copies', async (load) => ({
  ...await load<object>(),
  forkCopier: (_sdk: unknown, _parent: unknown, profile: { name: string }, opts: { onCopy: (hash: string, state: string, why?: string) => void }) => {
    state.onCopy = opts.onCopy
    return Object.assign(async () => null, { profile: profile.name })
  },
}))
vi.mock('@/lib/repo', async (load) => ({ ...await load<object>(), forkRepoV2: state.fork, checkFork: state.check }))
vi.mock('@/lib/spend-toast', () => ({ spendAction: async (_: unknown, work: (tag: (v: unknown) => unknown) => Promise<unknown>) => work((v) => v) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: state.push }) }))
vi.mock('next/link', () => ({ default: (props: React.ComponentProps<'a'>) => <a {...props} /> }))
vi.mock('@/components/ui/cost-preview', () => ({ CostPreview: ({ cost }: { cost: { credits: number } }) => <span data-testid="cost">{cost.credits}</span> }))
vi.mock('@/components/auth/unlock-more', () => ({ UnlockMore: ({ title }: { title: string }) => <span>{title}</span> }))
import { ForkButton, ForkDialog } from './fork-button'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const parent = { forge: { core: 'core' }, repoId: 'r', ownerId: 'owner', name: 'repo', visibility: 'public' } as RepoRef
let host: HTMLDivElement; let root: Root
beforeEach(() => {
  vi.useFakeTimers(); state.storage = null; state.needsUnlock = false; state.error = null; state.reload.mockReset(); state.onCopy = null; state.refs = []; state.parentRefs = []; state.forkRefs = []; state.plan = {}; state.check.mockReset().mockResolvedValue({ kind: 'free' })
  state.fork.mockReset().mockResolvedValue({ name: 'repo', unreferenceable: [] }); state.push.mockReset()
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers() })
const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!
const render = async () => {
  await act(async () => root.render(<ForkButton parent={parent} defaults={{ defaultBranch: 'main', description: '' }} />))
  await act(async () => button('Fork').click())
  await act(async () => vi.advanceTimersByTimeAsync(301))
}

describe('a fork and storage', () => {
  it('forks by reference with no storage, and says so in one line that links to setup', async () => {
    await render()
    const line = host.querySelector('[data-testid="fork-storage"]')!
    expect(line.textContent).toBe("Files stay on repo's storage. Set up storage to keep your own copy.")
    expect(line.querySelector('a')?.getAttribute('href')).toBe('/settings/storage/')
    expect(host.textContent).not.toContain('IPFS')
    await act(async () => button('Sign & fork').click())
    expect(state.fork.mock.calls[0]![3]).not.toHaveProperty('copy')
    expect(state.push).toHaveBeenCalledWith('/repo/?owner=me&name=repo&created=1')
  })

  it("copies the parent's packs to the default policy's first readable target", async () => {
    state.storage = { profiles: [R2], defaultPolicy: { targets: ['r2'], replicas: 1, platformFallback: false } }
    await render()
    expect(host.querySelector('[data-testid="fork-storage"]')).toBeNull()
    expect(host.querySelector('[data-testid="fork-plan"]')?.textContent).toContain('2 pack manifests (1 copied to r2, 3.0 MB)')
    await act(async () => button('Sign & fork').click())
    expect(state.fork.mock.calls[0]![3]).toMatchObject({ copy: expect.objectContaining({ profile: 'r2' }) })
    expect(state.push).toHaveBeenCalled()
  })

  it('keeps the files by reference when asked, from a collapsed option', async () => {
    state.storage = { profiles: [R2], defaultPolicy: { targets: ['r2'], replicas: 1, platformFallback: false } }
    await render()
    const option = host.querySelector<HTMLInputElement>('[data-testid="fork-by-reference"]')!
    expect(option.closest('details')?.open).toBe(false)
    await act(async () => option.click())
    expect(host.querySelector('[data-testid="fork-plan"]')?.textContent).toContain('2 pack manifests by reference')
    await act(async () => button('Sign & fork').click())
    expect(state.fork.mock.calls[0]![3]).not.toHaveProperty('copy')
  })

  it('stops with one plain message when a pack could not be copied', async () => {
    state.storage = { profiles: [R2], defaultPolicy: { targets: ['r2'], replicas: 1, platformFallback: false } }
    const { CopyFailed } = await import('@/lib/storage/pin-copies')
    const message = 'A file could not be copied to r2. Press Sign & fork again to finish, or tick "Don\'t copy" under Storage.'
    state.fork.mockImplementation(async () => {
      state.onCopy!('aa'.repeat(32), 'failed', 'bucket unreachable')
      throw new CopyFailed(message, 'bucket unreachable')
    })
    await render()
    await act(async () => button('Sign & fork').click())
    expect(state.push).not.toHaveBeenCalled()
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(message)
    expect(host.querySelector('ol[aria-label="Copy progress"]')?.closest('details')?.open).toBe(false)
    expect(host.querySelector('ol[aria-label="Copy progress"]')?.textContent).toContain('failed: bucket unreachable')
    expect(button('Sign & fork')).toBeTruthy()
  })

  it('never forks by reference behind sealed settings: unlock, or choose not to copy', async () => {
    state.needsUnlock = true
    await render()
    expect(host.textContent).toContain('Unlock this tab to copy the files to your storage')
    expect(button('Sign & fork')).toBeUndefined()
    await act(async () => button('Fork without copying').click())
    expect(host.querySelector('[data-testid="fork-storage"]')?.textContent).toContain("Files stay on repo's storage.")
    await act(async () => button('Sign & fork').click())
    expect(state.fork.mock.calls[0]![3]).not.toHaveProperty('copy')
  })

  it('offers a retry when the settings could not be read, never a silent by-reference fork', async () => {
    state.error = 'vault unreadable'
    await render()
    expect(host.textContent).toContain("Couldn't open your storage settings.")
    expect(button('Sign & fork')).toBeUndefined()
    await act(async () => button('Try again').click())
    expect(state.reload).toHaveBeenCalledOnce()
    expect(button('Fork without copying')).toBeTruthy()
  })

  it("prices the forker's own address into each copied manifest", async () => {
    await render()
    const byRef = Number(host.querySelector('[data-testid="cost"]')?.textContent)
    act(() => root.unmount()); root = createRoot(host)
    state.storage = { profiles: [R2], defaultPolicy: { targets: ['r2'], replicas: 1, platformFallback: false } }
    await render()
    expect(Number(host.querySelector('[data-testid="cost"]')?.textContent)).toBeGreaterThan(byRef)
  })
})

describe('a fork that exists already', () => {
  it('is opened, not paid for again, when it is ready', async () => {
    state.check.mockResolvedValue({ kind: 'ready', repoId: 'f' })
    await render()
    expect(host.textContent).toContain('You already have a fork of repo.')
    expect(host.textContent).not.toContain('did not finish')
    expect(host.querySelector('[data-testid="cost"]')).toBeNull()
    expect(button('Finish the fork')).toBeUndefined()
    await act(async () => button('Open your fork').click())
    expect(state.fork).not.toHaveBeenCalled()
    expect(state.push).toHaveBeenCalledWith('/repo/?owner=me&name=repo')
    // Closed, so it is not left over the fork's page.
    expect(host.querySelector('#fork-name')).toBeNull()
  })

  it('keeps what it knows of a name through a trailing space, and goes back to the main branch only for another name', async () => {
    state.check.mockImplementation(async (_sdk: unknown, _parent: unknown, _owner: string, name: string) => (name === 'repo' ? { kind: 'ready', repoId: 'f' } : { kind: 'free' }))
    await render()
    const type = async (text: string): Promise<void> => {
      const input = host.querySelector<HTMLInputElement>('#fork-name')!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => vi.advanceTimersByTimeAsync(301))
    }
    await type('repo ')
    expect(button('Open your fork')).toBeTruthy()
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="fork-copy-more"]')!.click())
    await type('other')
    expect(button('Sign & fork').disabled).toBe(false)
    expect(host.querySelector<HTMLInputElement>('[data-testid="fork-default-only"]')?.checked).toBe(true)
  })

  it('takes the parent’s other branches when asked, priced as what it lacks', async () => {
    state.check.mockResolvedValue({ kind: 'ready', repoId: 'f' })
    await render()
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="fork-copy-more"]')!.click())
    expect(host.querySelector('[data-testid="cost"]')).not.toBeNull()
    expect(host.querySelector<HTMLInputElement>('[data-testid="fork-default-only"]')?.checked).toBe(false)
    expect(host.querySelector('[data-testid="fork-plan"]')?.textContent).toMatch(/^Still to copy: 2 pack manifests by reference, and no branches: 2 signed writes/)
    await act(async () => button('Copy to your fork').click())
    expect(state.fork.mock.calls[0]![3]).toMatchObject({ name: 'repo', defaultBranchOnly: false })
  })

  it('is finished when it was interrupted', async () => {
    state.check.mockResolvedValue({ kind: 'resume', repoId: 'f' })
    await render()
    expect(host.textContent).toContain('An earlier fork under this name did not finish')
    expect(button('Finish the fork').disabled).toBe(false)
  })

  it('prices only what an interrupted fork still lacks, and goes on copying every branch when it was', async () => {
    state.check.mockResolvedValue({ kind: 'resume', repoId: 'f' })
    state.parentRefs = [{ refName: 'refs/heads/dev' }, { refName: 'refs/heads/main' }, { refName: 'refs/tags/v1' }]
    state.refs = [{ refName: 'refs/heads/main', oid: 'aa' }, { refName: 'refs/tags/v1', oid: 'bb' }]
    state.forkRefs = ['refs/heads/dev']
    state.plan = { manifests: [] }
    await render()
    expect(host.querySelector<HTMLInputElement>('[data-testid="fork-default-only"]')?.checked).toBe(false)
    expect(host.textContent).toContain('has 2 branches and 1 tag')
    expect(host.querySelector('[data-testid="fork-plan"]')?.textContent).toMatch(/^Still to copy: 0 pack manifests by reference, and 1 branch and 1 tag: 2 signed writes/)
    await act(async () => button('Finish the fork').click())
    expect(state.fork.mock.calls[0]![3]).toMatchObject({ name: 'repo', defaultBranchOnly: false })
  })

  it('counts the maintainer and settings an interrupted fork never got', async () => {
    state.check.mockResolvedValue({ kind: 'resume', repoId: 'f' })
    state.plan = { created: false }
    await render()
    expect(host.querySelector('[data-testid="fork-plan"]')?.textContent).toMatch(/^Still to write: maintainer and config, 2 pack manifests by reference, and no branches: 4 signed writes/)
  })

  it('says so, and signs nothing, when the fork has all of it', async () => {
    state.check.mockResolvedValue({ kind: 'ready', repoId: 'f' })
    state.plan = { manifests: [] }
    await render()
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="fork-copy-more"]')!.click())
    expect(host.querySelector('[data-testid="fork-nothing"]')?.textContent).toBe('Your fork already has everything this copies from repo.')
    expect(host.querySelector('[data-testid="cost"]')).toBeNull()
    expect(button('Copy to your fork').disabled).toBe(true)
  })

  it('shows only the steps while it runs', async () => {
    let finish: (r: unknown) => void = () => undefined
    state.fork.mockImplementation((_sdk: unknown, _auth: unknown, _parent: unknown, _input: unknown, onProgress: (p: unknown) => void) => {
      onProgress({ step: 'manifests', state: 'start', done: 1, total: 2 })
      return new Promise((r) => { finish = r })
    })
    await render()
    await act(async () => button('Sign & fork').click())
    expect(host.querySelector('#fork-name')).toBeNull()
    expect(host.querySelector('[data-testid="cost"]')).toBeNull()
    expect(host.querySelector('ol[aria-label="Fork steps"]')?.textContent).toContain('1 of 2')
    expect(host.textContent).toContain('Keep this tab open')
    await act(async () => finish({ name: 'repo', unreferenceable: [] }))
    expect(state.push).toHaveBeenCalledOnce()
  })

  it('checks again after a failure, so what is left is finished, not started over', async () => {
    state.fork.mockRejectedValue(new Error('no answer'))
    await render()
    state.check.mockResolvedValue({ kind: 'resume', repoId: 'f' })
    await act(async () => button('Sign & fork').click())
    await act(async () => vi.advanceTimersByTimeAsync(301))
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('fork failed')
    expect(button('Finish the fork').disabled).toBe(false)
  })

  it('opened from the fork’s own page, asks for no name and stays there when done', async () => {
    state.check.mockResolvedValue({ kind: 'resume', repoId: 'f' })
    const done = vi.fn()
    const close = vi.fn()
    await act(async () => root.render(<ForkDialog parent={parent} defaults={{ defaultBranch: 'main', description: '' }} owner="me" onClose={close} finish={{ name: 'my-fork', onDone: done }} />))
    await act(async () => vi.advanceTimersByTimeAsync(301))
    expect(state.check.mock.calls[0]!.slice(2)).toEqual(['me', 'my-fork'])
    expect(host.querySelector('#fork-name')).toBeNull()
    await act(async () => button('Finish the fork').click())
    expect(state.fork.mock.calls[0]![3]).toMatchObject({ name: 'my-fork' })
    expect(close).toHaveBeenCalledOnce()
    expect(done).toHaveBeenCalledOnce()
    expect(state.push).not.toHaveBeenCalled()
  })

  it('shows no price until the name is checked, and a failed check can be tried again', async () => {
    let fail: (e: Error) => void = () => undefined
    state.check.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
    await render()
    expect(host.textContent).toContain('Checking your forks…')
    expect(host.querySelector('[data-testid="cost"]')).toBeNull()
    await act(async () => fail(new Error('no answer')))
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Couldn't check this name: no answer")
    expect(button('Sign & fork').disabled).toBe(true)
    await act(async () => button('Try again').click())
    await act(async () => vi.advanceTimersByTimeAsync(301))
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(button('Sign & fork').disabled).toBe(false)
  })

  it('cannot be signed when a later check of a free name fails', async () => {
    await render()
    expect(button('Sign & fork').disabled).toBe(false)
    state.check.mockRejectedValueOnce(new Error('no answer'))
    await act(async () => root.render(<ForkButton parent={{ ...parent }} defaults={{ defaultBranch: 'main', description: '' }} />))
    await act(async () => vi.advanceTimersByTimeAsync(301))
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Couldn't check this name: no answer")
    expect(button('Sign & fork').disabled).toBe(true)
  })
})

describe('the Fork button', () => {
  it('is the main action for a visitor, and an outline button for one of the repo’s members', async () => {
    await act(async () => root.render(<ForkButton parent={parent} defaults={{ defaultBranch: 'main', description: '' }} />))
    expect(button('Fork').className).toContain('bg-forge-700')
    await act(async () => root.render(<ForkButton parent={parent} defaults={{ defaultBranch: 'main', description: '' }} primary={false} />))
    expect(button('Fork').className).not.toContain('bg-forge-700')
    expect(button('Fork').className).toContain('border-anvil-300')
  })
})
