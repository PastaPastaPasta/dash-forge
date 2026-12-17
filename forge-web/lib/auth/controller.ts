/**
 * AuthController — the headless identity session for forge-web (`ux-dx-spec.md` §2).
 *
 * A session is an identity plus the key this browser signs with. The key is one of:
 *   - a PV14 **limited key** (the normal case): registered by importing an identity file or
 *     mnemonic (the master key signs one IdentityUpdate and is not retained), created with a new
 *     identity, or granted by a wallet through App Connect. It lives encrypted in the
 *     {@link ./vault} and, unlocked, only in that module's memory;
 *   - an **advanced raw key** pasted by a developer: held for this tab only (never stored),
 *     with a warning in the UI.
 *
 * A key a wallet's older code (DashConnect, now removed) granted is bound to ONE Forge contract
 * (or, from the Android wallet, to none) and has no budget or expiry (docs/design/wallet-login.md).
 * Vaults that hold such keys still unlock and sign: a session holds up to one key per contract
 * (the vault's main key plus sealed extra grants), and `getSigningKeyWif(contractId)` picks the
 * key whose bounds cover that contract, or throws {@link MissingGrantError} (the UI then offers
 * to replace the key) rather than sign a write consensus would refuse and charge for.
 *
 * A wallet that speaks App Connect v2 (`./app-connect-v2`) grants one key bound to the Forge
 * contract group, with a budget and an expiry: stored like any wallet key, with origin
 * `app-connect`, so it is renewed in that wallet (the same connection id disables the old key)
 * and is not used for a new write in the last minutes before it expires.
 *
 * The controller's observable state never carries key material. `writeAuth.getSigningKeyWif()`
 * reads the unlocked key at signing time and throws once the vault is locked.
 *
 * Earlier builds stored WIFs in plain `localStorage` (`forge_key_*`); on construction every
 * such entry is deleted.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'

import type { Network } from '../constants'
import { DEFAULT_NETWORK, NETWORKS, NotDeployedError } from '../constants'
import { errorMessage, shortId } from '../utils'
import { stepClock, timed } from '../step-timing'
import { DEPLOYMENTS, FORGE_CONTRACT_KINDS, groupTrust, type ForgeIds, type GroupTrust } from '../deployments'
import { assertGroupHolds, type GroupCheck } from './group-trust'
import { ConsensusRefusal, KeyUnusableError, SECURITY_LEVEL, UnconfirmedWriteError, WriteAuthError, assertWritesAllowed, balanceBeforeWrite, findSigningKey, measureActual, readIdentityBalance, serialized, type SpendEvent, type WriteAuth } from '../sdk/write'
import { APP_CONNECT_SIGNING_EXPIRY_MARGIN_MS } from '../vendor/platform-auth/app-connect'
import { grantedApp, newV2LoginRequest, readChainClock, type V2LoginRequest } from './app-connect-v2'
import { clearWalletRenewal, connectionId, markWalletRenewal, walletRenewalInFlight } from './connection-id'
import { KEY_ADD_FLOOR_CREDITS, KEY_DISABLE_CREDITS, KEY_LIMITS_UPDATE_CREDITS, KEY_REGISTER_CREDITS, KEY_RENEW_CREDITS, NAME_REGISTER_CREDITS, NAME_REGISTER_FLOOR_CREDITS } from '../sdk/cost'
import { authSdk, type WasmIdentity, type WasmKey } from '../sdk/facade'
import type { HeldBrowserKey } from './create-identity'
import { renewableInWallet, renewsInWallet, type KeyLimits } from '../view/funds'
import { controlsKey, normalizeToWif } from './wif'
import { base58Encode, decodeIdentifier } from './base58'
import { retryUntil, retryWhileMissing } from '../view/retry'
import { authKeysFromFile, identityFileMatchesNetwork, masterMaterialFromFile } from './identity-file'
import { NoUsernameKeyError, registerUsername, usernameKeysFromPhrase } from './username-register'
import { cachedDpnsName, dpnsLabelHolder, noteRegisteredDpnsName } from '../view/dpns'
import { checkUsername } from '../view/username'
import { deriveMasterKey, invalidMnemonicMessage, isValidMnemonic } from './hd'
import { identityOfMasterKey } from './identity-lookup'
import { PLATFORM_READ_MS, withPlatformRead } from './connect'
import { askToUnlockEveryVisit, deviceResumeAllowed, framed, lockMarker } from './session-resume'
import { withTimeout } from '../timeout'
import { clearLedger } from '../spend'
import { clearInbox } from '../view/inbox'
import { clearDrafts } from '../view/draft-text'
import { forgetLastIdentity, readLastIdentity, rememberLastIdentity } from './last-identity'
import { checkWalletKey, coversGroup, hasNoLimits, isSigningContract, keyScope, scopeCovers, type KeyScope, type WalletKey } from './wallet-key'
import { PRIVATE_REPOS_FLOW, adoptEncryptionKey, encryptionMaterialFromFile, importEncryptionKey, usableEncryptionKey, wipeMaterial, type EncKeyLike, type EncryptionMaterial } from './encryption-key'
import { openHandoffReply, parseHandoffPayload, type HandoffRequest } from './key-handoff'
import { acknowledgeKeys, checkKeys, clearCliKeyExpected, forgetKeySnapshot, isForgeSignInKey, isForgeSyncKey, markExpected, type WatchedKey } from './key-watch'
import { DISABLEABLE, chunkKeyIds, keyRole, keyRows, otherKeysToDisable, type KeyRow } from './devices'
import { hexToBytes } from '@noble/hashes/utils.js'
import {
  KeyPurpose,
  VaultError,
  browserPasskeyAdapter,
  recipientFromPrf,
  bytesEqual,
  wipe,
  type ConfirmTarget,
  type ConfirmedPasskey,
  type OnChainKey,
  type PasskeyAdapter,
  type VaultEntryRecord,
  type VaultPort,
} from '../vendor/platform-auth/passkey-vault'
import { clearPending, dropMarker, forgetPasskeyRecords, markerFor, ownMarkerFor, putMarker, readMarkers, readPending, writePending, type PasskeyMarker } from './passkey-vault/markers'
import { vaultEntryDeployed } from './passkey-vault/deployed'
import { PASSKEYS_NOT_DEPLOYED, passkeyVaultProblem, passkeyVaultRpId } from './passkey-vault/policy'
import { credentialBytes, credentialName, forgeVaultPort } from './passkey-vault/port'
import { deferOfferThisLoad } from './passkey-vault/offer'
import {
  PlatformPasskeyError,
  forgePasskeyVault,
  needsReseal,
  passkeyIsUseless,
  passkeyRows,
  platformPasskeyError,
  sealableSession,
  usableEncryptionKeyOf,
  vaultPasskeyFailure,
  wipeOpened,
  wipeSession,
  type ForgePasskeyVault,
  type OpenedKeys,
  type PlatformPasskeyRow,
  type SealableSession,
  type VaultForgeIds,
} from './passkey-vault/service'
import {
  WrongMasterKeyError,
  disableHeldKeys,
  disableIdentityKeys,
  isForgeBrowserKey,
  readKeyLimits,
  verifyLimitedKey,
  registerLimitedKey,
  revokeLimitedKey,
  topUpLimitedKey,
  withKnownRemaining,
  type HeldKey,
  type LimitedKey,
  type LimitedKeyRequest,
  type TopUpRequest,
} from './limited-key'
import {
  EncryptionKeyNotHeldError,
  PASSKEY_TIMEOUT_MS,
  VaultLockedError,
  addExtraKey,
  withEncryptionKey,
  forgetVault,
  hasExtraKeys,
  holdForSession,
  keepUnlocked,
  listVaults,
  lockVault,
  onSessionKept,
  onVaultLock,
  keptKeyId,
  noteSessionUse,
  releaseUnlocked,
  resumeVault,
  setAskToUnlockEveryVisit,
  storedKeyId,
  unlockScope,
  vaultLockGeneration,
  watchOtherTabs,
  clearSignedWrites,
  storeInVault,
  holdSyncKeyForEncryption,
  storeSyncKey,
  storedOrigin,
  isKeyOrigin,
  VaultChangedError,
  stageInVault,
  hasStaged,
  recoverStaged,
  abandonStaged,
  openStaged,
  forgetPasskeyOutputs,
  stagedInfo,
  unlockWithProtection,
  type RecoverResult,
  type StagedKeyState,
  unlockWithDevice,
  passkeyUserName,
  protectVault,
  sharedOriginProblem,
  unlockWithPasskey,
  unlockWithPassphrase,
  type UnlockKind,
  type UnlockMethod,
  unlockedSecret,
  type ExtraKey,
  type KeyOrigin,
  type Protection,
  type StoreOutcome,
  type VaultInfo,
  type VaultSecret,
} from './vault'

/** A chain key as the new-key alert reads it. */
function watched(k: WasmKey, userContract: string | undefined): WatchedKey {
  return { keyId: k.keyId, purpose: k.purposeNumber, level: k.securityLevelNumber, disabled: k.disabledAt !== undefined, ...(isForgeSyncKey(k, userContract) ? { sync: true } : {}) }
}

/**
 * A key just sealed with a passphrase or passkey: the backup offer would stack on that choice and
 * read as it having failed (F14), so it waits for a later page load.
 */
function deferBackupOffer(network: Network, identityId: string, protection: Protection): void {
  if (protection.passphrase !== undefined || protection.passkey !== undefined) deferOfferThisLoad(network, identityId)
}

/**
 * How long a wallet renewal's mark outlives its request: the answer arrives at the latest when the
 * request expires, and checking and storing the new key take a little longer.
 */
const WALLET_RENEWAL_GRACE_MS = 5 * 60 * 1000

/** A wallet renewal's request: a v2 request naming the identity, and the key it replaces. */
export interface WalletRenewalRequest extends V2LoginRequest {
  readonly identityHint: string
  readonly replacesKeyId: number
}

/** The notice when a renewal could not carry the encryption key over. */
const ENCRYPTION_KEY_DROPPED =
  'Your encryption key for members-only and private content was encrypted with the previous key, which was locked when you renewed it, so it was not carried over. Add it again in Settings → Members-only and private content.'

/** The public (key-free) session snapshot. */
export interface AuthSession {
  readonly identityId: string
  /** Credit balance (bigint-safe as a decimal string; parsed by the UI). */
  readonly balance: string
  /**
   * When this tab read `balance` from Platform (client ms). Absent while a reload shows a kept
   * session's hint: its balance is from when the session was kept, possibly many writes ago.
   */
  readonly balanceReadAt?: number
  readonly network: Network
  /** The signing key's budget and expiry, when it is a PV14 limited key. */
  readonly keyLimits?: KeyLimits | null
  /** The signing key's id on the identity. */
  readonly keyId?: number
  /** The signing key's `KeyType` (0 `ECDSA_SECP256K1`, 2 `ECDSA_HASH160`: a wallet's grant). */
  readonly keyType?: number
  /** `vault`: a stored limited key; `session`: a tab-only key (advanced raw key). */
  readonly storage: 'vault' | 'session'
  /**
   * Where the stored key came from when this browser did not register it: `app-connect` (a
   * wallet's App Connect grant: renew it in the wallet, {@link AuthController.walletRenewalRequest}),
   * `dg`, or `passkey` (restored from a passkey: it may be a wallet's or the master key's, so
   * either renewal is offered). Absent for a key registered here with the master key.
   */
  readonly origin?: KeyOrigin
  /** Which Forge contracts this session's keys can sign on. */
  readonly grants?: { readonly core: boolean; readonly collab: boolean; readonly community: boolean; readonly meta: boolean }
  /** One key this session holds covers the whole Forge group, as forge-user and forge-org writes need ({@link grants} may come from several keys). */
  readonly groupKey?: boolean
  /**
   * A key this session holds has no budget or no expiry (a shipped wallet's key): whoever copies
   * it can spend until it is disabled. The UI warns.
   */
  readonly unlimited?: boolean
  /** A key this session holds has no contract bounds: it could sign outside Forge too. */
  readonly unbounded?: boolean
  /**
   * Keys this browser holds only so the next renewal or revoke disables them (a renewal given
   * up for a wallet sign-in, D-016), by key id. They never sign.
   */
  readonly heldOnly?: readonly number[]
}

/**
 * A write needs something a resumed (signing-only) tab does not hold: a wallet grant. The UI
 * opens Unlock; after it the write can be retried.
 */
export class UnlockNeededError extends WriteAuthError {
  constructor(message = 'Unlock this tab to use your wallet approvals: after a reload only the spend-capped key is kept.') {
    super(message)
    this.name = 'UnlockNeededError'
  }
}

/** What a master-key action says when this tab resumed a signing-only session. */
const FULL_UNLOCK_NEEDED =
  "Unlock this tab first: after a reload only the spend-capped key is kept, and this change must also carry over (or disable) your wallet approvals, storage settings and encryption key."


/**
 * A write to a Forge contract no key of this session covers (a key from a wallet's older code,
 * bound to one contract): the UI offers to replace the key with one that covers all of Forge.
 */
export class MissingGrantError extends WriteAuthError {
  constructor() {
    super("This browser's key does not cover this write. Replace it with a limited key: one approval in your wallet covers all of Forge.")
    this.name = 'MissingGrantError'
  }
}

/** Observable controller state. Never carries private-key material. */
export interface AuthState {
  readonly session: AuthSession | null
  readonly isLoading: boolean
  readonly error: string | null
  /** Something the user should know after a sign-in step succeeded (null when nothing). */
  readonly notice?: string | null
  /** The step a running sign-in is on ("Registering the key on Platform"), for the sheet. */
  readonly step?: string | null
  /** A session kept by an earlier page load may still be picked up (see `resume()`). */
  readonly resuming: boolean
  /**
   * How much of the vault this tab holds open: `signing` after a reload picked up a kept session
   * (public-repo writes only), `full` after an interactive unlock; null when signed out.
   */
  readonly scope?: 'full' | 'signing' | null
  /**
   * Keys added to the signed-in identity since this device last looked, other than its own
   * (`./key-watch`, TS-07): a leaked master key shows up as a key nobody here added.
   */
  readonly newKeys?: readonly WatchedKey[]
}

type Listener = (state: AuthState) => void

/**
 * A Forge action on the identity itself that the balance pays for (`ux-dx-spec.md` §4 rule 3:
 * the spend ledger records it, so reconciliation does not count it as "unexplained"). Platform
 * meters these (storage + processing, no flat fee); the cost is measured from the balance.
 */
export type KeySpendKind = 'key:register' | 'key:renew' | 'key:topup' | 'key:revoke' | 'key:encryption' | 'key:runner' | 'identity:create' | 'identity:name'

/** The pre-sign estimate per kind (credits); 0 where none was ever measured. */
export const KEY_SPEND_ESTIMATES: Readonly<Record<KeySpendKind, number>> = {
  'key:register': KEY_REGISTER_CREDITS,
  'key:renew': KEY_RENEW_CREDITS,
  'key:topup': KEY_LIMITS_UPDATE_CREDITS,
  'key:revoke': KEY_DISABLE_CREDITS,
  'key:encryption': 0,
  'key:runner': KEY_REGISTER_CREDITS,
  'identity:create': 0,
  'identity:name': NAME_REGISTER_CREDITS,
}

/**
 * The low end of a key registration's quoted range: adding a key when the identity already holds
 * one (QW-043: bonsia charged 26.8M-27.8M for a sign-in's key, under the 48M first-key bound).
 */
export const KEY_SPEND_FLOORS: Readonly<Partial<Record<KeySpendKind, number>>> = {
  'key:register': KEY_ADD_FLOOR_CREDITS,
  'key:runner': KEY_ADD_FLOOR_CREDITS,
  'identity:name': NAME_REGISTER_FLOOR_CREDITS,
}

/**
 * A charge to report: its kind, the key it concerns, and the balance right before it (for an
 * identity creation, the asset lock's credit value: the fee comes out of the lock).
 */
export interface KeyCharge {
  readonly kind: KeySpendKind
  readonly keyId: number | null
  readonly balanceBefore: bigint | null
}

/** Where a one-time master key comes from: an identity file, or the recovery phrase. */
export type MasterInput = { fileText: string } | { mnemonic: string }

/** How the SDK is obtained — injected so the controller stays testable and SSR-safe. */
export type SdkProvider = () => Promise<EvoSDK>

/** What passkeys that hold a key on Platform run on (`./passkey-vault`); tests replace them. */
export interface PasskeyDeps {
  /** The vault's chain port. Default: proved reads and Forge's write helpers over the SDK. */
  readonly port?: (sdk: EvoSDK, contractId: string, auth: WriteAuth | null) => VaultPort
  /** WebAuthn. Default: the browser's, with the vault's timeout and Forge's prompt messages. */
  readonly adapter?: () => PasskeyAdapter
  /** The page's address. Default: `window.location`. */
  readonly location?: () => { readonly hostname: string; readonly pathname: string } | null
  /** Whether the browser can do WebAuthn here. Default: `passkeysAvailable`. */
  readonly available?: () => boolean
  /** Whether the deployed forge-meta has the vault's entry type. Default: a proved contract fetch. */
  readonly deployed?: (sdk: EvoSDK, metaId: string) => Promise<boolean>
}

/** Delete keys an earlier build left in plain localStorage. */
export function purgeLegacyKeystore(): void {
  if (typeof window === 'undefined') return
  try {
    const s = window.localStorage
    const doomed: string[] = []
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i)
      if (k?.startsWith('forge_key_')) doomed.push(k)
    }
    for (const k of doomed) s.removeItem(k)
  } catch {
    /* storage disabled */
  }
}

/** The verified scopes of a session's keys: the main key, and extra grants by key id. */
type Scopes = { readonly main: KeyScope | null; readonly extra: Map<number, KeyScope> }

/** A kept session's public facts: the session and its keys' verified scopes. */
interface SessionHint {
  readonly session: AuthSession
  readonly scopes: { readonly main: KeyScope | null; readonly extra: readonly (readonly [number, KeyScope])[] }
}

function isScope(v: unknown): v is KeyScope {
  const s = v as Partial<KeyScope> | null
  return typeof s === 'object' && s !== null && typeof s.core === 'boolean' && typeof s.collab === 'boolean' && typeof s.community === 'boolean' && typeof s.meta === 'boolean' && typeof s.unbounded === 'boolean'
}

/**
 * A kept session's hint, when it is well formed and belongs to the key it was kept with (else
 * null: the session is re-verified before it shows).
 */
