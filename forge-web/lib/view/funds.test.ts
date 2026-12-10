import { describe, expect, it } from 'vitest'

import { affordability, fundsNotice, fundsState, issueCoverage, keyOriginLabel, LOW_BALANCE_CREDITS, nextFundsChange, renewableInWallet, renewFix, renewsInWallet, sheetFunds } from './funds'
import { previewCreate } from '../sdk/cost'
import { balanceSettled, estimateMissed, reconcile, summarize, type SpendRow } from '../spend'

const NOW = 1_800_000_000_000
const DAY = 86_400_000
const key = (remaining: bigint, expiresIn: number) => ({ remaining, total: 5_000_000_000n, expiresAt: NOW + expiresIn })

describe('fundsState (ux-dx-spec §4)', () => {
  it('is comfortable with a healthy balance and no key limits', () => {
    expect(fundsState(10n ** 11n, null, NOW)).toMatchObject({ level: 'comfortable', reason: null })
  })
  it('is low under 0.01 DASH', () => {
    expect(fundsState(BigInt(LOW_BALANCE_CREDITS - 1), null, NOW)).toMatchObject({ level: 'low', reason: 'balance' })
  })
  it('is empty at zero balance', () => {
    expect(fundsState(0n, null, NOW)).toMatchObject({ level: 'empty', reason: 'balance' })
  })
  it('judges a limited key: < 20 % budget or < 7 days is low; spent or expired is empty', () => {
    expect(fundsState(10n ** 11n, key(4_000_000_000n, 90 * DAY), NOW).level).toBe('comfortable')
    expect(fundsState(10n ** 11n, key(900_000_000n, 90 * DAY), NOW)).toMatchObject({ level: 'low', reason: 'key-budget' })
    expect(fundsState(10n ** 11n, key(4_000_000_000n, 3 * DAY), NOW)).toMatchObject({ level: 'low', reason: 'key-expiry' })
    expect(fundsState(10n ** 11n, key(0n, 90 * DAY), NOW)).toMatchObject({ level: 'empty', reason: 'key-budget' })
    expect(fundsState(10n ** 11n, key(4_000_000_000n, -1), NOW)).toMatchObject({ level: 'empty', reason: 'key-expiry' })
  })
  it('budgets for registration when an unusable key was pasted', () => {
    const expired = key(100_000_000n, -1)
    expect(fundsState(30_000_000n, expired, NOW, 'session').reason).toBe('balance')
    expect(fundsState(48_000_000n, expired, NOW, 'session').reason).toBe('key-expiry')
  })

  it('prioritizes funding renewal when the key is unusable and the balance is short', () => {
    for (const limits of [key(100n, -1), key(0n, 90 * DAY)]) {
      for (const balance of [0n, 1n, 27_999_999n]) {
        expect(fundsState(balance, limits, NOW)).toEqual({ level: 'empty', reason: 'balance', spendable: 0n })
      }
      expect(fundsState(28_000_000n, limits, NOW).reason).not.toBe('balance')
    }
  })
  it('spendable is the smaller of balance and key budget', () => {
    expect(fundsState(10n ** 11n, { remaining: 5n, total: 10n, expiresAt: null }, NOW).spendable).toBe(5n)
  })
})

describe('affordability names the blocking budget', () => {
  it('prioritizes the balance when neither the balance nor the budget covers admission', () => {
    expect(affordability(1000, 100n, key(1n, 90 * DAY))).toMatchObject({ blocker: 'balance', shortfall: 900n })
  })
  it('passes a write that fits both', () => {
    expect(affordability(1000, 10_000n, { remaining: 5000n, total: 10_000n, expiresAt: null })).toEqual({ ok: true })
  })
  it('blames the key budget when it is the smaller one', () => {
    expect(affordability(1000, 10_000n, { remaining: 500n, total: 10_000n, expiresAt: null })).toEqual({
      ok: false,
      blocker: 'key-budget',
      shortfall: 500n,
      need: 1000n,
    })
  })
  it('blames the balance otherwise', () => {
    expect(affordability(1000, 400n)).toEqual({ ok: false, blocker: 'balance', shortfall: 600n, need: 1000n })
  })
  it('never blocks a refund', () => {
    expect(affordability(-2000, 0n)).toEqual({ ok: true })
  })
})

