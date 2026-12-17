import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as secp from '@noble/secp256k1'
import { bytesToHex } from '@noble/hashes/utils.js'

import { encodeWif } from '../auth/wif'
import { base64ToBytes, bytesToBase64 } from '../sdk/query'
import { KEY_TYPE_ECDSA_HASH160, buildRequest, call, fetchInfo, normalizeUrl, requestDigest, signEnvelope, signRequest, vapidKeyBytes } from './client'

// The shared vector (`docs/design/service-auth.md`; the service's `auth::tests::the_shared_test_vector`):
// RFC 6979 makes the signature deterministic, so both sides must produce these exact bytes.
const REQUEST =
  '{"v":1,"service":"notify.example.org","action":"account.get","identity":"FrNpRnZQPP5gLFAjD7Foz4tZaML5DJ88CqaCvAkYNYjU","key":2,"nonce":"AAAAAAAAAAAAAAAAAAAAAA","time":1791130000,"payload":{}}'
const DIGEST = 'cd567e6ae5db8dd515af7665c245c9c93af9239ae54698f55ff539d20768a8c6'
const SIGNATURE = 'i906pPEDYL304mGyHNxTsDavUvq0N+W0mVDHZ6lqigdj3AonKOZ9qCYIyvQ9xkvowx8LYouvBs69t/2iiX0HKw=='

describe('notify signed requests', () => {
  it('builds the request text in the documented field order', () => {
    expect(
      buildRequest({
        service: 'notify.example.org',
        action: 'account.get',
        identity: 'FrNpRnZQPP5gLFAjD7Foz4tZaML5DJ88CqaCvAkYNYjU',
        key: 2,
        nonce: 'AAAAAAAAAAAAAAAAAAAAAA',
        time: 1791130000,
        payload: {},
      }),
    ).toBe(REQUEST)
  })

  it('matches the service on the shared vector', () => {
    expect(bytesToHex(requestDigest(REQUEST))).toBe(DIGEST)
    expect(signRequest(REQUEST, new Uint8Array(32).fill(0x11))).toBe(SIGNATURE)
  })
})

describe('notify envelopes', () => {
  const secret = new Uint8Array(32).fill(0x11)
  const wif = encodeWif(secret, 'testnet')

  it('sends only request and signature for a key whose data is its public key', () => {
    for (const keyType of [undefined, 0]) {
      const env = signEnvelope(REQUEST, { wif, keyType })
      expect(env).toEqual({ request: REQUEST, signature: SIGNATURE })
      expect(Object.keys(JSON.parse(JSON.stringify(env)))).toEqual(['request', 'signature'])
    }
  })

  it('adds the compressed public key for an ECDSA_HASH160 key, and it verifies the signature', () => {
    const env = signEnvelope(REQUEST, { wif, keyType: KEY_TYPE_ECDSA_HASH160 })
    const pub = secp.getPublicKey(secret, true)
    expect(env).toEqual({ request: REQUEST, signature: SIGNATURE, public_key: bytesToBase64(pub) })
    expect(secp.verify(base64ToBytes(env.signature), requestDigest(REQUEST), base64ToBytes(env.public_key!), { prehash: false, format: 'compact' })).toBe(true)
  })
})

describe('notify config', () => {
  it('takes https, or http on loopback only, and drops a trailing slash', () => {
    expect(normalizeUrl(undefined)).toBeNull()
    expect(normalizeUrl('  ')).toBeNull()
    expect(normalizeUrl('https://notify.example.org/')).toBe('https://notify.example.org')
    expect(normalizeUrl('https://example.org/notify//')).toBe('https://example.org/notify')
    expect(normalizeUrl('http://127.0.0.1:18200')).toBe('http://127.0.0.1:18200')
    expect(normalizeUrl('http://notify.example.org')).toBeNull()
    expect(normalizeUrl('javascript:alert(1)')).toBeNull()
  })

  it('decodes a base64url VAPID key', () => {
    expect(Array.from(vapidKeyBytes('BAEC_-8'))).toEqual([4, 1, 2, 255, 239])
  })
})

describe('notify client fetch hardening', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('sends credentials: omit, referrerPolicy: no-referrer, and redirect: error on info and request calls', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    await fetchInfo('https://notify.example.org')
    const wif = encodeWif(new Uint8Array(32).fill(0x11), 'testnet')
    await call('https://notify.example.org', { operator: 'notify.example.org' }, { identityId: 'FrNpRnZQPP5gLFAjD7Foz4tZaML5DJ88CqaCvAkYNYjU', keyId: 2, wif }, 'account.get')
    expect(calls).toHaveLength(2)
    for (const c of calls) {
      expect(c.init).toMatchObject({
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
      })
    }
  })
})

describe('notify-sw.js open-redirect protection', () => {
  const SW_SRC = readFileSync(resolve(process.cwd(), 'public', 'notify-sw.js'), 'utf8')

  function bootSw(scope: string) {
    const listeners = new Map<string, (e: unknown) => void>()
    const shown: { title: string; opts: { data: { url: string } } }[] = []
    const opened: string[] = []
    const scopeUrl = new URL(scope)
    const fakeSelf = {
      location: { origin: scopeUrl.origin },
      skipWaiting: () => undefined,
      clients: {
        claim: () => Promise.resolve(),
        openWindow: (url: string) => {
          opened.push(url)
          return Promise.resolve(null)
        },
      },
      registration: {
        scope,
        showNotification: (title: string, opts: { data: { url: string } }) => {
          shown.push({ title, opts })
          return Promise.resolve()
        },
      },
      addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn),
    }
    new Function('self', SW_SRC)(fakeSelf)
    const push = (url: unknown): string => {
      shown.length = 0
      listeners.get('push')?.({ data: { json: () => ({ title: 'Hi', url }) }, waitUntil: () => undefined })
      return shown[0]!.opts.data.url
    }
    const click = (url: unknown): string => {
      opened.length = 0
      listeners.get('notificationclick')?.({
        notification: { close: () => undefined, data: { url } },
        waitUntil: () => undefined,
      })
      return opened[0]!
    }
    return { push, click }
  }

  it('allows same-origin URLs inside the registration scope and falls back to scope otherwise', () => {
    const scope = 'https://forge.example.org/dash-forge/'
    const sw = bootSw(scope)
    expect(sw.push('notifications/')).toBe('https://forge.example.org/dash-forge/notifications/')
    expect(sw.push('/dash-forge/repo/?owner=a&name=b')).toBe('https://forge.example.org/dash-forge/repo/?owner=a&name=b')
    expect(sw.push('https://forge.example.org/dash-forge/')).toBe(scope)
    // Out-of-origin, out-of-scope, protocol-relative, traversal, non-http(s), credentials, non-string: all rejected.
    for (const bad of [
      'https://evil.example/dash-forge/',
      'http://forge.example.org/dash-forge/',
      '//evil.example/dash-forge/',
      '/other-app/',
      '/dash-forge-evil/',
      '/dash-forge/../other',
      '../escape',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://user:pass@forge.example.org/dash-forge/',
      undefined,
      null,
      123,
    ]) {
      expect(sw.push(bad), String(bad)).toBe(scope)
    }
  })

  it('also sanitizes notificationclick URLs before openWindow', () => {
    const scope = 'https://forge.example.org/'
    const sw = bootSw(scope)
    expect(sw.click('https://evil.example/phish')).toBe(scope)
    expect(sw.click('/notifications/')).toBe('https://forge.example.org/notifications/')
  })
})