function parseHint(v: unknown, secret: VaultSecret, network: Network): { session: AuthSession; scopes: Scopes } | null {
  const h = v as Partial<SessionHint> | null
  const s = h?.session
  if (typeof s !== 'object' || s === null || s.identityId !== secret.identityId || s.network !== network || s.storage !== 'vault' || s.keyId !== secret.keyId) return null
  if (typeof s.balance !== 'string' || !/^\d+$/.test(s.balance)) return null
  if (s.origin !== undefined && !isKeyOrigin(s.origin)) return null
  if (s.keyType !== undefined && typeof s.keyType !== 'number') return null
  const main = h?.scopes?.main ?? null
  const extra = h?.scopes?.extra
  if ((main !== null && !isScope(main)) || !Array.isArray(extra)) return null
  const pairs = extra.filter((e): e is [number, KeyScope] => Array.isArray(e) && typeof e[0] === 'number' && isScope(e[1]))
  // An expired key opens no session: wait for the on-chain check (it signs out).
  if (s.keyLimits?.expiresAt != null && s.keyLimits.expiresAt <= Date.now()) return null
  return { session: s, scopes: { main, extra: new Map(pairs) } }
}

/**
 * Whether a wallet grant leaves this browser's previous key live (it disables only the key of its
 * own earlier grant, origin `app-connect`): a key a passkey brought here, and on testnet, where the
 * wallet renews any browser key ({@link renewsInWallet}), any other. Such a key is held never to
 * sign, so a master-key renewal or revoke disables it.
 */
export function walletLeavesLive(previousOrigin: string | null | undefined, network: Network): boolean {
  return renewsInWallet(previousOrigin, network) && previousOrigin !== 'app-connect'
}

export class AuthController {
  // `resuming` until the first resume() settles: the header and write buttons wait for it
  // instead of flashing "Sign in" to someone whose session is being picked up.
  private state: AuthState = { session: null, isLoading: false, error: null, resuming: true }
  private readonly listeners = new Set<Listener>()

  constructor(
    private readonly getSdk: SdkProvider,
    private readonly network: Network = DEFAULT_NETWORK,
    private readonly passkeyDeps: PasskeyDeps = {},
  ) {
    purgeLegacyKeystore()
  }

  /**
   * Follow the vault's locks and the other tabs (call from an effect; returns the unsubscribe,
   * so a discarded instance, as React StrictMode makes, holds no listener):
   * - the 12-hour auto-lock or a lock in another tab ends the session, so the UI offers Unlock
   *   instead of a signed-in header whose every write fails;
   * - another tab kept a session: a locked tab picks it up; a tab still on a key that tab's
   *   renewal replaced (same identity, another key id) drops its stale key and picks up the new
   *   one, rather than finding the old key disabled and locking every tab (H3).
   */
  attach(): () => void {
    const offLock = onVaultLock(() => {
      if (this.state.session?.storage === 'vault' || this.state.session?.storage === 'session') {
        this.setState({ session: null, scope: null })
      }
    })
    const offKept = onSessionKept(() => {
      void (async () => {
        const session = this.state.session
        if (session === null) {
          if (!this.state.isLoading) await this.resume()
          return
        }
        if (session.storage !== 'vault') return
        const kept = await keptKeyId(this.network).catch(() => null)
        if (kept !== null && kept.identityId === session.identityId && kept.keyId !== session.keyId) await this.supersede()
      })()
    })
    watchOtherTabs(this.network)
    return () => {
      offLock()
      offKept()
    }
  }

  /**
   * This tab's key was replaced by another tab's renewal: drop it here and pick up the new one.
   * While a wallet renewal of it is still in flight the new key is not stored yet, so nothing
   * changes: the renewing tab (perhaps this one) still needs its unlock to store the new key and
   * carry the storage settings and encryption key over, and its keep then announces the new key
   * to every other tab ({@link attach}). Until then a write fails on the disabled key as usual.
   */
  private async supersede(): Promise<void> {
    const session = this.state.session
    if (session?.keyId !== undefined && walletRenewalInFlight(this.networkKey, session.identityId, session.keyId)) return
    this.abandonSignIn()
    await this.resume()
  }

  /** The deployment key of this controller's network (`testnet`, `devnet-sakura`). */
  private get networkKey(): string {
    return NETWORKS[this.network].key
  }

  /**
   * Whether this tab's key for `identityId` is no longer the one this browser stores (another
   * tab renewed it), or is being replaced by a wallet renewal (`./connection-id`: the wallet
   * disables it in the update that adds the new key, a moment before the renewing tab stores
   * that one): then its failure on chain is expected, and no reason to lock other tabs.
   */
  private async superseded(identityId: string, keyId: number | undefined): Promise<boolean> {
    if (keyId === undefined) return false
    if (walletRenewalInFlight(this.networkKey, identityId, keyId)) return true
    const stored = await storedKeyId(this.network, identityId).catch(() => null)
    return stored !== null && stored !== keyId
  }

  getState(): AuthState {
    return this.state
  }

  private spendListener: ((event: SpendEvent) => void) | null = null

  /** Told about every identity update this controller pays for (the spend ledger listens). */
  setSpendListener(listener: ((event: SpendEvent) => void) | null): void {
    this.spendListener = listener
  }

  /**
   * Report a charge made outside {@link charged} (identity creation, whose fee comes out of the
   * asset lock): the balance change from `balanceBefore`, measured as `write.ts` measures a
   * document write (read until it moves; null when it did not in time).
   */
  reportCharge(identityId: string, charge: KeyCharge): void {
    const before = charge.balanceBefore
    if (!this.spendListener || before === null) return
    void this.getSdk()
      .then((sdk) => measureActual(sdk, identityId, before))
      .then((actualCredits) => this.emitSpend(identityId, charge, actualCredits))
      .catch(() => undefined)
  }

  /**
   * Run a master-key identity update as this identity's only writer and record what it cost.
   * The balance is read before the update and measured after it while the writer lock is
   * still held, so a document write queued behind it cannot fold into this row (or this fee
   * into its). An update that returns `false` sent nothing (a revoke of an already disabled
   * key) and is not recorded; a failed one is recorded only if the balance moved (it landed,
   * or paid a fee).
   */
  private async charged<T>(identityId: string, kind: KeySpendKind, keyIdOf: (result: T | null) => number | null, update: () => Promise<T>, action?: string): Promise<T> {
    // Every paid identity update goes through here: none is sent while the devnet is moving.
    assertWritesAllowed()
    const sdk = await this.getSdk()
    // A read from a node still behind an earlier measured write counts as the last measured balance.
    const readBalance = (): Promise<bigint | null> =>
      readIdentityBalance(sdk, identityId)
        .then((read) => balanceBeforeWrite(sdk, identityId, read))
        .catch(() => null)
    return serialized(identityId, async () => {
      const before = await readBalance()
      const listening = before !== null && this.spendListener !== null
      let result: T
      try {
        result = await update()
      } catch (e) {
        // One read, no polling: most failures happen before anything is sent, and the error
        // should not wait on a balance that will not move.
        if (listening) {
          const now = await readBalance()
          if (now !== null && now !== before) this.emitSpend(identityId, { kind, keyId: keyIdOf(null), balanceBefore: before }, Number(before! - now), action)
        }
        throw e
      }
      if (listening && result !== false) {
        const actualCredits = await measureActual(sdk, identityId, before).catch(() => null)
        this.emitSpend(identityId, { kind, keyId: keyIdOf(result), balanceBefore: before }, actualCredits, action)
      }
      return result
    })
  }

  private emitSpend(identityId: string, { kind, keyId, balanceBefore }: KeyCharge, actualCredits: number | null, action?: string): void {
    this.spendListener?.({
      identityId,
      network: this.network,
      kind,
      repo: null,
      documentId: keyId === null ? 'identity' : `key-${keyId}`,
      estimateCredits: KEY_SPEND_ESTIMATES[kind],
      ...(KEY_SPEND_FLOORS[kind] !== undefined ? { estimateMinCredits: KEY_SPEND_FLOORS[kind] } : {}),
      actualCredits,
      balanceBefore,
      ...(action !== undefined ? { action } : {}),
    })
  }