describe('fundsNotice (the low-balance banner, ux-dx-spec §4)', () => {
  it('says nothing when comfortable', () => {
    expect(fundsNotice(fundsState(10n ** 11n, key(4_000_000_000n, 90 * DAY), NOW))).toBeNull()
  })
  it('names the specific fix: top up a low balance, renew a low or expiring key', () => {
    expect(fundsNotice(fundsState(BigInt(LOW_BALANCE_CREDITS - 1), null, NOW))).toMatchObject({ key: 'low:balance', fix: 'top-up' })
    expect(fundsNotice(fundsState(10n ** 11n, key(900_000_000n, 90 * DAY), NOW))).toMatchObject({ key: 'low:key-budget', fix: 'renew-key' })
    expect(fundsNotice(fundsState(10n ** 11n, key(4_000_000_000n, 3 * DAY), NOW))).toMatchObject({ key: 'low:key-expiry', fix: 'renew-key' })
  })
  it('says writes are off when empty, with a distinct key per state (a new state shows again)', () => {
    const empty = fundsNotice(fundsState(0n, null, NOW))
    expect(empty).toMatchObject({ key: 'empty:balance', fix: 'top-up' })
    expect(empty?.message).toMatch(/writes are off/)
    expect(fundsNotice(fundsState(10n ** 11n, key(4_000_000_000n, -1), NOW))).toMatchObject({ key: 'empty:key-expiry', fix: 'renew-key' })
    expect(fundsNotice(fundsState(10n ** 11n, key(0n, 90 * DAY), NOW))?.key).toBe('empty:key-budget')
  })
  it('sends a key a wallet granted through App Connect to the wallet to renew, at the same thresholds', () => {
    expect(fundsNotice(fundsState(10n ** 11n, key(900_000_000n, 90 * DAY), NOW), 'app-connect')).toMatchObject({ key: 'low:key-budget', fix: 'renew-in-wallet' })
    expect(fundsNotice(fundsState(10n ** 11n, key(4_000_000_000n, 3 * DAY), NOW), 'app-connect')).toMatchObject({ key: 'low:key-expiry', fix: 'renew-in-wallet' })
    expect(fundsNotice(fundsState(10n ** 11n, key(4_000_000_000n, 8 * DAY), NOW), 'app-connect')).toBeNull()
    expect(fundsNotice(fundsState(BigInt(LOW_BALANCE_CREDITS - 1), null, NOW), 'app-connect')).toMatchObject({ fix: 'top-up' })
    expect(fundsNotice(fundsState(10n ** 11n, key(4_000_000_000n, 3 * DAY), NOW), 'dg')).toMatchObject({ fix: 'renew-key' })
    expect(renewFix('app-connect')).toBe('renew-in-wallet')
    expect(renewFix(null)).toBe('renew-key')
    // A key a passkey restored: who made it is unknown, so both renewals are offered.
    expect(renewFix('passkey')).toBe('renew-either')
    expect(fundsNotice(fundsState(10n ** 11n, key(4_000_000_000n, 3 * DAY), NOW), 'passkey')).toMatchObject({ key: 'low:key-expiry', fix: 'renew-either' })
    expect(fundsNotice(fundsState(10n ** 11n, key(0n, 90 * DAY), NOW), 'passkey')).toMatchObject({ key: 'empty:key-budget', fix: 'renew-either' })
    expect(fundsNotice(fundsState(BigInt(LOW_BALANCE_CREDITS - 1), null, NOW), 'passkey')).toMatchObject({ fix: 'top-up' })
    expect(['app-connect', 'passkey', 'dg', null, undefined].map(renewableInWallet)).toEqual([true, true, false, false, false])
  })
  it('on testnet, renews any browser key in the wallet first, the identity file beside it; nowhere else', () => {
    expect(['app-connect', 'passkey', 'dg', null, undefined].map((o) => renewsInWallet(o, 'testnet'))).toEqual([true, true, true, true, true])
    expect(['app-connect', 'passkey', 'dg', null].map((o) => renewsInWallet(o, 'mainnet'))).toEqual([true, true, false, false])
    expect(renewFix('app-connect', 'testnet')).toBe('renew-in-wallet')
    expect(renewFix('dg', 'testnet')).toBe('renew-either')
    expect(renewFix(null, 'testnet')).toBe('renew-either')
    expect(renewFix(null, 'mainnet')).toBe('renew-key')
    expect(renewFix(null, 'devnet')).toBe('renew-key')
    // A wallet's older unlimited key is replaced with the master key, which disables it.
    expect(renewsInWallet(null, 'testnet', true)).toBe(false)
    expect(renewsInWallet('passkey', 'testnet', true)).toBe(true)
    expect(renewFix(null, 'testnet', true)).toBe('renew-key')
    expect(fundsNotice(fundsState(10n ** 11n, key(4_000_000_000n, 3 * DAY), NOW), null, 'testnet', true)).toMatchObject({ fix: 'renew-key' })
    expect(fundsNotice(fundsState(10n ** 11n, key(4_000_000_000n, 3 * DAY), NOW), null, 'testnet')).toMatchObject({ key: 'low:key-expiry', fix: 'renew-either' })
    expect(fundsNotice(fundsState(10n ** 11n, key(0n, 90 * DAY), NOW), 'dg', 'mainnet')).toMatchObject({ key: 'empty:key-budget', fix: 'renew-key' })
    expect(fundsNotice(fundsState(BigInt(LOW_BALANCE_CREDITS - 1), null, NOW), null, 'testnet')).toMatchObject({ fix: 'top-up' })
  })
})

