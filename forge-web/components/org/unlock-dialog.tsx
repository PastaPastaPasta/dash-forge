'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { useAuth } from '@/contexts/auth-context'
import type { OrgKey } from '@/hooks/use-org-key'
import { isForgeRoom } from '@/lib/org/service'
import type { OrgRecord, Unlocked } from '@/lib/org/store'
import { errorMessage } from '@/lib/utils'
import { LockedTabUnlock, noSyncedKeyText, orgKeyStep, syncedMemberKey } from './org-key-unlock'
import { EMPTY_PHRASE, PhraseField, unlockFrom, type PhraseState } from './phrase-field'

/** Mounted afresh for each ask (a `key`), so nothing typed or read carries over to the next one. */
export function UnlockDialog({
  open,
  record,
  orgKey,
  slotLacksKey = false,
  onClose,
  onUnlocked,
}: {
  open: boolean
  record: OrgRecord
  orgKey: OrgKey
  /** The synced settings were just read and don't hold this organization's key. */
  slotLacksKey?: boolean
  onClose: () => void
  onUnlocked: (u: Unlocked) => void
}): JSX.Element {
  const { unlockScope } = useAuth()
  const [value, setValue] = useState<PhraseState>(EMPTY_PHRASE)
  const [problem, setProblem] = useState<string | null>(slotLacksKey ? noSyncedKeyText(record.label) : null)
  const [busy, setBusy] = useState(false)
  const [noSyncedKey, setNoSyncedKey] = useState(slotLacksKey)
  const forgeRoom = isForgeRoom(record)
  const step = orgKeyStep(forgeRoom && !noSyncedKey, orgKey.state, unlockScope)
  const latest = useRef({ open, orgKey, record, onUnlocked })
  useLayoutEffect(() => {
    latest.current = { open, orgKey, record, onUnlocked }
  })

  // Unlocked in place (or read at last): sign with the synced key, no phrase.
  useEffect(() => {
    if (!open || step !== 'synced') return
    let stale = false
    const { orgKey: key, record: r } = latest.current
    void syncedMemberKey(key, r).then(
      (u) => {
        if (stale || !latest.current.open) return
        if (u !== null) {
          setValue(EMPTY_PHRASE)
          return latest.current.onUnlocked(u)
        }
        setNoSyncedKey(true)
        setProblem(noSyncedKeyText(r.label))
      },
      (e: unknown) => {
        if (stale || !latest.current.open) return
        setNoSyncedKey(true)
        setProblem(errorMessage(e))
      },
    )
    return () => {
      stale = true
    }
  }, [open, step])

  const close = (): void => {
    setValue(EMPTY_PHRASE)
    setProblem(null)
    onClose()
  }

  const submit = async (): Promise<void> => {
    if (value.phrase.trim() === '') return
    setBusy(true)
    setProblem(null)
    try {
      const u = await unlockFrom(value, [record.authPub], record.label)
      setValue(EMPTY_PHRASE)
      onUnlocked(u)
    } catch (e) {
      setProblem(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const description = !forgeRoom
    ? `Enter the recovery phrase you use in multisig.dashhq.org for ${record.label}. It stays in this tab's memory until you close the tab or sign out.`
    : step === 'phrase'
      ? `Enter your organization recovery phrase for ${record.label}. It stays in this tab's memory until you close the tab or sign out.`
      : `Forge keeps your organization key for ${record.label} with your synced settings.`

  return (
    <Dialog
      open={open}
      onClose={close}
      title="Unlock to sign"
      description={description}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          {step === 'phrase' || step === 'locked' ? (
            <Button variant={step === 'locked' ? 'outline' : 'primary'} loading={busy} disabled={value.phrase.trim() === ''} onClick={() => void submit()} data-testid="org-unlock-submit">
              {step === 'locked' ? 'Use this key' : 'Unlock'}
            </Button>
          ) : null}
        </>
      }
    >
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        {step === 'phrase' ? <PhraseField value={value} onChange={setValue} autoFocus /> : null}
        {step === 'checking' || step === 'synced' ? (
          <p role="status" className="text-dense text-anvil-600 dark:text-anvil-300" data-testid="org-unlock-reading">
            Reading your organization key…
          </p>
        ) : null}
        {problem ? (
          <p role="alert" className="text-dense text-danger-700 dark:text-danger-400" data-testid="org-unlock-problem">
            {problem}
          </p>
        ) : null}
      </form>
      {step === 'locked' ? <LockedTabUnlock title="Unlock this tab to sign" testId="org-unlock-tab" phraseTestId="org-unlock-use-phrase" phrase={value} onPhrase={setValue} /> : null}
    </Dialog>
  )
}
