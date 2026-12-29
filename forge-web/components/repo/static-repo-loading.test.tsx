// @vitest-environment jsdom
/** The exported repo page names the repo in the address before React starts, as the loading page does after. */

import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('@/hooks/use-route', () => ({ usePathname: () => '/repo/issues/', useSearchParams: () => new URLSearchParams() }))
import { StaticRepoLoading } from './repo-loading'
import { REPO_NAMES_SCRIPT } from './static-repo-names'

function visit(query: string): string {
  history.replaceState(null, '', `/repo/issues/?${query}`)
  document.body.innerHTML = renderToStaticMarkup(<StaticRepoLoading />)
  // jsdom runs no script set through innerHTML; a parsed page does.
  new Function(REPO_NAMES_SCRIPT)()
  return document.body.textContent ?? ''
}
afterEach(() => void (document.body.innerHTML = ''))

it('names the repo in the title and in the loading steps, with the page’s tab lit', () => {
  const text = visit('owner=%40alice&name=pocket-wallet')
  expect(document.querySelector('h1')?.textContent).toBe('alice/pocket-wallet')
  expect(text).toContain('Connecting to Dash Platform')
  expect(text).toContain('Looking up alice')
  expect(text).toContain('Finding pocket-wallet on Dash Platform')
  expect([...document.querySelectorAll('.border-forge-500')].map((t) => t.textContent)).toEqual(['Issues'])
  expect(document.querySelector('script')?.textContent).toBe(REPO_NAMES_SCRIPT)
})

it('shortens an identity id as the loading page does', () => {
  visit('owner=AyvEsSQfK5qBotCsi2gZpePa7DcniqWzZ281TaNsJGv7&name=x')
  expect(document.querySelector('h1')?.textContent).toBe('AyvEsSQ…sJGv7/x')
})

it('writes what the address holds as text, never as markup', () => {
  visit(`owner=${encodeURIComponent('<img src=x onerror=alert(1)>')}&name=${encodeURIComponent('<b>x</b>')}`)
  expect(document.querySelector('img, b')).toBeNull()
  expect(document.querySelector('h1')?.textContent).toBe('<img src=x onerror=alert(1)>/<b>x</b>')
})
