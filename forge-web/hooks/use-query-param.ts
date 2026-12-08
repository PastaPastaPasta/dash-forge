'use client'

/**
 * Query-param routing helpers (static export: no dynamic segments — every address is
 * `?owner=&name=&path=` etc.). Thin wrappers over `useSearchParams` (`./use-route`: the route's
 * query, also while the address bar shows its short URL) that must be used under a `<Suspense>`
 * boundary (the pages wrap themselves).
 */

import { useSearchParams } from './use-route'

import { SEALED_PARAMS, isExpiredToken, openParam, sealParams } from '@/lib/view/private-nav'

/**
 * Read a single query param (or a fallback). A private repo's `path` / `ref` / `oid` travel as
 * per-tab tokens (`lib/view/private-nav.ts`); they are resolved here.
 */
export function useParam(name: string, fallback = ''): string {
  const params = useSearchParams()
  const raw = params.get(name)
  return raw === null ? fallback : openParam(name, raw)
}

/** The largest issue or PR number the contracts accept (`$defs.num`: 1 to u32 max). */
export const MAX_ITEM_NUMBER = 4294967295

/** An issue or PR number from the URL, or NaN when it is not one the contracts can hold. */
export function parseItemNumber(raw: string): number {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return Number.NaN
  const n = Number(trimmed)
  return Number.isInteger(n) && n >= 1 && n <= MAX_ITEM_NUMBER ? n : Number.NaN
}

/**
 * Which identity a profile page (`/u`, `/u/followers`, `/u/following`) addresses (D-222):
 * `?id=` an identity id exactly, else `?name=` a DPNS name (or, as before, an identity id).
 */
export function useProfileAddress(): { readonly address: string; readonly byId: boolean } {
  const id = useParam('id')
  const name = useParam('name')
  return id !== '' ? { address: id, byId: true } : { address: name, byId: false }
}

/** Whether the URL carries a private-repo token this tab did not issue (`private-nav.ts`). */
export function useExpiredLink(): boolean {
  const params = useSearchParams()
  return [...SEALED_PARAMS].some((n) => {
    const raw = params.get(n)
    return raw !== null && isExpiredToken(n, raw)
  })
}

/**
 * How a route addresses a repo: `(owner, name)` — owner an identity id or DPNS name — plus an
 * optional pin, `repo` (the `repo` document id).
 */
export interface RepoAddress {
  readonly owner: string
  readonly name: string
  /** `?repo=` — pins the repo by id. */
  readonly repoId?: string
}

/** Read the repo address from the URL. */
export function useRepoAddress(): RepoAddress {
  const params = useSearchParams()
  return addressFromParams(params)
}

/** The {@link RepoAddress} a query string names. */
export function addressFromParams(params: { get(name: string): string | null }): RepoAddress {
  const repoId = params.get('repo') ?? ''
  return {
    owner: params.get('owner') ?? '',
    name: params.get('name') ?? '',
    ...(repoId !== '' ? { repoId } : {}),
  }
}

/** Build a repo route href, preserving the addressing params (and any pin). */
export function repoHref(
  path: string,
  addr: RepoAddress,
  extra: Record<string, string> = {},
): string {
  const q = new URLSearchParams({ owner: addr.owner, name: addr.name })
  if (addr.repoId) q.set('repo', addr.repoId)
  // A private repo's decrypted names never go into a URL (`private-nav.ts`).
  for (const [k, v] of Object.entries(sealParams(addr, extra))) q.set(k, v)
  return `${withTrailingSlash(path)}?${q.toString()}`
}

/**
 * `/repo/issue` → `/repo/issue/`. The static export serves every route as `<route>/index.html`
 * (`trailingSlash: true`), and a host answers the slashless path with a 301: a full page load in
 * place of a client-side navigation.
 */
export function withTrailingSlash(path: string): string {
  return path.endsWith('/') ? path : `${path}/`
}
