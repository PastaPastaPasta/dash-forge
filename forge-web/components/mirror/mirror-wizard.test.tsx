// @vitest-environment jsdom
/**
 * The runner key's `dfk1:` value is held only for the identity it was made on: a switch (or a
 * sign-out) drops the value itself, so switching back does not bring it back, not even for one
 * render. A key that finishes after a switch leaves the page alone and is recorded (without
 * its value) in its own identity's saved progress.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MirrorProgress } from '@/lib/mirror/progress'
import { FIAT_RATES_KEY, FIAT_SETTINGS_KEY } from '@/lib/fiat/store'

type OnCreated = (r: unknown, value: string) => void

const { landed, A, B, FORGE, auth, created, shownTo, saves, ack, savedAnswers } = vi.hoisted(() => ({
  landed: { current: null as ((at: number) => void) | null, writing: null as ((w: boolean) => void) | null },
  A: 'IdentityAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  B: 'IdentityBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
  FORGE: { core: 'CoreContract111', collab: 'CollabContract111', community: 'CommunityContract111', group: 'Group111' },
  auth: { identity: null as string | null, resuming: false },
  // Whether the saved record has the rights acknowledgement (a record saved before it has none).
  ack: { value: true },
  savedAnswers: { patch: {} as Partial<MirrorProgress>, realGithub: false },
  // The last onCreated each identity's key step was rendered with (a key made in flight).
  created: {} as Record<string, OnCreated>,
  // Every render of the key step that was handed the value, by identity.
  shownTo: [] as string[],
  // Every saveMirrorProgress call: [identity, progress].
  saves: [] as [string, unknown][],
}))
const FAKE_KEY = 'dfk1:testnet:fake-runner-key-not-real'
const RECORD = { keyId: 3, budgetCredits: '1', expiresAt: 0, saved: false }

vi.mock('@/lib/constants', async (importOriginal) => {
  const m = await importOriginal<typeof import('@/lib/constants')>()
  return { ...m, ACTIVE_NETWORK: { ...m.ACTIVE_NETWORK, v2: FORGE } }
})
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => auth }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: null }) }))
vi.mock('@/lib/mirror/cost', async (orig) => ({ ...(await orig<typeof import('@/lib/mirror/cost')>()), githubActivity: () => new Promise(() => {}) }))
vi.mock('@/lib/mirror/wizard', async (orig) => ({
  ...(await orig<typeof import('@/lib/mirror/wizard')>()),
  checkGithubRepo: async ({ owner, name }: { owner: string; name: string }) => ({ owner, name, defaultBranch: 'main', description: '', sizeKib: 1, archived: false, fork: false, htmlUrl: '' }),
}))
vi.mock('@/hooks/use-storage-config', () => ({ useStorageConfig: () => ({ config: null, needsUnlock: false }) }))
vi.mock('@/lib/mirror/progress', async (importOriginal) => {
  const m = await importOriginal<typeof import('@/lib/mirror/progress')>()
  // Every identity has answered up to the key step.
  const saved: MirrorProgress = {
    ...m.EMPTY_PROGRESS,
    way: 'action',
    actionLater: false,
    github: { owner: 'octo', name: 'repo', sizeKib: 1, description: '', defaultBranch: 'main', archived: false, fork: false, htmlUrl: '' } as MirrorProgress['github'],
    repo: { name: 'repo', repoId: 'Repo111' } as MirrorProgress['repo'],
    storage: 'platform',
    startedAt: 1,
  }
  return {
    ...m,
    loadMirrorProgress: async () => ({ ...saved, rightsAcknowledged: ack.value, ...savedAnswers.patch }),
    saveMirrorProgress: async (_net: string, id: string, p: MirrorProgress) => void saves.push([id, p]),
  }
})
vi.mock('@/components/mirror/mirror-steps', async (orig) => {
  const original = await orig<typeof import('@/components/mirror/mirror-steps')>()
  return {
    ...original,
    storageChoice: () => ({ ok: true, kind: 'platform' }),
    GithubStep: (props: Parameters<typeof original.GithubStep>[0]) => savedAnswers.realGithub ? <original.GithubStep {...props} /> : (
      <button data-testid="github-answer" data-way={props.way} onClick={() => props.onDone(props.initial ?? { owner: 'octo', name: 'repo', sizeKib: 1, description: '', defaultBranch: 'main', archived: false, fork: false, htmlUrl: '' })}>Answer GitHub</button>
    ),
    RepoStep: () => null,
    StorageStep: () => null,
    WorkflowStep: () => null,
    WaitStep: ({ onMirrored }: { onMirrored: (at: number) => void }) => {
      landed.current = onMirrored
      return null
    },
    KeyStep: ({ identity, record, secret, onCreated, onWriting }: { identity: string; record: { keyId: number } | null; secret: string | null; onCreated: OnCreated; onWriting: (w: boolean) => void }) => {
      landed.writing = onWriting
      created[identity] = onCreated
      if (secret !== null) shownTo.push(identity)
      return <div data-testid="key-step" data-has-secret={secret !== null} data-key-id={record?.keyId ?? ''} />
    },
  }
})

const { MirrorWizard } = await import('./mirror-wizard')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await act(async () => Promise.resolve())
}
async function renderAs(identity: string | null): Promise<void> {
  auth.identity = identity
  act(() => root.render(<MirrorWizard />))
  await flush()
}
const keyStep = (): HTMLElement => host.querySelector<HTMLElement>('[data-testid="key-step"]')!
const hasSecret = (): string | undefined => keyStep().dataset['hasSecret']

beforeEach(() => {
  vi.useFakeTimers()
  savedAnswers.realGithub = false
  window.history.replaceState({ __NA: true, tree: 'router-tree' }, '', '/mirror/')
  auth.resuming = false
  savedAnswers.patch = {}
  ack.value = true
  shownTo.length = 0
  saves.length = 0
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('MirrorWizard: the runner key value', () => {
  it('shows the saved key budget as a fiat bound in the completed step summary', async () => {
    localStorage.setItem(FIAT_RATES_KEY, JSON.stringify({ v: 1, source: 'ctx', fetchedAt: Date.now(), rates: { USD: 40 } }))
    localStorage.setItem(FIAT_SETTINGS_KEY, JSON.stringify({ v: 1, enabled: true, currency: 'USD' }))
    window.dispatchEvent(new StorageEvent('storage', { key: FIAT_SETTINGS_KEY }))
    window.dispatchEvent(new StorageEvent('storage', { key: FIAT_RATES_KEY }))
    savedAnswers.patch = { runnerKey: { ...RECORD, budgetCredits: '50000000000', saved: true } }
    await renderAs(A)
    const summary = host.querySelector('[data-testid="mirror-step-key"]')!
    expect(summary.textContent).toContain('Key 3: 0.5 DASH (≤ $20.00 on mainnet) until')
    expect(summary.querySelector('button')?.getAttribute('aria-label')).toBe('Change: A runner key for the Action')
  })

  it('is dropped on an identity switch, and switching back does not restore it', async () => {
    await renderAs(A)
    act(() => created[A]!(RECORD, FAKE_KEY))
    expect(hasSecret()).toBe('true')
    shownTo.length = 0

    await renderAs(B)
    expect(hasSecret()).toBe('false')
    await renderAs(A)
    expect(hasSecret()).toBe('false')
    expect(shownTo).toEqual([])
  })

  it('arriving after a switch: B is untouched, A gets the record (never the value)', async () => {
    await renderAs(A)
    const inFlight = created[A]!
    await renderAs(B)
    await act(async () => inFlight(RECORD, FAKE_KEY))
    await flush()
    expect(keyStep().dataset['keyId']).toBe('')
    expect(hasSecret()).toBe('false')
    expect(saves).toEqual([[A, expect.objectContaining({ runnerKey: RECORD, storage: 'platform', github: expect.objectContaining({ owner: 'octo' }) })]])
    expect(JSON.stringify(saves)).not.toContain(FAKE_KEY)

    await renderAs(A)
    expect(hasSecret()).toBe('false')
    expect(shownTo).toEqual([])
  })

  it('arriving after sign-out: the signed-out page is untouched, A gets the record', async () => {
    await renderAs(A)
    const inFlight = created[A]!
    await renderAs(null)
    await act(async () => inFlight(RECORD, FAKE_KEY))
    await flush()
    expect(host.querySelector('[data-testid="key-step"]')).toBeNull()
    // Merged into A's own saved answers, not written over them from the signed-out page's.
    expect(saves).toEqual([[A, expect.objectContaining({ runnerKey: RECORD, storage: 'platform' })]])
  })

  it('is dropped on sign-out', async () => {
    await renderAs(A)
    act(() => created[A]!(RECORD, FAKE_KEY))
    shownTo.length = 0
    await renderAs(null)
    await renderAs(A)
    expect(hasSecret()).toBe('false')
    expect(shownTo).toEqual([])
  })
})

describe('MirrorWizard: the rights acknowledgement (LEG-10)', () => {
  it('holds every step after the rights back for a record saved without it', async () => {
    ack.value = false
    await renderAs(A)
    expect(host.querySelector('[data-testid="key-step"]')).toBeNull()
    // The rights step is the open one, not the key step the record's other answers point at.
    expect(host.querySelector('[data-testid="mirror-step-github"]')?.getAttribute('data-state')).toBe('done')
    expect(host.querySelector('[data-testid="mirror-step-rights"]')?.getAttribute('data-state')).toBe('active')
  })

  it('one button agrees, and can name a repository of your own to run the Action in', async () => {
    ack.value = false
    await renderAs(A)
    expect(host.querySelector('[data-testid="mirror-rights"]')?.textContent).toContain('I have the right to copy')
    await act(async () => host.querySelectorAll<HTMLInputElement>('input[name="mirror-runner"]')[1]!.click())
    const input = host.querySelector<HTMLInputElement>('#mirror-runner-repo')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'me/runner')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => button('I have the right to copy it').click())
    await flush()
    expect(saves.at(-1)?.[1]).toMatchObject({ rightsAcknowledged: true, runner: { owner: 'me', name: 'runner', defaultBranch: 'main' } })
    expect(state('rights')).toBe('done')
    expect(host.querySelector('[data-testid="mirror-step-rights"]')?.textContent).toContain('me/runner')
    expect(state('key')).toBe('active')
  })

  it('goes on to the answered steps once it is there', async () => {
    await renderAs(A)
    expect(host.querySelector('[data-testid="key-step"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="mirror-step-github"]')?.getAttribute('data-state')).toBe('done')
  })

  it('Change on the set-up step of an older Later record sets the Action up', async () => {
    savedAnswers.patch = { actionLater: true, workflowAdded: true }
    await renderAs(A)
    expect(state('setup')).toBe('done')
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Change: Set it up"]')!.click())
    expect(saves.at(-1)?.[1]).toMatchObject({ actionLater: false })
  })

  it('an older Later record without a Forge repository is set up afresh', async () => {
    savedAnswers.patch = { actionLater: true, repo: null }
    await renderAs(A)
    expect(state('setup')).toBe('active')
    expect(state('repo')).toBe('active')
    expect(host.querySelector('[data-testid="mirror-ready"]')).toBeNull()
  })
})

const button = (text: string): HTMLButtonElement => [...host.querySelectorAll('button')].find((b) => b.textContent === text)!
const state = (id: string): string | null | undefined => host.querySelector(`[data-testid="mirror-step-${id}"]`)?.getAttribute('data-state')

describe('MirrorWizard: paths', () => {
  it('starts with the GitHub question, and the CLI behind a link works without signing in', async () => {
    await renderAs(null)
    expect(state('github')).toBe('active')
    expect(state('rights')).toBe('todo')
    expect(host.querySelector('[data-testid="github-answer"]')?.getAttribute('data-way')).toBe('action')
    await act(async () => button('Use the command line instead').click())
    expect(state('github')).toBe('active')
    expect(state('rights')).toBeUndefined()
    await act(async () => button('Answer GitHub').click())
    expect(state('cli')).toBe('active')
    expect(host.querySelector('[data-testid="mirror-signin"]')).toBeNull()
    expect(host.textContent).toContain('What you need')
    await act(async () => vi.advanceTimersByTime(300))
    expect(window.location.search).toContain('way=cli')
    expect(saves).toEqual([])
  })

  it('keeps a GitHub address prefill in the URL until a way is chosen', async () => {
    window.history.replaceState({ __NA: true, tree: 'router-tree' }, '', '/mirror/?repo=octo/repo')
    await renderAs(null)
    await act(async () => vi.advanceTimersByTime(300))
    expect(state('github')).toBe('active')
    expect(new URLSearchParams(window.location.search).get('repo')).toBe('octo/repo')
  })

  it('restores CLI URL settings and still waits for the GitHub answer', async () => {
    window.history.replaceState({ __NA: true, tree: 'router-tree' }, '', '/mirror/?way=cli&repo=octo/repo&name=my-copy&collab=1&cap=0.5')
    await renderAs(null)
    expect(state('github')).toBe('active')
    expect(state('cli')).toBe('todo')
    await act(async () => button('Answer GitHub').click())
    expect(host.textContent).toContain('--repo my-copy --sync all --max-spend 0.5 --state my-copy.sync.json')
    expect(host.textContent).toContain('--budget 0.5')
    await act(async () => button('Start over').click())
    expect(window.location.search).toBe('')
    expect(state('github')).toBe('active')
    expect(state('rights')).toBe('todo')
  })

  it('holds URL choices until auth has finished resuming and gives saved answers precedence', async () => {
    auth.resuming = true
    window.history.replaceState({ __NA: true, tree: 'router-tree' }, '', '/mirror/?way=cli&repo=other/source')
    await renderAs(null)
    expect(state('github')).toBe('active')
    await renderAs(A)
    expect(state('key')).toBe('active')
    expect(state('cli')).toBeUndefined()
    expect(host.textContent).toContain('github.com/octo/repo')
  })

  it('switching CLI to the Action asks for rights, and switching back keeps GitHub done', async () => {
    window.history.replaceState({ __NA: true, tree: 'router-tree' }, '', '/mirror/?way=cli')
    await renderAs(null)
    await act(async () => button('Answer GitHub').click())
    await act(async () => button('Keep it in sync automatically with a GitHub Action instead.').click())
    expect(state('github')).toBe('done')
    expect(state('rights')).toBe('active')
    await act(async () => button('Use the command line instead').click())
    expect(state('github')).toBe('done')
    expect(state('cli')).toBe('active')
  })

  it('opens the set-up step at its first unanswered task, with nothing to put off', async () => {
    await renderAs(A)
    expect(state('setup')).toBe('active')
    expect(state('repo')).toBe('done')
    expect(state('key')).toBe('active')
    expect(state('workflow')).toBe('todo')
    expect(state('wait')).toBe('todo')
    expect(host.textContent).not.toContain('Not now')
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Change: Your Forge repository"]')!.click())
    expect(state('setup')).toBe('active')
    expect(state('repo')).toBe('active')
    expect(state('key')).toBe('todo')
  })
})

describe('MirrorWizard: Action timing and pending CLI source', () => {
  it('does not save an empty default name before the URL source is answered', async () => {
    window.history.replaceState({ __NA: true, tree: 'router-tree' }, '', '/mirror/?way=cli&repo=octo/repo')
    await renderAs(null)
    await act(async () => vi.advanceTimersByTime(300))
    expect(new URLSearchParams(window.location.search).has('name')).toBe(false)
    expect(new URLSearchParams(window.location.search).get('repo')).toBe('octo/repo')
    await act(async () => button('Answer GitHub').click())
    await act(async () => vi.advanceTimersByTime(300))
    expect(new URLSearchParams(window.location.search).get('name')).toBe('repo')
  })

  it('a mirror an older page left for later shows its ready card, and Set up the Action resumes', async () => {
    savedAnswers.patch = { actionLater: true }
    await renderAs(A)
    expect(host.querySelector('[data-testid="mirror-ready"]')).not.toBeNull()
    expect(state('setup')).toBe('done')
    expect(state('wait')).toBeUndefined()
    expect(host.textContent).toContain(`--repo ${A}/repo`)
    expect(host.textContent).not.toContain('Setup still to sign here')
    await act(async () => button('Set up the Action').click())
    expect(state('key')).toBe('active')
    expect(host.querySelector('[data-testid="mirror-ready"]')).toBeNull()
    expect(host.textContent).toContain('Setup still to sign here (not the mirror)')
  })
})


describe('MirrorWizard: identity and URL boundaries', () => {
  it('signing out of the Action drops URL answers and leaves the GitHub box empty', async () => {
    window.history.replaceState({ __NA: true }, '', '/mirror/?way=action&repo=octo/repo&name=old&cap=3&collab=1&keep=yes')
    await renderAs(A)
    expect(state('key')).toBe('active')
    await renderAs(null)
    expect(state('github')).toBe('active')
    expect(window.location.search).toBe('?keep=yes')
    savedAnswers.realGithub = true
    await renderAs(null)
    expect(host.querySelector<HTMLInputElement>('#mirror-github')!.value).toBe('')
    savedAnswers.realGithub = false
    await renderAs(null)
    await act(async () => button('Use the command line instead').click())
    await act(async () => button('Answer GitHub').click())
    expect(host.querySelector<HTMLInputElement>('#mirror-cli-name')!.value).toBe('repo')
    // A new mirror's cap is sized for storage of your own (a tiny repo: the 0.1 floor).
    expect(host.querySelector<HTMLInputElement>('#mirror-cli-cap')!.value).toBe('0.1')
    expect(host.querySelector<HTMLInputElement>('[data-testid="mirror-cli"] input[type="checkbox"]')!.checked).toBe(false)
  })

  it('a direct switch uses only the new identity’s saved answers', async () => {
    window.history.replaceState({ __NA: true }, '', '/mirror/?way=action&repo=octo/repo&cap=3')
    await renderAs(A)
    savedAnswers.patch = { way: 'cli', github: { owner: 'bob', name: 'other', sizeKib: 1, description: '', defaultBranch: 'main', archived: false, fork: false, htmlUrl: '' } }
    await renderAs(B)
    expect(state('cli')).toBe('active')
    expect(host.textContent).toContain('github.com/bob/other')
    expect(host.textContent).not.toContain('github.com/octo/repo')
    // A new mirror's cap is sized for storage of your own (a tiny repo: the 0.1 floor).
    expect(host.querySelector<HTMLInputElement>('#mirror-cli-cap')!.value).toBe('0.1')
  })

  it('keeps a signed-out person’s answers when they sign in', async () => {
    await renderAs(null)
    await act(async () => button('Use the command line instead').click())
    await act(async () => button('Answer GitHub').click())
    savedAnswers.patch = { github: null }
    await renderAs(A)
    expect(state('cli')).toBe('active')
    expect(host.textContent).toContain('github.com/octo/repo')
  })

  it('offers no Not now when the mirror is live', async () => {
    savedAnswers.patch = { runnerKey: { keyId: -1, saved: true, budgetCredits: '0', expiresAt: 0 }, workflowAdded: true, mirroredAt: 123 }
    await renderAs(A)
    expect(state('wait')).toBe('done')
    expect(host.textContent).not.toContain('Not now')
    // The mirror comes before the answers that made it.
    expect([...host.querySelectorAll('ol[aria-label="Mirror setup steps"] > li')].map((li) => li.getAttribute('data-testid'))).toEqual(
      ['wait', 'github', 'rights', 'storage', 'setup'].map((s) => `mirror-step-${s}`),
    )
  })

  const FINISHED = { runnerKey: { keyId: -1, saved: true, budgetCredits: '0', expiresAt: 0 }, workflowAdded: true, mirroredAt: 123 }
  it('a link to mirror another repository starts it over a finished mirror, whose record stays until it is answered', async () => {
    window.history.replaceState({ __NA: true }, '', '/mirror/?repo=alice/new')
    savedAnswers.patch = FINISHED
    savedAnswers.realGithub = true
    await renderAs(A)
    expect(state('wait')).toBe('todo')
    expect(state('github')).toBe('active')
    expect(host.querySelector<HTMLInputElement>('#mirror-github')!.value).toBe('alice/new')
    expect(window.location.search).toBe('?repo=alice/new')
    expect(saves).toEqual([])
    await act(async () => button('Continue').click())
    expect(state('rights')).toBe('active')
    expect(host.textContent).toContain('github.com/alice/new')
  })

  it('a link to the repository already mirrored opens that mirror', async () => {
    window.history.replaceState({ __NA: true }, '', '/mirror/?repo=Octo/Repo')
    savedAnswers.patch = FINISHED
    await renderAs(A)
    expect(state('wait')).toBe('done')
  })

  it('a link over an unfinished setup asks first, and keeps the setup unless told otherwise', async () => {
    window.history.replaceState({ __NA: true }, '', '/mirror/?repo=alice/new')
    savedAnswers.realGithub = true
    await renderAs(A)
    expect(state('key')).toBe('active')
    expect(host.querySelector('[data-testid="mirror-other-asked"]')?.textContent).toContain('You are still setting up github.com/octo/repo.')
    await act(async () => button('Mirror alice/new instead').click())
    await flush()
    expect(state('github')).toBe('active')
    expect(host.querySelector<HTMLInputElement>('#mirror-github')!.value).toBe('alice/new')
    expect(host.querySelector('[data-testid="mirror-other-asked"]')).toBeNull()
  })

  it('asks before a link replaces an Action setup last seen on the command-line path', async () => {
    window.history.replaceState({ __NA: true }, '', '/mirror/?repo=alice/new')
    savedAnswers.patch = { way: 'cli', runnerKey: { ...RECORD, saved: true }, workflowAdded: true }
    await renderAs(A)
    expect(host.querySelector('[data-testid="mirror-other-asked"]')).not.toBeNull()
    expect(state('cli')).toBe('active')
    expect(saves).toEqual([])
  })

  it('uses a command-line link’s settings for the repository it names only', async () => {
    const link = '?way=cli&repo=alice/new&name=new-copy&cap=9&collab=1'
    window.history.replaceState({ __NA: true }, '', `/mirror/${link}`)
    savedAnswers.patch = { way: 'cli' }
    savedAnswers.realGithub = true
    await renderAs(A)
    await act(async () => vi.advanceTimersByTime(400))
    expect(host.textContent).toContain('dg import github.com/octo/repo')
    expect(host.textContent).not.toContain('new-copy')
    expect(host.querySelector<HTMLInputElement>('#mirror-cli-cap')!.value).not.toBe('9')
    expect(window.location.search).toBe(link)
    await act(async () => button('Mirror alice/new instead').click())
    await flush()
    await act(async () => button('Continue').click())
    expect(host.textContent).toContain('dg import github.com/alice/new --repo new-copy')
    expect(host.querySelector<HTMLInputElement>('#mirror-cli-cap')!.value).toBe('9')
  })

  it('cannot switch while a key is being registered, or before its secret is saved', async () => {
    window.history.replaceState({ __NA: true }, '', '/mirror/?repo=alice/new')
    await renderAs(A)
    const offer = (): boolean => host.querySelector('[data-testid="mirror-other-asked"] button') !== null
    expect(offer()).toBe(true)
    act(() => landed.writing!(true))
    expect(offer()).toBe(false)
    act(() => {
      created[A]!(RECORD, FAKE_KEY)
      landed.writing!(false)
    })
    expect(offer()).toBe(false)
    expect(host.textContent).toContain('Save the runner key in GitHub first.')
    expect(hasSecret()).toBe('true')
  })

  it('on the command-line path, an unsaved runner key leads back to its setup, never to a step that is not there', async () => {
    window.history.replaceState({ __NA: true }, '', '/mirror/?repo=alice/new')
    await renderAs(A)
    act(() => created[A]!(RECORD, FAKE_KEY))
    await act(async () => button('Use the command line instead').click())
    await flush()
    expect(state('cli')).toBe('active')
    const asked = host.querySelector('[data-testid="mirror-other-asked"]')!
    expect(asked.textContent).not.toContain('Save the runner key in GitHub first.')
    expect(asked.textContent).not.toContain('Mirror alice/new instead')
    expect(asked.textContent).toContain('Its runner key is not saved in GitHub yet.')
    // Nothing here drops the one-time key.
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Start over')).toBe(false)
    await act(async () => button('Continue that setup').click())
    await flush()
    expect(state('key')).toBe('active')
    expect(hasSecret()).toBe('true')
  })

  it('never leaves the setup in hand for the link’s repository on its own', async () => {
    window.history.replaceState({ __NA: true }, '', '/mirror/?repo=alice/new')
    await renderAs(A)
    await act(async () => button('Use the command line instead').click())
    await flush()
    expect(state('cli')).toBe('active')
    expect(host.textContent).toContain('github.com/octo/repo')
    expect(host.querySelector('[data-testid="mirror-other-asked"]')).not.toBeNull()
  })

  it('shows the mirror once its first copy lands, even when a link asked for another', async () => {
    window.history.replaceState({ __NA: true }, '', '/mirror/?repo=alice/new')
    savedAnswers.patch = { ...FINISHED, mirroredAt: null }
    await renderAs(A)
    expect(state('wait')).toBe('active')
    act(() => landed.current!(Date.now()))
    await flush()
    expect(state('wait')).toBe('done')
    expect(host.textContent).toContain('github.com/octo/repo')
  })

  it('resets a URL name when the answered source differs from its prefill', async () => {
    window.history.replaceState({ __NA: true }, '', '/mirror/?way=cli&repo=alice/old&name=stale')
    await renderAs(null)
    await act(async () => button('Answer GitHub').click())
    expect(host.querySelector<HTMLInputElement>('#mirror-cli-name')!.value).toBe('repo')
  })

  it('debounces typing and preserves Next’s history state', async () => {
    window.history.replaceState({ __NA: true, tree: 'router-tree' }, '', '/mirror/?way=cli')
    await renderAs(null)
    await act(async () => button('Answer GitHub').click())
    const replace = vi.spyOn(window.history, 'replaceState')
    const input = host.querySelector<HTMLInputElement>('#mirror-cli-cap')!
    const fill = (value: string): void => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    act(() => fill('0.3'))
    await act(async () => vi.advanceTimersByTime(200))
    act(() => fill('0.4'))
    await act(async () => vi.advanceTimersByTime(299))
    expect(replace).not.toHaveBeenCalled()
    await act(async () => vi.advanceTimersByTime(1))
    expect(replace).toHaveBeenCalledOnce()
    expect(new URLSearchParams(window.location.search).get('cap')).toBe('0.4')
    expect(window.history.state).toEqual({ __NA: true, tree: 'router-tree' })
  })

  it('keeps the CLI usable if Safari refuses a history update', async () => {
    window.history.replaceState({ __NA: true }, '', '/mirror/?way=cli')
    await renderAs(null)
    await act(async () => button('Answer GitHub').click())
    vi.spyOn(window.history, 'replaceState').mockImplementation(() => { throw new DOMException('Too many calls', 'SecurityError') })
    await act(async () => vi.advanceTimersByTime(300))
    expect(state('cli')).toBe('active')
    expect(host.textContent).toContain('dg import github.com/octo/repo')
  })
})


it('does not apply an old URL way when switching to an identity without saved choices', async () => {
  window.history.replaceState({ __NA: true }, '', '/mirror/?way=action&repo=octo/repo')
  await renderAs(A)
  savedAnswers.patch = { way: null, github: null }
  await renderAs(B)
  expect(state('github')).toBe('active')
  expect(state('rights')).toBe('todo')
})

describe('MirrorWizard: storage before the repository', () => {
  it('asks where the code goes before setting up the Forge repository', async () => {
    savedAnswers.patch = { repo: null, storage: null, actionLater: null }
    await renderAs(A)
    expect(state('storage')).toBe('active')
    expect(state('setup')).toBe('todo')
    const ids = [...host.querySelectorAll('[data-testid^="mirror-step-"]')].map((e) => e.getAttribute('data-testid'))
    expect(ids).toEqual(['mirror-step-github', 'mirror-step-rights', 'mirror-step-storage', 'mirror-step-setup', 'mirror-step-wait'])
    expect(host.textContent).not.toContain('Not now')
  })

  it('keeps a repository saved for later ready without a storage pick, and asks for one on setup', async () => {
    savedAnswers.patch = { storage: null, actionLater: true }
    await renderAs(A)
    expect(host.querySelector('[data-testid="mirror-ready"]')).not.toBeNull()
    expect(host.textContent).toContain('dg storage use pinata --global')
    await act(async () => button('Set up the Action').click())
    expect(state('storage')).toBe('active')
  })

  it('carries a linked CLI storage choice into the commands and the address', async () => {
    window.history.replaceState({ __NA: true }, '', '/mirror/?way=cli&repo=octo/repo&storage=platform')
    await renderAs(null)
    await act(async () => button('Answer GitHub').click())
    expect(host.querySelectorAll<HTMLInputElement>('input[name="mirror-cli-storage"]')[2]!.checked).toBe(true)
    expect(host.textContent).not.toContain('dg storage use')
    await act(async () => host.querySelectorAll<HTMLInputElement>('input[name="mirror-cli-storage"]')[0]!.click())
    await act(async () => vi.advanceTimersByTime(300))
    expect(new URLSearchParams(window.location.search).get('storage')).toBe('pinata')
    expect(host.textContent).toContain('dg storage use pinata --global')
  })
})
