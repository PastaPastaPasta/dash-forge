'use client'

/**
 * Quick add at the foot of a board column (`docs/design/boards.md` §5.3): a title makes a real
 * issue in the home repository (or a source repository picked beside the box) and places it in the
 * column; `#12`, `owner/name#12` or an issue or PR link of this app adds that existing item. A card
 * from a private home repository for another repository's item is confirmed first (§3.3). In a
 * column of a field (or a swimlane of one) the item's value of that field is set too. An item
 * already on the board is moved here instead (to the column's bottom, as a drop there), and a
 * place it already holds (or one a closed item cannot take, §2.4) is said, never written.
 */

import { useEffect, useId, useRef, useState } from 'react'
import { Plus } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { CostPreview } from '@/components/ui/cost-preview'
import { useConfirmAction } from '@/components/ui/confirm-action'
import { Input } from '@/components/ui/input'
import { useAuth } from '@/contexts/auth-context'
import type { BoardHookState } from '@/hooks/use-board'
import { useAsync } from '@/hooks/use-async'
import { useSdk } from '@/hooks/use-sdk'
import { crossRepoCardNeedsConfirm, parseItemReference, rankBefore, repoContractIds, resolveItemByNumber, type BoardCard, type CardItem, type CardPatch, type RankedCard, type RepoRef } from '@/lib/repo'
import { readRepoById, repoRefOf, resolveAnyRepoWith } from '@/lib/repo/resolveRepo'
import { CARD_ARCHIVED, CARD_REMOVED, newestCards, parseFieldValues, type BoardFold, type BoardItem, type BoardSpec, type FieldValue, type Placement } from '@/lib/rules/boards'
import { previewCreate, priceBoardWrites, sumPreviews } from '@/lib/sdk'
import { cn, errorMessage } from '@/lib/utils'

import { CROSS_REPO_CONFIRM, GuardDeclined } from './use-guarded-board'
import { rankedColumn } from './view-state'

/** What quick add's text asks for: a new issue's title, or an existing item by number. */
export type QuickAddPlan =
  | { readonly kind: 'empty' }
  | { readonly kind: 'title'; readonly title: string }
  | { readonly kind: 'ref'; readonly owner?: string; readonly name?: string; readonly number: number }

export function quickAddPlan(text: string): QuickAddPlan {
  const t = text.trim()
  if (t === '') return { kind: 'empty' }
  const ref = parseItemReference(t)
  return ref === null ? { kind: 'title', title: t } : { kind: 'ref', ...ref }
}

/** Where a quick add puts the item: a column (`col`), and field values (the column's or the swimlane's field). */
export interface QuickAddTarget {
  /** The status column; null in a view grouped by a field (an existing item keeps its column, a new one gets the default). */
  readonly col: number | null
  /** Field values the column and swimlane stand for (a value, or null to leave unset). */
  readonly fields: Readonly<Record<number, FieldValue | null>>
  /** The status column's cards in rank order (a new issue goes to its bottom). */
  readonly column: readonly RankedCard[]
  /** What the column is called, for the box's label. */
  readonly name: string
}

/**
 * What placing an item in `target` changes (§2.4): `add` an item not shown, `move` one shown
 * elsewhere (`from` its column, null when only a field changes), or nothing: `here` it already
 * is, or `closed` (a closed item stays in Done). `to` is the column it then shows in,
 * `redirected` when that is Done rather than the target's column, and `col` the column the card
 * is written with (null: its column is left as it is). A closed item's card never names a column
 * before Done.
 */
export type QuickAddEffect =
  | { readonly kind: 'add'; readonly to: string; readonly col: number | null }
  | { readonly kind: 'move'; readonly from: string | null; readonly to: string; readonly redirected: boolean; readonly col: number | null }
  | { readonly kind: 'here' }
  | { readonly kind: 'closed'; readonly done: string }

