import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { addPreload, buildNetwork, earlyStart, preloadTags, preloadSdk, quorumUrls, wasmFile } from './preload-sdk.mjs'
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
  it('starts the wasm in a script, and links the SDK chunk as one', () => {
    const { start, links } = preloadTags(exportDir(), 'testnet')
    expect(start).toBe(earlyStart('/_next/static/wasm/wasm_sdk_bg.3d79473b993cbf83.wasm'))
    // At low priority: the page's own chunks come first.
    expect(links).toContain('<link rel="preload" href="/_next/static/chunks/evo-sdk.13a958cf5adfd25f.js" as="script" fetchpriority="low"')
    expect(links).not.toContain('.wasm')
  })

  it("links the SDK's first quorum service fetches as CORS fetches, per network", () => {
    const testnet = preloadTags(exportDir(), 'testnet').links
    expect(testnet).toContain('<link rel="preload" href="https://quorums.testnet.networks.dash.org/quorums" as="fetch" crossorigin="anonymous"')
    expect(testnet).toContain('href="https://quorums.testnet.networks.dash.org/previous"')
    expect(testnet).not.toContain('masternodes')
    // Mainnet gives the SDK no read addresses, so it discovers them too.
    expect(quorumUrls('mainnet')).toEqual(['quorums', 'previous', 'masternodes'].map((p) => `https://quorums.mainnet.networks.dash.org/${p}`))
    expect(preloadTags(exportDir(), 'devnet').links).not.toContain('quorums')
  })

  it('reads the network as lib/constants.ts does', () => {
    expect(buildNetwork({})).toBe('testnet')
    expect(buildNetwork({ NEXT_PUBLIC_NETWORK: ' Mainnet ' })).toBe('mainnet')
    expect(buildNetwork({ NEXT_PUBLIC_DEVNET_NAME: 'sakura' })).toBe('devnet')
    expect(buildNetwork({ NEXT_PUBLIC_NETWORK: '', NEXT_PUBLIC_DEVNET_NAME: ' ' })).toBe('testnet')
  })

  it('prefixes a base path', () => {
    const { start, links } = preloadTags(exportDir(), 'testnet', '/dash-forge')
    expect(start).toContain('"/dash-forge/_next/static/wasm/')
    expect(links).toContain('href="/dash-forge/_next/static/chunks/')
  })

  it('puts the links right after the layout CSP, so the policy covers them, and the script before the stylesheet', () => {
    const html = addPreload(page(`<link rel="stylesheet" href="/x.css"/>${CSP}`), { start: '<script>1</script>', links: '<link x/>' })
    expect(html.indexOf('<link x/>')).toBe(html.indexOf(CSP) + CSP.length)
    expect(html).toContain('<head><meta charSet="utf-8"/><script>1</script>')
  })

  it('refuses a page without a layout CSP, and a page done twice', () => {
    expect(() => addPreload(page(''), { start: '', links: '<link x/>' })).toThrow(/no layout CSP/)
    const once = addPreload(page(), preloadTags(exportDir(), 'testnet'))
    expect(() => addPreload(once, preloadTags(exportDir(), 'testnet'))).toThrow(/already/)
  })

  it('preloads only the first file of a split wasm', () => {
    const dir = exportDir()
    const wasm = join(dir, '_next', 'static', 'wasm')
    rmSync(join(wasm, 'wasm_sdk_bg.3d79473b993cbf83.wasm'))
    for (const i of [1, 0, 2]) writeFileSync(join(wasm, `wasm_sdk_bg.3d79473b993cbf83.${i}.wasm`), '')
    expect(wasmFile(wasm)).toBe('wasm_sdk_bg.3d79473b993cbf83.0.wasm')
    expect(preloadTags(dir, 'testnet').start).toContain('.0.wasm"')
    writeFileSync(join(wasm, 'wasm_sdk_bg.3d79473b993cbf83.wasm'), '')
    expect(() => wasmFile(wasm)).toThrow(/found 2/)
  })

  it('fails the build on a missing or ambiguous asset', () => {
    const dir = exportDir()
    writeFileSync(join(dir, '_next', 'static', 'chunks', 'evo-sdk.0000000000000000.js'), '')
    expect(() => preloadTags(dir, 'testnet')).toThrow(/found 2/)
  })

  it('adds it to every page, and the CSP step still hashes them', () => {
    const dir = exportDir({ 'repo/index.html': page(), '404.html': page() })
    expect(preloadSdk(dir, 'testnet')).toBe(3)
    for (const f of ['index.html', 'repo/index.html', '404.html']) expect(readFileSync(join(dir, f), 'utf8')).toContain('data-forge-preload')
    cspHashes(dir)
    expect(readFileSync(join(dir, 'index.html'), 'utf8')).toMatch(/sha256-/)
  })
})
