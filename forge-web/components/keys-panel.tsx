'use client'

/**
 * Settings → This browser's key (`ux-dx-spec.md` §2.3): which key signs here, what is left of
 * its budget, when it expires, and how to extend it. **Top up** raises this key's budget and
 * expiry in place (`IdentityKeyLimitsUpdate`; same key). **Renew** registers a fresh limited key
 * and disables this one. Both need the master key once (identity file or phrase), which is not
 * stored; they sit in one disclosure, open when renewing is the next step. Also: lock now, and sign
 * out (which forgets the key).
 *
 * A key from a wallet's older code (DashConnect, removed) still signs where its bounds allow, but
 * has no limits and may cover only part of Forge: "Replace with a limited key" offers one approval
 * in the wallet (App Connect v2) first, and the identity file or recovery phrase beside it.
 */

import { useEffect, useState } from 'react'
import { AlertTriangle, BatteryCharging, Lock, LogOut, RefreshCw, ShieldOff, Wallet } from 'lucide-react'
import { creditsToDash } from '@/lib/sdk/cost'
import { KeyBudgetText } from '@/components/funds-summary'
import { FiatNote } from '@/components/ui/fiat-note'
import { useAuth } from '@/contexts/auth-context'
import { useUiStore } from '@/hooks/use-ui-store'
import { Button } from '@/components/ui/button'
import { creditsAsDash, formatDate } from '@/lib/view/format'
import { keyBudgetWords, keyOriginLabel, renewableInWallet, renewsInWallet } from '@/lib/view/funds'
import { ACTIVE_NETWORK } from '@/lib/constants'
import { FORGET_DELETES, topUpStays } from '@/components/top-up-stays'
import { KeyTopUpDialog } from '@/components/key-top-up-dialog'
import { canDisconnectInWallet, KeyRevokeDialog } from '@/components/key-revoke-dialog'
import { phraseIsAdvanced } from '@/components/auth/phrase-advanced'
import { PendingRenewal } from '@/components/pending-renewal'
import { useConfirmAction, type ConfirmActionOptions } from '@/components/ui/confirm-action'

/** Shown before deleting a stored key: for a wallet-granted key this is the only copy. */
export const FORGET_CONFIRM: ConfirmActionOptions = {
  title: "Forget this browser's key?",
  body: `Forgetting removes the key from this device. Any other copy can still sign while the key is valid on Platform. ${FORGET_DELETES}`,
  confirmLabel: 'Forget key',
}

/** Shown before deleting a stored key found disabled on chain (a wallet disconnect): it can't sign. */
export const FORGET_DISABLED_CONFIRM: ConfirmActionOptions = {
  title: 'Forget this disabled key?',
  body: `It's disabled on Platform and can't sign. Forgetting it also deletes this browser's storage settings, encryption key copy (import it again in Settings) and comment drafts for this identity. ${FORGET_DELETES}`,
  confirmLabel: 'Forget key',
}

/**
 * {@link FORGET_CONFIRM} ({@link FORGET_DISABLED_CONFIRM} for a key found `disabled`), saying
 * what stays when the identity was topped up here.
 */
export async function forgetConfirm(identityId: string, { disabled = false, unlimited, walletDisconnect = false }: { readonly disabled?: boolean; readonly unlimited?: boolean; readonly walletDisconnect?: boolean } = {}): Promise<ConfirmActionOptions> {
  let base = disabled ? FORGET_DISABLED_CONFIRM : FORGET_CONFIRM
  if (!disabled && unlimited !== undefined) {
    const revoke = unlimited
      ? 'Other copies can still sign. Use Disable key on Platform to stop them.'
      : `Other copies can sign until the key expires. To disable it now, ${walletDisconnect ? 'disconnect Dash Forge in DashPay for Android or use Revoke on Platform' : 'use Revoke on Platform'}.`
    base = { ...base, body: `Forgetting removes the key from this device. ${revoke} ${FORGET_DELETES}` }
  }
  const stays = await topUpStays(identityId)
  return stays === null ? base : { ...base, body: `${base.body} ${stays}` }
}

