'use client'

/**
 * The one line Settings → Storage shows about settings that follow the identity
 * (docs/design/identity-synced-state.md §5), collapsed. Nothing where forge-user is not deployed.
 * Synced: it also holds "Move sync to a new key". Moved (this browser holds a key the identity left):
 * one action, "Add the sync key", as for a browser that lacks the identity's sync key;
 * an identity with no sync key yet: "Turn on sync" (its recovery phrase registers one).
 * A move that stopped part-way (a slot, share or grant still on an older key, or a key this browser
 * registered and doesn't hold yet): "Finish the move", the same sheet as a move (a turn-on's where this
 * browser holds no key), which carries on from where it stopped.
 * Linked to as `#sync` (Settings → Sync, or an organization page that needs sync), it opens itself and comes into view;
 * with `?next=` (a route of this site), once sync is on, its one next step is going back there.
 */

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'

import { UnlockMore } from '@/components/auth/unlock-more'
import { useSyncKeyGuard, BEHIND_LINE, FINISH_ACTION, FINISH_WHY, MOVED_LINE, MOVE_ACTION, SyncKeySheet, TURN_ON_ACTION, TURN_ON_TITLE, type SyncKeyMode } from '@/components/storage/sync-key-sheet'
import { buttonClass } from '@/components/ui/button'
import { useAuth } from '@/contexts/auth-context'
import { useUserSyncStatus } from '@/hooks/use-user-sync'
import { writesPausedReason } from '@/lib/devnet-notice'
import { ADD_SYNC_KEY, SYNC_ANCHOR, backLabel, isPinReturn, safeNext } from '@/lib/settings-links'
import { settingsSyncOn, keyStepOf, type UserSyncStatus } from '@/lib/user-sync/session'
import { formatDate } from '@/lib/view/format'

export const ADD_KEY_LINE = "Your identity syncs its settings with a key this browser doesn't have yet."
export const FIRST_KEY_LINE = "Your identity doesn't sync its settings yet. Turn it on with your recovery phrase, and they follow you to every device."
/** A locked tab can't read the sync key or ask the identity: it knows only whether this device synced before. */
export const UNLOCK_LINE = 'Unlock this browser to see your synced settings.'
export const UNLOCK_UNKNOWN_LINE = 'Unlock this browser to see whether your settings sync.'
export const LOCKED_SUMMARY = 'Settings sync'
export const SYNCING_LINE = 'Syncing your settings with your identity…'
export const FOR_NOW_LINE = 'These settings stay on this device for now.'

function lastSynced(status: UserSyncStatus): string {
  return 'syncedAt' in status && status.syncedAt !== null ? ` Last synced ${formatDate(status.syncedAt)}.` : ''
}

/** A tab holding only the signing key, with no key step to offer: whether sync is on is not known here, only whether this device synced. */
function lockedOut(status: UserSyncStatus, unlocked: boolean): { readonly syncedHere: boolean } | null {
  return !unlocked && status.kind === 'local' && keyStepOf(status) === null ? { syncedHere: status.syncedAt !== null } : null
}

function noteText(status: UserSyncStatus, synced: boolean, unlocked: boolean): string {
  const locked = lockedOut(status, unlocked)
  if (locked) return locked.syncedHere ? `${UNLOCK_LINE}${lastSynced(status)}` : UNLOCK_UNKNOWN_LINE
  if (synced) return `Your storage and display settings follow your identity to your other devices.${lastSynced(status)}`
  if (status.kind === 'error') return `Your settings could not sync just now (${status.message}). They stay on this device and sync again later.`
  if (keyStepOf(status) === 'add') return ADD_KEY_LINE
  if (keyStepOf(status) === 'first') return FIRST_KEY_LINE
  if (status.kind === 'syncing') return SYNCING_LINE
  return FOR_NOW_LINE
}

function summaryText(status: UserSyncStatus, synced: boolean, unlocked: boolean): string {
  const locked = lockedOut(status, unlocked)
  if (locked) return locked.syncedHere ? 'Synced with your identity' : LOCKED_SUMMARY
  if (synced) return 'Synced with your identity'
  return status.kind === 'syncing' ? 'Syncing with your identity' : 'On this device only'
}

const ACTION = 'text-forge-700 underline hover:no-underline dark:text-forge-400 coarse:py-2'

/**
 * How this page was reached: linked to the note (`#sync`), and where to go back to once sync is on.
 * The page stays mounted when only the hash changes: a hash typed in fires `hashchange`, Back
 * `popstate`, and a router link to this same page (the key alarm's) changes the URL by `pushState`
 * (no event), so a click on such a link is read from the link itself.
 */
