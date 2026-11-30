/**
 * The few DAPI nodes this browser reads from, kept between page loads.
 *
 * Why. wasm-sdk sends its reads to a sticky active set of five nodes, in turn (rs-dapi-client
 * `AddressList`), picked at random from every node it knows each time a page builds the SDK: about
 * 200 on mainnet (the quorum service's `/masternodes`), the 29 recorded ones on testnet. A page's
 * reads come in rounds, each waiting on the last, and the turn-taking sends each of the first five
 * rounds to a node the page has not reached yet: a TLS handshake and a CORS preflight before the
 * request itself, 0.5 to 1 s per round on mainnet, on every load, warm or cold.
 *
 * So the SDK gets {@link NODE_SET_SIZE} addresses instead of all of them: the first round reaches
 * them all side by side and every later round finds a warm connection. The set is kept in
 * localStorage for {@link NODE_SET_MAX_AGE_MS}, so a reload (or the next page) reuses the
 * browser's open connections and cached preflights, and {@link preconnectNodes} opens those
 * connections while the SDK's wasm is still downloading. A node the request gate finds down
 * (`budget.ts`) leaves the kept set, and the next load picks another.
 *
 * Trust is unchanged: every answer is still checked against the quorum keys from the quorum
 * service, whichever node sent it. Mainnet's nodes come from that service's masternode list,
 * filtered as wasm-sdk filters it (`ENABLED` and a passed version check). When that list cannot
 * be read the SDK discovers its own nodes, as before. Devnets keep their configured list.
 * Browser only (`service.ts`): off the browser (the live tests) the SDK gets the whole list, as before.
 */

import { defaultQuorumEndpoint, quorumEndpoint, type NetworkConfig } from '../constants'

/** Nodes a page reads from: the first round of reads (three side by side) reaches them all. */
export const NODE_SET_SIZE = 3
/** How long a kept set is used before a fresh one is picked (masternodes come and go). */
export const NODE_SET_MAX_AGE_MS = 24 * 60 * 60_000
/** Faults (down, or a request held until the SDK gave up) before a node leaves the kept set. */
export const STRIKES_TO_FORGET = 2

const KEY_PREFIX = 'forge.dapiNodes.'

export interface NodeStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

interface Kept {
  readonly at: number
  readonly nodes: readonly string[]
  /** Nodes found down while the set was kept: not picked again until it expires. */
  readonly avoid?: readonly string[]
}

/** Most nodes a kept set remembers as down. */
const AVOID_MAX = 32

export interface NodeSetDeps {
  readonly storage: () => NodeStorage | null
  readonly now: () => number
  readonly random: () => number
  readonly fetch: typeof fetch
}

function browserStorage(): NodeStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

const browserDeps = (): NodeSetDeps => ({ storage: browserStorage, now: Date.now, random: Math.random, fetch: (...args) => fetch(...args) })

const ORIGIN = /^https:\/\/[^/\s]+$/

/**
 * `node`'s URL origin, the form the request gate names a node by (`budget.ts` `dapiNodeOf`): a
 * default port is dropped (`https://1.2.3.4:443` is `https://1.2.3.4`), so a node is the same
 * node whichever form it was written in. Null for a string that is not a URL.
 */
export function originOf(node: string): string | null {
  try {
    return new URL(node).origin
  } catch {
    return null
  }
}

const sameNode = (a: string, b: string): boolean => a === b || (originOf(a) !== null && originOf(a) === originOf(b))

/** The set kept for `networkKey`, when it is young enough; else null. */
function readKept(storage: NodeStorage | null, networkKey: string, now: number): Kept | null {
  try {
    const raw = storage?.getItem(KEY_PREFIX + networkKey)
    if (!raw) return null
    const kept = JSON.parse(raw) as Partial<Kept>
    if (typeof kept.at !== 'number' || !Array.isArray(kept.nodes)) return null
    const age = now - kept.at
    if (age < 0 || age > NODE_SET_MAX_AGE_MS) return null
    const origins = (list: unknown): string[] =>
      Array.isArray(list) ? list.filter((n): n is string => typeof n === 'string' && ORIGIN.test(n) && publicHost(new URL(n).hostname)) : []
    return { at: kept.at, nodes: origins(kept.nodes), avoid: origins(kept.avoid) }
  } catch {
    return null
  }
}

/** The nodes kept for `networkKey`, when the set is young enough and not empty; else null. */
export function keptNodes(storage: NodeStorage | null, networkKey: string, now: number): string[] | null {
  const kept = readKept(storage, networkKey, now)
  return kept === null || kept.nodes.length === 0 ? null : [...kept.nodes]
}

