// @vitest-environment jsdom
import { dgNetworkFlags } from '@/lib/view/repo-commands'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoRef } from '@/lib/repo/contract'

const pack = (n: number, size = 1048576) => ({ packHash: String(n).repeat(64).slice(0, 64), sizeBytes: size, source: {} })
const state = vi.hoisted(() => ({
  identity: 'me' as string | null, start: vi.fn(), cancel: vi.fn(), requiresConsent: false, profile: true, unavailable: 0, invalid: 0,
  pub: {} as Record<string, unknown>, check: vi.fn(), pinnable: true as boolean | null, targets: [{ size: 1048576 }] as unknown[], notOnIpfs: 0, planReady: true,
}))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: state.identity }) }))
vi.mock('@/hooks/use-repo-pin', () => ({ useRepoPin: () => ({
  storage: { needsUnlock: false, loading: false, error: null },
  plan: { data: !state.planReady ? null : { targets: state.targets, needsConsent: state.requiresConsent, notOnIpfs: state.notOnIpfs, membersOnlySkipped: 0, unreadableSkipped: state.unavailable, invalidCidsSkipped: state.invalid }, error: null },
  profiles: state.profile ? [{ name: 'kubo' }] : [], profile: state.profile ? { name: 'kubo' } : null, rows: [], summary: null, error: null, running: false,
  start: state.start, cancel: state.cancel, setChosen: vi.fn(),
}) }))
vi.mock('@/hooks/use-route', () => ({ usePathname: () => '/repo/', useSearchParams: () => new URLSearchParams('owner=owner&name=repo') }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ check: state.check, disabledReason: null }) }))
vi.mock('@/hooks/use-public-pin', () => ({ usePublicPin: () => state.pub, usePinnable: () => state.pinnable, usePrivatePinnable: () => state.pinnable }))
vi.mock('next/link', () => ({ default: (props: React.ComponentProps<'a'>) => <a {...props} /> }))
vi.mock('@/components/ui/cost-preview', () => ({ CostPreview: ({ cost }: { cost: { credits: number } }) => <span data-testid="cost">{cost.credits}</span> }))
import { PinButton } from './pin-button'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const repo = { forge: { core: 'core' }, repoId: 'r', ownerId: 'owner', name: 'repo', visibility: 'public' } as RepoRef
const R2 = { name: 'r2', settings: { kind: 's3', publicUrl: 'https://cdn.example', prefix: '' } }
const KUBO = { name: 'node', settings: { kind: 'ipfs-kubo', publicGateway: '' } }
const mine = (n: number) => ({ id: `m${n}`, repoId: 'r', packHash: pack(n).packHash, kind: 1, uris: ['https://cdn.example/x'] })
function publicPin(over: Record<string, unknown> = {}, status: unknown = { packs: [pack(1), pack(2)], mine: [], missing: [pack(1), pack(2)], onPlatform: [], tooLarge: [] }) {
  state.pub = {
    storage: { needsUnlock: false, loading: false, error: null }, status: { data: status, error: null },
    profiles: [R2], profile: R2, setChosen: vi.fn(), running: null, error: null, summary: null, rows: [],
    start: vi.fn(), unpin: vi.fn(), cancel: vi.fn(), refresh: vi.fn(), notice: null, ...over,
  }
}
let host: HTMLDivElement; let root: Root
beforeEach(() => {
  state.pinnable = true; state.planReady = true; state.targets = [{ size: 1048576 }]; state.notOnIpfs = 0; state.identity = 'me'; state.requiresConsent = false; state.profile = true; state.unavailable = 0; state.invalid = 0; state.start.mockReset(); state.cancel.mockReset()
  publicPin()
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals() })
const render = async (r = repo, member = false) => { await act(async () => root.render(<PinButton repo={r} member={member} />)) }
const buttons = (text: string) => [...host.querySelectorAll('button')].filter((b) => b.textContent?.trim() === text)
const header = () => host.querySelector<HTMLButtonElement>('[data-testid="pin-button"]')!
const open = async () => { await act(async () => header().click()) }

