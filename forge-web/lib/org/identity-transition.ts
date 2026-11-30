/**
 * The identity transitions an organization signs with its threshold keys (docs/design/organizations.md
 * §12.4, §12.5): the IdentityCreate of a new organization and the IdentityUpdate of a key change. Built
 * the way `dti` builds them (`src/platform/transitions.mjs`), so both apps sign the same bytes. Every
 * added key is BLS12-381 with a proof of possession: its own signature over the transition's signable
 * bytes, which do not cover those signatures.
 */

import type { StateTransition } from '@dashevo/evo-sdk'

import { base58Encode } from '../auth/base58'
import { hex, unhex } from './util'

type Sdk = typeof import('@dashevo/evo-sdk')

const sdkModule = (): Promise<Sdk> => import('@dashevo/evo-sdk')

export interface IdentityKey {
  readonly keyId: number
  readonly purpose: string
  readonly securityLevel: string
  /** The group public key (48 bytes, hex). */
  readonly publicKey: string
}

export type LockProof =
  | { readonly type: 'chain'; readonly height: number; readonly txid: string; readonly vout: number }
  | { readonly type: 'instant'; readonly islock: Uint8Array; readonly raw: Uint8Array; readonly vout: number }

const PURPOSE_NAMES = ['AUTHENTICATION', 'ENCRYPTION', 'DECRYPTION', 'TRANSFER', 'SYSTEM', 'VOTING', 'OWNER']
const LEVEL_NAMES = ['MASTER', 'CRITICAL', 'HIGH', 'MEDIUM']

function keyInCreation(m: Sdk, k: IdentityKey, signature?: string) {
  return new m.IdentityPublicKeyInCreation({
    keyId: k.keyId,
    purpose: k.purpose,
    securityLevel: k.securityLevel,
    keyType: 'BLS12_381',
    data: unhex(k.publicKey),
    ...(signature ? { signature: unhex(signature) } : {}),
  } as unknown as ConstructorParameters<typeof m.IdentityPublicKeyInCreation>[0])
}

function popOf(pops: Readonly<Record<number, string>> | undefined, k: IdentityKey): string | undefined {
  const s = pops?.[k.keyId]
  if (pops !== undefined && s === undefined) throw new Error(`missing proof of possession for key ${k.keyId}`)
  return s
}

export interface IdentityUpdateSpec {
  readonly identityId: string
  readonly revision: bigint
  readonly nonce: bigint
  readonly addKeys: readonly IdentityKey[]
  readonly disableKeyIds: readonly number[]
  /** The key that signs it: the current set's `master`. */
  readonly signerKeyId: number
}

export interface BuiltIdentityTransition {
  readonly st: StateTransition
  readonly unsigned: string
  readonly signable: string
}

/** The IdentityUpdate of a key change; `pops` (signatures by key id) fills each added key's proof of possession. */
export async function buildIdentityUpdate(spec: IdentityUpdateSpec, pops?: Readonly<Record<number, string>>): Promise<BuiltIdentityTransition> {
  const m = await sdkModule()
  const t = new m.IdentityUpdateTransition({
    identityId: spec.identityId,
    revision: spec.revision,
    nonce: spec.nonce,
    addPublicKeys: spec.addKeys.map((k) => keyInCreation(m, k, popOf(pops, k))),
    disablePublicKeys: [...spec.disableKeyIds],
    userFeeIncrease: 0,
  } as ConstructorParameters<typeof m.IdentityUpdateTransition>[0])
  const st = t.toStateTransition()
  st.signaturePublicKeyId = spec.signerKeyId
  return { st, unsigned: hex(st.toBytes()), signable: hex(st.getSignableBytes()) }
}

export interface DecodedIdentityUpdate {
  readonly kind: 'IdentityUpdate'
  readonly canonical: boolean
  readonly identityId: string
  readonly revision: bigint
  readonly nonce: bigint
  readonly addKeys: readonly (IdentityKey & { readonly keyType: number; readonly readOnly: boolean; readonly bounded: boolean; readonly signed: boolean })[]
  readonly disableKeyIds: readonly number[]
  readonly signaturePublicKeyId: number
  readonly userFeeIncrease: number
  readonly signatureEmpty: boolean
  readonly signable: string
}

