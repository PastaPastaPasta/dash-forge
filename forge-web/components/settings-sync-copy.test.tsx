// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setSyncSubject, type UserSyncStatus } from '@/lib/user-sync/session'
import { GatewaysField } from './gateways-field'
import { ProfileForm } from './storage/profile-form'
import { Profiles } from './storage/storage-wizard'

const network = vi.hoisted(() => ({ user: 'test-contract' as string | undefined }))
vi.mock('@/lib/constants', async (original) => {
  const real = await original<typeof import('@/lib/constants')>()
  return { ...real, ACTIVE_NETWORK: { ...real.ACTIVE_NETWORK, v2: network } }
})

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setSyncSubject(null, { kind: 'off' })
})

const cases: [string, UserSyncStatus, 'on' | 'unknown' | 'unavailable'][] = [
  ['synced', { kind: 'synced', syncedAt: 1 }, 'on'],
  ['syncing', { kind: 'syncing', syncedAt: null }, 'on'],
  ['retry pending', { kind: 'error', syncedAt: null, message: 'offline' }, 'on'],
  ['locked after sync', { kind: 'local', syncedAt: 1 }, 'on'],
  ['missing the identity’s key', { kind: 'local', syncedAt: null, addKey: true }, 'on'],
  ['moved key', { kind: 'moved', syncedAt: null }, 'on'],
  ['unfinished move', { kind: 'behind', syncedAt: null }, 'on'],
  ['before the key lookup', { kind: 'off' }, 'unknown'],
  ['local with no history', { kind: 'local', syncedAt: null }, 'unknown'],
  ['eligible for first key', { kind: 'local', syncedAt: null, firstKey: true }, 'unknown'],
  ['network without settings sync', { kind: 'off' }, 'unavailable'],
]

it.each(cases)('explains storage, gateways and removal for %s', async (_label, status, expected) => {
  network.user = expected === 'unavailable' ? undefined : 'test-contract'
  setSyncSubject('identity', status)
  const config = { version: 1, profiles: [{ name: 'photos', settings: { kind: 'platform', provider: 'platform' }, secrets: {} }], defaultPolicy: null, repoPolicies: {}, lastTests: {} } as const
  act(() => root.render(<>
    <GatewaysField />
    <ProfileForm provider="r2" existing={null} onChange={() => undefined} />
    <Profiles config={config} storable save={vi.fn()} onEdit={() => undefined} />
  </>))
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Remove photos"]')!.click())
  const field = host.querySelector<HTMLInputElement>('[name="forge-storage-secretAccessKey"]')!
  const secret = document.getElementById(field.getAttribute('aria-describedby')!)!.textContent
  const gateways = host.querySelector('#gateway-hint')!.textContent
  const removal = host.querySelector('[role="dialog"]')!.textContent
  expect(secret).toContain('Saved encrypted in this browser.')
  expect(removal).toContain('Files already stored there stay.')
  if (expected === 'on') {
    expect(secret).toContain('Your sync key encrypts a copy on Dash Platform for your other devices.')
    expect(gateways).toContain('Your gateway list syncs with your identity.')
    expect(removal).toContain('Your other synced devices will remove this profile too.')
  } else if (expected === 'unknown') {
    expect(secret).toContain('With settings sync on, an encrypted copy goes to Dash Platform.')
    expect(gateways).toContain('Your gateway list syncs with your identity when settings sync is on.')
    expect(removal).toContain('With settings sync on, your other devices remove it too.')
  } else {
    expect(secret).not.toMatch(/sync|Platform/i)
    expect(gateways).toContain('Your gateway list stays in this browser.')
    expect(removal).not.toMatch(/sync|other devices/i)
  }
  expect([secret, gateways, removal].join(' ')).not.toMatch(/never written to Platform|this browser only|while sync is off/i)
})
