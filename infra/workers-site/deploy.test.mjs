import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const DEPLOY_SH = fileURLToPath(new URL('./deploy.sh', import.meta.url))
const MAX_WORKERS_ASSET_BYTES = 25 * 1024 * 1024

/**
 * Create an isolated staging workspace containing a copy of deploy.sh, a stub `npm`, and a stub
 * `wrangler` that records invocations instead of deploying.
 */
function makeHarness() {
  const root = mkdtempSync(join(tmpdir(), 'forge-deploy-test-'))
  const workersDir = join(root, 'workers-site')
  const binDir = join(root, 'bin')
  const srcDir = join(root, 'src-site')
  const wranglerBinDir = join(workersDir, 'node_modules', '.bin')
  const callsFile = join(root, 'calls.log')

  mkdirSync(wranglerBinDir, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  mkdirSync(srcDir, { recursive: true })

  copyFileSync(DEPLOY_SH, join(workersDir, 'deploy.sh'))
  chmodSync(join(workersDir, 'deploy.sh'), 0o755)
  writeFileSync(join(workersDir, 'wrangler.jsonc'), '{}\n')

  const stubNpm = join(binDir, 'npm')
  writeFileSync(
    stubNpm,
    `#!/usr/bin/env bash
printf 'npm %s\\n' "$*" >> "${callsFile}"
`,
  )
  chmodSync(stubNpm, 0o755)

  const stubWrangler = join(wranglerBinDir, 'wrangler')
  writeFileSync(
    stubWrangler,
    `#!/usr/bin/env bash
printf 'wrangler %s\\n' "$*" >> "${callsFile}"
`,
  )
  chmodSync(stubWrangler, 0o755)

  function writeSiteFile(rel, contentOrSize) {
    const full = join(srcDir, rel)
    mkdirSync(dirname(full), { recursive: true })
    if (typeof contentOrSize === 'number') {
      writeFileSync(full, '')
      truncateSync(full, contentOrSize)
    } else {
      writeFileSync(full, contentOrSize)
    }
  }

  function writeManifest(files) {
    writeSiteFile(
      'forge-manifest.json',
      `${JSON.stringify({ format: 1, commit: '0'.repeat(40), network: 'testnet', variant: 'host', files }, null, 2)}\n`,
    )
  }

  function runDeploy(env = 'testnet') {
    const res = spawnSync('bash', [join(workersDir, 'deploy.sh'), srcDir, env], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
      },
    })
    const calls = existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean) : []
    return {
      status: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      calls,
      stagedDir: join(workersDir, 'site'),
    }
  }

  return {
    root,
    srcDir,
    writeSiteFile,
    writeManifest,
    runDeploy,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

describe('infra/workers-site/deploy.sh', () => {
  it('deploys a valid site (including an exact 25 MiB manifest file) and strips Pages-only files', () => {
    const h = makeHarness()
    try {
      h.writeSiteFile('index.html', '<!doctype html><html></html>')
      h.writeSiteFile('_next/static/chunks/pages/[slug]-abc123.js', 'console.log(1)\n')
      h.writeSiteFile('_next/static/wasm/wasm_sdk_bg.abcd.0.wasm', MAX_WORKERS_ASSET_BYTES)
      // Pages-only files that deploy.sh must remove before wrangler deploys.
      h.writeSiteFile('CNAME', 'forge.dashhq.org\n')
      h.writeSiteFile('.nojekyll', '')
      h.writeSiteFile('_headers', '/*\n  Cache-Control: public, max-age=31536000, immutable\n')
      h.writeSiteFile('_redirects', '/a /b 301\n')
      h.writeSiteFile('.deploys/manifest-1.json', '{}')
      h.writeManifest({
        'index.html': 'a'.repeat(64),
        '_next/static/chunks/pages/[slug]-abc123.js': 'b'.repeat(64),
        '_next/static/wasm/wasm_sdk_bg.abcd.0.wasm': 'c'.repeat(64),
      })

      const res = h.runDeploy('mainnet')
      assert.equal(res.status, 0, res.stderr)
      assert.equal(existsSync(join(h.root, 'workers-site/site/_headers')), false)
      assert.equal(existsSync(join(h.root, 'workers-site/site/_redirects')), false)
      assert.equal(existsSync(join(h.root, 'workers-site/site/CNAME')), false)
      assert.equal(existsSync(join(h.root, 'workers-site/site/.nojekyll')), false)
      assert.equal(existsSync(join(h.root, 'workers-site/site/.deploys')), false)
      assert.equal(existsSync(join(res.stagedDir, '_next/static/wasm/wasm_sdk_bg.abcd.0.wasm')), true)
      assert.equal(existsSync(join(res.stagedDir, '_next/static/chunks/pages/[slug]-abc123.js')), true)
      assert.equal(res.calls.length, 2)
      assert.match(res.calls[0], /^npm ci /)
      assert.match(res.calls[1], /^wrangler deploy .* --env mainnet$/)
    } finally {
      h.cleanup()
    }
  })

  it('prunes oversized non-manifest kept chunks with a warning and still deploys', () => {
    const h = makeHarness()
    try {
      h.writeSiteFile('index.html', '<!doctype html><html></html>')
      h.writeSiteFile('_next/static/wasm/wasm_sdk_bg.split.0.wasm', 1024)
      h.writeSiteFile('_next/static/wasm/wasm_sdk_bg.legacy-whole.wasm', MAX_WORKERS_ASSET_BYTES + 1)
      h.writeManifest({
        'index.html': 'a'.repeat(64),
        '_next/static/wasm/wasm_sdk_bg.split.0.wasm': 'b'.repeat(64),
      })

      const res = h.runDeploy('testnet')
      assert.equal(res.status, 0, res.stderr)
      assert.match(
        res.stdout,
        /::warning title=Not deployed to Workers::_next\/static\/wasm\/wasm_sdk_bg\.legacy-whole\.wasm is over 25 MiB/,
      )
      assert.equal(existsSync(join(res.stagedDir, '_next/static/wasm/wasm_sdk_bg.legacy-whole.wasm')), false)
      assert.equal(existsSync(join(res.stagedDir, '_next/static/wasm/wasm_sdk_bg.split.0.wasm')), true)
      assert.equal(res.calls.length, 2)
      assert.match(res.calls[1], /^wrangler deploy .* --env testnet$/)
    } finally {
      h.cleanup()
    }
  })

  it('fails loudly when a file referenced by forge-manifest.json exceeds 25 MiB', () => {
    const h = makeHarness()
    try {
      h.writeSiteFile('index.html', '<!doctype html><html></html>')
      h.writeSiteFile('_next/static/wasm/wasm_sdk_bg.too-big.0.wasm', MAX_WORKERS_ASSET_BYTES + 1)
      h.writeSiteFile('_next/static/wasm/wasm_sdk_bg.legacy-whole.wasm', MAX_WORKERS_ASSET_BYTES + 2)
      h.writeManifest({
        'index.html': 'a'.repeat(64),
        '_next/static/wasm/wasm_sdk_bg.too-big.0.wasm': 'b'.repeat(64),
      })

      const res = h.runDeploy('mainnet')
      assert.equal(res.status, 1)
      assert.match(
        res.stderr,
        /::error title=Workers deploy blocked::_next\/static\/wasm\/wasm_sdk_bg\.too-big\.0\.wasm \(26214401 bytes\) is listed in forge-manifest\.json and exceeds the 25 MiB Workers asset limit/,
      )
      // Must fail before deleting any files or invoking npm/wrangler.
      assert.equal(existsSync(join(res.stagedDir, '_next/static/wasm/wasm_sdk_bg.too-big.0.wasm')), true)
      assert.equal(existsSync(join(res.stagedDir, '_next/static/wasm/wasm_sdk_bg.legacy-whole.wasm')), true)
      assert.deepEqual(res.calls, [])
    } finally {
      h.cleanup()
    }
  })

  it('fails loudly when forge-manifest.json is malformed or missing its files map', () => {
    const h = makeHarness()
    try {
      h.writeSiteFile('forge-manifest.json', '{not-json\n')
      const malformed = h.runDeploy('testnet')
      assert.equal(malformed.status, 1)
      assert.match(malformed.stderr, /Invalid forge-manifest\.json/)
      assert.deepEqual(malformed.calls, [])

      h.writeSiteFile('forge-manifest.json', '{"format":1}\n')
      const noFiles = h.runDeploy('testnet')
      assert.equal(noFiles.status, 1)
      assert.match(noFiles.stderr, /has no files object/)
      assert.deepEqual(noFiles.calls, [])

      h.writeManifest({})
      const emptyFiles = h.runDeploy('testnet')
      assert.equal(emptyFiles.status, 1)
      assert.match(emptyFiles.stderr, /lists no files/)
      assert.deepEqual(emptyFiles.calls, [])
    } finally {
      h.cleanup()
    }
  })

  it('fails loudly when a manifest-referenced file is missing or escapes the staging directory', () => {
    const h = makeHarness()
    try {
      h.writeSiteFile('index.html', '<!doctype html><html></html>')
      h.writeSiteFile('_headers', '/*\n  X-Test: 1\n')
      h.writeManifest({
        'index.html': 'a'.repeat(64),
        '_headers': 'b'.repeat(64),
        '../outside.txt': 'c'.repeat(64),
      })

      const res = h.runDeploy('mainnet')
      assert.equal(res.status, 1)
      assert.match(res.stderr, /_headers is listed in forge-manifest\.json but missing from the staged site/)
      assert.match(res.stderr, /\.\.\/outside\.txt resolves outside the staging directory/)
      assert.deepEqual(res.calls, [])
    } finally {
      h.cleanup()
    }
  })
})
