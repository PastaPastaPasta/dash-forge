// @vitest-environment jsdom
/** What the key banner says while someone who left still has the current key, to each reader. */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepoHome } from '@/lib/view'

const LEFT = 'EA8HsynH63cw1i8xQLoARwk43sDf74HrKut1D4RV3L35'
const reader = vi.hoisted(() => ({ maintainer: false }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: 'ME' }) }))
vi.mock('@/hooks/use-private-write', () => ({ usePrivateWrite: () => ({ context: null, done: () => undefined }) }))
vi.mock('@/components/author', () => ({ Author: ({ identityId }: { identityId: string }) => <span>{identityId}</span> }))
vi.mock('@/components/encryption-key-panel', () => ({ EncryptionKeyPanel: () => null }))
vi.mock('@/lib/repo/private-session', async (orig) => ({ ...(await orig<object>()), isMaintainer: () => reader.maintainer }))
vi.mock('@/lib/repo/private-members', async (orig) => ({
  ...(await orig<object>()),
  planRepair: () => (reader.maintainer ? { rotate: [LEFT], wrap: [], waiting: [], burned: false } : null),
}))

import { PrivateBanner } from './private-banner'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function show(o: { maintainer?: boolean; holdsKey?: boolean; visibility?: 'private' | 'public' } = {}): string[] {
  reader.maintainer = o.maintainer === true
  const session = {
    members: [],
    anchors: new Map(),
    suspectManifests: new Set(),
    resolution: { currentEpoch: 1, writeEpoch: null, keys: new Map(o.holdsKey === false ? [] : [[1, {}]]), burned: new Set(), alerts: [], repair: { rotate: true, nonMembers: [new Uint8Array(32)], missingWraps: [] } },
  }
  const access = { access: 'member', session }
  const visibility = o.visibility ?? 'private'
  const home = { repo: { repoId: 'R', visibility, forge: {} }, ...(visibility === 'public' ? { lane: access } : { private: access }) } as unknown as RepoHome
  act(() => root.render(<PrivateBanner home={home} />))
  return [...host.querySelectorAll('[data-testid]')].map((e) => e.getAttribute('data-testid')!).filter((t) => t.startsWith('private-'))
}

describe('the key banner while someone who left still has the current key', () => {
  it('gives a maintainer who holds it the repair alone', () => {
    expect(show({ maintainer: true })).toEqual(['private-repair'])
  })

  it('tells another member why nothing can be written, not that they lack the key', () => {
    expect(show()).toEqual(['private-exposed'])
    expect(host.textContent).toMatch(/nothing can be written until a maintainer runs Repair/)
    show({ visibility: 'public' })
    expect(host.textContent).toMatch(/nothing members-only can be written/)
  })

  it('tells a member without it that they lack it', () => {
    expect(show({ holdsKey: false })).toEqual(['private-no-current'])
  })
})
