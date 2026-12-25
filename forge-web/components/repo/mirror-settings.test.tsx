// @vitest-environment jsdom
/** Settings → General → Mirror: what a mirror copies, and its owner's way back to the setup wizard. */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const auth = vi.hoisted(() => ({ identity: 'OWNER' as string | null }))
const saved = vi.hoisted(() => ({ repoId: 'R' as string | null }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => auth }))
vi.mock('@/lib/mirror/progress', () => ({ loadMirrorProgress: async () => (saved.repoId === null ? null : { github: { owner: 'alice', name: 'secret' }, repo: { repoId: saved.repoId, name: 'tool' } }) }))

import type { RepoHome } from '@/lib/view'
import { MirrorCard } from './repo-settings-sections'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  saved.repoId = 'R'
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})
const render = (description: string, identity: string | null = 'OWNER', forkOf: string | null = null): Promise<void> => {
  auth.identity = identity
  return act(async () => root.render(<MirrorCard home={{ repo: { ownerId: 'OWNER', repoId: 'R' }, v2: { description, forkOf } } as unknown as RepoHome} />))
}
const setup = (): string | null | undefined => [...el.querySelectorAll('a')].find((a) => a.textContent === 'Mirror setup')?.getAttribute('href')

describe('MirrorCard', () => {
  it('names the source and gives its owner the setup saved in this browser', async () => {
    await render('Tool (mirror of github.com/alice/tool)')
    expect(el.textContent).toContain('Copies github.com/alice/tool')
    expect(setup()).toMatch(/^\/mirror\/?$/)
  })

  it.each([null, 'ANOTHER'])('offers no setup when this browser holds none for the repo (%s)', async (repoId) => {
    saved.repoId = repoId
    await render('Mirror of github.com/alice/tool')
    expect(el.textContent).toContain('Copies github.com/alice/tool')
    expect(setup()).toBeUndefined()
  })

  it('has no wizard for another maintainer, or a GitLab source', async () => {
    saved.repoId = null
    await render('Mirror of github.com/alice/tool', 'MAINTAINER')
    expect(el.textContent).toContain('Copies github.com/alice/tool')
    expect(setup()).toBeUndefined()
    await render('Mirror of gitlab.com/group/sub/tool')
    expect(el.textContent).toContain('Copies gitlab.com/group/sub/tool')
    expect(el.textContent).not.toContain('GitHub')
    expect(setup()).toBeUndefined()
  })

  it('is there for a private source, which only the saved answers name, and for its owner only', async () => {
    await render('')
    expect(el.textContent).toContain('Copies github.com/alice/secret')
    expect(setup()).toMatch(/^\/mirror\/?$/)
    await render('', 'MAINTAINER')
    expect(el.textContent).toBe('')
  })

  it('is absent from a repo that is no mirror, and from a fork of one', async () => {
    saved.repoId = null
    await render('A tool')
    expect(el.textContent).toBe('')
    await render('Mirror of github.com/alice/tool', 'OWNER', 'PARENT')
    expect(el.textContent).toBe('')
  })
})
