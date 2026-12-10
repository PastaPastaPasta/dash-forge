'use client'

/**
 * useWriteGuard — the checks every signing button runs before it signs, and what it does when
 * a write fails (`ux-dx-spec.md` §4):
 *
 * - before: while writes are paused (the operator's `NEXT_PUBLIC_PAGES_NOTICE=paused`, or the devnet
 *   is moving: `NEXT_PUBLIC_DEVNET_NOTICE=moving`) every write is refused with the reason; else signed out opens the sign-in sheet; an empty balance, a spent or expired key, or
 *   a write whose preview does not fit either budget (D-012: what Platform needs available,
 *   `CostPreview.admit`, not the raw estimate) opens the top-up sheet with the shortfall. A
 *   write to a Forge contract the session holds no key for (a wallet granted forge-core only)
 *   opens the one-tap wallet grant first.
 * - after a failure ({@link WriteGuard.failed}): the fix Platform's answer calls for opens —
 *   renew or top up the key, top up the balance — and the balance and key limits are read
 *   again so the pill shows what the chain says (D-007, D-042). It returns the sentence to show.
 *   For a key a wallet granted through App Connect, a write refused as outside the key's bounds
 *   also has the session's keys checked on chain again.
 */

import { useCallback } from 'react'
import { useAuth } from '@/contexts/auth-context'
import { useUiStore } from '@/hooks/use-ui-store'
import { toast } from '@/hooks/use-toasts'
import type { ForgeContractKind } from '@/lib/deployments'
import { writesPausedReason } from '@/lib/devnet-notice'
import { shownCredits } from '@/lib/sdk/cost'
import { affordability, keyFundsState, keySetupCredits, type WriteNeed } from '@/lib/view/funds'
import { writeFailure } from '@/lib/view/write-errors'

export interface WriteGuard {
  /**
   * Run before signing: true when the write may go ahead (else a sheet opened). `need`: the
   * write's cost preview (or a bare estimate). `contract`: which Forge contract the write goes
   * to, `'collab'` for issues, comments and reviews, `'community'` for stars, watches and branch
   * policies (default `'core'`); for a type forge-meta takes on a four-contract set, pass
   * `writeContractKind(forge, type)` (`lib/layout.ts`). A flow that writes to several names each;
   * the first one this session holds no grant for is asked for.
   * `action`: what the click does, for the sign-in sheet when signed out (`star this repo`);
   * `about`: one line on what that is, for an action its name alone does not explain.
   */
  readonly check: (need: WriteNeed, contract?: ForgeContractKind | readonly ForgeContractKind[], action?: string, about?: string) => boolean
  /** Run when a write throws: opens the fix it calls for and returns the message to show. */
  readonly failed: (e: unknown) => string
  /** Why every write button is disabled (empty state), or null. */
  readonly disabledReason: string | null
}

const EMPTY_REASON: Readonly<Record<'balance' | 'key-budget' | 'key-expiry', string>> = {
  balance: 'Top up your balance to write again.',
  'key-budget': "This browser's key budget is spent — reading still works.",
  'key-expiry': "This browser's key has expired — reading still works.",
}

export function useWriteGuard(): WriteGuard {
  const { identity, signer, balance, funds, keyLimits, storage, grants, refreshBalance, recheckSession, origin, resuming, unlockScope } = useAuth()
  const openLogin = useUiStore((s) => s.openLogin)
  const openTopUp = useUiStore((s) => s.openTopUp)

  const check = useCallback(
    (need: WriteNeed, contract: ForgeContractKind | readonly ForgeContractKind[] = 'core', action?: string, about?: string): boolean => {
      // The devnet is moving: nothing written now would survive it, whoever is signed in.
      const paused = writesPausedReason()
      if (paused !== null) {
        toast({ title: 'Writing is paused', detail: paused })
        return false
      }
      if (!identity || !signer) {
        // A kept session is still being picked up (a moment after a reload): not a sign-in.
        if (resuming) {
          toast({ title: 'Checking this browser’s session…', detail: 'Try again in a moment.' })
          return false
        }
        // Opens on Unlock when this browser holds a key (a locked session), else the sign-in tiles,
        // naming what the click was for and its cost (L-62).
        const credits = typeof need === 'number' ? need : need.credits
        openLogin(undefined, action ? { action, ...(credits > 0 ? { credits } : {}), ...(about ? { about } : {}) } : undefined)
        return false
      }
      const kinds = typeof contract === 'string' ? [contract] : contract
      const ungranted = grants ? kinds.find((k) => !grants[k]) : undefined
      if (ungranted !== undefined) {
        // A reloaded tab holds the main key only: this browser may already hold that grant,
        // sealed with the vault. Unlock first. Otherwise the key is a wallet's older one, bound to
        // part of Forge: replace it (one wallet approval covers all of Forge).
        openLogin(unlockScope === 'signing' ? 'unlock' : 'wallet-replace')
        return false
      }
      const available = BigInt(balance ?? '0')
      const key = keyFundsState(keyLimits)
      if (key?.level === 'empty') {
        const keyFee = BigInt(keySetupCredits(storage))
        if (available < keyFee) {
          const admission = typeof need === 'number' ? need : need.admit.balance
          const total = keyFee + BigInt(Math.ceil(Math.max(0, admission)))
          openTopUp({ blocker: 'balance', keyBlocker: key.reason, need: total, shortfall: total - available })
        } else {
          openTopUp({ blocker: key.reason })
        }
        return false
      }
      const a = affordability(need, available, keyLimits)
      if (!a.ok && a.blocker === 'balance' && !affordability(need, a.need, keyLimits).ok) {
        // The key cannot cover this write either: one top-up pays for its fix and the write.
        const total = BigInt(keySetupCredits(storage)) + a.need
        openTopUp({ blocker: 'balance', keyBlocker: 'key-budget', need: total, shortfall: total - available })
        return false
      }
      if (!a.ok) {
        const measured = a.blocker === 'balance' && typeof need !== 'number' && need.admit.measured && need.admit.balance > shownCredits(need)
        openTopUp({ blocker: a.blocker, shortfall: a.shortfall, need: a.need, ...(measured ? { measuredAdmission: true } : {}) })
        return false
      }
      if (funds?.level === 'empty') {
        openTopUp()
        return false
      }
      return true
    },
    [balance, funds, grants, identity, keyLimits, openLogin, openTopUp, resuming, signer, storage, unlockScope],
  )

  const failed = useCallback(
    (e: unknown): string => {
      // A key a wallet granted reads its refusals as App Connect does (revoked, out of bounds).
      const { message, sheet, recheck } = writeFailure(e, { appConnect: origin === 'app-connect' })
      if (sheet !== null) {
        openTopUp(sheet)
        void refreshBalance().catch(() => undefined)
      }
      // Refused as outside the key's bounds: read its scopes, limits and balance afresh. A read
      // that fails keeps the session as it was.
      if (recheck) void recheckSession().catch(() => undefined)
      return message
    },
    [openTopUp, origin, recheckSession, refreshBalance],
  )

  const disabledReason = writesPausedReason() ?? (funds?.level === 'empty' ? EMPTY_REASON[funds.reason ?? 'balance'] : null)
  return { check, failed, disabledReason }
}
