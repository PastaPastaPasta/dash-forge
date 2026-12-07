'use client'

/**
 * This browser's key, in words (QW-048): what is left of its budget and when it expires. The funds
 * pill only has room for a 2 px bar and a hover title, which a phone never shows, so the account
 * menu and the top-up sheet carry this line. Nothing for a key without limits (a pasted key or a
 * wallet's), which has neither.
 */

import { creditsToDash } from '@/lib/sdk/cost'
import { FiatNote } from '@/components/ui/fiat-note'
import { KeyRound } from 'lucide-react'
import { useAuth } from '@/contexts/auth-context'
import { creditsAsDash, formatDate } from '@/lib/view/format'
import { keyBudgetWords } from '@/lib/view/funds'
import { cn } from '@/lib/utils'

/** `balance`: the balance to price against, when the caller knows a newer one than the session's (a top-up just landed). */
export function KeyFundsLine({ className, balance: known }: { className?: string; balance?: string | null }): JSX.Element | null {
  const { keyLimits, funds, balance: session } = useAuth()
  const balance = known === undefined ? session : known
  if (keyLimits === null || (keyLimits.total === null && keyLimits.expiresAt === null)) return null
  const warn = funds?.reason === 'key-budget' || funds?.reason === 'key-expiry'
  // A budget above the balance is not all spendable (QW2-035: "0.05 of 0.05 DASH left" beside a
  // 0.0054 DASH balance): say the balance caps it, in the words Settings and the pill use.
  const budget = keyBudgetWords(keyLimits, balance, creditsAsDash)
  return (
    <p
      data-testid="key-funds-line"
      className={cn('flex items-start gap-1.5 text-[12px]', warn ? 'text-caution-700 dark:text-caution-400' : 'text-anvil-500 dark:text-anvil-400', className)}
    >
      <KeyRound className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
      <span>
        This browser&apos;s key: {budget ? <>
          <KeyBudgetText remaining={keyLimits.remaining} total={keyLimits.total} /> budget left
          {budget.cap ? <>, {budget.cap}<FiatNote dash={creditsToDash(Number(balance))} balance /></> : null}
          {keyLimits.expiresAt !== null ? ', ' : ''}
        </> : null}
        {keyLimits.expiresAt !== null ? `expires ${formatDate(keyLimits.expiresAt)}` : null}
      </span>
    </p>
  )
}

/** Price the remaining budget once, including its mainnet equivalent on test networks. */
export function KeyBudgetText({ remaining, total }: { remaining: bigint | null; total: bigint | null }): JSX.Element | null {
  if (total === null) return null
  return <>
    {remaining === null ? '?' : <>{creditsAsDash(Number(remaining))} DASH<FiatNote dash={creditsToDash(Number(remaining))} /></>}
    {' of '}{creditsAsDash(Number(total))} DASH
  </>
}
