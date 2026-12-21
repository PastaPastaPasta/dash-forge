// @vitest-environment jsdom
/**
 * The header drawn before the repo resolves: on a boards page its Boards tab shows, current, from
 * the first paint, until this session knows the network has no boards; elsewhere it waits for that.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let pathname = '/repo/boards'
vi.mock('@/hooks/use-route', () => ({ usePathname: () => pathname }))
vi.mock('@/hooks/use-query-param', async (orig) => ({ ...(await orig<typeof import('@/hooks/use-query-param')>()), useParam: () => null }))
let deployed: boolean | undefined
vi.mock('@/hooks/use-board', () => ({ useKnownBoardsDeployed: () => deployed }))
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }))

const { RepoShellHeader } = await import('./repo-shell-header')

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  deployed = undefined
  globalThis.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as unknown as typeof ResizeObserver
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

const tabs = (): (string | null)[] => [...el.querySelectorAll('[data-repo-tab]')].map((t) => t.getAttribute('data-repo-tab'))

describe('RepoShellHeader', () => {
  it.each(['/repo/boards', '/repo/board'])('shows Boards as the current tab on %s before boards are known', (path) => {
    pathname = path
    act(() => root.render(<RepoShellHeader addr={{ owner: 'alice', name: 'project' }} />))
    expect(tabs()).toEqual(['code', 'issues', 'pulls', 'boards', 'releases'])
    expect(el.querySelector('[aria-current="page"]')?.getAttribute('data-repo-tab')).toBe('boards')
  })

  it('leaves Boards out on a boards page once the network is known to have none', () => {
    pathname = '/repo/boards'
    deployed = false
    act(() => root.render(<RepoShellHeader addr={{ owner: 'alice', name: 'project' }} />))
    expect(tabs()).toEqual(['code', 'issues', 'pulls', 'releases'])
  })

  it('leaves Boards out elsewhere until the network is known to have them', () => {
    pathname = '/repo/issues'
    act(() => root.render(<RepoShellHeader addr={{ owner: 'alice', name: 'project' }} />))
    expect(tabs()).toEqual(['code', 'issues', 'pulls', 'releases'])
  })
})