function keep(storage: NodeStorage | null, networkKey: string, kept: Kept): void {
  try {
    storage?.setItem(KEY_PREFIX + networkKey, JSON.stringify(kept))
  } catch {
    // Storage full or blocked: the next load picks again.
  }
}

/**
 * Move `nodes` (URL origins) out of every kept set into its avoid list, so the next pick takes
 * others (not them, while the set lasts); the set's age is unchanged.
 */
function avoidNodes(nodes: readonly string[], storage: NodeStorage | null): void {
  if (storage === null || nodes.length === 0) return
  const local = storage as NodeStorage & { length?: number; key?: (i: number) => string | null }
  const keys: string[] = []
  try {
    for (let i = 0; i < (local.length ?? 0); i++) {
      const key = local.key?.(i)
      if (key?.startsWith(KEY_PREFIX)) keys.push(key)
    }
  } catch {
    return
  }
  for (const key of keys) {
    try {
      const raw = storage.getItem(key)
      const kept = raw ? (JSON.parse(raw) as Partial<Kept>) : null
      const listed = (n: unknown): boolean => typeof n === 'string' && nodes.some((m) => sameNode(m, n))
      if (kept === null || typeof kept.at !== 'number' || !Array.isArray(kept.nodes) || !kept.nodes.some(listed)) continue
      const gone = kept.nodes.filter(listed)
      const avoid = [...(Array.isArray(kept.avoid) ? kept.avoid : []).filter((n) => !listed(n)), ...gone].slice(-AVOID_MAX)
      storage.setItem(key, JSON.stringify({ at: kept.at, nodes: kept.nodes.filter((n) => !listed(n)), avoid }))
    } catch {
      // A corrupt or unwritable entry: the others are still updated.
    }
  }
}

function online(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false
}

const strikes = new Map<string, number>()

/**
 * `node` (a URL origin) failed a request: down, or holding it until the SDK gave up
 * (`budget.ts` `onNodeFault`). Its {@link STRIKES_TO_FORGET}th fault on this page moves it out of
 * the kept set (true then). Nothing counts while the browser is offline: a dropped link fails
 * every node.
 */
export function noteNodeFault(node: string, storage: NodeStorage | null = browserStorage(), isOnline = online()): boolean {
  if (!isOnline) return false
  const key = originOf(node) ?? node
  const n = (strikes.get(key) ?? 0) + 1
  strikes.set(key, n)
  if (n < STRIKES_TO_FORGET) return false
  avoidNodes([node], storage)
  return true
}

/**
 * A connect to `config`'s network failed: its kept nodes all leave the set, so the retry (the
 * service's own, a reconnect, or the reader's "Try again") reads from others. Not while the
 * browser is offline.
 */
export function dropNodeSet(config: NetworkConfig, storage: NodeStorage | null = browserStorage(), now = Date.now(), isOnline = online()): void {
  if (!isOnline || config.network === 'devnet') return
  const kept = readKept(storage, setKey(config), now)
  if (kept !== null) avoidNodes(kept.nodes, storage)
}

/**
 * `size` nodes of `eligible`: the `kept` ones still eligible, in their order, then random others.
 * All of `eligible` when it holds no more than `size`.
 */
export function stickyNodes(eligible: readonly string[], kept: readonly string[], size: number, random: () => number): string[] {
  const pool = [...new Set(eligible)]
  const chosen = pool.filter((n) => kept.some((k) => sameNode(k, n))).sort((a, b) => kept.findIndex((k) => sameNode(k, a)) - kept.findIndex((k) => sameNode(k, b))).slice(0, size)
  const rest = pool.filter((n) => !chosen.includes(n))
  while (chosen.length < size && rest.length > 0) {
    const [pick] = rest.splice(Math.floor(random() * rest.length), 1)
    if (pick !== undefined) chosen.push(pick)
  }
  return chosen
}

/**
 * The DAPI addresses in a quorum service `/masternodes` answer that wasm-sdk would read from:
 * `ENABLED`, with a passed version check, at `https://<host>:<platformHTTPPort>` (`defaultPort`
 * when the entry names none), the host taken from `address` (the core P2P address). Parity:
 * rs-sdk-trusted-context-provider `fetch_masternode_addresses`; newer answers also list
 * `addresses.platform_https`, the same today, which wasm-sdk does not read either. A private,
 * loopback or link-local host is skipped (a quorum service chosen in Settings could name one).
 */
