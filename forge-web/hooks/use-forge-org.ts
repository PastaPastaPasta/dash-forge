'use client'

/**
 * An organization's Forge room while its page is open (docs/design/organizations.md §12.3 client
 * duties): read every few seconds; for a pending change this member approved in this tab (Join or
 * Approve, each shown with its cost), its next step is posted (ceremony, key change, signatures,
 * finishing). Closing the page pauses; opening it again shows Approve to continue from what
 * Platform shows. An unlock alone spends nothing.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'

import { useAuth } from '@/contexts/auth-context'
import { refreshOrgs } from '@/hooks/use-orgs'
import { useOrgKey } from '@/hooks/use-org-key'
import { DEFAULT_NETWORK, NETWORKS } from '@/lib/constants'
import { orgNetworkName } from '@/lib/org/gate'
import { advance, keyChangeViews, readForgeOrg, type ForgeOrgRead, type GrowContext, type KeyChangeView } from '@/lib/org/grow-service'
import { orgPortFor } from '@/lib/org/service'
import { lockGeneration } from '@/lib/org/store'
import { ensureSdk } from '@/lib/sdk'
import { errorMessage } from '@/lib/utils'

const POLL_MS = 6_000
const AGAIN_MS = 1_500

/** The changes this tab's member approved (pressed Join or Approve): in memory, so a reload asks again. */
const approved = new Set<string>()
const approvals = new Set<() => void>()
const approvalKey = (orgId: string, change: string, identityId: string): string => `${orgId}|${change}|${identityId}`

/** This tab's member approved `change`: its tab may now spend on the steps of it. */
export function approveChange(orgId: string, change: string, identityId: string): void {
  approved.add(approvalKey(orgId, change, identityId))
  for (const l of approvals) l()
}

export const isChangeApproved = (orgId: string, change: string, identityId: string): boolean => approved.has(approvalKey(orgId, change, identityId))

const onApproval = (l: () => void): (() => void) => {
  approvals.add(l)
  return () => approvals.delete(l)
}

export function useChangeApproved(orgId: string, change: string, identityId: string | null): boolean {
  return useSyncExternalStore(
    onApproval,
    () => identityId !== null && isChangeApproved(orgId, change, identityId),
    () => false,
  )
}

/** Forget this tab's approvals (tests). */
export function resetChangeApprovals(): void {
  approved.clear()
}

export interface ForgeOrgState {
  readonly read: ForgeOrgRead | null
  readonly changes: readonly KeyChangeView[]
  readonly error: string | null
  readonly working: boolean
  reload(): void
}

export function useForgeOrg(orgId: string, room: string, opts: { readonly seeds?: readonly string[]; readonly enabled?: boolean } = {}): ForgeOrgState {
  const { signer } = useAuth()
  const key = useOrgKey()
  const keyRef = useRef(key)
  keyRef.current = key
  const [read, setRead] = useState<ForgeOrgRead | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [working, setWorking] = useState(false)
  const [nudge, setNudge] = useState(0)
  const wake = useRef<() => void>(() => undefined)
  // The key opened, or this member approved a change: take the next step now, not at the next read.
  useEffect(() => {
    if (key.state === 'ready') wake.current()
  }, [key.state])
  useEffect(() => onApproval(() => wake.current()), [])
  const seeds = (opts.seeds ?? []).join(',')
  const enabled = opts.enabled !== false && orgId !== ''

  useEffect(() => {
    if (!enabled) return
    const forge = NETWORKS[DEFAULT_NETWORK].v2
    if (forge === null) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let running = false
    let woken = false
    wake.current = () => {
      if (cancelled) return
      if (running) {
        woken = true
        return
      }
      if (timer !== null) clearTimeout(timer)
      timer = null
      void run()
    }
    const run = async (): Promise<void> => {
      if (cancelled) return
      running = true
      woken = false
      let again = false
      try {
        const sdk = await ensureSdk(DEFAULT_NETWORK)
        const port = orgPortFor(sdk, forge)
        const extra = seeds === '' ? [] : seeds.split(',')
        const base = { sdk, port, network: orgNetworkName() }
        const fresh = await readForgeOrg(base, orgId, room, { seeds: signer ? [signer.identityId, ...extra] : extra })
        if (cancelled) return
        setRead(fresh)
        setError(null)
        const k = keyRef.current
        const mine = (change: string): boolean => signer !== null && isChangeApproved(orgId, change, signer.identityId)
        const takesPart = signer !== null && fresh.changes.some((c) => mine(c.id) && (c.body.members.includes(signer.identityId) || c.authorIdentity === signer.identityId))
        if (takesPart && k.state === 'ready' && signer !== null) {
          const gen = lockGeneration()
          const phrase = await k.existing()
          if (phrase !== null && !cancelled && gen === lockGeneration()) {
            const ctx: GrowContext = { ...base, forge, auth: signer }
            setWorking(true)
            const { openPhrase } = await import('@/lib/org/grow-service')
            again = await advance(ctx, fresh, openPhrase(phrase), { approved: mine, pointer: (id, p) => k.pointer(id, p), onRecord: () => refreshOrgs() })
          }
        }
      } catch (e) {
        if (!cancelled) setError(errorMessage(e))
      } finally {
        running = false
        if (!cancelled) {
          setWorking(false)
          timer = setTimeout(() => void run(), woken ? 0 : again ? AGAIN_MS : POLL_MS)
        }
      }
    }
    void run()
    return () => {
      cancelled = true
      if (timer !== null) clearTimeout(timer)
    }
  }, [orgId, room, seeds, enabled, signer, nudge])

  return { read, changes: read ? keyChangeViews(read) : [], error, working, reload: () => setNudge((n) => n + 1) }
}
