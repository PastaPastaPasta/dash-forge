// @vitest-environment jsdom
/** Settings → General → Mirror: what a mirror copies, and its owner's way back to the setup wizard. */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const auth = vi.hoisted(() => ({ identity: 'OWNER' as string | null }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => auth }))

import type { RepoHome } from '@/lib/view'
import { MirrorCard } from './repo-settings-sections'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})
const render = (description: string, identity: string | null = 'OWNER', forkOf: string | null = null): void => {
  auth.identity = identity
  act(() => root.render(<MirrorCard home={{ repo: { ownerId: 'OWNER' }, v2: { description, forkOf } } as unknown as RepoHome} />))
}
const setup = (): string | null | undefined => [...el.querySelectorAll('a')].find((a) => a.textContent === 'Mirror setup')?.getAttribute('href')

describe('MirrorCard', () => {
  it('names the source and gives its owner the wizard for it', () => {
    render('Tool (mirror of github.com/alice/tool)')
    expect(el.textContent).toContain('Copies github.com/alice/tool')
    expect(setup()).toMatch(/^\/mirror\/?\?repo=alice%2Ftool$/)
  })

  it('has no wizard for another maintainer, or for a source it cannot set up', () => {
    render('Mirror of github.com/alice/tool', 'MAINTAINER')
    expect(el.textContent).toContain('Copies github.com/alice/tool')
    expect(setup()).toBeUndefined()
    render('Mirror of gitlab.com/group/sub/tool')
    expect(el.textContent).toContain('Copies gitlab.com/group/sub/tool')
    expect(el.textContent).not.toContain('GitHub')
    expect(setup()).toBeUndefined()
  })

  it('is absent from a repo that is no mirror, and from a fork of one', () => {
    render('A tool')
    expect(el.textContent).toBe('')
    render('Mirror of github.com/alice/tool', 'OWNER', 'PARENT')
    expect(el.textContent).toBe('')
  })
})
