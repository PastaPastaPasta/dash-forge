// @vitest-environment jsdom
/**
 * The board layout (`docs/design/boards.md` §4.1, §5.2, §5.3): columns and cards from the fold,
 * WIP limits, the keyboard move, quick add's three ways in, and the read-only board.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { BoardHookState } from '@/hooks/use-board'
import type { RepoRef } from '@/lib/repo'
import { type Placement, foldBoard } from '@/lib/rules/boards'

import { CARDS, HOME, ITEMS, ME, NOW, OTHER_REPO, SPEC, hookState, id } from './layout-fixture'
import type { BoardCard } from '@/lib/repo'
import type { BoardLayoutProps } from './layout-props'

vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'devnet', status: { phase: 'ready' } }) }))
vi.mock('@/hooks/use-dpns-name', () => ({ useDpnsName: () => undefined }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ signer: { identityId: ME }, identity: ME, balance: '100000000000', keyLimits: null }) }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ check: () => true, failed: (e: unknown) => String(e), disabledReason: null }) }))
const resolveItemByNumber = vi.fn()
vi.mock('@/lib/repo', async (orig) => ({ ...(await orig<typeof import('@/lib/repo')>()), resolveItemByNumber: (...a: unknown[]) => resolveItemByNumber(...a) }))
const resolveAnyRepoWith = vi.fn()
vi.mock('@/lib/repo/resolveRepo', async (orig) => ({ ...(await orig<typeof import('@/lib/repo/resolveRepo')>()), resolveAnyRepoWith: (...a: unknown[]) => resolveAnyRepoWith(...a) }))

const { BoardKanban } = await import('./board-kanban')
const { QuickAdd, placementOf, quickAddEffect, quickAddPlan } = await import('./quick-add')
const { CostPreview } = await import('@/components/ui/cost-preview')
const { priceBoardWrites } = await import('@/lib/sdk')
/** `quickAddEffect` for an item placed by fold `f` (none: not on the board). */
const effect = (spec: typeof SPEC, f: ReturnType<typeof foldBoard> | null, item: (typeof ITEMS)[number] | undefined, target: Parameters<typeof quickAddEffect>[3]) =>
  quickAddEffect(spec, f === null || item === undefined ? undefined : placementOf(spec, f, [], item.id), item !== undefined && item.state !== 'open', target)

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const FORGE = { core: 'C', collab: 'L', community: 'M', group: 'G' } as unknown as RepoRef['forge']
const HOME_REF: RepoRef = { forge: FORGE, repoId: HOME, ownerId: ME, name: 'project', visibility: 'public' }
const OTHER_REF: RepoRef = { forge: FORGE, repoId: OTHER_REPO, ownerId: ME, name: 'tools', visibility: 'public' }

const fold = foldBoard({ spec: SPEC, home: HOME, items: ITEMS, cards: CARDS, now: NOW })
const placements = new Map(fold.items.map((p) => [p.id, p]))