  /** The UI showed the notice: clear it, so the next one (even the same text) shows too. */
  clearNotice(): void {
    if (this.state.notice) this.setState({ notice: null })
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private setState(patch: Partial<AuthState>): void {
    // The identity signed in last: Unlock preselects it among several stored keys (QW2-025).
    if (patch.session != null && patch.session.storage === 'vault') rememberLastIdentity(this.network, patch.session.identityId)
    this.state = { ...this.state, ...patch }
    for (const l of this.listeners) l(this.state)
  }

  /** The dash-forge contract group this network's keys are bound to. */
  private group(): string {
    const v2 = NETWORKS[this.network].v2
    if (!v2) throw new NotDeployedError(NETWORKS[this.network])
    return v2.group
  }

  /** The group's trust root as the bundled deployment pins it (`groupTrust`). */
  groupTrust(): GroupTrust {
    const trust = groupTrust(DEPLOYMENTS[NETWORKS[this.network].key])
    if (!trust) throw new NotDeployedError(NETWORKS[this.network])
    return trust
  }

  /**
   * Check the group on chain before offering to bind a key to it: throws a refusal, or returns
   * the members this build does not know (shown on the key-creation screen).
   */
  async checkGroup(): Promise<GroupCheck> {
    return assertGroupHolds(await this.getSdk(), this.group(), this.groupTrust())
  }

  /** Whether this network supports limited keys (protocol 14 + a forge-v2 group). */
  supportsLimitedKeys(): boolean {
    return NETWORKS[this.network].v2 !== null
  }

  /**
   * A {@link WriteAuth} bound to the current session. `getSigningKeyWif()` reads the unlocked
   * key at signing time, throwing a {@link WriteAuthError} when the vault has locked.
   */
  get writeAuth(): WriteAuth | null {
    const session = this.state.session
    if (!session) return null
    const network = this.network
    const identityId = session.identityId
    const pick = (contractId?: string): string => {
      // The session as it is now, not as it was when this signer was made.
      const current = this.state.session
      if (!current || current.identityId !== identityId) throw new WriteAuthError('this browser is signed out — sign in to sign')
      const secret = unlockedSecret(network, identityId)
      if (!secret) throw new WriteAuthError('this browser is locked — unlock it to sign')
      // A pasted key (tab-only, advanced) is the user's own choice of power: no scoping.
      if (current.storage !== 'vault') return secret.wif
      // A vault key only ever signs on Forge's contracts, named by the write.
      const forge = NETWORKS[network].v2
      if (forge === null || !isSigningContract(forge, contractId)) {
        throw new WriteAuthError(`this browser's key signs only Dash Forge writes${contractId ? ` (not ${contractId})` : ''}`)
      }
      if (this.scopes.main && scopeCovers(this.scopes.main, forge, contractId)) {
        // A wallet's App Connect key starts no write in its last minutes: one signed now could
        // reach a block after it expired (APP_CONNECT_PROFILE.md). Renew it in the wallet.
        const expiresAt = current.keyLimits?.expiresAt
        if (renewableInWallet(current.origin) && expiresAt != null && expiresAt - Date.now() <= APP_CONNECT_SIGNING_EXPIRY_MARGIN_MS) {
          throw new KeyUnusableError('expired')
        }
        noteSessionUse(network)
        return secret.wif
      }
      const extra = secret.extra?.find((e) => {
        if (e.holdOnly) return false
        const scope = this.scopes.extra.get(e.keyId)
        return scope !== undefined && scopeCovers(scope, forge, contractId)
      })
      if (extra) return extra.wif
      // A resumed tab holds the limited key only: wallet grants open with an interactive unlock.
      if (unlockScope(network, identityId) === 'signing') throw new UnlockNeededError()
      throw new MissingGrantError()
    }
    return { identityId, network, getSigningKeyWif: pick }
  }

  /**
   * The session's main key, for signing an off-chain request to an optional Forge service
   * (`docs/design/service-auth.md`). Those signatures cover a domain-separated digest that can
   * never be a state transition, so this is not a way around the vault's contract scoping: the
   * key still signs no write outside Forge. Throws a {@link WriteAuthError} when signed out or
   * locked. The key is read on chain first: one disabled or expired since the session opened (a
   * wallet disconnect) signs nothing, and the session ends.
   */
  async checkedServiceKey(): Promise<ReturnType<AuthController['serviceKey']>> {
    const key = this.serviceKey()
    const origin = this.state.session?.origin ?? null
    const identity = await authSdk(await this.getSdk()).identities.fetch(key.identityId)
    if (!identity) throw new WriteAuthError(`identity ${key.identityId} not found on ${this.network}`)
    if (!(await findSigningKey(identity, key.wif, this.network, SECURITY_LEVEL.HIGH))) {
      const failure = keyFailure(identity, key.keyId, origin)
      // Disabled or expired on chain: the session ends as a balance read would end it. A failed
      // read there must not replace the failure already found.
      if (failure.definite) await this.refreshBalance().catch(() => undefined)
      throw failure
    }
    return key
  }

  /**
   * {@link serviceKey} without the chain check: callers that sign a service request use
   * {@link checkedServiceKey}, which refuses a key disabled since the session opened.
   */
  serviceKey(): { readonly identityId: string; readonly keyId: number; readonly wif: string; readonly keyType?: number } {
    const session = this.state.session
    if (!session) throw new WriteAuthError('this browser is signed out — sign in to sign')
    const secret = unlockedSecret(this.network, session.identityId)
    if (!secret) throw new WriteAuthError('this browser is locked — unlock it to sign')
    // A pasted key's secret has no id of its own (-1): name it by the key found on chain.
    const keyId = secret.keyId >= 0 ? secret.keyId : (session.keyId ?? secret.keyId)
    // The session's key type, only while the session is still on this key (a renewal stores
    // the new key before the session reopens on it).
    const keyType = session.keyId === keyId ? session.keyType : undefined
    return { identityId: session.identityId, keyId, wif: secret.wif, ...(keyType !== undefined ? { keyType } : {}) }
  }

  /** Times the named steps of the running sign-in (`lib/step-timing.ts`, L-20); one clock per run. */
  private stepTimer = stepClock('sign-in')

  /** The verified scopes of the open session's keys (main, and extra grants by key id). */
  private scopes: Scopes = { main: null, extra: new Map() }

  /** Vaults stored on this device for this network (for the unlock chooser). */
  storedVaults(): Promise<VaultInfo[]> {
    return listVaults(this.network).then((vaults) =>
      vaults.map((v) => (keyDisconnected(this.network, v.identityId) === v.keyId ? { ...v, disconnected: true as const } : v)),
    )
  }

  private async run<T>(fn: () => Promise<T>): Promise<T> {
    this.stepTimer = stepClock('sign-in')
    this.setState({ isLoading: true, error: null, step: null })
    try {
      const v = await fn()
      this.setState({ isLoading: false, step: null })
      return v
    } catch (e) {
      this.setState({ isLoading: false, error: errorMessage(e), step: null })
      throw e
    } finally {
      this.stepTimer(null)
    }
  }

  /** Name the step a running sign-in is on. */
  private step(text: string): void {
    this.stepTimer(text)
    this.setState({ step: text })
  }

  /**
   * Open a session for an unlocked secret: re-verify the key on chain, load balance + limits.
   * On failure the unlocked key is dropped again, so no key sits in memory without a session.
   */
  private async open(
    secret: VaultSecret,
    storage: AuthSession['storage'],
    knownLimits?: KeyLimits,
    releaseOnFailure = true,
  ): Promise<AuthSession> {
    const generation = vaultLockGeneration()
    try {
      const sdk = await this.getSdk()
      const balanceReadAt = Date.now()
      const identity = await authSdk(sdk).identities.fetch(secret.identityId)
      if (!identity) throw new WriteAuthError(`identity ${secret.identityId} not found on ${this.network}`)
      const origin = storage === 'vault' ? await storedOrigin(this.network, secret.identityId, secret.keyId).catch(() => null) : null
      const match = await findSigningKey(identity, secret.wif, this.network, SECURITY_LEVEL.HIGH)
      if (!match) throw keyFailure(identity, secret.keyId, origin)
      const keyType = identity.publicKeys.find((k) => k.keyId === match.keyId)?.keyTypeNumber
      const keyLimits = knownLimits ?? (await readKeyLimits(sdk, secret.identityId, match.keyId).catch(() => null))
      let extra: Pick<AuthSession, 'grants' | 'groupKey' | 'unlimited' | 'unbounded' | 'origin'> = {}
      if (storage === 'vault') {
        const forge = NETWORKS[this.network].v2
        if (!forge) throw new KeyNotUsableError(new NotDeployedError(NETWORKS[this.network]).message)
        extra = await this.verifyScopes(identity, secret, match.keyId, forge)
        if (origin !== null) extra = { ...extra, origin }
      } else {
        const forge = NETWORKS[this.network].v2
        const key = identity.publicKeys.find((k) => k.keyId === match.keyId)
        const scope = forge && key ? keyScope(key, forge) : null
        extra = { groupKey: scope !== null && coversGroup(scope) }
      }
      // Held to be disabled later: listed while still live on the identity.
      const heldOnly = (secret.extra ?? [])
        .filter((e) => e.holdOnly && identity.publicKeys.some((k) => k.keyId === e.keyId && k.disabledAt === undefined))
        .map((e) => e.keyId)
      const session: AuthSession = {
        identityId: secret.identityId,
        balance: balanceBeforeWrite(sdk, secret.identityId, identity.balance).toString(),
        balanceReadAt,
        network: this.network,
        keyLimits,
        keyId: match.keyId,
        ...(keyType !== undefined ? { keyType } : {}),
        storage,
        ...extra,
        ...(heldOnly.length ? { heldOnly } : {}),
      }
      // Locked (here or in another tab) while this ran: the lock wins.
      if (generation !== vaultLockGeneration()) throw new VaultLockedError('this browser locked while signing in — unlock to continue')
      // The identity just read is compared with what this device saw last: no read of its own.
      const own = [match.keyId, ...(secret.extra ?? []).map((e) => e.keyId)]
      const user = NETWORKS[this.network].v2?.user
      const added = storage === 'vault' ? checkKeys(this.network, secret.identityId, identity.publicKeys.map((k) => watched(k, user)), own) : []
      const group = NETWORKS[this.network].v2?.group
      const shapes = new Map(identity.publicKeys.map((k) => [k.keyId, isForgeSignInKey(k, group)]))
      const newKeys = markExpected(this.network, secret.identityId, added, shapes)
      this.setState({ session, scope: unlockScope(this.network, secret.identityId), newKeys })
      if (storage === 'vault') {
        clearKeyDisconnected(this.network, secret.identityId)
        void this.keep(session).catch(() => undefined)
        // The wallet's forge-user key is the members-only key only of an identity with none of its own.
        const core = NETWORKS[this.network].v2?.core
        if (core !== undefined && usableEncryptionKey(identity.publicKeys as unknown as EncKeyLike[], core) === null) {
          await holdSyncKeyForEncryption(this.network, secret.identityId)
        }
      }
      return session
    } catch (e) {
      // Only positive evidence that the key is disabled or expired on chain ends the session in
      // every tab (M1: a key a lagging node does not show yet is unknown), and not when another
      // tab's renewal replaced it (H3). Anything else only drops what this attempt unlocked.
      if (e instanceof KeyNotUsableError && e.definite && !(await this.superseded(secret.identityId, secret.keyId))) {
        lockVault()
        if (e instanceof KeyDisconnectedError) markKeyDisconnected(this.network, secret.identityId, secret.keyId)
      } else if (releaseOnFailure) releaseUnlocked()
      throw e
    }
  }

  /**
   * Keep the signing key for later page loads ("Stay signed in for public repos"): only a main
   * key with a budget and an expiry on chain, never a wallet's unlimited key.
   */
  private async keep(session: AuthSession): Promise<void> {
    // Only a key bounded to Forge's contracts: an unbounded one could sign on any contract.
    const limited = session.keyLimits?.total != null && session.keyLimits.expiresAt != null && session.unlimited !== true && session.unbounded !== true
    await keepUnlocked(this.network, session.identityId, limited, this.sessionHint(session))
  }

  /** What a later page load shows at once for a kept session (no key material). */
  private sessionHint(session: AuthSession): SessionHint {
    // The read time means nothing to a later page load: its balance is shown as not yet read.
    const { balanceReadAt: _readAt, ...kept } = session
    return { session: kept, scopes: { main: this.scopes.main, extra: [...this.scopes.extra] } }
  }

  /**
   * Pick up the session an earlier page load or another tab kept (see `vault.ts`
   * {@link resumeVault}): shown at once from its hint, then re-verified on chain in the
   * background. A key found disabled or expired locks every tab; a read that fails keeps the
   * session (every write checks the key again before it signs). Resolves once the session shows,
   * or with false when there was nothing to pick up.
   */
  resume(): Promise<boolean> {
    // One at a time (StrictMode runs effects twice; a kept-session event can race the first).
    this.resumeInFlight ??= this.resumeOnce().finally(() => {
      this.resumeInFlight = null
      if (this.state.resuming) this.setState({ resuming: false })
    })
    return this.resumeInFlight
  }

  private resumeInFlight: Promise<boolean> | null = null

  private async resumeOnce(): Promise<boolean> {
    if (this.state.session !== null) return false
    // Bounded: a blocked or slow IndexedDB must not leave the header spinning (L4).
    const kept = await withTimeout(resumeVault(this.network), PLATFORM_READ_MS, 'Reading the kept session').catch(() => null)
    if (kept === null) return this.resumeDeviceKey()
    const { secret } = kept
    const hint = parseHint(kept.hint, secret, this.network)
    // No usable hint: show nothing signed in until the key is verified (bounded, as above).
    if (hint === null) {
      this.setState({ resuming: false })
      return this.open(secret, 'vault').then(() => true, () => false)
    }
    // One update: the header never shows "Sign in" between the two. The background check
    // replaces the hint's facts (balance, scopes) with what the chain says.
    this.scopes = hint.scopes
    // The hint's balance is from when the session was kept: shown, but not as a fresh read.
    const { balanceReadAt: _keptAt, ...shown } = hint.session
    this.setState({ session: shown, resuming: false, scope: 'signing' })
    void this.open(secret, 'vault', undefined, false).catch(async (e: unknown) => {
      if (!(e instanceof KeyNotUsableError)) return
      // Replaced by another tab's renewal meanwhile: pick up the new key.
      if (await this.superseded(secret.identityId, secret.keyId)) return this.supersede()
      if (!e.definite) return
      // open() already locked every tab; drop what is shown.
      this.setState({ session: null, scope: null, notice: `Signed out: ${errorMessage(e)}.` })
    })
    return true
  }

  /**
   * A key kept for this browser alone (no passkey or passphrase) opens on page load without a
   * prompt, unless "Stay signed in" is off. The newest such key wins when there are several.
   */
  private async resumeDeviceKey(): Promise<boolean> {
    // Never in a frame or on a shared origin, and never after a lock until opened on purpose.
    if (askToUnlockEveryVisit() || framed() || sharedOriginProblem() !== null || !deviceResumeAllowed()) return false
    const since = lockMarker()
    const vaults = await withTimeout(listVaults(this.network), PLATFORM_READ_MS, 'Reading the stored keys').catch(() => [])
    // The identity this browser used last, never another one it happens to hold.
    const last = readLastIdentity(this.network)
    const device = vaults.find((v) => v.identityId === last && v.staged !== true && v.methods.length === 1 && v.methods[0] === 'device')
    if (device === undefined || this.state.session !== null) return false
    return this.unlock(device.identityId, 'device', since).then(
      () => true,
      () => false,
    )
  }

  /**
   * Protect a key kept by this browser alone with a passkey or passphrase (no new key, no fee),
   * then open the rest of the vault: private content and storage settings can then be added.
   */
  async protectKey(protection: Protection): Promise<AuthSession> {
    const session = this.state.session
    if (session === null) throw new VaultLockedError('sign in first')
    deferBackupOffer(this.network, session.identityId, protection)
    return this.run(async () => this.open(await protectVault(this.network, session.identityId, protection), 'vault'))
  }

  /**
   * How much of the vault this tab holds open: `signing` after a reload picked up a kept session
   * (public-repo writes only; private repos, storage settings and wallet grants need
   * {@link unlockMore}), `full` after an interactive unlock, null when signed out or locked.
   */
  unlockScope(): 'full' | 'signing' | null {
    const session = this.state.session
    return session === null ? null : unlockScope(this.network, session.identityId)
  }

  /**
   * Open the rest of the vault in this tab (the encryption key, storage settings, wallet grants)
   * after a reload picked up a signing-only session: one passkey gesture, or the passphrase. The
   * result stays in this tab's memory only.
   */
  async unlockMore(method: UnlockMethod): Promise<AuthSession> {
    const session = this.state.session
    if (session === null) throw new VaultLockedError('sign in first')
    return this.unlock(session.identityId, method)
  }

  /** Turn "Stay signed in for public repos" off (`on`: ask on every visit) or on (keeps now). */
  async setAskToUnlockEveryVisit(on: boolean): Promise<void> {
    await setAskToUnlockEveryVisit(on)
    const session = this.state.session
    if (!on && session?.storage === 'vault') await this.keep(session)
  }

  /**
   * A sign-in that did not finish (an identity creation that failed or was cancelled): drop the
   * key it unlocked in this tab. Other tabs keep their sessions.
   */
  abandonSignIn(): void {
    releaseUnlocked()
    this.setState({ session: null })
  }

  /**
   * Work out what the vault's keys may sign: the main key must be inside Forge's contracts
   * (a key on an old contract group, or another app's, opens no session), and each extra grant
   * that is still live, HIGH, controlled by its stored key and inside one Forge contract is kept.
   */
  private async verifyScopes(
    identity: WasmIdentity,
    secret: VaultSecret,
    keyId: number,
    forge: ForgeIds,
  ): Promise<Pick<AuthSession, 'grants' | 'groupKey' | 'unlimited' | 'unbounded'>> {
    const mainKey = identity.publicKeys.find((k) => k.keyId === keyId)
    if (!mainKey) throw new KeyNotUsableError()
    const main = keyScope(mainKey, forge)
    if (main === null) {
      const bounds = mainKey.contractBounds?.toJSON()
      throw new KeyNotUsableError(
        bounds?.$type === 'contractGroup'
          ? "this browser's key is bound to an old dash-forge contract group — renew it"
          : "this browser's key is bound to contracts outside Dash Forge",
        true,
      )
    }
    const extraScopes = new Map<number, KeyScope>()
    let core = main.core
    let collab = main.collab
    let community = main.community
    let meta = main.meta
    let unbounded = main.unbounded
    let groupKey = coversGroup(main)
    let unlimited = hasNoLimits(mainKey)
    for (const e of secret.extra ?? []) {
      // Held only to be disabled later: it grants nothing.
      if (e.holdOnly) continue
      const k = identity.publicKeys.find((x) => x.keyId === e.keyId)
      if (!k) continue
      let scope: KeyScope
      try {
        // A malformed or stale grant is skipped, never a reason to fail the unlock.
        scope = checkWalletKey(k, e.wif, forge, this.network)
      } catch {
        continue
      }
      extraScopes.set(e.keyId, scope)
      core ||= scope.core
      collab ||= scope.collab
      community ||= scope.community
      meta ||= scope.meta
      unbounded ||= scope.unbounded
      groupKey ||= coversGroup(scope)
      unlimited ||= hasNoLimits(k)
    }
    this.scopes = { main, extra: extraScopes }
    return { grants: { core, collab, community, meta }, groupKey, unlimited, unbounded }
  }

  /**
   * Move a registered key into the vault's main record. Registered and staged (D-016) but not
   * moved: the key is safe on this device, and the next unlock finishes the move.
   */
  private async commitKey(secret: VaultSecret, protection: Protection, options: Parameters<typeof storeInVault>[3] = {}): Promise<StoreOutcome> {
    deferBackupOffer(this.network, secret.identityId, protection)
    try {
      return await storeInVault(this.network, secret, protection, options)
    } catch (e) {
      if (e instanceof VaultChangedError) throw e
      if (await hasStaged(this.network, secret.identityId).catch(() => false)) {
        throw new Error(`The new key is registered and saved on this device, but finishing sign-in failed (${errorMessage(e)}). Unlock to continue.`)
      }
      throw e
    }
  }

  /**
   * Store a freshly registered limited key in the vault and open its session. If the key is
   * stored but the session cannot open yet (a read failed), say so: the key is safe and
   * unlocking will continue.
   */
  private async adopt(identityId: string, key: LimitedKey, protection: Protection, committed?: StoreOutcome): Promise<AuthSession> {
    const secret: VaultSecret = { identityId, keyId: key.keyId, wif: key.wif }
    const outcome = committed ?? (await this.commitKey(secret, protection))
    this.noteDropped(
      outcome,
      'Your storage settings were encrypted with the previous key, which was locked when you renewed it, so they could not be carried over. Add your storage again in Settings → Storage.',
    )
    if (outcome.readBackFailed) {
      this.setState({ notice: "Signed in, but this browser may not keep the key after it closes (its storage did not read back). Keep your identity file or recovery phrase handy." })
    }
    try {
      return await this.open(secret, 'vault', key.limits)
    } catch (e) {
      throw new Error(`Key saved on this device, but signing in did not finish (${errorMessage(e)}). Unlock to continue.`)
    }
  }

  /**
   * Store a key in the vault before it is registered on chain (identity creation). It stays
   * unlocked for the {@link openStored} that follows; a failed run calls {@link logout}.
   */
  async persistKey(secret: VaultSecret, protection: Protection, options: { readonly staged?: boolean } = {}): Promise<void> {
    deferBackupOffer(this.network, secret.identityId, protection)
    if (options.staged) await stageInVault(this.network, secret, protection)
    else await storeInVault(this.network, secret, protection)
  }

  /**
   * Import an identity file or mnemonic once: its master key signs one IdentityUpdate that
   * registers a limited key for this browser (disabling the key this device held for it
   * before, when renewing), and is not retained. Only the limited key is kept, encrypted under
   * `protection`.
   */
  async importIdentity(
    input: { fileText: string } | { mnemonic: string; identityId: string },
    protection: Protection,
    request?: LimitedKeyRequest,
    options: {
      readonly enablePrivateRepos?: boolean
      /** Replace the key this browser holds for the identity (renewal), even when found by words. */
      readonly renew?: boolean
    } = {},
  ): Promise<AuthSession> {
    return this.run(async () => {
      let identityId: string
      let foundByWords = false
      let masterWif: string | null
      // Opt-in (`ux-dx-spec.md` §2.3): the identity's ENCRYPTION key from the same file or
      // phrase, checked against the identity and sealed beside the limited key.
      let material: EncryptionMaterial | { mnemonic: string } | null = null
      if (options.enablePrivateRepos === true) {
        material = 'fileText' in input ? encryptionMaterialFromFile(input.fileText) : { mnemonic: input.mnemonic }
      }
      try {
      if ('fileText' in input) {
        const m = masterMaterialFromFile(input.fileText)
        this.checkFileNetwork(m.networkKey)
        identityId = m.identityId
        masterWif = m.masterWif ?? (m.mnemonic ? (await deriveMasterKey(m.mnemonic, this.network)).wif : null)
      } else {
        const givenId = input.identityId.trim()
        const idProblem = givenId === '' ? null : identityIdProblem(givenId)
        if (idProblem !== null) throw new WriteAuthError(idProblem)
        this.step('Checking the recovery phrase')
        if (!(await isValidMnemonic(input.mnemonic))) throw new Error(await invalidMnemonicMessage(input.mnemonic))
        const master = await deriveMasterKey(input.mnemonic, this.network)
        masterWif = master.wif
        identityId = input.identityId.trim()
        // The words alone: the identity is the one holding their master key.
        if (identityId === '') {
          this.step('Finding the identity of these words')
          identityId = await withPlatformRead(
            identityOfMasterKey(await this.getSdk(), master.publicKeyHex, this.network),
            'Finding the identity of these words',
          )
          foundByWords = true
        }
      }
      if (!masterWif) throw new Error('no master key found')
      this.requireFullUnlock(identityId)
      this.step("Checking this browser's stored keys")
      const stored = (await listVaults(this.network)).find((v) => v.identityId === identityId)
      // A key that only got staged (a sign-in that did not finish) is no key to replace or
      // disable: this is a first registration, priced as one (QW3-007). Its stage stays, and
      // one that may have landed refuses to be overwritten (PendingRenewalError: unlock first).
      const previous = stored?.staged === true ? undefined : stored
      // Found from the words, and this browser already holds a key for it: the user never saw
      // the "Unlock it instead" choice, so don't turn signing back in into a paid renewal.
      // `renew` is a renewal of the signed-in identity only: words that found another identity
      // this browser holds still get the choice.
      const renewing = options.renew === true && this.state.session?.identityId === identityId
      if (foundByWords && stored && !renewing) throw new AlreadyStoredError(identityId)
      this.step('Connecting to Dash Platform')
      const sdk = await this.getSdk()
      // Renewing also disables the wallet keys this browser holds for the identity (a shipped
      // wallet's keys have no limits: replacing them is how they get limits). That needs them
      // unlocked: replacing a locked wallet-key vault would forget keys it cannot disable.
      if (previous) await this.assertUnlockedIfWalletKeys(sdk, identityId, previous.keyId)
      const held = this.heldKeys(identityId)
      this.step('Registering the key on Platform')
      // The master key lives in this closure until the update is signed (a JS string cannot be
      // wiped; nothing else keeps a reference to it).
      const signWith = masterWif
      // D-016: stage (store and read back) → the identity update that registers the key and
      // disables the old key and wallet grants → commit to the main record, all under this
      // identity's one writer lock, so another tab cannot stage or commit in between. If this
      // browser cannot keep the key, nothing changes on chain. A failure after the stage keeps
      // it: the next unlock asks Platform whether it was registered, and adopts it or keeps
      // waiting (it is only dropped on proof it never was).
      const { key, committed } = await this.wordedMasterError(identityId, 'mnemonic' in input && !foundByWords ? input.mnemonic : null, renewing ? 'signed-in' : 'import', () => this.charged(identityId, previous ? 'key:renew' : 'key:register', (r) => r?.key.keyId ?? null, async () => {
        const registered = await registerLimitedKey(sdk, {
          network: this.network,
          identityId,
          masterWif: signWith,
          group: this.group(),
          ...(previous ? { replaceKeyId: previous.keyId } : {}),
          ...(held.length ? { disableHeld: held } : {}),
          trust: this.groupTrust(),
          ...(request ? { request } : {}),
          persist: (k) => stageInVault(this.network, { identityId, keyId: k.keyId, wif: k.wif }, protection),
          // Nothing reached Platform (its nonce read failed): no key is left staged here (QW3-007).
          unpersist: (k) => abandonStaged(this.network, identityId, k.keyId),
        })
        this.step(protection.passkey ? 'Saving the key with your passkey' : 'Saving the key in this browser')
        return { key: registered, committed: await this.commitKey({ identityId, keyId: registered.keyId, wif: registered.wif }, protection) }
      }))
      // This import brings the encryption key again (enableEncryption below says if it cannot):
      // the old copy the replacement could not carry over is not "lost" (QW-052).
      const session = await this.adopt(identityId, key, protection, material !== null ? { ...committed, encryptionKeyDropped: false } : committed)
      if (material !== null) {
        this.step('Setting up members-only content')
        await this.enableEncryption(identityId, material)
      }
      return this.keyChanged(session)
      } finally {
        if (material !== null && 'keys' in material) wipeMaterial(material)
      }
    })
  }

  /** Tell the user what a renewal could not carry over (one notice, both parts). */
  private noteDropped(outcome: StoreOutcome, storageText: string): void {
    const parts = [...(outcome.storageSettingsDropped ? [storageText] : []), ...(outcome.encryptionKeyDropped ? [ENCRYPTION_KEY_DROPPED] : [])]
    if (parts.length > 0) this.setState({ notice: parts.join(' ') })
  }

  /**
   * Seal the identity's encryption key into the vault from an identity file's material or a
   * recovery phrase. Signing in never fails on it: when the identity has no usable encryption
   * key (or the material cannot open one), the user is told how to add one.
   */
  private async enableEncryption(identityId: string, material: EncryptionMaterial | { mnemonic: string }): Promise<void> {
    const core = NETWORKS[this.network].v2?.core
    if (core === undefined) return
    try {
      const sdk = await timed(PRIVATE_REPOS_FLOW, 'connect', () => this.getSdk())
      const keyId = await importEncryptionKey(sdk, this.network, identityId, core, material, NETWORKS[this.network].v2?.user)
      if (keyId === null) {
        this.setState({
          notice:
            'This identity has no encryption key that your file or phrase can open, so members-only and private content is not readable here yet. Settings → Members-only and private content registers one (one master-key signature).',
        })
      }
    } catch (e) {
      this.setState({ notice: `Signed in, but private repos could not be enabled: ${errorMessage(e)}` })
    }
  }

  /**
   * Run a paid identity update made elsewhere (Settings → Keys registering an encryption key)
   * through the ledger: as this identity's only writer, with its cost measured and recorded.
   * `update` resolves with whether it sent anything. `action`: the user action it belongs to
   * (`lib/spend-toast.ts` `spendAction`), whose one toast then carries its charge.
   */
  chargedUpdate(identityId: string, kind: KeySpendKind, update: () => Promise<boolean>, action?: string): Promise<boolean> {
    return this.charged(identityId, kind, () => null, update, action)
  }

  /** Refuse an identity file made for another network (a testnet key on a devnet build). */
  checkFileNetwork(networkKey: string | null): void {
    const buildKey = NETWORKS[this.network].key
    if (!identityFileMatchesNetwork(networkKey, buildKey)) {
      throw new Error(`This identity file is for ${networkKey}, but this site is on ${buildKey}. Choose the file made for ${buildKey}.`)
    }
  }

  /**
   * Adopt the limited key `dg auth keys add --for-browser` sealed to `request` (TS-06,
   * `./key-handoff`): open the reply, check the key on chain (live, Forge-bound, limited, and
   * controlled by the private key it carries) before anything is stored, then keep it in the
   * vault like an imported key. Nothing is signed here: dg paid for and registered the key.
   * Renewing (`renew`) takes only a key for the signed-in identity, and `identityId` (the key
   * the page asked dg to replace) only a key for that identity.
   */
  async adoptHandoffKey(reply: string, request: HandoffRequest, protection: Protection, options: { readonly renew?: boolean; readonly identityId?: string } = {}): Promise<AuthSession> {
    return this.run(async () => {
      const network = NETWORKS[this.network].key
      const payload = parseHandoffPayload(await openHandoffReply(reply, network, request.secret), network)
      const { identityId } = payload
      const signedIn = this.state.session?.identityId ?? null
      if (options.renew === true && signedIn !== null && identityId !== signedIn) {
        throw new WriteAuthError(`dg made this key for ${shortId(identityId)}, but you are renewing the key of ${shortId(signedIn)}. Sign dg in as ${shortId(signedIn)} (or pass --master with its identity file) and run the command again.`)
      }
      if (options.identityId !== undefined && identityId !== options.identityId) {
        throw new WriteAuthError(
          `dg made this key for ${shortId(identityId)}, but this page asked for one for ${shortId(options.identityId)}. Nothing was stored. Disable the new key with "dg auth keys disable ${payload.keyId}", then run the command shown here again.`,
        )
      }
      this.requireFullUnlock(identityId)
      const sdk = await this.getSdk()
      // A key this browser holds for the identity must be the one dg replaced: otherwise it
      // would stay live on chain with nothing holding it. Checked before anything is stored.
      const previous = (await listVaults(this.network)).find((v) => v.identityId === identityId && v.staged !== true)
      if (previous !== undefined && payload.replacedKeyId !== previous.keyId) {
        throw new WriteAuthError(
          `This browser already holds key #${previous.keyId} for ${shortId(identityId)}, and dg did not disable it. Nothing was stored. Disable the new key with "dg auth keys disable ${payload.keyId}", then renew from Settings (or Unlock → Replace this key with dg).`,
        )
      }
      const blocker = previous !== undefined ? await this.handoffBlocker(identityId) : null
      if (blocker !== null) throw new WriteAuthError(`${blocker} Nothing was stored; disable the new key with "dg auth keys disable ${payload.keyId}".`)
      this.step('Checking the key on Platform')
      let limits: KeyLimits
      try {
        limits = await verifyLimitedKey(sdk, identityId, payload.keyId, this.group(), this.network, payload.wif)
      } catch (e) {
        throw new WriteAuthError(`This key can't be used here: ${errorMessage(e)}. Nothing was stored.`)
      }
      this.step(protection.passkey ? 'Saving the key with your passkey' : 'Saving the key in this browser')
      const key: LimitedKey = { keyId: payload.keyId, wif: payload.wif, limits }
      // Checked again in the vault write's own transaction: another tab may have stored a key
      // for the identity since `previous` was read.
      let committed: StoreOutcome
      try {
        committed = await this.commitKey({ identityId, keyId: key.keyId, wif: key.wif }, protection, { origin: 'dg', expectHeldKeyId: previous?.keyId ?? null })
      } catch (e) {
        if (!(e instanceof VaultChangedError)) throw e
        throw new WriteAuthError(`Another tab changed the key stored for ${shortId(identityId)} meanwhile. Nothing was stored; disable the new key with "dg auth keys disable ${payload.keyId}".`)
      }
      const core = NETWORKS[this.network].v2?.core
      const bringsEncryption = payload.encryptionKey !== undefined && core !== undefined
      // A reply that brings the encryption key again: the copy the replacement could not carry
      // over is reported only if that one cannot be kept either (below).
      const session = await this.adopt(identityId, key, protection, bringsEncryption ? { ...committed, encryptionKeyDropped: false } : committed)
      if (bringsEncryption && payload.encryptionKey !== undefined && core !== undefined) {
        this.step('Setting up members-only content')
        try {
          await adoptEncryptionKey(sdk, this.network, identityId, core, hexToBytes(payload.encryptionKey.privateKeyHex), NETWORKS[this.network].v2?.user)
        } catch (e) {
          const dropped = committed.encryptionKeyDropped ? ` ${ENCRYPTION_KEY_DROPPED}` : ''
          this.setState({ notice: `Signed in, but private repos could not be enabled: ${errorMessage(e)}.${dropped}` })
        }
      }
      // Kept: the request is spent. Until then a failed check can be retried with the same reply.
      request.wipe()
      return this.keyChanged(session)
    })
  }

  /**
   * Why a key from dg can't replace the key this browser holds for `identityId`, or null: dg
   * disables one Forge limited key by id, so wallet keys (the main key, or grants beside it)
   * would stay live after this device forgets them. Those renew with the identity file or phrase.
   */
  async handoffBlocker(identityId: string): Promise<string | null> {
    const stored = (await listVaults(this.network)).find((v) => v.identityId === identityId && v.staged !== true)
    if (stored === undefined) return null
    let wallet = await hasExtraKeys(this.network, identityId)
    if (!wallet) {
      const identity = await authSdk(await this.getSdk()).identities.fetch(identityId)
      const k = identity?.publicKeys.find((x) => x.keyId === stored.keyId)
      wallet = k !== undefined && k.disabledAt === undefined && !isForgeBrowserKey(k)
    }
    return wallet
      ? 'This browser holds wallet keys for this identity, which a key from dg cannot disable. Replace them with your identity file or recovery phrase instead, so they are disabled in the same update.'
      : null
  }

  /** Adopt a limited key obtained elsewhere (identity creation). */
  async adoptLimitedKey(identityId: string, key: LimitedKey, protection: Protection): Promise<AuthSession> {
    return this.run(() => this.adopt(identityId, key, protection))
  }

  /**
   * Adopt the keys a wallet granted (verified on chain by the caller): the first is the vault's
   * main key, each further one is kept as the grant for the contract it covers. An App Connect v2
   * grant (`origin: 'app-connect'`, `./app-connect-v2` `awaitV2Grant`) is one group-bound key;
   * its origin is stored with it, and a wallet renewal of this browser's key ends once it is stored.
   */
  async adoptWalletKeys(
    identityId: string,
    keys: readonly WalletKey[],
    protection: Protection,
    options: {
      /** Where the keys came from: `app-connect` for an App Connect v2 grant. */
      readonly origin?: 'app-connect'
      /** Give up this device's unfinished renewal (the user chose the wallet). */
      readonly discardPendingRenewal?: boolean
      /** The renewal's own passphrase or passkey, when the protection chosen here is not it. */
      readonly renewalUnlock?: UnlockMethod
      /** Give it up even though it cannot be opened (its key then stays live until it expires). */
      readonly dropUnopened?: boolean
      /** forge-user's encryption key from the same grant (settings sync); the caller wipes it. */
      readonly syncKey?: { readonly keyId: number; readonly secret: Uint8Array }
    } = {},
  ): Promise<AuthSession> {
    return this.run(async () => {
      const [main, ...rest] = keys
      if (!main) throw new Error('the wallet granted no key')
      const forge = NETWORKS[this.network].v2
      if (!forge) throw new NotDeployedError(NETWORKS[this.network])
      this.requireFullUnlock(identityId)
      const previous = (await listVaults(this.network)).find((v) => v.identityId === identityId && v.staged !== true)
      if (previous) await this.assertUnlockedIfWalletKeys(await this.getSdk(), identityId, previous.keyId)
      // An unfinished renewal here (D-016): the user chooses to finish it (unlock) or to carry
      // on with the wallet, which gives it up. Never a silent overwrite, never a dead end. Its
      // key may already be registered: it is kept beside the wallet's keys (never to sign), so
      // the next renewal or revoke disables it, and its staged record goes only in the write
      // that stores it. As this identity's one writer: no other tab's stage is dropped instead.
      return serialized(identityId, async () => {
        try {
          return await this.storeWalletKeys(identityId, main, rest, forge, protection, options, previous?.keyId ?? null)
        } finally {
          forgetPasskeyOutputs()
        }
      })
    })
  }

  private async storeWalletKeys(
    identityId: string,
    main: WalletKey,
    rest: readonly WalletKey[],
    forge: ForgeIds,
    protection: Protection,
    options: Parameters<AuthController['adoptWalletKeys']>[3] = {},
    /** The key id of the record found for this identity before the answer (null: none). */
    previousKeyId: number | null = null,
  ): Promise<AuthSession> {
    // A key without a budget or an expiry is never kept by this browser alone.
    const unlimited = [main, ...rest].some((k) => k.limits === null || k.limits.total == null || k.limits.expiresAt == null)
    if (unlimited && protection.device && !protection.passphrase && !protection.passkey) {
      throw new Error('This key has no spending limit: add a passkey or a passphrase.')
    }
    const appConnect = options.origin === 'app-connect'
    const pending = await stagedInfo(this.network, identityId)
    let given: ExtraKey | null = null
    if (pending !== null) {
      if (options.discardPendingRenewal !== true) throw new PendingRenewalChoiceError(pending.keyId)
      const staged =
        (await openStaged(this.network, identityId, protection).catch(() => null)) ??
        (options.renewalUnlock !== undefined ? await openStaged(this.network, identityId, options.renewalUnlock, true).catch(() => null) : null)
      if (staged === null && options.dropUnopened !== true) throw new PendingRenewalLockedError(pending.keyId, pending.methods, options.renewalUnlock !== undefined)
      if (staged !== null) given = { contractId: forge.core, keyId: staged.keyId, wif: staged.wif, holdOnly: true }
    }
    // Nothing this browser holds for the identity is dropped: the keys it held before stay
    // beside the new ones (a returning login keeps its forge-collab grant; a key the new
    // grant supersedes is still held, so a later revoke can disable it). Stale ones fall
    // out at the next unlock.
    //
    // An App Connect grant disables the key of the wallet's previous grant for this browser (the
    // same connection id): a held key the chain shows disabled is dropped, since there is nothing
    // left to disable, and keeping it would make every later sign-in over a locked vault ask to
    // unlock a key that no longer opens anything.
    const fresh = new Set([main.keyId, ...rest.map((k) => k.keyId)])
    const disabled = appConnect ? await this.disabledKeyIds(identityId) : new Set<number>()
    // The wallet leaves a key it did not grant this browser live ({@link walletLeavesLive}): it is
    // held never to sign, so a master-key renewal or revoke disables it and no passkey keeps it.
    const previousOrigin = appConnect && previousKeyId !== null ? await storedOrigin(this.network, identityId, previousKeyId).catch(() => null) : 'app-connect'
    const replacedForeignKey = walletLeavesLive(previousOrigin, this.network) ? previousKeyId : null
    // A limited key for all of Forge replaces whatever the older code left: those keys are held
    // never to sign, so they no longer make the session unlimited.
    const supersedes = appConnect && main.limits !== null && !main.scope.unbounded && FORGE_CONTRACT_KINDS.every((k) => main.scope[k])
    const held: ExtraKey[] = this.heldKeys(identityId).map((h) => ('contractId' in h ? h : { contractId: forge.core, keyId: h.keyId, wif: h.wif }))
    const kept = [...held, ...(given ? [given] : [])]
      .filter((h, i, all) => !fresh.has(h.keyId) && !disabled.has(h.keyId) && all.findIndex((x) => x.keyId === h.keyId) === i)
      .map((h) => (supersedes || h.keyId === replacedForeignKey ? { ...h, holdOnly: true as const } : h))
    const extra = [...rest.map((k) => toExtraKey(k, forge)), ...kept]
    const secret: VaultSecret = { identityId, keyId: main.keyId, wif: main.wif, ...(extra.length ? { extra } : {}) }
    let stored: StoreOutcome
    deferBackupOffer(this.network, identityId, protection)
    try {
      stored = await storeInVault(this.network, secret, protection, {
        ...(pending !== null ? { dropStagedKeyId: pending.keyId } : {}),
        ...(options.origin !== undefined ? { origin: options.origin } : {}),
        // A wallet approval can take minutes: a key another tab stored meanwhile (a master-key
        // renewal) is not overwritten unseen.
        ...(appConnect ? { expectHeldKeyId: previousKeyId } : {}),
      })
    } catch (e) {
      if (!(e instanceof VaultChangedError)) throw e
      throw new WriteAuthError(`Another tab changed the key stored for ${shortId(identityId)} meanwhile, so the key your wallet just granted was not stored. Disable it in your wallet's connections, then sign in again.`)
    }
    // The new key is this browser's now: another tab that finds the old one disabled has been
    // superseded by the stored key id alone.
    if (appConnect) clearWalletRenewal(this.networkKey, identityId, previousKeyId)
    // Sync is optional: a key that cannot be kept leaves the session as it would be without it.
    if (options.syncKey) await storeSyncKey(this.network, identityId, options.syncKey.keyId, options.syncKey.secret).catch(() => undefined)
    this.noteDropped(stored, 'Your storage settings could not be carried over to the new key. Add your storage again in Settings → Storage.')
    try {
      return this.keyChanged(await this.open(secret, 'vault', main.limits ?? undefined, true))
    } catch (e) {
      throw new Error(`Key saved on this device, but signing in did not finish (${errorMessage(e)}). Unlock to continue.`)
    }
  }

  /**
   * The ids of `identityId`'s keys the chain shows disabled (positive evidence only: a read that
   * fails, or a key not shown, disables nothing here).
   */
  private async disabledKeyIds(identityId: string): Promise<Set<number>> {
    const identity = await authSdk(await this.getSdk()).identities.fetch(identityId).catch(() => undefined)
    return new Set((identity?.publicKeys ?? []).filter((k) => k.disabledAt !== undefined).map((k) => k.keyId))
  }

  /**
   * Start renewing this session's key in the wallet that granted it (origin `app-connect`): an App
   * Connect v2 request naming this identity (`IDENTITY_HINT`) with this browser's connection id,
   * so the wallet disables the current key in the update that adds the new one. Until the new key
   * is stored ({@link adoptWalletKeys} with origin `app-connect`) or {@link endWalletRenewal}, the
   * current key is marked as being replaced: another tab that finds it disabled drops it quietly
   * instead of locking every tab. Choose the protection (passphrase or passkey) before showing the
   * code, so that window stays short; the mark lapses on its own a while after the request does.
   * Needs the whole vault open in this tab, as storing the new key does.
   */
  async walletRenewalRequest(options: { readonly callbackUrl?: (requestHash: Uint8Array) => string | null; readonly sync?: boolean } = {}): Promise<WalletRenewalRequest> {
    const session = this.state.session
    if (!session || session.storage !== 'vault' || !renewsInWallet(session.origin, this.network, session.unlimited === true) || session.keyId === undefined) {
      throw new Error('Only a key your wallet granted can be renewed in your wallet. Renew it with your identity file or recovery phrase instead.')
    }
    const { identityId, keyId } = session
    this.requireFullUnlock(identityId)
    const forge = NETWORKS[this.network].v2
    if (!forge) throw new NotDeployedError(NETWORKS[this.network])
    // The new key is bound to the group as the first one was: check it still holds (throws).
    await this.checkGroup()
    const { timeMs } = await readChainClock(await this.getSdk())
    const req = newV2LoginRequest(this.network, forge, {
      connectionId: connectionId(this.networkKey),
      chainNow: timeMs,
      identityHint: identityId,
      ...(options.callbackUrl ? { callbackUrl: options.callbackUrl } : {}),
      // The same app as the grant it replaces: a wallet disables the previous key only for the same app.
      sync: options.sync !== false && forge.user !== undefined && grantedApp(this.networkKey, identityId) === forge.user,
    })
    markWalletRenewal(this.networkKey, identityId, keyId, req.expiresAt + WALLET_RENEWAL_GRACE_MS)
    return { ...req, identityHint: identityId, replacesKeyId: keyId }
  }

  /**
   * A wallet renewal ended without a new key (cancelled, expired, refused): drop its mark, unless
   * it is another renewal's (another tab's, of another key).
   */
  endWalletRenewal(req: Pick<WalletRenewalRequest, 'identityHint' | 'replacesKeyId'>): void {
    if (req.identityHint !== null) clearWalletRenewal(this.networkKey, req.identityHint, req.replacesKeyId)
  }

  /**
   * Why a v2 wallet sign-in cannot start now, or null. Any approval disables the key of the
   * wallet's previous grant for this browser (its connection id) before Forge sees the answer, and
   * nobody knows beforehand which identity will answer: a locked vault holding keys a master-key
   * update could not otherwise disable (wallet keys) must be unlocked first, while it still opens.
   */
  async walletSignInBlocker(): Promise<{ identityId: string; message: string } | null> {
    const sdk = await this.getSdk()
    for (const v of await listVaults(this.network)) {
      if (v.staged === true) continue
      try {
        await this.assertUnlockedIfWalletKeys(sdk, v.identityId, v.keyId)
      } catch (e) {
        if (e instanceof VaultLockedError) return { identityId: v.identityId, message: e.message }
        throw e
      }
    }
    return null
  }

  /**
   * Check the session's keys on chain again (App Connect's `invalidate`: a write was refused as
   * outside its key's bounds, 20014): the scopes, limits and balance are read afresh, and a key
   * found disabled or expired ends the session as on unlock. A read that fails rejects and keeps
   * the session as it was.
   */
  async recheckSession(): Promise<AuthSession | null> {
    const session = this.state.session
    if (!session || session.storage !== 'vault') return session
    const secret = unlockedSecret(this.network, session.identityId)
    if (!secret) return null
    return this.open(secret, 'vault', undefined, false)
  }

  /** Open the session of a key already in the vault and unlocked (identity creation). */
  async openStored(identityId: string, method: UnlockMethod | null, limits?: KeyLimits): Promise<AuthSession> {
    return this.run(async () => {
      const secret =
        unlockedSecret(this.network, identityId) ??
        (method === 'passkey'
          ? await unlockWithPasskey(this.network, identityId, (why) => this.step(why))
          : method === 'device'
            ? await unlockWithDevice(this.network, identityId)
            : method !== null
            ? await unlockWithPassphrase(this.network, identityId, method.passphrase)
            : null)
      if (!secret) throw new VaultLockedError('unlock to continue')
      if (method !== null) {
        const { secret: finished } = await this.finishStagedRenewal(identityId, method)
        if (finished) return this.keyChanged(await this.open(finished, 'vault'))
      }
      return this.open(secret, 'vault', limits)
    })
  }

  /** Unlock a stored vault and open its session. */
  /** `autoSince`: a page load opening a browser-only key by itself ({@link unlockWithDevice}). */
  async unlock(identityId: string, method: UnlockMethod, autoSince?: number): Promise<AuthSession> {
    return this.run(async () => {
      // Connect first: a connect that times out then fails before the passphrase (Argon2id)
      // or passkey prompt, so "Try again" does not ask for them twice.
      this.step('Connecting to Dash Platform')
      await this.getSdk()
      this.step(method === 'passkey' ? 'Unlocking with your passkey' : 'Unlocking')
      // Opens the main record, or the staged one when the method is the renewal's (D-016).
      const secret =
        method === 'passkey'
          ? await unlockWithPasskey(this.network, identityId, (why) => this.step(why))
          : method === 'device'
            ? await unlockWithDevice(this.network, identityId, autoSince)
            : await unlockWithPassphrase(this.network, identityId, method.passphrase)
      const { secret: finished, status } = await this.finishStagedRenewal(identityId, method)
      if (finished) return this.keyChanged(await this.open(finished, 'vault'))
      const main = (await listVaults(this.network)).find((v) => v.identityId === identityId && v.staged !== true)
      if (main === undefined || secret.keyId !== main.keyId) {
        // What opened is the staged key, not adopted: no session to open with it. Say why. (Only
        // this tab's attempt is dropped: another tab's session stays.)
        releaseUnlocked()
        throw new VaultLockedError(stagedUnlockMessage(status, main !== undefined))
      }
      return this.open(secret, 'vault')
    })
  }

  /**
   * A renewal or first import this device did not live to finish (the tab closed, or storing
   * failed, after the key was staged and registered; D-016) is finished here: when Platform has
   * the staged key live it becomes this browser's key. Called on every unlock and on a
   * restored session. Returns the adopted secret, or null (nothing staged, or not visible yet).
   * Throws when `method` does not open the staged record: the user chose another passphrase or
   * passkey for that renewal, and is told to use it (never a silent fallback to the old key).
   */
  async finishStagedRenewal(
    identityId: string,
    method: UnlockMethod,
  ): Promise<{ readonly secret: VaultSecret | null; readonly status: RecoverResult['status'] | 'none' }> {
    if (!(await hasStaged(this.network, identityId).catch(() => false))) return { secret: null, status: 'none' }
    const r = await recoverStaged(this.network, identityId, method, (s) => this.stagedKeyState(s))
    switch (r.status) {
      case 'adopted':
        this.noteDropped(
          r.outcome,
          'Your storage settings were encrypted with the key a renewal replaced, so they could not be carried over. Add your storage again in Settings → Storage.',
        )
        return { secret: r.secret, status: r.status }
      case 'locked':
        // Opened the current key; the renewal was protected differently. Keep working with the
        // current key and say how to finish the renewal (never a dead end).
        this.setState({
          notice:
            "This device has an unfinished key renewal, protected with another passphrase or passkey than this one. Lock and unlock with that one to finish it, or discard it in Settings → This browser's key.",
        })
        break
      case 'conflict':
        this.setState({
          notice:
            'This device has an unfinished key renewal from before your latest sign-in. It was kept; finish or discard it in Settings → This browser\'s key.',
        })
        break
    }
    return { secret: null, status: r.status }
  }

  /**
   * Give up this device's unfinished renewal. `unlockWith` (the renewal's own passphrase or
   * passkey) opens its key first, and it is kept beside the signed-in key, never to sign, so the
   * next renewal or revoke disables it; the staged record goes only once that is stored.
   * Without it (the user no longer has that passphrase), a key that was registered stays valid
   * on chain, unused, until it expires.
   */
  async abandonPendingRenewal(identityId: string, unlockWith?: UnlockMethod): Promise<void> {
    if (unlockWith !== undefined) this.requireFullUnlock(identityId)
    await serialized(identityId, async () => {
      const pending = await stagedInfo(this.network, identityId)
      if (pending === null) return
      if (unlockWith !== undefined) {
        if (this.unlockedVaultSecret(identityId) === null) throw new VaultLockedError('unlock this browser\'s key first')
        const forge = NETWORKS[this.network].v2
        const staged = await openStaged(this.network, identityId, unlockWith, true).finally(forgetPasskeyOutputs)
        if (staged === null || !forge) throw new PendingRenewalLockedError(pending.keyId, pending.methods, true)
        await addExtraKey(this.network, identityId, { contractId: forge.core, keyId: staged.keyId, wif: staged.wif, holdOnly: true })
        const session = this.state.session
        const identity = await authSdk(await this.getSdk()).identities.fetch(identityId).catch(() => undefined)
        const live = identity?.publicKeys.some((k) => k.keyId === staged.keyId && k.disabledAt === undefined) ?? false
        if (session?.identityId === identityId && live) {
          this.setState({ session: { ...session, heldOnly: [...new Set([...(session.heldOnly ?? []), staged.keyId])] } })
        }
      }
      await abandonStaged(this.network, identityId, pending.keyId)
    })
  }

  /**
   * The key this device stores for `identityId`, opened with the protection just chosen (a
   * create sheet reopened after its identity landed, L-06): the run checks it on chain and keeps
   * it instead of paying for a renewal. Null when none is stored or the protection does not
   * open it. The key stays unlocked for the {@link openStored} that follows; a failed run locks.
   */
  async storedKeyFor(identityId: string, protection: Protection): Promise<HeldBrowserKey | null> {
    const secret = await unlockWithProtection(this.network, identityId, protection).catch(() => null)
    if (secret === null) return null
    // Every other key held here (wallet grants, a renewal given up): a renewal from the sheet
    // disables them in the same update, as any renewal does, so none is left live unheld.
    const alsoHeld = (secret.extra ?? []).map((e) => ({ keyId: e.keyId, wif: e.wif }))
    return { keyId: secret.keyId, wif: secret.wif, ...(alsoHeld.length ? { alsoHeld } : {}) }
  }

  /** This device's unfinished renewal for `identityId`, if any (Settings → Keys shows it). */
  pendingRenewal(identityId: string): ReturnType<typeof stagedInfo> {
    return stagedInfo(this.network, identityId)
  }

  /**
   * What Platform says about a staged key: live, provably never registered, or not known.
   * "Never" needs proof: its key id is held on the identity by a different public key (another
   * update took the id, so this key can never be added under it). Anything else, including
   * "not there yet", is unknown: a node a block behind, or an update still in flight, must not
   * make this device delete a key it paid to register. Read a few times, as after a write.
   */
  private async stagedKeyState(secret: VaultSecret): Promise<StagedKeyState> {
    const sdk = await this.getSdk()
    // The key under the staged id, read a few times (a node a block behind shows none yet).
    const atId = await retryWhileMissing(async () => {
      const identity = await authSdk(sdk).identities.fetch(secret.identityId)
      return identity?.publicKeys.find((k) => k.keyId === secret.keyId) ?? null
    }, 4).catch(() => null)
    if (atId === null) return 'unknown'
    // This key under its id: the renewal landed. Live, or since expired or disabled, it was
    // registered and replaced the old key either way; adopting it lets a later renewal replace
    // it the normal way.
    return controlsKey(atId, secret.wif, this.network) ? 'registered' : 'never'
  }

  /**
   * Advanced: sign with a pasted private key for this tab only (never stored). The key must
   * control a HIGH or CRITICAL authentication key of the identity; MASTER keys are refused.
   */
  async loginWithRawKey(identityId: string, privateKey: string): Promise<AuthSession> {
    return this.run(async () => {
      const id = identityId.trim()
      const idProblem = identityIdProblem(id)
      if (idProblem !== null) throw new WriteAuthError(idProblem)
      let wif: string
      try {
        wif = normalizeToWif(privateKey, this.network)
      } catch {
        // Never forward the parser's message: it may quote the input.
        throw new WriteAuthError("That isn't a private key Forge can read: paste it as WIF (51 or 52 characters, starting with c, 9, X or 7) or as 64 hex characters.")
      }
      const secret: VaultSecret = { identityId: id, keyId: -1, wif }
      // HIGH or CRITICAL only (the sheet says so): findSigningKey with CRITICAL..HIGH.
      const sdk = await this.getSdk()
      const identity = await authSdk(sdk).identities.fetch(secret.identityId)
      if (!identity) throw new WriteAuthError(`No identity with this ID exists on ${NETWORKS[this.network].key}. Check the ID (and that it is for this network).`)
      const problem = (): string => rawKeyProblem(identity.publicKeys, (k) => controlsKey(k, wif, this.network))
      if (!(await findSigningKey(identity, wif, this.network, SECURITY_LEVEL.HIGH))) throw new WriteAuthError(problem())
      holdForSession(this.network, secret)
      try {
        return await this.open(secret, 'session')
      } catch (e) {
        // The key was usable a moment ago (findSigningKey above): a node that does not show it
        // yet, or one that saw it disabled since. Not a reason to blame the key's level.
        if (e instanceof KeyNotUsableError) {
          throw new WriteAuthError(e.definite ? problem() : "Platform doesn't show that key on this identity right now. Try again in a moment.")
        }
        throw e
      }
    })
  }

  /** Refresh the balance and the key's remaining budget. */
  async refreshBalance(): Promise<void> {
    const session = this.state.session
    if (!session) return
    const sdk = await this.getSdk()
    // Stamped before the read: a write recorded while it runs is not taken to be in it.
    const balanceReadAt = Date.now()
    const [identity, readLimits] = await Promise.all([
      authSdk(sdk).identities.fetch(session.identityId),
      session.keyId === undefined ? Promise.resolve(null) : readKeyLimits(sdk, session.identityId, session.keyId).catch(() => session.keyLimits ?? null),
    ])
    const current = this.state.session
    if (current?.identityId !== session.identityId) return
    // A node that has not seen the key's budget entry yet does not erase the one known (QW4-020).
    const keyLimits = current.keyId === session.keyId ? withKnownRemaining(readLimits, current.keyLimits ?? null) : readLimits
    // The same read shows whether this browser's key is still live. Disabled (revoked from
    // another device) or expired on chain: the session ends in every tab, with the kept copy.
    // Replaced by another tab's renewal: this tab picks up the new key (H3). Not shown by this
    // node (it may lag): unknown, nothing changes (M1).
    const secret = current.storage === 'vault' ? unlockedSecret(this.network, current.identityId) : null
    if (identity && secret && !(await findSigningKey(identity, secret.wif, this.network, SECURITY_LEVEL.HIGH))) {
      if (await this.superseded(current.identityId, current.keyId)) {
        await this.supersede()
        return
      }
      const failure = keyFailure(identity, secret.keyId, current.origin ?? null)
      if (failure.definite) {
        lockVault()
        if (failure instanceof KeyDisconnectedError) markKeyDisconnected(this.network, current.identityId, secret.keyId)
        this.setState({ session: null, notice: `Signed out: ${failure.message}.` })
        return
      }
    }
    // Not shown by this node: the balance is unknown, and the one shown stays (M1). A refresh that
    // started before one already applied does not replace it.
    if (!identity || (current.balanceReadAt !== undefined && balanceReadAt < current.balanceReadAt)) {
      this.setState({ session: { ...current, keyLimits } })
      return
    }
    // A node still behind a write this tab measured answers a balance that write replaced: the
    // measured one stands (write.ts `balanceBeforeWrite`, D-2).
    const balance = balanceBeforeWrite(sdk, current.identityId, identity.balance)
    this.setState({ session: { ...current, balance: balance.toString(), balanceReadAt, keyLimits } })
  }

  /** Lock (keep the stored key; unlock to continue). The session ends with it. */
  logout(): void {
    lockVault()
    clearSignedWrites()
    clearCliKeyExpected(this.network)
    this.setState({ session: null, error: null })
  }

  /**
   * Disable this device's key for `identityId` on chain (the identity file or phrase supplies
   * the master key, used once), then forget it here. Forgetting alone does not revoke.
   * `removePasskeys`: first delete the passkeys that hold the keys being disabled, signed by this
   * key while it is still live (a stale passkey would only fail its sign-in, but its entry stays).
   */
  async revokeStored(identityId: string, input: MasterInput, options: { readonly removePasskeys?: boolean } = {}): Promise<void> {
    return this.run(async () => {
      const stored = (await listVaults(this.network)).find((v) => v.identityId === identityId)
      if (!stored) throw new Error('no key for this identity is stored here')
      this.requireFullUnlock(identityId)
      const sdk = await this.getSdk()
      await this.assertUnlockedIfWalletKeys(sdk, identityId, stored.keyId)
      const masterWif = await this.masterWifFor(identityId, input)
      const held = this.heldKeys(identityId)
      // The passkeys holding these keys are deleted first, signed by this key while it is live. A
      // delete that fails never stops the key from being disabled: a lost device's key comes first.
      const notRemoved = options.removePasskeys === true ? await this.removePasskeysBeforeDisable(identityId, [stored.keyId, ...held.map((k) => k.keyId)]) : null
      await this.wordedMasterError(identityId, 'mnemonic' in input ? input.mnemonic : null, 'signed-in', () =>
        this.charged(identityId, 'key:revoke', () => stored.keyId, () =>
          held.length > 1 || (held.length === 1 && this.state.session?.unlimited)
            ? // Wallet keys (and any Forge key beside them): disable every key this browser holds.
              disableHeldKeys(sdk, { network: this.network, identityId, masterWif, keys: held })
            : revokeLimitedKey(sdk, { network: this.network, identityId, masterWif, keyId: stored.keyId }),
        ),
      )
      await this.forget(identityId)
      if (notRemoved !== null) this.setState({ notice: notRemoved })
    })
  }

  /**
   * Raise the limits of the key this session signs with (`IdentityKeyLimitsUpdate`): the
   * identity file or phrase supplies the master key, which signs once and is not retained.
   * The key id and the stored private key do not change. The session's `keyLimits` are
   * replaced with what the chain now shows.
   */
  async topUpKey(input: MasterInput, request: TopUpRequest): Promise<KeyLimits> {
    return this.run(async () => {
      const session = this.state.session
      if (!session || session.storage !== 'vault' || session.keyId === undefined) {
        throw new Error("only a key this browser keeps can be topped up; sign in with your identity first")
      }
      const { identityId, keyId } = session
      const masterWif = await this.masterWifFor(identityId, input)
      const sdk = await this.getSdk()
      const limits = await this.wordedMasterError(identityId, 'mnemonic' in input ? input.mnemonic : null, 'signed-in', () =>
        this.charged(identityId, 'key:topup', () => keyId, () => topUpLimitedKey(sdk, { network: this.network, identityId, masterWif, keyId, request })),
      )
      const current = this.state.session
      if (current?.identityId === identityId && current.keyId === keyId) this.setState({ session: { ...current, keyLimits: limits } })
      return limits
    })
  }

  /**
   * Register a CI runner key on the signed-in identity (the Mirror Action's `DASH_FORGE_KEY`):
   * another limited key, bound to the Forge contract group like this browser's, with its own
   * budget and expiry. The master key (identity file or phrase) signs this one update and is not
   * retained. The new key is NOT stored in this browser and replaces nothing: it is returned
   * once, for the page to show. A key whose private key is lost (a closed tab) signs nothing,
   * so a second try is only a second small fee.
   */
  async createRunnerKey(input: MasterInput, request: LimitedKeyRequest): Promise<LimitedKey> {
    return this.run(async () => {
      const identityId = this.state.session?.identityId
      if (!identityId) throw new Error('sign in first')
      const masterWif = await this.masterWifFor(identityId, input)
      const sdk = await this.getSdk()
      const key = await this.wordedMasterError(identityId, 'mnemonic' in input ? input.mnemonic : null, 'signed-in', () =>
        this.charged(identityId, 'key:runner', (k) => k?.keyId ?? null, () =>
          registerLimitedKey(sdk, { network: this.network, identityId, masterWif, group: this.group(), trust: this.groupTrust(), request }),
        ),
      )
      this.noteOwnKey(identityId, key.keyId)
      return key
    })
  }

  /**
   * Register the DPNS username `label` (`label.dash`) for the signed-in identity (#452). The
   * identity file or recovery phrase supplies the identity's own CRITICAL (else HIGH) unbound
   * authentication key, which signs the preorder and the domain and is not retained: this
   * browser's key is bound to the Forge contracts and Platform refuses it on DPNS
   * (`./username-register`). Paid from the identity balance; recorded in Settings → Spend.
   * A contested name is refused before anything is read (the web does not enter contests).
   *
   * An error after the domain may have gone out (a timeout, a lost answer) is not taken at its
   * word: a read of the name (a few, while a lagging node shows none) decides, and a name that is now this identity's is a success.
   * Either way the tab then knows the name ({@link noteRegisteredDpnsName}): the header, bylines
   * and short URLs show it at once.
   */
  async registerUsername(input: MasterInput, label: string): Promise<string> {
    return this.run(async () => {
      const identityId = this.state.session?.identityId
      if (!identityId) throw new Error('sign in first')
      const check = checkUsername(label)
      if (check.kind !== 'ok' || check.label !== label) throw new Error(`${label} can't be registered here: ${check.kind === 'invalid' ? check.reason : check.kind === 'contested' ? 'it is a contested name' : 'no name given'}`)
      const wifs = await this.usernameKeysFor(identityId, input)
      const sdk = await this.getSdk()
      try {
        await this.charged(identityId, 'identity:name', () => null, () => registerUsername(sdk, { network: this.network, identityId, label, wifs }))
      } catch (e) {
        if (e instanceof NoUsernameKeyError) throw e
        // A few reads, a node behind the write may not show it yet; another holder ends them.
        const holder = await retryWhileMissing(() => dpnsLabelHolder(sdk, label, this.network).catch(() => null), 3, 2000)
        if (holder !== identityId) throw e
      }
      noteRegisteredDpnsName(this.network, identityId, label)
      return `${label}.dash`
    })
  }

  /**
   * The keys that may sign a username for `identityId`, from an identity file (its CRITICAL and
   * HIGH authentication keys, then what its mnemonic derives) or a recovery phrase (the canonical
   * CRITICAL and HIGH keys). A file for another identity or network is refused.
   */
  private async usernameKeysFor(identityId: string, input: MasterInput): Promise<string[]> {
    if ('fileText' in input) {
      const m = authKeysFromFile(input.fileText)
      if (m.identityId !== identityId) throw new WrongMasterKeyError(identityId, otherIdentityFileMessage(m.identityId, identityId))
      this.checkFileNetwork(m.networkKey)
      return [...m.wifs, ...(m.mnemonic ? await usernameKeysFromPhrase(m.mnemonic, this.network) : [])]
    }
    if (!(await isValidMnemonic(input.mnemonic))) throw new Error(await invalidMnemonicMessage(input.mnemonic))
    return usernameKeysFromPhrase(input.mnemonic, this.network)
  }

  /**
   * Every key this browser holds for `identityId` (the vault's main key and its wallet grants),
   * with the private keys that prove it, while that vault is unlocked; [] otherwise. A renewal
   * or revoke passes them all to the master-key update, which disables only live HIGH keys the
   * stored private key controls ({@link heldToDisable}).
   */
  private heldKeys(identityId: string): (HeldKey | ExtraKey)[] {
    const secret = this.unlockedVaultSecret(identityId)
    if (!secret) return []
    return [{ keyId: secret.keyId, wif: secret.wif }, ...(secret.extra ?? [])].filter((k) => k.keyId >= 0)
  }

  /**
   * The unlocked secret of `identityId` when it is the VAULT's (a signed-in vault session), else
   * null. A pasted raw key (tab-only, key id -1) is also held unlocked, but it is not the vault:
   * it must never be stored, carried into a vault, or stand in for an unlocked vault.
   */
  private unlockedVaultSecret(identityId: string): VaultSecret | null {
    const session = this.state.session
    if (session?.identityId !== identityId || session.storage !== 'vault') return null
    // A resumed signing-only tab holds the main key without its wallet grants or blob keys: it
    // must never stand in for an unlocked vault (a renewal would forget keys it cannot disable).
    if (unlockScope(this.network, identityId) !== 'full') return null
    const secret = unlockedSecret(this.network, identityId)
    return secret && secret.keyId >= 0 ? secret : null
  }

  /**
   * A master-key action on `identityId` (renew, revoke, a wallet login over the stored key,
   * giving up a pending renewal) needs the whole vault open in this tab: a signing-only resumed
   * session asks for the interactive unlock first ({@link UnlockNeededError}; the UI unlocks
   * inline and carries on).
   */
  private requireFullUnlock(identityId: string): void {
    if (unlockScope(this.network, identityId) === 'signing') throw new UnlockNeededError(FULL_UNLOCK_NEEDED)
  }

  /**
   * Replacing or revoking a stored vault must not forget a live key it cannot disable. A vault
   * whose main key is a Forge browser key and that holds no wallet grants is fine locked (the
   * renewal disables that key by id). Any other (a wallet key, or wallet grants beside it)
   * must be unlocked first, so every key it holds is disabled in the same update.
   */
  private async assertUnlockedIfWalletKeys(sdk: EvoSDK, identityId: string, storedKeyId: number): Promise<void> {
    if (this.unlockedVaultSecret(identityId)) return
    const identity = await authSdk(sdk).identities.fetch(identityId)
    const k = identity?.publicKeys.find((x) => x.keyId === storedKeyId)
    const liveOther = k !== undefined && k.disabledAt === undefined && !isForgeBrowserKey(k)
    if (liveOther || (await hasExtraKeys(this.network, identityId))) {
      throw new VaultLockedError(
        "This device holds wallet keys for this identity. Unlock first (Sign in → Unlock) so they are disabled in the same update. Can't unlock? Disable them from your wallet, then choose \"Forget this key\" and sign in again.",
      )
    }
  }

  /**
   * Run a master-key update and, when the key given is not `identityId`'s
   * ({@link WrongMasterKeyError}), say so in plain words for what was given (QW3-028): recovery
   * `words` name the identity they do belong to when Platform knows one (one read). `who`: the
   * identity is the one signed in here, or the one an import names.
   */
  private async wordedMasterError<T>(identityId: string, words: string | null, who: 'signed-in' | 'import', run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (e) {
      if (!(e instanceof WrongMasterKeyError) || words === null) throw e
      const theirs = await deriveMasterKey(words, this.network)
        .then(async (m) => identityOfMasterKey(await this.getSdk(), m.publicKeyHex, this.network))
        .catch(() => null)
      throw new WrongMasterKeyError(identityId, wrongWordsMessage(identityId, theirs, who))
    }
  }

  /**
   * The master key (WIF) of `identityId` from an identity file or recovery phrase. The caller
   * drops it as soon as it has signed. A file for another identity or network is refused.
   */
  private async masterWifFor(identityId: string, input: MasterInput): Promise<string> {
    let masterWif: string | null
    if ('fileText' in input) {
      const m = masterMaterialFromFile(input.fileText)
      if (m.identityId !== identityId) throw new WrongMasterKeyError(identityId, otherIdentityFileMessage(m.identityId, identityId))
      this.checkFileNetwork(m.networkKey)
      masterWif = m.masterWif ?? (m.mnemonic ? (await deriveMasterKey(m.mnemonic, this.network)).wif : null)
    } else {
      if (!(await isValidMnemonic(input.mnemonic))) throw new Error(await invalidMnemonicMessage(input.mnemonic))
      masterWif = (await deriveMasterKey(input.mnemonic, this.network)).wif
    }
    if (!masterWif) throw new Error('no master key found')
    return masterWif
  }

  /**
   * Every key of the signed-in identity for Devices & keys: one identity read and one read of the
   * remaining budgets.
   */
  async identityKeys(): Promise<KeyRow[]> {
    const session = this.state.session
    if (session === null) throw new Error('sign in first')
    const sdk = await this.getSdk()
    const identity = await withPlatformRead(authSdk(sdk).identities.fetch(session.identityId), 'Reading your keys')
    if (!identity) throw new Error(`identity ${session.identityId} not found on ${NETWORKS[this.network].key}`)
    const budgeted = identity.publicKeys.filter((k) => k.totalBudget !== undefined).map((k) => k.keyId)
    const budgets = budgeted.length ? await withPlatformRead(authSdk(sdk).identities.keysRemainingBudgets(session.identityId, budgeted), 'Reading key budgets') : new Map<number, bigint | null>()
    return keyRows(identity.publicKeys, budgets, NETWORKS[this.network].v2 ?? undefined, this.browserKeyIds(), session.keyId ?? null)
  }

  /** The keys this browser holds for the signed-in identity: its signing key and wallet grants. */
  private browserKeyIds(): number[] {
    const session = this.state.session
    if (session === null) return []
    return [...(session.keyId !== undefined ? [session.keyId] : []), ...this.heldKeys(session.identityId).map((k) => k.keyId)]
  }

  /**
   * Disable one of the identity's keys (a lost device's, a key nobody here added) with the master
   * key, from the identity file or the recovery phrase. This browser's own key goes through
   * {@link revokeStored}, which also forgets it here. `removePasskeys`: first delete the passkeys
   * that hold that key (signed by this browser's key; {@link listPlatformPasskeys} says which).
   */
  async disableIdentityKey(input: MasterInput, keyId: number, options: { readonly removePasskeys?: boolean } = {}): Promise<boolean> {
    return this.run(async () => {
      const session = this.state.session
      if (session === null) throw new Error('sign in first')
      if (this.browserKeyIds().includes(keyId)) throw new WriteAuthError('This browser holds that key: use Revoke on Platform in Settings, which also forgets it here.')
      const forge = NETWORKS[this.network].v2
      if (!forge) throw new Error(`Dash Forge is not deployed on ${NETWORKS[this.network].key}`)
      const { identityId } = session
      const masterWif = await this.masterWifFor(identityId, input)
      const notRemoved = options.removePasskeys === true ? await this.removePasskeysBeforeDisable(identityId, [keyId]) : null
      const sdk = await this.getSdk()
      const sent = await this.wordedMasterError(identityId, 'mnemonic' in input ? input.mnemonic : null, 'signed-in', () =>
        this.charged(identityId, 'key:revoke', () => keyId, () => disableIdentityKeys(sdk, { network: this.network, identityId, masterWif, keyIds: [keyId], allowed: (k) => DISABLEABLE.has(keyRole(k, forge)) })),
      )
      if (this.state.newKeys?.some((k) => k.keyId === keyId && k.expected === true)) clearCliKeyExpected(this.network)
      if (this.state.newKeys?.some((k) => k.keyId === keyId)) this.setState({ newKeys: this.state.newKeys.filter((k) => k.keyId !== keyId) })
      if (notRemoved !== null) this.setState({ notice: notRemoved })
      return sent
    })
  }

  /**
   * Disable every enabled AUTHENTICATION key of the identity except the MASTER key and the one
   * this browser signs with ({@link otherKeysToDisable}): Forge limited keys, wallet sign-ins and
   * wallet grants (including those this browser holds), CI runner keys and other apps' keys. The
   * master key signs. Up to {@link MAX_KEYS_PER_UPDATE} keys share one identity update, so more
   * take more updates, each reported to `onProgress` once sent. A failure part-way throws with how
   * many were done: the keys already disabled stay disabled, and running it again finishes the
   * rest. Returns the ids disabled.
   */
  async disableOtherKeys(input: MasterInput, onProgress?: (done: number, total: number) => void): Promise<number[]> {
    return this.run(async () => {
      const session = this.state.session
      if (session === null) throw new Error('sign in first')
      // Without the key this browser signs with, the list could include it.
      if (session.keyId === undefined) throw new WriteAuthError("This tab can't tell which key it signs with, so it can't tell which keys are the others. Sign in again, then retry.")
      if (!NETWORKS[this.network].v2) throw new Error(`Dash Forge is not deployed on ${NETWORKS[this.network].key}`)
      const { identityId } = session
      // Read now: the list the dialog showed may be old.
      const ids = otherKeysToDisable(await this.identityKeys()).map((r) => r.keyId)
      if (ids.length === 0) return []
      const masterWif = await this.masterWifFor(identityId, input)
      const sdk = await this.getSdk()
      const disabled: number[] = []
      try {
        await this.wordedMasterError(identityId, 'mnemonic' in input ? input.mnemonic : null, 'signed-in', async () => {
          for (const chunk of chunkKeyIds(ids)) {
            await this.charged(identityId, 'key:revoke', () => chunk[0] ?? null, () =>
              disableIdentityKeys(sdk, { network: this.network, identityId, masterWif, keyIds: chunk, allowed: () => true }),
            )
            disabled.push(...chunk)
            onProgress?.(disabled.length, ids.length)
          }
        })
      } catch (e) {
        if (disabled.length === 0 || e instanceof WrongMasterKeyError) throw e
        throw new Error(`Disabled ${disabled.length} of ${ids.length} keys, then it stopped: ${errorMessage(e)}. Run it again to disable the rest.`, { cause: e })
      } finally {
        if (disabled.length > 0 && this.state.newKeys?.length) {
          const gone = new Set(disabled)
          if (this.state.newKeys.some((k) => gone.has(k.keyId) && k.expected === true)) clearCliKeyExpected(this.network)
          this.setState({ newKeys: this.state.newKeys.filter((k) => !gone.has(k.keyId)) })
        }
      }
      return disabled
    })
  }

  /** The user saw the keys the new-key alert named (all, or those in `keyIds`): it stops naming them. */
  acknowledgeNewKeys(keyIds?: readonly number[]): void {
    const session = this.state.session
    if (session === null || !this.state.newKeys?.length) return
    const seen = this.state.newKeys.filter((k) => keyIds === undefined || keyIds.includes(k.keyId))
    if (seen.length === 0) return
    acknowledgeKeys(this.network, session.identityId, seen.map((k) => k.keyId))
    if (seen.some((k) => k.expected === true)) clearCliKeyExpected(this.network)
    this.setState({ newKeys: this.state.newKeys.filter((k) => !seen.includes(k)) })
  }

  /**
   * A key this browser registered itself (a CI runner key, an encryption key), or a sync key only
   * the owner could have registered (`ownerAdded`, made here from the phrase): no alert for it, and
   * an alert already naming it stops.
   */
  noteOwnKey(identityId: string, keyId: number): void {
    acknowledgeKeys(this.network, identityId, [keyId])
    const newKeys = this.state.newKeys
    if (this.state.session?.identityId === identityId && newKeys?.some((k) => k.keyId === keyId)) {
      if (newKeys.some((k) => k.keyId === keyId && k.expected === true)) clearCliKeyExpected(this.network)
      this.setState({ newKeys: newKeys.filter((k) => k.keyId !== keyId) })
    }
  }

  /**
   * Delete the stored key of `identityId` from this device (ending its session if open), and
   * what this browser recorded for the identity: its spend ledger, its notifications inbox, its
   * comment drafts, its passkey markers and the last-used marker (QW2-028). Write journals stay: they finish an interrupted write. So do
   * the top-up records (`topUpRecords`, QW3-034: an unfinished top-up, and where the next one
   * starts), which the forget and revoke confirmations name.
   */
  async forget(identityId: string): Promise<void> {
    // A background re-seal still running would write a passkey marker back after it is cleared.
    await this.passkeyReseal
    if (this.state.session?.identityId === identityId) this.logout()
    forgetKeySnapshot(this.network, identityId)
    clearCliKeyExpected(this.network)
    // The connection id stays (APP_CONNECT_PROFILE.md): a fresh one would leave the wallet's key
    // for this browser live. A renewal mark has nothing left to protect.
    clearWalletRenewal(this.networkKey, identityId)
    // This device's passkey markers go too: nothing here vouches for a passkey any more.
    await forgetPasskeyRecords(this.network, identityId)
    await forgetVault(this.network, identityId)
    clearKeyDisconnected(this.network, identityId)
    forgetLastIdentity(this.network, identityId)
    clearDrafts(identityId)
    await Promise.allSettled([clearLedger(this.network, identityId), clearInbox(this.network, identityId)])
  }

  // ---------------------------------------------------------------------------
  // Passkeys that hold a key on Platform (`./passkey-vault`, PLAN-passkey-vault.md §3)
  // ---------------------------------------------------------------------------

  /** The background re-seal the last key change started (it never rejects). */
  private passkeyReseal: Promise<void> = Promise.resolve()

  private pageLocation(): { readonly hostname: string; readonly pathname: string } | null {
    if (this.passkeyDeps.location) return this.passkeyDeps.location()
    return typeof window === 'undefined' ? null : window.location
  }

  /**
   * Why passkeys that work on the user's other devices are not offered here (a sentence), or null.
   * The UI hides the feature while it is not null.
   */
  platformPasskeyProblem(): string | null {
    const problem = passkeyVaultProblem(NETWORKS[this.network].v2, this.pageLocation(), this.passkeyDeps.available)
    // The page and network allow it; the deployed forge-meta may not have the vault yet.
    return problem ?? (this.vaultDeployed === false ? PASSKEYS_NOT_DEPLOYED : null)
  }

  /** Whether the deployed forge-meta declares the vault's entry type: null until read (never cached when a read fails). */
  private vaultDeployed: boolean | null = null
  private vaultDeployedRead: Promise<void> | null = null

  /**
   * {@link platformPasskeyProblem}, after reading the forge-meta Platform serves for the vault's
   * entry type (once; a read that fails is not remembered). The UI shows passkey controls only
   * when this is null: the sign-in and the Settings section stay hidden, not broken, until the
   * deployed contract has the type. A failed read is a problem too, so nothing shows unverified.
   */
  async checkPlatformPasskeys(): Promise<string | null> {
    const problem = this.platformPasskeyProblem()
    if (problem !== null || this.vaultDeployed === true) return problem
    const meta = NETWORKS[this.network].v2?.meta
    if (meta === undefined) return PASSKEYS_NOT_DEPLOYED
    this.vaultDeployedRead ??= (async () => {
      const sdk = await this.getSdk()
      this.vaultDeployed = await (this.passkeyDeps.deployed ?? vaultEntryDeployed)(sdk, meta)
    })().finally(() => {
      this.vaultDeployedRead = null
    })
    try {
      await this.vaultDeployedRead
    } catch {
      return "Couldn't check whether passkeys that work on your other devices are available. Reload to try again."
    }
    return this.platformPasskeyProblem()
  }

  /** forge-meta, where the vault's entries live; throws when this network has none. */
  private vaultForge(): VaultForgeIds {
    const forge = NETWORKS[this.network].v2
    if (forge?.meta === undefined) throw unavailable(passkeyVaultProblem(forge))
    return { ...forge, meta: forge.meta }
  }

  /** The vault's chain port: reads with proofs, and writes signed by `auth` when given. */
  private passkeyPort(sdk: EvoSDK, forge: VaultForgeIds, auth: WriteAuth | null): VaultPort {
    return this.passkeyDeps.port?.(sdk, forge.meta, auth) ?? forgeVaultPort({ sdk, contractId: forge.meta, auth })
  }

  /** The passkey vault on this page; throws {@link PlatformPasskeyError} 'unavailable' where it is not offered. */
  private passkeyVault(sdk: EvoSDK, auth: WriteAuth | null): { readonly vault: ForgePasskeyVault; readonly port: VaultPort; readonly forge: VaultForgeIds } {
    const forge = this.vaultForge()
    const problem = this.platformPasskeyProblem()
    const rpId = passkeyVaultRpId(this.pageLocation())
    if (problem !== null || rpId === null) throw unavailable(problem)
    const port = this.passkeyPort(sdk, forge, auth)
    const adapter = this.passkeyDeps.adapter?.() ?? browserPasskeyAdapter({ timeoutMs: PASSKEY_TIMEOUT_MS, mapError: vaultPasskeyFailure })
    return { vault: forgePasskeyVault({ port, adapter, rpId, forge, network: this.network }), port, forge }
  }

  /** The session's signer for the vault's writes; their cost reaches the ledger like any charge. */
  private passkeyWriter(identityId: string): WriteAuth {
    const auth = this.writeAuth
    if (auth === null || auth.identityId !== identityId) throw new WriteAuthError('this browser is signed out — sign in to sign')
    return { ...auth, onSpend: (e) => this.spendListener?.(e) }
  }

  /** The vault and its port, signing as `identityId`'s session. */
  private async writableVault(identityId: string): Promise<{ readonly vault: ForgePasskeyVault; readonly port: VaultPort; readonly forge: VaultForgeIds }> {
    return this.passkeyVault(await this.getSdk(), this.passkeyWriter(identityId))
  }

  /** The vault's port for reads only (needs no relying party: it never prompts). */
  private async readPort(): Promise<VaultPort> {
    return this.passkeyPort(await this.getSdk(), this.vaultForge(), null)
  }

  /** The session of a key this browser keeps: what every passkey action acts for. */
  private vaultSession(): AuthSession {
    const session = this.state.session
    if (session === null || session.storage !== 'vault') throw new PlatformPasskeyError('Sign in with a key this browser keeps first.', 'ineligible')
    return session
  }

  /**
   * The identity whose passkeys an add or re-seal manages: a stored key's session with the whole
   * vault open in this tab (wallet grants and the encryption key are sealed too). A resumed tab
   * throws {@link UnlockNeededError}: `unlockMore`, then try again.
   */
  private passkeyOwner(): string {
    const session = this.vaultSession()
    this.requireFullUnlock(session.identityId)
    if (this.unlockedVaultSecret(session.identityId) === null) throw new VaultLockedError("unlock this browser's key first")
    return session.identityId
  }

  /**
   * A copy of the identity's usable encryption key from this browser's vault, for a passkey the
   * user chose to add it to (it cannot be taken back from an entry once written). The caller wipes it.
   */
  private async encryptionForPasskey(identityId: string, keys: readonly OnChainKey[], forge: VaultForgeIds): Promise<{ keyId: number; secret: Uint8Array }> {
    const usable = usableEncryptionKeyOf(keys, forge)
    const missing = new PlatformPasskeyError(
      "This browser doesn't hold your identity's current encryption key. Import it in Settings → Members-only and private content first, or add the passkey without it.",
      'ineligible',
    )
    if (usable === null) throw missing
    try {
      return await withEncryptionKey(this.network, identityId, async (keyId, secret) => ({ keyId, secret: secret.slice() }), usable.id)
    } catch (e) {
      if (e instanceof EncryptionKeyNotHeldError || e instanceof VaultLockedError) throw missing
      throw e
    }
  }

  /**
   * What this session seals, against the identity's keys read now with proofs (`sealableSession`).
   * The caller wipes `session`.
   */
  private async sealable(identityId: string, port: VaultPort, forge: VaultForgeIds, withEncryption: boolean): Promise<{ session: SealableSession; keys: OnChainKey[] }> {
    const secret = this.unlockedVaultSecret(identityId)
    if (secret === null) throw new VaultLockedError("unlock this browser's key first")
    const ownerId = decodeIdentifier(identityId)
    // Right after a renewal a node may not show the new key yet: read again a few times.
    const keys = await retryUntil(() => port.identityKeys(ownerId), (k) => k === null || k.some((x) => x.id === secret.keyId), 3)
    if (keys === null) throw new PlatformPasskeyError(`Platform doesn't show identity ${shortId(identityId)}.`, 'failed')
    const encryption = withEncryption ? await this.encryptionForPasskey(identityId, keys, forge) : null
    try {
      return { session: sealableSession({ ownerId, secret, keys, forge, now: Date.now(), encryption }), keys }
    } finally {
      if (encryption) wipe(encryption.secret)
    }
  }

  /**
   * Add a passkey that holds this session's key on Platform, so another device signs in with it
   * (PLAN-passkey-vault.md §3 "Enrolment"). Two prompts: make the passkey, then confirm it. Its
   * entry holds the main key, the live wallet grants and, with `includeEncryptionKey`, the
   * encryption key (default off: an entry once written can't be taken back, so removing the passkey
   * doesn't lock its holder out of private content). Needs the whole vault open in this tab, no
   * unfinished key renewal, a budgeted Forge key, and fewer than 10 passkeys. Its write is paid
   * from the key's budget. A passkey made but not yet seen on Platform is kept for
   * {@link finishPlatformPasskey} ("Check again"), across reloads.
   */
  async addPlatformPasskey(options: { readonly includeEncryptionKey?: boolean; readonly userName?: string } = {}): Promise<void> {
    const identityId = this.passkeyOwner()
    if ((await stagedInfo(this.network, identityId)) !== null) {
      throw new PlatformPasskeyError("Finish or discard this device's unfinished key renewal first (Settings → This browser's key).", 'ineligible')
    }
    // One unfinished passkey at a time: its first write may have landed, and only its record says so.
    if ((await readPending(this.network, identityId)) !== null) {
      throw new PlatformPasskeyError('Finish adding the passkey you started (Check again), or discard it, first.', 'pending')
    }
    const { vault, port, forge } = await this.writableVault(identityId)
    // Before any prompt: this session's keys must be ones a passkey may hold.
    wipeSession((await this.sealable(identityId, port, forge, options.includeEncryptionKey === true)).session)
    const ownerId = decodeIdentifier(identityId)
    const pending: ConfirmTarget = await inForgeWords(vault.enroll({ ownerId, keys: [] }, { userName: options.userName ?? passkeyUserName(cachedDpnsName(this.network, identityId), identityId) }))
    try {
      await writePending(this.network, identityId, pending)
    } catch (e) {
      await vault.abandon({ credentialId: pending.credentialId, createPrf: pending.createPrf ?? null }).catch(() => undefined)
      throw e
    }
    await this.storePasskey(identityId, vault, port, forge, pending, options.includeEncryptionKey === true)
  }

  /** The passkey an add left unfinished on this device (made, not yet seen on Platform), or null. */
  async pendingPlatformPasskey(): Promise<{ readonly id: string } | null> {
    const identityId = this.state.session?.identityId
    if (identityId === undefined) return null
    const pending = await readPending(this.network, identityId)
    return pending === null ? null : { id: credentialName(pending.credentialId) }
  }

  /**
   * "Check again" for {@link pendingPlatformPasskey}: confirm the passkey (one prompt), seal this
   * session to it (or re-seal its entry, if the first write landed) and wait until Platform shows it.
   */
  async finishPlatformPasskey(options: { readonly includeEncryptionKey?: boolean } = {}): Promise<void> {
    const identityId = this.passkeyOwner()
    const pending = await readPending(this.network, identityId)
    if (pending === null || !bytesEqual(pending.ownerId, decodeIdentifier(identityId))) throw new PlatformPasskeyError('No passkey is waiting to be added here.', 'no-entry')
    const { vault, port, forge } = await this.writableVault(identityId)
    await this.storePasskey(identityId, vault, port, forge, { ownerId: pending.ownerId, credentialId: pending.credentialId }, options.includeEncryptionKey === true)
  }

  /**
   * Give up {@link pendingPlatformPasskey}. Its first write may have landed: an entry Platform shows
   * is deleted first (a paid delete, refunded), so none is left that no passkey opens. Then the
   * passkey provider is told the passkey is unused, and it is forgotten here.
   */
  async abandonPlatformPasskey(): Promise<void> {
    const { identityId } = this.vaultSession()
    const pending = await readPending(this.network, identityId)
    if (pending === null) return
    const { port, vault } = await this.offeredVault(identityId)
    // A read that fails throws: nothing is given up while its entry may be there.
    const entry = await port.byCredential(pending.ownerId, pending.credentialId)
    if (entry !== null) await port.remove({ ownerId: pending.ownerId, entry })
    await vault?.abandon({ credentialId: pending.credentialId, createPrf: null })
    await clearPending(this.network, identityId, pending.credentialId)
  }

  /**
   * The port signing as `identityId`'s session, and the vault when it is offered on this page:
   * where it is not (no relying party here), entries are still deleted, but no provider is told.
   */
  private async offeredVault(identityId: string): Promise<{ readonly port: VaultPort; readonly vault: ForgePasskeyVault | null }> {
    const sdk = await this.getSdk()
    const writer = this.passkeyWriter(identityId)
    if (this.platformPasskeyProblem() === null) return this.passkeyVault(sdk, writer)
    return { port: this.passkeyPort(sdk, this.vaultForge(), writer), vault: null }
  }

  /**
   * Forget an unfinished passkey and tell its provider it is unused, but only when Platform proves
   * no entry of it exists: an entry there (or a read that failed) keeps it pending, for "Check
   * again" or {@link abandonPlatformPasskey}, which deletes the entry first.
   */
  private async dropPendingPasskey(identityId: string, vault: ForgePasskeyVault, port: VaultPort, target: ConfirmTarget): Promise<void> {
    const entry = await port.byCredential(target.ownerId, target.credentialId).catch(() => undefined)
    if (entry !== null) return
    await vault.abandon({ credentialId: target.credentialId, createPrf: target.createPrf ?? null }).catch(() => undefined)
    await clearPending(this.network, identityId, target.credentialId).catch(() => undefined)
  }

  /**
   * Confirm `target` (a prompt limited to it), seal this session to it, write, wait until Platform
   * shows it, then mark it this device's. A closed prompt or a write not seen yet keeps it pending;
   * a passkey that can never hold the key (no PRF, another identity's, refused) is dropped.
   */
  private async storePasskey(identityId: string, vault: ForgePasskeyVault, port: VaultPort, forge: VaultForgeIds, target: ConfirmTarget, withEncryption: boolean): Promise<void> {
    let confirmed: ConfirmedPasskey
    try {
      confirmed = await vault.confirm(target)
    } catch (e) {
      if (passkeyIsUseless(e)) await this.dropPendingPasskey(identityId, vault, port, target)
      throw platformPasskeyError(e)
    } finally {
      // Not needed again: "Check again" confirms against the entry, without it.
      wipe(target.createPrf)
    }
    let facts: Pick<PasskeyMarker, 'keyIds' | 'encryptionKeyId'>
    try {
      const { session } = await this.sealable(identityId, port, forge, withEncryption)
      facts = sealedFacts(session)
      try {
        await vault.store(session, confirmed)
      } finally {
        wipeSession(session)
      }
    } catch (e) {
      // Refused, over the cap, or keys a passkey may not hold: trying again would not change that
      // (dropped once Platform shows no entry of it). Anything else (a read that failed, a write
      // not seen) may still land: kept for "Check again".
      if (e instanceof ConsensusRefusal || e instanceof PlatformPasskeyError || (e instanceof VaultError && e.code === 'too-many')) await this.dropPendingPasskey(identityId, vault, port, target)
      throw platformPasskeyError(e instanceof UnconfirmedWriteError ? new VaultError(e.message, 'not-visible') : e)
    }
    await inForgeWords(vault.waitForEntry(target.ownerId, target.credentialId, confirmed.recipientKey))
    await putMarker(this.network, identityId, { credentialId: target.credentialId.slice(), recipientKey: confirmed.recipientKey.slice(), ...facts, addedAt: Date.now() })
    await clearPending(this.network, identityId, target.credentialId)
  }

  /**
   * Sign in on a new device with a passkey that holds a key on Platform (PLAN-passkey-vault.md §3):
   * one prompt for any of this site's passkeys, the entry it names opened with its PRF output and
   * every key checked against the identity read with proofs, then kept in this browser's vault
   * protected by the same passkey (its local key is HKDF-derived from that PRF output under the
   * vault's own label). Refuses ({@link PlatformPasskeyError} 'held') when this browser already
   * keeps a key for the identity: unlock that one instead. A passkey this browser made for its own
   * vault only is 'not-vault'.
   */
  async signInWithPasskey(): Promise<AuthSession> {
    return this.run(async () => {
      this.step('Connecting to Dash Platform')
      const sdk = await this.getSdk()
      const { vault } = this.passkeyVault(sdk, null)
      this.step('Waiting for your passkey')
      const opened = await inForgeWords(vault.open({ keepPrfOutput: true }))
      const keys: OpenedKeys = opened.result
      const prfOutput = opened.prfOutput
      try {
        if (prfOutput === null) throw new PlatformPasskeyError('The passkey gave no key.', 'failed')
        const identityId = base58Encode(opened.ownerId)
        const held = (await listVaults(this.network)).find((v) => v.identityId === identityId && v.staged !== true)
        if (held !== undefined) {
          throw new PlatformPasskeyError(
            held.keyId === keys.keyId ? 'This browser already keeps this key. Unlock it instead.' : 'This browser already keeps another key for this identity. Unlock it instead.',
            'held',
          )
        }
        const secret: VaultSecret = { identityId, keyId: keys.keyId, wif: keys.wif, ...(keys.extra.length > 0 ? { extra: keys.extra } : {}) }
        // The same credential protects the browser vault: its PRF input is the salt.
        const protection: Protection = { passkey: { credentialId: opened.credentialId, prfSalt: vault.prfInput, output: prfOutput } }
        this.step('Saving the key with your passkey')
        let committed: StoreOutcome
        try {
          committed = await this.commitKey(secret, protection, { expectHeldKeyId: null, origin: 'passkey' })
        } catch (e) {
          if (e instanceof VaultChangedError) throw new PlatformPasskeyError('Another tab saved a key for this identity meanwhile. Unlock it instead.', 'held')
          throw e
        }
        if (committed.readBackFailed) {
          this.setState({ notice: "Signed in, but this browser may not keep the key after it closes (its storage did not read back). Keep your identity file or recovery phrase handy." })
        }
        // This device's passkey from now on. Its recipient key is derived from the PRF output here,
        // not taken from the entry read back (opening already refused any other).
        const recipient = recipientFromPrf(prfOutput)
        wipe(recipient.privateKey)
        await putMarker(this.network, identityId, {
          credentialId: opened.credentialId.slice(),
          recipientKey: recipient.publicKey,
          keyIds: keys.keyIds,
          ...(keys.encryption !== null ? { encryptionKeyId: keys.encryption.keyId } : {}),
          addedAt: Date.now(),
        }).catch(() => undefined)
        const core = NETWORKS[this.network].v2?.core
        if (keys.encryption !== null && core !== undefined) {
          this.step('Setting up members-only content')
          // Checked against the identity again and sealed into the vault; wipes its copy.
          await adoptEncryptionKey(sdk, this.network, identityId, core, keys.encryption.secret.slice(), NETWORKS[this.network].v2?.user).catch((e: unknown) => {
            this.setState({ notice: `Signed in, but private repos could not be enabled: ${errorMessage(e)}.` })
          })
        }
        try {
          return await this.open(secret, 'vault')
        } catch (e) {
          throw new Error(`Key saved on this device, but signing in did not finish (${errorMessage(e)}). Unlock to continue.`)
        }
      } finally {
        wipe(prfOutput)
        wipeOpened(keys)
      }
    })
  }

  /** The key ids this session would seal now (slot 0 first), or just its main key's when the rest is locked. */
  private sessionAuthIds(session: AuthSession, keys: readonly OnChainKey[], forge: VaultForgeIds): { readonly ids: readonly number[]; readonly mainOnly: boolean } {
    const secret = this.unlockedVaultSecret(session.identityId)
    if (secret !== null) {
      try {
        const s = sealableSession({ ownerId: decodeIdentifier(session.identityId), secret, keys, forge, now: Date.now() })
        const ids = s.keys.map((k) => k.keyId)
        wipeSession(s)
        return { ids, mainOnly: false }
      } catch {
        /* a key no passkey may hold: only its id is compared */
      }
    }
    return { ids: session.keyId !== undefined ? [session.keyId] : [], mainOnly: true }
  }

  /**
   * The signed-in identity's passkeys, for Settings → Devices & keys: when each was added, whether
   * it is this device's, the key it holds and that key's state, and whether it needs an update
   * (it holds an older key or other grants than this session's). Reads only, with proofs.
   */
  async listPlatformPasskeys(): Promise<PlatformPasskeyRow[]> {
    const session = this.vaultSession()
    const forge = this.vaultForge()
    const port = await this.readPort()
    const ownerId = decodeIdentifier(session.identityId)
    const [entries, keys, markers] = await Promise.all([port.list(ownerId), port.identityKeys(ownerId), readMarkers(this.network, session.identityId)])
    const onChain = keys ?? []
    const auth = this.sessionAuthIds(session, onChain, forge)
    return passkeyRows({ entries, markers, keys: onChain, authIds: auth.ids, mainOnly: auth.mainOnly, usableEncryptionId: usableEncryptionKeyOf(onChain, forge)?.id ?? null, now: Date.now() })
  }

  /**
   * How many of this browser's wallet keys a passkey leaves out because they have no spending
   * limit or no expiry (an entry's ciphertext is public for good, so a leaked passkey never yields
   * such a key): they work on this device only. 0 when nothing is left out, or it cannot be told
   * (a locked or resumed tab, Platform unreachable). Reads only.
   */
  async platformPasskeyLeftOut(): Promise<number> {
    try {
      const session = this.vaultSession()
      const secret = this.unlockedVaultSecret(session.identityId)
      if (secret === null || (secret.extra?.length ?? 0) === 0) return 0
      const ownerId = decodeIdentifier(session.identityId)
      const keys = await (await this.readPort()).identityKeys(ownerId)
      if (keys === null) return 0
      const sealed = sealableSession({ ownerId, secret, keys, forge: this.vaultForge(), now: Date.now() })
      wipeSession(sealed)
      return sealed.leftOut ?? 0
    } catch {
      return 0
    }
  }

  /**
   * Delete one of the identity's passkeys (`id` from {@link listPlatformPasskeys}); its deposit is
   * refunded. Only a passkey this device made or signed in with is reported to its provider as
   * unused: another device's credential id is not this browser's to judge. The key it held stays
   * live, and so does anything already copied from it: removing a passkey revokes nothing.
   */
  async removePlatformPasskey(id: string): Promise<void> {
    const { identityId } = this.vaultSession()
    const credentialId = credentialBytes(id)
    const entry = await (await this.readPort()).byCredential(decodeIdentifier(identityId), credentialId)
    if (entry !== null) await this.removePasskeyEntries(identityId, [entry])
    else await dropMarker(this.network, identityId, credentialId)
  }

  /** Delete `entries` as `identityId`'s session, signalling this device's own credentials only. */
  private async removePasskeyEntries(identityId: string, entries: readonly VaultEntryRecord[]): Promise<void> {
    // A background re-seal still running would write a marker back after this drops it.
    await this.passkeyReseal
    const { port, vault } = await this.offeredVault(identityId)
    const markers = await readMarkers(this.network, identityId)
    for (const entry of entries) {
      const thisDevice = markerFor(markers, entry.credentialId) !== null
      if (vault !== null) await vault.remove(entry, { thisDevice })
      else await port.remove({ ownerId: entry.ownerId, entry })
      await dropMarker(this.network, identityId, entry.credentialId)
    }
  }

  /**
   * {@link removePasskeysNaming} before a key is disabled, where a failure must not stop the
   * disable (this browser's own key may be spent or about to expire, Platform may be slow): it
   * returns what to tell the user once the key is disabled, or null. A locked tab still throws,
   * as the disable needs the whole vault too.
   */
  private async removePasskeysBeforeDisable(identityId: string, keyIds: readonly number[]): Promise<string | null> {
    try {
      await this.removePasskeysNaming(identityId, keyIds)
      return null
    } catch (e) {
      if (e instanceof UnlockNeededError || e instanceof VaultLockedError) throw e
      return `The key was disabled, but the passkeys that hold it could not be removed: ${errorMessage(e)}. Remove them in Settings → Devices & keys.`
    }
  }

  /** Delete the identity's passkeys whose entries name one of `keyIds` (before those keys are disabled). */
  private async removePasskeysNaming(identityId: string, keyIds: readonly number[]): Promise<void> {
    if (this.state.session?.identityId !== identityId || this.state.session.storage !== 'vault') {
      throw new PlatformPasskeyError('Sign in first: removing the passkeys that hold this key needs it to sign.', 'ineligible')
    }
    const naming = (await (await this.readPort()).list(decodeIdentifier(identityId))).filter((e) => keyIds.includes(e.authKeyId))
    await this.removePasskeyEntries(identityId, naming)
  }

  /**
   * Seal this session's keys again into the identity's passkeys (after a key change: a renewal, a
   * new wallet grant, a new encryption key).
   * - Without `id`: every passkey this device made or signed in with whose entry is still sealed to
   *   the recipient key this device recorded for it, and needs it (no prompt). Entries of other
   *   devices are only counted (`needUpdate`): they show "Needs update".
   * - With `id` (from {@link listPlatformPasskeys}): one prompt limited to that passkey, whose
   *   derived key must be its entry's, then a re-seal. `includeEncryptionKey` says whether it holds
   *   the encryption key; by default, whether it did (this device's), else not.
   * Each re-seal is a paid replace of the entry. Needs the whole vault open in this tab.
   */
  async resealPlatformPasskeys(options: { readonly id?: string; readonly includeEncryptionKey?: boolean } = {}): Promise<{ readonly resealed: number; readonly needUpdate: number }> {
    const session = this.vaultSession()
    const markers = await readMarkers(this.network, session.identityId)
    // Nothing this device made: no read, no write (a key change on a device without passkeys).
    if (options.id === undefined && markers.length === 0) return { resealed: 0, needUpdate: 0 }
    const identityId = this.passkeyOwner()
    const { vault, port, forge } = await this.writableVault(identityId)
    const ownerId = decodeIdentifier(identityId)
    const entries = await port.list(ownerId)
    if (options.id !== undefined) {
      const credentialId = credentialBytes(options.id)
      const entry = entries.find((e) => bytesEqual(e.credentialId, credentialId))
      if (entry === undefined) throw new PlatformPasskeyError('That passkey is not on Platform any more.', 'no-entry')
      const own = ownMarkerFor(markers, entry)
      const confirmed = await inForgeWords(vault.confirm({ ownerId, credentialId, recipientKey: entry.recipientKey }))
      // This device's passkey keeps the encryption key it held unless told otherwise.
      const { session: sealed } = await this.sealable(identityId, port, forge, options.includeEncryptionKey ?? own?.encryptionKeyId !== undefined)
      try {
        await vault.reseal(entry, sealed, { trustedRecipient: confirmed })
        if (own !== null) await putMarker(this.network, identityId, resealedMarker(own, sealed))
      } catch (e) {
        throw platformPasskeyError(e)
      } finally {
        wipeSession(sealed)
      }
      return { resealed: 1, needUpdate: 0 }
    }
    const plain = await this.sealable(identityId, port, forge, false)
    const authIds = plain.session.keys.map((k) => k.keyId)
    const usableEncryptionId = usableEncryptionKeyOf(plain.keys, forge)?.id ?? null
    let withEncryption: SealableSession | null | undefined
    let resealed = 0
    let needUpdate = 0
    try {
      for (const entry of entries) {
        const marker = ownMarkerFor(markers, entry)
        if (!needsReseal(entry, marker, authIds, usableEncryptionId)) continue
        // Another device's (or a replaced) entry: only a prompt for that passkey may re-seal it.
        if (marker === null) {
          needUpdate += 1
          continue
        }
        // The encryption key changed (often because a passkey may have leaked): the new one goes
        // into an entry only when the user updates that passkey, never silently.
        if (marker.encryptionKeyId !== undefined && marker.encryptionKeyId !== usableEncryptionId) {
          needUpdate += 1
          continue
        }
        // An entry that held the encryption key gets the current one; when this browser doesn't
        // hold it, the entry is left as it is ("Needs update") rather than re-sealed without it.
        if (marker.encryptionKeyId !== undefined && withEncryption === undefined) {
          withEncryption = await this.sealable(identityId, port, forge, true).then((r) => r.session, () => null)
        }
        const sealed = marker.encryptionKeyId === undefined ? plain.session : withEncryption
        // Signed out, or another identity, meanwhile: no marker is written for it any more.
        if (!sealed || this.state.session?.identityId !== identityId) {
          needUpdate += 1
          continue
        }
        try {
          // Only this device's own record vouches for the recipient key, never the entry read back.
          const trusted = vault.trustMarker({ ownerId, credentialId: marker.credentialId, recipientKey: marker.recipientKey })
          await vault.reseal(entry, sealed, { trustedRecipient: trusted })
          if (this.state.session?.identityId === identityId) await putMarker(this.network, identityId, resealedMarker(marker, sealed))
          resealed += 1
        } catch {
          // One entry that fails (changed meanwhile, a write refused) leaves the others to try.
          needUpdate += 1
        }
      }
    } finally {
      wipeSession(plain.session)
      if (withEncryption) wipeSession(withEncryption)
    }
    return { resealed, needUpdate }
  }

  /**
   * A key change in this tab (a renewal, a new grant, a finished staged renewal): re-seal this
   * device's own passkeys in the background. Never fails the step that changed the key; an entry
   * left behind shows "Needs update".
   */
  private keyChanged(session: AuthSession): AuthSession {
    try {
      if (session.storage === 'vault' && this.platformPasskeyProblem() === null) {
        this.passkeyReseal = this.passkeyReseal.then(() => this.resealPlatformPasskeys()).then(
          () => undefined,
          () => undefined,
        )
      }
    } catch {
      /* never fails the step that changed the key */
    }
    return session
  }
}

const unavailable = (problem: string | null): PlatformPasskeyError => new PlatformPasskeyError(problem ?? 'Passkeys are not available here.', 'unavailable')

/** `p`, its rejection in Forge's words (`platformPasskeyError`). */
function inForgeWords<T>(p: Promise<T>): Promise<T> {
  return p.catch((e: unknown) => {
    throw platformPasskeyError(e)
  })
}

/** What a marker records of a sealed session: its key ids in slot order, and its encryption key. */
function sealedFacts(session: SealableSession): Pick<PasskeyMarker, 'keyIds' | 'encryptionKeyId'> {
  const enc = session.keys.find((k) => k.purpose === KeyPurpose.ENCRYPTION)
  return { keyIds: session.keys.map((k) => k.keyId), ...(enc ? { encryptionKeyId: enc.keyId } : {}) }
}

/** `marker` after a re-seal of `session` to it: what it holds now. */
function resealedMarker(marker: PasskeyMarker, session: SealableSession): PasskeyMarker {
  const { encryptionKeyId: _before, keyIds: _was, ...kept } = marker
  return { ...kept, ...sealedFacts(session) }
}

/** An identity file for another identity than the one signed in here (QW3-028). */
export function otherIdentityFileMessage(fileIdentity: string, identityId: string, fileName?: string): string {
  const what = fileName ? `${fileName} is the identity file of` : 'This identity file is for'
  return `${what} ${shortId(fileIdentity)}, not ${shortId(identityId)} (the identity signed in here). Choose ${shortId(identityId)}'s file.`
}

/**
 * Recovery words that do not open `identityId` (QW3-028), naming the identity they belong to
 * (`theirs`) when Platform knows it. `who`: signed in here, or named in an import.
 */
export function wrongWordsMessage(identityId: string, theirs: string | null, who: 'signed-in' | 'import'): string {
  const id = shortId(identityId)
  if (who === 'import') {
    return theirs !== null && theirs !== identityId
      ? `This recovery phrase belongs to identity ${shortId(theirs)}, not ${id}. Leave Identity ID empty to sign in to ${shortId(theirs)}, or check the phrase.`
      : `This recovery phrase doesn't belong to identity ${id}. Check the phrase, or leave Identity ID empty to find its identity.`
  }
  return theirs !== null && theirs !== identityId
    ? `This recovery phrase belongs to identity ${shortId(theirs)}, not ${id} (the identity signed in here). Use ${id}'s recovery phrase.`
    : `This recovery phrase doesn't open ${id} (the identity signed in here). Check the phrase, or use its identity file.`
}

/**
 * Why a passphrase or passkey that opened only the staged renewal (D-016) opens no session,
 * from what finishing it found. `hasMain`: an earlier key is stored and still opens.
 */
function stagedUnlockMessage(status: RecoverResult['status'] | 'none', hasMain: boolean): string {
  const earlier = hasMain
    ? 'Unlock with your earlier passphrase or passkey to keep using the current key.'
    : 'Sign in again with your identity file or recovery phrase.'
  switch (status) {
    case 'discarded':
      return `That passphrase or passkey was for a key renewal that never reached Platform, so it was discarded. ${earlier}`
    case 'conflict':
      return 'That passphrase or passkey is for an unfinished key renewal from before your latest sign-in. It was kept: unlock with your current passphrase or passkey, then finish or discard it in Settings → This browser\'s key.'
    default:
      return hasMain
        ? `That passphrase or passkey is the one for this device's unfinished key renewal, which Platform does not show yet. Try again in a minute, or: ${earlier}`
        : "This device's new key is not on Platform yet (its registration may still be arriving). Try unlocking again in a minute; if it never appears, sign in again with your identity file or recovery phrase."
  }
}

/**
 * A wallet sign-in found an unfinished key renewal on this device: the UI offers to finish it
 * (unlock with its passphrase or passkey) or to continue with the wallet and give it up.
 */
export class PendingRenewalChoiceError extends Error {
  constructor(readonly keyId: number) {
    super(
      `This device has an unfinished key renewal (key ${keyId}). Finish it by unlocking with the passphrase or passkey you chose for it, or continue with your wallet. That key then never signs, and your next renewal disables it.`,
    )
    this.name = 'PendingRenewalChoiceError'
  }
}

/**
 * Continuing with the wallet needs the unfinished renewal's key opened, to keep it for the next
 * revoke or renewal to disable: the protection chosen for the wallet is not the renewal's.
 */
export class PendingRenewalLockedError extends Error {
  constructor(
    readonly keyId: number,
    readonly methods: readonly UnlockKind[],
    readonly retried: boolean,
  ) {
    super(
      `${retried ? "That did not open the renewal's key. " : ''}To keep the renewal's key (key ${keyId}) so your next renewal or revoke disables it, enter the passphrase or use the passkey you chose for that renewal. Without it, the key stays valid on Platform, unused, until it expires.`,
    )
    this.name = 'PendingRenewalLockedError'
  }
}

/** Why `id` cannot be an identity ID (a user-facing sentence), or null when it can be. */
export function identityIdProblem(id: string): string | null {
  if (id === '') return 'Enter the identity ID.'
  const shape = "An identity ID is 43 or 44 letters and digits (base58), as shown on the identity's profile page."
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(id)) return `That isn't an identity ID: it has characters an ID can't have. ${shape}`
  try {
    decodeIdentifier(id)
  } catch {
    return `That isn't an identity ID: it is too ${id.length < 43 ? 'short' : 'long'}. ${shape}`
  }
  return null
}

