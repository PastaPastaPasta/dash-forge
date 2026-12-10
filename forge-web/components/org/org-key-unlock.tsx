'use client'

import { UnlockMore } from '@/components/auth/unlock-more'
import type { OrgKey, OrgKeyState } from '@/hooks/use-org-key'
import { lockGeneration, NotAMemberError, unlockPhrase, type OrgRecord, type Unlocked } from '@/lib/org/store'
import { PhraseField, type PhraseState } from './phrase-field'

/**
 * How this tab opens the member key of an organization made in Forge: from the synced `org` slot,
 * after an unlock (a reloaded tab holds the signing key only), once the slot is read, or by phrase.
 */
export type OrgKeyStep = 'synced' | 'locked' | 'checking' | 'phrase'

export function orgKeyStep(forgeRoom: boolean, state: OrgKeyState, unlockScope: 'full' | 'signing' | null): OrgKeyStep {
  if (!forgeRoom) return 'phrase'
  if (state === 'ready') return 'synced'
  if (state === 'checking') return 'checking'
  return state === 'no-sync' && unlockScope === 'signing' ? 'locked' : 'phrase'
}

/** The member key for `record` from the synced settings, or null when they don't hold it. */
export async function syncedMemberKey(orgKey: OrgKey, record: OrgRecord): Promise<Unlocked | null> {
  const gen = lockGeneration()
  const held = await orgKey.existing()
  if (held === null || gen !== lockGeneration()) return null
  try {
    return unlockPhrase(held, '', [record.authPub])
  } catch (e) {
    if (e instanceof NotAMemberError) return null
    throw e
  }
}

export const noSyncedKeyText = (label: string): string => `Your synced settings don't hold your key for ${label}. Enter its recovery phrase.`

/** A locked tab can't tell sync that is off from sync that is locked: Unlock first, the phrase one step away. */
export function LockedTabUnlock({
  title,
  testId,
  phraseTestId,
  phrase,
  onPhrase,
}: {
  title: string
  testId: string
  phraseTestId: string
  phrase: PhraseState
  onPhrase: (v: PhraseState) => void
}): JSX.Element {
  return (
    <div className="space-y-2">
      <UnlockMore title={title} testId={testId} forgot={false} />
      <details className="text-dense" data-testid={phraseTestId}>
        <summary className="cursor-pointer text-anvil-600 dark:text-anvil-300">Use the organization key instead</summary>
        <div className="mt-2">
          <PhraseField value={phrase} onChange={onPhrase} />
        </div>
      </details>
    </div>
  )
}
