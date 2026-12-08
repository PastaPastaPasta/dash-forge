/**
 * Parity with forge-core `storage/publish.rs`: both run every case of
 * `forge-contracts/fixtures/public-urls.json`, so the web's rules for what a manifest may
 * record and the CLI's cannot drift.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import { isPrivateHost, isPublicHttpsUrl, isTemporaryHost } from './net'

interface UrlCase {
  readonly url: string
  readonly public: boolean
  readonly private: boolean | null
  readonly problem: string | null
}

const FIXTURE = resolve(process.cwd(), '..', 'forge-contracts', 'fixtures', 'public-urls.json')
const CASES = (JSON.parse(readFileSync(FIXTURE, 'utf8')) as { urls: UrlCase[] }).urls

// `forge-contracts/fixtures/public-urls.json` still lists deprecated IPv6 site-local (`fec0::/10`)
// as public; `lib/net.ts` matches `forge-core::storage::egress` in refusing `fec0::/10`.
const TIGHTER_THAN_FIXTURE = new Set(['https://[fec0::1]'])

describe('public URL vectors (shared with forge-core)', () => {
  it('has the cases', () => {
    expect(CASES.length).toBeGreaterThanOrEqual(40)
  })

  it.each(CASES)('$url', (c) => {
    if (TIGHTER_THAN_FIXTURE.has(c.url)) {
      expect(isPublicHttpsUrl(c.url)).toBe(false)
      expect(isPrivateHost(new URL(c.url).hostname)).toBe(true)
      return
    }
    expect(isPublicHttpsUrl(c.url)).toBe(c.public)
    if (c.private !== null) expect(isPrivateHost(new URL(c.url).hostname)).toBe(c.private)
    if (c.public) expect(isTemporaryHost(new URL(c.url).hostname)).toBe(c.problem === 'temporary-tunnel')
  })
})

describe('isPrivateHost parity with forge-core egress.rs', () => {
  it.each([
    // IPv4-compatible IPv6 (::/96) and uncompressed forms
    '::',
    '::1',
    '0:0:0:0:0:0:0:1',
    '::7f00:1',
    '0:0:0:0:0:0:7f00:1',
    '::127.0.0.1',
    '::10.0.0.1',
    // IPv4-mapped IPv6 (::ffff:0:0/96)
    '::ffff:127.0.0.1',
    '0:0:0:0:0:ffff:7f00:1',
    '::ffff:8.8.8.8',
    // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
    '64:ff9b::a9fe:a9fe',
    '64:ff9b::7f00:1',
    '64:ff9b::127.0.0.1',
    '64:ff9b::808:808',
    '64:ff9b:1::808:808',
    // 6to4 (2002::/16)
    '2002:c0a8:0101::1',
    '2002:7f00:0001::1',
    '2002:0808:0808::1',
    // Teredo (2001::/32) and IPv6 documentation (2001:db8::/32)
    '2001:0:4136:e378::1',
    '2001::1',
    '2001:db8::1',
    // Site-local (fec0::/10), multicast (ff00::/8), zone-scoped
    'fec0::1',
    'feff::1',
    'ff00::1',
    'ff02::1',
    'fe80::1%eth0',
    // IPv4 multicast, broadcast, reserved, benchmarking, documentation
    '192.0.0.1',
    '192.0.0.8',
    '192.0.2.1',
    '198.18.0.1',
    '198.19.255.254',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '239.255.255.255',
    '240.0.0.1',
    '255.255.255.255',
  ])('blocks non-public host %s', (host) => {
    expect(isPrivateHost(host)).toBe(true)
    expect(isPrivateHost(`[${host}]`)).toBe(true)
  })

  it.each([
    '1.1.1.1',
    '8.8.8.8',
    '192.0.1.1',
    '198.17.255.255',
    '198.20.0.1',
    '223.255.255.255',
    '2001:4860:4860::8888',
    '2606:4700:4700::1111',
    '2003::1',
    'files.example.org',
  ])('allows public host %s', (host) => {
    expect(isPrivateHost(host)).toBe(false)
  })
})
