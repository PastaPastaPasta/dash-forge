'use client'

/**
 * Settings → Devices & keys (TS-07): every key of the identity as the chain has it, labelled
 * locally, with Disable for a lost device's key (the master key signs once). Also whether this
 * browser's storage is kept (TS-17).
 */

import { PrivateSettingsLink } from '@/components/private-settings-link'
import { PhraseAdvanced, phraseIsAdvanced } from '@/components/auth/phrase-advanced'
import Link from 'next/link'
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { ChevronRight, Copy, HardDrive, KeyRound, LifeBuoy, Pencil, ShieldOff } from 'lucide-react'
import { KeyBudgetText } from '@/components/funds-summary'
import { useAuth } from '@/contexts/auth-context'
import { Dialog } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { CostPreview } from '@/components/ui/cost-preview'
import { ErrorBox } from '@/components/auth/protection-fields'
import { useMasterKeyInput } from '@/components/auth/master-key-input'
import { StepFailed } from '@/components/auth/step-status'
import { PasskeysSection } from '@/components/auth/passkeys-section'
import { RemovePasskeysOption, usePasskeysHolding } from '@/components/auth/remove-passkeys-option'
import { Spinner } from '@/components/ui/states'
import { ACTIVE_NETWORK } from '@/lib/constants'
import { DOCS } from '@/lib/docs-links'
import { useCopy } from '@/hooks/use-copy'
import { KIND_TEXT, MAX_KEYS_PER_UPDATE, ROLE_TEXT, chunkKeyIds, disableRefusal, groupKeyRows, otherKeysToDisable, readKeyLabels, requestPersistence, storagePersistence, writeKeyLabel, type KeyRow, type StoragePersistence } from '@/lib/auth/devices'
import { keyKind } from '@/lib/auth/key-watch'
import { IdentityUpdateNotSentError, WrongMasterKeyError } from '@/lib/auth/limited-key'
import { KEY_DISABLE_CREDITS, previewCredits } from '@/lib/sdk'
import { creditsToDash } from '@/lib/sdk/cost'
import { FiatNote } from '@/components/ui/fiat-note'
import { readLedger } from '@/lib/spend'
import { creditsAsDash, formatDate } from '@/lib/view/format'
import { cn, errorMessage } from '@/lib/utils'

