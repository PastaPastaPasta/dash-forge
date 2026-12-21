'use client'

/**
 * The New issue dialog's Labels row (public repos, for those who can label): the picked labels as
 * chips and an Add button opening a picker of the repo's labels, or of the standard set while the
 * repo defines none (`offeredStandardLabels`). The labels are applied once the issue is open.
 */

import { useEffect, useRef, useState } from 'react'
import { Plus, X } from 'lucide-react'
import type { LabelDef } from '@/lib/repo'
import { LabelChip } from '@/components/repo/issue-bits'
import { LabelOption, useDismiss } from '@/components/repo/target-rail'

export function IssueLabelsField({
  choices,
  suggested,
  picked,
  onChange,
  loading,
  failed,
}: {
  /** The labels to pick from: the repo's live definitions, or the standard set. */
  choices: readonly LabelDef[]
  /** `choices` is the standard set: each is defined the first time it is used. */
  suggested: boolean
  picked: readonly string[]
  onChange: (picked: string[]) => void
  loading: boolean
  failed: boolean
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  useDismiss(open, ref, () => setOpen(false), 'click')
  // The opened list is brought into view within the dialog's scrolling body.
  useEffect(() => {
    if (open) list.current?.scrollIntoView?.({ block: 'nearest' })
  }, [open, loading])
  const byName = new Map(choices.map((d) => [d.name, d]))
  const toggle = (name: string): void => onChange(picked.includes(name) ? picked.filter((n) => n !== name) : [...picked, name])
  return (
    <div ref={ref} className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Labels" data-testid="issue-labels">
      <span className="mr-1 text-dense font-medium text-anvil-700 dark:text-anvil-200">Labels</span>
      {picked.map((n) => (
        <LabelChip key={n} name={n} def={byName.get(n)}>
          <button type="button" aria-label={`Remove label ${n}`} onClick={() => toggle(n)} className="opacity-70 hover:opacity-100">
            <X className="h-3 w-3" aria-hidden />
          </button>
        </LabelChip>
      ))}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label={picked.length === 0 ? 'Add labels' : 'Edit labels'}
        className="inline-flex items-center gap-1 rounded-full border border-dashed border-anvil-300 px-2 py-0.5 text-[11px] text-anvil-600 hover:border-forge-500 hover:text-forge-700 dark:border-anvil-700 dark:text-anvil-400 dark:hover:text-forge-400 coarse:min-h-11"
      >
        <Plus className="h-3 w-3" aria-hidden /> {picked.length === 0 ? 'Add' : 'Edit'}
      </button>
      {open ? (
        // In the form's flow, not floating: inside a dialog the list scrolls with the form and never covers its footer.
        <div ref={list} className="mt-1 basis-full space-y-1 rounded-md border border-anvil-200 bg-white p-2 sm:max-w-80 dark:border-anvil-750 dark:bg-anvil-950" data-testid="issue-labels-picker">
          {loading ? (
            <p className="px-1.5 py-1 text-[12px] text-anvil-500 dark:text-anvil-400">Reading this repo’s labels…</p>
          ) : failed ? (
            <p className="px-1.5 py-1 text-[12px] text-anvil-500 dark:text-anvil-400">This repo’s labels could not be read. Add labels from the issue page once it is open.</p>
          ) : (
            <>
              {suggested ? <p className="px-1.5 text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="labels-standard">Common labels. Each is created for this repo the first time it is used.</p> : null}
              {choices.length === 0 ? <p className="px-1.5 py-1 text-[12px] text-anvil-500 dark:text-anvil-400">This repo has no labels to pick.</p> : null}
              <div className="max-h-56 space-y-0.5 overflow-auto" role="group" aria-label="Choose labels">
                {choices.map((d) => (
                  <LabelOption key={d.name} name={d.name} def={d} on={picked.includes(d.name)} onToggle={() => toggle(d.name)} />
                ))}
              </div>
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}