describe('Pin on a public repo', () => {
  it('is shown signed out too, and asks to sign in like Fork', async () => {
    state.identity = null; state.check.mockReset(); await render(); await open()
    expect(header().textContent?.trim()).toBe('Pin')
    expect(state.check).toHaveBeenCalledWith(0, 'core', 'pin this repo', expect.stringContaining('keeps a copy of this repo’s files on your own storage'))
    expect(host.querySelector('[role="dialog"]')).toBeNull()
  })

  it('is not offered for a repo Platform keeps whole, unless you have records to unpin', async () => {
    state.pinnable = false
    state.identity = null; await render(); expect(host.querySelector('button')).toBeNull()
    state.identity = 'me'; publicPin({}, { packs: [pack(1)], mine: [], missing: [], onPlatform: [pack(1)], tooLarge: [] }); await render()
    expect(host.querySelector('button')).toBeNull()
    publicPin({}, { packs: [pack(1)], mine: [mine(1)], missing: [], onPlatform: [], tooLarge: [] }); await render()
    expect(header().textContent?.trim()).toBe('Pinned')
  })

  it('holds its place unseen while it reads whether there is anything to pin', async () => {
    state.pinnable = null; state.identity = null; await render()
    expect(header().className).toContain('invisible')
    expect(header().getAttribute('aria-hidden')).toBe('true')
  })

  it('says plainly that Platform already keeps a repo stored there, with Done as the one action', async () => {
    publicPin({}, { packs: [pack(1)], mine: [], missing: [], onPlatform: [pack(1)], tooLarge: [] }); await render(); await open()
    expect(host.querySelector('[data-testid="pin-state"]')?.textContent).toBe('Dash Platform keeps this repository’s files permanently, so there is nothing to pin.')
    expect(buttons('Done')).toHaveLength(1)
    expect(buttons('Close')).toHaveLength(0)
    expect(host.querySelector('[data-testid="cost"]')).toBeNull()
  })

  it('reopens after storage setup sends you back', async () => {
    history.replaceState(null, '', '/owner/repo?repo=r#pin'); await render()
    expect(host.querySelector('[role="dialog"]')).not.toBeNull()
    expect(location.hash).toBe('')
    expect(location.search).toBe('?repo=r')
  })

  it('labels the header button from your records', async () => {
    await render(); expect(header().textContent?.trim()).toBe('Pin')
    publicPin({}, { packs: [pack(1), pack(2)], mine: [mine(1)], missing: [pack(2)], onPlatform: [], tooLarge: [] }); await render()
    expect(header().textContent?.trim()).toBe('Update pin (1 new)')
    publicPin({}, { packs: [pack(1)], mine: [mine(1)], missing: [], onPlatform: [], tooLarge: [] }); await render()
    expect(header().textContent?.trim()).toBe('Pinned')
    publicPin({}, { packs: [pack(1), pack(2, 600 * 1048576)], mine: [mine(1)], missing: [], onPlatform: [], tooLarge: [pack(2, 600 * 1048576)] }); await render()
    expect(header().textContent?.trim()).toBe('Update pin (1 new)')
  })

  it('reads your records and the repo again when the dialog opens', async () => {
    await render(); await open()
    expect(state.pub['refresh']).toHaveBeenCalledOnce()
  })

  it('says plainly when the repo changed since the price was shown', async () => {
    publicPin({ notice: 'This repository changed since the price was shown. Check the new total and press Pin again.' })
    await render(); await open()
    expect(host.querySelector('[data-testid="pin-notice"]')?.getAttribute('role')).toBe('status')
    expect(buttons('Pin')).toHaveLength(2)
  })

  it('shows the plan and price, then pins on one click', async () => {
    await render(); await open()
    expect(host.querySelector('[data-testid="pin-plan"]')?.textContent).toBe('2 files · 2.0 MB → r2')
    expect(Number(host.querySelector('[data-testid="cost"]')?.textContent)).toBeGreaterThan(0)
    expect(host.querySelector('select')).toBeNull()
    await act(async () => buttons('Pin')[1]!.click())
    expect(state.pub['start']).toHaveBeenCalledWith(expect.objectContaining({ credits: expect.any(Number) }))
  })

  it('offers a storage picker only with more than one profile', async () => {
    publicPin({ profiles: [R2, KUBO] }); await render(); await open()
    expect([...host.querySelectorAll('option')].map((o) => o.value)).toEqual(['r2', 'node'])
  })

  it('updates only the new files, and offers Unpin', async () => {
    publicPin({}, { packs: [pack(1), pack(2)], mine: [mine(1)], missing: [pack(2)], onPlatform: [], tooLarge: [] })
    await render(); await open()
    expect(host.querySelector('[data-testid="pin-plan"]')?.textContent).toBe('1 file · 1.0 MB → r2')
    await act(async () => buttons('Update pin (1 new)')[1]!.click())
    expect(state.pub['start']).toHaveBeenCalledOnce()
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="pin-unpin"]')!.click())
    expect(state.pub['unpin']).toHaveBeenCalledOnce()
  })

  it('says Pinned with Done as the one closing action', async () => {
    publicPin({}, { packs: [pack(1)], mine: [mine(1)], missing: [], onPlatform: [], tooLarge: [] })
    await render(); await open()
    expect(host.querySelector('[data-testid="pin-state"]')?.textContent).toBe('Pinned: every file has a copy on your storage.')
    expect(buttons('Done')).toHaveLength(1)
    expect(buttons('Close')).toHaveLength(0)
    expect(host.querySelector('[data-testid="cost"]')).toBeNull()
  })

  it('names the command in the main text when every file left is too large for the browser', async () => {
    publicPin({}, { packs: [pack(1), pack(2, 600 * 1048576)], mine: [mine(1)], missing: [], onPlatform: [], tooLarge: [pack(2, 600 * 1048576)] })
    await render(); await open()
    expect(host.querySelector('[data-testid="pin-state"]')?.textContent).toBe('1 file has a copy on your storage. 1 file over 512 MiB is too large for the browser; pin it with:')
    expect(buttons('Done')).toHaveLength(1)
    expect(buttons('Close')).toHaveLength(0)
    expect(host.querySelector('[role="dialog"]')?.querySelector(':scope details')?.contains(host.querySelector('[data-testid="pin-state"]'))).toBeFalsy()
    expect(host.textContent).toContain(`dg repo pin owner/repo --follow ${dgNetworkFlags()}`)
  })

  it('leads to storage setup and the self-host guide when there is no usable storage', async () => {
    // The address bar shows the short URL; the way back is the route, which client navigation can reach.
    history.replaceState(null, '', '/owner/repo')
    publicPin({ profiles: [], profile: null }); await render(); await open()
    const setup = [...host.querySelectorAll('a')].find((a) => a.textContent === 'Set up storage')
    expect(setup?.getAttribute('href')).toBe(`/settings/storage/?next=${encodeURIComponent('/repo/?owner=owner&name=repo#pin')}`)
    expect([...host.querySelectorAll('a')].find((a) => a.textContent === 'Self-host guide')?.getAttribute('href')).toBe('/docs/self-host-backend/')
    expect([...host.querySelectorAll('[role="dialog"] button')].map((b) => b.textContent?.trim())).not.toContain('Pin')
  })

  it('keeps detail, large-file counts and the follow command collapsed', async () => {
    publicPin({}, { packs: [pack(1), pack(2, 600 * 1048576)], mine: [], missing: [pack(1)], onPlatform: [], tooLarge: [pack(2, 600 * 1048576)] })
    await render(); await open()
    const details = host.querySelector('details')!
    expect(details.open).toBe(false)
    expect(details.textContent).toContain('1 file over 512 MiB needs the command below.')
    expect(details.textContent).toContain(`dg repo pin owner/repo --follow ${dgNetworkFlags()}`)
  })

  it('gives small sizes in readable units, not 0.0 MiB', async () => {
    publicPin({ rows: [{ index: 1, total: 1, packHash: 'a'.repeat(64), sizeBytes: 49457, state: 'done' }] }, { packs: [pack(1, 847)], mine: [], missing: [pack(1, 847)], onPlatform: [], tooLarge: [] })
    await render(); await open()
    expect(host.querySelector('[data-testid="pin-plan"]')?.textContent).toBe('1 file · 847 B → r2')
    expect(host.querySelector('[aria-label="Copy progress"]')?.textContent).toContain('48 KB · done')
  })

  it('shows where a run is, and cancels it', async () => {
    publicPin({ running: 'pin', rows: [{ index: 2, total: 3, packHash: pack(1).packHash, sizeBytes: 1, state: 'copying' }] })
    await render(); await open()
    expect(host.textContent).toContain('Copying 2 of 3…')
    await act(async () => buttons('Cancel')[0]!.click())
    expect(state.pub['cancel']).toHaveBeenCalled()
  })
})

