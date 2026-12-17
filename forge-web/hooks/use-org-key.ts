'use client'

/**
 * The signed-in identity's member phrase (docs/design/organizations.md §12.2), kept in its synced
 * forge-user `org` slot: created the first time it is needed, read back, never typed. Without the
 * sync key in this browser the one next step is turning sync on.
 */

import { useEffect, useState } from 'react'

import { useAuth } from '@/contexts/auth-context'
import { useSdk } from '@/hooks/use-sdk'
import { heldSyncKeyId, onSyncKeyChange, withSyncKey } from '@/lib/auth/vault'
import { newMnemonic24 } from '@/lib/org/member-phrase'
import { ACTIVE_NETWORK, DEFAULT_NETWORK } from '@/lib/constants'
import { openPhrase } from '@/lib/org/grow-service'
import type { Unlocked } from '@/lib/org/store'
import { forgeUserPort } from '@/lib/user-sync/platform'
import { SyncKeyMovedError, assertCurrentSyncKey } from '@/lib/user-sync/service'
import { getOrCreatePhrase, orgSlotView, readOrgSlot, setOrgPointer, type OrgPointer, type OrgSlotContext } from '@/lib/user-sync/org-slot'

export type OrgKeyState = 'off' | 'checking' | 'no-sync' | 'ready'

export interface OrgKey {
  readonly state: OrgKeyState
  /** The member phrase, created and read back when there is none yet; refused when this browser's sync key moved (before anything is spent). */
  phrase(): Promise<string>
  /** The phrase when the slot already holds one (never creates it). */
  existing(): Promise<string | null>
  unlocked(): Promise<Unlocked>
  pointer(orgId: string, pointer: OrgPointer | null): Promise<void>
}

const NO_SYNC = 'Turn on settings sync first: Forge keeps your organization key with your synced settings.'
export const ORG_KEY_MOVED = 'Your synced settings moved to a new key. Open Settings → Sync to add the sync key or finish the move, then try again.'

export function useOrgKey(): OrgKey {
  const { identity, signer, unlockScope } = useAuth()
  const { sdk } = useSdk()
  const user = ACTIVE_NETWORK.v2?.user
  const [checked, setState] = useState<OrgKeyState>('checking')
  const [checkedScope, setCheckedScope] = useState(unlockScope)
  const [bump, setBump] = useState(0)
  // Right after an unlock, before the effect below looks again: "checking", not a flash of the missing key.
  const state = checked === 'no-sync' && checkedScope !== unlockScope ? 'checking' : checked

  useEffect(() => onSyncKeyChange(() => setBump((b) => b + 1)), [])
  // An unlock opens the sync key without a sync-key change event (`unlockScope` turns `full`): look again then.
  useEffect(() => {
    if (identity === null || user === undefined) {
      setState('off')
      return
    }
    let stale = false
    setCheckedScope(unlockScope)
    // A re-check of a missing key (just unlocked) is "checking", not a flash of "turn on sync".
    setState((s) => (s === 'no-sync' ? 'checking' : s))
    void heldSyncKeyId(DEFAULT_NETWORK, identity).then(
      (k) => !stale && setState(k === null ? 'no-sync' : 'ready'),
      () => !stale && setState('no-sync'),
    )
    return () => {
      stale = true
    }
  }, [identity, user, bump, unlockScope])

  const slot = async <T,>(use: (ctx: OrgSlotContext) => Promise<T>): Promise<T> => {
    if (identity === null || user === undefined || sdk === null) throw new Error('Sign in to Forge first.')
    const got = await withSyncKey(DEFAULT_NETWORK, identity, (keyId, E) => use({ port: forgeUserPort(sdk, user, signer), identityId: identity, keyId, E, networkKey: ACTIVE_NETWORK.key })).catch((e: unknown) => {
      throw e instanceof SyncKeyMovedError ? new Error(ORG_KEY_MOVED) : e
    })
    if (got === null) throw new Error(NO_SYNC)
    return got
  }
  const phrase = (): Promise<string> => slot((ctx) => getOrCreatePhrase(ctx, newMnemonic24))
  return {
    state,
    phrase: () =>
      slot(async (ctx) => {
        await assertCurrentSyncKey(ctx.port, ctx.identityId, ctx.keyId, ctx.E)
        return getOrCreatePhrase(ctx, newMnemonic24)
      }),
    existing: () => slot(async (ctx) => orgSlotView((await readOrgSlot(ctx)).doc).phrase),
    unlocked: async () => openPhrase(await phrase()),
    pointer: (orgId, p) => slot((ctx) => setOrgPointer(ctx, orgId, p)),
  }
}
