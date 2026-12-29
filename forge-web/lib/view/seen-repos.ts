/**
 * The repo cards a discovery list last showed in this browser, so a repeat visit paints them at
 * once while the list is read again (`components/seen-repos.tsx` labels them as last seen).
 *
 * Public cards only, as the page displayed them. Best-effort, like the repo home's kept list
 * (`root-cache.ts`): where storage is missing, full or throws, the page shows its usual loading state.
 */

import { isHiddenRepo } from './curation'
import type { DiscoveredRepo } from './discovery'

/** The lists that keep their cards: the landing's recent repos and Explore's "Recently active". */
export type SeenList = 'landing' | 'active'

export interface SeenRepo extends Pick<DiscoveredRepo, 'key' | 'ownerId' | 'name' | 'slug' | 'description' | 'createdAt' | 'visibility' | 'stars' | 'issues' | 'pushedAt'> {
  /** The owner's DPNS name as the card showed it. */
  readonly ownerName?: string
}

export interface SeenRepos {
  /** When the page showed them (ms). */
  readonly at: number
  readonly repos: readonly SeenRepo[]
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** Cards kept per list: what each shows before "Show more". */
export const SEEN_REPOS_MAX = 6
/** Older cards say little about what is recent: past this the page loads as on a first visit. */
export const SEEN_REPOS_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** A description is clamped to two lines on a card; a longer one is kept cut. */
const DESCRIPTION_CHARS = 400

function browserStore(): Store | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

const keyOf = (network: string, list: SeenList): string => `forge.seenRepos.v1:${network}:${list}`

const countOrNone = (n: unknown): boolean => n === undefined || n === null || typeof n === 'number'

function isSeenRepo(r: unknown): r is SeenRepo {
  const o = r as Partial<SeenRepo> | null
  return (
    typeof o === 'object' && o !== null &&
    [o.key, o.ownerId, o.name, o.slug, o.description].every((s) => typeof s === 'string') &&
    typeof o.createdAt === 'number' && o.visibility === 'public' &&
    countOrNone(o.stars) && countOrNone(o.issues) && countOrNone(o.pushedAt) &&
    (o.ownerName === undefined || typeof o.ownerName === 'string')
  )
}

/** The cards kept for `list` on `network` that this build still shows, or null when there are none. */
export function readSeenRepos(network: string, list: SeenList, now: number, store: Store | null = browserStore()): SeenRepos | null {
  try {
    const raw = store?.getItem(keyOf(network, list)) ?? null
    if (raw === null) return null
    const kept = JSON.parse(raw) as Partial<SeenRepos> | null
    if (typeof kept?.at !== 'number' || kept.at > now || now - kept.at > SEEN_REPOS_TTL_MS || !Array.isArray(kept.repos)) return null
    const repos = kept.repos.filter(isSeenRepo).filter((r) => !isHiddenRepo(r.key, r.ownerId))
    return repos.length === 0 ? null : { at: kept.at, repos }
  } catch {
    return null
  }
}

/** Keep the cards `list` shows now; an empty list forgets the ones kept before. */
export function keepSeenRepos(
  network: string,
  list: SeenList,
  repos: readonly DiscoveredRepo[],
  ownerName: (ownerId: string) => string | undefined,
  now: number,
  store: Store | null = browserStore(),
): void {
  if (store === null) return
  const key = keyOf(network, list)
  const cards = repos
    .filter((r) => r.visibility === 'public')
    .slice(0, SEEN_REPOS_MAX)
    .map((r): SeenRepo => {
      const name = ownerName(r.ownerId)
      return {
        key: r.key,
        ownerId: r.ownerId,
        name: r.name,
        slug: r.slug,
        description: r.description.slice(0, DESCRIPTION_CHARS),
        createdAt: r.createdAt,
        visibility: r.visibility,
        stars: r.stars,
        issues: r.issues,
        pushedAt: r.pushedAt,
        ...(name === undefined ? {} : { ownerName: name }),
      }
    })
  try {
    if (cards.length === 0) store.removeItem(key)
    else store.setItem(key, JSON.stringify({ at: now, repos: cards } satisfies SeenRepos))
  } catch {
    // Storage full or blocked: the next visit loads as a first one.
  }
}
