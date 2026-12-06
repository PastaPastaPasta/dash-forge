/**
 * The "get test DASH" links of a funding screen (`lib/faucets.ts`): the first faucet as the main
 * link, any others as "or from <host>". Nothing on mainnet (no links given).
 */

import { ACTIVE_NETWORK } from '@/lib/constants'
import { ExternalLink } from 'lucide-react'
import { buttonClass } from '@/components/ui/button'
import { FAUCET_REQUEST_DASH, faucetFillUrl, faucetHost } from '@/lib/faucets'

const LINK = 'text-forge-700 underline dark:text-forge-400'

export function FaucetLinks({ urls, suffix = '' }: { urls: readonly string[]; suffix?: string }): JSX.Element | null {
  const [first, ...others] = urls
  if (first === undefined) return null
  return (
    <p className="text-center text-dense" data-testid="faucet-links">
      <a href={first} target="_blank" rel="noreferrer noopener" className={LINK}>
        Get test DASH from the {ACTIVE_NETWORK.key} faucet
      </a>
      {suffix}
      {others.map((url) => (
        <span key={url}>
          {' '}
          or{' '}
          <a href={url} target="_blank" rel="noreferrer noopener" className={LINK}>
            {faucetHost(url)}
          </a>
        </span>
      ))}
    </p>
  )
}

/**
 * The one-tap funding button: `url`'s faucet opened with `address` and `amountDash` filled in
 * ({@link FAUCET_REQUEST_DASH}, enough for a new identity's whole walk, unless given).
 */
export function FaucetButton({ url, address, amountDash = FAUCET_REQUEST_DASH }: { url: string; address: string; amountDash?: number }): JSX.Element {
  return (
    <div className="space-y-1" data-testid="faucet-button">
      <a
        href={faucetFillUrl(url, address, amountDash)}
        target="_blank"
        rel="noreferrer noopener"
        className={`${buttonClass({ variant: 'primary' })} w-full gap-1.5`}
      >
        Get free test DASH <ExternalLink className="h-3.5 w-3.5" aria-hidden />
        <span className="sr-only"> (opens {faucetHost(url)} in a new tab)</span>
      </a>
      <p className="text-center text-[12px] text-anvil-500 dark:text-anvil-400">Opens {faucetHost(url)} with your deposit address and {amountDash} test DASH filled in.</p>
    </div>
  )
}
