'use client'

/**
 * How this browser's limited key is protected at rest (`ux-dx-spec.md` §2.3): by default this
 * browser alone (`device`: the key is spend-capped and expires on chain), or a passkey (PRF), a
 * passphrase (Argon2id), or both, when the user adds them. Produces the {@link Protection} the
 * vault seals with. A passkey is enrolled on demand, so the ceremony runs only when asked for.
 */

import { Ticked } from '@/components/ui/ticked'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Fingerprint } from 'lucide-react'
import { enrollPasskey, MIN_PASSPHRASE, passkeyUserName, passkeysAvailable, type Protection } from '@/lib/auth'
import { Button } from '@/components/ui/button'
import { Field, Input } from '@/components/ui/input'
import { cn, errorMessage } from '@/lib/utils'
import { clockSkewErrorCopy } from '@/lib/sdk/clock-skew'

export const PROTECT_KEY_TITLE = "Protect this browser's key"

/** Why a browser-only key needs a passkey or password: the same words wherever it is asked for. */
export const PROTECT_KEY_WHY = 'Private repos, storage settings and wallet sign-ins need a passkey or passphrase on this key.'

/** At sign-in, where it may wait: public repos work without it, and it is asked for when first needed. */
export const PROTECT_KEY_LATER = `${PROTECT_KEY_WHY} Public repos work without it; you'll be asked when it's needed.`

/**
 * `preferPasskey`: the key has no budget or expiry, so it is never kept by this browser alone: a
 * passkey is the default choice, and a passphrase is still accepted (not every authenticator
 * supports PRF, and that is only known after trying).
 * `passwordOnly`: only the passphrase fields (the caller offers the passkey itself).
 * `allowDevice`: false where the key must not be kept by this browser alone (a renewal of a key
 * that had a passkey or passphrase, or protecting a browser-only key): nothing chosen is a problem.
 * `onSubmit`: what Enter in a passphrase field does (QW3-027: the sheet's button sits outside
 * this form, and a form of two password fields with no submit button ignores Enter).
 * `passkeyName`: what a passkey made here is saved under ({@link passkeyUserName}).
 */
export function useProtection(
  opts: { readonly preferPasskey?: boolean; readonly onSubmit?: () => void; readonly passwordOnly?: boolean; readonly allowDevice?: boolean; readonly passkeyName?: string } = {},
): {
  readonly fields: JSX.Element
  /** The protection, or null with `problem` set when not ready. */
  readonly protection: Protection | null
  readonly problem: string | null
} {
  const [passphrase, setPassphrase] = useState('')
  const [confirm, setConfirm] = useState('')
  // The passkey's PRF output is key material: a ref (not React state), zeroed on unmount.
  const passkeyRef = useRef<Protection['passkey'] | null>(null)
  const [hasPasskey, setHasPasskey] = useState(false)
  useEffect(
    () => () => {
      passkeyRef.current?.output.fill(0)
      passkeyRef.current = null
    },
    [],
  )
  const passkey = hasPasskey ? passkeyRef.current : null
  const [enrolling, setEnrolling] = useState(false)
  const [passkeyError, setPasskeyError] = useState<string | null>(null)
  const canPasskey = passkeysAvailable() && opts.passwordOnly !== true
  const unlimited = opts.preferPasskey === true || opts.allowDevice === false
  const preferPasskey = opts.preferPasskey === true && canPasskey

  const enroll = async (): Promise<void> => {
    setEnrolling(true)
    setPasskeyError(null)
    try {
      const p = await enrollPasskey(opts.passkeyName ?? passkeyUserName(null))
      if (p === null) setPasskeyError("This passkey can't protect keys here (no PRF support). Use a passphrase.")
      else {
        passkeyRef.current = p
        setHasPasskey(true)
      }
    } catch (e) {
      setPasskeyError(`${errorMessage(e, 'Passkey setup was cancelled')} — use a passphrase below instead.`)
    } finally {
      setEnrolling(false)
    }
  }

  const passphraseSet = passphrase.length > 0
  let problem: string | null = null
  if (passphraseSet && passphrase.length < MIN_PASSPHRASE) problem = `Use at least ${MIN_PASSPHRASE} characters.`
  else if (passphraseSet && passphrase !== confirm) problem = 'The passphrases do not match.'
  else if (!passphraseSet && !passkey && unlimited) problem = opts.preferPasskey ? 'This key has no spending limit: add a passkey or a passphrase.' : 'Add a passkey or a passphrase.'

  const chosen = passphraseSet || passkey !== null
  const protection: Protection | null =
    problem !== null ? null : chosen ? { ...(passphraseSet ? { passphrase } : {}), ...(passkey ? { passkey } : {}) } : { device: true }

  let passkeyVariant: 'subtle' | 'primary' | 'outline' = 'outline'
  if (passkey) passkeyVariant = 'subtle'
  else if (unlimited && canPasskey) passkeyVariant = 'primary'

  // Passphrases are uncontrolled inputs (never mirrored into a `value` attribute), inside a
  // form so the browser does not log the fields as "not contained in a form". A caller may
  // render `fields` in more than one place: a freshly mounted form has empty inputs, so the
  // state starts empty with it (never a passphrase the screen does not show).
  const onFormMount = useCallback((form: HTMLFormElement | null) => {
    if (form === null) return
    setPassphrase('')
    setConfirm('')
  }, [])
  const submitRef = useRef(opts.onSubmit)
  submitRef.current = opts.onSubmit
  const passwordFields = (
    <div className="space-y-3 pt-2">
      <Field label={passkey ? 'Passphrase (optional backup)' : 'Passphrase'} htmlFor="vault-passphrase" hint="Never leaves this device.">
        <Input
          id="vault-passphrase"
          type="password"
          autoComplete="new-password"
          onChange={(e) => {
            setPassphrase(e.target.value)
            // The repeat field unmounts (and empties) with the passphrase: so does its state.
            if (e.target.value === '') setConfirm('')
          }}
        />
      </Field>
      {passphraseSet ? (
        <Field label="Repeat passphrase" htmlFor="vault-passphrase-2">
          <Input id="vault-passphrase-2" type="password" autoComplete="new-password" onChange={(e) => setConfirm(e.target.value)} />
        </Field>
      ) : null}
    </div>
  )
  const fields = (
    <form
      ref={onFormMount}
      className={opts.passwordOnly ? 'space-y-3' : 'space-y-3 rounded-md border border-anvil-200 p-3 dark:border-anvil-800'}
      onSubmit={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        // Enter in a passphrase field submits the sheet (an IME composing a character is not done).
        if (e.key !== 'Enter' || e.nativeEvent.isComposing || !(e.target instanceof HTMLInputElement) || e.target.type !== 'password') return
        e.preventDefault()
        submitRef.current?.()
      }}
    >
      {opts.passwordOnly ? null : <p className="text-dense font-medium">{PROTECT_KEY_TITLE}</p>}
      {opts.passwordOnly || unlimited ? null : (
        <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="protect-why">
          {PROTECT_KEY_LATER}
        </p>
      )}
      {preferPasskey && !passkey ? (
        <p className="text-[12px] text-caution-700 dark:text-caution-400" data-testid="prefer-passkey">
          This key has no spending limit: use a passkey.
        </p>
      ) : null}
      {canPasskey ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant={passkeyVariant} size="sm" onClick={enroll} loading={enrolling} disabled={passkey !== null}>
            <Fingerprint className="h-3.5 w-3.5" aria-hidden /> {passkey ? 'Passkey ready' : 'Protect with a passkey'}
          </Button>
          <span className="text-[12px] text-anvil-500 dark:text-anvil-400">Touch ID, Windows Hello or a security key</span>
        </div>
      ) : null}
      {passkeyError ? <p className="text-[12px] text-caution-700 dark:text-caution-400">{passkeyError}</p> : null}
      {opts.passwordOnly ? (
        passwordFields
      ) : (
        <details className="text-dense" data-testid="protect-password" open={unlimited && !canPasskey ? true : undefined}>
          <summary className="cursor-pointer text-[12px] text-anvil-600 dark:text-anvil-300 coarse:py-2">{canPasskey ? 'Use a passphrase instead' : 'Add a passphrase'}</summary>
          {passwordFields}
        </details>
      )}
    </form>
  )
  return { fields, protection, problem }
}

