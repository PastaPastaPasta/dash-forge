/**
 * Funds states (`ux-dx-spec.md` §4): the identity's balance and, for a limited key, what is
 * left of its budget and how long until it expires. The two budgets are judged separately and
 * the worse one wins; the UI says which one blocks.
 */

import { CREDITS_PER_DASH, KEY_REGISTER_CREDITS, KEY_RENEW_CREDITS, type CostPreview } from '../sdk/cost'

/** Below this balance the pill turns amber (0.01 DASH). */
export const LOW_BALANCE_CREDITS = CREDITS_PER_DASH / 100
/** A key with less than this fraction of its budget left is "low". */
const LOW_KEY_FRACTION = 0.2
/** A key expiring within this many ms is "low". */
const LOW_KEY_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000

export type FundsLevel = 'comfortable' | 'low' | 'empty'

/** The signing key's limits, when it has any (a PV14 limited key). */
export interface KeyLimits {
  /** Credits left of the key's budget; null when the key has no budget. */
  readonly remaining: bigint | null
  /** The key's total budget; null when it has none. */
  readonly total: bigint | null
  /** Expiry (ms since epoch); null when the key does not expire. */
  readonly expiresAt: number | null
}

export interface FundsState {
  readonly level: FundsLevel
  /** Which budget sets `level`: the identity balance or this key. */
  readonly reason: 'balance' | 'key-budget' | 'key-expiry' | null
  /** What a write may spend at most: min(balance, key budget left). */
  readonly spendable: bigint
}

export function keyFundsState(key: KeyLimits | null, now = Date.now()): { level: 'low' | 'empty'; reason: 'key-expiry' | 'key-budget' } | null {
  if (key?.expiresAt != null && key.expiresAt <= now) return { level: 'empty', reason: 'key-expiry' }
  if (key?.remaining != null && key.remaining <= 0n) return { level: 'empty', reason: 'key-budget' }
  if (key?.remaining != null && key.total != null && Number(key.remaining) < Number(key.total) * LOW_KEY_FRACTION) {
    return { level: 'low', reason: 'key-budget' }
  }
  if (key?.expiresAt != null && key.expiresAt - now < LOW_KEY_EXPIRY_MS) return { level: 'low', reason: 'key-expiry' }
  return null
}

export function keySetupCredits(storage: string | null, blocker?: string): number {
  return storage === 'session' || blocker === 'key-missing' || blocker === 'key-level' ? KEY_REGISTER_CREDITS : KEY_RENEW_CREDITS
}

/** Judge a balance (credits) and an optional key's limits. */
export function fundsState(balance: bigint, key: KeyLimits | null = null, now = Date.now(), storage: string | null = null): FundsState {
  const status = keyFundsState(key, now)
  const keyLeft = key?.remaining ?? null
  const spendable = keyLeft !== null && keyLeft < balance ? keyLeft : balance
  if (balance <= 0n) return { level: 'empty', reason: 'balance', spendable: 0n }
  if (status?.level === 'empty') {
    return { level: 'empty', reason: balance < BigInt(keySetupCredits(storage)) ? 'balance' : status.reason, spendable: 0n }
  }
  if (balance < BigInt(LOW_BALANCE_CREDITS)) return { level: 'low', reason: 'balance', spendable }
  return { level: status?.level ?? 'comfortable', reason: status?.reason ?? null, spendable }
}

/**
 * This browser's key budget in words, the same everywhere it shows (QW3-033: the account menu
 * said the balance caps it, while Settings and the funds pill said "0.05 of 0.05 DASH" to an
 * identity holding 0.005121): what is left of the budget, and, when the identity's balance is
 * below that, that the balance caps it. Null for a key without a budget.
 */
export function keyBudgetWords(
  key: KeyLimits | null,
  balance: bigint | string | null,
  dash: (credits: number) => string,
  now = Date.now(),
): { readonly left: string; readonly cap: string | null } | null {
  if (key === null || key.remaining === null || key.total === null) return null
  const left = dash(Number(key.remaining))
  const have = balance === null ? null : BigInt(balance) < 0n ? 0n : BigInt(balance)
  // No cap for an expired key (it spends nothing; its expiry says so), nor one the rounding
  // would print as "0.05 of 0.05 DASH, capped by your 0.05 DASH balance".
  const expired = key.expiresAt !== null && key.expiresAt <= now
  const capped = have !== null && have < key.remaining && !expired && dash(Number(have)) !== left
  return { left: `${left} of ${dash(Number(key.total))} DASH`, cap: capped ? `capped by your ${dash(Number(have))} DASH balance` : null }
}

/**
 * The top-up sheet's coverage line: what an issue costs, and how many the funds a write can use
 * cover now (`spendable`: the balance, capped by this browser's key budget). QW2-035: it said
 * "0.05 DASH covers about 40", the key's budget, to an identity with 0.0054 DASH.
 */
