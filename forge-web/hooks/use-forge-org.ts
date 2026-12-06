'use client'

/**
 * An organization's Forge room while its page is open (docs/design/organizations.md §12.3 client
 * duties): read every few seconds; when the signed-in member holds a phrase that takes part in a
 * pending change, its next step is posted (ceremony, key change, signatures, finishing). Closing
 * the page pauses; opening it again continues from what Platform shows.
 */

import { useEffect, useRef, useState } from 'react'

import { useAuth } from '@/contexts/auth-context'
import { refreshOrgs } from '@/hooks/use-orgs'
import { useOrgKey } from '@/hooks/use-org-key'
import { DEFAULT_NETWORK, NETWORKS } from '@/lib/constants'
import { orgNetworkName } from '@/lib/org/gate'
import { advance, keyChangeViews, readForgeOrg, type ForgeOrgRead, type GrowContext, type KeyChangeView } from '@/lib/org/grow-service'
import { orgPortFor } from '@/lib/org/service'
import { ensureSdk } from '@/lib/sdk'
import { errorMessage } from '@/lib/utils'

const POLL_MS = 6_000
const AGAIN_MS = 1_500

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
  // The key opened (an unlock in place): take the next step now, not at the next read.
  useEffect(() => {
    if (key.state === 'ready') wake.current()
  }, [key.state])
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
        const takesPart = signer !== null && fresh.changes.some((c) => c.body.members.includes(signer.identityId) || c.authorIdentity === signer.identityId)
        if (takesPart && k.state === 'ready' && signer !== null) {
          const phrase = await k.existing()
          if (phrase !== null && !cancelled) {
            const ctx: GrowContext = { ...base, forge, auth: signer }
            setWorking(true)
            const { openPhrase } = await import('@/lib/org/grow-service')
            again = await advance(ctx, fresh, openPhrase(phrase), { pointer: (id, p) => k.pointer(id, p), onRecord: () => refreshOrgs() })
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
