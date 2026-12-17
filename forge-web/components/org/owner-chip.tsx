'use client'

import Link from 'next/link'
import { Users } from 'lucide-react'

import { useAuth } from '@/contexts/auth-context'
import { useAsync } from '@/hooks/use-async'
import { ORGS_ON, useOrgRecords } from '@/hooks/use-orgs'
import { useSdk } from '@/hooks/use-sdk'
import { DEFAULT_NETWORK, NETWORKS } from '@/lib/constants'
import { orgNetworkName } from '@/lib/org/gate'
import { detectOwnerKind, type OwnerKind } from '@/lib/org/identity'
import { isIdentityId, shortId } from '@/lib/utils'
import { shortIdentity } from '@/lib/view/format'
import type { EvoSDK } from '@dashevo/evo-sdk'

const kinds = new Map<string, Promise<OwnerKind>>()

function ownerKind(sdk: EvoSDK, ownerId: string): Promise<OwnerKind> {
  let k = kinds.get(ownerId)
  const forge = NETWORKS[DEFAULT_NETWORK].v2
  if (k === undefined) {
    k = forge === null ? Promise.resolve({ kind: 'person' } as const) : detectOwnerKind(sdk, forge, ownerId, orgNetworkName())
    kinds.set(ownerId, k)
    k.catch(() => kinds.delete(ownerId))
  }
  return k
}

/** How many members sign for an organization, in words: "1 signer", "2 of 3 signers needed". */
export function signersText(threshold: number, size: number): string {
  return size === 1 ? '1 signer' : `${threshold} of ${size} signers needed`
}

export function ownerChipText(kind: OwnerKind | null, connected: { threshold: number; size: number } | null): string | null {
  if (connected) return `Organization · ${signersText(connected.threshold, connected.size)}`
  if (kind?.kind === 'org') return `Organization · ${signersText(kind.threshold, kind.size)}`
  if (kind?.kind === 'multisig') return 'Multisig'
  return null
}

/** The organization's name for its owner pill, unless it is only its id (a label dg or Forge fell back to). */
export function orgOwnerName(name: string | null, ownerId: string): string | null {
  const n = name?.trim()
  if (!n || isIdentityId(n) || n === shortIdentity(ownerId) || n === shortId(ownerId)) return null
  return n
}

export interface OwnerKindView {
  readonly text: string | null
  readonly connected: boolean
  readonly isOrg: boolean
  /** The organization's name: its connected label, else its profile's display name. */
  readonly name: string | null
  /** Made in Forge, so its members never connect it with a multisig invite (null while unknown). */
  readonly forgeMade: boolean | null
}

const NOT_ORG: OwnerKindView = { text: null, connected: false, isOrg: false, name: null, forgeMade: null }

/** With `read: false`, only a kind this tab already holds (a connected organization's record) answers: nothing is read. */
export function useOwnerKind(ownerId: string, { read = true }: { read?: boolean } = {}): OwnerKindView {
  const records = useOrgRecords()
  const record = records.find((r) => r.orgId === ownerId) ?? null
  const { sdk, ready } = useSdk()
  const kind = useAsync(() => ownerKind(sdk!, ownerId), [ownerId, ready], { enabled: ORGS_ON && read && ready && sdk !== null && record === null })
  if (!ORGS_ON) return NOT_ORG
  const text = ownerChipText(kind.data, record ? { threshold: record.threshold, size: record.members.length } : null)
  if (record !== null) return { text, connected: true, isOrg: true, name: record.label || null, forgeMade: record.room === record.orgId }
  const k = kind.data
  return {
    text,
    connected: false,
    isOrg: text !== null,
    name: k?.kind === 'org' || k?.kind === 'multisig' ? k.name : null,
    forgeMade: k === null ? null : k.kind === 'org' ? k.forgeMade : false,
  }
}

export function OwnerChip({ ownerId }: { ownerId: string }): JSX.Element | null {
  const { text } = useOwnerKind(ownerId)
  return text === null ? null : <OrgChipLink ownerId={ownerId} text={text} />
}

/** The chip itself, linking to the organization's page: for a page that knows the text already. */
export function OrgChipLink({ ownerId, text }: { ownerId: string; text: string }): JSX.Element {
  return (
    <Link
      href={`/org/?id=${encodeURIComponent(ownerId)}`}
      data-testid="owner-chip"
      className="inline-flex items-center gap-1 rounded-full border border-anvil-300 px-2 py-0.5 text-[12px] text-anvil-700 hover:bg-anvil-100 dark:border-anvil-700 dark:text-anvil-200 dark:hover:bg-anvil-800"
    >
      <Users className="h-3 w-3" aria-hidden /> {text}
    </Link>
  )
}

/**
 * The repo page's hint for a signed-in member of a multisig-made organization not connected here.
 * Members of a Forge-made one find it by themselves, and a visitor has nothing to connect.
 */
export function OrgConnectNote({ ownerId }: { ownerId: string }): JSX.Element | null {
  const { identity } = useAuth()
  const { isOrg, connected, forgeMade } = useOwnerKind(ownerId)
  if (!isOrg || connected || forgeMade !== false || identity === null) return null
  return (
    <p className="mt-2 text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="org-connect-note">
      An organization owns this repository.{' '}
      <Link href={`/org/?id=${encodeURIComponent(ownerId)}`} className="underline">
        Member? Connect it
      </Link>{' '}
      to sign its requests.
    </p>
  )
}

export function OrgManagesAccess({ what = 'access' }: { what?: 'access' | 'details' }): JSX.Element {
  return (
    <p className="text-dense text-anvil-600 dark:text-anvil-300" data-testid="org-manages-access">
      {what === 'access' ? "The organization's members manage access to this repository." : "The organization's members edit these details."}
    </p>
  )
}