describe('keyOriginLabel names where this browser’s key came from (plan item 10)', () => {
  it('names each origin, a pasted key, a wallet’s older code and a key registered here', () => {
    expect(keyOriginLabel(null, null, false)).toBeNull()
    expect(keyOriginLabel('session', null, true)).toBe('A pasted key (this tab only)')
    expect(keyOriginLabel('vault', 'app-connect', false)).toBe('Your Dash wallet (App Connect)')
    expect(keyOriginLabel('vault', 'dg', false)).toBe('Handed over by dg on your computer')
    expect(keyOriginLabel('vault', 'passkey', false)).toBe('Restored from a passkey')
    expect(keyOriginLabel('vault', null, true)).toBe("A wallet's older code (DashConnect)")
    expect(keyOriginLabel('vault', undefined, false)).toBe('Registered here with your recovery phrase or identity file')
    expect(keyOriginLabel('vault', 'hardware', true)).toBe('Stored in this browser')
  })
})

describe('affordability compares what Platform needs available, not the estimate (D-012)', () => {
  // QA B-BUDGET3: an issue estimated at 0.000585 DASH, a key with 0.0009 left, refused on chain
  // because Drive required 100,224,000 credits from the key's budget.
  const issue = previewCreate('issue', { title: 'bob budget issue' })
  const key = { remaining: 90_000_000n, total: 90_000_000n, expiresAt: null }
  it('blocks the write QA saw refused, before signing', () => {
    expect(issue.credits).toBeLessThan(200_000_000)
    expect(affordability(issue, 10n ** 11n, key)).toMatchObject({ ok: false, blocker: 'key-budget' })
  })
  it('names the shortfall against the requirement', () => {
    const r = affordability(issue, 10n ** 11n, key)
    expect(r.ok ? 0n : r.shortfall).toBe(BigInt(issue.admit.budget) - 90_000_000n)
  })
  it('blocks a balance that covers the charge but not the requirement (QA B-LOWBAL)', () => {
    // 111,153,640 credits left; Drive required 137,618,340 for the next issue.
    expect(affordability(issue, 111_153_640n)).toMatchObject({ ok: false, blocker: 'balance' })
  })
  it('passes when both cover the requirement', () => {
    expect(affordability(issue, 10n ** 11n, { remaining: 5_000_000_000n, total: 5_000_000_000n, expiresAt: null })).toEqual({ ok: true })
  })
})

describe('nextFundsChange wakes the pill when the key expires (D-042)', () => {
  it('is the 7-day mark first, then the expiry, then nothing', () => {
    const at = NOW + 30 * DAY
    const k = { remaining: 1n, total: 1n, expiresAt: at }
    expect(nextFundsChange(k, NOW)).toBe(at - 7 * DAY)
    expect(nextFundsChange(k, at - DAY)).toBe(at)
    expect(nextFundsChange(k, at + 1)).toBeNull()
    expect(nextFundsChange(null, NOW)).toBeNull()
  })
  it('the state it wakes to is empty / key-expiry', () => {
    const k = { remaining: 5n, total: 5n, expiresAt: NOW + 1000 }
    expect(fundsState(10n ** 11n, k, NOW).level).toBe('low')
    expect(fundsState(10n ** 11n, k, NOW + 1000)).toMatchObject({ level: 'empty', reason: 'key-expiry' })
  })
})

