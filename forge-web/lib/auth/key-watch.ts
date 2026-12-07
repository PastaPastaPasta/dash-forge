/**
 * The new-key alert (trust and safety TS-07): each device remembers which keys the identity had
 * when it last looked, and says so when a key appears that it did not add itself. A leaked
 * master key or recovery phrase shows up here first: whoever holds it adds a key of their own.
 *
 * Costs no read of its own: the session's identity fetch (every sign-in, unlock and resumed
 * session) is compared against the snapshot. The snapshot holds key ids only (no secrets), in
 * localStorage per network and identity, and moves on only when the user has seen the change.
 */

import type { Network } from '../constants'

/** What the alert says about a key (from the identity on chain). */
export interface WatchedKey {
  readonly keyId: number
  readonly purpose: number
  readonly level: number
  readonly disabled: boolean
  /**
   * This device was told to expect it: the user copied a `dg auth login` command here lately
   * ({@link expectCliKey}), and it is the one new key with a sign-in key's shape
   * ({@link isForgeSignInKey}). The alert then reads as "your dg sign-in?", not as an alarm; any
   * other new key stays an alarm beside it.
   */
  readonly expected?: boolean
  /**
   * It has the settings-sync key's shape ({@link isForgeSyncKey}). Shape only, so it never calms
   * the alert: the alarm says how to prove it (add the sync key here with the recovery phrase).
   */
  readonly sync?: boolean
}

/** What {@link isForgeSignInKey} reads of a chain key. */
export interface SignInKeyShape {
  readonly purposeNumber: number
  readonly securityLevelNumber: number
  readonly totalBudget?: bigint
  readonly expiresAt?: bigint
  readonly contractBounds?: { toJSON(): { $type: string; id: string } }
}

const DAY_MS = 24 * 60 * 60 * 1000
/** dg's largest sign-in budget (`WALLET_MAX_BUDGET_DASH`, 5 DASH), in credits. */
const SIGN_IN_MAX_BUDGET = 5n * 100_000_000_000n
/** A sign-in key lives at most a year (TS-06), plus a day for clock skew. */
const SIGN_IN_MAX_LIFETIME_MS = 366 * DAY_MS

/**
 * Whether a chain key has the shape of the key `dg auth login` (or a browser or wallet sign-in)
 * registers: AUTHENTICATION at HIGH, bound to the Forge contract group, with a budget of at most
 * 5 DASH and an expiry within a year. Such a key still acts as the identity on Forge (it can add
 * members, push and change settings) until it expires or is disabled.
 */
export function isForgeSignInKey(k: SignInKeyShape, forgeGroup: string | undefined, now = Date.now()): boolean {
  if (forgeGroup === undefined || k.purposeNumber !== 0 || k.securityLevelNumber !== 2) return false
  if (k.totalBudget === undefined || k.totalBudget <= 0n || k.totalBudget > SIGN_IN_MAX_BUDGET) return false
  if (k.expiresAt === undefined || Number(k.expiresAt) <= now || Number(k.expiresAt) > now + SIGN_IN_MAX_LIFETIME_MS) return false
  const b = k.contractBounds?.toJSON()
  return b?.$type === 'contractGroup' && b.id === forgeGroup
}

/** What {@link isForgeSyncKey} reads of a chain key. */
export interface SyncKeyShape {
  readonly purposeNumber: number
  readonly contractBounds?: { toJSON(): { $type: string; id: string } }
}

/** Whether a chain key has the shape of a settings-sync key (`dg storage sync move-key`): ENCRYPTION, bound to forge-user alone. */
export function isForgeSyncKey(k: SyncKeyShape, userContract: string | undefined): boolean {
  if (userContract === undefined || k.purposeNumber !== 1) return false
  try {
    const b = k.contractBounds?.toJSON()
    return b?.$type === 'singleContract' && b.id === userContract
  } catch {
    return false
  }
}

/** How long a copied `dg auth login` command makes this device expect a new key. */
const EXPECT_CLI_KEY_MS = 6 * 60 * 60 * 1000
const expectKey = (network: Network): string => `forge:expect-cli-key:${network}`

/**
 * A copied `dg auth login`: when, the identity signed in here then (null: none), and once a key
 * has been matched to it, that key's id. A matched mark calms that one key and no other.
 */
interface CliKeyMark {
  readonly at: number
  readonly identityId: string | null
  readonly keyId?: number
}

function readMark(network: Network): CliKeyMark | null {
  try {
    const raw = globalThis.localStorage?.getItem(expectKey(network))
    if (!raw) return null
    const m = JSON.parse(raw) as CliKeyMark
    if (!Number.isFinite(m.at) || (m.identityId !== null && typeof m.identityId !== 'string')) return null
    return m.keyId === undefined || Number.isInteger(m.keyId) ? m : null
  } catch {
    return null
  }
}

function writeMark(network: Network, mark: CliKeyMark): void {
  try {
    globalThis.localStorage?.setItem(expectKey(network), JSON.stringify(mark))
  } catch {
    /* storage blocked: the alert stays an alarm */
  }
}

