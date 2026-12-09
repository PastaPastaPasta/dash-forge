/**
 * IPFS from the browser: kubo's RPC API (`add` with Forge's pinned import parameters, `pin/ls`,
 * `pin/rm`, `id`) and the IPFS Pinning Service API (`POST /pins`, `GET /pins/<id>`). Port of
 * forge-core `backends/ipfs.rs`: the CID kubo returns must equal the local re-derivation
 * (`./cid`), and the node must report it pinned, before any URI is recorded.
 *
 * kubo's RPC API refuses cross-origin calls unless `API.HTTPHeaders.Access-Control-Allow-Origin`
 * lists this origin (it answers 403 otherwise); the wizard prints the `ipfs config` lines.
 *
 * The RPC API is kubo's ADMIN interface. Allowing a web origin to call it hands that origin
 * the node, unless kubo's `API.Authorizations` limits the token it uses to the few paths Forge
 * needs ({@link FORGE_RPC_PATHS}); the wizard says so and prints that configuration, and the
 * token goes into the profile's `apiAuth`.
 */

import { cidV1RawLeaves, isCid, sameCid } from './cid'
import { plain } from './sigv4'
import type { ProfilePublic, ProfileSecrets } from './profiles'
import { TimeoutError, isHeaderSafe, timedFetch } from './util'

export type IpfsSettings = Extract<ProfilePublic, { kind: 'ipfs-kubo' | 'ipfs-pinning-service' }>

/** The kubo `add` query pinning every import parameter the local CID derivation assumes. */
export const ADD_PARAMS =
  'cid-version=1&raw-leaves=true&chunker=size-262144&hash=sha2-256&trickle=false&max-file-links=174&pin=true&quieter=true'

/** The RPC paths Forge calls: what a restricted `API.Authorizations` entry must allow. */
export const FORGE_RPC_PATHS = ['/api/v0/add', '/api/v0/pin/add', '/api/v0/pin/ls', '/api/v0/pin/rm', '/api/v0/id', '/api/v0/version'] as const

/**
 * Pinata's upload API. A pinning-service profile whose `api` is this origin needs no kubo node:
 * it uploads straight to Pinata with its pinning token (a Pinata JWT). Parity with forge-core.
 */
export const PINATA_UPLOAD_API = 'https://uploads.pinata.cloud'
/** Pinata's Pinning Service API, recorded so older builds read a complete pinning profile. */
export const PINATA_PSA_ENDPOINT = 'https://api.pinata.cloud/psa'
const PINATA_API = 'https://api.pinata.cloud'

/** Whether `api` is Pinata's upload API. */
export function isPinataUpload(api: string): boolean {
  return api.replace(/\/+$/, '').toLowerCase() === PINATA_UPLOAD_API
}

const PIN_TIMEOUT_MS = 120_000
const PIN_POLL_MS = 2_000

export class IpfsError extends Error {
  constructor(
    readonly op: string,
    message: string,
  ) {
    super(message)
    this.name = 'IpfsError'
  }
}