describe('spend ledger', () => {
  const row = (at: number, estimate: number, actual: number | null, repo = 'R'): SpendRow => ({
    at,
    identityId: 'I',
    network: 'devnet',
    kind: 'create:issue',
    repo,
    documentId: String(at),
    estimateCredits: estimate,
    actualCredits: actual,
  })
  it('flags a >25 % miss only', () => {
    expect(estimateMissed(row(1, 100, 124))).toBe(false)
    expect(estimateMissed(row(1, 100, 126))).toBe(true)
    expect(estimateMissed(row(1, 100, null))).toBe(false)
  })
  it('summarizes month, all-time and per repo, counting refunds negative', () => {
    const now = new Date(2026, 8, 20).getTime()
    const rows = [row(new Date(2026, 7, 1).getTime(), 50, 60, 'A'), row(now - 1000, 50, 40, 'B'), row(now, -20, -23, 'B')]
    const s = summarize(rows, now)
    expect(s.allTime).toBe(77)
    expect(s.thisMonth).toBe(17)
    expect(s.byRepo).toEqual([
      { repo: 'A', credits: 60, writes: 1 },
      { repo: 'B', credits: 17, writes: 2 },
    ])
  })
  it('reconciles against the balance change since the baseline, signed as the balance moved (QW2-019)', () => {
    // 120 left the balance; the ledger explains 100: 20 went elsewhere.
    expect(reconcile(100, 1000n, 880n)).toEqual({ balanceChange: -120, unexplained: -20 })
    expect(reconcile(100, null, 880n)).toBeNull()
    // A 1000-credit top-up made here, and a 30-credit write: the balance grew by 970, all explained.
    expect(reconcile(30 - 1000, 1000n, 1970n)).toEqual({ balanceChange: 970, unexplained: 0 })
    // The same top-up made elsewhere: credited, not in the ledger.
    expect(reconcile(30, 1000n, 1970n)).toEqual({ balanceChange: 970, unexplained: 1000 })
  })
  it('keeps top-ups out of the spend totals (QW2-019)', () => {
    const topUp: SpendRow = { ...row(5, 0, -1000, 'X'), kind: 'identity:topup', repo: null }
    const s = summarize([row(1, 50, 60, 'A'), topUp])
    expect(s.allTime).toBe(60)
    expect(s.writes).toBe(1)
    expect(s.credited).toBe(1000)
    expect(s.byRepo).toEqual([{ repo: 'A', credits: 60, writes: 1 }])
  })
  it('judges a write against its preview range, and a refund against its promise (QW-043)', () => {
    const ranged = (min: number, max: number, actual: number): SpendRow => ({ ...row(1, max, actual), estimateMinCredits: min })
    // A star previewed 19.4M-61.4M (first-write reads unanswered) and charged 19.4M: not a miss.
    expect(estimateMissed(ranged(19_400_000, 61_400_000, 19_400_000))).toBe(false)
    expect(estimateMissed(ranged(19_400_000, 61_400_000, 14_000_000))).toBe(true)
    expect(estimateMissed(ranged(19_400_000, 61_400_000, 80_000_000))).toBe(true)
    // A refund promised at least 20M: 81.8M back is not a miss, 10M is.
    expect(estimateMissed(row(1, -20_000_000, -81_800_000))).toBe(false)
    expect(estimateMissed(row(1, -20_000_000, -10_000_000))).toBe(true)
  })
  it('reconciles only a balance read from Platform after the last row (not a reload’s kept balance)', () => {
    // Unsorted on purpose: the last row is the latest, wherever it sits.
    const rows = [row(300, 50, 55), row(100, 50, 60)]
    const at = (readAt: number | null, credits: bigint | null = 885n) => ({ credits, readAt })
    // A reload shows the kept session's balance (no read yet): its gap is the writes it predates.
    expect(balanceSettled(at(null), rows)).toBe(false)
    // Read before the last row landed: that write is not in it yet.
    expect(balanceSettled(at(299), rows)).toBe(false)
    expect(balanceSettled(at(300), rows)).toBe(true)
    expect(balanceSettled(at(300, null), rows)).toBe(false)
    expect(balanceSettled(at(null), [])).toBe(false)
    expect(balanceSettled(at(1), [])).toBe(true)
  })
  it('does not reconcile while a write is measuring, or a balance a charged write started from', () => {
    const rows = [
      { ...row(100, 50, 60), balanceBefore: '1000' },
      { ...row(200, 50, 55), balanceBefore: '940' },
      // A write the measurement never saw move (no charge known): its "before" says nothing.
      { ...row(250, 50, null), balanceBefore: '885' },
    ]
    expect(balanceSettled({ credits: 885n, readAt: 300 }, rows)).toBe(true)
    expect(balanceSettled({ credits: 885n, readAt: 300, measuring: true }, rows)).toBe(false)
    // A node one write behind answers 940 even when read after the last row (e.g. a new tab).
    expect(balanceSettled({ credits: 940n, readAt: 300 }, rows)).toBe(false)
    expect(balanceSettled({ credits: 1000n, readAt: 300 }, rows)).toBe(false)
  })
})

