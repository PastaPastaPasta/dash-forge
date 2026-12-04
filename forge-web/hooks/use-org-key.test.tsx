// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const auth = vi.hoisted(() => ({ value: { identity: 'A'.repeat(43), signer: null, unlockScope: 'signing' } as Record<string, unknown> }))
const held = vi.hoisted(() => ({ keyId: null as number | null }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => auth.value }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: null, ready: false }) }))
vi.mock('@/lib/auth/vault', async (orig) => ({ ...(await orig<typeof import('@/lib/auth/vault')>()), heldSyncKeyId: async () => held.keyId, onSyncKeyChange: () => () => undefined }))
vi.mock('@/lib/constants', async (orig) => {
  const real = await orig<typeof import('@/lib/constants')>()
  return { ...real, ACTIVE_NETWORK: { ...real.ACTIVE_NETWORK, v2: { ...real.ACTIVE_NETWORK.v2, user: 'User111111111111111111111111111111111111111' } } }
})

const { useOrgKey } = await import('./use-org-key')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function Probe(): JSX.Element {
  return <p>{useOrgKey().state}</p>
}

describe('useOrgKey', () => {
  it('looks for the sync key again when the tab unlocks (no sync-key change event fires then)', async () => {
    held.keyId = null
    auth.value = { ...auth.value, unlockScope: 'signing' }
    await act(async () => root.render(<Probe />))
    expect(host.textContent).toBe('no-sync')
    held.keyId = 5
    auth.value = { ...auth.value, unlockScope: 'full' }
    await act(async () => root.render(<Probe />))
    expect(host.textContent).toBe('ready')
  })

  it('reads "checking" from the first render after an unlock, never "no-sync" for a frame', async () => {
    held.keyId = null
    auth.value = { ...auth.value, unlockScope: 'signing' }
    const seen: string[] = []
    function Recorder(): JSX.Element {
      const s = useOrgKey().state
      seen.push(s)
      return <p>{s}</p>
    }
    await act(async () => root.render(<Recorder />))
    expect(host.textContent).toBe('no-sync')
    seen.length = 0
    held.keyId = 5
    auth.value = { ...auth.value, unlockScope: 'full' }
    await act(async () => root.render(<Recorder />))
    expect(seen[0]).toBe('checking')
    expect(seen).not.toContain('no-sync')
    expect(host.textContent).toBe('ready')
  })
})
