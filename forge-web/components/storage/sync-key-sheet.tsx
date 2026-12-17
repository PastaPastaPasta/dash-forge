'use client'

/**
 * The recovery-phrase sheet for settings sync's key (#751): "Move sync to a new key" (the owner
 * leaves a key a site they approved may have kept) and "Add the sync key" (this browser takes the
 * key sync moved to, or the identity's key it lacks), and "Turn on sync" (an identity with no sync key registers its first, made
 * from the phrase). One line of why, the phrase, one button; the phrase is dropped after use.
 * A turn-on or an added key closes the sheet once it lands: the sync note shows it syncing, then
 * synced, and its next step (back to the page that sent here). A move ends on what is left to do.
 */

import Link from 'next/link'
import { useRef, useState } from 'react'

import { PhraseWarning } from '@/components/auth/phrase-warning'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { CostPreview } from '@/components/ui/cost-preview'
import { Field, Textarea } from '@/components/ui/input'
import { useOrgWriteGuard } from '@/components/org/use-org-guard'
import { useAuth } from '@/contexts/auth-context'
import { useSdk } from '@/hooks/use-sdk'
import { addSyncKeyWithPhrase, moveSyncKeyWithPhrase, turnOnSyncWithPhrase } from '@/lib/auth/sync-key-move'
import { ACTIVE_NETWORK, DEFAULT_NETWORK } from '@/lib/constants'
import { DOCS } from '@/lib/docs-links'
import { EXISTING, KEY_REGISTER_CREDITS, KEY_RENEW_CREDITS, previewCreate, previewCredits, sumPreviews, type CostPreview as Cost } from '@/lib/sdk/cost'
import { ADD_SYNC_KEY } from '@/lib/settings-links'
import { GUARDED_SLOTS } from '@/lib/user-sync/move-key'
import { namedAction, spendAction } from '@/lib/spend-toast'
import { keyStepOf, noteLocalSettingsChange, subscribeUserSync, userSyncStatus } from '@/lib/user-sync/session'
import { errorMessage } from '@/lib/utils'

export type SyncKeyMode = 'move' | 'add' | 'first'

export const MOVE_ACTION = 'Move sync to a new key'
export { ADD_SYNC_KEY }
export const MOVED_LINE = 'Your synced settings moved to a new key.'
export const BEHIND_LINE = "Moving sync to a new key isn't finished."
export const FINISH_ACTION = 'Finish the move'
export const FINISH_WHY = "Moving sync to a new key isn't finished. Enter your recovery phrase to finish moving your synced settings to your newest key."
export const MOVE_WHY = 'If a site or device you no longer trust may have your sync key, move to a new key made from your recovery phrase: the old one can no longer read your synced settings or shared storage.'
export const ADD_WHY = 'Your settings sync with a key made from your recovery phrase. Enter it once to add that key to this browser.'
export const MOVED_DONE = 'Done. Your settings sync with a new key.'
export const ROTATE_NOW = 'Rotate your storage credentials now: the old key saw them. Update each profile here and the change syncs under the new key.'
export const OTHER_DEVICES = 'Your other devices need the new key once: Settings → Sync → Add the sync key, with your recovery phrase.'
export const WALLET_NOTE = 'Wallet sign-ins no longer carry the sync key.'
export const ALREADY_NEWEST = 'Your synced settings already use your newest key.'
/** The step for an identity with no sync key yet: the button, the sheet's title, and its one line. */
export const TURN_ON_ACTION = 'Turn on sync'
export const TURN_ON_TITLE = 'Turn on settings sync'
export const TURN_ON_WHY = 'Your settings follow your identity to every device you sign in on. Your recovery phrase adds a sync key to your identity.'

export function syncKeyCost(mode: SyncKeyMode): Cost | null {
  if (mode === 'add') return null
  const slots = sumPreviews(GUARDED_SLOTS.map(() => previewCreate('state', {}, mode === 'move' ? EXISTING : undefined)))
  const key = mode === 'first' ? previewCredits(KEY_REGISTER_CREDITS, undefined, KEY_RENEW_CREDITS) : previewCredits(KEY_RENEW_CREDITS)
  const cost = sumPreviews([key, slots])
  // The identity update uses the master key. Only the settings writes draw on the limited key's budget.
  return { ...cost, admit: { ...cost.admit, budget: slots.admit.budget } }
}

export function useSyncKeyGuard(): (mode: SyncKeyMode) => boolean {
  const check = useOrgWriteGuard()
  return (mode) => {
    const cost = syncKeyCost(mode)
    return cost === null || check(cost, TITLE[mode])
  }
}

const BUTTON: Record<SyncKeyMode, string> = { move: 'Move to a new key', add: 'Add the key', first: TURN_ON_ACTION }
const TITLE: Record<SyncKeyMode, string> = { move: MOVE_ACTION, add: ADD_SYNC_KEY, first: TURN_ON_TITLE }
const WHY: Record<SyncKeyMode, string> = { move: MOVE_WHY, add: ADD_WHY, first: TURN_ON_WHY }

/** How long a turn-on or an added key waits for this tab's sync to take the key before the sheet closes anyway. */
export const SETTLE_MS = 3_000

/** Once this tab's sync no longer offers the step just taken (it holds the key): what was under the sheet never shows that step again. */
function stepTaken(ms = SETTLE_MS): Promise<void> {
  const taken = (): boolean => {
    const s = userSyncStatus()
    return keyStepOf(s) === null && s.kind !== 'moved' && s.kind !== 'behind'
  }
  if (taken()) return Promise.resolve()
  return new Promise((resolve) => {
    const end = (): void => {
      clearTimeout(timer)
      off()
      resolve()
    }
    const timer = setTimeout(end, ms)
    const off = subscribeUserSync(() => {
      if (taken()) end()
    })
  })
}

