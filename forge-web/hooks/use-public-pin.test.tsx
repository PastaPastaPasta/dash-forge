// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoRef } from '@/lib/repo/contract'

const KUBO = { name: 'node', settings: { kind: 'ipfs-kubo', provider: 'kubo', api: 'http://127.0.0.1:5001', gateway: '', publicGateway: '', pinningEndpoint: '' }, secrets: {} }
const PLATFORM = { name: 'platform', settings: { kind: 'platform', provider: 'platform' }, secrets: {} }
const state = vi.hoisted(() => ({ pin: vi.fn(), del: vi.fn(), reload: vi.fn(), check: vi.fn(), read: vi.fn(), status: null as unknown, asyncError: null as string | null, producer: null as unknown, packs: vi.fn(), manifests: vi.fn(), held: null as unknown[] | null }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: 'me', signer: { identityId: 'me' } }) }))
vi.mock('./use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'devnet' }) }))
vi.mock('./use-write-guard', () => ({ useWriteGuard: () => ({ check: state.check, failed: (e: unknown) => `failed: ${String(e)}` }) }))
vi.mock('./use-storage-config', () => ({ useStorageConfig: () => ({ config: { profiles: [PLATFORM, KUBO] }, needsUnlock: false }) }))
vi.mock('@/lib/view/repo-facts', async (load) => ({ ...await load<object>(), readPackBytes: state.packs }))
vi.mock('@/lib/repo/packs', async (load) => ({ ...await load<object>(), readBrowseManifests: state.manifests, heldManifests: async () => state.held }))
vi.mock('./use-async', () => ({ useAsync: (producer: unknown) => (state.producer = producer, { data: state.status, error: state.asyncError, reload: state.reload }) }))
vi.mock('@/lib/spend-toast', () => ({ spendAction: async (_: unknown, work: (tag: (v: unknown) => unknown) => Promise<unknown>) => work((v) => v) }))
vi.mock('@/lib/repo/pack-mirrors', async (load) => ({ ...await load<object>(), deleteMirror: state.del }))
vi.mock('@/lib/storage/pin-copies', async (load) => ({ ...await load<object>(), pinPacks: state.pin, readPinStatus: state.read }))
import { noteRead } from '@/lib/page-reads'
import { usePinnable, usePrivatePinnable, usePublicPin } from './use-public-pin'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const repo = { forge: { core: 'core' }, repoId: 'r', ownerId: 'owner', name: 'repo', visibility: 'public' } as RepoRef
const COST = { credits: 1, dash: 0.00001 } as never
const missing = [{ packHash: 'a'.repeat(64), sizeBytes: 1, source: {} }]
let host: HTMLDivElement; let root: Root; let view: ReturnType<typeof usePublicPin>
function Probe() { view = usePublicPin(repo); return <span>{view.error}</span> }
const render = async () => { await act(async () => root.render(<Probe />)) }
beforeEach(() => {
  state.status = { packs: missing, mine: [{ id: 'm1' }, { id: 'm2' }], missing, onPlatform: [], tooLarge: [] }
  state.asyncError = null; state.held = null
  state.read.mockReset().mockImplementation(async () => state.status)
  state.pin.mockReset().mockResolvedValue({ recorded: 1, failed: 0, sizeBytes: 1 }); state.del.mockReset().mockResolvedValue({ deleted: true }); state.reload.mockReset(); state.check.mockReset().mockReturnValue(true)
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove() })

describe('a public pin', () => {
  it('offers only storage others can read', async () => {
    await render()
    expect(view.profiles.map((p) => p.name)).toEqual(['node'])
    expect(view.profile?.name).toBe('node')
  })

  it('checks the write, copies only the missing packs, then reads the records again', async () => {
    await render()
    await act(async () => view.start(COST))
    expect(state.check).toHaveBeenCalledWith(COST, 'core', 'pin this repo')
    expect(state.pin).toHaveBeenCalledOnce()
    expect(state.pin.mock.calls[0]!.slice(2, 5)).toEqual([repo, KUBO, missing])
    expect(view.summary).toEqual({ recorded: 1, failed: 0, sizeBytes: 1 })
    expect(state.reload).toHaveBeenCalled()
  })

  it('reads the repo and your records afresh right before signing', async () => {
    await render()
    await act(async () => view.start(COST))
    expect(state.read).toHaveBeenCalledWith({}, repo, 'me', { fresh: true })
  })

  it('signs nothing when a pack the price did not cover landed since, and says so', async () => {
    const more = [...missing, { packHash: 'b'.repeat(64), sizeBytes: 1, source: {} }]
    state.read.mockResolvedValue({ packs: more, mine: [{ id: 'm1' }], missing: more, onPlatform: [], tooLarge: [] })
    await render()
    await act(async () => view.start(COST))
    expect(state.pin).not.toHaveBeenCalled()
    expect(view.notice).toMatch(/changed since the price was shown/)
    expect(state.reload).toHaveBeenCalled()
  })

  it('reprices when your records were removed elsewhere (a CLI unpin)', async () => {
    state.read.mockResolvedValue({ packs: missing, mine: [], missing, onPlatform: [], tooLarge: [] })
    await render()
    await act(async () => view.start(COST))
    expect(state.pin).not.toHaveBeenCalled()
    expect(view.notice).not.toBeNull()
  })

  it('copies only what is still missing when some was pinned elsewhere since', async () => {
    const two = [...missing, { packHash: 'b'.repeat(64), sizeBytes: 1, source: {} }]
    state.status = { packs: two, mine: [{ id: 'm1' }], missing: two, onPlatform: [], tooLarge: [] }
    state.read.mockResolvedValue({ packs: two, mine: [{ id: 'm1' }], missing, onPlatform: [], tooLarge: [] })
    await render()
    await act(async () => view.start(COST))
    expect(state.pin.mock.calls[0]![4]).toEqual(missing)
  })

  it('reports a refused record through the write guard', async () => {
    state.pin.mockRejectedValue('no credits')
    await render()
    await act(async () => view.start(COST))
    expect(view.error).toBe('failed: no credits')
  })

  it('fails the run when no file could be copied', async () => {
    state.pin.mockResolvedValue({ recorded: 0, failed: 1, sizeBytes: 0 })
    await render()
    await act(async () => view.start(COST))
    expect(view.error).toBe('failed: Error: No file could be copied: see the details.')
  })

  it('does nothing the write guard refuses', async () => {
    state.check.mockReturnValue(false)
    await render()
    await act(async () => view.start(COST))
    await act(async () => view.unpin())
    expect(state.pin).not.toHaveBeenCalled()
    expect(state.del).not.toHaveBeenCalled()
  })

  it("deletes each of the signer's records on unpin", async () => {
    await render()
    await act(async () => view.unpin())
    expect(state.check).toHaveBeenCalledWith(0, 'core', 'unpin this repo')
    expect(state.del.mock.calls.map((c) => c[3])).toEqual(['m1', 'm2'])
    expect(state.reload).toHaveBeenCalled()
  })
})

describe('usePinnable', () => {
  let seen: boolean | null | undefined
  function Pinnable() { seen = usePinnable(repo); return null }
  it('offers Pin when the read failed: the dialog reads again and says what it finds', async () => {
    state.status = null; state.asyncError = 'DAPI timeout'
    await act(async () => root.render(<Pinnable />))
    expect(seen).toBe(true)
  })
  it('is unknown while reading', async () => {
    state.status = null
    await act(async () => root.render(<Pinnable />))
    expect(seen).toBeNull()
  })
  it('costs nothing when the page read already held every pack record', async () => {
    state.held = []
    await act(async () => root.render(<Pinnable />))
    expect(await (state.producer as (s: AbortSignal) => Promise<boolean | null>)(new AbortController().signal)).toBe(false)
    expect(state.packs).not.toHaveBeenCalled()
    expect(state.manifests).not.toHaveBeenCalled()
  })
  it('reads the long pack list only when a git pack is on Platform, and after the page', async () => {
    vi.useFakeTimers()
    try {
      state.manifests.mockResolvedValue([])
      await act(async () => root.render(<Pinnable />))
      const run = (state.producer as (s: AbortSignal) => Promise<boolean | null>)
      const ended = noteRead('content')
      state.packs.mockResolvedValue({ platform: 0, external: 9 })
      const pinnable = run(new AbortController().signal)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(state.packs).not.toHaveBeenCalled()
      ended()
      await vi.advanceTimersByTimeAsync(400)
      expect(await pinnable).toBe(true)
      expect(state.manifests).not.toHaveBeenCalled()
      state.packs.mockResolvedValue({ platform: 5, external: 9 })
      const other = run(new AbortController().signal)
      await vi.advanceTimersByTimeAsync(400)
      expect(await other).toBe(false)
      expect(state.manifests).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('usePrivatePinnable', () => {
  let seen: boolean | null | undefined
  const priv = (closed: boolean) => ({ ...repo, visibility: 'private', session: { id: 's', closed } }) as unknown as RepoRef
  let subject = priv(false)
  function Pinnable() { seen = usePrivatePinnable(subject); return null }
  const run = async (data: unknown, s = priv(false)) => { state.status = data; subject = s; await act(async () => root.render(<Pinnable />)) }
  const list = (current: number, previous = 0) => ({ current: Array(current).fill({}), previous: Array(previous).fill({}) })
  const packs = (external: number) => ({ releases: 0, gitPacks: { platform: 10, external } })
  it('hides Pin when every git pack is on Platform and there is no release', async () => {
    await run([packs(0), list(0)]); expect(seen).toBe(false)
    await run([{ releases: 0, gitPacks: { platform: 0, external: 0 } }, list(0)]); expect(seen).toBe(false)
  })
  it('offers Pin for packs outside Platform, any release revision (drafts and superseded too), or a size it could not read', async () => {
    await run([packs(5), list(0)]); expect(seen).toBe(true)
    await run([packs(0), list(1)]); expect(seen).toBe(true)
    await run([packs(0), list(0, 1)]); expect(seen).toBe(true)
    await run([{ releases: 0, gitPacks: null }, list(0)]); expect(seen).toBe(true)
  })
  it('offers Pin when the release list cannot be read', async () => {
    state.asyncError = 'DAPI timeout'; await run(null); expect(seen).toBe(true)
  })
  it('is unknown while reading, and offers Pin without an open session', async () => {
    await run(null); expect(seen).toBeNull()
    await run(null, priv(true)); expect(seen).toBe(true)
  })
})
