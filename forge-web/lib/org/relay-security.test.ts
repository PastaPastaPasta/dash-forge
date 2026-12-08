import { afterEach, describe, expect, it, vi } from 'vitest'

import { parseInvite } from './invite'
import { pullRoom } from './relay'
import { rosterFromDoc } from './roster'
import { connectedOrgs } from './store'

describe('org relay SSRF & fetch hardening', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('parseInvite refuses private, loopback, special IPv6, and credentialed https relays', () => {
    const room = 't_000102030405060708090a0b0c0d0e0f'
    for (const bad of [
      `https://127.0.0.1/#room=${room}`,
      `https://localhost:8443/#room=${room}`,
      `https://10.0.0.5/#room=${room}`,
      `https://192.168.1.1/#room=${room}`,
      `https://169.254.169.254/#room=${room}`,
      `https://[::1]/#room=${room}`,
      `https://[::7f00:1]/#room=${room}`,
      `https://[64:ff9b::a9fe:a9fe]/#room=${room}`,
      `https://nas.local/#room=${room}`,
      `https://user:pass@multisig.dashhq.org/#room=${room}`,
      `http://multisig.dashhq.org/#room=${room}`,
    ]) {
      expect(parseInvite(bad), bad).toBeNull()
    }
    expect(parseInvite(`https://multisig.dashhq.org/#room=${room}`)?.relay).toBe('https://multisig.dashhq.org')
  })

  it('rosterFromDoc drops non-public relay URLs while still parsing the roster', () => {
    const base = {
      room: 't_000102030405060708090a0b0c0d0e0f',
      cid: new Uint8Array(32).fill(1),
      keyId: 2,
      groupKey: new Uint8Array(48).fill(2),
      threshold: 2,
      members: new Uint8Array(64).map((_, i) => (i < 32 ? 3 : 4)),
      pubShares: new Uint8Array(96).fill(5),
    }
    expect(rosterFromDoc('Org1', { ...base, relay: 'https://127.0.0.1:9000' })?.relay).toBeNull()
    expect(rosterFromDoc('Org1', { ...base, relay: 'https://169.254.169.254' })?.relay).toBeNull()
    expect(rosterFromDoc('Org1', { ...base, relay: 'http://multisig.dashhq.org' })?.relay).toBeNull()
    expect(rosterFromDoc('Org1', { ...base, relay: 'https://multisig.dashhq.org' })?.relay).toBe('https://multisig.dashhq.org')
  })

  it('store drops persisted org records with private or non-https relay URLs', () => {
    const network = 'test-relay-ssrf'
    const map = new Map<string, string>()
    map.set(
      `forge:orgs:${network}`,
      JSON.stringify([
        { network, orgId: 'Bad1', room: 'r1', relay: 'https://127.0.0.1:8080', authPub: 'aa', label: 'Bad', threshold: 2, members: [] },
        { network, orgId: 'Bad2', room: 'r2', relay: 'https://[::7f00:1]', authPub: 'bb', label: 'Bad2', threshold: 2, members: [] },
        { network, orgId: 'Good1', room: 'r3', relay: 'https://multisig.dashhq.org', authPub: 'cc', label: 'Good', threshold: 2, members: [] },
      ]),
    )
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    })
    const loaded = connectedOrgs(network)
    expect(loaded.map((o) => o.orgId)).toEqual(['Good1'])
  })

  it('pullRoom rejects non-public relays before fetching and hardens fetch options', async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ messages: [], next: 0, more: false }), { status: 200 }))
    vi.stubGlobal('fetch', fetchSpy)
    await expect(pullRoom('https://127.0.0.1:8080', 'room1')).rejects.toThrow(/public https/)
    await expect(pullRoom('http://multisig.dashhq.org', 'room1')).rejects.toThrow(/public https/)
    expect(fetchSpy).not.toHaveBeenCalled()

    await pullRoom('https://multisig.dashhq.org', 'room1')
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect((fetchSpy.mock.calls[0] as unknown as [string, RequestInit])[1]).toMatchObject({
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
    })
  })

  it('pullRoom rejects query/fragment URLs, oversized pages, and message floods', async () => {
    await expect(pullRoom('https://multisig.dashhq.org?x=1', 'room1')).rejects.toThrow(/query or fragment/)
    await expect(pullRoom('https://multisig.dashhq.org#frag', 'room1')).rejects.toThrow(/query or fragment/)

    const bigBody = JSON.stringify({ messages: [{ envelope: 'a'.repeat(1024) }], next: 1, more: false })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(bigBody, { status: 200 })))
    await expect(pullRoom('https://multisig.dashhq.org', 'room1', undefined, { maxPageBytes: 256 })).rejects.toThrow(/larger than 256 bytes/)

    const manyBody = JSON.stringify({ messages: [{ envelope: 1 }, { envelope: 2 }, { envelope: 3 }], next: 3, more: false })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(manyBody, { status: 200 })))
    await expect(pullRoom('https://multisig.dashhq.org', 'room1', undefined, { maxMessages: 2 })).rejects.toThrow(/more than 2 messages/)
  })
})
