/**
 * The forge-user `org` slot (docs/design/organizations.md §12.2): the identity's member phrase, kept
 * encrypted with the sync key `E` so every device and both clients have it, and one pointer per
 * organization to its current key set. Last-writer-wins entries, except `phrase`, which merges
 * first writer wins: the entry with the lowest `at` is kept (ties: the lower value), so two devices
 * creating one at once end up with the same phrase. A phrase is used only after it reads back.
 */

import { decodeIdentifier } from '../auth/base58'
import { canonicalJson, openState, sealState, type StateContext } from './crypto'
import { LWW_VERSION, emptyDoc, parseDoc, type LwwDoc, type LwwEntry } from './lww'
import type { UserSyncPort } from './platform'
import { assertCurrentSyncKey } from './service'

export const ORG_SLOT = 'org'
export const PHRASE_KEY = 'phrase'
export const pointerKey = (orgId: string): string => `org:${orgId}`

/** Where a device finds an organization's current key set on Platform (§12.6). */
export interface OrgPointer {
  readonly room: string
  /** The current set's ceremony id (hex). */
  readonly cid: string
  /** The identity that posted the current set's change. */
  readonly organizer: string
  readonly label: string
}

const readable = (e: unknown): e is LwwEntry => typeof e === 'object' && e !== null && typeof (e as LwwEntry).at === 'number' && Number.isFinite((e as LwwEntry).at)

export function validPointer(v: unknown): v is OrgPointer {
  const p = v as OrgPointer
  return (
    typeof p === 'object' &&
    p !== null &&
    typeof p.room === 'string' &&
    p.room.length <= 64 &&
    typeof p.cid === 'string' &&
    /^[0-9a-f]{64}$/.test(p.cid) &&
    typeof p.organizer === 'string' &&
    typeof p.label === 'string' &&
    p.label.length <= 120
  )
}

export interface OrgSlotView {
  readonly phrase: string | null
  readonly orgs: Readonly<Record<string, OrgPointer>>
}

export function orgSlotView(doc: LwwDoc | null): OrgSlotView {
  let phrase: string | null = null
  const orgs: Record<string, OrgPointer> = {}
  for (const [key, e] of Object.entries(doc?.entries ?? {})) {
    if (!readable(e) || e.v === null) continue
    if (key === PHRASE_KEY && typeof e.v === 'string') phrase = e.v
    else if (key.startsWith('org:') && validPointer(e.v)) orgs[key.slice(4)] = e.v
  }
  return { phrase, orgs }
}

/** One entry of two copies: `phrase` first writer wins, every other key last writer wins (ties: the greater value). */
function pick(key: string, a: LwwEntry | undefined, b: LwwEntry | undefined): LwwEntry | undefined {
  if (a === undefined || !readable(a)) return b ?? a
  if (b === undefined || !readable(b)) return a
  const av = canonicalJson(a.v ?? null)
  const bv = canonicalJson(b.v ?? null)
  if (key === PHRASE_KEY) {
    const live = [a, b].filter((e) => e.v !== null)
    if (live.length === 1) return live[0]
    return a.at !== b.at ? (a.at < b.at ? a : b) : av <= bv ? a : b
  }
  return a.at !== b.at ? (a.at > b.at ? a : b) : av >= bv ? a : b
}

/** Two copies of the slot merged (§12.2): the same result whichever comes first. */
export function mergeOrgDocs(a: LwwDoc, b: LwwDoc): LwwDoc {
  const entries: Record<string, LwwEntry> = Object.create(null) as Record<string, LwwEntry>
  for (const key of new Set([...Object.keys(a.entries), ...Object.keys(b.entries)])) {
    const e = pick(key, a.entries[key], b.entries[key])
    if (e !== undefined) entries[key] = e
  }
  return { ...b, ...a, format: `forge-user/${ORG_SLOT}`, version: LWW_VERSION, entries }
}

/** `doc` with `phrase` set at `at`, unless it already holds a live one (never replaced by a client). */
export function withPhrase(doc: LwwDoc, phrase: string, at: number): LwwDoc {
  if (orgSlotView(doc).phrase !== null) return doc
  return { ...doc, entries: { ...doc.entries, [PHRASE_KEY]: { at, v: phrase } } }
}

/** `doc` with the organization's pointer set (null: a tombstone, the member left), newer than the one it replaces. */
export function withPointer(doc: LwwDoc, orgId: string, pointer: OrgPointer | null, now: number): LwwDoc {
  const key = pointerKey(orgId)
  const held = doc.entries[key]
  if (readable(held) && canonicalJson(held.v ?? null) === canonicalJson(pointer)) return doc
  const at = Math.max(now, readable(held) ? held.at + 1 : 0)
  return { ...doc, entries: { ...doc.entries, [key]: { at, v: pointer } } }
}

