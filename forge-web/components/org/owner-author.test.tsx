// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// The owner's names, as the header's cached reads answer them: DPNS (undefined while read), the organization's own.
const names = vi.hoisted(() => ({ dpns: undefined as string | null | undefined, org: null as string | null, reads: [] as boolean[] }))
vi.mock('@/hooks/use-dpns-name', () => ({ useDpnsName: () => names.dpns ?? undefined, useSettledDpnsName: () => names.dpns }))
vi.mock('@/components/bot-badge', () => ({ useBotOperator: () => undefined, BotBadge: () => null }))
vi.mock('@/components/org/owner-chip', async (orig) => ({
  ...(await orig<typeof import('@/components/org/owner-chip')>()),
  useOwnerKind: (_id: string, opts?: { read?: boolean }) => {
    names.reads.push(opts?.read !== false)
    return { text: null, connected: false, isOrg: names.org !== null, name: names.org, forgeMade: null }
  },
}))

const { OwnerAuthor } = await import('./owner-author')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ORG = '7xmySibCHkYB2mUzx3NcGTzEmTuP1Na1FTDF5yiGa1aB'
let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  names.dpns = undefined
  names.org = null
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const shown = (): { name: string | null; kind: string | null } => {
  const el = host.querySelector('[data-name]')
  return { name: el?.textContent ?? null, kind: el?.getAttribute('data-name') ?? null }
}
const render = (key: string): void => act(() => root.render(<OwnerAuthor key={key} ownerId={ORG} link={false} />))

it("shows an organization's own name once DPNS has none, its DPNS name over it, and only its short id otherwise", () => {
  names.org = 'Acme'
  render('reading')
  expect(shown()).toEqual({ name: null, kind: null })

  names.dpns = null
  render('no-dpns')
  expect(shown()).toEqual({ name: 'Acme', kind: 'chosen' })

  names.dpns = 'acme.dash'
  render('dpns')
  expect(shown()).toEqual({ name: 'acme.dash', kind: 'dpns' })

  names.dpns = null
  names.org = ORG
  render('id-as-name')
  expect(shown()).toEqual({ name: null, kind: null })
  expect(host.querySelector('[data-testid="identity-id"]')?.getAttribute('title')).toBe(ORG)
})

it('reads whether the owner is an organization only once DPNS has no name for it (lists of cards stay cheap)', () => {
  names.reads = []
  render('reading')
  expect(names.reads.every((r) => !r)).toBe(true)
  names.reads = []
  names.dpns = 'alice.dash'
  render('dpns')
  expect(names.reads.every((r) => !r)).toBe(true)
  names.reads = []
  names.dpns = null
  render('no-dpns')
  expect(names.reads.length).toBeGreaterThan(0)
  expect(names.reads.every((r) => r)).toBe(true)
})