describe('the top-up sheet\'s coverage line (QW2-035)', () => {
  const dash = (c: number): string => String(c / 1e11)
  it('counts what can be spent now, not the key budget', () => {
    // LOW: 0.005395 DASH balance under a 0.05 DASH key budget, an issue at 0.001212.
    const spendable = fundsState(539_500_000n, { remaining: 5_000_000_000n, total: 5_000_000_000n, expiresAt: null }).spendable
    expect(issueCoverage(spendable, 121_200_000, dash)).toBe('About 0.001212 DASH covers an issue; what you can spend now covers about 4.')
  })
  it('says when it covers none, or one, and omits the count while the balance is unread', () => {
    expect(issueCoverage(100_000_000n, 121_200_000, dash)).toMatch(/does not cover one\.$/)
    expect(issueCoverage(130_000_000n, 121_200_000, dash)).toMatch(/covers about one\.$/)
    expect(issueCoverage(null, 121_200_000, dash)).toBe('About 0.001212 DASH covers an issue.')
  })
})

describe('sheetFunds: the top-up sheet recomputed once the funds change', () => {
  // The re-walk's sheet: opened at 0.009823 DASH, short by 0.001746 (the write needs 0.011569).
  const opened = 982_300_000n
  const shortfall = 174_600_000n
  const need = 1_156_900_000n

  it('before a top-up or a fresh read: what it opened with, even if the session balance moved', () => {
    expect(sheetFunds({ shortfall, need, balance: opened, toppedUp: null, fresh: null })).toEqual({ balance: opened, shortfall, after: null })
    // A refusal measured on Platform's balance while the session's read is stale-high: still short.
    expect(sheetFunds({ shortfall, need, balance: 5_000_000_000n, toppedUp: null, fresh: null }).after).toBeNull()
  })

  it("a top-up that covers it: covered, no shortfall, the top-up's balance while the session's read is behind", () => {
    expect(sheetFunds({ shortfall, need, balance: opened, toppedUp: 2_173_000_000n, fresh: 'landed' })).toEqual({ balance: 2_173_000_000n, shortfall: undefined, after: 'covered' })
  })

  it('a top-up that falls short: what the write still needs', () => {
    expect(sheetFunds({ shortfall, need, balance: 1_000_000_000n, toppedUp: null, fresh: 'landed' })).toEqual({ balance: 1_000_000_000n, shortfall: 156_900_000n, after: null })
  })

  it('the larger of the session balance and the top-up answer', () => {
    expect(sheetFunds({ shortfall, need, balance: 3_000_000_000n, toppedUp: 2_173_000_000n, fresh: 'landed' }).balance).toBe(3_000_000_000n)
  })

  it("no known requirement (an empty balance, a refusal without figures): the new balance and a retry", () => {
    expect(sheetFunds({ balance: 0n, toppedUp: 2_173_000_000n, fresh: 'landed' })).toEqual({ balance: 2_173_000_000n, shortfall: undefined, after: 'read' })
    expect(sheetFunds({ balance: 0n, toppedUp: null, fresh: null })).toEqual({ balance: 0n, shortfall: undefined, after: null })
  })

  it('a fresh read alone moves the sheet on only when it knows the requirement', () => {
    expect(sheetFunds({ balance: 0n, toppedUp: null, fresh: 'reread' })).toEqual({ balance: 0n, shortfall: undefined, after: null })
    expect(sheetFunds({ shortfall, need, balance: 2_173_000_000n, toppedUp: null, fresh: 'reread' }).after).toBe('covered')
  })
})