/**
 * Sign out, as Settings → This browser's key and the account menu both do it: a pasted key is
 * just dropped; a stored one is forgotten after {@link forgetConfirm}. Render the returned dialog.
 */
export function useSignOut(): readonly [() => void, JSX.Element | null] {
  const { identity, storage, logout, forget, origin, unlimitedKey, heldOnly } = useAuth()
  const [confirm, confirmDialog] = useConfirmAction()
  const signOut = (): void => {
    if (storage === 'session' || identity === null) return void logout()
    void forgetConfirm(identity, { unlimited: unlimitedKey, walletDisconnect: canDisconnectInWallet(origin, unlimitedKey, heldOnly) })
      .then(confirm)
      .then((ok) => (ok ? forget(identity) : undefined))
  }
  return [signOut, confirmDialog]
}

export function KeysPanel(): JSX.Element {
  const { identity, keyId, heldOnly, keyLimits, storage, funds, balance, logout, isLoading, grants, unlimitedKey, unboundedKey, origin } = useAuth()
  // What is left of the key's budget, and when the balance is lower, that it caps it (QW3-033).
  const budget = keyBudgetWords(keyLimits, balance, creditsAsDash)
  // Revoke opens a dialog that explains it and takes the identity file or the recovery phrase
  // (QW2-017): a browser-created identity has no file.
  const [revokeOpen, setRevokeOpen] = useState(false)
  const [signOut, signOutDialog] = useSignOut()
  const openLogin = useUiStore((s) => s.openLogin)
  const partial = grants != null && !(grants.core && grants.collab && grants.community && grants.meta)
  const low = funds?.reason === 'key-budget' || funds?.reason === 'key-expiry'
  const [topUpOpen, setTopUpOpen] = useState(false)
  // Only a stored Forge browser key (a budget on a group-bound key) can be topped up here.
  const canTopUp = storage === 'vault' && keyLimits?.total != null
  // A pasted key is not Forge's to renew (it may be a wallet's, and has no Forge limits): the
  // offer is a limited key from the identity file or phrase instead, and signing out forgets it.
  const pasted = storage === 'session'
  // A key a wallet granted through App Connect is renewed in that wallet; one a passkey restored
  // may be a wallet's too, so the wallet renewal is offered beside the identity file's.
  const inWallet = storage === 'vault' && renewsInWallet(origin, ACTIVE_NETWORK.network, unlimitedKey)
  // A wallet granted (or may have granted) this key: it is renewed there. A key made here from the
  // recovery phrase or identity file is renewed the same way, and nothing asks for it until due.
  const walletMade = storage === 'vault' && renewableInWallet(origin)
  const from = keyOriginLabel(storage, origin, unlimitedKey && !keyLimits)
  const replace = storage === 'vault' && (unlimitedKey || partial)
  // Renew is the next step here only off mainnet, for a key not made by a wallet: the disclosure
  // opens once it is due, and is never closed for the user.
  const renewDue = low && !walletMade && !replace && !phraseIsAdvanced()
  const [actionsOpen, setActionsOpen] = useState(renewDue)
  useEffect(() => {
    if (renewDue) setActionsOpen(true)
  }, [renewDue])

  return (
    <div className="space-y-4 text-dense" data-testid="keys-panel">
      {identity ? <PendingRenewal identityId={identity} /> : null}
      {from !== null && (storage === 'session' || !keyLimits) ? (
        <p data-testid="key-origin">
          <span className="text-anvil-500 dark:text-anvil-400">From: </span>
          {from}
        </p>
      ) : null}
      {storage === 'session' ? (
        <p className="rounded-md border border-danger/40 bg-danger/5 px-3 py-2 text-danger-700 dark:text-danger-400">
          This tab signs with a pasted key that has no Forge limits. It is forgotten on reload.
        </p>
      ) : keyLimits ? (
        <dl className="grid grid-cols-2 gap-2">
          {from !== null ? (
            <>
              <dt className="text-anvil-500 dark:text-anvil-400">From</dt>
              <dd data-testid="key-origin">{from}</dd>
            </>
          ) : null}
          {keyId !== null ? (
            <>
              <dt className="text-anvil-500 dark:text-anvil-400">Key</dt>
              <dd data-testid="key-id" data-key-id={keyId} className="font-mono">
                #{keyId}
              </dd>
            </>
          ) : null}
          <dt className="text-anvil-500 dark:text-anvil-400">Budget left</dt>
          <dd data-testid="key-budget">
            {budget === null ? (
              <span className="font-mono">—</span>
            ) : (
              <>
                <span className="font-mono"><KeyBudgetText remaining={keyLimits.remaining} total={keyLimits.total} /></span>
                {budget.cap !== null ? (
                  <span className="block text-[12px] text-caution-700 dark:text-caution-400" data-testid="key-budget-cap">
                    {budget.cap}<FiatNote dash={creditsToDash(Number(balance))} balance />
                  </span>
                ) : null}
              </>
            )}
          </dd>
          <dt className="text-anvil-500 dark:text-anvil-400">Expires</dt>
          <dd data-testid="key-expiry">{keyLimits.expiresAt === null ? 'never' : formatDate(keyLimits.expiresAt)}</dd>
          <dt className="text-anvil-500 dark:text-anvil-400">Scope</dt>
          <dd>dash-forge contracts only</dd>
        </dl>
      ) : (
        <p className="text-anvil-500 dark:text-anvil-400">This key has no budget or expiry.</p>
      )}
      {heldOnly.length > 0 ? (
        <p className="rounded-md border border-anvil-200 px-3 py-2 dark:border-anvil-800" data-testid="held-only-keys" data-key-ids={heldOnly.join(',')}>
          Also held, never used to sign: key{heldOnly.length > 1 ? 's' : ''} {heldOnly.map((k) => `#${k}`).join(', ')}, left live by an earlier renewal.
          A renewal with your master key, or &quot;Revoke on Platform&quot;, disables {heldOnly.length > 1 ? 'them' : 'it'}.
        </p>
      ) : null}
      {storage === 'vault' && unlimitedKey ? (
        <div className="space-y-2">
          <UnlimitedKeyWarning unbounded={unboundedKey} />
          <p className="text-[12px] text-anvil-500 dark:text-anvil-400">
            Limits can&apos;t be added to this key. Replace it with a limited key: one approval in your wallet.
          </p>
        </div>
      ) : null}
      {storage === 'vault' && partial ? (
        <p className="rounded-md border border-anvil-200 px-3 py-2 dark:border-anvil-800" data-testid="key-partial">
          This key covers only part of Forge. Replace it with a limited key: one approval in your wallet covers all of Forge.
        </p>
      ) : null}
      {low ? (
        <p className="text-caution-700 dark:text-caution-400">
          {walletMade ? "This browser's key is nearly used up. Renew it in your wallet." : "This browser's key is nearly used up."}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {inWallet && !replace && (walletMade || low) ? (
          <Button variant={low && walletMade ? 'primary' : 'outline'} size="sm" onClick={() => openLogin('wallet-renew')} data-testid="key-renew-in-wallet">
            <Wallet className="h-3.5 w-3.5" aria-hidden /> Renew in your wallet
          </Button>
        ) : null}
        {replace ? (
          <Button variant="primary" size="sm" onClick={() => openLogin('wallet-replace')} data-testid="key-replace">
            <Wallet className="h-3.5 w-3.5" aria-hidden /> Replace with a limited key
          </Button>
        ) : null}
        {!inWallet && !replace && !pasted && phraseIsAdvanced() && low ? (
          <Button variant="primary" size="sm" onClick={() => openLogin('wallet')} data-testid="key-sign-in-with-wallet">
            <Wallet className="h-3.5 w-3.5" aria-hidden /> Sign in again with your wallet
          </Button>
        ) : null}
        {pasted ? (
          <>
            <Button variant="primary" size="sm" onClick={() => openLogin(phraseIsAdvanced() ? 'wallet' : 'import')}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden /> Use a limited key instead
            </Button>
            <Button variant="outline" size="sm" onClick={signOut} data-testid="key-sign-out">
              <LogOut className="h-3.5 w-3.5" aria-hidden /> Sign out
            </Button>
          </>
        ) : (
          <>
            <Button variant="outline" size="sm" onClick={() => logout()}>
              <Lock className="h-3.5 w-3.5" aria-hidden /> Lock
            </Button>
            <Button variant="outline" size="sm" onClick={signOut} data-testid="key-sign-out">
              <LogOut className="h-3.5 w-3.5" aria-hidden /> Sign out
            </Button>
          </>
        )}
      </div>
      {storage === 'vault' && phraseIsAdvanced() && canDisconnectInWallet(origin, unlimitedKey, heldOnly) ? (
        <p className="text-[12px] text-anvil-500 dark:text-anvil-400">To disable this key in DashPay for Android, open More → Tools → Connections and disconnect Dash Forge.</p>
      ) : null}
      {storage === 'vault' ? (
        <details data-testid="key-master-actions" open={actionsOpen} onToggle={(e) => setActionsOpen(e.currentTarget.open)} className="text-dense">
          <summary className="cursor-pointer text-[12px] text-anvil-500 hover:text-anvil-800 dark:text-anvil-400 dark:hover:text-anvil-100 coarse:flex coarse:min-h-11 coarse:items-center">
            {canTopUp ? 'Top up, renew or revoke this key' : 'Renew or revoke this key'}
            {phraseIsAdvanced() ? ' (needs your recovery phrase or identity file)' : ''}
          </summary>
          <div className="mt-2 space-y-2">
            <div className="flex flex-wrap gap-2">
              {canTopUp ? (
                <Button variant="outline" size="sm" onClick={() => setTopUpOpen(true)}>
                  <BatteryCharging className="h-3.5 w-3.5" aria-hidden /> Top up key budget
                </Button>
              ) : null}
              {replace ? null : (
                <Button
                  variant={renewDue ? 'primary' : 'outline'}
                  size="sm"
                  onClick={() => openLogin('renew')}
                  data-testid="key-renew"
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden /> {walletMade ? 'Renew with identity file' : 'Renew key'}
                </Button>
              )}
              <Button variant="danger" size="sm" loading={isLoading} onClick={() => setRevokeOpen(true)} data-testid="key-revoke">
                <ShieldOff className="h-3.5 w-3.5" aria-hidden /> {unlimitedKey ? 'Disable key on Platform' : 'Revoke on Platform'}
              </Button>
            </div>
            <p className="text-[12px] text-anvil-500 dark:text-anvil-400">
              {canTopUp ? 'Top-up keeps this key and adds budget. ' : ''}Renew replaces it and disables this one. Revoke disables it on Platform. Each uses your
              master key once and does not store it.
            </p>
          </div>
        </details>
      ) : null}
      {pasted ? <p className="text-[12px] text-anvil-500 dark:text-anvil-400">Forge doesn&apos;t renew or revoke a pasted key.</p> : null}
      {topUpOpen ? <KeyTopUpDialog onClose={() => setTopUpOpen(false)} /> : null}
      {revokeOpen ? <KeyRevokeDialog unlimited={unlimitedKey} onClose={() => setRevokeOpen(false)} /> : null}
      {signOutDialog}
    </div>
  )
}

/** "This key has no spending limit" (a key from a wallet's older code): what it means, what to do. */
function UnlimitedKeyWarning({ unbounded }: { unbounded: boolean }): JSX.Element {
  return (
    <div role="note" data-testid="unlimited-key-warning" className="flex gap-2 rounded-md border border-caution/40 bg-caution/5 px-3 py-2 text-dense">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-caution-700 dark:text-caution-400" aria-hidden />
      <span>
        This wallet key has no spending limit or expiry. Anyone who copies it from this browser can spend your balance
        {unbounded ? ' on any Platform app' : ' on Forge'}. Replace it with a limited key soon.
      </span>
    </div>
  )
}
