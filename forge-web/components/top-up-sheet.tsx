'use client'

/**
 * Top-up sheet (`ux-dx-spec.md` §4): shown when a write does not fit the balance or this
 * browser's key budget, or when Platform refused one for that reason (D-007), and ahead of any
 * write from the low-funds banner, the funds pill or Settings (`proactive`: it then describes
 * the funds as they stand, QW-047). It says which budget blocks and by how much, and offers the
 * fix for that budget:
 * - the identity's balance: a top-up from this browser (a deposit address any Dash wallet or a
 *   test-network faucet can pay, QW-012), or a credit transfer from another identity. On mainnet,
 *   where no normal flow asks for the recovery phrase, it is "buy credits in DashPay, then check
 *   again", with the phrase top-up behind Advanced;
 * - this key's budget: top up the same key (one master-key signature), or renew it;
 * - an expired or disabled key: renew it (a new key; the old one is disabled). A key a wallet
 *   granted through App Connect is renewed in that wallet first, the identity file second. On
 *   mainnet any other key is replaced by signing in again with the wallet; master-key actions
 *   sit behind Advanced.
 */

import { useEffect, useState } from 'react'
import { useAuth } from '@/contexts/auth-context'
import { useUiStore, type TopUpReason } from '@/hooks/use-ui-store'
import { Dialog } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { CopyRow } from '@/components/ui/copy-row'
import { KeyTopUpDialog } from '@/components/key-top-up-dialog'
import { IdentityTopUpFlow } from '@/components/identity-top-up-flow'
import { PhraseAdvanced, phraseIsAdvanced } from '@/components/auth/phrase-advanced'
import { KeyBudgetText, KeyFundsLine } from '@/components/funds-summary'
import { faucetUrls } from '@/lib/faucets'
import { typicalIssueCredits } from '@/lib/sdk'
import { issueCoverageParts, keyFundsState, keySetupCredits, renewsInWallet, sheetFunds, type KeyLimits } from '@/lib/view/funds'
import { ACTIVE_NETWORK } from '@/lib/constants'
import { creditsAsDash, formatDate } from '@/lib/view/format'
import { creditsToDash, KEY_REGISTER_CREDITS } from '@/lib/sdk/cost'
import { FiatNote } from '@/components/ui/fiat-note'
import { readTopUpJournal } from '@/lib/auth/identity-top-up'
import { errorMessage } from '@/lib/utils'

/** The first place this network gets test DASH (`lib/faucets.ts`: testnet and devnet have one, mainnet none). */
export function faucetUrl(): string | null {
  return faucetUrls()[0] ?? null
}

/**
 * What "an issue" costs in copy: the same figure the sign-in chooser and the New issue form quote
 * (`typicalIssueCredits`, QW-043).
 */
const ISSUE_CREDITS = typicalIssueCredits()