/** Address-space hints only for literal destinations whose network scope is known. */
export function apiAddressSpace(api: string): { targetAddressSpace?: 'loopback' | 'local' } {
  const host = new URL(api).hostname.toLowerCase()
  if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') return { targetAddressSpace: 'loopback' }
  const octets = host.split('.').map(Number)
  if (octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    const [a, b] = octets
    if (a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) return { targetAddressSpace: 'local' }
  }
  if (/^\[fe[89ab][0-9a-f]:/i.test(host) || /^\[f[cd][0-9a-f]{2}:/i.test(host)) return { targetAddressSpace: 'local' }
  return {}
}

async function rpc(s: IpfsSettings, secrets: ProfileSecrets, op: string, pathAndQuery: string, body?: FormData, uploadBytes = 0, signal?: AbortSignal): Promise<string> {
  const headers = new Headers()
  if (secrets.apiAuth) {
    // A value fetch refuses would be quoted in its error: refuse it here, without echoing it.
    if (!isHeaderSafe(secrets.apiAuth)) throw new IpfsError(op, 'the API Authorization value holds characters an HTTP header cannot carry; paste it again')
    headers.set('authorization', secrets.apiAuth)
  }
  const url = `${s.api.replace(/\/+$/, '')}/api/v0/${pathAndQuery}`
  let text: string
  let resp: Response
  try {
    const r = await timedFetch(url, { method: 'POST', headers, ...(body ? { body } : {}), redirect: 'error', credentials: 'omit', ...apiAddressSpace(s.api) } as RequestInit, { uploadBytes, signal })
    resp = r.resp
    text = await r.text()
  } catch (e) {
    const why = e instanceof TimeoutError ? e.message : 'unreachable, or it refused this origin (CORS)'
    throw new IpfsError(op, `${op}: the kubo API at ${new URL(url).host}: ${why}`)
  }
  if (!resp.ok) {
    const msg = resp.status === 401 || resp.status === 403 ? '' : /"Message"\s*:\s*"([^"]{1,200})"/.exec(text)?.[1] ?? text.slice(0, 200)
    const hint =
      resp.status === 403
        ? ' — kubo refuses this origin: allow it in API.HTTPHeaders (see the fix below)'
        : resp.status === 401
          ? ' — kubo wants an API Authorization token (see API.Authorizations)'
          : ''
    throw new IpfsError(op, `${op} failed: HTTP ${resp.status}${msg ? ` ${msg}` : ''}${hint}`)
  }
  return text
}

/** Let kubo's "not pinned" answer through as '' (nothing pinned); rethrow anything else. */
function ignoreNotPinned(e: unknown): string {
  if (e instanceof IpfsError && /not pinned/.test(e.message)) return ''
  throw e
}

/** kubo's version (`/api/v0/version`), a cheap reachability check. For Pinata: the key check. */
export async function kuboVersion(s: IpfsSettings, secrets: ProfileSecrets): Promise<string> {
  if (isPinataUpload(s.api)) {
    await pinata(secrets, 'key check', `${PINATA_API}/v3/files/public?limit=1`)
    return 'Pinata'
  }
  const text = await rpc(s, secrets, 'version', 'version')
  return /"Version"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? 'unknown'
}

/** Add `bytes` with the pinned parameters; the CID must equal the local derivation and be pinned. */
export async function addVerified(s: IpfsSettings, secrets: ProfileSecrets, bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  if (isPinataUpload(s.api)) return pinataUpload(s, secrets, bytes, signal)
  const form = new FormData()
  form.append('file', new Blob([plain(bytes)]), 'pack')
  const text = await rpc(s, secrets, 'ipfs add', `add?${ADD_PARAMS}`, form, bytes.length, signal)
  const line = text.trim().split('\n').pop() ?? ''
  const cid = /"Hash"\s*:\s*"([^"]+)"/.exec(line)?.[1] ?? ''
  const expected = cidV1RawLeaves(bytes)
  if (!sameCid(cid, expected)) {
    if (isCid(cid)) await unpin(s, secrets, cid).catch(() => undefined)
    throw new IpfsError('ipfs add', `kubo returned CID ${cid || '(none)'} but these bytes derive to ${expected} under the pinned import parameters; refusing to record it`)
  }
  const pinned = await rpc(s, secrets, 'pin check', `pin/ls?arg=${cid}&type=recursive`, undefined, 0, signal).catch(ignoreNotPinned)
  let keys: unknown
  try { keys = (JSON.parse(pinned) as { Keys?: unknown }).Keys } catch { /* Report a failed pin check below. */ }
  if (!keys || typeof keys !== 'object' || !Object.keys(keys).some((key) => sameCid(key, expected))) throw new IpfsError('pin check', `kubo added ${cid} but does not report it pinned; a gc would drop it`)
  return cid
}

/** Unpin `cid` (the wizard's probe cleanup). A CID that is not pinned is fine. */
export async function unpin(s: IpfsSettings, secrets: ProfileSecrets, cid: string): Promise<void> {
  if (!isCid(cid)) throw new IpfsError('unpin', 'not a CID')
  if (isPinataUpload(s.api)) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const ids = await pinataFiles(secrets, cid)
      if (ids.length > 0) {
        for (const id of ids) await pinata(secrets, 'delete', `${PINATA_API}/v3/files/public/${id}`, { method: 'DELETE' })
        return
      }
      if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    throw new IpfsError('unpin', `Pinata does not list ${cid}; delete it in Pinata's Files page`)
  }
  await rpc(s, secrets, 'unpin', `pin/rm?arg=${cid}`).catch(ignoreNotPinned)
}

