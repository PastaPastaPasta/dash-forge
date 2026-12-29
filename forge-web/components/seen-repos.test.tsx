// @vitest-environment jsdom
/** Last-seen cards give way to a list's own once, and never come back over them. */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ACTIVE_NETWORK } from '@/lib/constants'

vi.mock('@/components/ui/states', () => ({ useSlow: () => false }))

import { SeenCards, SeenNote, useSeenRepos } from './seen-repos'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const CARD = { key: 'K', ownerId: 'O', name: 'old', slug: 'old', description: '', createdAt: 1, visibility: 'public' }

function List({ settled }: { settled: boolean }): JSX.Element {
  const seen = useSeenRepos('active', settled)
  return (
    <section>
      {seen !== null ? (
        <>
          <SeenNote at={seen.at} checking />
          <SeenCards checking>
            <p data-repo-key="K">
              <a href="/same">seen card</a>
            </p>
          </SeenCards>
        </>
      ) : settled ? (
        <>
          <p data-repo-key="other">
            <a href="/same">other card</a>
          </p>
          <p data-repo-key="K">
            <a href="/same">live card</a>
          </p>
        </>
      ) : (
        'reading more'
      )}
    </section>
  )
}

let host: HTMLDivElement
let root: Root
const show = (settled: boolean): void => act(() => root.render(<List settled={settled} />))

beforeEach(() => {
  localStorage.setItem(`forge.seenRepos.v1:${ACTIVE_NETWORK.key}:active`, JSON.stringify({ at: Date.now() - 60_000, repos: [CARD] }))
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  localStorage.clear()
})

describe('last-seen cards', () => {
  it('show under their note until the list is in, and stay away while it reads again', () => {
    show(false)
    expect(host.textContent).toContain('Last seen')
    expect(host.textContent).toContain('seen card')
    show(true)
    expect(host.textContent).toBe('other cardlive card')
    show(false)
    expect(host.textContent).toBe('reading more')
  })

  it('are not shown over a list that is already in', () => {
    show(true)
    expect(host.textContent).toBe('other cardlive card')
    show(false)
    expect(host.textContent).toBe('reading more')
  })

  it('hand the reader on to the same repo’s live card', async () => {
    show(false)
    host.querySelector('a')!.focus()
    show(true)
    await act(() => new Promise((r) => requestAnimationFrame(() => r(undefined))))
    expect(document.activeElement?.textContent).toBe('live card')
  })
})
