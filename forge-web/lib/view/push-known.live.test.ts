/**
 * Live, read-only (#993): on a network whose pushes lookup fills its 100 rows, every repo a page
 * marks `pushesKnown` has exactly the newest in-window push a direct per-repo read finds (or none).
 *
 *   FORGE_LIVE=1 FORGE_LIVE_NETWORK=testnet pnpm vitest run lib/view/push-known.live.test.ts
 */

import { describe, expect, it } from 'vitest'

import { NETWORKS, type Network } from '../constants'
import { queryDocumentsWithProof } from '../sdk'
import { ensureSdk } from '../sdk/service'
import { DOC } from '../repo'
import { PUSH_WINDOW_MS, recentReposPage } from './discovery'

const network = (process.env['FORGE_LIVE_NETWORK'] ?? 'testnet') as Network
const forge = NETWORKS[network].v2
const live = process.env['FORGE_LIVE'] === '1' && forge !== null

describe.skipIf(!live)(`per-repo push completeness on ${network} (live, read-only)`, () => {
  it('a repo marked known has the push a direct read finds', async () => {
    const sdk = await ensureSdk(network)
    const f = forge as NonNullable<typeof forge>
    // Read before the page: the page's window starts a little later, so a push in the first
    // minutes of this one is skipped rather than compared.
    const since = Date.now() - PUSH_WINDOW_MS
    const page = await recentReposPage(sdk, { network, limit: 24 })
    expect(page.fallback).toBe(false)
    expect(page.repos.some((r) => r.pushesKnown === true)).toBe(true)
    for (const r of page.repos) {
      const direct = await queryDocumentsWithProof(sdk, {
        dataContractId: f.core,
        documentTypeName: DOC.packManifest,
        where: [['repoId', '==', r.key], ['$createdAt', '>', since]],
        orderBy: [['$createdAt', 'desc']],
        limit: 1,
      })
      const newest = direct.documents[0]?.['$createdAt'] ?? null
      if (typeof newest === 'number' && newest < since + 5 * 60_000) continue
      if (r.pushesKnown === true) expect(r.pushedAt ?? null, `${r.slug} (${r.key})`).toBe(newest)
    }
  }, 600_000)
})
