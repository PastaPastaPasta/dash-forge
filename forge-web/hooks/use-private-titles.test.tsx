// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tab = vi.hoisted(() => ({ scope: 'full', generation: 0, close: () => undefined as void, release: null as null | (() => void), reads: 0 }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: 'ME', unlockScope: tab.scope }) }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: SDK, ready: true, network: 'testnet' }) }))
vi.mock('@/lib/auth/encryption-key', async (orig) => ({ ...(await orig<object>()), encryptionOps: async () => ({}) }))
vi.mock('@/lib/repo/private-session', async (orig) => ({
  ...(await orig<object>()),
  loadPrivateSessionCached: async () => ({}),
  sessionUnwrapper: () => ({}),
  privateSessionGeneration: () => tab.generation,
  onPrivateSessionsClosed: (f: () => void) => {
    tab.close = () => {
      tab.generation++
      f()
    }
    return () => undefined
  },
}))
vi.mock('@/lib/view/private-titles', async (orig) => ({
  ...(await orig<object>()),
  readPrivateTitles: async () => {
    tab.reads++
    if (tab.release !== null) await new Promise<void>((r) => (tab.release = r))
    return new Map([['issue:3', 'Setup fails']])
  },
}))

import { groupThreads } from '@/lib/view/inbox'
import { usePrivateTitles } from './use-private-titles'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const SDK = {}
const threads = groupThreads([
  { id: 'a', kind: 'issue', repo: { id: 'R', ownerId: 'O', name: 'team', private: true }, target: { kind: 'issue', number: 3, title: 'Private issue' }, what: 'opened', actor: 'X', at: 1, read: false },
])
function Titles(): JSX.Element {
  return <p>{usePrivateTitles(threads).map((t) => t.target?.title).join()}</p>
}
const flush = (): Promise<void> => act(async () => void (await new Promise((r) => setTimeout(r, 5))))

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  Object.assign(tab, { scope: 'full', release: null, reads: 0 })
  host = document.createElement('div')
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  act(() => tab.close())
})

describe('real titles of private threads', () => {
  it('show while the tab is unlocked and go when it locks', async () => {
    act(() => root.render(<Titles />))
    await flush()
    expect(host.textContent).toBe('Setup fails')
    tab.scope = 'signing'
    act(() => tab.close())
    act(() => root.render(<Titles />))
    await flush()
    expect(host.textContent).toBe('Private issue')
  })

  it('are not read in a tab that only signs', async () => {
    tab.scope = 'signing'
    act(() => root.render(<Titles />))
    await flush()
    expect([tab.reads, host.textContent]).toEqual([0, 'Private issue'])
  })

  it('that land after a lock are dropped', async () => {
    tab.release = () => undefined
    act(() => root.render(<Titles />))
    await flush()
    const land = tab.release
    tab.scope = 'signing'
    act(() => tab.close())
    land()
    await flush()
    tab.scope = 'full'
    tab.release = () => undefined
    act(() => root.render(<Titles />))
    await flush()
    expect(host.textContent).toBe('Private issue')
  })
})
