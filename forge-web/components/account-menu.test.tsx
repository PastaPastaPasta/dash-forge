// @vitest-environment jsdom
/**
 * The account menu: the balance in DASH (raw credits only on hover), and Sign out beside Lock,
 * with the same confirmation as Settings.
 */

import { useUiStore } from '@/hooks/use-ui-store'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const ID = '9r27eDsuXEqoMNymW1A2MKFrpBhzSkepVKwXrGzq9dUD'
const dpns = vi.hoisted(() => ({ name: null as string | null }))
const session = vi.hoisted(() => ({
  storage: 'vault' as 'vault' | 'session',
  forget: vi.fn(async () => undefined),
  logout: vi.fn(),
}))

vi.mock('@/lib/constants', async (orig) => {
  const real = await orig<typeof import('@/lib/constants')>()
  return { ...real, ACTIVE_NETWORK: { ...real.ACTIVE_NETWORK, network: 'testnet' } }
})
vi.mock('@/hooks/use-dpns-name', () => ({ useDpnsName: () => dpns.name }))
vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({
    identity: ID,
    storage: session.storage,
    funds: { level: 'empty', reason: 'key-expiry', spendable: 0n },
    keyLimits: null,
    balance: '2644496260',
    logout: session.logout,
    forget: session.forget,
  }),
}))

const { AccountMenu } = await import('./app-header')
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  dpns.name = null
  session.storage = 'vault'
  session.forget.mockClear()
  session.logout.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

async function open(): Promise<void> {
  await act(async () => root.render(<AccountMenu identity={ID} balance="2644496260" pasted={session.storage === 'session'} onLogout={session.logout} />))
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Account menu"]')!.click())
}
const panelButtons = (): HTMLButtonElement[] => [...host.querySelectorAll<HTMLButtonElement>('#account-panel button')]
const signOut = (): HTMLButtonElement => host.querySelector<HTMLButtonElement>('[data-testid="account-sign-out"]')!

it('shows the balance in DASH, with raw credits only on hover', async () => {
  await open()
  const balance = host.querySelector('[data-testid="account-balance"]')!
  expect(balance.textContent).toMatch(/^0\.026445 DASH/)
  expect(host.querySelector('#account-panel')!.textContent).not.toMatch(/2,644,496,260/)
  expect(balance.getAttribute('title')).toBe(`${(2644496260).toLocaleString()} credits`)
})

it('links to your work and opens balance top-up even with an expired key', async () => {
  await open()
  const links = [...host.querySelectorAll<HTMLAnchorElement>('#account-panel a')]
  expect(links.find((a) => a.textContent === 'Your repos, issues and PRs')?.getAttribute('href')).toMatch(/^\/explore\/?#mine$/)
  expect(links.find((a) => a.textContent === 'Settings')?.getAttribute('href')).toMatch(/^\/settings\/?$/)
  await act(async () => panelButtons().find((b) => b.textContent === 'Top up')!.click())
  expect(useUiStore.getState().topUp).toEqual({ blocker: 'balance', proactive: true })
})

it('signs out after the same confirmation as Settings, and keeps Lock beside it', async () => {
  await open()
  expect(panelButtons().some((b) => b.textContent?.startsWith('Lock'))).toBe(true)
  await act(async () => signOut().click())
  await act(async () => Promise.resolve())
  expect(document.body.textContent).toMatch(/Forget this browser's key\?/)
  expect(session.forget).not.toHaveBeenCalled()
  const confirm = document.querySelector<HTMLButtonElement>('[data-testid="confirm-action"]')!
  // Outside the header, whose backdrop blur would confine a fixed dialog to its strip.
  expect(host.contains(confirm)).toBe(false)
  await act(async () => confirm.click())
  expect(session.forget).toHaveBeenCalledWith(ID)
})

it('a pasted key: one Sign out that drops it, no Lock', async () => {
  session.storage = 'session'
  await open()
  expect(panelButtons().some((b) => b.textContent?.startsWith('Lock'))).toBe(false)
  await act(async () => signOut().click())
  expect(session.logout).toHaveBeenCalled()
  expect(session.forget).not.toHaveBeenCalled()
})

it('shows your own name alone, the full id in its title; the short id until a name is known', async () => {
  await act(async () => root.render(<AccountMenu identity={ID} balance="2644496260" pasted={false} onLogout={session.logout} />))
  expect(host.querySelector('[data-testid="identity-id"]')).not.toBeNull()
  dpns.name = 'w18contrib.dash'
  await act(async () => root.render(<AccountMenu identity={ID} balance="2644496261" pasted={false} onLogout={session.logout} />))
  expect(host.querySelector('[data-testid="identity-id"]')).toBeNull()
  expect(host.querySelector('[data-name]')?.getAttribute('title')).toBe(`w18contrib.dash · ${ID}`)
})
