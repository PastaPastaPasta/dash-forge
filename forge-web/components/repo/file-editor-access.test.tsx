// @vitest-environment jsdom
/** /repo/edit and /repo/new for a viewer who cannot write yet: a way on, never only a refusal (w30). */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const auth = { identity: null as string | null, locked: false, resuming: false }
const view = { asPublic: false }
const viewer = { role: null as string | null }
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => undefined, replace: () => undefined }) }))
vi.mock('@/hooks/use-route', () => ({ usePathname: () => '/repo/edit/', useSearchParams: () => new URLSearchParams() }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => auth }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: null, ready: false, network: 'testnet' }) }))
vi.mock('@/hooks/use-repo-chrome', () => ({ useViewerRole: () => ({ role: viewer.role, known: true }) }))
vi.mock('@/components/sign-in-button', () => ({ SignInButton: () => <button type="button">{auth.locked ? 'Unlock' : 'Sign in'}</button> }))

vi.mock('@/hooks/use-public-view', () => ({ usePublicView: () => [view.asPublic, () => undefined] }))

import type { RepoHome } from '@/lib/view'
import { FileEditor } from './file-editor'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const main = { refName: 'refs/heads/main', refNameHash: '', state: { state: 'resolved', oid: 'a'.repeat(40), author: 'O', createdAt: 1 } }
const home = (archived = false, visibility = 'public'): RepoHome =>
  ({
    repo: { repoId: 'R', ownerId: 'O', name: 'proj', visibility, forge: {} },
    config: { archived, protectedPatterns: [] },
    defaultBranch: 'main',
    branches: [main],
    tags: [],
  }) as unknown as RepoHome

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  Object.assign(auth, { identity: null, locked: false, resuming: false })
  viewer.role = null
  view.asPublic = false
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})
const render = (mode: 'edit' | 'new', of = home(), refParam = ''): void =>
  act(() => root.render(<FileEditor mode={mode} home={of} addr={{ owner: 'o', name: 'proj' } as never} initialPath={mode === 'edit' ? 'a.js' : ''} refParam={refParam} />))
const buttons = (): (string | undefined)[] => [...el.querySelectorAll('button, a')].map((b) => b.textContent?.trim())

describe('FileEditor without write access', () => {
  it('signed out: asks to sign in, not "Cannot edit file"', () => {
    render('edit')
    expect(el.textContent).toContain('Sign in to edit this file')
    expect(buttons()).toEqual(['Sign in', 'Back to file'])
    render('new')
    expect(el.textContent).toContain('Sign in to add a file')
  })

  it('a locked session: asks to unlock; one still being picked up says neither', () => {
    auth.locked = true
    render('edit')
    expect(el.textContent).toContain('Unlock to edit this file')
    expect(buttons()).toEqual(['Unlock', 'Back to file'])
    auth.resuming = true
    render('edit')
    expect(el.textContent).toContain('Checking permissions')
  })

  it('signed in without push access: back to the file, whose Edit opens their fork', () => {
    auth.identity = 'ME'
    render('edit')
    expect(el.textContent).toContain('Suggest a change')
    expect(buttons()).toEqual(['Open the file'])
  })

  it('a member viewing as the public is not told to sign in', () => {
    view.asPublic = true
    render('edit')
    expect(el.textContent).toContain('Cannot edit file')
  })

  it('a tag or a commit asks for a branch, not a sign-in that would be refused next', () => {
    render('edit', { ...home(), tags: [{ ...main, refName: 'refs/tags/v1' }] } as unknown as RepoHome, 'tags/v1')
    expect(el.textContent).toContain('Switch to a branch to edit files.')
    render('edit', home(), 'b'.repeat(40))
    expect(el.textContent).toContain('Switch to a branch to edit files.')
  })

  it('keeps the plain refusal where nothing would open the editor', () => {
    render('edit', home(true))
    expect(el.textContent).toContain('Cannot edit file')
    auth.identity = 'ME'
    render('new')
    expect(el.textContent).toContain('Cannot create file')
    viewer.role = 'triage'
    render('edit')
    expect(el.textContent).toContain('Your role cannot edit files in this repo.')
  })
})
