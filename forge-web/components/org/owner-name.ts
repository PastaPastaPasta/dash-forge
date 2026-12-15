'use client'

import { orgOwnerName, useOwnerKind } from '@/components/org/owner-chip'
import { useSettledDpnsName } from '@/hooks/use-dpns-name'

export interface OwnerName {
  /** The owner's DPNS name: undefined while it is read, null when there is none. */
  readonly dpns: string | null | undefined
  /** An organization's own name, only once DPNS has none: it never stands in for a DPNS name still being read. */
  readonly orgName: string | null
  /** The name the repo header shows the owner by, or null for its short id. */
  readonly name: string | null
}

/**
 * The repo owner's name as the header shows it, from the same cached reads as its owner pill and
 * chip. The organization read waits until DPNS has no name, so a list of owners with DPNS names
 * reads nothing more, and each other owner is read once per tab.
 */
export function useOwnerName(ownerId: string): OwnerName {
  const dpns = useSettledDpnsName(ownerId)
  const chosen = orgOwnerName(useOwnerKind(ownerId, { read: dpns === null && ownerId !== '' }).name, ownerId)
  const orgName = dpns === null ? chosen : null
  return { dpns, orgName, name: dpns ?? orgName }
}
