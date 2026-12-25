'use client'

/** Settings → Notifications → "In this browser": what the local inbox watches (`/notifications`). */

import Link from 'next/link'
import { SignInButton } from '@/components/sign-in-button'
import { buttonClass } from '@/components/ui/button'
import { useAuth } from '@/contexts/auth-context'
import { useInboxActions, useInboxStore } from '@/hooks/use-inbox'
import { NOTIFY_URL } from '@/lib/notify/config'
import { inboxReachNote, type InboxPrefs as Prefs } from '@/lib/view/inbox'

const CHOICES: readonly { readonly key: keyof Prefs; readonly label: string }[] = [
  { key: 'stars', label: 'Also watch repos I starred' },
  { key: 'pushes', label: 'Tell me about pushes to repos I watch' },
]

export function InboxPrefs(): JSX.Element {
  const { identity } = useAuth()
  const { prefs } = useInboxStore()
  const { setPrefs } = useInboxActions()
  return (
    <div className="space-y-3">
      {identity === null ? (
        <SignInButton />
      ) : (
        <>
          <p className="text-dense text-anvil-600 dark:text-anvil-300">You hear about your repos, repos you watch, and issues and pull requests you take part in.</p>
          <fieldset disabled={prefs === null} className="space-y-1">
            <legend className="sr-only">What this browser watches</legend>
            {CHOICES.map(({ key, label }) => (
              <label key={key} className="flex items-center gap-2 text-dense coarse:min-h-11">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-forge-700"
                  checked={prefs?.[key] ?? false}
                  onChange={(e) => {
                    if (prefs !== null) void setPrefs({ ...prefs, [key]: e.target.checked })
                  }}
                />
                {label}
              </label>
            ))}
          </fieldset>
          <Link href="/notifications/" className={buttonClass({ variant: 'outline', size: 'sm' })}>
            Open inbox
          </Link>
        </>
      )}
      <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="inbox-reach-note">
        {inboxReachNote(NOTIFY_URL !== null)}
      </p>
    </div>
  )
}