/** `finish`: it carries on a move that stopped part-way, so its end says what a move's does even when this run wrote nothing. */
export function SyncKeySheet({ mode, open, onClose, title, why, finish = false }: { readonly mode: SyncKeyMode; readonly open: boolean; readonly onClose: () => void; readonly title?: string; readonly why?: string; readonly finish?: boolean }): JSX.Element | null {
  const { identity, signer, controller, origin } = useAuth()
  const { sdk, ready } = useSdk()
  const check = useSyncKeyGuard()
  const cost = syncKeyCost(mode)
  const contractId = ACTIVE_NETWORK.v2?.user
  const phrase = useRef<HTMLTextAreaElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<'moved' | 'unchanged' | null>(null)
  const [left, setLeft] = useState<{ readonly credentials: boolean; readonly wallet: boolean }>({ credentials: false, wallet: false })

  const closeNow = (): void => {
    if (phrase.current) phrase.current.value = ''
    setError(null)
    setDone(null)
    setLeft({ credentials: false, wallet: false })
    onClose()
  }
  const close = (): void => {
    if (!busy) closeNow()
  }

  const submit = async (): Promise<void> => {
    if (!check(mode)) return
    if (identity === null || contractId === undefined || !ready || sdk === null) {
      setError('Still connecting to Platform; try again in a moment.')
      return
    }
    const mnemonic = phrase.current?.value ?? ''
    setBusy(true)
    setError(null)
    try {
      const input = { sdk, network: DEFAULT_NETWORK, networkKey: ACTIVE_NETWORK.key, identityId: identity, contractId, mnemonic }
      if (mode === 'add') {
        // A key only the owner could have registered (a move's newest rotation, here or with dg): not the new-key alert's business.
        const added = await addSyncKeyWithPhrase(input)
        if (added.ownerAdded) controller.noteOwnKey(identity, added.keyId)
        if (phrase.current) phrase.current.value = ''
        await stepTaken()
        closeNow()
      } else {
        if (signer === null) throw new Error('Sign in again to change your sync key.')
        const run = mode === 'first' ? turnOnSyncWithPhrase : moveSyncKeyWithPhrase
        const out = await spendAction(namedAction(mode === 'first' ? 'Settings sync turned on' : 'Sync moved to a new key'), (tag) => {
          const auth = tag(signer)
          return run({
            ...input,
            auth,
            // The identity update joins this action's one toast.
            charged: async (update) => {
              await controller.chargedUpdate(
                identity,
                'key:encryption',
                async () => {
                  await update()
                  return true
                },
                auth.spendAction,
              )
            },
          })
        })
        // The key sync uses now, when only the owner could have registered it (this run, or a move's newest rotation): not the new-key alert's business.
        if (phrase.current) phrase.current.value = ''
        if (out.ownerAdded) controller.noteOwnKey(identity, out.keyId)
        if (mode === 'first') {
          await stepTaken()
          closeNow()
          return
        }
        // Each line after a move only where it applies: credentials the old key could read, a wallet this browser signs in with.
        setLeft({ credentials: out.credentials, wallet: out.walletKeyLeft && origin === 'app-connect' })
        setDone(!finish && !out.created && out.written === 0 ? 'unchanged' : 'moved')
      }
    } catch (e) {
      setError(errorMessage(e))
      // A move or turn-on may have stopped after the identity update: the note then says to finish it.
      if (mode !== 'add') noteLocalSettingsChange()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      title={title ?? TITLE[mode]}
      footer={
        done ? (
          <Button variant="primary" onClick={close}>
            Close
          </Button>
        ) : (
          <Button variant="primary" loading={busy} onClick={() => void submit()} data-testid="sync-key-submit">
            {BUTTON[mode]}
          </Button>
        )
      }
    >
      {done ? (
        <div className="space-y-2 text-dense" data-testid="sync-key-done">
          {done === 'unchanged' ? (
            <p>{ALREADY_NEWEST}</p>
          ) : (
            <>
              <p>{MOVED_DONE}</p>
              {left.credentials ? (
                <p data-testid="sync-key-rotate">
                  {ROTATE_NOW}{' '}
                  <Link prefetch={false} href={DOCS.rotateStorage} className="text-forge-700 underline dark:text-forge-400" target="_blank" rel="noreferrer noopener">
                    How to rotate them
                  </Link>
                </p>
              ) : null}
              <p>{OTHER_DEVICES}</p>
              {left.wallet ? <p data-testid="sync-key-wallet">{WALLET_NOTE}</p> : null}
            </>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          <p className="text-dense text-anvil-600 dark:text-anvil-300">{why ?? WHY[mode]}</p>
          {cost ? <CostPreview cost={cost} note={mode === 'move' ? 'Includes the key update and settings. Shared storage may cost more.' : undefined} /> : null}
          <PhraseWarning />
          <Field label="Recovery phrase (12 or 24 words)" htmlFor="sync-key-phrase">
            <Textarea id="sync-key-phrase" ref={phrase} autoFocus className="min-h-[64px] font-mono" spellCheck={false} autoComplete="off" />
          </Field>
          {error ? (
            <p role="alert" className="text-[12px] text-danger-700 dark:text-danger-400 break-words">
              {error}
            </p>
          ) : null}
        </div>
      )}
    </Dialog>
  )
}
