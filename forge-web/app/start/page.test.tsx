// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import GettingStartedPage from './page'

let identity: string | null
let otherSite: { key: string; url: string } | null
vi.mock('next/link', () => ({ default: 'a' }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity }) }))
vi.mock('@/lib/network-sites', () => ({ otherNetworkSite: () => otherSite }))
vi.mock('@/components/app-shell', () => ({ AppShell: ({ children }: { children: React.ReactNode }) => children }))
vi.mock('@/components/sign-in-button', () => ({ SignInButton: () => null }))

describe('first-run links', () => {
  it.each([true, false])('offers installation and the available storage destination (signed in: %s)', (signedIn) => {
    identity = signedIn ? 'viewer' : null
    otherSite = signedIn ? null : { key: 'testnet', url: 'https://testnet.example' }
    const page = new DOMParser().parseFromString(renderToStaticMarkup(<GettingStartedPage />), 'text/html')
    expect(page.querySelector('[data-testid="start-push-storage"] a')?.getAttribute('href')).toBe(signedIn ? '/settings/storage/' : '/docs/bring-your-own-storage/')
    expect(page.querySelectorAll('a[href="/docs/install/"]')).toHaveLength(2)
    expect(page.querySelector('a[href="https://testnet.example"]') !== null).toBe(!signedIn)
  })
})
