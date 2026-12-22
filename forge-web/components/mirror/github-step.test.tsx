// @vitest-environment jsdom
/**
 * The /mirror wizard's GitHub and rights steps (LEG-10, FEAT-18): the GitHub step checks the
 * repository and notes that LFS is not mirrored; the rights step shows the licence GitHub
 * detected, warns when there is none, and goes on only from its one "I have the right" button.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: answers.sdk, network: 'devnet' }) }))
vi.mock('@/lib/view/discovery', () => ({ MIRROR_NAMED_PAGES: 5, reposNamed: async () => answers.named }))

import type { GithubRepo } from '@/lib/mirror/wizard'

const answers = vi.hoisted(() => ({ next: null as unknown, checks: 0, sdk: null as unknown, named: { repos: [] as unknown[], more: false } }))
vi.mock('@/lib/mirror/wizard', async (orig) => ({
  ...(await orig<typeof import('@/lib/mirror/wizard')>()),
  checkGithubRepo: async () => {
    answers.checks++
    if (answers.next instanceof Error) throw answers.next
    return answers.next
  },
}))

const { GithubStep, RightsStep } = await import('./mirror-steps')
const { LFS_NOTE, RIGHTS_ACKNOWLEDGEMENT } = await import('@/lib/mirror/wizard')
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const repo = (over: Partial<GithubRepo> = {}): GithubRepo => ({
  owner: 'alice',
  name: 'project',
  description: 'A tool',
  defaultBranch: 'main',
  sizeKib: 120,
  archived: false,
  fork: false,
  htmlUrl: 'https://github.com/alice/project',
  license: 'MIT',
  ...over,
})

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  answers.checks = 0
  answers.sdk = null
  answers.named = { repos: [], more: false }
  window.history.replaceState(null, '', '/mirror/')
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const q = (id: string): HTMLElement | null => host.querySelector(`[data-testid="${id}"]`)

async function check(found: GithubRepo, onDone: (r: GithubRepo) => void = () => undefined, text = 'alice/project'): Promise<void> {
  answers.next = found
  await act(async () => {
    root.render(<GithubStep initial={null} onDone={onDone} />)
  })
  const input = host.querySelector<HTMLInputElement>('#mirror-github')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
}
const buttonNamed = (text: string): HTMLButtonElement => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!
async function rights(github: GithubRepo, onDone: (runner: unknown) => void = () => undefined): Promise<void> {
  await act(async () => root.render(<RightsStep github={github} initialRunner={null} onDone={onDone} />))
}

describe('GithubStep', () => {
  it('explains why the check waits for a repository name', async () => {
    await act(async () => root.render(<GithubStep initial={null} onDone={() => undefined} />))
    const button = buttonNamed('Check on GitHub')
    expect(button.disabled).toBe(true)
    expect(host.textContent).toContain('Enter owner/name or paste a public GitHub URL.')
  })

  it('clears Continue when the checked source changes and ignores late replies', async () => {
    const done = vi.fn()
    await check(repo(), done)
    const input = host.querySelector<HTMLInputElement>('#mirror-github')!
    const edit = (text: string): void => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    act(() => edit('bob/second'))
    expect(q('mirror-github-continue')).toBeNull()
    let reply!: (r: GithubRepo) => void
    answers.next = new Promise<GithubRepo>((resolve) => { reply = resolve })
    await act(async () => buttonNamed('Check on GitHub').click())
    act(() => edit('carol/third'))
    expect(buttonNamed('Check on GitHub').disabled).toBe(false)
    answers.next = repo({ owner: 'carol', name: 'third' })
    await act(async () => buttonNamed('Check on GitHub').click())
    await act(async () => reply(repo({ owner: 'bob', name: 'second' })))
    act(() => buttonNamed('Continue').click())
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ owner: 'carol', name: 'third' }))
  })

  it('shows the LFS note and goes on with Continue, leaving the rights to the next step', async () => {
    const done = vi.fn()
    await check(repo(), done)
    expect(host.textContent).toContain(LFS_NOTE)
    expect(q('mirror-rights')).toBeNull()
    expect(q('mirror-license')).toBeNull()
    await act(async () => buttonNamed('Continue').click())
    expect(done).toHaveBeenCalledOnce()
    expect(done.mock.calls[0]![0]).toMatchObject({ owner: 'alice', name: 'project' })
  })
})

describe('RightsStep', () => {
  it('shows the detected licence and the acknowledgement, and one button agrees', async () => {
    const done = vi.fn()
    await rights(repo(), done)
    expect(q('mirror-license')?.textContent).toContain('Licence detected by GitHub: MIT')
    expect(q('mirror-license')?.textContent).not.toMatch(/no licence/)
    expect(q('mirror-rights')?.textContent).toBe(RIGHTS_ACKNOWLEDGEMENT)
    expect(host.querySelector('input[type="checkbox"]')).toBeNull()
    await act(async () => host.querySelectorAll<HTMLInputElement>('input[name="mirror-runner"]')[0]!.click())
    await act(async () => buttonNamed('I have the right to copy it').click())
    expect(done).toHaveBeenCalledWith(null)
  })

  it('asks who maintains the source and chooses nothing for the person', async () => {
    const done = vi.fn()
    await rights(repo(), done)
    expect(q('mirror-runner')?.textContent).toContain('Do you maintain alice/project?')
    expect(q('mirror-runner')?.textContent).not.toContain('You maintain it')
    expect([...host.querySelectorAll<HTMLInputElement>('input[name="mirror-runner"]')].some((r) => r.checked)).toBe(false)
    await act(async () => buttonNamed('I have the right to copy it').click())
    expect(done).not.toHaveBeenCalled()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Say whether you maintain alice/project')
  })

  it('keeps an earlier answer of the source itself', async () => {
    const done = vi.fn()
    await act(async () => root.render(<RightsStep github={repo()} initialRunner={null} answered onDone={done} />))
    expect(host.querySelectorAll<HTMLInputElement>('input[name="mirror-runner"]')[0]!.checked).toBe(true)
    await act(async () => buttonNamed('I have the right to copy it').click())
    expect(done).toHaveBeenCalledWith(null)
  })

  it('warns when GitHub detects no licence', async () => {
    await rights(repo({ license: null }))
    expect(q('mirror-license')?.textContent).toContain('GitHub detects no licence for this repository')
  })

  it('warns about a licence it cannot name', async () => {
    await rights(repo({ license: 'Other' }))
    expect(q('mirror-license')?.textContent).toContain('a licence it cannot name')
  })

  it('says the same about a repository saved before the licence was read', async () => {
    const { license: _license, ...old } = repo()
    await rights(old)
    expect(q('mirror-license')?.textContent).toContain('checked before its licence was read')
    expect(q('mirror-license')?.textContent).not.toContain('detects no licence')
  })

  it('tells a person who is not the repository’s owner to mirror only what they may copy', async () => {
    await rights(repo())
    expect(q('mirror-license')?.textContent).toMatch(/Mirror a repository you own, or one whose licence lets you copy it/)
  })

  const fill = async (id: string, value: string): Promise<void> => {
    const input = host.querySelector<HTMLInputElement>(id)!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  it('runs the Action in a repository of your own, on the branch GitHub names', async () => {
    const done = vi.fn()
    await rights(repo(), done)
    await act(async () => host.querySelectorAll<HTMLInputElement>('input[name="mirror-runner"]')[1]!.click())
    await act(async () => buttonNamed('I have the right to copy it').click())
    expect(done).not.toHaveBeenCalled()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('owner/name')
    await fill('#mirror-runner-repo', 'https://github.com/bob/mirrors')
    answers.next = repo({ owner: 'bob', name: 'mirrors', defaultBranch: 'dev' })
    await act(async () => buttonNamed('I have the right to copy it').click())
    expect(done).toHaveBeenCalledWith({ owner: 'bob', name: 'mirrors', defaultBranch: 'dev' })
    expect(host.querySelector('#mirror-runner-branch')).toBeNull()
  })

  it('asks for the branch of a repository GitHub will not show', async () => {
    const { GithubCheckError } = await import('@/lib/mirror/wizard')
    const done = vi.fn()
    await rights(repo(), done)
    await act(async () => host.querySelectorAll<HTMLInputElement>('input[name="mirror-runner"]')[1]!.click())
    await fill('#mirror-runner-repo', 'bob/hidden')
    answers.next = new GithubCheckError('not-found', 'not found publicly')
    await act(async () => buttonNamed('I have the right to copy it').click())
    expect(done).not.toHaveBeenCalled()
    await fill('#mirror-runner-branch', 'trunk')
    await act(async () => buttonNamed('I have the right to copy it').click())
    expect(done).toHaveBeenCalledWith({ owner: 'bob', name: 'hidden', defaultBranch: 'trunk', hidden: true })
  })

  it('drops a lookup that answers after its name was edited', async () => {
    const done = vi.fn()
    let answer!: (r: unknown) => void
    answers.next = new Promise((r) => { answer = r })
    await rights(repo(), done)
    await act(async () => host.querySelectorAll<HTMLInputElement>('input[name="mirror-runner"]')[1]!.click())
    await fill('#mirror-runner-repo', 'bob/first')
    await act(async () => buttonNamed('I have the right to copy it').click())
    await fill('#mirror-runner-repo', 'bob/second')
    await act(async () => answer(repo({ owner: 'bob', name: 'first' })))
    expect(done).not.toHaveBeenCalled()
  })

  it('treats the source itself named as your own as the source', async () => {
    const done = vi.fn()
    await act(async () => root.render(<RightsStep github={repo()} initialRunner={{ owner: 'Alice', name: 'Project', defaultBranch: 'main' }} onDone={done} />))
    await act(async () => buttonNamed('I have the right to copy it').click())
    expect(done).toHaveBeenCalledWith(null)
  })

  it('offers no other repository for a private source, and its one button agrees', async () => {
    const done = vi.fn()
    await rights(repo({ private: true }), done)
    await act(async () => buttonNamed('I have the right to copy it').click())
    expect(done).toHaveBeenCalledWith(null)
    expect(host.querySelector('input[name="mirror-runner"]')).toBeNull()
    expect(q('mirror-license')).toBeNull()
  })
})

describe('GithubStep: the command line and URL prefill', () => {
  it('needs Continue but no rights checkbox on the CLI path', async () => {
    const done = vi.fn()
    await act(async () => root.render(<GithubStep initial={repo()} way="cli" onDone={done} />))
    expect(q('mirror-rights')).toBeNull()
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Continue')!
    expect(button.disabled).toBe(false)
    expect(done).not.toHaveBeenCalled()
    await act(async () => button.click())
    expect(done).toHaveBeenCalledWith(repo())
  })

  it('checks a URL prefill once, after progress settles, without answering', async () => {
    answers.next = repo()
    const done = vi.fn()
    await act(async () => root.render(<GithubStep initial={null} way="cli" prefill="alice/project" settled={false} onDone={done} />))
    expect(q('mirror-github-found')).toBeNull()
    expect(answers.checks).toBe(0)
    await act(async () => root.render(<GithubStep initial={null} way="cli" prefill="alice/project" settled onDone={done} />))
    expect(q('mirror-github-found')).not.toBeNull()
    expect(done).not.toHaveBeenCalled()
    expect(host.querySelector<HTMLInputElement>('#mirror-github')!.value).toBe('alice/project')
    await act(async () => root.render(<GithubStep initial={null} way="cli" prefill="alice/project" settled onDone={done} />))
    expect(answers.checks).toBe(1)
  })
})

describe('GithubStep: informational hints and private sources', () => {
  it('offers to switch to private mode when GitHub hides a repository', async () => {
    const { GithubCheckError } = await import('@/lib/mirror/wizard')
    answers.next = new GithubCheckError('not-found', 'not found publicly')
    const done = vi.fn()
    await act(async () => root.render(<GithubStep initial={null} way="cli" prefill="alice/private" onDone={done} />))
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Not found as a public repo. If it is private, continue as private')
    expect(host.querySelector('[role="alert"]')).toBeNull()
    const btn = host.querySelector<HTMLButtonElement>('[data-testid="mirror-github-as-private"]')!
    expect(btn).not.toBeNull()
    expect(btn.className).toContain('bg-forge-700')
    const checkBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('Check on GitHub'))!
    expect(checkBtn.className).not.toContain('bg-forge-700')
    await act(async () => btn.click())
    expect(host.querySelector('[data-testid="mirror-github-private"]')).not.toBeNull()
    const cont = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Continue')!
    await act(async () => cont.click())
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ owner: 'alice', name: 'private', private: true, defaultBranch: 'main' }))
  })

  it('does not suggest a typo when GitHub says the repository is private', async () => {
    const { GithubCheckError } = await import('@/lib/mirror/wizard')
    answers.next = new GithubCheckError('private', 'is not public')
    await act(async () => root.render(<GithubStep initial={null} way="cli" prefill="alice/private" onDone={() => undefined} />))
    expect(host.querySelector('[data-testid="mirror-github-as-private"]')).not.toBeNull()
    expect(host.textContent).not.toContain('check its owner and name')
    expect(host.textContent).toContain('This repo is private on GitHub.')
  })

  it('lets a user enter a private GitHub repository without calling GitHub anonymously', async () => {
    const done = vi.fn()
    await act(async () => root.render(<GithubStep initial={null} way="action" onDone={done} />))
    const radios = host.querySelectorAll<HTMLInputElement>('input[name="mirror-github-vis"]')
    await act(async () => radios[1]!.click())
    const input = host.querySelector<HTMLInputElement>('#mirror-github')!
    const branch = host.querySelector<HTMLInputElement>('#mirror-github-branch')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'acme/secret-app')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(branch, 'develop')
      branch.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(answers.checks).toBe(0)
    const summary = host.querySelector('[data-testid="mirror-github-private-summary"]')!
    expect(summary.className).not.toMatch(/verify/)
    expect(summary.querySelector('svg')).toBeNull()
    const submit = buttonNamed('Continue')
    expect(q('mirror-rights')).toBeNull()
    await act(async () => submit.click())
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ owner: 'acme', name: 'secret-app', private: true, defaultBranch: 'develop' }))
  })

  it.each([[1, false], [1, true], [2, false], [2, true]] as const)('shows %s mirror claims without blocking, partial=%s', async (count, more) => {
    answers.sdk = {}
    answers.named = { more, repos: Array.from({ length: count }, (_, i) => ({ key: `r${i}`, ownerId: `owner${i}`, slug: 'project', visibility: 'public', description: 'Mirror of github.com/alice/project' })) }
    await check(repo())
    expect(host.textContent).toContain(`${more ? 'At least ' : ''}${count} Forge ${count === 1 ? 'repo says it mirrors' : 'repos say they mirror'} github.com/alice/project`)
    expect(host.textContent).toContain('Anyone can keep their own copy.')
    expect(host.querySelector('a[href^="/github.com"]')?.getAttribute('href')).toMatch(/^\/github\.com\/?\?owner=alice&name=project$/)
  })
})


it('keeps text typed before progress settles instead of auto-checking the URL prefill', async () => {
  await act(async () => root.render(<GithubStep initial={null} prefill="alice/project" settled={false} onDone={() => undefined} />))
  const input = host.querySelector<HTMLInputElement>('#mirror-github')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'bob/typed')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => root.render(<GithubStep initial={null} prefill="alice/project" settled onDone={() => undefined} />))
  expect(input.value).toBe('bob/typed')
  expect(answers.checks).toBe(0)
})
