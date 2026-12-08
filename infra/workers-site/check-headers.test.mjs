import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

import {
  DEFAULT_PATHS,
  DEFAULT_RULE_PATH,
  checkOrigin,
  checkResponseHeaders,
  hasImmutableCacheControl,
  loadRule,
  parseCacheControl,
  validateRule,
} from './check-headers.mjs'

const SCRIPT_PATH = fileURLToPath(new URL('./check-headers.mjs', import.meta.url))

/** Start a local HTTP server on an ephemeral loopback port and return { url, close }. */
async function startMockServer(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

describe('security-headers-rule.json', () => {
  it('defines the exact six required headers scoped to both Forge hostnames without touching Cache-Control', () => {
    const { rule, expectedHeaders } = loadRule(DEFAULT_RULE_PATH)
    const map = Object.fromEntries(expectedHeaders)

    assert.equal(rule.action, 'rewrite')
    assert.equal(rule.enabled, true)
    assert.equal(
      rule.expression,
      '(http.host in {"forge.dashhq.org" "testnet-forge.dashhq.org" "testnet-forge-preview.dashhq.org"})',
    )

    assert.deepEqual(map, {
      'Strict-Transport-Security': 'max-age=31536000',
      'Content-Security-Policy': "frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), bluetooth=()',
    })

    for (const [name, spec] of Object.entries(rule.action_parameters.headers)) {
      assert.notEqual(name.toLowerCase(), 'cache-control')
      assert.equal(spec.operation, 'set')
    }
  })

  it('validateRule rejects a rule that overrides Cache-Control', () => {
    const { rule } = loadRule(DEFAULT_RULE_PATH)
    const bad = structuredClone(rule)
    bad.action_parameters.headers['Cache-Control'] = {
      operation: 'set',
      value: 'public, max-age=31536000, immutable',
    }
    assert.throws(() => validateRule(bad), /Cache-Control/)
  })

  it('validateRule rejects non-set operations or missing required headers', () => {
    const { rule } = loadRule(DEFAULT_RULE_PATH)

    const wrongOp = structuredClone(rule)
    wrongOp.action_parameters.headers['X-Frame-Options'].operation = 'add'
    assert.throws(() => validateRule(wrongOp), /operation "set"/)

    const missingHeader = structuredClone(rule)
    delete missingHeader.action_parameters.headers['Content-Security-Policy']
    assert.throws(() => validateRule(missingHeader), /Content-Security-Policy/)
  })
})

describe('parseCacheControl and checkResponseHeaders', () => {
  it('detects immutable regardless of casing and directive order', () => {
    assert.equal(hasImmutableCacheControl('public, max-age=31536000, immutable'), true)
    assert.equal(hasImmutableCacheControl('IMMUTABLE, public'), true)
    assert.equal(hasImmutableCacheControl('public, max-age=0, must-revalidate'), false)
    assert.equal(hasImmutableCacheControl('max-age=600'), false)
    assert.equal(hasImmutableCacheControl(''), false)
    assert.equal(parseCacheControl('public, max-age=31536000').maxAge, 31536000)
    assert.equal(parseCacheControl('public, max-age=0, must-revalidate').maxAge, 0)
  })

  it('accepts a valid Workers HTML response and rejects immutable or >600s max-age', () => {
    const { expectedHeaders } = loadRule(DEFAULT_RULE_PATH)
    const base = Object.fromEntries(expectedHeaders)

    const ok = checkResponseHeaders({
      status: 200,
      headers: {
        ...base,
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=0, must-revalidate',
      },
      expectedHeaders,
      path: '/_next/static/chunks/missing-0000.js',
      isFallback: true,
    })
    assert.equal(ok.ok, true, ok.errors.join('; '))

    const immutableFail = checkResponseHeaders({
      status: 200,
      headers: {
        ...base,
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=31536000, immutable',
      },
      expectedHeaders,
      path: '/_next/static/chunks/missing-0000.js',
      isFallback: true,
    })
    assert.equal(immutableFail.ok, false)
    assert.match(immutableFail.errors.join('\n'), /immutable/)
  })
})

describe('checkOrigin against local mock HTTP servers', () => {
  const { expectedHeaders } = loadRule(DEFAULT_RULE_PATH)
  const validHeaders = Object.fromEntries(expectedHeaders)
  let mode = 'pass'
  let server

  before(async () => {
    server = await startMockServer((req, res) => {
      if (mode === 'redirect' && req.url === '/explore') {
        res.writeHead(307, { Location: '/explore/' })
        res.end()
        return
      }

      const headers = {
        ...validHeaders,
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'public, max-age=0, must-revalidate',
      }

      if (mode === 'missing-csp') {
        delete headers['Content-Security-Policy']
      } else if (mode === 'wrong-xfo') {
        headers['X-Frame-Options'] = 'SAMEORIGIN'
      } else if (mode === 'immutable-missing-chunk' && req.url === '/_next/static/chunks/missing-0000.js') {
        headers['Cache-Control'] = 'public, max-age=31536000, immutable'
      } else if (mode === 'long-ttl-missing-chunk' && req.url === '/_next/static/chunks/missing-0000.js') {
        headers['Cache-Control'] = 'public, max-age=31536000'
      }

      res.writeHead(200, headers)
      res.end('<!doctype html><html><body>ok</body></html>')
    })
  })

  after(async () => {
    await server.close()
  })

  it('passes all default routes when all 6 headers are present and fallback routes stay non-immutable', async () => {
    mode = 'pass'
    const report = await checkOrigin(server.url)
    assert.equal(report.ok, true)
    assert.deepEqual(
      report.results.map((r) => r.path),
      DEFAULT_PATHS,
    )
    for (const r of report.results) {
      assert.equal(r.ok, true, `${r.path}: ${r.errors.join('; ')}`)
      assert.equal(r.status, 200)
    }
  })

  it('fails when a required security header is missing', async () => {
    mode = 'missing-csp'
    const report = await checkOrigin(server.url)
    assert.equal(report.ok, false)
    assert.match(report.results[0].errors.join('\n'), /missing required header Content-Security-Policy/)
  })

  it('fails when a required security header has the wrong value', async () => {
    mode = 'wrong-xfo'
    const report = await checkOrigin(server.url)
    assert.equal(report.ok, false)
    assert.match(report.results[0].errors.join('\n'), /X-Frame-Options mismatch.*DENY.*SAMEORIGIN/)
  })

  it('fails when an HTML fallback route under /_next/static/ serves Cache-Control: immutable', async () => {
    mode = 'immutable-missing-chunk'
    const report = await checkOrigin(server.url)
    assert.equal(report.ok, false)
    assert.equal(report.results[0].ok, true)
    assert.equal(report.results[1].ok, true)
    assert.equal(report.results[2].ok, false)
    assert.match(report.results[2].errors.join('\n'), /immutable/)
  })

  it('fails when an HTML fallback route serves a 1-year max-age even without immutable', async () => {
    mode = 'long-ttl-missing-chunk'
    const report = await checkOrigin(server.url)
    assert.equal(report.ok, false)
    assert.equal(report.results[2].ok, false)
    assert.match(report.results[2].errors.join('\n'), /max-age=31536000 exceeds 600s/)
  })

  it('follows redirects cleanly on explicit routes', async () => {
    mode = 'redirect'
    const report = await checkOrigin(server.url, { paths: ['/explore'] })
    assert.equal(report.ok, true)
    assert.deepEqual(report.results[0].chain, ['307 -> /explore/'])
  })

  it('CLI exits 0 on pass, 1 on failure, and 2 on invalid arguments', async () => {
    mode = 'pass'
    const { stdout } = await execFileAsync(process.execPath, [SCRIPT_PATH, server.url, '--json'], { encoding: 'utf8' })
    const parsed = JSON.parse(stdout)
    assert.equal(parsed.ok, true)

    mode = 'immutable-missing-chunk'
    await assert.rejects(
      () => execFileAsync(process.execPath, [SCRIPT_PATH, server.url], { encoding: 'utf8' }),
      (err) => err.code === 1 && /immutable/.test(err.stdout),
    )

    await assert.rejects(
      () => execFileAsync(process.execPath, [SCRIPT_PATH], { encoding: 'utf8' }),
      (err) => err.code === 2,
    )
  })
})
