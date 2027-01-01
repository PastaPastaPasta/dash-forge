// @vitest-environment jsdom
/**
 * The repo home's last-seen file list: painted while the page reads, labelled as not re-checked,
 * then replaced by the fresh list, which says so when the branch moved since.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ResolvedRef, RepoRef } from '@/lib/repo'
import type { RepoHome, TreeEntry } from '@/lib/view'

vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }))

// The browse context: loading until a test says it is ready, then a reader whose root tree is `fresh.entries`.
const browse = vi.hoisted(() => ({ ready: false }))
const fresh = vi.hoisted(() => ({ entries: [] as TreeEntry[], fail: false, blob: new Promise<Uint8Array>(() => undefined) }))
vi.mock('@/components/repo/browse-boundary', () => ({
  BrowseBoundary: ({ loading, children }: { loading?: React.ReactNode; children: (reader: unknown, retry: () => void) => React.ReactNode }) =>
    browse.ready ? <>{children({}, () => undefined)}</> : <>{loading ?? <p>spinner</p>}</>,
}))
// What the branch's last push holds, and the browse context another page left (`peekBrowseState`).
const push = vi.hoisted(() => ({ root: null as unknown, asked: 0, browsed: undefined as unknown }))
vi.mock('@/lib/view/first-root', () => ({
  loadFirstRoot: async () => {
    push.asked += 1
    return push.root
  },
}))
vi.mock('@/hooks/use-sdk', async (orig) => ({ ...(await orig<object>()), useSdk: () => ({ sdk: {}, ready: true, network: 'devnet', status: { phase: 'ready' }, recoveries: 0 }) }))
vi.mock('@/components/repo/resolved-tip', () => ({
  ResolvedTip: ({ tip, children }: { tip: string; children: (p: { oid: string; type: 'commit' }) => React.ReactNode }) => <>{children({ oid: tip, type: 'commit' })}</>,
}))
vi.mock('@/lib/view', async (orig) => ({
  ...(await orig<typeof import('@/lib/view')>()),
  peekBrowseState: () => push.browsed,
  commitRootTree: async () => {
    if (fresh.fail) throw new Error('Storage stopped answering')
    return { tree: 't'.repeat(40) }
  },
  readTree: async () => fresh.entries,
  pickReadme: (entries: readonly TreeEntry[]) => entries.find((e) => e.name === 'README.md'),
  readBlob: () => fresh.blob,
}))
vi.mock('@/components/repo/commit-column', async (orig) => ({
  ...(await orig<typeof import('@/components/repo/commit-column')>()),
  useLastCommits: () => ({ found: new Map(), done: true }),
  countWithHistory: async () => null,
  CommitCell: () => null,
  SearchOlderHistory: () => null,
}))
vi.mock('@/components/repo/latest-commit', () => ({ LatestCommit: () => <div data-testid="latest-commit">latest</div> }))
vi.mock('@/components/repo/go-to-file', () => ({ GoToFile: () => null }))
vi.mock('@/components/repo/ref-switcher', async (orig) => ({ ...(await orig<typeof import('@/components/repo/ref-switcher')>()), RefSwitcher: () => <button type="button">main</button> }))
vi.mock('@/components/repo/recent-push-banner', () => ({ RecentPushBanner: () => null }))
vi.mock('@/components/repo/phone-clone', () => ({ PhoneCloneBox: () => null }))
vi.mock('@/components/repo/unfinished-fork', () => ({ UnfinishedFork: () => <p>unfinished fork</p> }))
vi.mock('@/components/repo/fork-sync', () => ({ ForkSyncBar: () => null }))
vi.mock('@/lib/view/repo-facts', () => ({ loadRepoFacts: async () => undefined }))
vi.mock('@/components/repo/permalink', () => ({ pinnedHref: () => '', usePermalinkKey: () => undefined }))
vi.mock('@/hooks/use-repo-chrome', () => ({ useViewerRole: () => ({ role: null, known: true, failed: false, retry: () => undefined }) }))

const { RepoHomeContent } = await import('./repo-home-content')
const { CachedRootView, settlePreview, UPDATED_NOTE_MS } = await import('./cached-root')
const { readRootCache, rootCacheKey, writeRootCache } = await import('@/lib/view/root-cache')
const { ACTIVE_NETWORK } = await import('@/lib/constants')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OWNER = 'AyvEsSQfK5qBotCsi2gZpePa7DcniqWzZ281TaNsJGv7'
const OLD = '1'.repeat(40)
const NEW = '2'.repeat(40)
const file = (name: string): TreeEntry => ({ name, mode: 0o100644, oid: 'b'.repeat(40) })
const addr = { owner: OWNER, name: 'dash-forge', repoId: 'repoA' }
const home = (tip: string, repo: Partial<RepoRef> = {}): RepoHome =>
  ({
    repo: { repoId: 'repoA', ownerId: OWNER, name: 'dash-forge', visibility: 'public', forge: {}, ...repo },
    v2: { forkOf: null },
    description: '',
    config: null,
    defaultBranch: 'main',
    branches: [{ refName: 'refs/heads/main', refNameHash: '', state: { state: 'resolved', oid: tip } } as unknown as ResolvedRef],
    tags: [],
    starCount: 0,
    backend: { mode: 0, kind: 'platform', uris: [] },
  }) as unknown as RepoHome
const preview = (commit: string, at = Date.now() - 3 * 60_000) => ({
  entry: { repoId: 'repoA', ownerId: OWNER, ref: '', refName: 'main', commit, entries: [file('Cargo.toml')], at },
  seen: false,
  retired: false,
})

let host: HTMLDivElement
let root: Root
let storage: Map<string, string>
beforeEach(() => {
  browse.ready = false
  push.root = null
  push.asked = 0
  push.browsed = undefined
  fresh.entries = [file('Cargo.toml'), file('NEW.md')]
  fresh.fail = false
  fresh.blob = new Promise(() => undefined)
  storage = new Map()
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
const q = (testId: string): Element | null => host.querySelector(`[data-testid="${testId}"]`)
const flush = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await act(async () => undefined)
}

describe("the last push's list", () => {
  const pushed = { tip: NEW, commit: {}, entries: [file('PUSHED.md')], reader: {} }

  it('shows while the packs cannot be browsed yet, then gives way to the full page', async () => {
    push.root = pushed
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} />))
    expect(host.textContent).toContain('spinner')
    await flush()
    expect(q('root-first')?.textContent).toContain('PUSHED.md')
    expect(q('latest-commit')).not.toBeNull()
    browse.ready = true
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} />))
    await flush()
    expect(q('root-first')).toBeNull()
    expect(host.textContent).toContain('NEW.md')
  })

  it('leaves the loading state when the last push does not hold it', async () => {
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} />))
    await flush()
    expect(push.asked).toBe(1)
    expect(q('root-first')).toBeNull()
    expect(host.textContent).toContain('spinner')
  })

  it('is not read beside a last-seen list, nor after it, nor once the packs can be browsed', async () => {
    const p = preview(OLD)
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} preview={p} />))
    await flush()
    expect(push.asked).toBe(0)
    browse.ready = true
    push.browsed = { kind: 'ready' }
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} preview={p} />))
    await flush()
    act(() => root.render(<RepoHomeContent home={home(OLD)} addr={addr} preview={p} />))
    await flush()
    expect(push.asked).toBe(0)
  })
})

describe('the last-seen list', () => {
  it('is labelled as not yet re-checked, with none of the fresh page chrome', () => {
    act(() => root.render(<CachedRootView preview={preview(OLD)} addr={addr} refParam="" />))
    expect(q('root-cached-label')?.textContent).toBe('Last seen 3m ago · checking…')
    expect(host.textContent).toContain('Cargo.toml')
    expect(q('latest-commit')).toBeNull()
    expect(host.textContent).not.toMatch(/verified/i)
  })

  it('stands in for the loading state, then gives way to the fresh list with what it moved to', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const p = preview(OLD)
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} preview={p} />))
    expect(q('root-cached-label')).not.toBeNull()
    expect(host.textContent).not.toContain('spinner')

    browse.ready = true
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} preview={p} />))
    await flush()
    expect(q('root-cached')).toBeNull()
    expect(host.textContent).toContain('NEW.md')
    expect(q('root-updated')?.textContent).toBe('Updated to 2222222')

    await act(async () => void vi.advanceTimersByTime(UPDATED_NOTE_MS + 10))
    expect(q('root-updated')?.textContent).toBe('')
  })

  it('just drops the label when the branch did not move', async () => {
    const p = preview(NEW)
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} preview={p} />))
    browse.ready = true
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} preview={p} />))
    await flush()
    expect(q('root-cached')).toBeNull()
    expect(q('root-updated')?.textContent).toBe('')
  })

  it('keeps what the fresh page showed of a public repo for the next visit', async () => {
    browse.ready = true
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} />))
    await flush()
    const kept = readRootCache(ACTIVE_NETWORK.key, addr, '')
    expect(kept?.commit).toBe(NEW)
    expect(kept?.entries.map((e) => e.name)).toEqual(['Cargo.toml', 'NEW.md'])
  })

  it("keeps nothing read through a member's lane", async () => {
    browse.ready = true
    act(() => root.render(<RepoHomeContent home={home(NEW, { lane: {} as RepoRef['lane'] })} addr={addr} />))
    await flush()
    expect(storage.size).toBe(0)
  })

  it('keeps the list for a signed-in reader holding a letter key', async () => {
    browse.ready = true
    act(() => root.render(<RepoHomeContent home={home(NEW, { letters: {} as RepoRef['letters'] })} addr={addr} />))
    await flush()
    expect(readRootCache(ACTIVE_NETWORK.key, addr, '')?.commit).toBe(NEW)
  })

  it('is not shown, and is dropped, once the repo turns out to be private', async () => {
    writeRootCache(ACTIVE_NETWORK.key, addr, preview(OLD).entry)
    const p = preview(OLD)
    act(() => root.render(<RepoHomeContent home={home(NEW, { visibility: 'private' })} addr={addr} preview={p} />))
    await flush()
    expect(q('root-cached')).toBeNull()
    settlePreview(p, home(NEW, { visibility: 'private' }), addr)
    expect(readRootCache(ACTIVE_NETWORK.key, addr, '')).toBeUndefined()
  })

  it('gives way to the error when the fresh read fails, never standing in as the current list', async () => {
    fresh.fail = true
    const p = preview(OLD)
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} preview={p} />))
    browse.ready = true
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} preview={p} />))
    await flush()
    expect(q('root-cached')).toBeNull()
    expect(host.textContent).not.toContain('Cargo.toml')
    expect(host.textContent).toContain('Storage stopped answering')
    expect(storage.size).toBe(0)
  })

  it('drops every kept ref of a repo that resolved private or hidden, with no list for this ref', () => {
    writeRootCache(ACTIVE_NETWORK.key, addr, { ...preview(OLD).entry, ref: 'dev' })
    settlePreview(null, home(NEW, { visibility: 'private' }), addr)
    expect(readRootCache(ACTIVE_NETWORK.key, addr, 'dev')).toBeUndefined()

    writeRootCache(ACTIVE_NETWORK.key, addr, { ...preview(OLD).entry, ref: 'dev' })
    settlePreview(null, { ...home(NEW), hidden: true }, addr)
    expect(storage.has(rootCacheKey(ACTIVE_NETWORK.key, 'repoA', 'dev'))).toBe(false)
  })

  it('keeps the last-seen README while the README of the same commit is read', async () => {
    fresh.entries = [file('Cargo.toml'), file('README.md')]
    const p = { ...preview(NEW), entry: { ...preview(NEW).entry, readme: { name: 'README.md', text: 'Kept readme' } } }
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} preview={p} />))
    browse.ready = true
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} preview={p} />))
    await flush()
    expect(q('root-cached')).toBeNull()
    expect(host.textContent).toContain('Kept readme')
    expect(host.textContent).not.toContain('Reading README')
  })

  it('reads the README afresh when the commit moved since it was seen', async () => {
    fresh.entries = [file('Cargo.toml'), file('README.md')]
    const p = { ...preview(OLD), entry: { ...preview(OLD).entry, readme: { name: 'README.md', text: 'Kept readme' } } }
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} preview={p} />))
    browse.ready = true
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} preview={p} />))
    await flush()
    expect(q('root-cached')).toBeNull()
    expect(host.textContent).not.toContain('Kept readme')
    expect(host.textContent).toContain('Reading README')
  })

  it('is never painted again once the fresh list has shown', async () => {
    const p = preview(OLD)
    browse.ready = true
    act(() => root.render(<RepoHomeContent home={home(NEW)} addr={addr} preview={p} />))
    await flush()
    expect(host.textContent).toContain('NEW.md')
    // A newer tip lands while the browse context is read again.
    browse.ready = false
    act(() => root.render(<RepoHomeContent home={home('3'.repeat(40))} addr={addr} preview={p} />))
    expect(q('root-cached')).toBeNull()
    expect(q('root-cached-label')).toBeNull()
  })

  it('offers Try again once checking is slow', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const retry = vi.fn()
    act(() => root.render(<CachedRootView preview={preview(OLD)} addr={addr} refParam="" onRetry={retry} />))
    expect(host.textContent).not.toContain('Try again')
    await act(async () => void vi.advanceTimersByTime(20_000))
    expect(q('root-cached-label')?.textContent).toContain('still checking…')
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Try again')
    act(() => button?.click())
    expect(retry).toHaveBeenCalledTimes(1)
  })
})

describe('a fork whose default branch has not arrived', () => {
  it('is unfinished, even when a tag of the same name gives the page a tip', async () => {
    browse.ready = true
    const whole = home(NEW)
    const fork = { ...whole, v2: { ...whole.v2, forkOf: 'P' }, branches: [], tags: [{ ...whole.branches[0], refName: 'refs/tags/main' }] } as unknown as RepoHome
    act(() => root.render(<RepoHomeContent home={fork} addr={addr} />))
    await flush()
    expect(host.textContent).toContain('unfinished fork')
    act(() => root.render(<RepoHomeContent home={{ ...whole, v2: fork.v2 }} addr={addr} />))
    await flush()
    expect(host.textContent).not.toContain('unfinished fork')
  })
})
