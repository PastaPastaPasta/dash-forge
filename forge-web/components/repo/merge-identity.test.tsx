// @vitest-environment jsdom
/**
 * QW4-027, w25: a merge commit needs the merger's commit name and email. With none set, the merge
 * box shows the fields in place (as the file editor's commit does), never by sending the merger to
 * Settings and away from the box. The merge button stays enabled: its click checks the fields,
 * saves them and merges, with no Save of their own.
 */

import { act, useSyncExternalStore } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { PullView, RepoRef } from '@/lib/repo'
import type { RepoHome } from '@/lib/view'
import { PullMerge } from './pull-merge'

const HEAD = 'aa'.repeat(20)
const BASE = 'bb'.repeat(20)
const reader = { readObject: vi.fn() }

type Prefs = { mergeName: string; mergeEmail: string; diffLayout: string }
const prefs: { value: Prefs; subs: Set<() => void> } = { value: { mergeName: '', mergeEmail: '', diffLayout: 'split' }, subs: new Set() }
function setPrefs(patch: Partial<Prefs>): void {
  prefs.value = { ...prefs.value, ...patch }
  for (const f of prefs.subs) f()
}

vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'devnet', status: { phase: 'ready' } }) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ signer: { identityId: 'me' }, identity: 'me' }) }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ check: () => true, failed: (e: unknown) => String(e), disabledReason: null }) }))
vi.mock('@/hooks/use-prefs', () => ({
  usePrefs: () => {
    const value = useSyncExternalStore(
      (f) => {
        prefs.subs.add(f)
        return () => prefs.subs.delete(f)
      },
      () => prefs.value,
    )
    return [value, setPrefs]
  },
  useMinWidth: () => true,
}))
vi.mock('@/hooks/use-storage-config', () => ({ useStorageConfig: () => ({ config: { profiles: [], policies: [] }, usable: { profiles: [], policies: [] }, needsUnlock: false, sealed: false, error: null, storedSince: async () => false }) }))
vi.mock('@/lib/storage', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/storage')>()), policyForRepo: () => null }))
// The check: the two sides changed different files, so the merge makes a commit (authored).
vi.mock('@/lib/merge/client', () => ({
  checkMergeInWorker: async () => ({ check: 'merge', conflictPaths: [] as string[], packEstimate: { bytes: 4000, objectCount: 4 } }),
  runMergeInWorker: vi.fn(),
}))
vi.mock('@/components/repo/pull-diff', () => ({
  useComparisonSides: () => ({ sides: { base: reader, head: reader }, baseOnly: reader, sidesKey: 'k' }),
  pullBase: () => ({ baseRefName: 'refs/heads/main', baseTipOid: BASE, baseOidAtOpen: BASE }),
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const repo = { repoId: 'R', name: 'repo', visibility: 'public' } as unknown as RepoRef
const home = { repo, branches: [{ refName: 'refs/heads/main', state: { state: 'resolved', oid: BASE } }], config: { protectedPatterns: [] } } as unknown as RepoHome
const pull = {
  id: 'P',
  number: 1,
  title: 'Greet',
  body: '',
  author: 'someone',
  headOid: HEAD,
  baseRefName: 'refs/heads/main',
  mergeBaseRefName: 'refs/heads/main',
  baseTipOid: BASE,
  sourceId: 'R',
  sourceRefName: 'refs/heads/feature',
  state: { open: true, merged: false, draft: false, baseRef: 'refs/heads/main' },
} as unknown as PullView

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  setPrefs({ mergeName: '', mergeEmail: '' })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const buttons = (): HTMLButtonElement[] => [...host.querySelectorAll('button')]
const mergeButton = (): HTMLButtonElement => host.querySelector<HTMLButtonElement>('[data-testid="merge-submit"]')!
const field = (id: string): HTMLInputElement => host.querySelector<HTMLInputElement>(`[data-testid="${id}"]`)!
function type(el: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

// The merge's first step re-reads the members; stopping there shows the click went on to merge.
const recheckMembers = vi.fn(async () => 'stopped for the test')
async function render(): Promise<void> {
  recheckMembers.mockClear()
  await act(async () => root.render(<PullMerge recheckMembers={recheckMembers} repo={repo} home={home} pull={pull} canMerge isMaintainer checkout="dg pr checkout 1" onMerged={() => undefined} />))
  await act(async () => undefined)
}

describe('the merge box with no commit name and email (QW4-027, w25)', () => {
  it('keeps the merge button enabled, with the fields open beside it and no Save', async () => {
    await render()
    const ask = host.querySelector('[data-testid="merge-identity"]')
    expect(ask).not.toBeNull()
    expect(ask!.querySelector('[data-testid="commit-identity-fields"]')).not.toBeNull()
    expect(mergeButton().disabled).toBe(false)
    expect(buttons().map((b) => b.textContent)).not.toContain('Save')
    expect(buttons().map((b) => b.textContent)).not.toContain('Set name and email')
  })

  it('a click with empty fields says what is missing at the field and does not merge', async () => {
    await render()
    await act(async () => mergeButton().click())
    expect(field('commit-identity-name-problem').textContent).toBe('Enter your commit name.')
    expect(field('commit-identity-email-problem').textContent).toBe('Enter your commit email.')
    expect(document.activeElement).toBe(field('commit-identity-name'))
    expect(recheckMembers).not.toHaveBeenCalled()
    expect(prefs.value).toMatchObject({ mergeName: '', mergeEmail: '' })
  })

  it('a click with a bad email focuses the email and does not merge', async () => {
    await render()
    await act(async () => type(field('commit-identity-name'), 'QA Owner'))
    await act(async () => type(field('commit-identity-email'), 'not-an-email'))
    await act(async () => mergeButton().click())
    expect(host.querySelector('[data-testid="commit-identity-name-problem"]')).toBeNull()
    expect(field('commit-identity-email-problem').textContent).toBe('Enter an email like alice@example.com.')
    expect(document.activeElement).toBe(field('commit-identity-email'))
    expect(recheckMembers).not.toHaveBeenCalled()
  })

  it('a click with the fields filled saves them and merges in the same click', async () => {
    await render()
    await act(async () => type(field('commit-identity-name'), ' QA Owner '))
    await act(async () => type(field('commit-identity-email'), 'owner@example.invalid'))
    await act(async () => mergeButton().click())
    expect(prefs.value).toMatchObject({ mergeName: 'QA Owner', mergeEmail: 'owner@example.invalid' })
    expect(recheckMembers).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[data-testid="merge-identity"]')).toBeNull()
    expect(host.textContent).toContain('Merge stopped. stopped for the test')
  })

  it('with a name and email saved, shows no fields and merges as before', async () => {
    setPrefs({ mergeName: 'Saved One', mergeEmail: 'saved@example.invalid' })
    await render()
    expect(host.querySelector('[data-testid="merge-identity"]')).toBeNull()
    await act(async () => mergeButton().click())
    expect(recheckMembers).toHaveBeenCalledTimes(1)
    expect(prefs.value).toMatchObject({ mergeName: 'Saved One', mergeEmail: 'saved@example.invalid' })
  })
})
