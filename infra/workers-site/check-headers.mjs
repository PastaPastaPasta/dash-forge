#!/usr/bin/env node
/**
 * Read-only verification of HTTP security headers and safe HTML fallback caching for Dash Forge
 * Workers origins (docs/hosting.md §7 & §9, docs/launch/workers-cutover.md).
 *
 * Reads the expected headers from security-headers-rule.json, fetches the target URL (by default
 * `/`, an SPA fallback path `/nope/x/y/z`, and a missing chunk path
 * `/_next/static/chunks/missing-0000.js`), checks all six security headers, and confirms that HTML
 * and fallback routes never serve `Cache-Control: immutable` or a `max-age` over 600 s.
 *
 *   node infra/workers-site/check-headers.mjs <url> [--path <p> ...] [--rule <file>] [--timeout <ms>] [--json]
 *
 * Exits 0 when every checked route passes, 1 when any check fails, and 2 on invalid arguments.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_RULE_PATH = fileURLToPath(new URL('./security-headers-rule.json', import.meta.url))
export const DEFAULT_PATHS = ['/', '/nope/x/y/z', '/_next/static/chunks/missing-0000.js']
export const MAX_HTML_CACHE_SECONDS = 600
export const REQUIRED_HEADER_NAMES = [
  'Strict-Transport-Security',
  'Content-Security-Policy',
  'X-Frame-Options',
  'X-Content-Type-Options',
  'Referrer-Policy',
  'Permissions-Policy',
]

const REQUEST_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (check-headers.mjs)',
  Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
}

/** Validate a Cloudflare `http_response_headers_transform` rule object and extract expected headers. */
export function validateRule(rule) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
    throw new Error('security-headers rule must be a JSON object')
  }
  if (rule.action !== 'rewrite') {
    throw new Error(`security-headers rule action must be "rewrite" (got: ${JSON.stringify(rule.action)})`)
  }
  if (rule.enabled !== true) {
    throw new Error(`security-headers rule enabled must be true (got: ${JSON.stringify(rule.enabled)})`)
  }
  if (typeof rule.expression !== 'string' || rule.expression.trim() === '') {
    throw new Error('security-headers rule must include a non-empty expression')
  }
  const headers = rule.action_parameters?.headers
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new Error('security-headers rule must define action_parameters.headers')
  }

  /** @type {Array<[string, string]>} */
  const expectedHeaders = []
  const seenLower = new Set()

  for (const [name, spec] of Object.entries(headers)) {
    const lower = name.toLowerCase()
    if (lower === 'cache-control') {
      throw new Error('security-headers rule must not set or override Cache-Control')
    }
    if (seenLower.has(lower)) {
      throw new Error(`security-headers rule has duplicate header ${name}`)
    }
    seenLower.add(lower)
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new Error(`header ${name} must be an object`)
    }
    if (spec.operation !== 'set') {
      throw new Error(`header ${name} must use operation "set" (got: ${JSON.stringify(spec.operation)})`)
    }
    if (typeof spec.value !== 'string' || spec.value.trim() === '') {
      throw new Error(`header ${name} must define a non-empty static string value`)
    }
    expectedHeaders.push([name, spec.value.trim()])
  }

  for (const required of REQUIRED_HEADER_NAMES) {
    if (!seenLower.has(required.toLowerCase())) {
      throw new Error(`security-headers rule is missing required header ${required}`)
    }
  }

  return { rule, expectedHeaders }
}

/** Load and validate a declarative rule JSON file from disk. */
export function loadRule(rulePath = DEFAULT_RULE_PATH) {
  const raw = readFileSync(rulePath, 'utf8')
  const parsed = JSON.parse(raw)
  return validateRule(parsed)
}

/** Case-insensitive lookup across Fetch Headers, Map, or plain objects. */
export function getHeader(headers, name) {
  if (!headers) return null
  if (typeof headers.get === 'function') {
    const direct = headers.get(name)
    if (direct !== undefined && direct !== null) return String(direct)
    if (headers instanceof Map) {
      const target = name.toLowerCase()
      for (const [k, v] of headers.entries()) {
        if (String(k).toLowerCase() === target && v !== undefined && v !== null) return String(v)
      }
    }
    return null
  }
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && v !== undefined && v !== null) {
      return Array.isArray(v) ? v.join(', ') : String(v)
    }
  }
  return null
}