export interface OrgSlotContext {
  readonly port: UserSyncPort
  readonly identityId: string
  readonly keyId: number
  /** The forge-user encryption private key; the caller wipes it. */
  readonly E: Uint8Array
  /** Forge's network key (`testnet`, `devnet-<name>`). */
  readonly networkKey: string
  readonly now?: () => number
  /** Waits between read-backs while a node catches up with a write. */
  readonly sleep?: (ms: number) => Promise<void>
}

const stateCtx = (ctx: OrgSlotContext): StateContext => ({ E: ctx.E, keyId: ctx.keyId, identityId: decodeIdentifier(ctx.identityId), network: ctx.networkKey })

/** The synced slot as stored, or null when there is none yet. */
export async function readOrgSlot(ctx: OrgSlotContext): Promise<{ stored: Awaited<ReturnType<UserSyncPort['readState']>>; doc: LwwDoc | null }> {
  const stored = await ctx.port.readState(ctx.identityId, ORG_SLOT)
  if (stored === null) return { stored, doc: null }
  if (stored.fields.keyId !== ctx.keyId) throw new Error(`your organization key is sealed with sync key ${stored.fields.keyId}, and this browser holds key ${ctx.keyId}; open Settings → Storage to add the new key or finish the move`)
  return { stored, doc: parseDoc(await openState(stateCtx(ctx), stored.fields), ORG_SLOT) }
}

/** Whether `back` holds every entry of `written`: a live phrase for a live one (first writer wins), else the entry or a newer one. */
function holdsWrite(back: LwwDoc, written: LwwDoc): boolean {
  return Object.entries(written.entries).every(([key, e]) => {
    const b = back.entries[key]
    if (b === undefined) return false
    if (!readable(e)) return true
    if (!readable(b)) return false
    return key === PHRASE_KEY && e.v !== null ? b.v !== null : b.at >= e.at
  })
}

/**
 * The slot once it holds `written`, or null after the last try: a node a block behind still
 * returns the copy the write replaced (forge-core `read_back` waits the same).
 */
async function readBack(ctx: OrgSlotContext, written: LwwDoc): Promise<LwwDoc | null> {
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await sleep(1500 * attempt)
    const { doc } = await readOrgSlot(ctx)
    if (doc !== null && holdsWrite(doc, written)) return doc
  }
  return null
}

/**
 * Change the slot and write it back, then read it back until it holds the change. Another device writing in between makes the
 * write fail (it names the revision it read): the change is made again on what that device wrote.
 * Refused ({@link assertCurrentSyncKey}) when this browser's key is no longer the identity's current one.
 */
export async function updateOrgSlot(ctx: OrgSlotContext, change: (doc: LwwDoc) => LwwDoc): Promise<LwwDoc> {
  let checked: Promise<boolean> | null = null
  for (let attempt = 0; ; attempt++) {
    const { stored, doc } = await readOrgSlot(ctx)
    const current = doc ?? emptyDoc(ORG_SLOT)
    const next = change(current)
    if (doc !== null && canonicalJson(next) === canonicalJson(doc)) return doc
    // A key the identity moved away from never starts or changes the slot (forge-core `merge_with`).
    await (checked ??= assertCurrentSyncKey(ctx.port, ctx.identityId, ctx.keyId, ctx.E))
    try {
      await ctx.port.writeState(await sealState(stateCtx(ctx), ORG_SLOT, next), stored)
    } catch (e) {
      if (attempt < 2) continue
      throw e
    }
    const back = await readBack(ctx, next)
    if (back !== null) return back
    if (attempt >= 2) throw new Error('your organization key did not read back from Platform')
  }
}

/**
 * The identity's member phrase (§12.2): the slot's when it holds one, else a new one written and read
 * back; whichever phrase the read returns is the one to use (another device may have won).
 */
export async function getOrCreatePhrase(ctx: OrgSlotContext, generate: () => Promise<string>): Promise<string> {
  const { doc } = await readOrgSlot(ctx)
  const held = orgSlotView(doc).phrase
  if (held !== null) return held
  const fresh = await generate()
  const now = (ctx.now ?? Date.now)()
  const back = await updateOrgSlot(ctx, (d) => withPhrase(d, fresh, now))
  const phrase = orgSlotView(back).phrase
  if (phrase === null) throw new Error('your organization key did not read back from Platform')
  return phrase
}

export async function setOrgPointer(ctx: OrgSlotContext, orgId: string, pointer: OrgPointer | null): Promise<void> {
  const now = (ctx.now ?? Date.now)()
  await updateOrgSlot(ctx, (d) => withPointer(d, orgId, pointer, now))
}