/** The fields of an identity key {@link rawKeyProblem} reads. */
export interface RawKeyView {
  readonly purposeNumber: number
  readonly securityLevelNumber: number
  readonly disabledAt?: unknown
  readonly expiresAt?: bigint
}

const PURPOSE_NAMES: Readonly<Record<number, string>> = { 1: 'encryption', 2: 'decryption', 3: 'transfer', 4: 'system', 5: 'voting', 6: 'owner' }

/**
 * Why a pasted key cannot sign Forge writes for an identity (QW-049): which of its keys the
 * private key controls, and what is wrong with that one (the master key, never used to sign
 * here; a disabled or expired key; a key of another purpose; one below HIGH), or that it
 * controls none of them.
 */
export function rawKeyProblem<K extends RawKeyView>(keys: readonly K[], controls: (k: K) => boolean, now = Date.now()): string {
  const k = keys.find(controls)
  if (k === undefined) return "That private key isn't one of this identity's keys. Check that the key and the identity ID belong together."
  if (k.purposeNumber === 0 && k.securityLevelNumber === SECURITY_LEVEL.MASTER) {
    return 'That is this identity\'s master key. Forge never signs with it: use "Use my recovery phrase or identity file" instead, which uses the master key once to give this browser a limited key. The pasted key was not kept.'
  }
  if (k.disabledAt !== undefined && k.disabledAt !== null) return 'That key is disabled on this identity, so it can no longer sign.'
  if (k.expiresAt !== undefined && Number(k.expiresAt) <= now) return `That key expired on ${new Date(Number(k.expiresAt)).toLocaleDateString()}, so it can no longer sign.`
  if (k.purposeNumber !== 0) {
    return `That is this identity's ${PURPOSE_NAMES[k.purposeNumber] ?? 'non-signing'} key, not an authentication key: it can't sign Forge writes.`
  }
  return 'That key is below HIGH security: Forge writes need a HIGH or CRITICAL authentication key.'
}