const columnName = (spec: BoardSpec, col: number): string => spec.columns.find((c) => c.id === col)?.name ?? 'No status'

/**
 * Where the board shows item `id`: the fold's placement, or for an item the board has not read
 * (a card newer than its last read, or an item it could not find), its newest card's, so an item
 * a card already places is never "new".
 */
export function placementOf(spec: BoardSpec, fold: BoardFold | null, cards: readonly BoardCard[], id: string): Placement | undefined {
  const folded = fold?.items.find((p) => p.id === id)
  if (folded !== undefined) return folded
  const card = newestCards(cards).get(id)
  if (card === undefined) return undefined
  const col = card.col !== null && spec.columns.some((c) => c.id === card.col) ? card.col : spec.def
  const removed = card.state === CARD_REMOVED
  return { id, on: !removed, sourced: false, removed, card: card.id, col, rank: card.rank ?? '', archived: card.state === CARD_ARCHIVED ? 'card' : null, fields: parseFieldValues(card.f, spec) }
}

/** `closed`: whether the item is closed or merged; null when not known (an item in Done or past it then stays there). */
export function quickAddEffect(spec: BoardSpec, p: Placement | undefined, closed: boolean | null, target: QuickAddTarget): QuickAddEffect {
  const order = (col: number): number => spec.columns.findIndex((c) => c.id === col)
  const beforeDone = (col: number): boolean => order(spec.done) >= 0 && order(col) < order(spec.done)
  const lands = (col: number): number => (closed === true && beforeDone(col) ? spec.done : col)
  if (p === undefined || !p.on || p.archived !== null) {
    const col = target.col === null ? null : lands(target.col)
    return { kind: 'add', to: col === null ? target.name : columnName(spec, col), col }
  }
  const want = target.col ?? p.col
  if (closed === null && beforeDone(want) && !beforeDone(p.col)) return { kind: 'closed', done: columnName(spec, p.col) }
  const to = lands(want)
  const redirected = to !== want
  if (to !== p.col) return { kind: 'move', from: columnName(spec, p.col), to: columnName(spec, to), redirected, col: to }
  if (Object.entries(target.fields).some(([f, v]) => (p.fields[f] ?? null) !== v)) return { kind: 'move', from: null, to: columnName(spec, to), redirected, col: null }
  return target.col !== null && target.col !== p.col ? { kind: 'closed', done: columnName(spec, p.col) } : { kind: 'here' }
}

/** What quick add says it does with an item already read (`ref`: how it was typed). */
function effectHint(effect: QuickAddEffect, ref: string, target: QuickAddTarget): string {
  switch (effect.kind) {
    case 'add':
      return effect.to === target.name ? `Puts ${ref} in ${target.name}.` : `Puts ${ref} in ${effect.to}. Closed items stay in ${effect.to}.`
    case 'move': {
      const stays = effect.redirected ? ` Closed items stay in ${effect.to}.` : ''
      if (effect.from !== null) return `${ref} is in ${effect.from}. Moves it to ${effect.to}.${stays}`
      return target.col === null ? `Moves ${ref} to ${target.name}.` : `${ref} is in ${effect.to}. Moves it to this lane.${stays}`
    }
    case 'here':
      return `${ref} is already on this board, in ${target.name}.`
    case 'closed':
      return `${ref} is already on this board, in ${effect.done}. Closed items stay in ${effect.done}.`
  }
}

const changesNothing = (effect: QuickAddEffect | null): boolean => effect !== null && (effect.kind === 'here' || effect.kind === 'closed')

/** A source repository a title may make its issue in. */
interface SourceRepo {
  readonly repo: RepoRef
  readonly label: string
}

/**
 * The repositories a quick add may create in: the home repository, then each public source
 * repository (a private one other than home needs a session this page does not hold).
 */
