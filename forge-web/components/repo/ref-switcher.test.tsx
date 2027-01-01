// @vitest-environment jsdom
/**
 * The branch/tag switcher's trigger names the current ref, and its open popover ends with links
 * to the full branch and tag lists (routes that exist: `/repo/branches`, `/repo/tags`).
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const push = vi.fn()

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, replace: () => undefined }) }))
vi.mock('@/hooks/use-route', () => ({ usePathname: () => '/repo/blob/', useSearchParams: () => new URLSearchParams() }))

import { RefSwitcher } from './ref-switcher'
import type { RepoHome, SelectedRef } from '@/lib/view'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const A = 'a'.repeat(40)
const ref = (refName: string) => ({ refName, refNameHash: '', state: { state: 'resolved', oid: A, author: 'O', createdAt: 1 } })
const MAIN = ref('refs/heads/main')
const home = { defaultBranch: 'main', branches: [MAIN, ref('refs/heads/dev')], tags: [ref('refs/tags/v1.0.0')] } as unknown as RepoHome
const current = { name: 'main', ref: MAIN, isTag: false } as unknown as SelectedRef

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  Element.prototype.scrollIntoView = () => undefined
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const open = async (): Promise<HTMLButtonElement> => {
  await act(async () => {
    root.render(<RefSwitcher home={home} addr={{ owner: 'alice', name: 'proj' } as never} current={current} path="src/a.rs" />)
  })
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]') as HTMLButtonElement
  await act(async () => trigger.click())
  return trigger
}

describe('RefSwitcher', () => {
  it('names the current ref on its trigger', async () => {
    const trigger = await open()
    expect(trigger.getAttribute('aria-label')).toBe('Switch branches or tags, currently main')
    expect(trigger.textContent).toBe('main')
  })

  it('says the other refs could not be read, and reads them again when asked', async () => {
    const onRetry = vi.fn()
    const part = { ...home, branches: [MAIN], tags: [], refsPartial: true, refsPending: true } as unknown as RepoHome
    const show = (h: RepoHome): Promise<void> => act(async () => root.render(<RefSwitcher home={h} addr={{ owner: 'alice', name: 'proj' } as never} current={current} onRetry={onRetry} />))
    await show(part)
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')?.click())
    expect(host.textContent).toContain('Loading the other branches and tags…')
    await show({ ...part, refsFailed: true })
    expect(host.textContent).toContain("Couldn't load the other branches and tags.")
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Try again')?.click())
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('links to every branch and every tag from its footer', async () => {
    await open()
    const links = [...host.querySelectorAll<HTMLAnchorElement>('[data-testid="ref-switcher-footer"] a')]
    expect(links.map((a) => a.textContent)).toEqual(['View all branches', 'View all tags'])
    expect(links[0]?.getAttribute('href')).toBe('/repo/branches/?owner=alice&name=proj')
    expect(links[1]?.getAttribute('href')).toBe('/repo/tags/?owner=alice&name=proj')
  })

  it('closes when a footer link is followed', async () => {
    await open()
    host.addEventListener('click', (e) => e.preventDefault())
    await act(async () => host.querySelector<HTMLAnchorElement>('[data-testid="ref-switcher-footer"] a')?.click())
    expect(host.querySelector('[role="listbox"]')).toBeNull()
  })
})

describe('RefSwitcher choosing a side of a comparison (w30)', () => {
  const pick = { label: 'Compare', hrefFor: (r: string) => `/compare?head=${r}` }
  const openPick = async (now: SelectedRef | null): Promise<HTMLButtonElement> => {
    await act(async () => root.render(<RefSwitcher home={home} addr={{ owner: 'alice', name: 'proj' } as never} current={now} pick={pick} />))
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]') as HTMLButtonElement
    await act(async () => trigger.click())
    return trigger
  }
  const type = async (text: string): Promise<HTMLInputElement> => {
    const box = host.querySelector<HTMLInputElement>('input[role="combobox"]') as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(box, text)
      box.dispatchEvent(new Event('input', { bubbles: true }))
    })
    return box
  }

  it('names the side, chosen or not, and links each branch and tag to its comparison', async () => {
    expect((await openPick(null)).getAttribute('aria-label')).toBe('Compare: choose a branch, tag or commit')
    const hrefs = [...host.querySelectorAll('[role="option"]')].map((o) => o.getAttribute('href'))
    expect(hrefs).toEqual(['/compare?head=main', '/compare?head=dev', '/compare?head=tags/v1.0.0'])
    expect(host.querySelector('[data-testid="ref-switcher-footer"]')).toBeNull()
  })

  it('takes what was typed when it is no branch or tag, with Enter too', async () => {
    await openPick(current)
    const box = await type('main~5')
    expect(host.querySelector('[data-testid="ref-typed"]')?.getAttribute('href')).toBe('/compare?head=main~5')
    await act(async () => box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(push).toHaveBeenLastCalledWith('/compare?head=main~5')
  })

  it('offers no typed entry for the exact name of a branch', async () => {
    await openPick(null)
    await type('dev')
    expect(host.querySelector('[data-testid="ref-typed"]')).toBeNull()
  })

  it('Enter takes the ref of exactly the typed name over an earlier partial match, and a commit id over a branch with it inside', async () => {
    const more = { ...home, branches: [ref('refs/heads/develop'), ref('refs/heads/dev'), ref('refs/heads/fix-1a2b3c4'), ref('refs/heads/nightly-20261224')], defaultBranch: 'develop' } as unknown as RepoHome
    await act(async () => root.render(<RefSwitcher home={more} addr={{ owner: 'alice', name: 'proj' } as never} current={null} pick={pick} />))
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]') as HTMLButtonElement
    for (const [text, chosen] of [['dev', 'dev'], ['1a2b3c4', '1a2b3c4'], ['20261224', 'nightly-20261224']] as const) {
      await act(async () => trigger.click())
      const box = await type(text)
      await act(async () => box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
      expect(push).toHaveBeenLastCalledWith(`/compare?head=${chosen}`)
      expect(document.activeElement).toBe(trigger)
    }
  })
})
