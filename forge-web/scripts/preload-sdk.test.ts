import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { addPreload, buildNetwork, preloadLinks, preloadSdk, quorumUrls, wasmFiles } from './preload-sdk.mjs'
import { cspHashes } from './csp-hashes.mjs'

const CSP = '<meta http-equiv="Content-Security-Policy" content="default-src &#x27;self&#x27;; script-src &#x27;self&#x27; &#x27;wasm-unsafe-eval&#x27; &#x27;unsafe-inline&#x27;"/>'
const page = (head = CSP) => `<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/><script src="/_next/static/chunks/main-app-c33c.js" async=""></script>${head}</head><body><script>self.__next_f=[]</script></body></html>`

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function exportDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'preload-sdk-'))
  dirs.push(dir)
  mkdirSync(join(dir, '_next', 'static', 'wasm'), { recursive: true })
  mkdirSync(join(dir, '_next', 'static', 'chunks'), { recursive: true })
  writeFileSync(join(dir, '_next', 'static', 'wasm', 'wasm_sdk_bg.3d79473b993cbf83.wasm'), '')
  writeFileSync(join(dir, '_next', 'static', 'chunks', 'evo-sdk.13a958cf5adfd25f.js'), '')
  writeFileSync(join(dir, '_next', 'static', 'chunks', 'main-app-c33c.js'), '')
  for (const [path, html] of Object.entries({ 'index.html': page(), ...files })) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), html)
  }
  return dir
}

describe('the SDK preload', () => {
  it('links the wasm as a CORS fetch (as lib/sdk/wasm-fetch.ts fetches it) and the SDK chunk as a script', () => {
    const links = preloadLinks(exportDir(), 'testnet')
    // At low priority: the page's own chunks come first.
    expect(links).toContain('<link rel="preload" href="/_next/static/wasm/wasm_sdk_bg.3d79473b993cbf83.wasm" as="fetch" crossorigin="anonymous" fetchpriority="low"')
    expect(links).toContain('<link rel="preload" href="/_next/static/chunks/evo-sdk.13a958cf5adfd25f.js" as="script" fetchpriority="low"')
  })

  it("links the SDK's first quorum service fetches as CORS fetches, per network", () => {
    const testnet = preloadLinks(exportDir(), 'testnet')
    expect(testnet).toContain('<link rel="preload" href="https://quorums.testnet.networks.dash.org/quorums" as="fetch" crossorigin="anonymous"')
    expect(testnet).toContain('href="https://quorums.testnet.networks.dash.org/previous"')
    expect(testnet).not.toContain('masternodes')
    // Mainnet gives the SDK no read addresses, so it discovers them too.
    expect(quorumUrls('mainnet')).toEqual(['quorums', 'previous', 'masternodes'].map((p) => `https://quorums.mainnet.networks.dash.org/${p}`))
    expect(preloadLinks(exportDir(), 'devnet')).not.toContain('quorums')
  })

  it('reads the network as lib/constants.ts does', () => {
    expect(buildNetwork({})).toBe('testnet')
    expect(buildNetwork({ NEXT_PUBLIC_NETWORK: ' Mainnet ' })).toBe('mainnet')
    expect(buildNetwork({ NEXT_PUBLIC_DEVNET_NAME: 'sakura' })).toBe('devnet')
    expect(buildNetwork({ NEXT_PUBLIC_NETWORK: '', NEXT_PUBLIC_DEVNET_NAME: ' ' })).toBe('testnet')
  })

  it('prefixes a base path', () => {
    expect(preloadLinks(exportDir(), 'testnet', '/dash-forge')).toContain('href="/dash-forge/_next/static/wasm/')
  })

  it('goes right after the layout CSP, so the policy covers it', () => {
    const html = addPreload(page(), '<link x/>')
    expect(html.indexOf('<link x/>')).toBe(html.indexOf(CSP) + CSP.length)
  })

  it('refuses a page without a layout CSP, and a page done twice', () => {
    expect(() => addPreload(page(''), '<link x/>')).toThrow(/no layout CSP/)
    const once = addPreload(page(), preloadLinks(exportDir(), 'testnet'))
    expect(() => addPreload(once, preloadLinks(exportDir(), 'testnet'))).toThrow(/already/)
  })

  it('preloads every part of a split wasm, in order', () => {
    const dir = exportDir()
    const wasm = join(dir, '_next', 'static', 'wasm')
    rmSync(join(wasm, 'wasm_sdk_bg.3d79473b993cbf83.wasm'))
    for (const i of [1, 0, 2]) writeFileSync(join(wasm, `wasm_sdk_bg.3d79473b993cbf83.${i}.wasm`), '')
    expect(wasmFiles(wasm)).toEqual([0, 1, 2].map((i) => `wasm_sdk_bg.3d79473b993cbf83.${i}.wasm`))
    expect(preloadLinks(dir, 'testnet').match(/as="fetch" crossorigin="anonymous" fetchpriority="low"/g)).toHaveLength(3)
    rmSync(join(wasm, 'wasm_sdk_bg.3d79473b993cbf83.1.wasm'))
    expect(() => wasmFiles(wasm)).toThrow(/parts 0\.\.n/)
    writeFileSync(join(wasm, 'wasm_sdk_bg.3d79473b993cbf83.1.wasm'), '')
    writeFileSync(join(wasm, 'wasm_sdk_bg.3d79473b993cbf83.wasm'), '')
    expect(() => wasmFiles(wasm)).toThrow(/expected one wasm/)
  })

  it('fails the build on a missing or ambiguous asset', () => {
    const dir = exportDir()
    writeFileSync(join(dir, '_next', 'static', 'chunks', 'evo-sdk.0000000000000000.js'), '')
    expect(() => preloadLinks(dir, 'testnet')).toThrow(/found 2/)
  })

  it('adds it to every page, and the CSP step still hashes them', () => {
    const dir = exportDir({ 'repo/index.html': page(), '404.html': page() })
    expect(preloadSdk(dir, 'testnet')).toBe(3)
    for (const f of ['index.html', 'repo/index.html', '404.html']) expect(readFileSync(join(dir, f), 'utf8')).toContain('data-forge-preload')
    cspHashes(dir)
    expect(readFileSync(join(dir, 'index.html'), 'utf8')).toMatch(/sha256-/)
  })
})
