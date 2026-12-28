// @vitest-environment jsdom
/**
 * The clone box with an optional forge-gateway configured (`NEXT_PUBLIC_GATEWAY_URL`): the Dash
 * remote is the first, recommended tab, the HTTPS tab is labelled with its operator, and "verify" checks the gateway
 * against the page's proved refs. Survivability drill, "gateway down": with the gateway
 * unreachable the box still shows `dash://` and the commands, and verify only says the gateway
 * could not be checked. Without a gateway there is no HTTPS row at all.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RepoHome } from '@/lib/view'

const A = 'a'.repeat(40)
const g = vi.hoisted(() => ({ gateway: { url: 'https://gw.invalid', label: 'dashhq gateway' } as { url: string; label: string } | null }))

vi.mock('@/hooks/use-browse-reader', () => ({ useBrowseReader: () => ({ kind: 'loading' }) }))
vi.mock('@/lib/gateway', async (orig) => {
  const real = await orig<typeof import('@/lib/gateway')>()
  return {
    ...real,
    get GATEWAY() {
      return g.gateway
    },
  }
})

import { CloneBox } from './clone-box'
import { ACTIVE_NETWORK } from '@/lib/constants'
import { dgNetworkFlags, repoCommands } from '@/lib/view/repo-commands'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const MAIN = { refName: 'refs/heads/main', refNameHash: '', state: { state: 'resolved', oid: A, author: 'O', createdAt: 10 } } as const

const home = (): RepoHome =>
  ({
    repo: { forge: { core: 'C', collab: 'L', community: 'M' }, repoId: 'R', ownerId: 'O', name: 'proj', visibility: 'public' },
    defaultBranch: 'main',
    branches: [MAIN],
    tags: [],
    backend: { kind: 'platform' },
  }) as unknown as RepoHome

const selected = { name: 'main', ref: MAIN, isTag: false } as never

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  g.gateway = { url: 'https://gw.invalid', label: 'dashhq gateway' }
})

const render = async (): Promise<void> => {
  await act(async () => {
    root.render(<CloneBox home={home()} addr={{ owner: 'alice', name: 'proj' } as never} selected={selected} />)
  })
}

const codes = (): string[] => [...host.querySelectorAll('code')].map((c) => c.textContent ?? '')
const cmd = repoCommands('alice', 'proj')
const moreButton = (): HTMLButtonElement | null => host.querySelector<HTMLButtonElement>('[data-testid="clone-more"]')
const morePanel = (): HTMLElement | null => host.querySelector<HTMLElement>('[data-testid="clone-more-panel"]')
const click = async (el: Element | null): Promise<void> => {
  await act(async () => {
    ;(el as HTMLElement | null)?.click()
  })
}

/** A v0 ref advertisement naming `main` at `oid`. */
function advert(oid: string): string {
  const line = `${oid} refs/heads/main\0side-band-64k\n`
  const pkt = (s: string) => (new TextEncoder().encode(s).length + 4).toString(16).padStart(4, '0') + s
  return `${pkt('# service=git-upload-pack\n')}0000${pkt(line)}0000`
}

