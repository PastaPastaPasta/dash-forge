// @vitest-environment jsdom
/**
 * A confirm whose cost is not known yet (`cost="pending"`, the Turn on sheet while it reads the
 * members): no cost and no "This action is free" line, and Confirm waits.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: 'alice', balance: '0', keyLimits: null }) }))
vi.mock('@/hooks/use-ui-store', () => ({ useUiStore: (pick: (s: { openTopUp: () => void }) => unknown) => pick({ openTopUp: () => undefined }) }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ check: () => true, failed: (e: unknown) => String(e), disabledReason: null }) }))
vi.mock('@/components/ui/cost-preview', () => ({
  CostPreview: ({ label = 'Cost', note }: { label?: string; note?: React.ReactNode }) => (
    <span data-testid="cost-preview">
      {`${label} ~0.01 DASH`}
      {note ? <> / {note}</> : null}
    </span>
  ),
}))
vi.mock('@/components/ui/fiat-note', () => ({ FiatNote: ({ dash }: { dash: number }) => <span data-testid="fiat-note">{` (fiat of ${dash})`}</span> }))

import { newRequestCost } from '@/lib/org/cost'
import { previewCredits } from '@/lib/sdk/cost'
import { ConfirmDialog } from './confirm-dialog'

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

describe('a confirm with its cost still pending', () => {
  it('shows no cost, never says it is free, and keeps Confirm disabled', () => {
    const onConfirm = vi.fn(async () => undefined)
    act(() => root.render(<ConfirmDialog open onClose={() => undefined} title="Turn on members-only content?" cost="pending" confirmLabel="Turn on" onConfirm={onConfirm} />))
    expect(document.body.textContent).not.toContain('This action is free')
    expect(document.querySelector('[data-testid="cost-preview"]')).toBeNull()
    const turnOn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Turn on')!
    expect(turnOn.disabled).toBe(true)
    act(() => turnOn.click())
    expect(onConfirm).not.toHaveBeenCalled()
  })
})

describe('an organization request', () => {
  it('says in the cost box what the member pays and that the organization pays for the change, and never says it is free', () => {
    act(() => root.render(<ConfirmDialog open onClose={() => undefined} title="Create repo?" cost={newRequestCost(3)} request confirmLabel="Sign & ask co-signers" onConfirm={async () => undefined} />))
    expect(document.body.textContent).not.toContain('This action is free')
    expect(document.querySelector('[data-testid="cost-preview"]')?.textContent).toBe('You pay ~0.01 DASH / The organization pays for the change.')
    expect(document.body.textContent).not.toContain('The organization pays for its own writes')
  })

  it('a decline: the plain cost, and no note that the organization pays', () => {
    act(() => root.render(<ConfirmDialog open onClose={() => undefined} title="Decline?" cost={newRequestCost(1)} request orgPays={false} confirmLabel="Decline" onConfirm={async () => undefined} />))
    expect(document.querySelector('[data-testid="cost-preview"]')?.textContent).toBe('Cost ~0.01 DASH')
  })

  it('a request whose cost is unknown says nothing about cost', () => {
    act(() => root.render(<ConfirmDialog open onClose={() => undefined} title="Create repo?" cost={null} request confirmLabel="Sign & ask co-signers" onConfirm={async () => undefined} />))
    expect(document.querySelector('[data-testid="cost-preview"]')).toBeNull()
    expect(document.body.textContent).not.toMatch(/free|organization pays/i)
  })

  it('a solo organization (not a request) still says the organization pays for the change', () => {
    act(() => root.render(<ConfirmDialog open onClose={() => undefined} title="Create repo?" cost={newRequestCost(2)} orgPays confirmLabel="Sign & create" onConfirm={async () => undefined} />))
    expect(document.querySelector('[data-testid="cost-preview"]')?.textContent).toBe('You pay ~0.01 DASH / The organization pays for the change.')
  })

  it('names what the organization pays when it is known', () => {
    act(() => root.render(<ConfirmDialog open onClose={() => undefined} title="Create repo?" cost={newRequestCost(1)} orgPays orgCost={previewCredits(204_400_000)} confirmLabel="Sign & create" onConfirm={async () => undefined} />))
    expect(document.querySelector('[data-testid="cost-preview"]')?.textContent).toBe('You pay ~0.01 DASH / The organization pays ~0.002044 DASH (fiat of 0.002044) for the change.')
  })
})