/** An error line in the sign-in sheet (alert role, wraps long SDK messages). */
export function ErrorBox({ error, className }: { error: string | null; className?: string }): JSX.Element | null {
  // A device clock off the network's fails every sign-in step with the SDK's raw timestamps:
  // say what to fix instead (QW2-018).
  const clock = error ? clockSkewErrorCopy(error) : null
  if (!error) return null
  return (
    <div role="alert" className={cn('mt-3 rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-dense text-danger-700 dark:text-danger-400 break-words', className)}>
      {clock ? (
        <>
          <span className="font-medium">{clock.title}.</span> {clock.body}
        </>
      ) : (
        <Ticked text={error} />
      )}
    </div>
  )
}

/**
 * Before a key is bound to the forge contract group: runs the on-chain group check and, when the
 * group holds Forge contracts this build does not know (a newer revision the deployer added),
 * lists them so the user sees everything the key will be able to sign for. A refusal is shown
 * too; registering repeats the check and fails with the same reason.
 */
export function GroupNotice({ check }: { check: () => Promise<{ notice: string | null }> }): JSX.Element | null {
  const [text, setText] = useState<{ kind: 'notice' | 'refusal'; body: string } | null>(null)
  const checkRef = useRef(check)
  useEffect(() => {
    let cancelled = false
    checkRef
      .current()
      .then((r) => !cancelled && setText(r.notice ? { kind: 'notice', body: r.notice } : null))
      .catch((e: unknown) => {
        const body = errorMessage(e)
        // Only a trust refusal belongs here; a network hiccup is reported when registering.
        if (!cancelled && body.startsWith('refusing to bind')) setText({ kind: 'refusal', body })
      })
    return () => {
      cancelled = true
    }
  }, [])
  if (!text) return null
  return (
    <div
      role={text.kind === 'refusal' ? 'alert' : 'note'}
      data-testid="group-notice"
      className={
        text.kind === 'refusal'
          ? 'rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger-700 dark:text-danger-400 break-words'
          : 'rounded-md border border-anvil-200 px-3 py-2 text-[12px] text-anvil-600 break-words dark:border-anvil-800 dark:text-anvil-300'
      }
    >
      {text.body}
    </div>
  )
}