/** The user copied a `dg auth login` command on this device (signed in as `identityId`, if anyone). */
export function expectCliKey(network: Network, identityId: string | null, now = Date.now()): void {
  writeMark(network, { at: now, identityId })
}

/** Forget the copied command: its key was seen or disabled, or the user signed out. */
export function clearCliKeyExpected(network: Network): void {
  try {
    globalThis.localStorage?.removeItem(expectKey(network))
  } catch {
    /* nothing to clear */
  }
}

/**
 * Mark the one expected key (see {@link WatchedKey.expected}). It needs a `dg auth login` copied
 * here in the last 6 hours, by this identity (or while no one was signed in), and exactly one new
 * key of a sign-in key's shape. The first key matched is bound to the mark: later, only that key
 * can be the expected one. Other new keys are returned unmarked (the alarm names them); two new
 * sign-in-shaped keys with no bound mark are both left unmarked.
 */
export function markExpected(network: Network, identityId: string, added: readonly WatchedKey[], shapes: ReadonlyMap<number, boolean>, now = Date.now()): WatchedKey[] {
  const mark = readMark(network)
  if (mark === null || mark.at > now || now - mark.at >= EXPECT_CLI_KEY_MS) return [...added]
  if (mark.identityId !== null && mark.identityId !== identityId) return [...added]
  const shaped = added.filter((k) => shapes.get(k.keyId) === true)
  const one = mark.keyId !== undefined ? shaped.find((k) => k.keyId === mark.keyId) : shaped.length === 1 ? shaped[0] : undefined
  if (one === undefined) return [...added]
  if (mark.keyId === undefined) writeMark(network, { ...mark, identityId, keyId: one.keyId })
  return added.map((k) => (k === one ? { ...k, expected: true } : k))
}

/** The ids the device knew when it last looked. */
interface Snapshot {
  readonly v: 1
  readonly ids: readonly number[]
  readonly at: number
}

const key = (network: Network, identityId: string): string => `forge:seen-keys:${network}:${identityId}`

function read(network: Network, identityId: string): Snapshot | null {
  try {
    const raw = globalThis.localStorage?.getItem(key(network, identityId))
    if (!raw) return null
    const s = JSON.parse(raw) as Snapshot
    return s.v === 1 && Array.isArray(s.ids) && s.ids.every((n) => Number.isInteger(n)) ? s : null
  } catch {
    return null
  }
}

function write(network: Network, identityId: string, ids: readonly number[], now: number): void {
  try {
    globalThis.localStorage?.setItem(key(network, identityId), JSON.stringify({ v: 1, ids: [...ids].sort((a, b) => a - b), at: now } satisfies Snapshot))
  } catch {
    /* storage blocked: the alert cannot remember, and says nothing rather than repeat */
  }
}

/**
 * The live keys added since this device last looked, other than `own` (the keys this device
 * holds, which it added itself). The first look records the keys silently: there is nothing
 * to compare with, and a fresh sign-in is the user adding a key.
 */
export function newKeysSince(prev: readonly number[] | null, keys: readonly WatchedKey[], own: readonly number[]): WatchedKey[] {
  if (prev === null) return []
  const known = new Set([...prev, ...own])
  return keys.filter((k) => !k.disabled && !known.has(k.keyId))
}

/**
 * Compare the identity's keys with this device's snapshot. Returns the new keys to tell the user
 * about (the snapshot stays until {@link acknowledgeKeys}); with none, the snapshot moves on.
 */
export function checkKeys(network: Network, identityId: string, keys: readonly WatchedKey[], own: readonly number[], now = Date.now()): WatchedKey[] {
  const prev = read(network, identityId)
  const added = newKeysSince(prev?.ids ?? null, keys, own)
  if (added.length === 0) write(network, identityId, keys.map((k) => k.keyId), now)
  return added
}

/**
 * The user has seen these keys, disabled them, or this device added them: stop telling. Never
 * starts a snapshot: one holding only these ids would make the next first look name every other
 * key (the master key included) as new.
 */
export function acknowledgeKeys(network: Network, identityId: string, keyIds: readonly number[], now = Date.now()): void {
  const prev = read(network, identityId)
  if (prev === null) return
  write(network, identityId, [...new Set([...prev.ids, ...keyIds])], now)
}

/** Forget the snapshot (sign out and forget). */
export function forgetKeySnapshot(network: Network, identityId: string): void {
  try {
    globalThis.localStorage?.removeItem(key(network, identityId))
  } catch {
    /* nothing to forget */
  }
}

const PURPOSES: Readonly<Record<number, string>> = { 0: 'signing', 1: 'encryption', 2: 'decryption', 3: 'transfer', 4: 'system', 5: 'voting', 6: 'owner' }
const LEVELS: Readonly<Record<number, string>> = { 0: 'master', 1: 'critical', 2: 'high', 3: 'medium' }

/** "a high-level signing key" — how a key reads in the alert and on Devices & keys. */
export function keyKind(k: Pick<WatchedKey, 'purpose' | 'level'>): string {
  const level = LEVELS[k.level] ?? 'unknown-level'
  const purpose = PURPOSES[k.purpose] ?? 'other'
  return k.level === 0 ? 'master key' : `${level} ${purpose} key`
}
