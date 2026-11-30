'use client'

/**
 * The new-key alert (TS-07): a key was added to the signed-in identity since this device last
 * looked, and this device did not add it. Whoever holds the master key or the recovery phrase
 * can add keys, so a key nobody here expected is the first sign of a leak. "It was me" stops the
 * alert for these keys; Review opens Devices & keys, where any of them can be disabled.
 *
 * When every new key is a Forge key with a spending limit (what `dg auth login` and a browser
 * sign-in add), it is a calm notice rather than an alarm: such a key can only spend its budget
 * on Forge, and the person who just signed dg in sees their own key. It still names the key and
 * offers Review. A master key, or any key without those limits, keeps the alarm.
 */

import Link from 'next/link'
import { KeyRound, ShieldAlert } from 'lucide-react'
import { useAuth } from '@/contexts/auth-context'
import { Button, buttonClass } from '@/components/ui/button'
import { keyKind, type WatchedKey } from '@/lib/auth/key-watch'

export function NewKeyAlert(): JSX.Element | null {
  const { newKeys, controller } = useAuth()
  if (newKeys.length === 0) return null
  if (newKeys.every((k) => k.limited === true)) return <LimitedKeyNotice keys={newKeys} onSeen={() => controller.acknowledgeNewKeys()} />
  const one = newKeys.length === 1
  const list = newKeys.map((k) => `#${k.keyId} (${keyKind(k)})`).join(', ')
  const master = newKeys.some((k) => k.level === 0)
  return (
    <div role="alert" data-testid="new-key-alert" className="border-b border-danger/40 bg-danger/10">
      <div className="mx-auto flex max-w-[1280px] flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 text-dense sm:px-6">
        <ShieldAlert className="h-4 w-4 shrink-0 text-danger-700 dark:text-danger-400" aria-hidden />
        <p className="min-w-0 flex-1 text-anvil-800 dark:text-anvil-100">
          {one ? 'A key was' : `${newKeys.length} keys were`} added to your identity since this device last checked: {list}.{' '}
          {master
            ? 'A new master key means someone else may control your identity.'
            : `If you didn't add ${one ? 'it' : 'them'} yourself, with dg or in another browser, disable ${one ? 'it' : 'them'} now.`}
        </p>
        <div className="flex items-center gap-1">
          <Link href="/settings/keys/#disable" className={buttonClass({ size: 'sm', variant: 'danger' })} data-testid="new-key-review">
            Review keys
          </Link>
          <Button size="sm" variant="ghost" onClick={() => controller.acknowledgeNewKeys()} data-testid="new-key-mine">
            It was me
          </Button>
        </div>
      </div>
    </div>
  )
}

function LimitedKeyNotice({ keys, onSeen }: { keys: readonly WatchedKey[]; onSeen: () => void }): JSX.Element {
  const one = keys.length === 1
  const list = keys.map((k) => `#${k.keyId}`).join(', ')
  return (
    <div role="status" data-testid="new-key-notice" className="border-b border-anvil-200 bg-anvil-50 dark:border-anvil-800 dark:bg-anvil-900">
      <div className="mx-auto flex max-w-[1280px] flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 text-dense sm:px-6">
        <KeyRound className="h-4 w-4 shrink-0 text-anvil-500 dark:text-anvil-400" aria-hidden />
        <p className="min-w-0 flex-1 text-anvil-700 dark:text-anvil-200">
          {one ? `Forge key ${list} was` : `Forge keys ${list} were`} added to your identity, with a spending limit: signing in with dg or another browser adds one. Not you?
        </p>
        <div className="flex items-center gap-1">
          <Link href="/settings/keys/#disable" className={buttonClass({ size: 'sm', variant: 'outline' })} data-testid="new-key-review">
            Review keys
          </Link>
          <Button size="sm" variant="ghost" onClick={onSeen} data-testid="new-key-mine">
            Got it
          </Button>
        </div>
      </div>
    </div>
  )
}