export function issueCoverageParts(spendable: bigint | null, issueCredits: number): { before: string; credits: number; after: string } {
  const each = ' covers an issue'
  const n = spendable === null ? null : Math.floor(Number(spendable) / issueCredits)
  const after = n === null ? `${each}.` : n === 0
    ? `${each}; what you can spend now does not cover one.`
    : `${each}; what you can spend now covers about ${n === 1 ? 'one' : n}.`
  return { before: 'About ', credits: issueCredits, after }
}

export function issueCoverage(spendable: bigint | null, issueCredits: number, dash: (credits: number) => string): string {
  const cost = issueCoverageParts(spendable, issueCredits)
  return `${cost.before}${dash(cost.credits)} DASH${cost.after}`
}

/** The top-up sheet's funds as they stand now (see {@link sheetFunds}). */
export interface SheetFunds {
  /** The balance to show: the session's, or a top-up's own answer while the session's read is behind it. */
  readonly balance: bigint | null
  /** What the blocked write still lacks; undefined when nothing (or nothing known). */
  readonly shortfall: bigint | undefined
  /**
   * Once the funds changed: `covered`, the write fits now; `read`, a top-up landed but nothing
   * says what the write needs, so the new balance and a retry (the write checks again). Null
   * before, while the write is still short, or after a read that can't tell.
   */
  readonly after: 'covered' | 'read' | null
}

/**
 * The top-up sheet recomputed once the funds changed (`fresh`: `landed`, a top-up from the sheet
 * landed; `reread`, the balance was read again). Before that it keeps what it opened with:
 * `balance` and `shortfall` as measured. After, the balance is the larger of the session's and
 * the top-up's answer (a top-up only adds credits; the session's read may lag it), and the
 * shortfall what `need`, the write's requirement, still lacks. Without a `need`, only a landed
 * top-up moves the sheet on: a read alone can't tell whether anything arrived.
 */
export function sheetFunds({
  shortfall,
  need,
  balance,
  toppedUp,
  fresh,
}: {
  readonly shortfall?: bigint
  readonly need?: bigint
  readonly balance: bigint | null
  readonly toppedUp: bigint | null
  readonly fresh: 'landed' | 'reread' | null
}): SheetFunds {
  if (fresh === null) return { balance, shortfall: shortfall !== undefined && shortfall > 0n ? shortfall : undefined, after: null }
  const now = balance === null ? toppedUp : toppedUp === null || balance > toppedUp ? balance : toppedUp
  if (need === undefined || now === null) return { balance: now, shortfall: undefined, after: fresh === 'landed' ? 'read' : null }
  const left = need - now
  return left > 0n ? { balance: now, shortfall: left, after: null } : { balance: now, shortfall: undefined, after: 'covered' }
}

/**
 * The one fix a low or empty state needs (`ux-dx-spec.md` §4: top up / renew key).
 * `renew-in-wallet`: the key came from a wallet's App Connect grant (session origin
 * `app-connect`), so it is renewed in that wallet (`AuthController.walletRenewalRequest`); the
 * identity file or recovery phrase still works as the other way. `renew-either`: the key was
 * restored from a passkey (origin `passkey`), which does not say who made it, so both ways are
 * offered side by side.
 */
export type FundsFix = 'top-up' | 'renew-key' | 'renew-in-wallet' | 'renew-either'

/** Whether a session's key can be renewed in a wallet: one it granted, or one a passkey restored. */
export function renewableInWallet(origin: string | null | undefined): boolean {
  return origin === 'app-connect' || origin === 'passkey'
}

/**
 * Whether "Renew" offers the wallet first: for a key a wallet may have granted, and on testnet for
 * any limited browser key (wallet-primary, `docs/design/wallet-primary.md`). For a key the wallet
 * did not grant to this browser, it adds a new key and the current one stays live until it is
 * disabled. A wallet's older unlimited key is replaced instead (Settings → Replace with a
 * limited key).
 */
export function renewsInWallet(origin: string | null | undefined, network: string, unlimited = false): boolean {
  return renewableInWallet(origin) || (network === 'testnet' && !unlimited)
}

/**
 * Where this browser's key came from (Settings → This browser's key, plan item 10): a wallet's App
 * Connect grant, `dg`'s handoff, a passkey restore, a pasted key, a wallet's older code (an
 * unlimited key with no recorded origin), else registered here from the recovery phrase or
 * identity file. An origin this build does not know is named neutrally. Null when no key is in use.
 */
