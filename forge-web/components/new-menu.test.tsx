// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const gate = vi.hoisted(() => ({ orgs: true }))
vi.mock('@/hooks/use-orgs', async (orig) => {
  const real = await orig<typeof import('@/hooks/use-orgs')>()
  return {
    ...real,
    get ORGS_ON() {
      return gate.orgs
    },
  }
})

const { NewMenu } = await import('./app-header')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  gate.orgs = true
})

function openMenu(): HTMLAnchorElement[] {
  act(() => root.render(<NewMenu />))
  act(() => (host.querySelector('button[aria-controls="new-panel"]') as HTMLButtonElement).click())
  return [...host.querySelectorAll<HTMLAnchorElement>('#new-panel a')]
}

it('New ▾ offers an organization, opening the Organizations page on its New organization step', () => {
  const links = openMenu()
  expect(links.map((a) => a.textContent)).toEqual([
    'RepositoryCreate a new repo',
    'Mirror a GitHub repoSync or copy from GitHub',
    'OrganizationOwn repos together with other members',
  ])
  expect(links[2]!.getAttribute('href')).toMatch(/^\/org\/?\?new=1$/)
  const stay = (e: Event): void => e.preventDefault()
  document.addEventListener('click', stay)
  act(() => links[2]!.click())
  document.removeEventListener('click', stay)
  expect(host.querySelector('#new-panel')).toBeNull()
})

it('where organizations are off (mainnet), New ▾ keeps only repositories', () => {
  gate.orgs = false
  const links = openMenu()
  expect(links.map((a) => a.textContent)).toEqual(['RepositoryCreate a new repo', 'Mirror a GitHub repoSync or copy from GitHub'])
})
