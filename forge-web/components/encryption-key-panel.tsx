'use client'

/**
 * Settings → Members-only and private content (`docs/security/private-repos.md` §5.2,
 * `ux-dx-spec.md` §2.3): keep this identity's ENCRYPTION key in the browser vault, beside the
 * limited key and protected the same way (passkey PRF or passphrase), dropped on lock.
 *
 * Four ways in, each checked against the identity before anything is stored: the recovery phrase
 * (derives the identity's existing encryption key, free: QW3-032, an identity created in this
 * browser has no file and was offered only a paid "Register"), an identity file (its encryption
 * key, or one derived from its recovery phrase), a pasted private key, or, for an identity with
 * no encryption key yet, registering one from the recovery phrase (one master-key signature).
 * The key never reaches React state: file text, words and pasted keys are held in refs and
 * dropped after use.
 */

import { Ticked } from '@/components/ui/ticked'
import Link from 'next/link'
import { PhraseAdvanced, phraseIsAdvanced } from '@/components/auth/phrase-advanced'
import { useEffect, useRef, useState } from 'react'
import { KeyRound, Trash2 } from 'lucide-react'
import { FiatNote } from '@/components/ui/fiat-note'
import { BuildIntegrityNotice } from '@/components/build-integrity-notice'
import { useAuth } from '@/contexts/auth-context'
import { useSdk } from '@/hooks/use-sdk'
import { toast } from '@/hooks/use-toasts'
import { useUiStore } from '@/hooks/use-ui-store'
import { NETWORKS } from '@/lib/constants'
import { writesPausedReason } from '@/lib/devnet-notice'
import { CREDITS_PER_DASH, previewCredits } from '@/lib/sdk/cost'
import { affordability } from '@/lib/view/funds'
import {
  ENCRYPTION_KEY_BLAST_RADIUS,
  adoptEncryptionKey,
  fetchIdentityKeys,
  encryptionMaterialFromFile,
  importEncryptionKey,
  parseEncryptionKeyInput,
  registerEncryptionKey,
  usableEncryptionKey,
  wipeMaterial,
} from '@/lib/auth/encryption-key'
import { onEncryptionKeyChange, removeEncryptionKey, storedEncryptionKeyIds } from '@/lib/auth/vault'
import { errorMessage } from '@/lib/utils'
import { otherIdentityFileMessage } from '@/lib/auth/controller'
import { PRIVATE_REPOS_ANCHOR, syncSettingsHref } from '@/lib/settings-links'
import { Button } from '@/components/ui/button'
import { UnlockMore } from '@/components/auth/unlock-more'
import { Field, Input, Textarea } from '@/components/ui/input'
import { useConfirmAction } from '@/components/ui/confirm-action'
import { onTabListKeyDown } from '@/components/ui/tablist'
import { PhraseWarning } from '@/components/auth/phrase-warning'

type Mode = 'phrase' | 'file' | 'paste' | 'register'

/** "Encryption key 6 is" / "Encryption keys 6 and 7 are" / "Encryption keys 4, 6 and 7 are". */
function heldKeys(ids: readonly number[]): string {
  const sorted = [...ids].sort((a, b) => a - b)
  if (sorted.length === 1) return `Encryption key ${sorted[0]} is`
  return `Encryption keys ${sorted.slice(0, -1).join(', ')} and ${sorted[sorted.length - 1]} are`
}

/** An identity update adding one key (measured like the limited-key registration). */
const REGISTER_DASH = 0.0005
const REGISTER_COST = `~${REGISTER_DASH} DASH`
const REGISTER_CREDITS = Math.round(REGISTER_DASH * CREDITS_PER_DASH)

/** Where a private action asks for the key (New repo → Private, a private repo's page): `title` heads its unlock or protect prompt. */
type InlineSetup = { readonly title: string; readonly testId: string; readonly unlockTestId: string }

/**
 * `inline`: the same setup in place, instead of a detour to Settings: a browser-only key gets the
 * shared protect prompt, a resumed tab the unlock, then the ways to add the key.
 */
