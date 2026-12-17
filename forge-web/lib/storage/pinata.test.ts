import { afterEach, describe, expect, it, vi } from 'vitest'

import { profileFromValues } from '@/components/storage/profile-form'
import { mirrorStorageOf } from '../mirror/wizard'
import { cidV1RawLeaves } from './cid'
import { PINATA_PSA_ENDPOINT, PINATA_UPLOAD_API, addVerified, kuboVersion, pinataUploadUrl, unpin, type IpfsSettings } from './ipfs'
import { probeRows } from './probe'
import { profilePublicSchema, profileProblem, tileOf, type StorageProfile } from './profiles'

const JWT = 'eyJ.test.jwt'
const PINATA: StorageProfile = {
  name: 'pinata',
  settings: { kind: 'ipfs-pinning-service', provider: 'pinning', api: PINATA_UPLOAD_API, gateway: '', publicGateway: '', pinningEndpoint: PINATA_PSA_ENDPOINT },
  secrets: { pinningToken: JWT },
}
const settings = PINATA.settings as IpfsSettings

const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } })

describe('a Pinata profile', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('is a pinning-service profile older builds already parse, shown as the Pinata tile', () => {
    expect(profilePublicSchema.safeParse(PINATA.settings).success).toBe(true)
    expect(profileProblem(PINATA)).toBeNull()
    expect(tileOf(PINATA)).toBe('pinata')
    expect(tileOf({ ...PINATA, settings: { ...settings, api: 'http://127.0.0.1:5001' } })).toBe('pinning')
    expect(profileProblem({ ...PINATA, secrets: {} })).toBe('paste your Pinata JWT')
  })

  it('comes from the form with only a name and the JWT', () => {
    const p = profileFromValues('pinata', { name: 'pinata', api: PINATA_UPLOAD_API, gateway: '', publicGateway: '', pinningEndpoint: PINATA_PSA_ENDPOINT, pinningToken: JWT })
    expect(p).toEqual(PINATA)
  })

  it('uploads a public v1 file and accepts only the locally derived CID', async () => {
    const bytes = new TextEncoder().encode('PACK pinata')
    const cid = cidV1RawLeaves(bytes)
    const fetchMock = vi.fn(async (_u: RequestInfo | URL, _i?: RequestInit) => json({ data: { id: 'f-1', cid } }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(addVerified(settings, PINATA.secrets, bytes)).resolves.toBe(cid)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe(`${PINATA_UPLOAD_API}/v3/files`)
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${JWT}`)
    const form = init?.body as FormData
    expect(form.get('network')).toBe('public')
    expect(form.get('cid_version')).toBe('v1')
  })

  it('deletes and refuses an upload whose CID differs', async () => {
    const bytes = new TextEncoder().encode('PACK pinata')
    const fetchMock = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => (init?.method === 'DELETE' ? json({ data: 'OK' }) : json({ data: { id: 'f-2', cid: cidV1RawLeaves(new Uint8Array([1])) } })))
    vi.stubGlobal('fetch', fetchMock)
    const err = await addVerified(settings, PINATA.secrets, bytes).catch((e: unknown) => e as Error)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('refusing to record it')
    expect((err as Error).message).not.toContain(JWT)
    expect(String(fetchMock.mock.calls[1]![0])).toBe('https://api.pinata.cloud/v3/files/public/f-2')
  })

  it('checks the key and deletes only matching probe files', async () => {
    const cid = cidV1RawLeaves(new TextEncoder().encode('probe'))
    const fetchMock = vi.fn(async (u: RequestInfo | URL) =>
      String(u).includes('/v3/files/public?') ? json({ data: { files: [{ id: 'a1', cid }, { id: 'b2', cid: cidV1RawLeaves(new Uint8Array([2])) }] } }) : json({ message: 'ok' }),
    )
    vi.stubGlobal('fetch', fetchMock)
    await expect(kuboVersion(settings, PINATA.secrets)).resolves.toBe('Pinata')
    await unpin(settings, PINATA.secrets, cid)
    const urls = fetchMock.mock.calls.map(([u]) => String(u))
    expect(urls).toEqual(['https://api.pinata.cloud/v3/files/public?limit=1', `https://api.pinata.cloud/v3/files/public?cid=${cid}&limit=100`, 'https://api.pinata.cloud/v3/files/public/a1'])
  })

  it('tests only what applies to Pinata', () => {
    expect(probeRows(PINATA).map((r) => r.id)).toEqual(['api', 'add', 'unpin'])
  })

  it('mirrors from GitHub Actions with the JWT as its one secret', () => {
    const m = mirrorStorageOf(PINATA)
    expect(m).toEqual({ ok: true, kind: 'ipfs', inputs: [['storage-kind', 'ipfs-pinata']], secrets: [{ name: 'PINATA_JWT', what: 'the Pinata JWT of pinata' }] })
  })

  it('sends a file over 64 MiB resumably, in chunks, to Pinata only', async () => {
    const bytes = new Uint8Array(64 * 1024 * 1024 + 5)
    const cid = cidV1RawLeaves(bytes)
    const calls: { method: string; url: string; offset: string | null }[] = []
    vi.stubGlobal('fetch', vi.fn(async (u: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers)
      calls.push({ method: init?.method ?? 'GET', url: String(u), offset: h.get('upload-offset') })
      if (init?.method === 'POST') return new Response(null, { status: 201, headers: { location: '/v3/files/up-1' } })
      const body = init?.body as Uint8Array
      const end = Number(h.get('upload-offset')) + body.length
      return new Response(null, { status: 204, headers: { 'upload-offset': String(end), ...(end === bytes.length ? { 'upload-cid': cid } : {}) } })
    }))
    await expect(addVerified(settings, PINATA.secrets, bytes)).resolves.toBe(cid)
    expect(calls.map((c) => [c.method, c.offset])).toEqual([['POST', null], ['PATCH', '0'], ['PATCH', String(48 * 1024 * 1024)]])
    expect(calls[1]!.url).toBe(`${PINATA_UPLOAD_API}/v3/files/up-1`)
  })

  it('never sends the JWT to an upload address outside Pinata', () => {
    expect(pinataUploadUrl(PINATA_UPLOAD_API, '/v3/files/a')).toBe(`${PINATA_UPLOAD_API}/v3/files/a`)
    expect(() => pinataUploadUrl(PINATA_UPLOAD_API, 'https://evil.example/x')).toThrow('outside Pinata')
    expect(() => pinataUploadUrl(PINATA_UPLOAD_API, 'https://pinata.cloud.evil.example/x')).toThrow('outside Pinata')
  })

  it('never deletes a file Pinata reports as a duplicate', async () => {
    const bytes = new TextEncoder().encode('PACK pinata')
    const fetchMock = vi.fn(async () => json({ data: { id: 'old-1', cid: cidV1RawLeaves(new Uint8Array([1])), is_duplicate: true } }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(addVerified(settings, PINATA.secrets, bytes)).rejects.toThrow("Delete it in Pinata's Files page")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retries the probe lookup, then says Pinata does not list it', async () => {
    vi.useFakeTimers()
    try {
      const cid = cidV1RawLeaves(new TextEncoder().encode('probe'))
      const fetchMock = vi.fn(async () => json({ data: { files: [] } }))
      vi.stubGlobal('fetch', fetchMock)
      const done = unpin(settings, PINATA.secrets, cid).catch((e: unknown) => e as Error)
      await vi.runAllTimersAsync()
      expect((await done)?.message).toContain('Pinata does not list')
      expect(fetchMock).toHaveBeenCalledTimes(5)
    } finally {
      vi.useRealTimers()
    }
  })
})