function BlockerDescription({ reason, balance, keyLimits, after, pasted }: { reason: TopUpReason; balance: string | null; keyLimits: KeyLimits | null; after: 'covered' | 'read' | null; pasted: boolean }): JSX.Element {
  const shortfall = reason.shortfall && reason.shortfall > 0n
    ? <> (short by {creditsAsDash(Number(reason.shortfall))} DASH<FiatNote dash={creditsToDash(Number(reason.shortfall))} />)</>
    : null
  if (reason.proactive && reason.blocker === 'balance') {
    return <>Your identity&apos;s balance is {balance !== null ? <>{creditsAsDash(Number(balance))} DASH<FiatNote dash={creditsToDash(Number(balance))} balance /></> : 'being read'}. Every write is paid from it; reading is free.</>
  }
  if (reason.blocker === 'key-budget') {
    if (reason.proactive) {
      return <>This browser&apos;s key has {keyLimits?.remaining != null && keyLimits.total != null ? <><KeyBudgetText remaining={keyLimits.remaining} total={keyLimits.total} /> of budget</> : 'little budget'} left. {pasted ? 'Create a new limited key to keep writing.' : 'Top it up or renew it before your next write.'}</>
    }
    return <>This browser&apos;s key does not have enough budget left for this write{shortfall}. Reading still works.</>
  }
  if (reason.blocker === 'balance' && after === 'covered') {
    return <>Your identity&apos;s balance{balance !== null ? <> ({creditsAsDash(Number(balance))} DASH<FiatNote dash={creditsToDash(Number(balance))} balance />)</> : null} now covers {reason.keyBlocker ? 'a new key and this write' : 'this write'}.</>
  }
  if (reason.blocker === 'balance' && after === 'read') {
    return <>Your identity&apos;s balance is now {balance !== null ? <>{creditsAsDash(Number(balance))} DASH<FiatNote dash={creditsToDash(Number(balance))} balance /></> : 'being read'}.</>
  }
  if (reason.blocker === 'balance') {
    return <>Your identity&apos;s balance{balance !== null ? <> ({creditsAsDash(Number(balance))} DASH<FiatNote dash={creditsToDash(Number(balance))} balance />)</> : null} does not cover {reason.keyBlocker ? 'a new key and this write' : 'this write'}{shortfall}. {reason.measuredAdmission && reason.need !== undefined ? <>Dash Platform needs about {creditsAsDash(Number(reason.need))} DASH<FiatNote dash={creditsToDash(Number(reason.need))} /> available to accept it. The final charge can be lower.</> : 'Reading still works. Your drafts stay here.'}</>
  }
  switch (reason.blocker) {
    case 'key-expiry':
      if (reason.proactive && keyLimits?.expiresAt != null && keyLimits.expiresAt > Date.now()) return <>This browser&apos;s key expires on {formatDate(keyLimits.expiresAt)}. {pasted ? 'Create a new limited key to keep writing.' : 'Renew it to keep writing from this browser.'}</>
      return <>This browser&apos;s key has expired. Reading still works.</>
    case 'key-disabled':
      return <>This browser&apos;s key was disabled on Platform. Reading still works.</>
    case 'key-missing':
      return <>This browser&apos;s key is not on this identity. Reading still works.</>
    case 'key-level':
      return <>This browser&apos;s key cannot sign Forge writes. Reading still works.</>
  }
}