async function pinata(secrets: ProfileSecrets, op: string, url: string, init: RequestInit = {}, uploadBytes = 0, signal?: AbortSignal): Promise<unknown> {
  const token = secrets.pinningToken
  if (!token) throw new IpfsError(op, 'Pinata needs a JWT')
  if (!isHeaderSafe(token)) throw new IpfsError(op, 'the Pinata JWT holds characters an HTTP header cannot carry; paste it again')
  let resp: Response
  let text: string
  try {
    const r = await timedFetch(url, { ...init, headers: { authorization: `Bearer ${token}` }, redirect: 'error', credentials: 'omit' }, { uploadBytes, signal })
    resp = r.resp
    text = await r.text()
  } catch (e) {
    const why = e instanceof TimeoutError ? e.message : 'unreachable'
    throw new IpfsError(op, `${op}: Pinata: ${why}`)
  }
  if (!resp.ok) {
    const hint = resp.status === 401 || resp.status === 403 ? ' — check the JWT and its permissions' : ''
    throw new IpfsError(op, `${op} failed: HTTP ${resp.status}${hint}`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new IpfsError(op, `${op}: Pinata did not answer with JSON`)
  }
}

function pinataData(v: unknown): Record<string, unknown> {
  const data = v && typeof v === 'object' ? (v as { data?: unknown }).data : undefined
  return data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
}

const PINATA_ID = /^[A-Za-z0-9-]{1,128}$/

/** The largest file sent as one multipart POST (Pinata takes up to 100 MB that way). */
const PINATA_SINGLE_POST_MAX = 64 * 1024 * 1024
/** Resumable upload chunk size (Pinata allows at most 50 MiB). */
const PINATA_TUS_CHUNK = 48 * 1024 * 1024
const PINATA_PROCESSING_MS = 600_000

/** Upload `bytes` as a public Pinata file. Its `v1` CIDs use kubo's `cid-version=1` parameters. */
async function pinataUpload(s: IpfsSettings, secrets: ProfileSecrets, bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  let cid: string
  let id = ''
  if (bytes.length <= PINATA_SINGLE_POST_MAX) {
    const form = new FormData()
    form.append('network', 'public')
    form.append('name', 'dash-forge pack')
    form.append('cid_version', 'v1')
    form.append('file', new Blob([plain(bytes)]), 'pack')
    const data = pinataData(await pinata(secrets, 'upload', `${s.api.replace(/\/+$/, '')}/v3/files`, { method: 'POST', body: form }, bytes.length, signal))
    cid = typeof data['cid'] === 'string' ? data['cid'] : ''
    id = typeof data['id'] === 'string' && data['is_duplicate'] !== true ? data['id'] : ''
  } else {
    cid = await pinataResumable(s, secrets, bytes, signal)
  }
  const expected = cidV1RawLeaves(bytes)
  if (!sameCid(cid, expected)) {
    if (PINATA_ID.test(id)) await pinata(secrets, 'delete', `${PINATA_API}/v3/files/public/${id}`, { method: 'DELETE' }).catch(() => undefined)
    throw new IpfsError('upload', `Pinata returned CID ${cid || '(none)'} but these bytes derive to ${expected}; refusing to record it${PINATA_ID.test(id) ? '' : ". Delete it in Pinata's Files page"}`)
  }
  return expected
}

/** A tus request to Pinata, answering the response (never its body). */
async function tus(secrets: ProfileSecrets, op: string, url: string, init: RequestInit, uploadBytes = 0, signal?: AbortSignal): Promise<Response> {
  const token = secrets.pinningToken
  if (!token || !isHeaderSafe(token)) throw new IpfsError(op, 'paste your Pinata JWT again')
  let resp: Response
  try {
    const r = await timedFetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}`, 'tus-resumable': '1.0.0' }, redirect: 'error', credentials: 'omit' }, { uploadBytes, signal })
    r.discard()
    resp = r.resp
  } catch (e) {
    const why = e instanceof TimeoutError ? e.message : 'unreachable'
    throw new IpfsError(op, `${op}: Pinata: ${why}`)
  }
  if (!resp.ok) {
    const hint = resp.status === 401 || resp.status === 403 ? ' — check the JWT and its permissions' : resp.status === 413 ? ' — larger than the Pinata plan allows' : ''
    throw new IpfsError(op, `${op} failed: HTTP ${resp.status}${hint}`)
  }
  return resp
}

/** The upload URL from a tus `Location`: the bearer token goes only to Pinata's own https hosts. */
export function pinataUploadUrl(api: string, location: string): string {
  const base = new URL(`${api.replace(/\/+$/, '')}/`)
  const url = new URL(location, base)
  const host = url.hostname.toLowerCase()
  const pinata = url.protocol === 'https:' && (host === 'pinata.cloud' || host.endsWith('.pinata.cloud'))
  if ((url.origin !== base.origin && !pinata) || url.username || url.password) throw new IpfsError('upload', 'Pinata returned an upload address outside Pinata; refusing to send the JWT there')
  return url.href
}

/** A resumable (tus 1.0) upload, which Pinata needs above 100 MB. */
async function pinataResumable(s: IpfsSettings, secrets: ProfileSecrets, bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  const b64 = (v: string): string => btoa(v)
  const created = await tus(secrets, 'upload start', `${s.api.replace(/\/+$/, '')}/v3/files`, {
    method: 'POST',
    headers: { 'upload-length': String(bytes.length), 'upload-metadata': `filename ${b64('dash-forge pack')},network ${b64('public')},cid_version ${b64('v1')}` },
  }, 0, signal)
  const location = created.headers.get('location')
  if (!location) throw new IpfsError('upload', 'Pinata started an upload without an address')
  const url = pinataUploadUrl(s.api, location)
  let cid: string | null = null
  for (let offset = 0; offset < bytes.length; offset += PINATA_TUS_CHUNK) {
    const chunk = bytes.subarray(offset, offset + PINATA_TUS_CHUNK)
    const r = await tus(secrets, 'upload', url, { method: 'PATCH', headers: { 'upload-offset': String(offset), 'content-type': 'application/offset+octet-stream' }, body: plain(chunk) }, chunk.length, signal)
    if (r.headers.get('upload-offset') !== String(offset + chunk.length)) throw new IpfsError('upload', 'Pinata acknowledged a different upload offset')
    cid = r.headers.get('upload-cid') ?? cid
  }
  if (cid) return cid
  const deadline = Date.now() + PINATA_PROCESSING_MS
  for (;;) {
    const r = await tus(secrets, 'upload status', url, { method: 'HEAD' }, 0, signal)
    const status = r.headers.get('upload-status')
    const ready = r.headers.get('upload-cid')
    if (ready && (status === null || status === 'ready')) return ready
    if (status === 'ready') throw new IpfsError('upload', 'Pinata finished the upload without reporting its CID')
    if (status === 'failed') throw new IpfsError('upload', 'Pinata could not store the upload')
    if (Date.now() >= deadline) throw new IpfsError('upload', `Pinata was still processing the upload after ${PINATA_PROCESSING_MS / 1000}s`)
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
}

/** The ids of this account's public Pinata files holding `cid`. */
async function pinataFiles(secrets: ProfileSecrets, cid: string): Promise<string[]> {
  const files = pinataData(await pinata(secrets, 'file lookup', `${PINATA_API}/v3/files/public?cid=${cid}&limit=100`))['files']
  if (!Array.isArray(files)) return []
  return files
    .filter((f): f is { id: string; cid: string } => !!f && typeof f === 'object' && typeof (f as { id?: unknown }).id === 'string' && typeof (f as { cid?: unknown }).cid === 'string')
    .filter((f) => sameCid(f.cid, cid) && PINATA_ID.test(f.id))
    .map((f) => f.id)
}

/** The node's announced multiaddrs, handed to a pinning service as `origins`. */
async function origins(s: IpfsSettings, secrets: ProfileSecrets): Promise<string[]> {
  try {
    const text = await rpc(s, secrets, 'id', 'id')
    const parsed: unknown = JSON.parse(text)
    const addrs = parsed && typeof parsed === 'object' ? (parsed as { Addresses?: unknown }).Addresses : undefined
    return Array.isArray(addrs) ? addrs.filter((a): a is string => typeof a === 'string').slice(0, 20) : []
  } catch {
    return []
  }
}

interface PinStatus {
  readonly requestid: string
  readonly status: string
}

async function psa(s: IpfsSettings, secrets: ProfileSecrets, op: string, path: string, init: RequestInit = {}): Promise<unknown> {
  if (!secrets.pinningToken) throw new IpfsError(op, 'the pinning service needs an access token')
  if (!isHeaderSafe(secrets.pinningToken)) throw new IpfsError(op, 'the pinning token holds characters an HTTP header cannot carry; paste it again')
  const url = `${s.pinningEndpoint.replace(/\/+$/, '')}${path}`
  let resp: Response
  let text: string
  try {
    const r = await timedFetch(url, {
      ...init,
      headers: { authorization: `Bearer ${secrets.pinningToken}`, 'content-type': 'application/json' },
      redirect: 'error',
      credentials: 'omit',
    })
    resp = r.resp
    text = await r.text()
  } catch (e) {
    const why = e instanceof TimeoutError ? e.message : 'unreachable, or it refused this origin (CORS)'
    throw new IpfsError(op, `${op}: the pinning service: ${why}`)
  }
  if (!resp.ok) {
    const hint = resp.status === 401 || resp.status === 403 ? ' — check the access token' : ''
    throw new IpfsError(op, `${op} failed: HTTP ${resp.status}${hint}`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new IpfsError(op, `${op}: the pinning service did not answer with JSON`)
  }
}

function pinStatus(v: unknown): PinStatus {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  const requestid = typeof o['requestid'] === 'string' ? o['requestid'] : ''
  const status = typeof o['status'] === 'string' ? o['status'] : ''
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestid)) throw new IpfsError('pin', 'the pinning service returned a malformed request id')
  return { requestid, status }
}

/** An authenticated no-op against the pinning service (`GET /pins?limit=1`). */
export async function pinningReachable(s: IpfsSettings, secrets: ProfileSecrets): Promise<void> {
  await psa(s, secrets, 'pinning service', '/pins?limit=1')
}

/**
 * Pin `cid` on the pinning service and wait for `pinned`. An existing request for the CID is
 * reused (a re-push pays nothing twice).
 */
export async function remotePin(s: IpfsSettings, secrets: ProfileSecrets, cid: string, name: string): Promise<void> {
  if (!isCid(cid)) throw new IpfsError('pin', 'not a CID')
  const found = await psa(s, secrets, 'pin lookup', `/pins?cid=${cid}&status=queued,pinning,pinned`)
  const results = found && typeof found === 'object' ? (found as { results?: unknown }).results : undefined
  const existing = Array.isArray(results) ? results.map(pinStatus) : []
  if (existing.some((p) => p.status === 'pinned')) return
  let pin = existing.find((p) => p.status === 'queued' || p.status === 'pinning')
  if (!pin) {
    pin = pinStatus(await psa(s, secrets, 'pin', '/pins', { method: 'POST', body: JSON.stringify({ cid, name, origins: await origins(s, secrets) }) }))
  }
  const deadline = Date.now() + PIN_TIMEOUT_MS
  for (;;) {
    if (pin.status === 'pinned') return
    if (pin.status === 'failed') throw new IpfsError('pin', `the pinning service reports request ${pin.requestid} failed`)
    if (Date.now() >= deadline) {
      throw new IpfsError('pin', `the pin is still ${pin.status} after ${PIN_TIMEOUT_MS / 1000}s; the service may not be able to reach your kubo node`)
    }
    await new Promise((r) => setTimeout(r, PIN_POLL_MS))
    pin = pinStatus(await psa(s, secrets, 'pin status', `/pins/${pin.requestid}`))
  }
}

/** The gateway URL of `cid` on `gateway`. */
export function gatewayUrl(gateway: string, cid: string): string {
  return `${gateway.replace(/\/+$/, '')}/ipfs/${cid}`
}