/** Parse Cache-Control directives needed for safety verification. */
export function parseCacheControl(headerValue) {
  const raw = typeof headerValue === 'string' ? headerValue.trim() : ''
  const directives = new Map()
  let maxAge = null
  let immutable = false

  if (raw !== '') {
    for (const part of raw.split(',')) {
      const token = part.trim()
      if (!token) continue
      const eq = token.indexOf('=')
      const key = (eq === -1 ? token : token.slice(0, eq)).trim().toLowerCase()
      const val = eq === -1 ? true : token.slice(eq + 1).trim().replace(/^"|"$/g, '')
      if (!key) continue
      directives.set(key, val)
      if (key === 'immutable') immutable = true
      if (key === 'max-age' && typeof val === 'string' && /^\d+$/.test(val)) {
        maxAge = Number.parseInt(val, 10)
      }
    }
  }

  return { raw, immutable, maxAge, directives }
}

export function hasImmutableCacheControl(headerValue) {
  return parseCacheControl(headerValue).immutable
}

export function isHtmlContentType(contentType) {
  return (contentType ?? '').split(';')[0].trim().toLowerCase() === 'text/html'
}

/** Validate a single HTTP response against expected security headers and safe HTML caching rules. */
export function checkResponseHeaders({
  status,
  headers,
  expectedHeaders,
  path = '/',
  isFallback = false,
  maxHtmlCacheSeconds = MAX_HTML_CACHE_SECONDS,
}) {
  const errors = []
  const contentType = getHeader(headers, 'content-type') ?? ''
  const cacheControl = getHeader(headers, 'cache-control') ?? ''

  if (typeof status !== 'number' || status <= 0) {
    errors.push(`request failed (status: ${String(status)})`)
  } else if (isFallback) {
    if (status !== 200 && status !== 404) {
      errors.push(`unexpected HTTP status ${status} on fallback route (expected 200 or 404)`)
    }
  } else if (status !== 200) {
    errors.push(`unexpected HTTP status ${status} (expected 200)`)
  }

  for (const [name, expected] of expectedHeaders) {
    const actual = getHeader(headers, name)
    if (actual === null || actual.trim() === '') {
      errors.push(`missing required header ${name} (expected: "${expected}")`)
    } else if (actual.trim() !== expected) {
      errors.push(`header ${name} mismatch: expected "${expected}", got "${actual.trim()}"`)
    }
  }

  if (path === '/' || isFallback || isHtmlContentType(contentType)) {
    const parsedCc = parseCacheControl(cacheControl)
    if (parsedCc.immutable) {
      errors.push(`Cache-Control must not include immutable on HTML/fallback route (got: "${cacheControl}")`)
    }
    if (maxHtmlCacheSeconds !== null && parsedCc.maxAge !== null && parsedCc.maxAge > maxHtmlCacheSeconds) {
      errors.push(
        `Cache-Control max-age=${parsedCc.maxAge} exceeds ${maxHtmlCacheSeconds}s on HTML/fallback route (got: "${cacheControl}")`,
      )
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    contentType,
    cacheControl,
  }
}

/** Resolve target URL and the list of routes to probe. */
export function resolveTargets(targetUrl, explicitPaths = []) {
  let parsed
  try {
    parsed = new URL(targetUrl)
  } catch {
    throw new Error(`invalid target URL: ${targetUrl}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`target URL must use http: or https: (got: ${parsed.protocol})`)
  }

  const origin = parsed.origin
  if (explicitPaths.length > 0) {
    const normalized = explicitPaths.map((p) => (p.startsWith('/') ? p : `/${p}`))
    return {
      origin,
      routes: normalized.map((path) => ({ path, isFallback: path !== '/' })),
    }
  }

  if (parsed.pathname === '/' && parsed.search === '') {
    return {
      origin,
      routes: DEFAULT_PATHS.map((path) => ({ path, isFallback: path !== '/' })),
    }
  }

  const singlePath = `${parsed.pathname}${parsed.search}`
  return {
    origin,
    routes: [{ path: singlePath, isFallback: singlePath !== '/' }],
  }
}

/** Follow redirects manually up to maxRedirects so redirect loops fail clearly. */
async function fetchFinal(url, { timeoutMs = 15000, maxRedirects = 5, fetchImpl = fetch } = {}) {
  let current = new URL(url)
  const chain = []
  for (let hop = 0; hop <= maxRedirects; hop++) {
    let response
    try {
      response = await fetchImpl(current, {
        method: 'GET',
        headers: REQUEST_HEADERS,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      const detail = err?.cause?.code ?? err?.message ?? String(err)
      return { url: current.href, status: 0, chain, headers: new Headers(), error: `fetch error: ${detail}` }
    }

    const location = response.headers.get('location')
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel().catch(() => {})
      if (hop === maxRedirects) {
        return { url: current.href, status: 0, chain, headers: new Headers(), error: `too many redirects (>${maxRedirects})` }
      }
      const next = new URL(location, current)
      chain.push(`${response.status} -> ${next.pathname}${next.search}`)
      current = next
      continue
    }

    await response.body?.cancel().catch(() => {})
    return {
      url: current.href,
      status: response.status,
      chain,
      headers: response.headers,
      error: null,
    }
  }
  return { url: current.href, status: 0, chain, headers: new Headers(), error: 'redirect loop' }
}

/** Check all target routes for an origin or URL against the declarative security-headers rule. */
export async function checkOrigin(targetUrl, options = {}) {
  const { expectedHeaders } = options.rule ? validateRule(options.rule) : loadRule(options.rulePath ?? DEFAULT_RULE_PATH)
  const { origin, routes } = resolveTargets(targetUrl, options.paths ?? [])
  const timeoutMs = options.timeoutMs ?? 15000
  const maxHtmlCacheSeconds = options.maxHtmlCacheSeconds ?? MAX_HTML_CACHE_SECONDS
  const fetchImpl = options.fetchImpl ?? fetch

  const results = []
  for (const { path, isFallback } of routes) {
    const fetched = await fetchFinal(new URL(path, origin), { timeoutMs, fetchImpl })
    if (fetched.error) {
      results.push({
        path,
        url: fetched.url,
        status: fetched.status,
        chain: fetched.chain,
        contentType: '',
        cacheControl: '',
        ok: false,
        errors: [fetched.error],
      })
      continue
    }
    const checked = checkResponseHeaders({
      status: fetched.status,
      headers: fetched.headers,
      expectedHeaders,
      path,
      isFallback,
      maxHtmlCacheSeconds,
    })
    results.push({
      path,
      url: fetched.url,
      status: fetched.status,
      chain: fetched.chain,
      contentType: checked.contentType,
      cacheControl: checked.cacheControl,
      ok: checked.ok,
      errors: checked.errors,
    })
  }

  return {
    ok: results.every((r) => r.ok),
    origin,
    expectedHeaders: Object.fromEntries(expectedHeaders),
    results,
  }
}

function usage() {
  return [
    'usage: check-headers.mjs <url> [--path <path> ...] [--rule <file>] [--timeout <ms>] [--json]',
    '',
    'Checks all six required security headers from security-headers-rule.json and verifies that',
    'HTML and fallback routes do not send Cache-Control: immutable or max-age > 600.',
  ].join('\n')
}

export function parseArgs(argv) {
  const out = { url: null, paths: [], rulePath: DEFAULT_RULE_PATH, timeoutMs: 15000, json: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      out.help = true
      return out
    }
    if (arg === '--json') {
      out.json = true
      continue
    }
    if (arg === '--path') {
      const val = argv[++i]
      if (!val) throw new Error('--path requires a value')
      out.paths.push(val)
      continue
    }
    if (arg === '--rule') {
      const val = argv[++i]
      if (!val) throw new Error('--rule requires a file path')
      out.rulePath = val
      continue
    }
    if (arg === '--timeout') {
      const val = argv[++i]
      if (!val || !/^\d+$/.test(val) || Number(val) <= 0) throw new Error('--timeout requires a positive integer (ms)')
      out.timeoutMs = Number.parseInt(val, 10)
      continue
    }
    if (arg.startsWith('-')) {
      throw new Error(`unknown option: ${arg}`)
    }
    if (out.url !== null) {
      throw new Error(`unexpected extra argument: ${arg}`)
    }
    out.url = arg
  }
  if (!out.url) throw new Error('missing target URL')
  return out
}

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(`error: ${err.message}\n${usage()}`)
    process.exit(2)
  }
  if (args.help) {
    console.log(usage())
    process.exit(0)
  }

  let report
  try {
    report = await checkOrigin(args.url, {
      paths: args.paths,
      rulePath: args.rulePath,
      timeoutMs: args.timeoutMs,
    })
  } catch (err) {
    console.error(`error: ${err.message}`)
    process.exit(2)
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    for (const r of report.results) {
      const tag = r.ok ? 'PASS' : 'FAIL'
      const redirectNote = r.chain.length ? ` (${r.chain.join(', ')})` : ''
      const ccNote = r.cacheControl ? ` cache-control="${r.cacheControl}"` : ''
      console.log(`${tag} ${r.path}${redirectNote} [${r.status}]${ccNote}`)
      for (const e of r.errors) {
        console.log(`  - ${e}`)
      }
    }
    const passed = report.results.filter((r) => r.ok).length
    console.log(`\n${passed}/${report.results.length} routes passed (${Object.keys(report.expectedHeaders).length} required headers checked).`)
  }

  process.exit(report.ok ? 0 : 1)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
