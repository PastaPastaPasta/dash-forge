/**
 * Whether the issues and PRs on the home and in the inbox are open, merged or closed (wave 21): a
 * row names its thread's state now, not only what happened in it. Read only, from the chain: the
 * proved per-repo sum of the threads' transitions ({@link readThreadStates}), after resolving the
 * document ids a row does not carry by number.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { z } from 'zod'

import type { ForgeIds } from '../deployments'
import { DOC, type RepoRef } from '../repo/contract'
import { repoSource } from '../repo/source'
import { readThreadStates } from '../repo/transitions'
import { FEED_TTL_MS } from '../repo/issues'
import { statusOfCode } from '../rules/transition'
import { queryDocumentsWithProof } from '../sdk'
import { pullState, type PullWorkState } from '../design/state'
import { threadKeyOf, type InboxThread, type Subscriptions } from './inbox'
import { baseDoc, parseDocs, type RepoLite } from './mine'

/** A row's state: an issue is open or `done` (closed), a PR any of {@link PullWorkState}. */
export type RowState = PullWorkState

/** A thread whose state a row shows: its key, kind and number, and its document id when known. */
export interface StateWant {
  readonly key: string
  readonly kind: 'issue' | 'pull'
  readonly number: number
  readonly id?: string
}

/** What one repo's read needs. */
export interface RepoWants {
  readonly repo: RepoLite
  readonly wants: readonly StateWant[]
}

/**
 * The issue and PR threads among `threads` (`skip`: keys already known), by repo, each with its
 * document id where one is at hand: an `issue` or `pull` item is that document; else a followed
 * thread (`subs`) names it. The rest are resolved by number when read.
 */
export function stateWants(threads: readonly InboxThread[], subs: Subscriptions | null, skip: (key: string) => boolean = () => false): RepoWants[] {
  const followed = new Map((subs?.threads ?? []).map((t) => [threadKeyOf(t.repo.id, t.kind, t.number), t.id]))
  const byRepo = new Map<string, { repo: RepoLite; wants: StateWant[] }>()
  for (const t of threads) {
    if (t.target === undefined || skip(t.key)) continue
    const own = t.items.find((i) => i.kind === t.target!.kind)?.id
    const id = own ?? followed.get(t.key)
    const want: StateWant = { key: t.key, kind: t.target.kind, number: t.target.number, ...(id !== undefined ? { id } : {}) }
    const entry = byRepo.get(t.repo.id)
    if (entry === undefined) byRepo.set(t.repo.id, { repo: t.repo, wants: [want] })
    else entry.wants.push(want)
  }
  return [...byRepo.values()]
}

/** A state code as a row shows it. */
export function rowStateOf(kind: 'issue' | 'pull', code: number): RowState {
  const s = statusOfCode(code)
  if (kind === 'issue') return s.open ? 'open' : 'done'
  return pullState(s)
}

const numberedDoc = baseDoc.extend({ number: z.number().int() })

/** Platform caps an `in` list at 100. */
const IN_MAX = 100

/** The document ids of `numbers` of one type in `repo` (absent: no such document). */
async function idsByNumber(sdk: EvoSDK, ref: RepoRef, kind: 'issue' | 'pull', numbers: readonly number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>()
  const sorted = [...new Set(numbers)].sort((a, b) => a - b)
  for (let i = 0; i < sorted.length; i += IN_MAX) {
    const batch = sorted.slice(i, i + IN_MAX)
    const q = repoSource(ref).repoQuery(kind === 'issue' ? DOC.issue : DOC.patch, { where: [['number', 'in', batch]], orderBy: [['number', 'asc']] })
    const docs = (await queryDocumentsWithProof(sdk, { ...q, limit: batch.length })).documents
    for (const d of parseDocs(numberedDoc, docs)) out.set(d.number, d.$id)
  }
  return out
}

/**
 * The state of each of one repo's `wants`, by thread key: ids it lacks resolved by number (one
 * read per type), then one proved sum for all. A thread whose id does not resolve is left out.
 */
