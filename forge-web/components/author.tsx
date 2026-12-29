'use client'

/**
 * Author — an identity pill that lazily reverse-resolves the DPNS name and links to the
 * identity's profile. Wraps the {@link IdentityPill} signature element; the name resolution is
 * cache-backed (see lib/view/dpns) so repeated authors on a page resolve once.
 */

import Link from 'next/link'
import { IdentityPill } from '@/components/ui/identity-pill'
import { useDpnsName } from '@/hooks/use-dpns-name'
import { DEFAULT_NETWORK } from '@/lib/constants'
import { cachedDpnsName } from '@/lib/view/dpns'
import { identityHref } from '@/lib/view/profile-links'
import { BotBadge, useBotOperator } from '@/components/bot-badge'

export function Author({
  identityId,
  link = true,
  className,
  fallbackName,
  nameOnly,
  seenName,
}: {
  identityId: string
  link?: boolean
  className?: string
  /** See {@link IdentityPill}: the short id only while no name shows. */
  nameOnly?: boolean
  /** A self-chosen name (an organization's) shown, unlike a DPNS name, when the identity has none. */
  fallbackName?: string | null
  /** The DPNS name this browser last showed for the identity, until it is read again. */
  seenName?: string
}): JSX.Element {
  const read = useDpnsName(identityId)
  // A read that found no name (cached as null) drops the one seen before.
  const dpns = read ?? (seenName !== undefined && cachedDpnsName(DEFAULT_NETWORK, identityId) !== null ? seenName : undefined)
  const chosen = dpns === undefined ? fallbackName || undefined : undefined
  const name = dpns ?? chosen
  // Inside a thread's bot scope only: a verified bot carries a badge.
  const operator = useBotOperator(identityId)

  const pill = <IdentityPill identityId={identityId} name={name} chosenName={chosen !== undefined} nameOnly={nameOnly} className={className} />
  const shown = !link ? (
    pill
  ) : (
    <Link href={identityHref(identityId)} className="hit-area inline-flex min-w-0 max-w-full rounded-full">
      {pill}
    </Link>
  )
  if (operator === undefined) return shown
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1">
      {shown}
      <BotBadge operator={operator} />
    </span>
  )
}