/** An IdentityUpdate's fields, or null when the bytes are another kind of transition. */
export async function decodeIdentityUpdate(unsignedHex: string): Promise<DecodedIdentityUpdate | null> {
  const m = await sdkModule()
  const st = m.StateTransition.fromBytes(unhex(unsignedHex))
  if (String(st.actionType) !== 'IdentityUpdate') return null
  const o = m.IdentityUpdateTransition.fromStateTransition(st).toObject() as unknown as {
    identityId: { toBase58(): string } | Uint8Array | string
    revision: bigint | number
    nonce: bigint | number
    addPublicKeys: { id: number; type: number; purpose: number; securityLevel: number; contractBounds?: unknown; readOnly: boolean; data: Uint8Array; signature?: Uint8Array }[]
    disablePublicKeys: number[] | Uint32Array
    userFeeIncrease: number
  }
  const id = typeof o.identityId === 'string' ? o.identityId : o.identityId instanceof Uint8Array ? base58Encode(o.identityId) : o.identityId.toBase58()
  return {
    kind: 'IdentityUpdate',
    canonical: hex(st.toBytes()) === unhexLower(unsignedHex),
    identityId: id,
    revision: BigInt(o.revision),
    nonce: BigInt(o.nonce),
    addKeys: o.addPublicKeys.map((k) => ({
      keyId: k.id,
      purpose: PURPOSE_NAMES[k.purpose] ?? String(k.purpose),
      securityLevel: LEVEL_NAMES[k.securityLevel] ?? String(k.securityLevel),
      publicKey: hex(k.data),
      keyType: k.type,
      readOnly: k.readOnly,
      bounded: k.contractBounds !== undefined && k.contractBounds !== null,
      signed: (k.signature?.length ?? 0) > 0,
    })),
    disableKeyIds: [...o.disablePublicKeys],
    signaturePublicKeyId: st.signaturePublicKeyId ?? -1,
    userFeeIncrease: st.userFeeIncrease,
    signatureEmpty: (st.signature?.length ?? 0) === 0,
    signable: hex(st.getSignableBytes()),
  }
}

const unhexLower = (h: string): string => h.toLowerCase()

/**
 * The key change's IdentityUpdate signed: the same transition with each added key's proof of
 * possession, then the master signature. Refuses when the rebuilt transition is not the one signed.
 */
export async function signedIdentityUpdate(unsignedHex: string, masterSignature: string, pops: Readonly<Record<number, string>>): Promise<StateTransition> {
  const d = await decodeIdentityUpdate(unsignedHex)
  if (d === null || !d.canonical || !d.signatureEmpty || d.addKeys.some((k) => k.signed)) throw new Error('the key change is not an unsigned identity update')
  const spec: IdentityUpdateSpec = { identityId: d.identityId, revision: d.revision, nonce: d.nonce, addKeys: d.addKeys, disableKeyIds: d.disableKeyIds, signerKeyId: d.signaturePublicKeyId }
  const plain = await buildIdentityUpdate(spec)
  if (plain.unsigned !== unhexLower(unsignedHex)) throw new Error('the identity update does not rebuild to the bytes its members signed')
  const built = await buildIdentityUpdate(spec, pops)
  if (built.signable !== d.signable) throw new Error('the proofs of possession changed the bytes to sign')
  const sig = unhex(masterSignature)
  if (sig.length !== 96) throw new Error('a BLS signature is 96 bytes')
  built.st.signature = sig
  return built.st
}

/** The asset lock proof an IdentityCreate carries. */
async function lockProof(m: Sdk, proof: LockProof) {
  return proof.type === 'instant'
    ? m.AssetLockProof.createInstantAssetLockProof(proof.islock, proof.raw, proof.vout)
    : m.AssetLockProof.createChainAssetLockProof(proof.height, new m.OutPoint(proof.txid, proof.vout))
}

/** The identity id an asset lock gives (from its outpoint). */
export async function identityIdOfLock(proof: LockProof): Promise<string> {
  const m = await sdkModule()
  return (await lockProof(m, proof)).createIdentityId().toBase58()
}

export interface BuiltIdentityCreate extends BuiltIdentityTransition {
  readonly identityId: string
}

/** A new organization's IdentityCreate; `pops` fills the keys' proofs of possession (t = 1: each key signs itself). */
export async function buildIdentityCreate(proof: LockProof, keys: readonly IdentityKey[], pops?: Readonly<Record<number, string>>): Promise<BuiltIdentityCreate> {
  const m = await sdkModule()
  const t = new m.IdentityCreateTransition({
    publicKeys: keys.map((k) => keyInCreation(m, k, popOf(pops, k))),
    assetLockProof: await lockProof(m, proof),
    userFeeIncrease: 0,
  } as ConstructorParameters<typeof m.IdentityCreateTransition>[0])
  const st = t.toStateTransition()
  return { st, unsigned: hex(st.toBytes()), signable: hex(st.getSignableBytes()), identityId: t.identityId.toBase58() }
}

/** The IdentityCreate signed by the asset lock's credit key (ECDSA, deterministic). */
export async function signWithLockKey(st: StateTransition, privateKey: Uint8Array, network: string): Promise<StateTransition> {
  const m = await sdkModule()
  const key = m.PrivateKey.fromBytes(privateKey, network === 'mainnet' ? 'mainnet' : 'testnet')
  try {
    st.signByPrivateKey(key, undefined, 'ECDSA_SECP256K1' as never)
  } finally {
    ;(key as { free?: () => void }).free?.()
  }
  return st
}
