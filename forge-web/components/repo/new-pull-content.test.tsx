// @vitest-environment jsdom
/**
 * The new pull request form: Create is pressable from the start and names what is missing beside
 * the field, and what the form already explains (a base that is not a branch) keeps it off.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/link', async () => {
  const { forwardRef } = await import('react')
  return { default: forwardRef<HTMLAnchorElement, React.AnchorHTMLAttributes<HTMLAnchorElement>>((props, ref) => <a ref={ref} {...props} />) }
})
let search = ''
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: () => undefined, push: () => undefined }),
  usePathname: () => '/repo/pulls/new/',
  useSearchParams: () => new URLSearchParams(search),
}))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'devnet', status: { phase: 'ready' } }) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: 'alice', signer: {}, locked: false }) }))
vi.mock('@/hooks/use-repo-chrome', () => ({ useRepoWriteGeneration: () => 0, useViewerRole: () => ({ role: 'maintainer', known: true, failed: false, retry: () => {} }) }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ check: () => true, failed: (e: unknown) => String(e), disabledReason: null }) }))
vi.mock('@/hooks/use-first-write', () => ({ useFirstWrite: () => ({}) }))
vi.mock('@/hooks/use-dpns-name', () => ({ useDpnsName: () => null, useSettledDpnsName: () => null, useDpnsNames: () => new Map(), usePersonLabels: () => (id: string) => id }))
vi.mock('@/components/repo/fork-contribute', () => ({ contributeHref: () => '', forkHeadBranch: () => '', useForkParent: () => null }))
vi.mock('@/components/repo/issue-templates', () => ({ TemplatePicker: () => null, usePullTemplates: () => null }))
vi.mock('@/components/repo/code-owners', () => ({ CodeOwnerReviewers: () => null, useOwnerRequests: () => ({ requests: null, loading: false }) }))
vi.mock('@/components/repo/pull-diff', () => ({ ComparisonDiff: () => null }))
vi.mock('@/components/repo/push-branch-hint', () => ({ PushBranchHint: () => null }))
const created: { title: string }[] = []
vi.mock('@/lib/repo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/repo')>()),
  findForks: async () => [],
  createPatch: async (_sdk: unknown, _auth: unknown, _repo: unknown, input: { title: string }) => {
    created.push(input)
    return { documentId: 'P', number: 3 }
  },
}))

import type { RepoHome } from '@/lib/view'
import { NewPullContent } from './new-pull-content'

const branch = (name: string, oid: string) => ({ refName: `refs/heads/${name}`, state: { state: 'resolved', oid }, candidates: [] })
const HOME = {
  repo: { repoId: 'r', forge: { core: 'C', collab: 'L', group: 'G' }, ownerId: 'o', name: 'n', visibility: 'public' },
  description: '',
  config: null,
  defaultBranch: 'main',
  branches: [branch('main', 'a'.repeat(40)), branch('topic', 'b'.repeat(40)), branch('other', 'c'.repeat(40))],
} as unknown as RepoHome

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  sessionStorage.clear()
  search = ''
  created.length = 0
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
const create = (): HTMLButtonElement => [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Create pull request')!
const alerts = (): (string | null)[] => [...el.querySelectorAll('[role="alert"]')].map((a) => a.textContent)
const field = <T extends HTMLElement>(id: string): T => el.querySelector<T>(`#${id}`)!
function set(input: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
}
async function open(): Promise<void> {
  act(() => root.render(<NewPullContent home={HOME} addr={{ owner: 'o', name: 'n' }} />))
  await settle()
  await settle()
}

describe('New pull request: what is missing', () => {
  it('asks for a branch, then for a title, beside the field it focuses, and opens the PR once both are there', async () => {
    await open()
    expect(alerts()).toEqual([])
    await act(async () => create().click())
    expect(alerts()).toEqual(['Pick a branch to compare.'])
    expect(document.activeElement).toBe(field('pr-head'))
    expect(field('pr-head').getAttribute('aria-describedby')).toBe('pr-head-error')

    set(field<HTMLSelectElement>('pr-head'), 'r:refs/heads/topic')
    await settle()
    expect(alerts()).toEqual([])

    await act(async () => create().click())
    expect(alerts()).toEqual(['Add a title.'])
    expect(document.activeElement).toBe(field('pr-title'))
    expect(field('pr-title').getAttribute('aria-invalid')).toBe('true')
    expect(created).toEqual([])

    set(field<HTMLInputElement>('pr-title'), 'Better topic')
    expect(alerts()).toEqual([])
    await act(async () => create().click())
    await settle()
    expect(created.map((c) => c.title)).toEqual(['Better topic'])
  })

  it('stays off for a base that is not a branch and for the base compared with itself', async () => {
    search = 'base=gone&head=topic'
    await open()
    expect(create().disabled).toBe(true)
    set(field<HTMLSelectElement>('pr-base'), 'refs/heads/topic')
    await settle()
    expect(create().disabled).toBe(true)
    set(field<HTMLSelectElement>('pr-base'), 'refs/heads/main')
    await settle()
    expect(create().disabled).toBe(false)
  })
})