/** Signing in from the words found an identity this browser already holds a key for. */
export class AlreadyStoredError extends Error {
  constructor(readonly identityId: string) {
    super(`This browser already holds a key for ${identityId}. Unlock it instead, or renew it from Settings.`)
    this.name = 'AlreadyStoredError'
  }
}

export class KeyNotUsableError extends WriteAuthError {
  /**
   * `definite`: the chain positively shows the key disabled or expired (every tab locks). False
   * when the key is simply not shown (a node that has not seen a fresh registration yet), or when
   * no usable key was found for another reason.
   */
  constructor(
    message = "this browser's key is no longer usable on the identity (disabled or expired) — renew it",
    readonly definite = false,
  ) {
    super(message)
    this.name = 'KeyNotUsableError'
  }
}

/**
 * A key a wallet made (App Connect) or a passkey restored, found disabled on chain: the wallet
 * disconnected it (or it was revoked elsewhere). Renewing can't bring it back, and no phrase may
 * be at hand: the way on is to sign in again. The vault entry is flagged
 * ({@link markKeyDisconnected}) so the unlock view says so before another try.
 */
export class KeyDisconnectedError extends KeyNotUsableError {
  constructor(origin: KeyOrigin | null) {
    // A passkey can hold a key another device registered with the recovery phrase: no wallet.
    super(
      origin === 'app-connect'
        ? 'this key was disconnected in your wallet, so sign in again'
        : 'this key was disabled on Platform (disconnected in your wallet, or revoked from another device), so sign in again',
      true,
    )
    this.name = 'KeyDisconnectedError'
  }
}