export function keyOriginLabel(storage: 'vault' | 'session' | null, origin: string | null | undefined, unlimited: boolean): string | null {
  if (storage === null) return null
  if (storage === 'session') return 'A pasted key (this tab only)'
  if (origin === 'app-connect') return 'Your Dash wallet (App Connect)'
  if (origin === 'dg') return 'Handed over by dg on your computer'
  if (origin === 'passkey') return 'Restored from a passkey'
  if (origin) return 'Stored in this browser'
  if (unlimited) return "A wallet's older code (DashConnect)"
  return 'Registered here with your recovery phrase or identity file'
}

/**
 * How "Renew" goes for a session: in the wallet for a key it granted, either way for a passkey's
 * and, on testnet, for any other browser key ({@link renewsInWallet}).
 */
export function renewFix(origin: string | null | undefined, network = '', unlimited = false): 'renew-key' | 'renew-in-wallet' | 'renew-either' {
  if (origin === 'app-connect') return 'renew-in-wallet'
  return renewsInWallet(origin, network, unlimited) ? 'renew-either' : 'renew-key'
}

/**
 * What the low-balance banner says for a funds state, or null when there is nothing to say
 * (comfortable). `key` names the state, so dismissing "low balance" does not also hide a later
 * "key expired" (one dismissal per state per session). `origin`: the session's key origin, which
 * picks the renewal with `network` ({@link renewFix}); the thresholds are the same for every key.
 */
export function fundsNotice(
  state: FundsState,
  origin?: string | null,
  network = '',
  unlimited = false,
): { readonly key: string; readonly message: string; readonly threshold?: { before: string; dash: number; after: string }; readonly fix: FundsFix } | null {
  if (state.level === 'comfortable') return null
  const reason = state.reason ?? 'balance'
  const empty = state.level === 'empty'
  const key = `${state.level}:${reason}`
  if (reason === 'balance') {
    const threshold = { before: 'Your balance is under ', dash: LOW_BALANCE_CREDITS / CREDITS_PER_DASH, after: ', enough for only a few more writes. Top up to keep writing.' }
    return {
      key,
      fix: 'top-up',
      message: empty
        ? 'Top up your balance to write again. Reading still works while writes are off.'
        : `${threshold.before}${threshold.dash} DASH${threshold.after}`,
      threshold: empty ? undefined : threshold,
    }
  }
  if (reason === 'key-budget') {
    return {
      key,
      fix: renewFix(origin, network, unlimited),
      message: empty
        ? "This browser's key has spent its budget: writes are off until you renew it. Reading still works."
        : "This browser's key has less than 20 % of its budget left. Renew it to keep writing.",
    }
  }
  return {
    key,
    fix: renewFix(origin, network, unlimited),
    message: empty
      ? "This browser's key has expired: writes are off until you renew it. Reading still works."
      : "This browser's key expires within 7 days. Renew it to keep writing.",
  }
}


/**
 * When {@link fundsState} next changes by the clock alone: the key's expiry, or the moment it
 * comes within {@link LOW_KEY_EXPIRY_MS} of it. Null when nothing is ahead.
 */
export function nextFundsChange(key: KeyLimits | null, now = Date.now()): number | null {
  const at = key?.expiresAt ?? null
  if (at === null || at <= now) return null
  const low = at - LOW_KEY_EXPIRY_MS
  return low > now ? low : at
}

/** What a write needs available: its preview, or a bare estimate (then it needs that much). */
export type WriteNeed = number | Pick<CostPreview, 'credits' | 'expected' | 'admit'>

/**
 * Whether a write fits, and if not, which budget blocks it (D-012). Platform accepts a write
 * only when the key budget and the balance cover what Drive estimates it may take
 * (`CostPreview.admit`), which is more than it charges; a write short of that is refused and
 * would have shown as "sent". So the check compares against `admit`, never the raw estimate.
 * A bare number (a caller with no preview) is taken as both.
 */
export function affordability(
  need: WriteNeed,
  balance: bigint,
  key: KeyLimits | null = null,
): { ok: true } | { ok: false; blocker: 'balance' | 'key-budget'; shortfall: bigint; need: bigint } {
  const credits = typeof need === 'number' ? need : need.credits
  if (credits <= 0) return { ok: true }
  const admit = typeof need === 'number' ? { budget: credits, balance: credits } : need.admit
  const budgetNeed = BigInt(Math.ceil(admit.budget))
  const balanceNeed = BigInt(Math.ceil(admit.balance))
  const keyLeft = key?.remaining ?? null
  const keyShort = keyLeft !== null && keyLeft < budgetNeed
  const balanceShort = balance < balanceNeed
  if (balanceShort) return { ok: false, blocker: 'balance', shortfall: balanceNeed - balance, need: balanceNeed }
  if (keyShort) return { ok: false, blocker: 'key-budget', shortfall: budgetNeed - keyLeft, need: budgetNeed }
  return { ok: true }
}
