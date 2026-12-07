// @vitest-environment jsdom
/**
 * An organization's settings confirm (Edit the repo details) shows who pays what: a 1-of-1
 * organization (§12.5) pays the edit itself and its member nothing; a 2-of-2 organization's
 * member pays its request (2026-12-06 re-walk: the 1-of-1 confirm showed "You pay ~0.00113 DASH"
 * while the member paid 0 and the organization 0.0000672).
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const openTopUp = vi.hoisted(() => vi.fn())
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: 'alice', balance: '1000', keyLimits: null }) }))
vi.mock('@/hooks/use-ui-store', () => ({ useUiStore: (pick: (s: { openTopUp: typeof openTopUp }) => unknown) => pick({ openTopUp }) }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ check: () => true, failed: (e: unknown) => String(e), disabledReason: null }) }))
vi.mock('@/components/ui/fiat-note', () => ({ FiatNote: () => null }))
vi.mock('@/components/ui/test-credits', () => ({ isTestNetwork: () => false }))

import { orgChangeCost } from '@/lib/org/cost'
import { previewRepoEdit } from '@/lib/repo/settings'
import { previewDelete, shownCredits } from '@/lib/sdk/cost'
import { creditsAsDash } from '@/lib/view/format'
import { ConfirmDialog } from './confirm-dialog'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  openTopUp.mockClear()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const edit = previewRepoEdit({ description: 'fx1206 rewalk 1-of-1 org repo, edited' })
const costBox = (): string => document.querySelector('[data-testid="cost-preview"]')?.textContent ?? ''
const confirmButton = (): HTMLButtonElement => [...document.querySelectorAll('button')].find((b) => /^(Sign|Top up)/.test(b.textContent ?? ''))!

function renderEdit(solo: boolean, onConfirm = vi.fn(async () => undefined)): void {
  const c = orgChangeCost(solo, 1, edit)
  act(() =>
    root.render(
      <ConfirmDialog open onClose={() => undefined} title="Edit the repo details" cost={c.member} orgCost={c.org} request confirmLabel={solo ? 'Sign & save' : 'Sign & ask co-signers'} onConfirm={onConfirm} />,
    ),
  )
}

describe("an organization's Edit the repo details confirm", () => {
  it('1 of 1: the organization pays the edit, the member nothing, and a member with a small balance is not sent to top up', async () => {
    const onConfirm = vi.fn(async () => undefined)
    renderEdit(true, onConfirm)
    const box = costBox()
    // An edit's charge ranges far below its bound, shown as a range as for any owner's edit; testnet charged 0.0000672.
    expect(box).toContain(`The organization pays${creditsAsDash(edit.minCredits!)}–${creditsAsDash(shownCredits(edit))} DASH`)
    expect(edit.minCredits!).toBeLessThanOrEqual(6_720_000)
    expect(shownCredits(edit)).toBeGreaterThanOrEqual(6_720_000)
    expect(box).toContain('You pay nothing.')
    expect(box).not.toContain('0.00113')
    expect(confirmButton().textContent).toBe('Sign & save')
    await act(async () => confirmButton().click())
    expect(openTopUp).not.toHaveBeenCalled()
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it("2 of 2: the member pays its request (~0.00113 DASH), and the organization pays when it's sent", () => {
    renderEdit(false)
    const box = costBox()
    expect(box).toContain('You pay~0.00113 DASH')
    expect(box).toContain('The organization pays for the change.')
    expect(confirmButton().textContent).toBe('Top up to continue')
  })

  it('1 of 1, a removal: the refund goes to the organization, and the member pays nothing', () => {
    const c = orgChangeCost(true, 1, previewDelete('writer'))
    act(() => root.render(<ConfirmDialog open onClose={() => undefined} title="Remove Write access" cost={c.member} orgCost={c.org} request confirmLabel="Sign & remove" onConfirm={async () => undefined} />))
    expect(costBox()).toBe('')
    expect(document.body.textContent).toContain('You pay nothing; the organization may get a small refund.')
    expect(document.body.textContent).not.toMatch(/Refund about|This action is free/)
  })
})