export function DevicesKeys(): JSX.Element {
  const { identity, controller, newKeys } = useAuth()
  const [rows, setRows] = useState<KeyRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [labels, setLabels] = useState<Record<number, string>>({})
  const [disabling, setDisabling] = useState<KeyRow | null>(null)
  const [disablingOthers, setDisablingOthers] = useState(false)
  const [lastDisabled, setLastDisabled] = useState<number | null>(null)
  // Mainnet: disabling a key needs the master key, so the buttons show only once asked for.
  // Opened at once when the page was reached to disable a key (the new-key alert, a scan warning).
  const [arrivedToDisable] = useState(() => typeof window !== 'undefined' && window.location.hash === '#disable')
  const [masterActions, setMasterActions] = useState(!phraseIsAdvanced() || arrivedToDisable)
  const loadGen = useRef(0)
  const load = useCallback(() => {
    const gen = ++loadGen.current
    setError(null)
    controller.identityKeys().then(
      (next) => {
        if (loadGen.current === gen) setRows(next)
      },
      (e: unknown) => {
        if (loadGen.current === gen) setError(errorMessage(e))
      },
    )
  }, [controller])
  useEffect(() => {
    loadGen.current += 1
    setRows(null)
    setError(null)
    setDisabling(null)
    setDisablingOthers(false)
    if (identity === null) {
      setLabels({})
      return
    }
    setLabels(readKeyLabels(ACTIVE_NETWORK.network, identity))
    load()
    return () => {
      loadGen.current += 1
    }
  }, [identity, load])
  const isNew = (id: number): boolean => newKeys.some((k) => k.keyId === id)
  const others = rows === null ? [] : otherKeysToDisable(rows)
  const groups = rows === null ? null : groupKeyRows(rows, isNew)

  if (identity === null) return <></>
  const forgeRow = (r: KeyRow): JSX.Element => (
    <ForgeKeyRow
      key={r.keyId}
      row={r}
      label={labels[r.keyId] ?? ''}
      fresh={isNew(r.keyId)}
      onLabel={(text) => setLabels(writeKeyLabel(ACTIVE_NETWORK.network, identity, r.keyId, text))}
      onDisable={masterActions ? () => setDisabling(r) : null}
    />
  )
  return (
    <div className="space-y-5" data-testid="devices-keys">
      {error !== null ? <StepFailed error={`Couldn't read your keys: ${error}`} onRetry={load} /> : null}
      {rows === null && error === null ? <Spinner label="Reading your keys" /> : null}
      {groups !== null ? (
        <div className="space-y-3" data-testid="key-rows">
          {groups.forge.length + groups.retired.length > 0 ? (
            <section aria-labelledby="forge-keys-title" className="rounded-lg border border-anvil-200 dark:border-anvil-800" data-testid="forge-keys">
              <div className="border-b border-anvil-200 px-3 py-2 dark:border-anvil-800">
                <h2 id="forge-keys-title" className="flex items-center gap-2 text-dense font-medium">
                  <KeyRound className="h-4 w-4 text-anvil-500 dark:text-anvil-400" aria-hidden /> Forge keys ({groups.forge.length + groups.retired.length})
                </h2>
                <p className="text-[12px] text-anvil-500 dark:text-anvil-400">One per browser, dg, CI runner or wallet sign-in.</p>
              </div>
              {groups.forge.length > 0 ? <ul className="divide-y divide-anvil-200 dark:divide-anvil-800">{groups.forge.map(forgeRow)}</ul> : null}
              {groups.retired.length > 0 ? (
                <details
                  className={cn('group', groups.forge.length > 0 && 'border-t border-anvil-200 dark:border-anvil-800')}
                  open={groups.retired.some((r) => r.keyId === lastDisabled) || undefined}
                  data-testid="key-rows-retired"
                >
                  <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-[12px] text-anvil-500 hover:text-anvil-800 coarse:min-h-11 dark:text-anvil-400 dark:hover:text-anvil-100 [&::-webkit-details-marker]:hidden">
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-90" aria-hidden />
                    {groups.retired.length} expired or disabled
                  </summary>
                  <ul className="divide-y divide-anvil-200 border-t border-anvil-200 dark:divide-anvil-800 dark:border-anvil-800">{groups.retired.map(forgeRow)}</ul>
                </details>
              ) : null}
            </section>
          ) : null}
          {groups.other.length > 0 ? (
            <details className="group rounded-lg border border-anvil-200 dark:border-anvil-800" open={groups.other.some((r) => isNew(r.keyId)) || undefined} data-testid="other-keys">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-dense font-medium hover:text-anvil-800 coarse:min-h-11 dark:hover:text-anvil-100 [&::-webkit-details-marker]:hidden">
                <ChevronRight className="h-4 w-4 shrink-0 text-anvil-500 transition-transform group-open:rotate-90 dark:text-anvil-400" aria-hidden />
                Other keys on your identity ({groups.other.length})
              </summary>
              <ul className="divide-y divide-anvil-200 border-t border-anvil-200 dark:divide-anvil-800 dark:border-anvil-800">
                {groups.other.map((r) => (
                  <KeyRowItem
                    key={r.keyId}
                    row={r}
                    label={labels[r.keyId] ?? ''}
                    fresh={isNew(r.keyId)}
                    onLabel={(text) => setLabels(writeKeyLabel(ACTIVE_NETWORK.network, identity, r.keyId, text))}
                    onDisable={masterActions ? () => setDisabling(r) : null}
                  />
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}
      {phraseIsAdvanced() ? (
        <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="keys-wallet-hint">
          To disconnect a wallet sign-in, use Connections in DashPay or Dash Wallet. Any other key needs your recovery phrase or identity file to disable.
        </p>
      ) : null}
      <PhraseAdvanced
        label="Disable keys (needs your recovery phrase or identity file)"
        testId="keys-master-actions"
        onToggle={setMasterActions}
        defaultOpen={arrivedToDisable || newKeys.length > 0}
      >
        {others.length > 0 ? (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-anvil-200 p-3 text-dense dark:border-anvil-800" data-testid="disable-others">
            <Button size="sm" variant="danger" onClick={() => setDisablingOthers(true)} data-testid="keys-disable-others">
              <ShieldOff className="h-3.5 w-3.5" aria-hidden /> Disable all other keys
            </Button>
            <span className="text-[12px] text-anvil-600 dark:text-anvil-300">
              Disables {others.length === 1 ? 'the 1 authentication key' : `the ${others.length} authentication keys`} other than this browser&apos;s, wallet sign-ins and other apps&apos; keys included.
            </span>
          </div>
        ) : null}
        {phraseIsAdvanced() ? <p className="text-[12px] text-anvil-500 dark:text-anvil-400">Each key above now has a Disable button.</p> : null}
      </PhraseAdvanced>
      <PasskeysSection />
      <LostDevice />
      <ThisBrowser identity={identity} />
      {disablingOthers ? (
        <DisableOthersDialog
          rows={others}
          labels={labels}
          onClose={() => setDisablingOthers(false)}
          onDone={() => {
            setDisablingOthers(false)
            load()
          }}
        />
      ) : null}
      {disabling !== null ? (
        <DisableKeyDialog
          row={disabling}
          label={labels[disabling.keyId] ?? ''}
          onClose={() => setDisabling(null)}
          onDone={() => {
            setLastDisabled(disabling.keyId)
            setDisabling(null)
            load()
          }}
        />
      ) : null}
    </div>
  )
}

function KeyRowItem({
  row,
  label,
  fresh,
  onLabel,
  onDisable,
}: {
  row: KeyRow
  label: string
  fresh: boolean
  onLabel: (text: string) => void
  /** Null while disabling is not on offer (mainnet, until asked for). */
  onDisable: (() => void) | null
}): JSX.Element {
  const refusal = disableRefusal(row)
  const disabled = row.disabledAt !== null
  const expired = row.expiresAt !== null && row.expiresAt <= Date.now()
  return (
    <li className={cn('space-y-1 px-3 py-3 text-dense', disabled && 'opacity-70')} data-testid="key-row" data-key-id={row.keyId}>
      <div className="flex flex-wrap items-center gap-2">
        <KeyRound className="h-4 w-4 text-anvil-500 dark:text-anvil-400" aria-hidden />
        <span className="font-mono font-medium">#{row.keyId}</span>
        <KeyLabel keyId={row.keyId} label={label} onLabel={onLabel} />
        <KeyChips row={row} fresh={fresh} expired={expired} />
      </div>
      <p className="text-anvil-600 dark:text-anvil-300">
        {ROLE_TEXT[row.role]} <span className="text-anvil-500 dark:text-anvil-400">({keyKind(row)})</span>
      </p>
      {row.budgetTotal !== null || row.expiresAt !== null ? (
        <p className="text-[12px] text-anvil-600 dark:text-anvil-300">
          {row.budgetTotal !== null
            ? <><KeyBudgetText remaining={row.budgetLeft} total={row.budgetTotal} /> left</>
            : 'No budget'}
          {' · '}
          {row.expiresAt !== null ? `${expired ? 'expired' : 'expires'} ${formatDate(row.expiresAt)}` : 'never expires'}
        </p>
      ) : null}
      {!disabled && onDisable !== null ? (
        refusal === null ? (
          <Button size="sm" variant="outline" onClick={onDisable} data-testid="key-disable">
            <ShieldOff className="h-3.5 w-3.5" aria-hidden /> Disable
          </Button>
        ) : (
          <p className="text-[12px] text-anvil-500 dark:text-anvil-400">{refusal}</p>
        )
      ) : null}
    </li>
  )
}

/** A Forge key on one line (two on a phone): id, label, chips, budget and expiry, then Disable. */
function ForgeKeyRow({
  row,
  label,
  fresh,
  onLabel,
  onDisable,
}: {
  row: KeyRow
  label: string
  fresh: boolean
  onLabel: (text: string) => void
  /** Null while disabling is not on offer (mainnet, until asked for). */
  onDisable: (() => void) | null
}): JSX.Element {
  const refusal = disableRefusal(row)
  const disabled = row.disabledAt !== null
  const expired = row.expiresAt !== null && row.expiresAt <= Date.now()
  const meta = [
    row.kind !== 'forge-limited' ? KIND_TEXT[row.kind] : null,
    row.role === 'forge-contract' ? row.bounds : null,
    row.budgetTotal !== null ? (
      <>
        {row.budgetLeft === null ? '?' : creditsAsDash(Number(row.budgetLeft))} of {creditsAsDash(Number(row.budgetTotal))} DASH left
        {row.budgetLeft !== null ? <FiatNote dash={creditsToDash(Number(row.budgetLeft))} /> : null}
      </>
    ) : 'no budget',
    row.expiresAt !== null ? `${expired ? 'expired' : 'expires'} ${formatDate(row.expiresAt)}` : 'never expires',
  ].filter((x) => x !== null)
  return (
    <li
      className={cn(
        'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-3 py-2 text-dense sm:flex',
        disabled && 'opacity-70',
      )}
      data-testid="key-row"
      data-key-id={row.keyId}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 sm:max-w-[45%] sm:shrink-0">
        <span className="font-mono font-medium">#{row.keyId}</span>
        <KeyLabel keyId={row.keyId} label={label} onLabel={onLabel} />
        <KeyChips row={row} fresh={fresh} expired={expired} />
      </div>
      <p className="col-span-2 text-[12px] text-anvil-600 dark:text-anvil-300 sm:min-w-0 sm:flex-1 sm:text-right" data-testid="key-row-meta">
        {meta.map((m, i) => (
          <Fragment key={i}>
            {i > 0 ? ' ' : null}
            <span className="sm:whitespace-nowrap">
              {i > 0 ? '· ' : null}
              {m}
            </span>
          </Fragment>
        ))}
      </p>
      {!disabled && onDisable !== null ? (
        <div className="col-start-2 row-start-1 justify-self-end sm:shrink-0">
          {refusal === null ? (
            <Button size="sm" variant="outline" onClick={onDisable} data-testid="key-disable">
              <ShieldOff className="h-3.5 w-3.5" aria-hidden /> Disable
            </Button>
          ) : (
            <Link prefetch={false} href="/settings/" title={refusal} className="hit-area text-[12px] text-anvil-600 underline dark:text-anvil-300" data-testid="key-revoke-link">
              Revoke in Settings
            </Link>
          )}
        </div>
      ) : null}
    </li>
  )
}

/** A key's local label ("work laptop"), edited in place. */
function KeyLabel({ keyId, label, onLabel }: { keyId: number; label: string; onLabel: (text: string) => void }): JSX.Element {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(label)
  if (editing) {
    return (
      <form
        className="flex items-center gap-1"
        onSubmit={(e) => {
          e.preventDefault()
          onLabel(draft)
          setEditing(false)
        }}
      >
        <Input aria-label={`Label for key #${keyId}`} value={draft} maxLength={40} onChange={(e) => setDraft(e.target.value)} className="h-7 w-44" autoFocus />
        <Button type="submit" size="sm" variant="outline">
          Save
        </Button>
      </form>
    )
  }
  return (
    <>
      {label ? <span className="font-medium">{label}</span> : null}
      <button
        type="button"
        onClick={() => {
          setDraft(label)
          setEditing(true)
        }}
        className="hit-area inline-flex items-center gap-1 text-[12px] text-anvil-600 underline dark:text-anvil-300"
      >
        <Pencil className="h-3 w-3" aria-hidden /> {label ? 'Rename' : 'Name it'}
      </button>
    </>
  )
}

function KeyChips({ row, fresh, expired }: { row: KeyRow; fresh: boolean; expired: boolean }): JSX.Element {
  return (
    <>
      {row.thisBrowser ? <Chip tone="accent">This browser</Chip> : null}
      {fresh ? <Chip tone="danger">New</Chip> : null}
      {row.disabledAt !== null ? <Chip tone="muted">Disabled {formatDate(row.disabledAt)}</Chip> : expired ? <Chip tone="muted">Expired</Chip> : null}
    </>
  )
}

function Chip({ tone, children }: { tone: 'accent' | 'danger' | 'muted'; children: React.ReactNode }): JSX.Element {
  return (
    <span
      className={cn(
        'rounded-full px-2 py-0.5 text-[11px] font-medium',
        tone === 'accent' && 'bg-forge-500/15 text-forge-800 dark:text-forge-300',
        tone === 'danger' && 'bg-danger/15 text-danger-700 dark:text-danger-400',
        tone === 'muted' && 'bg-anvil-100 text-anvil-700 dark:bg-anvil-800 dark:text-anvil-200',
      )}
    >
      {children}
    </span>
  )
}

function DisableKeyDialog({ row, label, onClose, onDone }: { row: KeyRow; label: string; onClose: () => void; onDone: () => void }): JSX.Element {
  const { identity, controller, isLoading } = useAuth()
  const master = useMasterKeyInput(identity, { id: 'disable-key', fileLabel: 'Identity file to disable the key with' })
  const [submitError, setError] = useState<string | null>(null)
  const error = master.error ?? submitError
  const name = label ? `key #${row.keyId} (${label})` : `key #${row.keyId}`
  // Passkeys on Platform that hold this key: removed first, while the key still signs.
  const holding = usePasskeysHolding([row.keyId])
  const [removePasskeys, setRemovePasskeys] = useState(true)
  const submit = async (): Promise<void> => {
    if (!master.ready || isLoading) return
    setError(null)
    try {
      const input = master.take({ keep: true })
      await (holding !== null && removePasskeys ? controller.disableIdentityKey(input, row.keyId, { removePasskeys: true }) : controller.disableIdentityKey(input, row.keyId))
      master.clear()
      onDone()
    } catch (e) {
      if (!(e instanceof WrongMasterKeyError || e instanceof IdentityUpdateNotSentError)) master.clear()
      setError(errorMessage(e))
    }
  }
  return (
    <Dialog open onClose={onClose} title={`Disable ${name}`} description="It can never sign again, wherever it was copied.">
      <form
        className="space-y-4 text-dense"
        data-testid="disable-key-dialog"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <p className="text-anvil-600 dark:text-anvil-300">
          Your master key signs one identity update that disables this key on Platform. The device that held it can no longer write as you. The
          master key is used once and is not stored.
        </p>
        {holding !== null ? <RemovePasskeysOption holding={holding} checked={removePasskeys} onChange={setRemovePasskeys} /> : null}
        {master.element}
        <ErrorBox error={error} />
        <CostPreview cost={previewCredits(KEY_DISABLE_CREDITS)} />
        <div className="flex gap-2">
          <Button type="button" variant="outline" className="flex-1" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" className="flex-1" loading={isLoading} disabled={!master.ready || isLoading}>
            <ShieldOff className="h-3.5 w-3.5" aria-hidden /> Sign once &amp; disable
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

/**
 * "Disable all other keys": every Forge key of the identity except this browser's, in one confirm
 * and one master-key signature per update (up to {@link MAX_KEYS_PER_UPDATE} keys each). The list
 * is what the page showed; the controller reads the chain again before it sends anything.
 */
function DisableOthersDialog({ rows, labels, onClose, onDone }: { rows: KeyRow[]; labels: Record<number, string>; onClose: () => void; onDone: () => void }): JSX.Element {
  const { identity, controller, isLoading } = useAuth()
  const master = useMasterKeyInput(identity, { id: 'disable-others', fileLabel: 'Identity file to disable the keys with' })
  const [submitError, setError] = useState<string | null>(null)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const error = master.error ?? submitError
  const updates = chunkKeyIds(rows.map((r) => r.keyId)).length
  const submit = async (): Promise<void> => {
    if (!master.ready || isLoading) return
    setError(null)
    setProgress({ done: 0, total: rows.length })
    try {
      await controller.disableOtherKeys(master.take({ keep: true }), (done, total) => setProgress({ done, total }))
      master.clear()
      onDone()
    } catch (e) {
      if (!(e instanceof WrongMasterKeyError || e instanceof IdentityUpdateNotSentError)) master.clear()
      setError(errorMessage(e))
      setProgress(null)
    }
  }
  return (
    <Dialog open onClose={onClose} title="Disable all other keys" description="None of them can sign again, wherever it was copied.">
      <form
        className="space-y-4 text-dense"
        data-testid="disable-others-dialog"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <p className="text-anvil-600 dark:text-anvil-300">
          Your master key disables these {rows.length} {rows.length === 1 ? 'key' : 'keys'} on Platform. This browser keeps its own key.
          The master key is used once and is not stored. Your encryption, decryption and transfer keys stay.
        </p>
        <p className="rounded-md border border-caution/40 bg-caution/5 px-3 py-2 text-caution-700 dark:text-caution-400" data-testid="disable-others-warning">
          Other apps that use this identity (a wallet sign-in, for one) will need to sign in again, and so will every other browser, computer and CI
          runner.
        </p>
        <ul className="max-h-48 space-y-1 overflow-auto rounded-md border border-anvil-200 px-3 py-2 dark:border-anvil-800" data-testid="disable-others-list">
          {rows.map((r) => (
            <li key={r.keyId} data-key-id={r.keyId} data-kind={r.kind}>
              <span className="font-mono">#{r.keyId}</span> {labels[r.keyId] ? <span className="font-medium">{labels[r.keyId]} </span> : null}
              <span className="font-medium">{KIND_TEXT[r.kind]}</span>
              <span className="text-anvil-500 dark:text-anvil-400">: {r.bounds}</span>
            </li>
          ))}
        </ul>
        <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="disable-others-encryption-note">
          If a wallet sign-in or the web app may have copied keys, your encryption key may have been copied too. See{' '}
          <Link prefetch={false} href={`${DOCS.identity}#replacing-it-after-a-lost-device`} target="_blank" rel="noreferrer noopener" className="underline">
            replacing the encryption key
          </Link>
          .
        </p>
        {updates > 1 ? (
          <p className="text-[12px] text-anvil-500 dark:text-anvil-400">
            Platform disables up to {MAX_KEYS_PER_UPDATE} keys per update, so this sends {updates} updates. If one fails, the keys already disabled stay
            disabled; run it again for the rest.
          </p>
        ) : null}
        {master.element}
        <ErrorBox error={error} />
        <CostPreview cost={previewCredits(KEY_DISABLE_CREDITS * updates)} />
        {progress !== null ? (
          <p role="status" data-testid="disable-others-progress">
            Disabled {progress.done} of {progress.total}…
          </p>
        ) : null}
        <div className="flex gap-2">
          <Button type="button" variant="outline" className="flex-1" onClick={onClose} disabled={progress !== null}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" className="flex-1" loading={isLoading} disabled={!master.ready || isLoading}>
            <ShieldOff className="h-3.5 w-3.5" aria-hidden /> Sign &amp; disable {rows.length === 1 ? 'the key' : `${rows.length} keys`}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

/** The rekey command (private-repos.md §5.2), run where the recovery words are. */
const ENCRYPTION_ROTATE_COMMAND = 'dg auth keys rotate --encryption'

/** What to do when a device is lost: its signing key, then the encryption key it held. */
function LostDevice(): JSX.Element {
  const [copied, copy] = useCopy(ENCRYPTION_ROTATE_COMMAND)
  return (
    <section aria-labelledby="lost-device-title" className="space-y-2 rounded-lg border border-anvil-200 p-4 text-dense dark:border-anvil-800" data-testid="lost-device">
      <h2 id="lost-device-title" className="flex items-center gap-2 font-medium text-anvil-500 dark:text-anvil-400">
        <LifeBuoy className="h-4 w-4" aria-hidden /> Lost a device?
      </h2>
      <ol className="list-decimal space-y-1.5 pl-5 text-anvil-700 dark:text-anvil-200">
        <li>{phraseIsAdvanced() ? 'Disable its key above, under “Disable keys”.' : 'Disable its key above.'} It can no longer write as you.</li>
        <li>
          If it could open your private repos, it also held your encryption key. Replace that key in a terminal, with your recovery phrase:{' '}
          <span className="inline-flex items-center gap-1 rounded bg-anvil-100 px-1.5 py-0.5 font-mono text-anvil-800 dark:bg-anvil-800 dark:text-anvil-100">
            {ENCRYPTION_ROTATE_COMMAND}
            <button
              type="button"
              onClick={() => void copy()}
              className="hit-area text-anvil-500 hover:text-anvil-800 dark:text-anvil-400 dark:hover:text-anvil-100"
              aria-label="Copy the command"
            >
              <Copy className="h-3 w-3" aria-hidden />
            </button>
          </span>
          {copied ? ' Copied.' : null}
          <p className="mt-1 text-[12px] text-anvil-600 dark:text-anvil-300">
            It adds a new key, moves the private repos you maintain to it and names the ones a maintainer must move, then disables the old key. The
            browser can&apos;t do this yet.
          </p>
        </li>
        <li>On your other devices, sign in again or add the new encryption key from your recovery phrase in <PrivateSettingsLink />.</li>
      </ol>
      <Link prefetch={false}
        href={`${DOCS.identity}#replacing-it-after-a-lost-device`}
        target="_blank"
        rel="noreferrer noopener"
        className="hit-area text-[12px] text-forge-700 underline dark:text-forge-400"
      >
        What replacing the encryption key does →
      </Link>
    </section>
  )
}

/** This browser: whether its storage is kept (TS-17), and when it last wrote. */
function ThisBrowser({ identity }: { identity: string }): JSX.Element {
  const [persistence, setPersistence] = useState<StoragePersistence | null>(null)
  const [lastWrite, setLastWrite] = useState<number | null>(null)
  useEffect(() => {
    void storagePersistence().then(setPersistence)
    readLedger(ACTIVE_NETWORK.network, identity).then(
      (rows) => setLastWrite(rows.reduce<number | null>((m, r) => (m === null || r.at > m ? r.at : m), null)),
      () => undefined,
    )
  }, [identity])
  return (
    <section aria-labelledby="this-browser-title" className="space-y-2 rounded-lg border border-anvil-200 p-4 text-dense dark:border-anvil-800" data-testid="this-browser">
      <h2 id="this-browser-title" className="flex items-center gap-2 font-medium text-anvil-500 dark:text-anvil-400">
        <HardDrive className="h-4 w-4" aria-hidden /> This browser
      </h2>
      <p>Last write from this browser: {lastWrite === null ? 'none recorded' : formatDate(lastWrite)}</p>
      <p data-testid="storage-persistence" data-state={persistence ?? 'checking'}>
        Storage:{' '}
        {persistence === 'persistent'
          ? 'kept. The browser will not clear your key on its own.'
          : persistence === 'may-clear'
            ? 'may be cleared. The browser can delete your stored key under storage pressure, and Safari does after 7 days without a visit.'
            : persistence === 'unknown'
              ? "this browser doesn't say whether it keeps it."
              : 'checking…'}
      </p>
      {persistence === 'may-clear' ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => void requestPersistence().then(setPersistence)} data-testid="storage-persist">
            Ask the browser to keep it
          </Button>
          <span className="text-[12px] text-anvil-500 dark:text-anvil-400">{phraseIsAdvanced() ? 'If it is cleared, sign in again with your wallet.' : 'If it is cleared, sign in again with dg, your identity file or your recovery phrase.'}</span>
        </div>
      ) : null}
    </section>
  )
}