describe('CloneBox with a gateway', () => {
  it('shows one command at a time, the Dash remote first, and folds remote URL and dg CLI behind More options', async () => {
    await render()
    expect(codes()[0]).toBe(cmd.gitClone)
    expect(codes()[1]).toBe('git clone https://gw.invalid/alice/proj.git')
    const gw = host.querySelector('[data-testid="gateway-clone"]')
    const tabs = [...host.querySelectorAll<HTMLElement>('[role="tab"]')]
    const shown = (): (string | null)[] => [...host.querySelectorAll('[role="tabpanel"]')].filter((p) => !(p as HTMLElement).hidden).map((p) => p.querySelector('code')!.textContent)
    expect(tabs.map((t) => [t.textContent, t.getAttribute('aria-selected')])).toEqual([['Dash remote', 'true'], ['Plain git', 'false']])
    expect(shown()).toEqual([cmd.gitClone])
    expect(host.textContent).toContain('Verified from Dash Platform, no server. Needs git-remote-dash')
    await click(tabs[1]!)
    expect(shown()).toEqual(['git clone https://gw.invalid/alice/proj.git'])
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true')
    await click(tabs[0]!)
    expect(shown()).toEqual([cmd.gitClone])
    expect(morePanel()?.contains(gw)).toBe(false)
    expect(gw?.textContent).toContain('Read-only copy on dashhq gateway (centralized)')
    expect(host.querySelector<HTMLAnchorElement>('[data-testid="gateway-about"]')?.getAttribute('href')).toMatch(/^\/docs\/faq\/?#can-i-clone-with-plain-git$/)
    expect(moreButton()?.getAttribute('aria-expanded')).toBe('false')
    expect(morePanel()?.hidden).toBe(true)
    await click(moreButton())
    expect(moreButton()?.getAttribute('aria-expanded')).toBe('true')
    expect(morePanel()?.hidden).toBe(false)
    expect(codes()).toContain(cmd.remote)
    expect(codes()).toContain(cmd.dgClone)
    expect(morePanel()?.textContent).not.toContain('https://')
  })

  it('copies the git clone command whole and says so', async () => {
    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    await render()
    const button = host.querySelector('[role="tabpanel"] button') as HTMLButtonElement
    expect(button.textContent).toBe('Copy git clone command')
    await click(button)
    expect(writeText).toHaveBeenCalledWith(cmd.gitClone)
    expect(button.textContent).toBe('Copied!')
    expect(host.textContent).toContain('Copied to clipboard')
  })

  it('keeps every command on one line that scrolls instead of breaking mid-id', async () => {
    await render()
    for (const c of host.querySelectorAll('code')) {
      expect(c.className).toContain('whitespace-nowrap')
      expect(c.className).toContain('overflow-x-auto')
      expect(c.className).not.toContain('break-all')
    }
  })

  it('gateway down: dash:// and the commands are unaffected; verify says it could not check', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))))
    await render()
    expect(codes()[0]).toBe(cmd.gitClone)
    await click(host.querySelector('[data-testid="gateway-verify"]'))
    const verdict = host.querySelector('[data-testid="gateway-verdict"]')?.textContent ?? ''
    // A fetch the browser blocked (no CORS headers on the gateway's reply) or that never connected.
    expect(verdict).toContain("Couldn't reach the gateway for this repo. One it hasn't copied before can take a minute: try again shortly.")
    expect(verdict).toContain("The Dash remote doesn't need it")
    expect(codes()[0]).toBe(cmd.gitClone)
  })

  it("verify shows the gateway's own words when it refuses", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no public repository at alice/proj\n', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })))
    await render()
    await click(host.querySelector('[data-testid="gateway-verify"]'))
    const verdict = host.querySelector('[data-testid="gateway-verdict"]')?.textContent ?? ''
    expect(verdict).toContain('The gateway says: “no public repository at alice/proj”.')
    expect(verdict).toContain("The Dash remote doesn't need it")
  })

  it('verify matches a gateway serving the proved tip', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/forge-manifest.json')
          ? Response.json({ repoId: 'R', network: ACTIVE_NETWORK.key, platformHeight: 9, platformTimeMs: 20, fetchedAtMs: 30 })
          : new Response(advert(A)),
      ),
    )
    await render()
    await click(moreButton())
    await click(host.querySelector('[data-testid="gateway-verify"]'))
    const verdict = host.querySelector('[data-testid="gateway-verdict"]')?.textContent ?? ''
    expect(verdict).toContain('Matches Dash Platform: 1 ref checked.')
    expect(verdict).toContain('block 9')
    expect(verdict).toContain(`dg verify-mirror https://gw.invalid/alice/proj.git ${dgNetworkFlags(ACTIVE_NETWORK)}`)
  })

  it('verify flags a gateway serving a tip Platform never set', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/forge-manifest.json')
          ? Response.json({ repoId: 'R', network: ACTIVE_NETWORK.key, platformHeight: 9, platformTimeMs: 20, fetchedAtMs: 30 })
          : new Response(advert('f'.repeat(40))),
      ),
    )
    await render()
    await click(moreButton())
    await click(host.querySelector('[data-testid="gateway-verify"]'))
    expect(host.querySelector('[data-testid="gateway-verdict"]')?.textContent).toContain('Does not match Dash Platform')
  })

  const manifest = (): Response => Response.json({ repoId: 'R', network: ACTIVE_NETWORK.key, platformHeight: 9, platformTimeMs: 1, fetchedAtMs: 2 })

  it("verify says plainly that a gateway that hasn't copied a ref yet misses it, with the details folded", async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.endsWith('/forge-manifest.json') ? manifest() : new Response(`${'001e# service=git-upload-pack\n'}00000000`))))
    await render()
    await click(moreButton())
    await click(host.querySelector('[data-testid="gateway-verify"]'))
    const verdict = host.querySelector('[data-testid="gateway-verdict"]')!
    expect(verdict.querySelector('[role="status"] p')?.textContent).toBe("The gateway hasn't copied 1 of 1 ref yet, so plain git misses it. Clone with dash:// for the latest.")
    const details = host.querySelector<HTMLDetailsElement>('[data-testid="gateway-verdict-details"]')!
    expect(details.open).toBe(false)
    expect(details.closest('[role="status"]')).toBeNull()
    expect(details.textContent).toContain('dg verify-mirror')
    expect(verdict.className).toContain('[overflow-wrap:anywhere]')
  })

  it('verify says plainly that a gateway serving an earlier tip clones an older copy', async () => {
    const B = 'b'.repeat(40)
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.endsWith('/forge-manifest.json') ? manifest() : new Response(advert(B)))))
    await act(async () => {
      root.render(<CloneBox home={{ ...home(), branches: [{ ...MAIN, tipsEver: [A, B] }] } as RepoHome} addr={{ owner: 'alice', name: 'proj' } as never} selected={selected} />)
    })
    await click(moreButton())
    await click(host.querySelector('[data-testid="gateway-verify"]'))
    expect(host.querySelector('[data-testid="gateway-verdict"] [role="status"] p')?.textContent).toBe(
      'The gateway is behind Dash Platform on 1 of 1 ref, so plain git clones an older copy. Clone with dash:// for the latest.',
    )
  })
})

describe('CloneBox without a gateway', () => {
  it('without a gateway: no HTTPS row and no labels, the Dash remote alone', async () => {
    g.gateway = null
    await render()
    expect(host.textContent).not.toContain('Plain git')
    expect(host.textContent).not.toContain('Dash remote')
    expect(host.textContent).toContain('Needs git-remote-dash')
    await click(moreButton())
    expect(host.querySelector('[data-testid="gateway-clone"]')).toBeNull()
    expect(codes().some((c) => c.includes('https://'))).toBe(false)
    expect(host.textContent).not.toContain('gateway')
  })
})