/**
 * Why `keyId` signs nothing on `identity`: disabled or expired on chain (definite), or not shown
 * at all (unknown: a node behind). `origin`: where the stored key came from.
 */
function keyFailure(identity: WasmIdentity, keyId: number, origin: KeyOrigin | null = null): KeyNotUsableError {
  const k = identity.publicKeys.find((x) => x.keyId === keyId)
  if (k === undefined) return new KeyNotUsableError("this browser's key does not show on the identity yet — try again in a moment", false)
  if (k.disabledAt !== undefined && renewableInWallet(origin)) return new KeyDisconnectedError(origin)
  const expired = k.expiresAt !== undefined && k.expiresAt <= BigInt(Date.now())
  return new KeyNotUsableError(undefined, k.disabledAt !== undefined || expired)
}

const disconnectedKey = (network: Network, identityId: string): string => `forge.keyDisconnected.${network}.${identityId}`

/** Flag `identityId`'s stored key `keyId` as disconnected in the wallet (ids only, no key material). */
function markKeyDisconnected(network: Network, identityId: string, keyId: number): void {
  try {
    window.localStorage.setItem(disconnectedKey(network, identityId), String(keyId))
  } catch {
    // No storage: the next unlock finds it disabled again and says so then.
  }
}

function clearKeyDisconnected(network: Network, identityId: string): void {
  try {
    window.localStorage.removeItem(disconnectedKey(network, identityId))
  } catch {
    // Nothing to clear.
  }
}

/** The key id {@link markKeyDisconnected} flagged for `identityId`, or null. */
export function keyDisconnected(network: Network, identityId: string): number | null {
  try {
    const raw = window.localStorage.getItem(disconnectedKey(network, identityId))
    return raw === null || !/^\d+$/.test(raw) ? null : Number(raw)
  } catch {
    return null
  }
}

/** A further wallet key as kept in the vault, under the first Forge contract it covers. */
function toExtraKey(key: WalletKey, forge: ForgeIds): ExtraKey {
  const covered = FORGE_CONTRACT_KINDS.find((k) => key.scope[k] && forge[k] !== undefined) ?? 'community'
  return { contractId: forge[covered] ?? forge.community, keyId: key.keyId, wif: key.wif }
}

