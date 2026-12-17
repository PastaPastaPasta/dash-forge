// @vitest-environment jsdom
/**
 * The Verification card's disclosure row (FEAT-08): a private or members-only repo says what is
 * encrypted and what an outsider still sees; an open repo has no such row.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { deriveTrust, NO_CONTENT_CHECKS, type TrustInputs } from '@/lib/view'

vi.mock('@/components/author', () => ({ Author: () => null }))

const { TrustPanel } = await import('./trust-panel')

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
})

function show(over: Partial<TrustInputs>): void {
  const report = deriveTrust({ network: 'testnet', connection: 'trusted', tip: 'missing', checks: NO_CONTENT_CHECKS, configuredBackend: 'platform', deployed: true, ...over })
  act(() => root.render(<TrustPanel report={report} />))
  act(() => host.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click())
}

describe('TrustPanel privacy row', () => {
  it('is absent for a repo that seals nothing', () => {
    show({})
    expect(host.querySelector('[data-testid="trust-privacy"]')).toBeNull()
  })

  it('names what a private repo encrypts and what stays visible', () => {
    show({ sealed: 'private' })
    const row = host.querySelector('[data-testid="trust-privacy"]')!
    expect(row.getAttribute('data-kind')).toBe('private')
    expect(row.textContent).toContain('Private content')
    expect(row.textContent).toContain('encrypted for the members')
    expect(row.textContent).toContain('Sizes and timing are visible')
  })

  it('names the members-only content of a public repo', () => {
    show({ sealed: 'members-only' })
    expect(host.querySelector('[data-testid="trust-privacy"]')!.textContent).toContain('Members-only content')
  })

  it('shows the not-deployed state', () => {
    show({ deployed: false })
    expect(host.querySelector('[data-testid="trust-privacy"]')!.textContent).toContain('Not deployed')
  })
})

describe('TrustPanel chip and degraded states', () => {
  it('renders a compact collapsed chip when verified and expands details on click', () => {
    const report = deriveTrust({
      network: 'testnet',
      connection: 'trusted',
      quorum: { state: 'agreed', primary: 'quorums.testnet.networks.dash.org', secondary: 'node.invalid', overlap: 2 },
      tip: 'missing',
      checks: NO_CONTENT_CHECKS,
      configuredBackend: 'ipfs',
      deployed: true,
    })
    act(() => root.render(<TrustPanel report={report} />))
    const chip = host.querySelector<HTMLButtonElement>('[data-testid="verification-chip"]')
    expect(chip?.textContent).toBe('Verified')
    expect(chip?.getAttribute('aria-expanded')).toBe('false')
    expect(chip?.getAttribute('title')).toBe(report.summary)
    expect(host.querySelector('[data-testid="verification-summary"]')).toBeNull()

    act(() => chip?.click())
    expect(chip?.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('[data-testid="verification-summary"]')?.textContent).toBe(report.summary)
  })

  it('shows the summary inline with caution styling when degraded', () => {
    const report = deriveTrust({
      network: 'testnet',
      connection: 'offline',
      tip: 'missing',
      checks: NO_CONTENT_CHECKS,
      configuredBackend: 'ipfs',
      deployed: true,
    })
    act(() => root.render(<TrustPanel report={report} />))
    expect(host.querySelector('[data-testid="verification-summary"]')?.textContent).toBe(report.summary)
    expect(host.querySelector('[data-testid="verification-card"]')?.innerHTML).toContain('border-caution')
  })
})

describe('TrustPanel tip row for a commit opened by its id', () => {
  const main = { state: 'resolved', oid: '8f3e2a1'.padEnd(40, '0'), author: 'a'.repeat(44), createdAt: Date.now() } as const
  const quorum = { state: 'agreed', primary: 'q', secondary: 'd', overlap: 1 } as const

  it('says how the branch reaches it before the branch\'s signed update', () => {
    show({ quorum, refName: 'cdcdcdc', tip: { pinned: 'cd'.repeat(20), reach: { name: 'main', state: main, result: { state: 'found', back: 3 } } } })
    expect(host.querySelector('[data-testid="verification-card"]')!.getAttribute('data-state')).toBe('verified')
    expect(host.textContent).toContain('Commit cdcdcdc, opened by its id, is in the history of main (3 commits back). main = 8f3e2a1, the latest signed update by')
  })

  it('shows the neutral Checking… chip, not the amber banner, while the walk runs', () => {
    show({ quorum, refName: 'cdcdcdc', tip: { pinned: 'cd'.repeat(20), reach: { name: 'main', state: main, result: { state: 'checking' } } } })
    expect(host.querySelector('[data-testid="verification-chip"]')!.textContent).toContain('Checking…')
    expect(host.querySelector('.border-caution\\/50')).toBeNull()
  })
})
