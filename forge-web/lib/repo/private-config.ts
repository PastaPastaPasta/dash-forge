/**
 * A private repo's settings write: the next `config`, sealed under the current write epoch
 * (`docs/security/private-repos.md` §4.3, §5.3). Parity: forge-core `RepoService::update_config`
 * (its private branch): the default branch and protected patterns sealed, the chain link of the
 * epoch's anchor repeated (so the config can stand in for the anchor), `backend` and `archived`
 * in plaintext. The same content as an anchor ({@link anchorContent}), without a seal-off marker.
 */

import { decodeIdentifier } from '../auth/base58'
import { MalformedError, encodeTlv, openContent, sealDoc, type EpochKeys } from '../private'
import type { RepoConfig } from './config'
import { anchorContent, type AnchorContent, type ChainLink } from './members-anchor'
import type { PrivateSession } from './private-session'

/** `enc` v0x02 around a TLV: version, key commitment, nonce, GCM tag. */
const CONFIG_ENC_FRAME = 1 + 32 + 12 + 16

/**
 * The chain link of `epoch`'s anchor, which every later config of the epoch repeats (§4.3);
 * null for epoch 0. Parity: forge-core `Keyring::link_of`. Its keys are secrets: the caller wipes them.
 */
export async function chainLinkOf(session: PrivateSession, epoch: number): Promise<ChainLink | null> {
  if (epoch === 0) return null
  const anchor = session.resolution.anchors.get(epoch)
  if (anchor === undefined) throw new Error(`key epoch ${epoch} has no anchor`)
  const opened = await openContent(
    { type: 'config', ownerId: anchor.owner, epoch, id: anchor.id, createdAtBlockHeight: anchor.height, enc: anchor.config.enc },
    session.ctx,
  )
  if (opened.status !== 'readable') throw new Error(`the anchor of key epoch ${epoch} does not open with your keys`)
  const { prevEpoch, prevEpochKey, skipEpochKey, burned } = opened.fields
  if (prevEpoch === undefined) throw new MalformedError('a config for epoch >= 1 needs prevEpoch')
  return {
    prevEpoch,
    ...(prevEpochKey !== undefined ? { prevEpochKey } : {}),
    ...(skipEpochKey !== undefined ? { skipEpochKey } : {}),
    ...(burned === true ? { burned } : {}),
  }
}

/** What `next` is written as: its sealed fields (with `link`) and its plaintext `backend` / `archived`. */
export function privateConfigContent(next: RepoConfig, link: ChainLink | null): AnchorContent {
  const backend: Record<string, unknown> = { mode: next.backendMode }
  if (next.backendUris.length > 0) backend['uris'] = [...next.backendUris]
  return anchorContent('private', { defaultBranch: next.defaultBranch, protectedPatterns: next.protectedPatterns, backend, archived: next.archived }, link)
}

/**
 * The `config` properties of `next` sealed by `owner` under `keys` (its epoch), beside `repoId`:
 * `epoch`, `enc`, `backend`, `archived`. Wipes the link's keys.
 */
export async function sealPrivateConfig(keys: EpochKeys, owner: string, next: RepoConfig, link: ChainLink | null): Promise<Record<string, unknown>> {
  const content = privateConfigContent(next, link)
  try {
    const enc = await sealDoc(keys, { type: 'config', ownerId: decodeIdentifier(owner), epoch: keys.epoch }, content.fields)
    return { epoch: keys.epoch, enc, ...content.plaintext }
  } finally {
    content.fields.prevEpochKey?.fill(0)
    content.fields.skipEpochKey?.fill(0)
    link?.prevEpochKey?.fill(0)
    link?.skipEpochKey?.fill(0)
  }
}

/** The bytes of the `enc` that sealing `next` under `epoch` stores (the link's keys counted at full size), for the fee preview. */
export function sealedConfigBytes(next: RepoConfig, epoch: number): number {
  const key = new Uint8Array(32)
  const link: ChainLink | null = epoch === 0 ? null : { prevEpoch: epoch - 1, prevEpochKey: key, skipEpochKey: key }
  return CONFIG_ENC_FRAME + encodeTlv(privateConfigContent(next, link).fields).length
}
