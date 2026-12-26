// @vitest-environment jsdom
/**
 * W25-G: the assignee and reviewer pickers offer the thread's people (author, commenters) beside
 * the members, and their box takes a DPNS name or an identity id: a name is looked up on press or
 * Enter, an unknown name is one plain line, and the button is never disabled.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { base58Encode } from '@/lib/auth/base58'
import type { SetChange } from './target-rail'

const resolve = vi.fn<(sdk: unknown, names: readonly string[], network: string) => Promise<Map<string, string | null>>>()
let failRead = false
vi.mock('@/lib/view/dpns', async (orig) => ({
  ...(await orig<typeof import('@/lib/view/dpns')>()),
  resolveDpnsIds: async (...a: Parameters<typeof resolve>) => {
    if (failRead) throw new Error('network down')
    return resolve(...a)
  },
}))
const SDK = {}
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: SDK, ready: true, network: 'testnet' }) }))
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }))
vi.mock('@/components/author', () => ({ Author: ({ identityId }: { identityId: string }) => <span>{identityId}</span> }))

const { AssigneePicker } = await import('./target-rail')
const { ReviewersCard, AUTHOR_CANT_REVIEW, ALREADY_REQUESTED } = await import('./reviewers-card')
const { NOT_A_PERSON, NAME_LOOKUP_FAILED } = await import('@/lib/repo/person-input')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const MAINT = base58Encode(new Uint8Array(32).fill(1))
const OPENER = base58Encode(new Uint8Array(32).fill(2))
const COMMENTER = base58Encode(new Uint8Array(32).fill(3))
const ALICE = base58Encode(new Uint8Array(32).fill(4))

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  failRead = false
  resolve.mockReset()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const render = (el: JSX.Element): void => act(() => root.render(el))
const button = (text: string): HTMLButtonElement | undefined => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text))
const field = (): HTMLInputElement => host.querySelector('[data-testid="person-field"]') as HTMLInputElement
const error = (): string | null => host.querySelector('[data-testid="person-field-error"]')?.textContent ?? null
function type(text: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  act(() => {
    setter?.call(field(), text)
    field().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function settle(f: () => void): Promise<void> {
  await act(async () => {
    f()
    await new Promise((r) => setTimeout(r, 0))
  })
}
const pressAdd = (): Promise<void> => settle(() => (host.querySelector('button[aria-label="Add this identity"]') as HTMLButtonElement).click())
const pressEnter = (): Promise<void> => settle(() => field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))

function openAssignees(onApply: (c: SetChange) => void = () => undefined): void {
  render(<AssigneePicker assignees={[]} members={[MAINT]} participants={[OPENER, MAINT, COMMENTER, OPENER]} canEdit onApply={onApply} />)
  act(() => button('Edit assignees')?.click())
}
const options = (testId: string): (string | null)[] => [...host.querySelectorAll(`[data-testid="${testId}"]`)].map((o) => o.getAttribute('data-identity'))

describe('assignee picker', () => {
  it('offers the members, then the issue opener and commenters, once each', () => {
    openAssignees()
    expect(options('assignee-option')).toEqual([MAINT, OPENER, COMMENTER])
  })

  it('assigns the person who opened the issue with one tick', () => {
    const applied: SetChange[] = []
    openAssignees((c) => applied.push(c))
    act(() => (host.querySelector(`[data-identity="${OPENER}"]`) as HTMLButtonElement).click())
    act(() => button('Apply')?.click())
    expect(applied).toEqual([{ add: [OPENER], remove: [] }])
  })

  it('the box says "name or identity id" and its button is never disabled', () => {
    openAssignees()
    expect(field().placeholder).toBe('name or identity id')
    expect((host.querySelector('button[aria-label="Add this identity"]') as HTMLButtonElement).disabled).toBe(false)
  })

  it('a name resolves to its identity and is ticked', async () => {
    resolve.mockResolvedValue(new Map([['alice.dash', ALICE]]))
    openAssignees()
    type('alice')
    await pressAdd()
    expect(resolve).toHaveBeenCalledWith(expect.anything(), ['alice.dash'], 'testnet')
    expect(host.querySelector(`[data-identity="${ALICE}"]`)?.getAttribute('aria-pressed')).toBe('true')
    expect(field().value).toBe('')
    expect(error()).toBeNull()
  })

  it('Enter in the box does the same', async () => {
    resolve.mockResolvedValue(new Map([['alice.dash', ALICE]]))
    openAssignees()
    type('alice.dash')
    await pressEnter()
    expect(host.querySelector(`[data-identity="${ALICE}"]`)?.getAttribute('aria-pressed')).toBe('true')
  })

  it('an unknown name is one plain line, and nothing is added', async () => {
    resolve.mockResolvedValue(new Map([['alice.dash', null]]))
    openAssignees()
    type('alice')
    await pressAdd()
    expect(error()).toBe('No one is named alice on this network.')
    expect(options('assignee-option')).toEqual([MAINT, OPENER, COMMENTER])
    expect(field().value).toBe('alice')
  })

  it('a failed read is not "no one is named"', async () => {
    failRead = true
    openAssignees()
    type('alice')
    await pressAdd()
    expect(error()).toBe(NAME_LOOKUP_FAILED)
  })

  it('an identity id still works, with no lookup', async () => {
    openAssignees()
    type(ALICE)
    await pressAdd()
    expect(resolve).not.toHaveBeenCalled()
    expect(host.querySelector(`[data-identity="${ALICE}"]`)?.getAttribute('aria-pressed')).toBe('true')
  })

  it('a tick made while a name is looked up is kept', async () => {
    let answer: (m: Map<string, string | null>) => void = () => undefined
    resolve.mockReturnValue(new Promise((r) => (answer = r)))
    openAssignees()
    type('alice')
    await pressAdd()
    expect(field().readOnly).toBe(true)
    act(() => (host.querySelector(`[data-identity="${OPENER}"]`) as HTMLButtonElement).click())
    await settle(() => answer(new Map([['alice.dash', ALICE]])))
    expect(host.querySelector(`[data-identity="${OPENER}"]`)?.getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector(`[data-identity="${ALICE}"]`)?.getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('[data-testid="picker-footer"]')?.textContent).toContain('2 changes')
  })

  it('an empty or malformed box says what it takes', async () => {
    openAssignees()
    await pressAdd()
    expect(error()).toMatch(/name like alice\.dash or an identity id/)
    type('not a name!')
    await pressAdd()
    expect(error()).toBe(NOT_A_PERSON)
  })
})

describe('reviewer request box', () => {
  function openReviewers(onRequest: (who: string, remove: boolean) => void): void {
    render(
      <ReviewersCard
        rows={[]}
        members={[{ identity: MAINT, role: 'maintainer' }] as never}
        participants={[OPENER, COMMENTER, MAINT]}
        author={OPENER}
        headOid={'0'.repeat(40)}
        membersKnown
        canRequest
        canDismiss={false}
        onRequest={onRequest}
        onDismiss={() => undefined}
      />,
    )
    act(() => button('Request a review')?.click())
  }

  it('offers the members and commenters, never the author', () => {
    openReviewers(() => undefined)
    expect(options('reviewer-option')).toEqual([MAINT, COMMENTER])
  })

  it('requests a review from a name', async () => {
    resolve.mockResolvedValue(new Map([['alice.dash', ALICE]]))
    const asked: string[] = []
    openReviewers((who) => asked.push(who))
    expect(field().placeholder).toBe('name or identity id')
    type('@alice')
    await settle(() => ([...host.querySelectorAll('button')].find((b) => b.textContent === 'Request') as HTMLButtonElement).click())
    expect(asked).toEqual([ALICE])
  })

  it('an unknown name is one plain line', async () => {
    resolve.mockResolvedValue(new Map([['bob.dash', null]]))
    const asked: string[] = []
    openReviewers((who) => asked.push(who))
    type('bob.dash')
    await pressEnter()
    expect(asked).toEqual([])
    expect(error()).toBe('No one is named bob.dash on this network.')
  })

  it('someone already asked is said so, and not asked twice', async () => {
    const asked: string[] = []
    render(
      <ReviewersCard
        rows={[{ identity: ALICE, requested: true, state: 'awaiting' } as never]}
        members={[{ identity: MAINT, role: 'maintainer' }] as never}
        author={OPENER}
        headOid={'0'.repeat(40)}
        membersKnown
        canRequest
        canDismiss={false}
        onRequest={(who) => asked.push(who)}
        onDismiss={() => undefined}
      />,
    )
    act(() => button('Request a review')?.click())
    type(ALICE)
    await pressEnter()
    expect(asked).toEqual([])
    expect(error()).toBe(ALREADY_REQUESTED)
  })

  it('leaves out an identity whose only reviews were imported (the mirror)', () => {
    render(
      <ReviewersCard
        rows={[]}
        members={[] as never}
        participants={[COMMENTER, ALICE]}
        mirrorOnly={new Set([ALICE])}
        author={OPENER}
        headOid={'0'.repeat(40)}
        membersKnown
        canRequest
        canDismiss={false}
        onRequest={() => undefined}
        onDismiss={() => undefined}
      />,
    )
    act(() => button('Request a review')?.click())
    expect(options('reviewer-option')).toEqual([COMMENTER])
  })

  it('an identity id still works; the author is refused in words, not a disabled button', async () => {
    const asked: string[] = []
    openReviewers((who) => asked.push(who))
    type(OPENER)
    const request = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Request') as HTMLButtonElement
    expect(request.disabled).toBe(false)
    await settle(() => request.click())
    expect(asked).toEqual([])
    expect(error()).toBe(AUTHOR_CANT_REVIEW)
    type(ALICE)
    await settle(() => request.click())
    expect(asked).toEqual([ALICE])
  })
})
