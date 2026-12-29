// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const s = vi.hoisted(() => ({ dpns: undefined as string | undefined, cached: undefined as string | null | undefined }))
vi.mock('@/hooks/use-dpns-name', () => ({ useDpnsName: () => s.dpns }))
vi.mock('@/lib/view/dpns', () => ({ cachedDpnsName: () => s.cached }))
vi.mock('@/components/bot-badge', () => ({ useBotOperator: () => undefined, BotBadge: () => null }))

const { Author } = await import('./author')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ORG = '7xmySibCHkYB2mUzx3NcGTzEmTuP1Na1FTDF5yiGa1aB'
let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  s.dpns = undefined
  s.cached = undefined
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const shown = (): { name: string | null; kind: string | null } => {
  const el = host.querySelector('[data-name]')
  return { name: el?.textContent ?? null, kind: el?.getAttribute('data-name') ?? null }
}

it('shows a fallback name, styled as chosen rather than DPNS, only when the identity has no DPNS name', () => {
  act(() => root.render(<Author identityId={ORG} link={false} fallbackName="Acme" />))
  expect(shown()).toEqual({ name: 'Acme', kind: 'chosen' })
  expect(host.querySelector('[data-testid="identity-id"]')?.getAttribute('title')).toBe(ORG)

  s.dpns = 'acme.dash'
  act(() => root.render(<Author key="dpns" identityId={ORG} link={false} fallbackName="Acme" />))
  expect(shown()).toEqual({ name: 'acme.dash', kind: 'dpns' })

  s.dpns = undefined
  for (const fallbackName of [null, '']) {
    act(() => root.render(<Author key={`none-${String(fallbackName)}`} identityId={ORG} link={false} fallbackName={fallbackName} />))
    expect(shown()).toEqual({ name: null, kind: null })
  }
})

it('shows the name last seen until the read says otherwise, or finds none', () => {
  const at = (key: string): void => act(() => root.render(<Author key={key} identityId={ORG} link={false} seenName="old.dash" />))
  at('reading')
  expect(shown()).toEqual({ name: 'old.dash', kind: 'dpns' })
  s.dpns = 'new.dash'
  at('renamed')
  expect(shown()).toEqual({ name: 'new.dash', kind: 'dpns' })
  s.dpns = undefined
  s.cached = null
  at('none')
  expect(shown()).toEqual({ name: null, kind: null })
})

it('moves the short id into the title once a name shows, in a narrow list (nameOnly)', () => {
  act(() => root.render(<Author identityId={ORG} link={false} fallbackName="w7 Anvil Guild" nameOnly />))
  expect(shown()).toEqual({ name: 'w7 Anvil Guild', kind: 'chosen' })
  expect(host.querySelector('[data-testid="identity-id"]')).toBeNull()
  expect(host.querySelector('[data-name]')?.getAttribute('title')).toBe(`w7 Anvil Guild · ${ORG}`)

  s.dpns = 'acme.dash'
  act(() => root.render(<Author key="dpns" identityId={ORG} link={false} nameOnly />))
  expect(shown()).toEqual({ name: 'acme.dash', kind: 'dpns' })
  expect(host.querySelector('[data-testid="identity-id"]')).toBeNull()

  s.dpns = undefined
  act(() => root.render(<Author key="none" identityId={ORG} link={false} nameOnly />))
  expect(shown()).toEqual({ name: null, kind: null })
  expect(host.querySelector('[data-testid="identity-id"]')?.getAttribute('title')).toBe(ORG)
})
