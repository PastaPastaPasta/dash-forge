'use client'

/**
 * The new-key alert (TS-07): a key was added to the signed-in identity since this device last
 * looked, and this device did not add it. Whoever holds the master key or the recovery phrase
 * can add keys, so a key nobody here expected is the first sign of a leak. "It was me" stops the
 * alert for these keys; Review opens Devices & keys, where any of them can be disabled.
 *
 * One exception reads calmer (`markExpected`): the signed-in identity copied a `dg auth login`
 * command on this device in the last 6 hours, and exactly one new key is shaped like a dg sign-in
 * key (`isForgeSignInKey`). That is almost surely their own dg: an attacker cannot see when the
 * copy happens. That key gets its own bar, asking "your dg sign-in?" and saying what the key can
 * do; Review stays first. Every other new key (a master key, a second sign-in-shaped key, no copy
 * here, a key other than the one first matched) stays in the alarm, shown alongside.
 *
 * A key shaped like a settings-sync key (`dg storage sync move-key`) stays an alarm: its shape is
 * no proof, and whoever holds the master key can add one. The alarm says how to prove it: adding
 * the sync key here with the recovery phrase shows whether it is a key only the owner's move could
 * have registered (`ownerAdded`: the newest rotation the phrase makes, 1 or above); then this
 * browser counts it as its own (`noteOwnKey`). Rotation 0 or an older rotation added back stays red.
 */

import Link from 'next/link'
import { KeyRound, ShieldAlert } from 'lucide-react'
import { useAuth } from '@/contexts/auth-context'
import { Button, buttonClass } from '@/components/ui/button'
import { keyKind, type WatchedKey } from '@/lib/auth/key-watch'
import { ADD_SYNC_KEY, syncSettingsHref } from '@/lib/settings-links'

export function NewKeyAlert(): JSX.Element | null {
  const { newKeys, controller } = useAuth()
  const expected = newKeys.find((k) => k.expected === true)
  const alarm = newKeys.filter((k) => k.expected !== true)
  if (expected === undefined && alarm.length === 0) return null
  return (
    <>
      {alarm.length > 0 ? <UnexpectedKeysAlert keys={alarm} onSeen={() => controller.acknowledgeNewKeys(alarm.map((k) => k.keyId))} /> : null}
      {expected !== undefined ? <ExpectedKeyNotice keyId={expected.keyId} onSeen={() => controller.acknowledgeNewKeys([expected.keyId])} /> : null}
    </>
  )
}

function UnexpectedKeysAlert({ keys, onSeen }: { keys: readonly WatchedKey[]; onSeen: () => void }): JSX.Element {
  const one = keys.length === 1
  const list = keys.map((k) => `#${k.keyId} (${keyKind(k)})`).join(', ')
  const master = keys.some((k) => k.level === 0)
  const sync = !master && keys.some((k) => k.sync === true)
  return (
    <div role="alert" data-testid="new-key-alert" className="border-b border-danger/40 bg-danger/10">
      <div className="mx-auto flex max-w-[1280px] flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 text-dense sm:px-6">
        <ShieldAlert className="h-4 w-4 shrink-0 text-danger-700 dark:text-danger-400" aria-hidden />
        <p className="min-w-0 flex-1 text-anvil-800 dark:text-anvil-100">
          {one ? 'A key was' : `${keys.length} keys were`} added to your identity since this device last checked: {list}.{' '}
          {master
            ? 'A new master key means someone else may control your identity.'
            : `If you didn't add ${one ? 'it' : 'them'} yourself, with dg or in another browser, disable ${one ? 'it' : 'them'} now.`}
          {sync ? (
            <>
              {' '}
              Moved settings sync with dg?{' '}
              <Link href={syncSettingsHref()} className="underline" data-testid="new-key-sync-add">
                {ADD_SYNC_KEY}
              </Link>{' '}
              with your recovery phrase: a key your move made then leaves this alert.
            </>
          ) : null}
        </p>
        <div className="flex items-center gap-1">
          <Link href="/settings/keys/#disable" className={buttonClass({ size: 'sm', variant: 'danger' })} data-testid="new-key-review">
            Review keys
          </Link>
          <Button size="sm" variant="ghost" onClick={onSeen} data-testid="new-key-mine">
            It was me
          </Button>
        </div>
      </div>
    </div>
  )
}

function ExpectedKeyNotice({ keyId, onSeen }: { keyId: number; onSeen: () => void }): JSX.Element {
  return (
    <div role="status" data-testid="new-key-notice" className="border-b border-anvil-200 bg-anvil-50 dark:border-anvil-800 dark:bg-anvil-900">
      <div className="mx-auto flex max-w-[1280px] flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 text-dense sm:px-6">
        <KeyRound className="h-4 w-4 shrink-0 text-anvil-500 dark:text-anvil-400" aria-hidden />
        <p className="min-w-0 flex-1 text-anvil-700 dark:text-anvil-200">
          Key #{keyId} was added to your identity: your <span className="font-mono">dg auth login</span>? It can act as you on Forge until it expires or is
          disabled. If you didn&apos;t just sign in with dg or in another browser, disable it.
        </p>
        <div className="flex items-center gap-1">
          <Link href="/settings/keys/#disable" className={buttonClass({ size: 'sm', variant: 'outline' })} data-testid="new-key-review">
            Review keys
          </Link>
          <Button size="sm" variant="ghost" onClick={onSeen} data-testid="new-key-mine">
            It was me
          </Button>
        </div>
      </div>
    </div>
  )
}
