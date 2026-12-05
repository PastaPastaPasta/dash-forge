'use client'

import { Author } from '@/components/author'
import { useOwnerName } from '@/components/org/owner-name'

/**
 * A repo owner's pill: its DPNS name, else an organization's own name, else its short id. The
 * repo header checks that name for look-alikes (TS-24) on the same page, from the same cached reads.
 */
export function OwnerAuthor({ ownerId, link = true, className }: { ownerId: string; link?: boolean; className?: string }): JSX.Element {
  return <Author identityId={ownerId} fallbackName={useOwnerName(ownerId).orgName} link={link} className={className} />
}
