/**
 * Public release unpublish (`unpublishRelease` + `unpublishReleaseProps`): parity with forge-core
 * `Collab::unpublish_release` / `unpublish_props`. Verbatim carry-forward (including raw `assets`
 * JSON), pre-sign live check, `oneLive` refusal translation, and exact-props retry.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EvoSDK } from '@dashevo/evo-sdk'
import type { PlainDocument, WriteAuth } from '../sdk'
import type { RepoRef } from './contract'

const state = vi.hoisted(() => ({
  docs: [] as PlainDocument[],
  writes: [] as { type: string; data: Record<string, unknown>; intent?: string }[],
  writeError: null as unknown,
}))

vi.mock('../sdk', async (orig) => {
  const real = await orig<typeof import('../sdk')>()
  return {
    ...real,
    queryAllDocuments: async () => state.docs,
    createDocumentIdempotent: async (
      _sdk: unknown,
      _auth: unknown,
      opts: { documentType: string; data: Record<string, unknown>; intent?: string },
    ) => {
      state.writes.push({ type: opts.documentType, data: opts.data, intent: opts.intent })
      if (state.writeError !== null) throw state.writeError
      return { documentId: 'UNPUB-DOC', credits: 0 }
    },
  }
})
vi.mock('./push', async (orig) => ({
  ...(await orig<typeof import('./push')>()),
  repoContentWritten: () => undefined,
}))

import { base58Encode } from '../auth/base58'
import { ConsensusRefusal, RULE_REFUSED_CODE } from '../sdk'
import { unpublishRelease, unpublishReleaseProps } from './writes'

const id = (b: number): string => base58Encode(new Uint8Array(32).fill(b))
const sdk = {} as EvoSDK
const auth = { identityId: id(1), network: 'testnet' } as unknown as WriteAuth
const publicRepo = {
  repoId: id(2),
  ownerId: id(3),
  name: 'demo',
  visibility: 'public',
  forge: { core: id(4), collab: id(5), community: id(6) },
} as unknown as RepoRef

beforeEach(() => {
  state.docs = []
  state.writes = []
  state.writeError = null
})

describe('unpublishReleaseProps', () => {
  it('carries the newest revision forward verbatim with delta -1 (preserving extra asset keys)', () => {
    const rawAssets = '[{"name":"app.tar.gz","uri":"ipfs://x","weird_extra_key":123}]'
    const props = unpublishReleaseProps('v1.0.0', {
      $id: 'r2',
      $createdAt: 20,
      tagName: 'v1.0.0',
      name: 'First cut',
      notes: 'Release body',
      yanked: true,
      assets: rawAssets,
      delta: 0,
    })
    expect(props).toEqual({
      tagName: 'v1.0.0',
      name: 'First cut',
      notes: 'Release body',
      yanked: true,
      assets: rawAssets,
      delta: -1,
    })
  })

  it('omits empty optional fields and defaults yanked to false', () => {
    const props = unpublishReleaseProps('v1.0.0', { $id: 'r1', $createdAt: 10, tagName: 'v1.0.0', name: '', notes: '', assets: '' })
    expect(props).toEqual({ tagName: 'v1.0.0', yanked: false, delta: -1 })
  })
})

describe('unpublishRelease', () => {
  it('refuses a private repo or invalid tag name before querying', async () => {
    const priv = { ...publicRepo, visibility: 'private' as const }
    await expect(unpublishRelease(sdk, auth, priv, { tagName: 'v1' })).rejects.toThrow(/public repo/)
    await expect(unpublishRelease(sdk, auth, publicRepo, { tagName: 'bad tag' })).rejects.toThrow(/tag name/)
  })

  it('refuses when the tag has no live release (never published or already unpublished)', async () => {
    state.docs = []
    await expect(unpublishRelease(sdk, auth, publicRepo, { tagName: 'v1' })).rejects.toThrow('release v1 is not published')

    state.docs = [
      { $id: 'r1', $createdAt: 10, tagName: 'v1', delta: 1 },
      { $id: 'r2', $createdAt: 20, tagName: 'v1', delta: -1 },
    ]
    await expect(unpublishRelease(sdk, auth, publicRepo, { tagName: 'v1' })).rejects.toThrow('release v1 is not published')
  })

  it('writes delta -1 carrying the newest plain revision verbatim and ignores malformed enc docs', async () => {
    const rawAssets = '[{"name":"a.bin","sha256":"' + 'ab'.repeat(32) + '","extra":1}]'
    state.docs = [
      { $id: 'r1', $createdAt: 10, tagName: 'v1', name: 'Old', notes: 'old', yanked: false, delta: 1 },
      { $id: 'r2', $createdAt: 20, tagName: 'v1', name: 'New', notes: 'new', yanked: true, assets: rawAssets, delta: 0 },
      { $id: 'r3', $createdAt: 30, tagName: 'v1', enc: new Uint8Array([1]), delta: 0 },
    ]
    const out = await unpublishRelease(sdk, auth, publicRepo, { tagName: 'v1', intent: 'i1' })
    expect(out.release.documentId).toBe('UNPUB-DOC')
    expect(state.writes).toHaveLength(1)
    expect(state.writes[0]!.intent).toBe('i1')
    expect(state.writes[0]!.data).toMatchObject({
      tagName: 'v1',
      name: 'New',
      notes: 'new',
      yanked: true,
      assets: rawAssets,
      delta: -1,
    })
  })

  it('translates a oneLive consensus refusal to "release <tag> is not published"', async () => {
    state.docs = [{ $id: 'r1', $createdAt: 10, tagName: 'v1', name: 'One', delta: 1 }]
    state.writeError = new ConsensusRefusal(RULE_REFUSED_CODE, 'document breaks its propertyConstraints rule "oneLive"', {}, false)
    await expect(unpublishRelease(sdk, auth, publicRepo, { tagName: 'v1' })).rejects.toThrow('release v1 is not published')
  })

  it('writes storedProps verbatim on retry without re-querying', async () => {
    state.docs = []
    const storedProps = { tagName: 'v1', name: 'Saved', yanked: false, delta: -1 }
    await unpublishRelease(sdk, auth, publicRepo, { tagName: 'v1', intent: 'retry-1', storedProps })
    expect(state.writes).toHaveLength(1)
    expect(state.writes[0]!.data).toMatchObject(storedProps)
    expect(state.writes[0]!.intent).toBe('retry-1')
  })
})
