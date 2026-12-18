// @vitest-environment jsdom
/** SignatureBadge (P1-7): GitHub's labels, the panel that says why, and nothing for unsigned. */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/components/author', () => ({ Author: ({ identityId }: { identityId: string }) => <span data-testid="author">{identityId}</span> }))

import { SignatureBadge } from './signature-badge'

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

const q = (id: string): HTMLElement | null => host.querySelector(`[data-testid="${id}"]`)

describe('SignatureBadge', () => {
  it('shows nothing for an unsigned commit, and "Signed…" while checking', () => {
    act(() => root.render(<SignatureBadge state={undefined} />))
    expect(host.textContent).toBe('')
    act(() => root.render(<SignatureBadge state="checking" />))
    expect(q('signature-checking')?.textContent).toBe('Signed…')
  })

  it('opens a verified panel naming the signer and key, and closes on Escape', () => {
    act(() =>
      root.render(<SignatureBadge state={{ status: 'verified', reason: null, format: 'ssh', key: 'SHA256:abc', signer: 'ALICE' }} />),
    )
    const button = host.querySelector('button') as HTMLButtonElement
    expect(button.textContent).toContain('Verified')
    expect(button.getAttribute('aria-expanded')).toBe('false')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(q('signature-panel')?.textContent).toContain('SSH key fingerprint: SHA256:abc')
    expect(q('author')?.textContent).toBe('ALICE')
    act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    expect(q('signature-panel')).toBeNull()
  })

  it('says why a signature is unverified', () => {
    act(() =>
      root.render(<SignatureBadge state={{ status: 'unverified', reason: 'bad_signature', format: 'openpgp', key: 'C209DB5A73261B84', signer: null }} />),
    )
    expect(q('signature-badge')?.getAttribute('data-reason')).toBe('bad_signature')
    act(() => (host.querySelector('button') as HTMLButtonElement).click())
    expect(q('signature-panel')?.textContent).toContain('does not match this commit')
    expect(q('signature-panel')?.textContent).toContain('GPG key ID: C209DB5A73261B84')
  })

  it('reads "Signed", neutral, for a key on nobody\'s profile', () => {
    act(() => root.render(<SignatureBadge state={{ status: 'unverified', reason: 'unknown_key', format: 'ssh', key: 'SHA256:abc', signer: null }} />))
    const button = host.querySelector('button') as HTMLButtonElement
    expect(button.textContent).toBe('Signed signature: details')
    expect(button.className).not.toContain('danger')
    act(() => button.click())
    expect(q('signature-panel')?.textContent).toContain("can't say who signed it")
    expect(q('signature-panel')?.textContent).toContain('Add your signing key')
  })

  it('reads "Unknown key", neutral, for an OpenPGP key on nobody\'s profile (its signature is unchecked)', () => {
    act(() => root.render(<SignatureBadge state={{ status: 'unverified', reason: 'unknown_key', format: 'openpgp', key: 'C209DB5A73261B84', signer: null }} />))
    const button = host.querySelector('button') as HTMLButtonElement
    expect(button.textContent).toBe('Unknown key signature: details')
    expect(button.className).not.toContain('danger')
  })

  it('in a list, shows nothing for a key on nobody\'s profile or while checking, but still Verified, GitHub and a bad signature', () => {
    const unknown = { status: 'unverified', reason: 'unknown_key', format: 'openpgp', key: 'C209DB5A73261B84', signer: null } as const
    for (const state of [unknown, { ...unknown, format: 'ssh' as const }, 'checking' as const]) {
      act(() => root.render(<SignatureBadge state={state} inList />))
      expect(q('signature-badge')).toBeNull()
      expect(q('signature-checking')).toBeNull()
    }
    act(() => root.render(<SignatureBadge state={{ ...unknown, service: 'github' }} inList />))
    expect(q('signature-badge')?.getAttribute('data-service')).toBe('github')
    act(() => root.render(<SignatureBadge state={{ ...unknown, reason: 'bad_signature' }} inList />))
    expect(q('signature-badge')?.getAttribute('data-reason')).toBe('bad_signature')
    act(() => root.render(<SignatureBadge state={{ status: 'verified', reason: null, format: 'ssh', key: 'SHA256:abc', signer: 'ada' }} inList />))
    expect(q('signature-badge')?.getAttribute('data-status')).toBe('verified')
  })

  it('reads "Signed by GitHub" for a signature that checks against its web-flow key', () => {
    act(() =>
      root.render(
        <SignatureBadge state={{ status: 'unverified', reason: 'unknown_key', format: 'openpgp', key: '968479A1AFF927E37D1A566BB5690EEEBB952194', signer: null, service: 'github' }} />,
      ),
    )
    expect(q('signature-badge')?.getAttribute('data-service')).toBe('github')
    const button = host.querySelector('button') as HTMLButtonElement
    expect(button.textContent).toBe('Signed by GitHub signature: details')
    act(() => button.click())
    expect(q('signature-panel')?.textContent).toContain('web-flow key')
    expect(q('signature-panel')?.textContent).toContain('GPG key fingerprint: 968479A1AFF927E37D1A566BB5690EEEBB952194')
    expect(q('signature-panel')?.textContent).not.toContain('Add your signing key')
  })
})
