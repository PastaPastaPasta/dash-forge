'use client'

/**
 * The read-only note at the top of a repo's Settings for anyone who can't change them (QW3-055):
 * settings are a maintainer's. A viewer whose session is locked is told to unlock, not to sign
 * in as a maintainer (QW4-035: a locked owner read "Sign in as one of its maintainers").
 */

import { Lock, Users } from 'lucide-react'

import type { Role } from '@/lib/rules/v2'
import { ROLE_NOUN } from '@/lib/rules/roles'
import { useAuth } from '@/contexts/auth-context'
import { useUiStore } from '@/hooks/use-ui-store'
import { Button } from '@/components/ui/button'

/** Who is looking: signed in (with their role here, null for none), locked, or signed out. */
export type SettingsViewer =
  | { readonly kind: 'signedIn'; readonly role: Role | null }
  | { readonly kind: 'locked'; readonly owner: boolean }
  | { readonly kind: 'signedOut' }

/** What a signed-in member of the organization that owns the repo reads instead: their changes are requests. */
export const ORG_REQUESTS_TEXT = 'Changes you make here become requests the organization signs.'

/** A signed-in member of the owning organization (`org`) who isn't a maintainer asks for changes rather than reading them. */
const asksOrg = (viewer: SettingsViewer, org: boolean): boolean => org && viewer.kind === 'signedIn' && viewer.role !== 'maintainer'

/** The note's text, or null for a maintainer (who can change them). */
export function settingsReadOnlyText(viewer: SettingsViewer, org = false): string | null {
  if (asksOrg(viewer, org)) return ORG_REQUESTS_TEXT
  switch (viewer.kind) {
    case 'locked':
      return viewer.owner
        ? 'Your session is locked, so these settings are read-only for now. Unlock to change them.'
        : "Your session is locked, so you're viewing this repo's settings read-only. Unlock to change them if you're one of its maintainers."
    case 'signedOut':
      return "You're viewing this repo's settings read-only. Sign in as one of its maintainers to change them."
    case 'signedIn':
      switch (viewer.role) {
        case 'maintainer':
          return null
        case 'writer':
          return "You're a writer here: only maintainers can change the repo's settings. Where your own browser stores what you push (Storage) is yours to set."
        case 'triage':
        case 'reader':
        case 'bot':
          return `You're ${ROLE_NOUN[viewer.role]} here: only maintainers can change the repo's settings.`
        case null:
          return "You're viewing this repo's settings read-only: only its maintainers can change them."
      }
  }
}

/** `org`: the viewer may be a member of the organization that owns the repo, on a pane that takes its requests. */
export function SettingsReadOnly({ ownerId, role, org = false }: { ownerId: string; role: Role | null; org?: boolean }): JSX.Element | null {
  const { identity, locked, lockedIdentity, resuming } = useAuth()
  const openLogin = useUiStore((s) => s.openLogin)
  // A session still resuming is neither signed out nor locked yet: no Sign in to flash.
  if (resuming) return null
  const viewer: SettingsViewer =
    identity !== null ? { kind: 'signedIn', role } : locked ? { kind: 'locked', owner: lockedIdentity === ownerId } : { kind: 'signedOut' }
  const text = settingsReadOnlyText(viewer, org)
  if (text === null) return null
  if (asksOrg(viewer, org)) {
    return (
      <p role="note" className="flex items-center gap-2 text-dense text-anvil-700 dark:text-anvil-200" data-testid="settings-org-requests">
        <Users className="h-4 w-4 shrink-0 text-anvil-500 dark:text-anvil-400" aria-hidden />
        {text}
      </p>
    )
  }
  return (
    <div
      role="note"
      className="flex flex-wrap items-center gap-3 rounded-md border border-anvil-200 bg-anvil-50 px-3 py-2 text-dense text-anvil-700 dark:border-anvil-800 dark:bg-anvil-900 dark:text-anvil-200"
      data-testid="settings-read-only"
      data-viewer={viewer.kind}
    >
      <Lock className="h-4 w-4 shrink-0 text-anvil-500 dark:text-anvil-400" aria-hidden />
      <p className="min-w-0 flex-1">{text}</p>
      {viewer.kind !== 'signedIn' ? (
        <Button size="sm" variant="outline" onClick={() => openLogin()} data-testid="settings-read-only-sign-in">
          {viewer.kind === 'locked' ? 'Unlock' : 'Sign in'}
        </Button>
      ) : null}
    </div>
  )
}
