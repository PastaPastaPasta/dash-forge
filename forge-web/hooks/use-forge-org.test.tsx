// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ALICE = 'A'.repeat(43)
const key = vi.hoisted(() => ({ state: 'no-sync' as string }))
const calls = vi.hoisted(() => ({ reads: 0, advances: 0, inFlight: 0, maxInFlight: 0, gate: null as Promise<void> | null, approved: null as null | ((change: string) => boolean) }))
const signer = vi.hoisted(() => ({ identityId: 'A'.repeat(43) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ signer }) }))
vi.mock('@/hooks/use-org-key', () => ({
  useOrgKey: () => ({ state: key.state, phrase: async () => 'words', existing: async () => 'words', unlocked: async () => ({}), pointer: async () => undefined }),
}))
vi.mock('@/hooks/use-orgs', () => ({ refreshOrgs: () => undefined }))
vi.mock('@/lib/constants', () => ({ DEFAULT_NETWORK: 'testnet', NETWORKS: { testnet: { v2: { org: 'c' } } } }))
vi.mock('@/lib/org/gate', () => ({ orgNetworkName: () => 'testnet' }))
vi.mock('@/lib/org/service', () => ({ orgPortFor: () => ({}) }))
vi.mock('@/lib/sdk', () => ({ ensureSdk: async () => ({}) }))
vi.mock('@/lib/org/grow-service', () => ({
  readForgeOrg: async () => {
    calls.reads++
    calls.inFlight++
    calls.maxInFlight = Math.max(calls.maxInFlight, calls.inFlight)
    await calls.gate
    calls.inFlight--
    return { changes: [{ id: 'ch1', body: { members: [ALICE] }, authorIdentity: ALICE }] }
  },
  keyChangeViews: () => [],
  openPhrase: () => ({}),
  advance: async (_ctx: unknown, _read: unknown, _u: unknown, opts: { approved?: (change: string) => boolean }) => {
    calls.approved = opts.approved ?? null
    calls.advances++
    return false
  },
}))

const { approveChange, resetChangeApprovals, useForgeOrg } = await import('./use-forge-org')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function Probe(): null {
  useForgeOrg('Org1', 'Org1')
  return null
}

let root: Root
beforeEach(() => {
  root = createRoot(document.createElement('div'))
  key.state = 'no-sync'
  calls.reads = 0
  calls.advances = 0
  calls.inFlight = 0
  calls.maxInFlight = 0
  calls.gate = null
  calls.approved = null
  resetChangeApprovals()
})
afterEach(() => act(() => root.unmount()))

describe('the steps of a change', () => {
  it('an unlock alone takes no step: the tab reads again at once, and spends only once its member approves', async () => {
    await act(async () => root.render(<Probe />))
    await vi.waitFor(() => expect(calls.reads).toBe(1))
    key.state = 'ready'
    await act(async () => root.render(<Probe />))
    await vi.waitFor(() => expect(calls.reads).toBe(2), { timeout: 1000 })
    expect(calls.advances).toBe(0)
    // Approved elsewhere (another organization, another identity): still nothing.
    act(() => approveChange('Org2', 'ch1', ALICE))
    act(() => approveChange('Org1', 'ch1', 'B'.repeat(43)))
    await act(async () => new Promise((r) => setTimeout(r, 50)))
    expect(calls.advances).toBe(0)
    // The poll is 6 s: well before it, the approved change takes its step.
    act(() => approveChange('Org1', 'ch1', ALICE))
    await vi.waitFor(() => expect(calls.advances).toBe(1), { timeout: 1000 })
    expect(calls.approved!('ch1')).toBe(true)
    expect(calls.approved!('ch2')).toBe(false)
  })

  it('an approved change in a locked tab waits for the key, then goes on as soon as the tab unlocks', async () => {
    approveChange('Org1', 'ch1', ALICE)
    await act(async () => root.render(<Probe />))
    await vi.waitFor(() => expect(calls.reads).toBe(1))
    expect(calls.advances).toBe(0)
    key.state = 'ready'
    await act(async () => root.render(<Probe />))
    await vi.waitFor(() => expect(calls.advances).toBe(1), { timeout: 1000 })
    expect(calls.reads).toBe(2)
  })

  it('an unlock during a read never starts a second loop: the read in flight finishes, then the next one runs at once', async () => {
    approveChange('Org1', 'ch1', ALICE)
    let open = (): void => undefined
    calls.gate = new Promise<void>((r) => (open = r))
    await act(async () => root.render(<Probe />))
    await vi.waitFor(() => expect(calls.reads).toBe(1))
    key.state = 'ready'
    await act(async () => root.render(<Probe />))
    expect(calls.reads).toBe(1)
    calls.gate = null
    await act(async () => open())
    await vi.waitFor(() => expect(calls.reads).toBe(2), { timeout: 1000 })
    expect(calls.advances).toBeGreaterThanOrEqual(1)
    expect(calls.maxInFlight).toBe(1)
  })
})
