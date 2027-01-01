'use client'

import { useEffect, useRef, useState } from 'react'

import { useAuth } from '@/contexts/auth-context'
import { repoContractIds, repoKey, type RepoRef } from '@/lib/repo/contract'
import { DOC_PACK_MIRROR, deleteMirror, forgetMirrorsBy } from '@/lib/repo/pack-mirrors'
import { writeContractKind } from '@/lib/layout'
import { newIntent, type CostPreview } from '@/lib/sdk'
import { spendAction } from '@/lib/spend-toast'
import { redactSecrets } from '@/lib/redact'
import { copyableProfiles, needsPin, pinPacks, readPinStatus, repoPacks, type CopyRow, type CopySummary } from '@/lib/storage/pin-copies'
import { heldManifests, readBrowseManifests } from '@/lib/repo/packs'
import { readAboutTotals, readPackBytes, readPrivateReleaseList } from '@/lib/view/repo-facts'
import { pageReadsDone } from '@/lib/page-reads'
import { useAsync } from './use-async'
import { useSdk } from './use-sdk'
import { useStorageConfig } from './use-storage-config'
import { useWriteGuard } from './use-write-guard'

/** How long the button's own reads wait for what the page shows. */
const AFTER_PAGE_MS = 20_000

/**
 * Whether Pin has anything to keep for a public repo, signed in or not (null while reading): false
 * when every pack is kept on Platform, which stores it permanently.
 *
 * A short pack list came with the page. For a longer one, one proved sum says so for a repo with no
 * git pack on Platform; any other reads its pack list, as a pack stored elsewhere may have a copy on
 * Platform too. All wait for what the page shows.
 */
export function usePinnable(repo: RepoRef): boolean | null {
  const { sdk, ready, network } = useSdk(repoContractIds(repo))
  const state = useAsync(
    async (signal) => {
      await pageReadsDone({ maxMs: AFTER_PAGE_MS, signal })
      if (signal.aborted) return null
      const held = await heldManifests(sdk!, repo, network)
      if (held !== null) return needsPin(repoPacks(held))
      const bytes = await readPackBytes(sdk!, repo, network)
      if (bytes.external > 0 && bytes.platform === 0) return true
      return needsPin(repoPacks(await readBrowseManifests(sdk!, repo, { network })))
    },
    [ready, network, repo.repoId],
    { enabled: ready && sdk !== null && repo.visibility === 'public', weight: 'none' },
  )
  // A failed read offers Pin: its dialog reads the repo again and says what it finds.
  return state.error !== null ? true : (state.data ?? null)
}

/**
 * Whether a member's Pin on a private repo has anything to keep (null while reading), from what
 * the About card and releases list keep for the session: false when no git pack is stored outside
 * Platform and the decrypted release list holds no revision (drafts and superseded ones count, as
 * the private planner pins them). Only git packs (kind 0) are summed: other pack kinds go with the
 * same pushes, and reading them would be a new query. Without an open session it reads nothing
 * and offers Pin; a failed read offers Pin too.
 */
export function usePrivatePinnable(repo: RepoRef): boolean | null {
  const { sdk, ready, network } = useSdk(repoContractIds(repo))
  const open = repo.session !== undefined && !repo.session.closed
  const state = useAsync(
    () => Promise.all([readAboutTotals(sdk!, repo, network), readPrivateReleaseList(sdk!, repo, network)]),
    [ready, network, repoKey(repo)],
    { enabled: open && ready && sdk !== null },
  )
  if (!open || state.error !== null) return true
  if (state.data === null) return null
  const [totals, releases] = state.data
  return totals.gitPacks === null || totals.gitPacks.external > 0 || releases.current.length + releases.previous.length > 0
}

