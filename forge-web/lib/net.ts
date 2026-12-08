/**
 * Which URLs may be recorded on chain, and which a reader may fetch.
 *
 * Anything a `packManifest` records is read by every visitor's browser, so it must be a public
 * https URL: never plain http, never this machine or a private network. Otherwise one owner's
 * manifest could make every reader's browser send requests to its own local services (blind
 * GET-CSRF, port probing), and a copy only its uploader can reach would count as "stored".
 * Loopback http is fine only for what the user's own browser talks to directly while setting
 * up storage (a local kubo API, a local MinIO endpoint), never for what gets published.
 */

function parseIpv4(h: string): readonly [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (m === null) return null
  const a = Number(m[1])
  const b = Number(m[2])
  const c = Number(m[3])
  const d = Number(m[4])
  if (a > 255 || b > 255 || c > 255 || d > 255) return null
  return [a, b, c, d]
}

function isPrivateIpv4(a: number, b: number, c: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  )
}

function parseIpv6(raw: string): number[] | null {
  if (raw.includes('%')) return null
  let addr = raw
  const lastColon = addr.lastIndexOf(':')
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4(addr.slice(lastColon + 1))
    if (v4 === null) return null
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = addr.split('::')
  if (halves.length > 2) return null
  const parsePart = (part: string): number[] | null => {
    if (part === '') return []
    const groups = part.split(':')
    const out: number[] = []
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null
      out.push(Number.parseInt(g, 16))
    }
    return out
  }
  const left = parsePart(halves[0]!)
  if (left === null) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const right = parsePart(halves[1]!)
  if (right === null) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

function isPrivateIpv6(s: readonly number[]): boolean {
  const s0 = s[0]!
  const s1 = s[1]!
  const s2 = s[2]!
  const s3 = s[3]!
  const s4 = s[4]!
  const s5 = s[5]!
  // IPv4-compatible (::/96, includes :: and ::1) and IPv4-mapped (::ffff:0:0/96)
  if (s0 === 0 && s1 === 0 && s2 === 0 && s3 === 0 && s4 === 0 && (s5 === 0 || s5 === 0xffff)) return true
  // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
  if (s0 === 0x0064 && s1 === 0xff9b && ((s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0) || s2 === 1)) return true
  // 6to4 (2002::/16)
  if (s0 === 0x2002) return true
  // Teredo (2001::/32) and documentation (2001:db8::/32)
  if (s0 === 0x2001 && (s1 === 0 || s1 === 0x0db8)) return true
  // Unique-local (fc00::/7), link-local (fe80::/10), site-local (fec0::/10), multicast (ff00::/8)
  return (s0 & 0xfe00) === 0xfc00 || (s0 & 0xffc0) === 0xfe80 || (s0 & 0xffc0) === 0xfec0 || (s0 & 0xff00) === 0xff00
}

/**
 * Whether `hostname` names this machine or a private / link-local / special-use network.
 *
 * Literal addresses and reserved names only: a page cannot resolve DNS, so a public name that
 * resolves to a private address (`127.0.0.1.nip.io`, DNS rebinding) passes. IPv4-mapped,
 * IPv4-compatible, NAT64, and 6to4 IPv6 literals are blocked unconditionally (stricter than
 * `forge-core/src/storage/egress.rs`, which inspects embedded IPv4 addresses).
 */
export function isPrivateHost(hostname: string): boolean {
  // A fully qualified name (`nas.local.`) is the same host: drop trailing dots.
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (h === '' || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true
  const v4 = parseIpv4(h)
  if (v4 !== null) return isPrivateIpv4(v4[0], v4[1], v4[2])
  if (h.includes(':')) {
    const v6 = parseIpv6(h)
    return v6 === null ? true : isPrivateIpv6(v6)
  }
  return false
}

/**
 * Whether `hostname` is a name that stops working when a process restarts or a machine is
 * renamed: a Cloudflare quick tunnel (`*.trycloudflare.com`) or Tailscale Funnel (`*.ts.net`).
 * Public, so readers may fetch it, but a poor address to record on chain forever: the storage
 * test says so. forge-core `storage/publish.rs` refuses to push to one without an override.
 */
export function isTemporaryHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, '')
  return h.endsWith('.trycloudflare.com') || h.endsWith('.ts.net')
}

/** Whether `url` is a public https URL (what readers may fetch and a manifest may record). */
export function isPublicHttpsUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && !isPrivateHost(u.hostname) && u.username === '' && u.password === ''
  } catch {
    return false
  }
}

/**
 * Whether a manifest may record `uri`: a public https URL, or a non-HTTP locator browsers do
 * not fetch directly (`ipfs://`, `s3://`, `platform://`).
 */
export function isRecordableUri(uri: string): boolean {
  if (/^(ipfs|s3|platform):\/\//i.test(uri)) return true
  return isPublicHttpsUrl(uri)
}
