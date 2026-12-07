'use client'

import type { EvoSDK } from '@dashevo/evo-sdk'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import { useContext, useRef, useState } from 'react'

import { useAuth } from '@/contexts/auth-context'
import { ORGS_ON, refreshOrgs, useOrgRecords, useOrgView } from '@/hooks/use-orgs'
import { newRequestCost, orgChangeCost, writesCost, type OrgCost } from '@/lib/org/cost'
import { useOrgWriteGuard } from './use-org-guard'
import type { CostPreview } from '@/lib/sdk'
import { authSdk } from '@/lib/sdk/facade'
import { affordability } from '@/lib/view/funds'
import { creditsAsDash } from '@/lib/view/format'
import { DEFAULT_NETWORK, NETWORKS } from '@/lib/constants'
import { ceremonyStateOf, createRequest, isForgeRoom, openNonces, orgPortFor, requestLink, type CreateRequestInput, type LaterSpec } from '@/lib/org/service'
import { consentBeforeGrant } from '@/lib/org/actions'
import { soloWrites } from '@/lib/org/grow-service'
import { orgNetworkName } from '@/lib/org/gate'
import type { WriteSpec } from '@/lib/org/transition'
import { useOrgKey } from '@/hooks/use-org-key'
import { unlockedFor, type OrgRecord, type Unlocked } from '@/lib/org/store'
import { ensureSdk } from '@/lib/sdk'
import { syncedMemberKey } from './org-key-unlock'
import { UnlockDialog } from './unlock-dialog'

export class UnlockCancelled extends Error {
  constructor() {
    super('Unlock cancelled; nothing was sent.')
    this.name = 'UnlockCancelled'
  }
}

export interface OrgRequester {
  readonly record: OrgRecord | null
  readonly dialog: JSX.Element | null
  /**
   * Who pays for a change of `parts` writes the organization pays `writes` for: a request's
   * proposals and signatures by the member, or a 1-of-1 organization's writes by the organization
   * and `own` (the member's own writes, if any) by the member ({@link orgChangeCost}).
   */
  cost(parts: number, writes: CostPreview, own?: CostPreview): OrgCost
  /** `cost`: as its confirm showed; a 1-of-1 organization's member part is checked against it, the organization's balance against the writes as built. */
  submit(build: (sdk: EvoSDK) => Promise<CreateRequestInput | null>, intent?: string, cost?: OrgCost): Promise<boolean>
  /** A 1-of-1 organization made in Forge: owner actions are signed and sent at once (§12.5). */
  readonly solo: boolean
}

