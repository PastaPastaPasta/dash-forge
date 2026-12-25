// @vitest-environment jsdom
/** Settings → Bans: Ban is always there to press, and with nobody named it says what is missing. */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ resolveOwner: vi.fn(async (_sdk: unknown, _who: string): Promise<string | null> => null), check: vi.fn(() => true) }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'devnet' }) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: 'M', signer: {} }) }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ check: mocks.check, failed: String, disabledReason: null }) }))
vi.mock('@/lib/repo', async (orig) => ({ ...(await orig<typeof import('@/lib/repo')>()), resolveOwner: mocks.resolveOwner }))
vi.mock('@/lib/repo/bans', async (orig) => ({ ...(await orig<typeof import('@/lib/repo/bans')>()), readBanState: async () => ({ raw: [], standing: new Map(), membersUnread: false }) }))
vi.mock('@/lib/repo/contract-shape', () => ({ contractHasType: async () => true }))

import type { RepoHome } from '@/lib/view'
import { BanSettings } from './ban-settings'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  vi.clearAllMocks()
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

it('Ban with nobody named asks who, focuses the field and reads nothing; typing clears it', async () => {
  const home = { repo: { repoId: 'R', ownerId: 'O', name: 'p', visibility: 'public', forge: { core: 'C', collab: 'L', community: 'M' } } } as unknown as RepoHome
  await act(async () => root.render(<BanSettings home={home} maintainer />))
  for (let i = 0; i < 4; i++) await act(async () => Promise.resolve())
  const button = el.querySelector<HTMLButtonElement>('form button[type="submit"]')!
  const who = el.querySelector<HTMLInputElement>('#ban-who')!
  expect(button.disabled).toBe(false)
  await act(async () => button.click())
  expect(el.querySelector('[role="alert"]')?.textContent).toBe('Enter the @name or identity id to ban.')
  expect(document.activeElement).toBe(who)
  expect(mocks.check).not.toHaveBeenCalled()
  expect(mocks.resolveOwner).not.toHaveBeenCalled()

  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(who, '@nobody')
  act(() => who.dispatchEvent(new Event('input', { bubbles: true })))
  expect(el.querySelector('[role="alert"]')).toBeNull()
  await act(async () => button.click())
  expect(mocks.resolveOwner).toHaveBeenCalledWith({}, 'nobody')
  expect(el.querySelector('[role="alert"]')?.textContent).toBe('No identity or DPNS name @nobody.')
})