export async function readRowStates(sdk: EvoSDK, forge: ForgeIds, { repo, wants }: RepoWants): Promise<Map<string, RowState>> {
  const ref: RepoRef = { forge, repoId: repo.id, ownerId: repo.ownerId, name: repo.name, visibility: repo.private ? 'private' : 'public' }
  const missing = (kind: 'issue' | 'pull'): number[] => wants.filter((w) => w.kind === kind && w.id === undefined).map((w) => w.number)
  const [issues, pulls] = await Promise.all(
    (['issue', 'pull'] as const).map((k) => (missing(k).length > 0 ? idsByNumber(sdk, ref, k, missing(k)) : Promise.resolve(new Map<number, string>()))),
  )
  const resolved = wants.flatMap((w) => {
    const id = w.id ?? (w.kind === 'issue' ? issues : pulls)!.get(w.number)
    return id === undefined ? [] : [{ ...w, id }]
  })
  const out = new Map<string, RowState>()
  if (resolved.length === 0) return out
  const states = await readThreadStates(sdk, ref, resolved.map((w) => w.id))
  for (const w of resolved) {
    const st = states.get(w.id)
    if (st !== undefined) out.set(w.key, rowStateOf(w.kind, st.code))
  }
  return out
}

/** How long a read state stands with nothing new in its thread (a write of mine drops it at once). */
export const STATE_TTL_MS = 5 * 60_000
/** How long a thread whose state could not be read waits before it is tried again. */
export const STATE_RETRY_MS = 60_000
/**
 * How soon a state read just after a write to its repo is read again: the node that answered may
 * not have the write's block yet (L-37), and my own change never becomes an inbox item.
 */
export const STATE_RECHECK_MS = 10_000

interface Known {
  readonly state: RowState | null
  /** The thread's newest item when the read began: a newer one (a merge, a reopen) reads it again. */
  readonly newest: number
  readonly readAt: number
  /** When it wants a read again. */
  readonly expires: number
}

/**
 * The row states read this session, by `network:threadKey`: which threads still want a read,
 * which reads are in flight, and what came back (null: unreadable, retried after
 * {@link STATE_RETRY_MS}).
 */
export class RowStateCache {
  private readonly known = new Map<string, Known>()
  private readonly inFlight = new Set<string>()
  /** When each repo's states were last dropped: a read begun before then is stale. */
  private readonly droppedAt = new Map<string, number>()

  /** Whether `key` wants a read: never read, or read before its newest item, or expired. */
  wants(key: string, newest: number, now: number): boolean {
    if (this.inFlight.has(key)) return false
    const k = this.known.get(key)
    if (k === undefined) return true
    return k.newest < newest || now >= k.expires
  }

  /** The earliest time one of `keys` (cached) wants a read again; null if none is cached. */
  nextExpiry(keys: readonly string[]): number | null {
    let next: number | null = null
    for (const key of keys) {
      const k = this.known.get(key)
      if (k !== undefined && !this.inFlight.has(key) && (next === null || k.expires < next)) next = k.expires
    }
    return next
  }

  begin(keys: readonly string[]): void {
    for (const k of keys) this.inFlight.add(k)
  }

  /**
   * A read of `repoId`'s thread `key`, begun at `readAt` with its newest item at `newest`, came
   * back (`state` null: no answer). A later read already kept wins, and a read begun before a
   * write to the repo is not kept; one begun soon after it is read again soon ({@link STATE_RECHECK_MS}).
   */
  settle(key: string, repoId: string, newest: number, readAt: number, state: RowState | null): void {
    this.inFlight.delete(key)
    const prev = this.known.get(key)
    if (prev !== undefined && (prev.newest > newest || prev.readAt > readAt)) return
    const dropped = this.droppedAt.get(repoId) ?? -Infinity
    if (readAt < dropped) return
    const ttl = state === null ? STATE_RETRY_MS : readAt - dropped < FEED_TTL_MS ? STATE_RECHECK_MS : STATE_TTL_MS
    this.known.set(key, { state, newest, readAt, expires: readAt + ttl })
  }

  /** Whether a read of `key` came back (with a state or none) since its newest item at `newest`. */
  covers(key: string, newest: number): boolean {
    const k = this.known.get(key)
    return k !== undefined && k.newest >= newest
  }

  get(key: string): RowState | undefined {
    return this.known.get(key)?.state ?? undefined
  }

  /** Forget every state of `repoId`'s threads (a write there may have changed them); whether any was kept. */
  dropRepo(repoId: string, now: number): boolean {
    this.droppedAt.set(repoId, now)
    let dropped = false
    for (const k of this.known.keys()) {
      if (k.includes(`:${repoId}:`)) dropped = this.known.delete(k) || dropped
    }
    return dropped
  }
}