export function eligibleMasternodes(body: unknown, defaultPort: number): string[] {
  const data = (body as { success?: unknown; data?: unknown } | null)?.data
  if ((body as { success?: unknown } | null)?.success !== true || !Array.isArray(data)) return []
  const out: string[] = []
  for (const entry of data as { status?: unknown; versionCheck?: unknown; address?: unknown; platformHTTPPort?: unknown }[]) {
    if (entry?.status !== 'ENABLED' || entry.versionCheck !== 'success' || typeof entry.address !== 'string') continue
    const host = entry.address.includes(':') ? entry.address.slice(0, entry.address.lastIndexOf(':')) : entry.address
    const port = typeof entry.platformHTTPPort === 'number' && Number.isInteger(entry.platformHTTPPort) ? entry.platformHTTPPort : defaultPort
    if (!/^[A-Za-z0-9.-]+$/.test(host) || !publicHost(host) || port <= 0 || port > 65535) continue
    out.push(`https://${host}:${port}`)
  }
  return out
}

/**
 * Whether `host` names a public host: a name (not `localhost`, `*.local` or `*.internal`), or a
 * public IPv4 address. The host is read as a browser reads it first (`0x7f.1` is 127.0.0.1); an
 * IPv6 literal, a private, loopback, link-local, shared or multicast range is not.
 */
export function publicHost(host: string): boolean {
  let name: string
  try {
    name = new URL(`https://${host}/`).hostname
  } catch {
    return false
  }
  if (name === '' || name.startsWith('[') || /(^|\.)(localhost|local|internal)$/i.test(name)) return false
  const ip = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(name)
  if (ip === null) return /^[a-z0-9.-]+$/i.test(name) && /[a-z]/i.test(name)
  const [a, b] = [Number(ip[1]), Number(ip[2])]
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168))
}

async function readMasternodes(config: NetworkConfig, deps: NodeSetDeps): Promise<string[]> {
  const base = quorumEndpoint(config)
  if (base === '') return []
  try {
    // In a page this goes through `quorum-fetch.ts` (installed first): its deadline, and the
    // list kept from an earlier answer when the service does not answer.
    const response = await deps.fetch(`${base.replace(/\/+$/, '')}/masternodes`)
    if (!response.ok) return []
    return eligibleMasternodes(await response.json(), 443)
  } catch {
    return []
  }
}

/** The storage key of `config`'s kept set: a quorum service the reader chose in Settings keeps its own. */
function setKey(config: NetworkConfig): string {
  return `${config.key}${quorumEndpoint(config) === defaultQuorumEndpoint(config) ? '' : '.custom'}`
}

/**
 * The addresses the SDK of `config`'s network reads from on this page (see the module doc), and
 * the ones the request gate knows. Empty: let the SDK discover its own. Browser pages only.
 */
export async function readNodeSet(config: NetworkConfig, deps: NodeSetDeps = browserDeps()): Promise<string[]> {
  if (config.network === 'devnet') return [...config.dapiAddresses]
  const mainnet = config.network === 'mainnet'
  const storage = deps.storage()
  const key = setKey(config)
  const kept = readKept(storage, key, deps.now())
  const held = kept?.nodes ?? []
  // Mainnet's kept set answers at once; the list is read only to replace a node that left it.
  if (mainnet && held.length >= NODE_SET_SIZE) return held.slice(0, NODE_SET_SIZE)
  const listed = mainnet ? await readMasternodes(config, deps) : [...config.dapiAddresses]
  const avoid = kept?.avoid ?? []
  const usable = listed.filter((n) => !avoid.some((a) => sameNode(a, n)))
  const eligible = usable.length >= NODE_SET_SIZE ? usable : listed
  // No list: the nodes still kept, else the SDK's own discovery.
  if (eligible.length === 0) return [...held]
  const nodes = stickyNodes(eligible, held, NODE_SET_SIZE, deps.random)
  if (kept === null || held.length !== nodes.length || nodes.some((n, i) => held[i] !== n)) {
    keep(storage, key, kept === null ? { at: deps.now(), nodes } : { at: kept.at, nodes, avoid: kept.avoid ?? [] })
  }
  return nodes
}

const preconnected = new Set<string>()

/**
 * Open connections to `nodes` now (`<link rel="preconnect">`, in the anonymous CORS mode the
 * SDK's requests use), so the first reads skip the TCP and TLS handshakes. Browser only, once
 * per node.
 */
export function preconnectNodes(nodes: readonly string[]): void {
  if (typeof document === 'undefined') return
  for (const node of nodes) {
    if (preconnected.has(node)) continue
    preconnected.add(node)
    const link = document.createElement('link')
    link.rel = 'preconnect'
    link.href = node
    link.crossOrigin = 'anonymous'
    document.head.appendChild(link)
  }
}

/** The kept node set of `config`'s network, if any, without reading anything (for an early preconnect). */
export function keptNodeSet(config: NetworkConfig, storage: NodeStorage | null = browserStorage(), now = Date.now()): string[] {
  if (config.network === 'devnet') return []
  return (keptNodes(storage, setKey(config), now) ?? []).slice(0, NODE_SET_SIZE)
}