export function TopUpSheet(): JSX.Element | null {
  const reason = useUiStore((s) => s.topUp)
  const openTopUp = useUiStore((s) => s.openTopUp)
  const close = useUiStore((s) => s.closeTopUp)
  const openLogin = useUiStore((s) => s.openLogin)
  const { identity, storage, keyLimits, balance, funds, origin, unlimitedKey, refreshBalance } = useAuth()
  const [other, setOther] = useState(false)
  // A sheet opened for one identity says nothing true about another.
  const [owner, setOwner] = useState(identity)
  useEffect(() => {
    if (identity === null || identity === owner) return
    if (owner !== null) close()
    setOwner(identity)
  }, [identity, owner, close])
  const [checking, setChecking] = useState(false)
  // For the sheet it was read for: a later sheet starts from what it opened with.
  const [checked, setChecked] = useState<{ reason: TopUpReason | null; ok: true } | { reason: TopUpReason | null; ok: false; error: string } | null>(null)
  const checkAgain = async (): Promise<void> => {
    setChecking(true)
    setChecked(null)
    try {
      await refreshBalance()
      setChecked({ reason, ok: true })
    } catch (e) {
      setChecked({ reason, ok: false, error: errorMessage(e) })
    } finally {
      setChecking(false)
    }
  }
  // A top-up from this browser that was paid but not finished: its step is opened, not buried.
  const [unfinishedTopUp, setUnfinishedTopUp] = useState(false)
  useEffect(() => {
    if (identity === null || !phraseIsAdvanced()) return
    let live = true
    readTopUpJournal(ACTIVE_NETWORK.network, identity).then(
      (j) => live && setUnfinishedTopUp(j !== undefined && j !== null),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [identity])
  const [topUpKey, setTopUpKey] = useState(false)
  // What a top-up from this sheet answered, for the sheet it landed in.
  const [toppedUp, setToppedUp] = useState<{ reason: TopUpReason; balance: bigint | null } | null>(null)
  const [leaving, setLeaving] = useState(false)
  if (identity === null || (owner !== null && owner !== identity)) return null
  if (topUpKey) return <KeyTopUpDialog onClose={() => setTopUpKey(false)} />
  if (reason === null) return null
  // Once a top-up lands or the balance is read again, the sheet recomputes from the funds now
  // instead of keeping the shortfall it opened with.
  const landed = toppedUp !== null && toppedUp.reason === reason ? toppedUp : null
  const reread = checked !== null && checked.ok && checked.reason === reason
  const balanceSheet = reason.blocker === 'balance'
  const now = sheetFunds({
    ...(balanceSheet && !reason.proactive && reason.shortfall !== undefined ? { shortfall: reason.shortfall } : {}),
    ...(balanceSheet && !reason.proactive && reason.need !== undefined ? { need: reason.need } : {}),
    balance: balance === null ? null : BigInt(balance),
    toppedUp: landed?.balance ?? null,
    fresh: !balanceSheet ? null : landed !== null ? 'landed' : reread ? 'reread' : null,
  })
  const shownBalance = now.balance === null ? null : now.balance.toString()
  const shownReason: TopUpReason = balanceSheet && !reason.proactive ? { ...reason, shortfall: now.shortfall ?? 0n } : reason
  const pendingKey = !reason.proactive ? reason.keyBlocker : undefined
  const onToppedUp = (b: bigint | null): void => setToppedUp({ reason, balance: b })
  // Covered now (or nothing says what the write needs): back to the write, which checks again.
  // Topped up ahead of any write: done.
  const next = reason.proactive ? (landed !== null ? 'Done' : null) : now.after !== null ? 'Continue' : null
  // The write checks the session's balance again: read it first when it is behind the top-up.
  const goOn = async (): Promise<void> => {
    if (landed?.balance != null && (balance === null || BigInt(balance) < landed.balance)) {
      setLeaving(true)
      try {
        await refreshBalance()
      } catch {
        // The write's own check still guards it.
      } finally {
        setLeaving(false)
      }
      // Closed or replaced while the balance was read (another identity signed in): nothing to go on to.
      if (useUiStore.getState().topUp !== reason) return
    }
    if (pendingKey) openTopUp({ blocker: pendingKey, ...(landed?.balance != null ? { confirmedBalance: landed.balance } : {}) })
    else close()
  }
  const nextButton = next === null ? null : (
    <Button variant="primary" className="w-full" onClick={() => void goOn()} disabled={leaving} data-testid="top-up-next">
      {next}
    </Button>
  )
  const coverage = issueCoverageParts(funds?.spendable ?? null, ISSUE_CREDITS)
  const keyBlocker = reason.keyBlocker ?? keyFundsState(keyLimits)?.reason
  const blocker = reason.blocker
  const keyProblem = blocker !== 'balance'
  const pasted = storage === 'session'
  const keyFee = keySetupCredits(storage, blocker)
  const knownBalance = now.balance !== null && reason.confirmedBalance !== undefined && reason.confirmedBalance > now.balance ? reason.confirmedBalance : now.balance
  const renewalShort = knownBalance !== null && knownBalance < BigInt(keyFee)
  // A stored Forge browser key with a budget can take more budget in place.
  const canTopUpKey = reason.blocker === 'key-budget' && storage === 'vault' && keyLimits?.total != null
  // A key a wallet granted through App Connect is renewed in that wallet; the identity file or
  // recovery phrase still works (the master key can renew any Forge browser key).
  const inWallet = renewsInWallet(origin, ACTIVE_NETWORK.network, unlimitedKey) && storage === 'vault'
  // DashPay or Dash Wallet holds this identity (it granted the key, or may have): buy credits there.
  const walletIdentity = origin === 'app-connect' || origin === 'passkey'
  const renewVia = (view: 'import' | 'renew' | 'wallet-renew' | 'wallet'): void => {
    close()
    openLogin(view)
  }
  const balanceButton = !keyProblem ? null : (
    <Button variant={renewalShort ? 'primary' : 'outline'} className="w-full" onClick={() => openTopUp({ blocker: 'balance', proactive: true, keyBlocker: blocker })}>
      Top up your balance
    </Button>
  )
  let title = 'Top up your balance'
  if (canTopUpKey && !inWallet && !phraseIsAdvanced()) title = "Top up this browser's key"
  else if (keyProblem && pasted) title = 'Create a new limited key'
  else if (keyProblem) title = "Renew this browser's key"

  return (
    <Dialog
      open
      onClose={close}
      title={title}
      description={<BlockerDescription pasted={pasted} reason={shownReason} balance={shownBalance} keyLimits={keyLimits} after={reason.proactive ? null : now.after} />}
    >
      <div className="space-y-3 text-dense" data-testid="top-up-sheet" data-blocker={reason.blocker}>
        {reason.proactive ? <KeyFundsLine balance={shownBalance} /> : null}
        {keyProblem ? (
          <>
            {renewalShort ? (
              <p>{keyFee === KEY_REGISTER_CREDITS ? 'Registering a key costs up to' : 'Renewal costs about'} {creditsAsDash(keyFee)} DASH<FiatNote dash={creditsToDash(keyFee)} /> from your balance. Top up first.</p>
            ) : null}
            {renewalShort ? balanceButton : null}
            {inWallet ? (
              <>
                <Button variant={renewalShort ? 'outline' : 'primary'} className="w-full" onClick={() => renewVia('wallet-renew')} data-testid="renew-in-wallet">
                  Renew in your wallet
                </Button>
                {origin === 'app-connect' ? null : (
                  <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="renew-stays-live">
                    Your wallet adds a new key; this one stays live until you revoke it.
                  </p>
                )}
              </>
            ) : phraseIsAdvanced() ? (
              <>
                <Button variant={renewalShort ? 'outline' : 'primary'} className="w-full" onClick={() => renewVia('wallet')} data-testid="sign-in-with-wallet">
                  Sign in again with your wallet
                </Button>
                <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="renew-stays-live">
                  Your wallet gives this browser a new key; the current one stays live until you revoke it.
                </p>
              </>
            ) : null}
            <PhraseAdvanced testId="top-up-master-actions">
              <div className="flex flex-wrap gap-2">
                {canTopUpKey ? (
                  <Button
                    variant={renewalShort || inWallet || phraseIsAdvanced() ? 'outline' : 'primary'}
                    onClick={() => {
                      close()
                      setTopUpKey(true)
                    }}
                  >
                    Top up key budget
                  </Button>
                ) : null}
                <Button variant={renewalShort || canTopUpKey || inWallet || phraseIsAdvanced() ? 'outline' : 'primary'} onClick={() => renewVia(pasted ? 'import' : 'renew')}>
                  {pasted ? 'Create a new limited key' : inWallet ? 'Renew with identity file' : 'Renew key'}
                </Button>
              </div>
              <p className="text-[12px] text-anvil-500 dark:text-anvil-400">
                {pasted ? 'Forge leaves your pasted key as it is.' : canTopUpKey ? 'Top-up keeps this key and adds budget. Renewal replaces it.' : 'Renewal replaces this key.'} Your identity file or recovery phrase signs once and is not stored.
              </p>
            </PhraseAdvanced>
            {renewalShort ? null : balanceButton}
          </>
        ) : phraseIsAdvanced() ? (
          <>
            {next !== null ? null : walletIdentity ? (
              <p data-testid="top-up-in-dashpay">Buy credits in DashPay or Dash Wallet, then check again.</p>
            ) : (
              <>
                <p data-testid="top-up-by-id">Top up this identity from any wallet that supports identity top-ups, with its ID:</p>
                <CopyRow text={identity} label="Copy identity id" />
              </>
            )}
            {nextButton ?? (
              <Button variant="primary" className="w-full" loading={checking} onClick={() => void checkAgain()} data-testid="top-up-check-again">
                Check again
              </Button>
            )}
            {checked !== null && checked.reason === reason && next === null ? (
              <p role="status" data-testid="top-up-checked" className={checked.ok ? 'text-[12px] text-anvil-600 dark:text-anvil-300' : 'text-[12px] text-danger-700 dark:text-danger-400'}>
                {checked.ok ? (
                  <>Your balance is {shownBalance !== null ? <>{creditsAsDash(Number(shownBalance))} DASH<FiatNote dash={creditsToDash(Number(shownBalance))} balance /></> : 'being read'}.</>
                ) : (
                  <>Couldn&apos;t read your balance: {checked.error}</>
                )}
              </p>
            ) : null}
            {next === null ? (
              <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="top-up-coverage">
                {coverage.before}{creditsAsDash(coverage.credits)} DASH<FiatNote dash={creditsToDash(coverage.credits)} />{coverage.after}
              </p>
            ) : null}
            {next !== null && landed === null ? null : (
              <details className="text-dense" data-testid="top-up-other-ways" open={unfinishedTopUp || undefined}>
                <summary className="cursor-pointer text-[12px] text-anvil-500 dark:text-anvil-400 coarse:flex coarse:min-h-11 coarse:items-center">Other ways to top up</summary>
                <div className="mt-2 space-y-2">
                  {walletIdentity ? (
                    <>
                      <p className="text-[12px] text-anvil-600 dark:text-anvil-300">Anyone with credits, or a wallet with identity support, can top up this identity with its ID:</p>
                      <CopyRow text={identity} label="Copy identity id" />
                    </>
                  ) : null}
                  <PhraseAdvanced label="Top up from this browser with your recovery phrase" testId="top-up-phrase" defaultOpen={unfinishedTopUp}>
                    <IdentityTopUpFlow faucets={faucetUrls()} onToppedUp={onToppedUp} />
                  </PhraseAdvanced>
                </div>
              </details>
            )}
          </>
        ) : (
          <>
            {/* From this browser: a deposit address any wallet (or the faucet) can pay (QW-012). */}
            <IdentityTopUpFlow faucets={faucetUrls()} onToppedUp={onToppedUp} />
            {nextButton ?? (
              <>
                <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="top-up-coverage">
                  {coverage.before}{creditsAsDash(coverage.credits)} DASH<FiatNote dash={creditsToDash(coverage.credits)} />{coverage.after}
                </p>
                <div>
                  <button type="button" aria-expanded={other} onClick={() => setOther((o) => !o)} className="hit-area text-[12px] text-anvil-500 underline hover:text-anvil-800 dark:text-anvil-400 dark:hover:text-anvil-100">
                    Other ways to top up
                  </button>
                  {other ? (
                    <div className="mt-2 space-y-2" data-testid="top-up-other-ways">
                      <p className="text-[12px] text-anvil-600 dark:text-anvil-300">
                        A wallet with identity support (Dash Wallet&apos;s DashPay, the Dash bridge) can top up this identity directly, and anyone
                        with credits can transfer some to it. Either way they need its ID:
                      </p>
                      <CopyRow text={identity} label="Copy identity id" />
                    </div>
                  ) : null}
                </div>
              </>
            )}
          </>
        )}
        {balanceSheet && keyBlocker && !pendingKey ? (
          <Button variant="outline" onClick={() => openTopUp({ blocker: keyBlocker, proactive: true })}>{pasted ? 'Review key options' : 'Review key renewal'}</Button>
        ) : null}
      </div>
    </Dialog>
  )
}
