/**
 * The WAI-ARIA horizontal tablist keyboard pattern for a `role="tablist"` of `role="tab"`
 * buttons: the strip is one Tab stop (the selected tab, or the first when none is selected),
 * ArrowLeft / ArrowRight move focus and selection to the previous or next enabled tab (wrapping),
 * and Home / End jump to the first and last. https://www.w3.org/WAI/ARIA/apg/patterns/tabs/
 */

import type { KeyboardEvent } from 'react'

/** The tablist's `onKeyDown`: moves to the tab the key names and activates it (by clicking it). */
export function onTabListKeyDown(e: KeyboardEvent<HTMLElement>): void {
  const forward = e.key === 'ArrowRight'
  const back = e.key === 'ArrowLeft'
  if (!forward && !back && e.key !== 'Home' && e.key !== 'End') return
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
  const tabs = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')].filter(
    (t) => !(t as HTMLButtonElement).disabled && t.getAttribute('aria-disabled') !== 'true',
  )
  if (tabs.length === 0) return
  const at = tabs.findIndex((t) => t === e.target || t.contains(e.target as Node))
  const index =
    e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : at === -1 ? 0 : (at + (forward ? 1 : -1) + tabs.length) % tabs.length
  e.preventDefault()
  const next = tabs[index]!
  next.focus()
  if (next.getAttribute('aria-selected') !== 'true') next.click()
}

/** A tab's `tabIndex`: only the selected tab, or the first when none is selected, is a Tab stop. */
export function tabTabIndex(selected: boolean, index = 0, anySelected = true): 0 | -1 {
  return selected || (!anySelected && index === 0) ? 0 : -1
}