function useArrival(): { readonly open: boolean; readonly next: string | null } {
  const [arrival, setArrival] = useState<{ readonly open: boolean; readonly next: string | null }>({ open: false, next: null })
  useEffect(() => {
    const apply = (hash: string, search: string): void => setArrival({ open: hash === `#${SYNC_ANCHOR}`, next: safeNext(new URLSearchParams(search).get('next')) })
    const read = (): void => apply(window.location.hash, window.location.search)
    const afterClick = (e: MouseEvent): void => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      const link = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>('a[href*="#"]') : null
      if (link === null || (link.target !== '' && link.target !== '_self')) return
      const to = new URL(link.href, window.location.href)
      if (to.origin === window.location.origin && to.pathname.replace(/\/$/, '') === window.location.pathname.replace(/\/$/, '')) apply(to.hash, to.search)
    }
    read()
    window.addEventListener('hashchange', read)
    window.addEventListener('popstate', read)
    document.addEventListener('click', afterClick)
    return () => {
      window.removeEventListener('hashchange', read)
      window.removeEventListener('popstate', read)
      document.removeEventListener('click', afterClick)
    }
  }, [])
  return arrival
}

export function SyncNote(): JSX.Element | null {
  const status = useUserSyncStatus()
  const { unlockScope } = useAuth()
  const check = useSyncKeyGuard()
  const paused = writesPausedReason()
  const arrival = useArrival()
  const ref = useRef<HTMLDivElement>(null)
  const [sheet, setSheet] = useState<{ readonly mode: SyncKeyMode; readonly title: string; readonly why?: string; readonly finish?: boolean } | null>(null)
  const openSheet = (next: NonNullable<typeof sheet>): void => {
    if (check(next.mode)) setSheet(next)
  }
  const shown = status.kind !== 'off'
  useEffect(() => {
    if (arrival.open && shown) ref.current?.scrollIntoView?.({ block: 'start' })
  }, [arrival.open, shown])
  if (!shown) return null
  const synced = status.kind === 'synced' || (status.kind === 'syncing' && status.syncedAt !== null)
  const sheetEl = sheet === null ? null : <SyncKeySheet mode={sheet.mode} title={sheet.title} why={sheet.why} finish={sheet.finish} open onClose={() => setSheet(null)} />
  // Sync is on in this tab (the key is held, even if its last run failed): the page that sent here can carry on.
  const back =
    arrival.next !== null && !isPinReturn(arrival.next) && settingsSyncOn(status) ? (
      <p className="text-dense" data-testid="sync-back">
        Settings sync is on.{' '}
        <Link href={arrival.next} className={`ml-1 ${buttonClass({ variant: 'primary', size: 'sm' })}`} data-testid="sync-back-link">
          {backLabel(arrival.next)}
        </Link>
      </p>
    ) : null
  const wrap = (note: JSX.Element): JSX.Element => (
    <div id={SYNC_ANCHOR} ref={ref} className="scroll-mt-16 space-y-2">
      {back}
      {note}
      {sheetEl}
    </div>
  )
  if (status.kind === 'behind') {
    return wrap(
      <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="sync-note">
        {BEHIND_LINE}{' '}
        <button type="button" className={ACTION} onClick={() => openSheet({ mode: status.turnOn === true ? 'first' : 'move', title: FINISH_ACTION, why: FINISH_WHY, finish: true })} disabled={paused !== null} data-testid="sync-finish-move">
          {FINISH_ACTION}
        </button>{paused ? ` ${paused}` : null}
      </p>,
    )
  }
  if (status.kind === 'moved') {
    return wrap(
      <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="sync-note">
        {MOVED_LINE}{' '}
        <button type="button" className={ACTION} onClick={() => openSheet({ mode: 'add', title: ADD_SYNC_KEY })} data-testid="sync-add-key">
          {ADD_SYNC_KEY}
        </button>
      </p>,
    )
  }
  const step = keyStepOf(status)
  const unlocked = unlockScope === 'full'
  return wrap(
    <details open={arrival.open || undefined} className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="sync-note">
      <summary className="cursor-pointer coarse:py-2">{summaryText(status, synced, unlocked)}</summary>
      <p className="max-w-2xl pt-1">{noteText(status, synced, unlocked)}</p>
      {lockedOut(status, unlocked) && unlockScope === 'signing' ? <UnlockMore title="Unlock to see your sync settings" testId="sync-unlock" forgot={false} /> : null}
      {step === 'add' ? (
        <button type="button" className={`mt-1 ${ACTION}`} onClick={() => openSheet({ mode: 'add', title: ADD_SYNC_KEY })} data-testid="sync-add-key">
          {ADD_SYNC_KEY}
        </button>
      ) : step === 'first' ? (
        <button type="button" className={`mt-1 ${ACTION}`} onClick={() => openSheet({ mode: 'first', title: TURN_ON_TITLE })} disabled={paused !== null} data-testid="sync-turn-on">
          {TURN_ON_ACTION}
        </button>
      ) : null}
      {status.kind === 'synced' ? (
        <button type="button" className={`mt-1 ${ACTION}`} onClick={() => openSheet({ mode: 'move', title: MOVE_ACTION })} disabled={paused !== null} data-testid="sync-move-key">
          {MOVE_ACTION}
        </button>
      ) : null}
      {paused && (step === 'first' || status.kind === 'synced') ? <p>{paused}</p> : null}
    </details>,
  )
}