/** A public repo's pin: the signer's records against its packs, and the copy and unpin runs. */
export function usePublicPin(repo: RepoRef) {
  const { identity, signer } = useAuth()
  const { sdk, ready, network } = useSdk(repoContractIds(repo))
  const guard = useWriteGuard()
  const storage = useStorageConfig()
  const profiles = copyableProfiles(storage.config?.profiles ?? [])
  const fresh = useRef(false)
  const status = useAsync(
    async (signal) => {
      const opts = { fresh: fresh.current }
      fresh.current = false
      // Pressing Pin reads at once.
      if (!opts.fresh) await pageReadsDone({ maxMs: AFTER_PAGE_MS, signal })
      if (signal.aborted) throw new Error('no longer wanted')
      return readPinStatus(sdk!, repo, identity!, opts)
    },
    [ready, network, repo.repoId, identity ?? ''],
    { enabled: ready && sdk !== null && identity !== null && repo.visibility === 'public', weight: 'none' },
  )
  const refresh = (): void => {
    fresh.current = true
    status.reload()
  }
  const [chosen, setChosen] = useState('')
  const profile = profiles.find((p) => p.name === chosen) ?? profiles[0] ?? null
  const [rows, setRows] = useState<Record<number, CopyRow>>({})
  const [running, setRunning] = useState<'pin' | 'unpin' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [summary, setSummary] = useState<CopySummary | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const controller = useRef<AbortController | null>(null)
  const [intent] = useState(newIntent)
  useEffect(() => () => controller.current?.abort(), [])

  const contract = writeContractKind(repo.forge, DOC_PACK_MIRROR)
  const done = (): void => {
    if (identity !== null) forgetMirrorsBy(identity)
    refresh()
  }

  const start = async (cost: CostPreview): Promise<void> => {
    const s = status.data
    if (running || !sdk || !signer || !identity || !profile || s === null || s.missing.length === 0 || !guard.check(cost, contract, 'pin this repo')) return
    const run = new AbortController()
    controller.current = run
    setRunning('pin'); setError(null); setRows({}); setSummary(null); setNotice(null)
    try {
      // The price was shown from an earlier read: sign only when nothing it did not cover is new.
      const now = await readPinStatus(sdk, repo, identity, { fresh: true })
      const priced = new Set(s.missing.map((p) => p.packHash))
      if (now.missing.some((p) => !priced.has(p.packHash)) || (now.mine.length === 0 && s.mine.length > 0)) {
        setNotice('This repository changed since the price was shown. Check the new total and press Pin again.')
        return
      }
      if (now.missing.length === 0 || run.signal.aborted) return
      const result = await spendAction({ running: `Pinning ${repo.name}…`, done: `Recorded your copies of ${repo.name}`, failed: `Pin of ${repo.name} stopped part-way` }, async (tag) => {
        const r = await pinPacks(sdk, tag(signer), repo, profile, now.missing, { signal: run.signal, intent: `pin:${repo.repoId}:${intent}`, onProgress: (row) => setRows((prev) => ({ ...prev, [row.index]: row })) })
        if (r.recorded === 0 && r.failed > 0) throw new Error('No file could be copied: see the details.')
        return r
      })
      setSummary(result)
    } catch (e) {
      setError(redactSecrets(guard.failed(e)))
    } finally {
      controller.current = null
      setRunning(null)
      done()
    }
  }

  const unpin = async (): Promise<void> => {
    const s = status.data
    if (running || !sdk || !signer || s === null || s.mine.length === 0 || !guard.check(0, contract, 'unpin this repo')) return
    setRunning('unpin'); setError(null); setRows({}); setSummary(null); setNotice(null)
    try {
      await spendAction({ running: `Unpinning ${repo.name}…`, done: `Unpinned ${repo.name}`, failed: `Unpin of ${repo.name} stopped part-way` }, async (tag) => {
        for (const m of s.mine) await deleteMirror(sdk, tag(signer), repo, m.id)
      })
    } catch (e) {
      setError(redactSecrets(guard.failed(e)))
    } finally {
      setRunning(null)
      done()
    }
  }

  return {
    storage, status, profiles, profile, setChosen, running, error, summary, notice, refresh,
    rows: Object.values(rows).sort((a, b) => a.index - b.index),
    start, unpin, cancel: () => controller.current?.abort(),
  }
}
