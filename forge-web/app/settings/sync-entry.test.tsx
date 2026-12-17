// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const net = vi.hoisted(() => ({ user: 'User1111111111111111111111111111111111111111' as string | undefined }))
vi.mock('@/lib/constants', async (orig) => {
  const real = await orig<typeof import('@/lib/constants')>()
  const base = real.NETWORKS.testnet
  return {
    ...real,
    get ACTIVE_NETWORK() {
      return { ...base, v2: { ...(base.v2 ?? {}), user: net.user } }
    },
  }
})
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: 'Me11111111111111111111111111111111111111111', balance: '0', locked: false }) }))
vi.mock('@/hooks/use-dpns-name', () => ({ useDpnsLookup: () => null }))
vi.mock('@/components/app-shell', () => ({ AppShell: ({ children }: { children: ReactNode }) => <>{children}</> }))
for (const [path, name] of [
  ['@/components/prices-panel', 'PricesPanel'],
  ['@/components/spend-panel', 'SpendPanel'],
  ['@/components/keys-panel', 'KeysPanel'],
  ['@/components/encryption-key-panel', 'EncryptionKeyPanel'],
  ['@/components/security-panel', 'SecurityPanel'],
  ['@/components/gateways-field', 'GatewaysField'],
  ['@/components/quorum-service-field', 'QuorumServiceField'],
  ['@/components/display-prefs-panel', 'DisplayPrefsPanel'],
  ['@/components/appearance-panel', 'AppearancePanel'],
  ['@/components/trending-pref-panel', 'TrendingPrefPanel'],
  ['@/components/username-hint', 'UsernameHint'],
  ['@/components/ui/identity-pill', 'IdentityPill'],
  ['@/components/ui/fiat-note', 'FiatNote'],
] as const) {
  vi.doMock(path, () => ({ [name]: () => null }))
}

const { default: SettingsPage } = await import('./page')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  net.user = 'User1111111111111111111111111111111111111111'
})

const sections = (): string[] => [...host.querySelectorAll('nav[aria-label="Account sections"] a')].map((a) => a.querySelector('.font-medium')?.textContent ?? '')

it('Settings lists Sync where settings sync is deployed, opening the sync note on Storage', () => {
  act(() => root.render(<SettingsPage />))
  expect(sections()).toEqual(['Public profile', 'Storage', 'Devices & keys', 'Sync', 'Notifications'])
  const sync = host.querySelector('[data-testid="settings-sync-link"]') as HTMLAnchorElement
  expect(sync.getAttribute('href')).toMatch(/^\/settings\/storage\/?#sync$/)
  expect(sync.hasAttribute('aria-current')).toBe(false)
})

it('no Sync entry where forge-user is not deployed', () => {
  net.user = undefined
  act(() => root.render(<SettingsPage />))
  expect(sections()).toEqual(['Public profile', 'Storage', 'Devices & keys', 'Notifications'])
  expect(host.querySelector('[data-testid="settings-sync-link"]')).toBeNull()
})