describe('Pin on a private repo (IPFS only, members)', () => {
  const priv = { ...repo, visibility: 'private' } as RepoRef
  const openPrivate = async () => { await act(async () => buttons('Pin')[0]!.click()) }

  it('is shown only to members', async () => {
    await render(priv); expect(buttons('Pin')).toHaveLength(0)
    await render(priv, true); expect(buttons('Pin')).toHaveLength(1)
  })

  it('is not offered when Platform keeps every file, and holds its place while that is read', async () => {
    state.pinnable = false; await render(priv, true); expect(host.querySelector('button')).toBeNull()
    state.pinnable = null; await render(priv, true)
    expect(header().className).toContain('invisible')
    expect(header().getAttribute('aria-hidden')).toBe('true')
  })

  it('says plainly when nothing can be pinned, with no consent box or disabled Pin', async () => {
    state.targets = []; state.notOnIpfs = 14; await render(priv, true); await openPrivate()
    expect(host.querySelector('[data-testid="pin-state"]')?.textContent).toBe('None of this repository’s files are on IPFS, so there is nothing to pin to your node.')
    expect(host.querySelector('input[type="checkbox"]')).toBeNull()
    expect(host.textContent).not.toContain('dg ipfs up')
    expect(buttons('Pin')).toHaveLength(1)
    expect(buttons('Done')).toHaveLength(1)
    await act(async () => buttons('Done')[0]!.click()); expect(state.cancel).toHaveBeenCalledOnce()
  })

  it('shows only the reading line until the plan arrives', async () => {
    state.planReady = false; state.profile = false; await render(priv, true); await openPrivate()
    expect(host.textContent).toContain('Reading the repository’s files…')
    expect(host.querySelector('input[type="checkbox"]')).toBeNull()
    expect(host.textContent).not.toContain('dg ipfs up')
  })

  it('requires explicit consent before pinning', async () => {
    await render(priv, true); await openPrivate()
    expect(host.textContent).toContain('1 file · 1.0 MB · cost 0 DASH (uses your disk)')
    expect(host.textContent).toContain("My IP address will be listed on IPFS as holding this private repo's encrypted files.")
    expect(buttons('Pin')[1]!.disabled).toBe(true)
    await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
    await act(async () => buttons('Pin')[1]!.click())
    expect(state.start).toHaveBeenCalledWith(true)
    expect(host.textContent).toContain(`dg ipfs pin owner/repo --follow ${dgNetworkFlags()}`)
  })

  it('offers node setup when none is configured and cancels on close', async () => {
    state.profile = false; await render(priv, true); await openPrivate()
    expect(host.textContent).toContain('dg ipfs up'); expect(buttons('Pin')[1]!.disabled).toBe(true)
    await act(async () => buttons('Close')[0]!.click()); expect(state.cancel).toHaveBeenCalledOnce()
  })

  it.each([
    ['https://custom.example', '/repo/', "dg ipfs up --origin 'https://custom.example'"],
    ['https://ipfs.io', '/ipfs/bafy/repo/', 'Open Forge from its own address'],
    ['https://example.ipns.dweb.link', '/repo/', 'Open Forge from its own address'],
  ])('uses origin-aware setup on %s%s', async (origin, pathname, expected) => {
    state.profile = false; vi.stubGlobal('location', { origin, pathname })
    await render(priv, true); await openPrivate()
    expect(host.textContent).toContain(expected)
  })

  it('keeps unreachable-pack and invalid-CID skip counts in the collapsed details', async () => {
    state.unavailable = 2; state.invalid = 3
    await render(priv, true); await openPrivate()
    const details = host.querySelector('[role="dialog"] details')!
    expect(details.hasAttribute('open')).toBe(false)
    expect(details.textContent).toContain('2 files skipped: no reachable copy to check.')
    expect(details.textContent).toContain('3 IPFS addresses skipped: invalid CID.')
  })
})