export function EncryptionKeyPanel({ inline }: { inline?: InlineSetup } = {}): JSX.Element | null {
  const { identity, storage, controller, unlockScope, balance, funds } = useAuth()
  const { sdk, ready, network } = useSdk()
  const openTopUp = useUiStore((s) => s.openTopUp)
  const paused = writesPausedReason()
  const registerDisabledReason = paused ?? (funds?.level === 'empty' && (funds.reason ?? 'balance') === 'balance' ? 'Top up your balance before registering a key.' : null)
  const core = NETWORKS[network].v2?.core ?? null
  const user = NETWORKS[network].v2?.user
  /** The key ids this browser holds for the identity (null: none; undefined: not read yet). */
  const [keyIds, setKeyIds] = useState<readonly number[] | null | undefined>(undefined)
  const [mode, setMode] = useState<Mode>('phrase')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  // Secrets: refs only, dropped after use and on unmount.
  const pasted = useRef<HTMLInputElement>(null)
  const phrase = useRef<HTMLTextAreaElement>(null)
  const [confirm, confirmDialog] = useConfirmAction()

  useEffect(() => {
    if (identity === null) return
    let live = true
    const read = (): void => {
      storedEncryptionKeyIds(network, identity).then(
        (k) => live && setKeyIds(k.length > 0 ? k : null),
        () => live && setKeyIds(null),
      )
    }
    read()
    const off = onEncryptionKeyChange(read)
    return () => {
      live = false
      off()
    }
  }, [identity, network])

  // Opened from a "Settings → Members-only and private content" link (`#private-repos`): the card renders once the
  // session is known, after the browser's own jump to the fragment found nothing, so scroll here.
  const sectionRef = useRef<HTMLElement>(null)
  const shown = identity !== null && core !== null
  useEffect(() => {
    if (shown && window.location.hash === `#${PRIVATE_REPOS_ANCHOR}`) sectionRef.current?.scrollIntoView({ block: 'start' })
  }, [shown])

  if (identity === null || core === null) return null

  const run = async (work: () => Promise<number | null>): Promise<void> => {
    if (!ready || sdk === null) {
      setError('Still connecting to Platform; try again in a moment.')
      return
    }
    setBusy(true)
    setError(null)
    setNote(null)
    try {
      const id = await work()
      if (id === null) {
        setError('This identity has no encryption key that opens with that. Register one (Register a new key), or run `dg auth keys add --encryption`.')
      } else {
        if (phrase.current) phrase.current.value = ''
        setNote(`Members-only and private content can be read and written here: encryption key ${id} is stored in this browser.`)
        // A new encryption key: this device's passkeys that held the old one are encrypted again
        // (no prompt, no spend when there are none). A failure only leaves them at "Needs update".
        void controller.resealPlatformPasskeys().catch(() => undefined)
      }
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
      if (pasted.current) pasted.current.value = ''
    }
  }

  const fromFile = (file: File): void => {
    void run(async () => {
      const material = encryptionMaterialFromFile(await file.text())
      try {
        if (material.identityId !== identity) throw new Error(otherIdentityFileMessage(material.identityId, identity, file.name))
        return await importEncryptionKey(sdk!, network, identity, core, material, user)
      } finally {
        wipeMaterial(material)
      }
    })
  }

  // The identity's existing encryption key, derived from its words: nothing is signed or paid.
  // Words that open none of its keys are named as such, not as a missing key to register.
  const fromPhrase = (): void => {
    const mnemonic = phrase.current?.value ?? ''
    void run(async () => {
      const id = await importEncryptionKey(sdk!, network, identity, core, { mnemonic }, user)
      if (id !== null) return id
      const existing = usableEncryptionKey((await fetchIdentityKeys(sdk!, identity)) ?? [], core, user)
      if (existing !== null) {
        throw new Error(`This recovery phrase doesn't open this identity's encryption key (key ${existing.keyId}). Check the phrase, or use your identity file.`)
      }
      return null
    })
  }

  const fromPaste = (): void => {
    const value = pasted.current?.value ?? ''
    void run(() => adoptEncryptionKey(sdk!, network, identity, core, parseEncryptionKeyInput(value), user))
  }

  const register = async (): Promise<void> => {
    // Signed by the recovery phrase (master key), not this browser's spend-capped limited key:
    // check only the global pause state and the identity's own balance.
    const pausedNow = writesPausedReason()
    if (pausedNow !== null) {
      toast({ title: 'Writing is paused', detail: pausedNow })
      return
    }
    if (balance !== null) {
      const a = affordability(previewCredits(REGISTER_CREDITS), BigInt(balance))
      if (!a.ok) {
        openTopUp({ blocker: 'balance', shortfall: a.shortfall, need: a.need })
        return
      }
    }
    const ok = await confirm({
      title: 'Register a new encryption key?',
      body: <>This adds an encryption key to your identity ({REGISTER_COST}<FiatNote dash={REGISTER_DASH} />): your recovery phrase signs one identity update and is not stored. If your identity already has an encryption key, it is added here instead and nothing is registered.</>,
      confirmLabel: 'Register key',
      tone: 'primary',
    })
    if (!ok) return
    // Read after the confirm: the field keeps its value while the dialog is open.
    const mnemonic = phrase.current?.value ?? ''
    void run(async () => {
      // A paid IdentityUpdate: recorded in the spend ledger like the other key updates.
      let keyId = 0
      await controller.chargedUpdate(identity, 'key:encryption', async () => {
        const r = await registerEncryptionKey(sdk!, network, identity, core, { mnemonic }, user)
        keyId = r.keyId
        return r.registered
      })
      // Added here: the new-key alert does not name it on the next sign-in.
      controller.noteOwnKey(identity, keyId)
      return keyId
    })
  }

  const body = (
    <>
      {inline && unlockScope === 'signing' ? null : <p className="text-[12px] text-anvil-600 dark:text-anvil-300">{ENCRYPTION_KEY_BLAST_RADIUS}</p>}
      <BuildIntegrityNotice className="mt-2" />
      {unlockScope === 'signing' ? (
        <div className={inline ? undefined : 'mt-3'}>
          <UnlockMore title={inline?.title ?? 'Unlock this tab to manage your encryption key'} testId={inline?.unlockTestId ?? 'encryption-unlock'} />
        </div>
      ) : inline ? null : keyIds !== null && keyIds !== undefined ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <span className="text-dense" data-testid="encryption-key-stored">
            {storage === 'session'
              ? `${heldKeys(keyIds)} held for this tab only; ${keyIds.length === 1 ? 'it is' : 'they are'} forgotten on reload or lock.`
              : `${heldKeys(keyIds)} stored in this browser and unlocked now: members-only and private content of repos you're a member of opens here. It locks again with this browser's key (Lock, or after 12 hours).`}
          </span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              void confirm({
                title: 'Remove the encryption key from this browser?',
                body: 'Members-only and private content stops opening here until you add it again (from your identity file, the key itself or your recovery phrase). The key stays on your identity.',
                confirmLabel: 'Remove key',
              }).then((ok) => {
                if (ok) removeEncryptionKey(network, identity).catch((e: unknown) => setError(errorMessage(e)))
              })
            }}
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden /> Remove from this browser
          </Button>
        </div>
      ) : null}
      {/* Another key can always be added: one held here never blocks a newer one (DESIGN D27). */}
      {unlockScope !== 'signing' && keyIds !== undefined ? (
        <div className="mt-3 space-y-3">
          {phraseIsAdvanced() && keyIds === null ? (
            <p className="text-[12px] text-anvil-600 dark:text-anvil-300" data-testid="encryption-phrase-only">
              If your wallet shares an encryption key at sign-in, protect this browser with a passkey or passphrase to keep it. If your sync key moved, add it in{' '}
              <Link href={syncSettingsHref()} className="text-forge-700 underline dark:text-forge-400">Settings → Sync</Link>. For a separate encryption key, use Advanced below.
            </p>
          ) : null}
          <PhraseAdvanced label={keyIds === null ? 'Advanced: add your encryption key (recovery phrase, identity file or key)' : 'Advanced: add another encryption key'} testId="encryption-advanced" onToggle={(open) => { if (!open && phrase.current) phrase.current.value = '' }}>
          <p className="text-dense font-medium">{keyIds === null ? 'Read and write members-only and private content' : 'Add another encryption key'}</p>
          <div role="tablist" aria-label="Encryption key method" className="inline-flex flex-wrap rounded-md border border-anvil-200 p-0.5 dark:border-anvil-750" onKeyDown={onTabListKeyDown}>
            {(
              [
                ['phrase', 'Recovery phrase'],
                ['file', 'Identity file'],
                ['paste', 'Paste key'],
                ['register', 'Register a new key'],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                role="tab"
                aria-selected={mode === m}
                tabIndex={mode === m ? 0 : -1}
                type="button"
                onClick={() => setMode(m)}
                className={'rounded px-3 py-1.5 text-dense font-medium coarse:min-h-11 ' + (mode === m ? 'bg-forge-500/15 text-forge-800 dark:text-forge-400' : 'text-anvil-500 dark:text-anvil-400')}
              >
                {label}
              </button>
            ))}
          </div>
          {mode === 'phrase' ? (
            <div className="space-y-2">
              <PhraseWarning />
              <Field
                label="Recovery phrase (12 or 24 words)"
                htmlFor="enc-phrase"
                hint="Derives your identity's encryption key, checks it against the identity, and stores it here. Nothing is signed or paid; the words are not stored."
              >
                <Textarea id="enc-phrase" ref={phrase} className="min-h-[64px] font-mono" spellCheck={false} autoComplete="off" />
              </Field>
              <Button variant="primary" loading={busy} onClick={fromPhrase}>
                Use my encryption key
              </Button>
            </div>
          ) : null}
          {mode === 'file' ? (
            <Field label="Identity file" htmlFor="enc-file" hint="Its encryption key (or one derived from its recovery phrase) is checked against your identity, then stored.">
              <input
                id="enc-file"
                type="file"
                accept="application/json,.json,.txt"
                disabled={busy}
                className="max-w-full text-dense coarse:min-h-11"
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  if (f) fromFile(f)
                  e.target.value = ''
                }}
              />
            </Field>
          ) : null}
          {mode === 'paste' ? (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <div className="flex-1">
                <Field label="Encryption private key (WIF or hex)" htmlFor="enc-paste">
                  <Input id="enc-paste" ref={pasted} type="password" autoComplete="off" spellCheck={false} className="font-mono" />
                </Field>
              </div>
              <Button variant="primary" loading={busy} onClick={fromPaste}>
                Store key
              </Button>
            </div>
          ) : null}
          {mode === 'register' ? (
            <div className="space-y-2">
              <p className="text-[12px] text-anvil-600 dark:text-anvil-300">
                Only for an identity with no encryption key yet. If yours has one, use Recovery phrase above: it is free.
              </p>
              <PhraseWarning />
              <Field
                label="Recovery phrase (12 or 24 words)"
                htmlFor="enc-phrase"
                hint={<>Derives the new key and your master key, which signs one identity update ({REGISTER_COST}<FiatNote dash={REGISTER_DASH} />, one master-key signature). Neither is stored. An existing encryption key is used instead, at no cost.</>}
              >
                <Textarea id="enc-phrase" ref={phrase} className="min-h-[64px] font-mono" spellCheck={false} autoComplete="off" />
              </Field>
              <Button variant="primary" loading={busy} disabled={registerDisabledReason !== null} title={registerDisabledReason ?? undefined} onClick={() => void register()}>
                Register and store
              </Button>
            </div>
          ) : null}
          </PhraseAdvanced>
        </div>
      ) : null}
      {note ? <p className="mt-2 text-[12px] text-verify-700 dark:text-verify-400">{note}</p> : null}
      {error ? (
        <p role="alert" className="mt-2 text-[12px] text-danger-700 dark:text-danger-400 break-words">
          <Ticked text={error} />
        </p>
      ) : null}
      {confirmDialog}
    </>
  )
  if (inline) {
    return (
      <div data-testid={inline.testId} className="space-y-2">
        {body}
      </div>
    )
  }
  return (
    <section
      ref={sectionRef}
      id={PRIVATE_REPOS_ANCHOR}
      aria-labelledby="enc-key-title"
      className="scroll-mt-20 rounded-lg border border-anvil-200 p-4 dark:border-anvil-800"
      data-testid="encryption-key-panel"
    >
      <h2 id="enc-key-title" className="mb-2 flex items-center gap-2 text-dense font-medium text-anvil-500 dark:text-anvil-400">
        <KeyRound className="h-3.5 w-3.5" aria-hidden /> Members-only and private content
      </h2>
      {body}
    </section>
  )
}
