// @vitest-environment jsdom
/** Below `lg` the rail follows the content: Verification alone, except on the repo home (w30). */

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'

const env = { wide: false }
vi.mock('@/hooks/use-prefs', () => ({ useMinWidth: () => env.wide }))
vi.mock('@/hooks/use-repo-chrome', () => ({ useViewerRole: () => ({ role: 'reader', known: true }), useLatestRelease: () => ({ data: null, loading: false }) }))
vi.mock('@/hooks/use-repo-trust', () => ({ useRepoTrust: () => ({}) }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: null, ready: false, network: 'testnet' }) }))
vi.mock('@/components/ui/trust-panel', () => ({ TrustPanel: () => <p>Verification</p> }))
vi.mock('@/components/repo/clone-box', () => ({ CloneBox: () => <p>Clone</p> }))
vi.mock('@/components/repo/mirror-claim', () => ({ MirrorClaim: () => null }))

import type { RepoHome, SelectedRef } from '@/lib/view'
import { RepoRail } from './repo-rail'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const home = {
  repo: { repoId: 'R', ownerId: 'O', name: 'p', visibility: 'public', forge: {} },
  v2: { topics: [], forkOf: null },
  defaultBranch: 'main',
  branches: [],
  tags: [],
  starCount: 0,
  backend: { mode: 0, kind: 'platform', uris: [] },
} as unknown as RepoHome
const selected = { name: 'main', ref: undefined, isTag: false } as SelectedRef

it.each([
  [false, 'verification', false],
  [false, 'all', true],
  [true, 'verification', true],
] as const)('wide %s, on phones %s: the whole rail %s', (wide, onPhones, whole) => {
  env.wide = wide
  const el = document.createElement('div')
  const root = createRoot(el)
  act(() => root.render(<RepoRail home={home} addr={{ owner: 'o', name: 'p' }} selected={selected} onPhones={onPhones} />))
  expect(el.textContent).toContain('Verification')
  expect(el.textContent?.includes('Default branch')).toBe(whole)
  act(() => root.unmount())
})

it('offers Clone only once there is something to clone', () => {
  env.wide = true
  const tip = { refName: 'refs/heads/main', state: { state: 'resolved', oid: 'a'.repeat(40) } }
  const el = document.createElement('div')
  const root = createRoot(el)
  const clone = (h: RepoHome): boolean => {
    act(() => root.render(<RepoRail home={h} addr={{ owner: 'o', name: 'p' }} selected={selected} />))
    return [...el.querySelectorAll('p')].some((p) => p.textContent === 'Clone')
  }
  expect(clone(home)).toBe(false)
  expect(clone({ ...home, branches: [tip] } as unknown as RepoHome)).toBe(true)
  expect(clone({ ...home, tags: [{ ...tip, refName: 'refs/tags/v1' }] } as unknown as RepoHome)).toBe(true)
  act(() => root.unmount())
})
