import type { EvoSDK } from '@dashevo/evo-sdk'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { describe, expect, it, vi } from 'vitest'

import type { PackManifest, RepoRef } from '../repo'
import type { WriteAuth } from '../sdk'
import { Store } from '../view/diff-fixtures'
import { publishMergeIndex } from './locator'
import { writePack } from './pack-writer'

const PACK_HASH = 'ab'.repeat(32)
const recorded: { packHash: string; sizeBytes: number; kind: number; intent: string }[] = []

vi.mock('../repo', async (actual) => ({
  ...(await actual<typeof import('../repo')>()),
  readRepoPackManifests: vi.fn(async (): Promise<PackManifest[]> => [
    { packHash: PACK_HASH, kind: 0, sizeBytes: 1, objectCount: 1, chunkCount: 0, storage: 1, uris: [], tips: [], supersedes: [], createdAt: 1, documentId: 'd1', uploader: 'U', ownerRole: 'maintainer' },
  ]),
}))
vi.mock('../repo/push', async (actual) => ({
  ...(await actual<typeof import('../repo/push')>()),
  writePackManifest: vi.fn(async (_s: unknown, _a: unknown, _r: unknown, input: { packHash: string; sizeBytes: number; kind: number }, intent: string) => {
    recorded.push({ packHash: input.packHash, sizeBytes: input.sizeBytes, kind: input.kind, intent })
    return { documentId: 'L1', confirmed: true, cost: { credits: 0, dash: 0, tokenAmount: 0 }, actualCredits: null }
  }),
}))

describe("a private repo's merge index fragment", () => {
  it('is stored and recorded sealed, as the pack is', async () => {
    const s = new Store()
    s.commit(s.files({ 'a.txt': 'hello\n' }))
    const { bytes } = writePack([...s.objects.values()])
    const sealed = new Uint8Array([0x44, 0x46, 0x50, 0x4b, 0x01, 0, 0, 0, 0, 0, 0, 1, 7, 7, 7])
    const stored: Uint8Array[] = []
    const out = await publishMergeIndex(
      {} as EvoSDK,
      {} as WriteAuth,
      { repoId: 'R', visibility: 'private' } as RepoRef,
      bytes,
      PACK_HASH,
      async (b) => {
        stored.push(b)
        return { storage: 1, chunkCount: 0, uris: ['https://pub/f'] }
      },
      'merge:x:index',
      async () => sealed,
    )
    expect(out).toEqual({ kind: 'published', manifestId: 'L1', packRef: 0 })
    expect(stored).toEqual([sealed])
    const h = bytesToHex(sha256(sealed))
    expect(recorded).toEqual([{ packHash: h, sizeBytes: sealed.length, kind: 1, intent: `merge:x:index:${h}` }])
  })

  it('is refused unsealed: nothing stored without a sealer', async () => {
    const s = new Store()
    s.commit(s.files({ 'b.txt': 'x\n' }))
    const { bytes } = writePack([...s.objects.values()])
    const upload = vi.fn()
    await expect(publishMergeIndex({} as EvoSDK, {} as WriteAuth, { repoId: 'R', visibility: 'private' } as RepoRef, bytes, PACK_HASH, upload, 'i')).rejects.toThrow(/can't be sealed here/)
    expect(upload).not.toHaveBeenCalled()
  })
})