function props(over: Partial<BoardHookState> = {}, extra: Partial<BoardLayoutProps> = {}): BoardLayoutProps {
  const state = hookState({ fold, items: { items: ITEMS, hidden: new Set(), missing: new Set(), partial: false, hasOlderClosed: false, walks: new Map() }, ...over })
  const base = { state, spec: SPEC, view: { id: 1, name: 'Board', layout: 'board' as const, q: '' }, items: ITEMS, placements, onOpenItem: vi.fn(), home: HOME_REF, addr: { owner: 'alice', name: 'project' }, ...extra }
  return { ...base, rows: extra.rows ?? base.items.flatMap((item) => (base.placements.has(item.id) ? [{ item, placement: base.placements.get(item.id) as Placement }] : [])) }
}

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia
  resolveItemByNumber.mockReset()
  resolveAnyRepoWith.mockReset()
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
const render = async (p: BoardLayoutProps): Promise<void> => {
  await act(async () => root.render(<BoardKanban {...p} />))
  await settle()
}
const columns = () => [...el.querySelectorAll<HTMLElement>('[data-testid="kanban-column"]')]
const cardsIn = (col: HTMLElement) => [...col.querySelectorAll<HTMLElement>('[data-testid="kanban-card"]')].map((c) => Number(c.dataset['number']))
const card = (n: number) => el.querySelector<HTMLElement>(`[data-testid="kanban-card"][data-number="${n}"]`) as HTMLElement
const key = (target: HTMLElement, k: string) => act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })) })
const type = (input: HTMLInputElement, value: string): void => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('board layout', () => {
  it('draws a column per status with the fold’s cards, counts and the closed item in Done', async () => {
    await render(props())
    const cols = columns()
    expect(cols.map((c) => c.getAttribute('aria-label'))).toEqual(['Todo', 'In progress', 'Done'])
    expect(cols.map(cardsIn)).toEqual([[1, 5], [2, 3], [4]])
    expect(cols.map((c) => c.querySelector('[data-testid="column-count"]')?.textContent)).toEqual(['2', '2', '1'])
    // The card says what it is: number, title, state, labels, its fields.
    expect(card(1).getAttribute('aria-label')).toBe('project #1 Write the parser, Open issue, labels bug, Priority P0, Estimate 3, Iteration 1, Start Oct 26, 2026, Target Nov 6, 2026')
    expect(card(1).textContent).toContain('Estimate 3')
    // Two repositories on the board: cards carry their repository's name (the label in full as the tooltip).
    expect(card(5).textContent).toContain('project#5')
    expect(card(5).querySelector('[title="project#5"]')).not.toBeNull()
    // The column sums the view's first number field.
    expect(cols[1]?.querySelector('[data-testid="column-sum"]')?.textContent).toBe('Estimate 7')
    // On touch screens the 44 px grip sits in the strip every card keeps on its right.
    expect(card(1).firstElementChild?.className).toContain('coarse:pr-11')
    expect(card(1).querySelector('[data-testid="card-grip"]')?.className).toMatch(/coarse:right-0 coarse:h-11 coarse:w-11/)
    // No card in Done has an estimate: no "Estimate 0".
    expect(cols[2]?.querySelector('[data-testid="column-sum"]')).toBeNull()
  })

  it('shows a column over its WIP limit in red, with words for screen readers', async () => {
    await render(props())
    const wip = columns()[1]?.querySelector('[data-testid="column-wip"]') as HTMLElement
    expect(wip.dataset['over']).toBe('true')
    expect(wip.textContent).toBe('2 / 1, over the limit')
    expect(columns()[0]?.querySelector('[data-testid="column-wip"]')).toBeNull()
  })

  it('moves a card from the keyboard: Space picks it up, arrows move it, Space drops it', async () => {
    const p = props()
    await render(p)
    const live = () => el.querySelector('[data-testid="kanban-live"]')?.textContent
    card(1).focus()
    await key(card(1), ' ')
    expect(live()).toContain('Picked up #1 Write the parser. Todo, position 1 of 2.')
    await key(card(1), 'ArrowRight')
    expect(live()).toBe('In progress, position 1 of 3')
    await key(card(1), 'ArrowDown')
    expect(live()).toBe('In progress, position 2 of 3')
    await key(card(1), ' ')
    expect(live()).toBe('Dropped #1 Write the parser in In progress, position 2 of 3.')
    // Between #2 and #3: just before #3 in the column's rank order.
    expect(p.state.move).toHaveBeenCalledWith({ id: id('a'), repoId: HOME }, { col: 2 }, [
      { id: id('b'), rank: placements.get(id('b'))?.rank },
      { id: id('c'), rank: placements.get(id('c'))?.rank },
    ], id('c'))
  })

  it('keeps the focus on a card dropped in another column once the move renders there', async () => {
    const p = props()
    await render(p)
    card(1).focus()
    await key(card(1), ' ')
    await key(card(1), 'ArrowRight')
    await key(card(1), ' ')
    // The hook's optimistic move renders after the drop: the card's element in Todo is gone.
    const rows = p.rows.map((r) => (r.item.id === id('a') ? { ...r, placement: { ...r.placement, col: 2 } } : r))
    await render({ ...p, rows, placements: new Map(rows.map((r) => [r.item.id, r.placement])) })
    expect(cardsIn(columns()[1] as HTMLElement)).toContain(1)
    expect(document.activeElement).toBe(card(1))
  })

  it('shows a board spanning repositories by repo name, never an owner id that hides the number', async () => {
    const owner = 'G1SAVd3dfdjNHJo2YmaNmhKThEa9kPVcwefCpeinC8ce'
    const items = ITEMS.map((i) => ({ ...i, repo: `${owner}/${i.repoId === HOME ? 'project' : 'tools'}` }))
    const p = props({}, { items })
    await render({ ...p, rows: p.rows.map((r) => ({ ...r, item: items.find((i) => i.id === r.item.id) ?? r.item })) })
    expect(card(5).textContent).toContain('tools#5')
    expect(card(5).textContent).not.toContain(owner)
    expect(card(5).querySelector(`[title="${owner}/tools#5"]`)).not.toBeNull()
    expect(card(5).getAttribute('aria-label')).toMatch(/^tools #5 Secret/)
    // Swimlanes by repository name the owner shortly (the full label is what repo: matches).
    await render({ ...p, rows: p.rows.map((r) => ({ ...r, item: items.find((i) => i.id === r.item.id) ?? r.item })), view: { ...p.view, lane: 'repo' } })
    expect([...el.querySelectorAll('[data-testid="kanban-lane"]')].map((l) => l.getAttribute('aria-label'))).toEqual(['G1SAVd3…nC8ce/project', 'G1SAVd3…nC8ce/tools'])
    const { repoLabelText } = await import('./board-fields')
    expect(repoLabelText('alice/tools')).toBe('alice/tools')
  })

  it('cancels a keyboard move with Escape, writing nothing', async () => {
    const p = props()
    await render(p)
    await key(card(2), ' ')
    await key(card(2), 'ArrowLeft')
    await key(card(2), 'Escape')
    expect(el.querySelector('[data-testid="kanban-live"]')?.textContent).toBe('Move cancelled. #2 Ship the table is back in In progress, position 1 of 2.')
    expect(p.state.move).not.toHaveBeenCalled()
  })

  it('warns when a drop takes a column over its WIP limit, and still moves', async () => {
    const { useToasts } = await import('@/hooks/use-toasts')
    const p = props()
    await render(p)
    await key(card(1), ' ')
    await key(card(1), 'ArrowRight')
    await key(card(1), 'Enter')
    expect(p.state.move).toHaveBeenCalledTimes(1)
    expect(useToasts.getState().toasts.some((t) => t.title === 'In progress is over its limit' && t.tone === 'warn')).toBe(true)
  })

  it('lays a card out the same for a reader and a member, so nothing moves when permissions arrive', async () => {
    const faces = async (place: boolean): Promise<string[]> => {
      await render(props({ can: { place, edit: place } }))
      return [...el.querySelectorAll<HTMLElement>('[data-testid="kanban-card"]')].map((c) => (c.firstElementChild as HTMLElement).className)
    }
    const member = await faces(true)
    const reader = await faces(false)
    expect(reader).toEqual(member)
    expect(member.every((c) => c.includes('coarse:pr-11'))).toBe(true)
  })

  it('is read-only for a viewer who may not place cards: no grips, no quick add, Space opens', async () => {
    const p = props({ can: { place: false, edit: false } })
    await render(p)
    expect(el.querySelector('[data-testid="card-grip"]')).toBeNull()
    expect(el.querySelector('[data-testid="quick-add-open"]')).toBeNull()
    expect(el.querySelector('[aria-label$="column actions"]')).toBeNull()
    await key(card(1), ' ')
    expect(p.onOpenItem).toHaveBeenCalledWith(id('a'))
    expect(p.state.move).not.toHaveBeenCalled()
  })
})

describe('swimlanes and phones', () => {
  it('carries the copy of a card picked up in its second swimlane, from that swimlane', async () => {
    // #2 has two labels: it shows in the "bug" and the "ui" swimlanes.
    const items = ITEMS.map((i) => (i.number === 2 ? { ...i, labels: ['bug', 'ui'] } : i))
    const p = props({}, { items, view: { id: 1, name: 'Board', layout: 'board', q: '', lane: 'label' } })
    await render(p)
    const copies = [...el.querySelectorAll<HTMLElement>('[data-testid="kanban-card"][data-number="2"]')]
    expect(copies).toHaveLength(2)
    const second = copies[1] as HTMLElement
    second.focus()
    await key(second, ' ')
    expect(el.querySelector('[data-testid="kanban-live"]')?.textContent).toContain('In progress, swimlane ui, position 1 of 1.')
    // Labels are the item's own: Up and Down stay in the swimlane, Left moves the column.
    await key(second, 'ArrowUp')
    await key(second, 'ArrowLeft')
    expect(el.querySelector('[data-testid="kanban-live"]')?.textContent).toBe('Todo, swimlane ui, position 1 of 1')
    await key(second, ' ')
    expect(p.state.move).toHaveBeenCalledWith({ id: id('b'), repoId: HOME }, { col: 1 }, expect.any(Array), null)
  })

  it('shows one column at a time on a phone, and a keyboard carry keeps its card in view', async () => {
    window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia
    const p = props()
    await render(p)
    expect(columns().map((c) => c.getAttribute('aria-label'))).toEqual(['Todo'])
    const tabs = [...el.querySelectorAll<HTMLElement>('[data-testid="column-switcher"] [role="tab"]')]
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false'])
    card(1).focus()
    await key(card(1), ' ')
    await key(card(1), 'ArrowRight')
    // Still the Todo column, the card still focused; the target column's tab is marked.
    expect(document.activeElement).toBe(card(1))
    expect(tabs[1]?.className).toContain('ring-2')
    await key(card(1), ' ')
    expect(p.state.move).toHaveBeenCalledWith({ id: id('a'), repoId: HOME }, { col: 2 }, expect.any(Array), id('b'))
  })

  it('puts a carried card back when it loses focus', async () => {
    const p = props()
    await render(p)
    card(1).focus()
    await key(card(1), ' ')
    await act(async () => card(1).blur())
    expect(el.querySelector('[data-testid="kanban-live"]')?.textContent).toContain('Move cancelled.')
    await act(async () => card(2).click())
    expect(p.onOpenItem).toHaveBeenCalledWith(id('b'))
  })
})

describe('quick add', () => {
  const openIn = async (col: number): Promise<HTMLInputElement> => {
    const btn = columns()[col]?.querySelector<HTMLButtonElement>('[data-testid="quick-add-open"]') as HTMLButtonElement
    await act(async () => btn.click())
    return columns()[col]?.querySelector('[data-testid="quick-add"] input') as HTMLInputElement
  }
  const submit = async (input: HTMLInputElement, text: string): Promise<void> => {
    act(() => type(input, text))
    await act(async () => input.form?.requestSubmit())
    await settle()
  }

  it('reads a title, #12, owner/name#12 and an item link', () => {
    expect(quickAddPlan('  Fix the login ')).toEqual({ kind: 'title', title: 'Fix the login' })
    expect(quickAddPlan('#12')).toEqual({ kind: 'ref', number: 12 })
    expect(quickAddPlan('alice/tools#5')).toEqual({ kind: 'ref', owner: 'alice', name: 'tools', number: 5 })
    expect(quickAddPlan('https://forge.example/repo/issue/?owner=alice&name=tools&number=9')).toEqual({ kind: 'ref', owner: 'alice', name: 'tools', number: 9 })
    expect(quickAddPlan('   ')).toEqual({ kind: 'empty' })
  })

  it('makes an issue from a title, at the bottom of the column', async () => {
    const p = props({ quickAdd: vi.fn(async () => ({ item: { ...ITEMS[0], id: id('z'), number: 9 }, card: null, cardError: null }) as never) })
    await render(p)
    await submit(await openIn(0), 'Write the docs')
    expect(p.state.quickAdd).toHaveBeenCalledWith(expect.objectContaining({ title: 'Write the docs', col: 1, target: HOME_REF }))
    const input = columns()[0]?.querySelector('[data-testid="quick-add"] input') as HTMLInputElement
    expect(input.value).toBe('')
  })

  it('in a column of a field, sets the field in the new issue\'s one card (no second write)', async () => {
    const p = props({ quickAdd: vi.fn(async () => ({ item: { ...ITEMS[0], id: id('z'), number: 9 }, card: null, cardError: null }) as never) }, { view: { id: 1, name: 'Board', layout: 'board', q: '', group: 'f1' } })
    await render(p)
    // the first column is "No Priority" while it holds an item; the next is P0 (option 1)
    const p0 = columns().findIndex((c) => c.getAttribute('aria-label')?.startsWith('P0'))
    await submit(await openIn(p0), 'Write the docs')
    expect(p.state.quickAdd).toHaveBeenCalledWith(expect.objectContaining({ title: 'Write the docs', col: SPEC.def, fields: { 1: 1 } }))
    expect(p.state.write).not.toHaveBeenCalled()
  })

  it('adds an existing item by #number in this repo', async () => {
    resolveItemByNumber.mockResolvedValue({ id: id('z'), kind: 'issue' })
    const p = props()
    await render(p)
    await submit(await openIn(1), '#12')
    expect(resolveItemByNumber).toHaveBeenCalledWith({}, HOME_REF, 12)
    expect(p.state.add).toHaveBeenCalledWith([{ id: id('z'), repoId: HOME }], 2, { confirmCrossRepo: true })
  })

  it('adds another repo’s item by owner/name#number, and says when there is none', async () => {
    resolveAnyRepoWith.mockResolvedValue({ repo: OTHER_REF })
    resolveItemByNumber.mockResolvedValueOnce({ id: id('y'), kind: 'pr' }).mockResolvedValueOnce(null)
    const p = props()
    await render(p)
    const input = await openIn(0)
    await submit(input, 'alice/tools#5')
    expect(resolveAnyRepoWith).toHaveBeenCalledWith({}, FORGE, { owner: 'alice', name: 'tools' })
    expect(p.state.add).toHaveBeenCalledWith([{ id: id('y'), repoId: OTHER_REPO }], 1, { confirmCrossRepo: true })
    await submit(input, 'alice/tools#6')
    expect(el.querySelector('[data-testid="quick-add-error"]')?.textContent).toBe('No issue or pull request #6 in alice/tools.')
  })

  const hint = (col: number): string | null | undefined => columns()[col]?.querySelector('[data-testid="quick-add-hint"]')?.textContent
  const submitButton = (col: number): HTMLButtonElement => columns()[col]?.querySelector('[data-testid="quick-add"] button[type="submit"]') as HTMLButtonElement

  it('says a closed item already in Done stays there, and charges nothing for it', async () => {
    const p = props()
    await render(p)
    const input = await openIn(0)
    act(() => type(input, '#4'))
    expect(hint(0)).toBe('#4 is already on this board, in Done. Closed items stay in Done.')
    expect(columns()[0]?.querySelector('[data-testid="cost-preview"]')).toBeNull()
    expect(submitButton(0).disabled).toBe(false)
    await act(async () => input.form?.requestSubmit())
    await settle()
    expect(hint(0)).toBe('#4 is already on this board, in Done. Closed items stay in Done. Nothing to change.')
    expect(resolveItemByNumber).not.toHaveBeenCalled()
    expect(p.state.add).not.toHaveBeenCalled()
    expect(p.state.write).not.toHaveBeenCalled()
  })

  it('says an item already in this column is there, without writing', async () => {
    const p = props()
    await render(p)
    await submit(await openIn(0), '#1')
    expect(hint(0)).toBe('#1 is already on this board, in Todo. Nothing to change.')
    expect(p.state.add).not.toHaveBeenCalled()
  })

  it('moves an open item from another column here, and says from where', async () => {
    resolveItemByNumber.mockResolvedValue({ id: id('b'), kind: 'issue' })
    const p = props()
    await render(p)
    const input = await openIn(0)
    act(() => type(input, '#2'))
    expect(hint(0)).toBe('#2 is in In progress. Moves it to Todo.')
    expect(submitButton(0).textContent).toBe('Move here')
    expect(columns()[0]?.querySelector('[data-testid="cost-preview"]')).not.toBeNull()
    await act(async () => input.form?.requestSubmit())
    await settle()
    // a move to the bottom of Todo, as a drop there: ranked against Todo's cards, never an add keeping the old rank
    expect(p.state.add).not.toHaveBeenCalled()
    expect(p.state.move).toHaveBeenCalledWith({ id: id('b'), repoId: HOME }, { col: 1 }, [
      { id: id('a'), rank: placements.get(id('a'))?.rank },
      { id: id('e'), rank: placements.get(id('e'))?.rank },
    ], null, { confirmCrossRepo: true })
  })

  it('checks another repo’s item once found, and writes nothing when it is already here', async () => {
    resolveAnyRepoWith.mockResolvedValue({ repo: OTHER_REF })
    resolveItemByNumber.mockResolvedValue({ id: id('e'), kind: 'issue' })
    const p = props()
    await render(p)
    await submit(await openIn(0), 'alice/tools#5')
    expect(hint(0)).toBe('alice/tools#5 is already on this board, in Todo. Nothing to change.')
    expect(p.state.add).not.toHaveBeenCalled()
  })

  it('puts a closed item not on the board in Done, and says so', () => {
    const target = { col: 1, fields: {}, column: [], name: 'Todo' }
    expect(effect(SPEC, null, ITEMS[3], target)).toEqual({ kind: 'add', to: 'Done', col: 3 })
    expect(effect(SPEC, null, ITEMS[0], target)).toEqual({ kind: 'add', to: 'Todo', col: 1 })
    expect(effect(SPEC, fold, ITEMS[3], { ...target, col: 3, name: 'Done' })).toEqual({ kind: 'here' })
  })

  it('still looks a pull request’s number up, which may name an issue not read here', async () => {
    resolveItemByNumber.mockResolvedValue({ id: id('z'), kind: 'issue' })
    const p = props()
    await render(p)
    const input = await openIn(1)
    act(() => type(input, '#3'))
    // PR #3 is already in In progress, but an issue #3 would be the one written: no "already" and a create's price
    expect(hint(1)).toBe('Puts #3 in In progress.')
    expect(columns()[1]?.querySelector('[data-testid="cost-preview"]')).not.toBeNull()
    expect(submitButton(1).textContent).toBe('Add')
    await submit(input, '#3')
    expect(resolveItemByNumber).toHaveBeenCalledWith({}, HOME_REF, 3)
    expect(p.state.add).toHaveBeenCalledWith([{ id: id('z'), repoId: HOME }], 2, { confirmCrossRepo: true })
  })

  it('in the "No …" column of a field, clears that field of an item already on the board', async () => {
    resolveItemByNumber.mockResolvedValue({ id: id('a'), kind: 'issue' })
    const p = props({}, { view: { id: 1, name: 'Board', layout: 'board', q: '', group: 'f1' } })
    await render(p)
    const none = columns().findIndex((c) => c.getAttribute('aria-label')?.startsWith('No '))
    const input = await openIn(none)
    act(() => type(input, '#1'))
    expect(hint(none)).toMatch(/^Moves #1 to No /)
    await act(async () => input.form?.requestSubmit())
    await settle()
    expect(p.state.write).toHaveBeenCalledWith({ id: id('a'), repoId: HOME }, { state: 0, fields: { 1: null } }, { confirmCrossRepo: true })
  })

  describe('writes what it says', () => {
    const cardOf = (c: string, col: number, owner = ME): BoardCard => ({ id: id(c.toUpperCase()), ownerId: owner, updatedAt: NOW, item: id(c), col, rank: null, f: null, state: 0 })
    const renderQuick = async (state: BoardHookState, target: Parameters<typeof quickAddEffect>[3], spec = SPEC): Promise<HTMLInputElement> => {
      await act(async () => root.render(<QuickAdd state={state} spec={spec} home={HOME_REF} homeLabel="project" target={target} />))
      await act(async () => (el.querySelector('[data-testid="quick-add-open"]') as HTMLButtonElement).click())
      return el.querySelector('[data-testid="quick-add"] input') as HTMLInputElement
    }
    const costText = (cost: ReturnType<typeof priceBoardWrites>): string | null => {
      const box = document.createElement('div')
      const r = createRoot(box)
      act(() => r.render(<CostPreview cost={cost} />))
      const t = box.textContent
      act(() => r.unmount())
      return t
    }
    const todo = { col: 1, fields: {}, column: [], name: 'Todo' }

    it('moves a closed item past Done back to Done, never writing a column before Done', async () => {
      resolveItemByNumber.mockResolvedValue({ id: id('d'), kind: 'issue' })
      const spec = { ...SPEC, columns: [...SPEC.columns, { id: 4, name: 'Released' }] }
      const cards = [...CARDS, cardOf('d', 4)]
      const f = foldBoard({ spec, home: HOME, items: ITEMS, cards, now: NOW })
      const state = hookState({ fold: f, cards })
      const input = await renderQuick(state, todo, spec)
      act(() => type(input, '#4'))
      expect(el.querySelector('[data-testid="quick-add-hint"]')?.textContent).toBe('#4 is in Released. Moves it to Done. Closed items stay in Done.')
      await act(async () => input.form?.requestSubmit())
      await settle()
      expect(state.move).toHaveBeenCalledWith({ id: id('d'), repoId: HOME }, { col: 3 }, [], null, { confirmCrossRepo: true })
      expect(state.add).not.toHaveBeenCalled()
      expect(state.write).not.toHaveBeenCalled()
    })

    it('ranks a column move that also sets a lane’s field at the column’s bottom', async () => {
      resolveItemByNumber.mockResolvedValue({ id: id('b'), kind: 'issue' })
      const state = hookState({ fold, items: { items: ITEMS, hidden: new Set(), missing: new Set(), partial: false, hasOlderClosed: false, walks: new Map() } })
      const input = await renderQuick(state, { ...todo, fields: { 1: 1 } })
      act(() => type(input, '#2'))
      expect(el.querySelector('[data-testid="quick-add"] button[type="submit"]')?.textContent).toBe('Move here')
      await act(async () => input.form?.requestSubmit())
      await settle()
      expect(state.write).toHaveBeenCalledWith({ id: id('b'), repoId: HOME }, { state: 0, col: 1, rank: expect.any(String), fields: { 1: 1 } }, { confirmCrossRepo: true })
      const rank = (vi.mocked(state.write).mock.calls[0]?.[1] as { rank: string }).rank
      const bottom = [...(fold.columns.find((c) => c.id === 1)?.items ?? [])].map((i) => placements.get(i)?.rank as string)
      expect(bottom.every((r) => r < rank)).toBe(true)
    })

    it('finds an item the board has not read by its card, and charges nothing to place it where it is', async () => {
      resolveItemByNumber.mockResolvedValue({ id: id('a'), kind: 'issue' })
      const items = ITEMS.filter((i) => i.id !== id('a'))
      const state = hookState({ fold: foldBoard({ spec: SPEC, home: HOME, items, cards: CARDS, now: NOW }), items: { items, hidden: new Set(), missing: new Set(), partial: false, hasOlderClosed: false, walks: new Map() } })
      const input = await renderQuick(state, todo)
      await act(async () => {
        type(input, '#1')
        input.form?.requestSubmit()
      })
      await settle()
      expect(el.querySelector('[data-testid="quick-add-hint"]')?.textContent).toBe('#1 is already on this board, in Todo. Nothing to change.')
      expect(state.add).not.toHaveBeenCalled()
      expect(state.write).not.toHaveBeenCalled()
      expect(state.move).not.toHaveBeenCalled()
    })

    it('takes back "Nothing to change" once the target or the item’s placement changes', async () => {
      const state = hookState({ fold })
      const input = await renderQuick(state, todo)
      act(() => type(input, '#1'))
      await act(async () => input.form?.requestSubmit())
      await settle()
      const hintText = () => el.querySelector('[data-testid="quick-add-hint"]')?.textContent
      const cost = () => el.querySelector('[data-testid="cost-preview"]')
      expect(hintText()).toBe('#1 is already on this board, in Todo. Nothing to change.')
      expect(cost()).toBeNull()
      // another member moved #1 to In progress: the same box now offers the move, priced
      const moved = CARDS.map((c) => (c.item === id('a') ? { ...c, col: 2, updatedAt: NOW } : c))
      const f2 = foldBoard({ spec: SPEC, home: HOME, items: ITEMS, cards: moved, now: NOW })
      await act(async () => root.render(<QuickAdd state={hookState({ fold: f2, cards: moved })} spec={SPEC} home={HOME_REF} homeLabel="project" target={todo} />))
      expect(hintText()).toBe('#1 is in In progress. Moves it to Todo.')
      expect(cost()).not.toBeNull()
      // and back where it was, but for another column of the board: no longer the column it was said for
      await act(async () => root.render(<QuickAdd state={state} spec={SPEC} home={HOME_REF} homeLabel="project" target={{ ...todo, col: 2, name: 'In progress' }} />))
      expect(hintText()).toBe('#1 is in Todo. Moves it to In progress.')
      expect(cost()).not.toBeNull()
    })

    it('hands a move with no rank left at the bottom to the board, which offers the re-rank', async () => {
      resolveItemByNumber.mockResolvedValue({ id: id('b'), kind: 'issue' })
      const full = CARDS.map((c) => (c.item === id('a') ? { ...c, rank: 'z'.repeat(63) } : c))
      const f = foldBoard({ spec: SPEC, home: HOME, items: ITEMS, cards: full, now: NOW })
      const state = hookState({ fold: f, cards: full })
      const input = await renderQuick(state, { ...todo, fields: { 1: 1 } })
      act(() => type(input, '#2'))
      await act(async () => input.form?.requestSubmit())
      await settle()
      expect(state.write).not.toHaveBeenCalled()
      expect(state.move).toHaveBeenCalledWith({ id: id('b'), repoId: HOME }, { col: 1 }, expect.arrayContaining([{ id: id('a'), rank: 'z'.repeat(63) }]), null, { confirmCrossRepo: true })
    })

    it('prices a replace of the signer’s own card, and a create when only another member has one', async () => {
      const mine = hookState({ fold })
      let input = await renderQuick(mine, todo)
      act(() => type(input, '#2'))
      expect(el.querySelector('[data-testid="cost-preview"]')?.textContent).toBe(costText(priceBoardWrites(0, 1)))
      const cards = CARDS.map((c) => (c.item === id('b') ? { ...c, ownerId: OTHER_REPO } : c))
      await act(async () => root.render(<div />))
      input = await renderQuick(hookState({ fold, cards }), todo)
      act(() => type(input, '#2'))
      expect(el.querySelector('[data-testid="cost-preview"]')?.textContent).toBe(costText(priceBoardWrites(1, 0)))
      expect(costText(priceBoardWrites(1, 0))).not.toBe(costText(priceBoardWrites(0, 1)))
    })
  })

  describe('what placing an existing item changes', () => {
    const at = (col: number | null, fields: Record<number, number | null> = {}, name = 'Todo') => ({ col, fields, column: [], name })
    const cardOf = (c: string, col: number, state = 0): BoardCard => ({ id: id(c.toUpperCase()), ownerId: ME, updatedAt: NOW, item: id(c), col, rank: null, f: null, state })
    const foldWith = (spec = SPEC, cards: readonly BoardCard[] = CARDS) => foldBoard({ spec, home: HOME, items: ITEMS, cards, now: NOW })

    it('sets a lane’s field without a column move, and leaves an item already in its lane alone', () => {
      expect(effect(SPEC, fold, ITEMS[0], at(1, { 1: 2 }))).toEqual({ kind: 'move', from: null, to: 'Todo', redirected: false, col: null })
      expect(effect(SPEC, fold, ITEMS[0], at(1, { 1: 1 }))).toEqual({ kind: 'here' })
    })

    it('in a column of a field, a "No …" column moves an item with a value and leaves one without', () => {
      expect(effect(SPEC, fold, ITEMS[0], at(null, { 1: null }, 'No Priority'))).toEqual({ kind: 'move', from: null, to: 'Todo', redirected: false, col: null })
      expect(effect(SPEC, fold, ITEMS[4], at(null, { 1: null }, 'No Priority'))).toEqual({ kind: 'here' })
    })

    it('adds an archived item back (its write makes the card active)', () => {
      expect(effect(SPEC, foldWith(SPEC, [...CARDS, cardOf('d', 3, 1)]), ITEMS[3], at(3, {}, 'Done'))).toEqual({ kind: 'add', to: 'Done', col: 3 })
    })

    it('keeps a closed item past Done where the column order lets it', () => {
      const spec = { ...SPEC, columns: [...SPEC.columns, { id: 4, name: 'Released' }] }
      const f = foldWith(spec, [...CARDS, cardOf('d', 4)])
      expect(effect(spec, f, ITEMS[3], at(4, {}, 'Released'))).toEqual({ kind: 'here' })
      expect(effect(spec, f, ITEMS[3], at(3, {}, 'Done'))).toEqual({ kind: 'move', from: 'Released', to: 'Done', redirected: false, col: 3 })
      expect(effect(spec, f, ITEMS[3], at(1))).toEqual({ kind: 'move', from: 'Released', to: 'Done', redirected: true, col: 3 })
    })

    it('places an item the board has not read by its newest card', () => {
      const unread = id('u')
      const card = (col: number | null, state = 0, at = NOW): BoardCard => ({ id: `C${at}`, ownerId: ME, updatedAt: at, item: unread, col, rank: null, f: '{"1":2}', state })
      expect(placementOf(SPEC, fold, [], unread)).toBeUndefined()
      expect(placementOf(SPEC, fold, [card(2)], unread)).toMatchObject({ on: true, archived: null, col: 2, fields: { 1: 2 } })
      // the newest card wins; an unknown column shows in the default one
      expect(placementOf(SPEC, fold, [card(2, 0, NOW - 1), card(9)], unread)).toMatchObject({ col: SPEC.def })
      expect(placementOf(SPEC, fold, [card(null)], unread)).toMatchObject({ col: SPEC.def })
      const removed = placementOf(SPEC, fold, [card(1, 2)], unread)
      expect(removed).toMatchObject({ on: false, removed: true })
      const archived = placementOf(SPEC, fold, [card(1, 1)], unread)
      expect(archived).toMatchObject({ on: true, archived: 'card' })
      expect(quickAddEffect(SPEC, removed, false, at(1))).toEqual({ kind: 'add', to: 'Todo', col: 1 })
      expect(quickAddEffect(SPEC, archived, false, at(1))).toEqual({ kind: 'add', to: 'Todo', col: 1 })
    })

    it('never writes a column before Done for an item that may be closed', () => {
      const inDone = placementOf(SPEC, fold, [{ id: 'C', ownerId: ME, updatedAt: NOW, item: id('u'), col: 3, rank: null, f: null, state: 0 }], id('u'))
      expect(quickAddEffect(SPEC, inDone, null, at(1))).toEqual({ kind: 'closed', done: 'Done' })
      expect(quickAddEffect(SPEC, inDone, false, at(1))).toEqual({ kind: 'move', from: 'Done', to: 'Todo', redirected: false, col: 1 })
      // one shown before Done moves as any item would: were it closed, the board would show it in Done already
      const inTodo = placementOf(SPEC, fold, [{ id: 'C', ownerId: ME, updatedAt: NOW, item: id('u'), col: 1, rank: null, f: null, state: 0 }], id('u'))
      expect(quickAddEffect(SPEC, inTodo, null, at(1))).toEqual({ kind: 'here' })
      expect(quickAddEffect(SPEC, inTodo, null, at(2, {}, 'In progress'))).toEqual({ kind: 'move', from: 'Todo', to: 'In progress', redirected: false, col: 2 })
    })

    it('moves a closed item freely on a board without a Done column', () => {
      const spec = { ...SPEC, done: 0 }
      expect(effect(spec, foldWith(spec, [...CARDS, cardOf('d', 1)]), ITEMS[3], at(2, {}, 'In progress'))).toEqual({ kind: 'move', from: 'Todo', to: 'In progress', redirected: false, col: 2 })
    })
  })

  it('asks first when a private repo’s board would name another repo’s item', async () => {
    resolveAnyRepoWith.mockResolvedValue({ repo: OTHER_REF })
    resolveItemByNumber.mockResolvedValue({ id: id('y'), kind: 'issue' })
    const p = props({}, { home: { ...HOME_REF, visibility: 'private' } })
    await render(p)
    await submit(await openIn(0), 'alice/tools#5')
    expect(document.body.textContent).toContain('Place another repo’s item?')
    expect(p.state.add).not.toHaveBeenCalled()
    const ok = document.querySelector<HTMLButtonElement>('[data-testid="confirm-action"]') as HTMLButtonElement
    await act(async () => ok.click())
    await settle()
    expect(p.state.add).toHaveBeenCalledTimes(1)
  })
})