function useSourceRepos(spec: BoardSpec, home: RepoRef, homeLabel: string, enabled: boolean): readonly SourceRepo[] {
  const { sdk, ready } = useSdk(repoContractIds(home))
  const others = [...new Set(spec.sources.map((s) => s.r ?? home.repoId))].filter((r) => r !== home.repoId)
  const read = useAsync(
    async () => {
      const out: SourceRepo[] = []
      for (const id of others) {
        const doc = await readRepoById(sdk!, home.forge, id).catch(() => null)
        if (doc !== null && doc.visibility !== 'private') out.push({ repo: repoRefOf(home.forge, doc), label: doc.name })
      }
      return out
    },
    [ready, home.repoId, others.join(',')],
    { enabled: enabled && ready && sdk !== null && others.length > 0 },
  )
  return [{ repo: home, label: homeLabel }, ...(read.data ?? [])]
}

export function QuickAdd({ state, spec, home, homeLabel, target, onAdded }: { state: BoardHookState; spec: BoardSpec; home: RepoRef; homeLabel: string; target: QuickAddTarget; onAdded?: (itemId: string) => void }): JSX.Element {
  const { sdk } = useSdk(repoContractIds(home))
  const { signer } = useAuth()
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** "Nothing to change" for item `id`, while the repository, the target and the item's placement are as they were (`key`). */
  const [said, setSaid] = useState<{ readonly effect: QuickAddEffect; readonly id: string; readonly key: string } | null>(null)
  const [repoId, setRepoId] = useState(home.repoId)
  const [confirm, confirmDialog] = useConfirmAction()
  const inputRef = useRef<HTMLInputElement>(null)
  const inputId = useId()
  const sources = useSourceRepos(spec, home, homeLabel, open)
  const chosen = sources.find((s) => s.repo.repoId === repoId) ?? (sources[0] as SourceRepo)
  const plan = quickAddPlan(text)
  const sealed = home.visibility === 'private'
  const hasFields = Object.values(target.fields).some((v) => v !== null)
  const itemOf = (found: (i: BoardItem) => boolean): BoardItem | undefined => {
    const matches = (state.items?.items ?? []).filter(found)
    return matches.find((i) => i.kind === 'issue') ?? matches[0]
  }
  const refLabel = plan.kind === 'ref' ? (plan.owner !== undefined ? `${plan.owner}/${plan.name}#${plan.number}` : `#${plan.number}`) : ''
  // Only an issue read here is surely the item `#N` resolves to (issues first): a pull request may share its number with an
  // unread issue, so for one the hint and price stay those of a new card until the number is looked up.
  const read = plan.kind === 'ref' && plan.owner === undefined ? itemOf((i) => i.repoId === chosen.repo.repoId && i.number === plan.number) : undefined
  const known = read?.kind === 'issue' ? read : undefined
  /** What placing item `id` (`facts` when the board read them) here changes. */
  const effectOf = (id: string, facts: BoardItem | undefined): QuickAddEffect => {
    const p = placementOf(spec, state.fold, state.cards, id)
    // an item a card places but the board has not read may be closed: its card never goes before Done
    const closed = facts !== undefined ? facts.state !== 'open' : p !== undefined ? null : false
    return quickAddEffect(spec, p, closed, target)
  }
  const effect = known !== undefined ? effectOf(known.id, known) : null
  /** The signer's own card for the item is replaced; anyone else's leaves the signer a first card to create. */
  const replaces = known !== undefined && signer !== null && state.cards.some((c) => c.item === known.id && c.ownerId === signer.identityId)
  /** What a "Nothing to change" for item `id` was said against: once any of it changes, it no longer holds. */
  const saidKey = (id: string): string => {
    const p = placementOf(spec, state.fold, state.cards, id)
    return JSON.stringify([chosen.repo.repoId, target.col, target.fields, p === undefined ? null : [p.on, p.archived, p.col, p.fields]])
  }
  const nothing = said !== null && said.key === saidKey(said.id) ? said.effect : null
  useEffect(() => {
    if (open) inputRef.current?.focus()
  }, [open])

  /** A private home's card for another repository's item tells everyone it tracks it: ask first. */
  const confirmCrossRepo = async (itemRepoId: string): Promise<boolean> => !crossRepoCardNeedsConfirm(home, itemRepoId) || confirm(CROSS_REPO_CONFIRM)

  /** The field values a column or swimlane stands for, as one patch (none: null). */
  const fieldsPatch: CardPatch['fields'] | null = hasFields ? target.fields : null
  /** An existing item's patch: a "No …" column of a field clears it too. */
  const refFields: CardPatch['fields'] | null = Object.keys(target.fields).length > 0 ? target.fields : null

  /** Close the box and drop what was typed. */
  const close = (): void => {
    setOpen(false)
    setText('')
    setError(null)
    setSaid(null)
  }

  /** Nothing to write for item `id`: say so where the hint is, and leave the box ready for another item. */
  const sayNothing = (e: QuickAddEffect, id: string): void => {
    setSaid({ effect: e, id, key: saidKey(id) })
    inputRef.current?.select()
  }

  /** Write what `e` says: an add in its column, or a move to the bottom of its column (with the target's field values). */
  const place = async (item: CardItem, e: Extract<QuickAddEffect, { kind: 'add' | 'move' }>): Promise<void> => {
    const opts = { confirmCrossRepo: true }
    if (e.kind === 'add' && refFields === null) {
      const out = await state.add([item], e.col ?? undefined, opts)
      if (out.failed !== null) throw out.failed.error
      return
    }
    if (e.kind === 'add' || e.col === null) {
      await state.write(item, { state: 0, ...(e.col !== null ? { col: e.col } : {}), ...(refFields !== null ? { fields: refFields } : {}) }, opts)
      return
    }
    const column = state.fold !== null ? rankedColumn(state.fold, { kind: 'status', col: e.col }) : target.column
    if (refFields === null) {
      await state.move(item, { col: e.col }, column, null, opts)
      return
    }
    const r = rankBefore(column, item.id, null)
    // no rank fits: the move refuses it through the board, whose banner offers the re-rank (as a drag's does)
    if ('error' in r) {
      await state.move(item, { col: e.col }, column, null, opts)
      return
    }
    await state.write(item, { state: 0, col: e.col, rank: r.rank, fields: refFields }, opts)
  }

  const submit = async (): Promise<void> => {
    if (busy || plan.kind === 'empty' || sdk === null) return
    if (known !== undefined && changesNothing(effect)) return sayNothing(effect as QuickAddEffect, known.id)
    setBusy(true)
    setError(null)
    try {
      if (plan.kind === 'title') {
        if (!(await confirmCrossRepo(chosen.repo.repoId))) return
        // the column's or swimlane's field values go in the issue's one card
        const out = await state.quickAdd({ title: plan.title, col: target.col ?? spec.def, column: target.column, ...(fieldsPatch !== null ? { fields: fieldsPatch } : {}), target: chosen.repo, confirmCrossRepo: true })
        // The issue exists now, whatever follows: the box empties so a second Create makes no second issue.
        setText('')
        onAdded?.(out.item.id)
        if (out.cardError !== null) setError(`Issue #${out.item.number} was created, but it could not be placed here: ${errorMessage(out.cardError)}`)
        return
      }
      const repo = plan.owner !== undefined && plan.name !== undefined ? (await resolveAnyRepoWith(sdk, home.forge, { owner: plan.owner, name: plan.name }))?.repo ?? null : chosen.repo
      if (repo === null) {
        setError(`No repo ${plan.owner}/${plan.name}.`)
        return
      }
      const found = await resolveItemByNumber(sdk, repo, plan.number)
      if (found === null) {
        setError(`No issue or pull request #${plan.number} in ${plan.owner !== undefined ? `${plan.owner}/${plan.name}` : chosen.label}.`)
        return
      }
      const item: CardItem = { id: found.id, repoId: repo.repoId }
      const now = effectOf(found.id, itemOf((i) => i.id === found.id))
      if (now.kind === 'here' || now.kind === 'closed') return sayNothing(now, found.id)
      if (!(await confirmCrossRepo(item.repoId))) return
      await place(item, now)
      setText('')
      onAdded?.(item.id)
    } catch (e) {
      if (!(e instanceof GuardDeclined)) setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-dense text-anvil-500 hover:bg-anvil-100 hover:text-anvil-800 dark:text-anvil-400 dark:hover:bg-anvil-850 dark:hover:text-anvil-100 coarse:min-h-11"
        data-testid="quick-add-open"
      >
        <Plus className="h-3.5 w-3.5" aria-hidden /> Add item
      </button>
    )
  }

  const cost =
    plan.kind === 'title'
      ? sumPreviews([previewCreate('issue', { title: plan.title, body: '' }), priceBoardWrites(1, 0, { sealed })])
      : plan.kind === 'ref' && !changesNothing(effect) && nothing === null
        ? replaces
          ? priceBoardWrites(0, 1, { sealed })
          : priceBoardWrites(1, 0, { sealed })
        : null
  return (
    <form
      className="space-y-1.5 rounded-md border border-anvil-200 bg-white p-2 dark:border-anvil-750 dark:bg-anvil-900"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
      data-testid="quick-add"
    >
      <label htmlFor={inputId} className="sr-only">
        Add to {target.name}: a title for a new issue, or #12 or a link for an existing one
      </label>
      <Input
        ref={inputRef}
        id={inputId}
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          setError(null)
          setSaid(null)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !busy) {
            e.preventDefault()
            close()
          }
        }}
        placeholder="Title, #12 or a link"
        maxLength={256}
        className="h-8 py-1"
        disabled={busy}
      />
      {sources.length > 1 && (plan.kind !== 'ref' || plan.owner === undefined) ? (
        <div className="flex items-center gap-1.5 text-[12px] text-anvil-500 dark:text-anvil-400">
          <label htmlFor={`${inputId}-repo`}>In</label>
          <select
            id={`${inputId}-repo`}
            value={chosen.repo.repoId}
            onChange={(e) => setRepoId(e.target.value)}
            className="min-w-0 flex-1 rounded-md border border-anvil-300 bg-white px-1.5 py-0.5 text-[12px] dark:border-anvil-700 dark:bg-anvil-950 coarse:h-11"
          >
            {sources.map((s) => (
              <option key={s.repo.repoId} value={s.repo.repoId}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      <p aria-live="polite" className={cn('text-[11px]', nothing !== null ? 'font-medium text-anvil-800 dark:text-anvil-100' : 'text-anvil-500 dark:text-anvil-400')} data-testid="quick-add-hint">
        {nothing !== null
          ? `${effectHint(nothing, refLabel, target)} Nothing to change.`
          : plan.kind === 'title'
            ? `Creates an issue in ${chosen.label}.`
            : plan.kind === 'ref'
              ? effect !== null
                ? effectHint(effect, refLabel, target)
                : `Puts ${refLabel} in ${target.name}.`
              : 'A title creates an issue. #12 or a link adds one.'}
      </p>
      {cost !== null ? <CostPreview cost={cost} className="px-2 py-1 text-[12px]" /> : null}
      {error !== null ? (
        <p role="alert" className="text-[12px] text-danger-700 dark:text-danger-400" data-testid="quick-add-error">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={close}
          disabled={busy}
        >
          Cancel
        </Button>
        <Button type="submit" variant="primary" size="sm" loading={busy} disabled={plan.kind === 'empty'}>
          {effect?.kind === 'move' ? 'Move here' : plan.kind === 'ref' ? 'Add' : 'Create'}
        </Button>
      </div>
      {confirmDialog}
    </form>
  )
}
