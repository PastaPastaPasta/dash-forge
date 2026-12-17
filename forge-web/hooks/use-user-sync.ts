'use client'

/**
 * Settings that follow the identity (docs/design/identity-synced-state.md §5): {@link UserSyncDriver}
 * runs once, app-wide, and syncs whenever the session holds the forge-user key: after an unlock or
 * a wallet sign-in, after a Settings save, and when the tab is shown or hidden again (at most once
 * a minute). {@link useUserSyncStatus} is the one line Settings → Storage shows.
 */

import { useEffect, useState, useSyncExternalStore } from 'react'

import { useAuth } from '@/contexts/auth-context'
import { useSdk } from '@/hooks/use-sdk'
import type { AuthController } from '@/lib/auth/controller'
import type { WriteAuth } from '@/lib/sdk/write'
import { heldSyncKeyId, onSyncKeyChange, onVaultLock, storageSyncId, withSyncKey } from '@/lib/auth/vault'
import { deviceShortId } from '@/lib/user-sync/device'
import { ACTIVE_NETWORK, DEFAULT_NETWORK } from '@/lib/constants'
import { namedAction, spendAction } from '@/lib/spend-toast'
import { loadStorageConfig, updateStorageConfig, type StorageConfig } from '@/lib/storage'
import { setActive } from '@/lib/user-sync/overlay'
import { forgeUserPort } from '@/lib/user-sync/platform'
import { syncedAt, syncUserSettings } from '@/lib/user-sync/service'
import { assertMoveFinished, moveUnfinished, pendingMove } from '@/lib/user-sync/unfinished-move'
import { dropSyncedStorage, onLocalSettingsChange, requestUserSync, syncSubject, setSyncSubject, settingsSyncOn, subscribeUserSync, userSyncStatus, type UserSyncStatus } from '@/lib/user-sync/session'

/** The least time between two syncs a tab switch starts. */
const VISIBILITY_SYNC_MS = 60_000

export function UserSyncDriver(): null {
  const { identity, storage, unlockScope, signer, controller } = useAuth()
  const { sdk } = useSdk()
  const user = ACTIVE_NETWORK.v2?.user
  const [changes, setChanges] = useState(0)

  useEffect(() => {
    setActive(ACTIVE_NETWORK.key, user !== undefined ? identity : null)
  }, [identity, user])

  useEffect(() => {
    const bump = (): void => setChanges((c) => c + 1)
    const offKey = onSyncKeyChange(bump)
    // A lock ends this tab's access to the synced settings: the decrypted config goes with it.
    const offLock = onVaultLock(dropSyncedStorage)
    const offLocal = onLocalSettingsChange(bump)
    let last = 0
    const onVisibility = (): void => {
      if (Date.now() - last < VISIBILITY_SYNC_MS) return
      last = Date.now()
      bump()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      offKey()
      offLock()
      offLocal()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  useEffect(() => {
    if (user === undefined || identity === null) {
      setSyncSubject(identity, { kind: 'off' })
      return
    }
    let stale = false
    void (async () => {
      const keyId = await heldSyncKeyId(DEFAULT_NETWORK, identity)
      if (stale) return
      const at = syncedAt(ACTIVE_NETWORK.key, identity)
      if (keyId === null || sdk === null || signer === null) {
        setSyncSubject(identity, { kind: 'local', syncedAt: at })
        // The identity syncs with a key this browser lacks (another sign-in, or a wallet that did not send it): the phrase adds it.
        // One with no sync key at all (made in the browser, or with `dg auth new`): the phrase registers its first.
        if (keyId === null && sdk !== null && unlockScope === 'full') {
          // A read that fails, or a node that doesn't show the identity yet, offers neither.
          const port = forgeUserPort(sdk, user, null)
          // A turn-on (or move) from here that registered the current key and stopped: finish it, not just add the key.
          if (await moveUnfinished(port, identity, null, pendingMove(ACTIVE_NETWORK.key, identity))) {
            if (!stale) setSyncSubject(identity, { kind: 'behind', syncedAt: at, turnOn: true })
            return
          }
          const keys = await port.identitySyncKeys(identity).catch(() => null)
          if (stale || keys === null) return
          const live = keys.keys.some((k) => !k.disabled)
          setSyncSubject(identity, live ? { kind: 'local', syncedAt: at, addKey: true } : { kind: 'local', syncedAt: at, firstKey: true })
        }
        return
      }
      setSyncSubject(identity, { kind: 'syncing', syncedAt: at })
      // The storage settings sync only where this tab can open them (a vault key, fully unlocked).
      const local =
        storage === 'vault' && unlockScope === 'full'
          ? {
              load: () => loadStorageConfig(DEFAULT_NETWORK, identity),
              update: (change: (c: StorageConfig) => StorageConfig | null) => updateStorageConfig(DEFAULT_NETWORK, identity, change),
              syncId: async () => (await storageSyncId(DEFAULT_NETWORK, identity, true))!,
            }
          : null
      const deviceId = deviceShortId()
      void requestUserSync(identity, () =>
        withSyncKey(DEFAULT_NETWORK, identity, async (kid, E) => {
          await assertMoveFinished(forgeUserPort(sdk, user, null), ACTIVE_NETWORK.key, identity, kid)
          return spendAction(namedAction('Settings synced'), (tag) =>
            syncUserSettings({ port: forgeUserPort(sdk, user, tag(quietSigner(controller, signer))), networkKey: ACTIVE_NETWORK.key, network: DEFAULT_NETWORK, identityId: identity, keyId: kid, E, deviceId, storage: local, stillActive: () => syncSubject() === identity }),
          )
        }),
      )
    })()
    return () => {
      stale = true
    }
  }, [identity, user, sdk, signer, controller, storage, unlockScope, changes])

  return null
}

/**
 * The session's signer for background writes: its charges reach the ledger and toast like any
 * write's, but a key that does not cover a contract fails the write instead of opening sign-in.
 */
export function quietSigner(controller: AuthController, signer: WriteAuth): WriteAuth {
  return { ...(controller.writeAuth ?? signer), onSpend: signer.onSpend }
}

export function useUserSyncStatus(): UserSyncStatus {
  return useSyncExternalStore(subscribeUserSync, userSyncStatus, userSyncStatus)
}

export type IdentitySettingsSync = 'on' | 'unknown' | 'unavailable'

export function useIdentitySettingsSync(): IdentitySettingsSync {
  const status = useUserSyncStatus()
  if (ACTIVE_NETWORK.v2?.user === undefined) return 'unavailable'
  if (settingsSyncOn(status) || status.kind === 'moved' || status.kind === 'behind') return 'on'
  if (status.kind === 'local' && (status.syncedAt !== null || status.addKey)) return 'on'
  return 'unknown'
}
