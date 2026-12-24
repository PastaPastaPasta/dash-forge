// @vitest-environment jsdom
/** Compare's pickers (w30): each changes its own side, Swap turns them round, and a sealed repo's names stay out of every link. */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const params: Record<string, string> = {}
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => undefined, replace: () => undefined }) }))
vi.mock('@/hooks/use-route', () => ({ usePathname: () => '/repo/compare/', useSearchParams: () => new URLSearchParams() }))
vi.mock('@/hooks/use-query-param', async (orig) => ({ ...(await orig<typeof import('@/hooks/use-query-param')>()), useParam: (k: string) => params[k] ?? '' }))
vi.mock('@/components/repo/browse-boundary', () => ({ BrowseBoundary: () => <div data-testid="compared" /> }))
vi.mock('@/components/repo/repo-scaffold', () => ({ RepoVerification: () => null }))

import type { RepoHome } from '@/lib/view'
import { forgetPrivateNav, sealRepoUrls } from '@/lib/view/private-nav'
import { CompareContent } from './compare-content'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ref = (refName: string) => ({ refName, refNameHash: '', state: { state: 'resolved', oid: 'a'.repeat(40), author: 'O', createdAt: 1 } })
const home = { repo: { repoId: 'R', name: 'p', visibility: 'public' }, defaultBranch: 'main', branches: [ref('refs/heads/main'), ref('refs/heads/dev'), ref('refs/heads/fix')], tags: [] } as unknown as RepoHome
const addr = { owner: 'o', name: 'p' }

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  Element.prototype.scrollIntoView = () => undefined
  for (const k of Object.keys(params)) delete params[k]
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
  forgetPrivateNav()
})
const render = (p: Record<string, string>): void => {
  Object.assign(params, p)
  act(() => root.render(<CompareContent home={home} addr={addr} />))
}
const query = (a: Element | null): Record<string, string> => Object.fromEntries(new URL(a?.getAttribute('href') ?? '', 'https://x.test').searchParams)
const options = (label: string): Record<string, string>[] => {
  act(() => el.querySelector<HTMLButtonElement>(`button[aria-label^="${label}:"]`)?.click())
  const all = [...el.querySelectorAll('[role="option"]')].map(query)
  act(() => el.querySelector<HTMLButtonElement>(`button[aria-label^="${label}:"]`)?.click())
  return all
}

describe('CompareContent', () => {
  it('with nothing chosen offers the other branches against the default one', () => {
    render({})
    expect(el.textContent).toContain('What do you want to compare with main?')
    expect([...el.querySelectorAll('[data-testid="compare-suggestions"] a')].map(query)).toEqual([
      { owner: 'o', name: 'p', base: 'main', head: 'dev' },
      { owner: 'o', name: 'p', base: 'main', head: 'fix' },
    ])
    expect(el.querySelector('[data-testid="compare-swap"]')).toBeNull()
  })

  it('a tag as the base still offers the branch of the same name', () => {
    Object.assign(params, { base: 'tags/main' })
    act(() => root.render(<CompareContent home={{ ...home, tags: [ref('refs/tags/main')] } as unknown as RepoHome} addr={addr} />))
    expect([...el.querySelectorAll('[data-testid="compare-suggestions"] a')].map((a) => a.textContent)).toEqual(['main', 'dev', 'fix'])
  })

  it('each picker changes its own side, and Swap turns them round', () => {
    render({ base: 'main', head: 'dev' })
    expect(options('Base').map((q) => [q['base'], q['head']])).toEqual([['main', 'dev'], ['dev', 'dev'], ['fix', 'dev']])
    expect(options('Compare').map((q) => [q['base'], q['head']])).toEqual([['main', 'main'], ['main', 'dev'], ['main', 'fix']])
    expect(query(el.querySelector('[data-testid="compare-swap"]'))).toMatchObject({ base: 'dev', head: 'main' })
    expect(el.querySelector('[data-testid="compared"]')).not.toBeNull()
  })

  it('names no branch of a sealed repo in any link', () => {
    sealRepoUrls(addr)
    render({ base: 'main', head: 'dev' })
    const links = [...options('Base'), ...options('Compare'), query(el.querySelector('[data-testid="compare-swap"]'))]
    expect(links).toHaveLength(7)
    for (const q of links) for (const side of ['base', 'head']) expect(['main', 'dev', 'fix']).not.toContain(q[side])
  })
})