export function useOrgRequester(ownerId: string | null): OrgRequester {
  const router = useContext(AppRouterContext)
  const records = useOrgRecords()
  const record = ORGS_ON && ownerId ? (records.find((r) => r.orgId === ownerId) ?? null) : null
  const { signer } = useAuth()
  const guard = useOrgWriteGuard()
  const { view } = useOrgView(ownerId ?? '')
  const needsMember = signer !== null && view !== null && !view.members.some((m) => m.ownerId === signer.identityId)
  const orgKey = useOrgKey()
  const [asking, setAsking] = useState(false)
  // Each ask mounts a fresh dialog; `slotLacksKey`: the synced settings were read and don't hold this key.
  const [ask, setAsk] = useState({ n: 0, slotLacksKey: false })
  const waiter = useRef<{ resolve: (u: Unlocked) => void; reject: (e: Error) => void } | null>(null)

  const unlock = async (r: OrgRecord): Promise<Unlocked> => {
    const known = unlockedFor(r.authPub)
    if (known) return known
    // An organization made in Forge: the member phrase is in the synced `org` slot, never typed (§12.2).
    // Otherwise the dialog: a locked tab unlocks in place first, then signs with that synced key.
    let slotLacksKey = false
    if (isForgeRoom(r) && orgKey.state === 'ready') {
      const synced = await syncedMemberKey(orgKey, r)
      if (synced !== null) return synced
      slotLacksKey = true
    }
    return new Promise<Unlocked>((resolve, reject) => {
      waiter.current = { resolve, reject }
      setAsk((a) => ({ n: a.n + 1, slotLacksKey }))
      setAsking(true)
    })
  }

  const submit = async (build: (sdk: EvoSDK) => Promise<CreateRequestInput | null>, intent?: string, cost?: OrgCost): Promise<boolean> => {
    const forge = NETWORKS[DEFAULT_NETWORK].v2
    if (record === null || forge === null) throw new Error('connect the organization first')
    const sdk = await ensureSdk(DEFAULT_NETWORK)
    const input = await build(sdk)
    if (input === null) return false
    const state = ceremonyStateOf(record.orgId)
    const solo = isForgeRoom(record) && view !== null && view.roster.threshold === 1 && state !== null
    if (!guard(solo && cost ? cost.member : newRequestCost(input.specs.length, needsMember), 'ask the co-signers') || signer === null) {
      throw new Error('Sign in to Forge first: requests are posted with your own identity.')
    }
    if (solo) await orgCovers(sdk, record, writesCost(input.specs.map((x) => ('after' in x ? (x as LaterSpec).after(input.specs.map(() => record.orgId)) : (x as WriteSpec)))))
    const u = await unlock(record)
    if (solo) {
      // 1 of 1: signed with the member's key and sent at once, no co-signers (§12.5).
      const auth = signer
      const specs = input.specs.map((x) => ('after' in x ? (ids: readonly string[]) => (x as LaterSpec).after(ids) : (x as WriteSpec)))
      await soloWrites({ sdk, port: orgPortFor(sdk, forge), forge, network: orgNetworkName(), auth }, record.orgId, state, view.roster.cid, u, specs, {
        held: openNonces(view),
        before: async (spec) => {
          if (spec.action === 'create') await consentBeforeGrant(sdk, forge, auth, record.orgId, spec.documentType, spec.data)
        },
      })
      refreshOrgs()
      const first = input.specs[0]
      const repoName = first && !('after' in first) && first.documentType === 'repo' && first.action === 'create' ? String(first.data['name'] ?? '') : ''
      const href = repoName ? `/repo/?owner=${encodeURIComponent(record.orgId)}&name=${encodeURIComponent(repoName)}&created=1` : `/org/?id=${encodeURIComponent(record.orgId)}`
      if (router) router.push(href)
      else window.location.assign(`${process.env.NEXT_PUBLIC_BASE_PATH || ''}${href}`)
      return true
    }
    const id = await createRequest(sdk, record, u, input, { network: DEFAULT_NETWORK, forge, auth: signer, ...(intent ? { intent } : {}) })
    refreshOrgs()
    const href = `${requestLink(record.orgId, id)}&sent=1`
    if (router) router.push(href)
    else window.location.assign(`${process.env.NEXT_PUBLIC_BASE_PATH || ''}${href}`)
    return true
  }

  const dialog =
    record === null ? null : (
      <UnlockDialog
        key={ask.n}
        open={asking}
        record={record}
        orgKey={orgKey}
        slotLacksKey={ask.slotLacksKey}
        onClose={() => {
          setAsking(false)
          waiter.current?.reject(new UnlockCancelled())
          waiter.current = null
        }}
        onUnlocked={(u) => {
          setAsking(false)
          waiter.current?.resolve(u)
          waiter.current = null
        }}
      />
    )
  // As `submit` decides: without the key ceremony's state it posts a request instead.
  const solo = record !== null && isForgeRoom(record) && view?.roster.threshold === 1 && ceremonyStateOf(record.orgId) !== null
  return { record, dialog, submit, solo, cost: (parts, writes, own) => orgChangeCost(solo, parts, writes, { member: needsMember, ...(own ? { own } : {}) }) }
}

/** Refuses, before anything is signed, a 1-of-1 organization's change its balance can't pay for; an unread balance never blocks. */
async function orgCovers(sdk: EvoSDK, record: OrgRecord, need: CostPreview): Promise<void> {
  const balance = await authSdk(sdk)
    .identities.balance(record.orgId)
    .catch(() => undefined)
  if (balance === undefined) return
  const a = affordability(need, BigInt(balance))
  if (a.ok) return
  throw new Error(
    `${record.label}'s balance (${creditsAsDash(Number(balance))} DASH) doesn't cover this change: it needs ${creditsAsDash(Number(a.shortfall))} DASH more. Nothing was sent. Top up ${record.label} with its identity ID, ${record.orgId}, from a wallet with identity support, then try again.`,
  )
}
