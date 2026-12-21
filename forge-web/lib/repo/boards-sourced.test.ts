import { describe, expect, it } from 'vitest'

import { defaultSpec, type BoardItem, type BoardSpec } from '../rules/boards'
import { itemPlacement, withSourcedBoards, type BoardView, type ItemBoard } from './boards'
import type { RepoRef } from './contract'

const HOME = 'H'.repeat(44)
const SIBLING = 'S'.repeat(44)
const NOW = Date.UTC(2026, 11, 21)
const REPO: RepoRef = { forge: { core: 'C', collab: 'L', community: 'M', meta: 'T', group: 'G' }, repoId: HOME, ownerId: 'me', name: 'repo', visibility: 'public' }
const SIB: RepoRef = { ...REPO, repoId: SIBLING, name: 'plan' }
const ITEM: BoardItem = { id: 'I'.repeat(44), number: 1, repoId: HOME, kind: 'pr', state: 'closed', createdAt: NOW - 1000, closedAt: NOW - 10, title: 'One', labels: [], assignees: [], milestone: null, author: 'me' }

const sourced = defaultSpec(HOME, NOW)
const manual: BoardSpec = { ...sourced, sources: [] }
const view = (key: number, spec: BoardSpec | null, state: BoardView['state'] = 'open'): BoardView => ({ key, repoId: HOME, state, name: `B${key}`, spec, specError: null, sealed: false, newest: { id: `b${key}`, ownerId: 'me', updatedAt: 1 }, revisions: [] })
const carded = (home: RepoRef, key: number): ItemBoard => {
  const card = { id: `c${key}`, ownerId: 'me', updatedAt: 100, item: ITEM.id, col: 2, rank: null, f: null, state: 0 }
  return { home, board: { ...view(key, manual), repoId: home.repoId }, cards: [card], card }
}

describe('withSourcedBoards (§5.6: a sourced item is on its board)', () => {
  it("adds the repo's boards whose sources show the item, card-less, in key order before other repos' boards", () => {
    const entries = [carded(REPO, 4), carded(SIB, 1)]
    const out = withSourcedBoards(entries, [view(2, sourced), view(4, sourced), view(9, sourced)], REPO, ITEM, NOW)
    expect(out.map((e) => [e.home.repoId, e.board.key, e.card?.id ?? null])).toEqual([
      [HOME, 2, null],
      [HOME, 4, 'c4'],
      [HOME, 9, null],
      [SIBLING, 1, 'c1'],
    ])
    // a closed item shows in Done there
    expect(itemPlacement(out[0] as ItemBoard, ITEM, NOW)).toMatchObject({ on: true, col: 3 })
  })

  it('leaves out boards whose sources do not show it, unreadable boards and deleted ones', () => {
    const out = withSourcedBoards([], [view(1, manual), view(2, null), view(3, sourced, 'deleted')], REPO, ITEM, NOW)
    expect(out).toEqual([])
  })
  it('keeps a board where the item\'s card was removed off the rail', () => {
    const removed = carded(REPO, 2)
    const card = { ...(removed.card as NonNullable<ItemBoard['card']>), state: 2 }
    const entry: ItemBoard = { ...removed, board: { ...removed.board, spec: sourced }, cards: [card], card }
    const out = withSourcedBoards([entry], [view(2, sourced)], REPO, ITEM, NOW)
    expect(out).toHaveLength(1)
    expect(itemPlacement(out[0] as ItemBoard, ITEM, NOW)?.on).toBe(false)
  })
})
