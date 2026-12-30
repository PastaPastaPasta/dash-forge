// @vitest-environment jsdom
/**
 * The repo home with no tip to show: a default branch never pushed while other refs were is not an
 * empty repo, and the storage warning on an empty one is for whoever can configure storage.
 */

import { ACTIVE_NETWORK } from '@/lib/constants'
import { shortId } from '@/lib/utils'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ResolvedRef } from '@/lib/repo'
import type { RepoHome } from '@/lib/view'

let identity: string | null = null
let origin: string | null = null
let storage: string | null = 'vault'
let stillWaiting = true
let pushed: (() => void) | null = null
let role: string | null = null
let roleKnown = true
let roleFailed = false
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity, origin, storage, unlimitedKey: false, signer: null }) }))
vi.mock('@/hooks/use-first-push', () => ({ useFirstPush: (_repo: unknown, enabled: boolean, onPushed: () => void) => { pushed = enabled ? onPushed : null; return enabled && stillWaiting } }))
vi.mock('@/hooks/use-repo-chrome', () => ({ useViewerRole: () => ({ role, known: roleKnown, failed: roleFailed, retry: () => undefined }) }))
vi.mock('@/components/repo/conversion-status', () => ({ BeingMadePublicState: ({ empty }: { empty: JSX.Element }) => empty }))
// The owner's names, as the header's cached reads answer them: DPNS (undefined while read), the organization's own.
const names = vi.hoisted(() => ({ dpns: null as string | null | undefined, org: null as string | null }))
vi.mock('@/hooks/use-dpns-name', async (orig) => ({ ...(await orig<typeof import('@/hooks/use-dpns-name')>()), useSettledDpnsName: () => names.dpns }))
vi.mock('@/components/org/owner-chip', async (orig) => ({
  ...(await orig<typeof import('@/components/org/owner-chip')>()),
  useOwnerKind: () => ({ text: null, connected: false, isOrg: names.org !== null, name: names.org, forgeMade: null }),
}))

// The organizations this browser connected for the signed-in identity (an org member's own record).
const orgs = vi.hoisted(() => ({ records: [] as { orgId: string }[] }))
vi.mock('@/hooks/use-orgs', async (orig) => ({ ...(await orig<typeof import('@/hooks/use-orgs')>()), useOrgRecords: () => orgs.records }))

const { RepoHomeContent } = await import('./repo-home-content')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OWNER = 'AyvEsSQfK5qBotCsi2gZpePa7DcniqWzZ281TaNsJGv7'
const OID = 'a'.repeat(40)
const ref = (refName: string, oid: string | null = OID): ResolvedRef =>
  ({ refName, refNameHash: '', state: oid === null ? { state: 'unborn' } : { state: 'resolved', oid } }) as unknown as ResolvedRef
const home = (branches: ResolvedRef[], tags: ResolvedRef[] = []): RepoHome =>
  ({
    repo: { repoId: 'r', ownerId: OWNER, name: 'e2e-cli', visibility: 'public', forge: {} },
    v2: {},
    description: '',
    config: null,
    defaultBranch: 'main',
    branches,
    tags,
    starCount: 0,
    backend: { mode: 0, kind: 'platform', uris: [] },
  }) as unknown as RepoHome
const addr = { owner: OWNER, name: 'e2e-cli' }

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  identity = null
  origin = null
  pushed = null
  storage = 'vault'
  stillWaiting = true
  localStorage.clear()
  role = null
  roleKnown = true
  roleFailed = false
  names.dpns = null
  names.org = null
  orgs.records = []
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})
const render = (h: RepoHome): void => act(() => root.render(<RepoHomeContent home={h} addr={addr} />))
const q = (testId: string): Element | null => host.querySelector(`[data-testid="${testId}"]`)

describe('a repo home with no default-branch tip', () => {
  it('lists the branches and tags it has instead of calling it empty', () => {
    render(home([ref('refs/heads/e2e/1/base'), ref('refs/heads/e2e/1/feature')], [ref('refs/tags/v1')]))
    expect(host.textContent).not.toContain('is empty')
    expect(q('default-branch-unborn')?.textContent).toContain('The default branch main has no commits yet')
    expect(q('default-branch-unborn')?.textContent).toContain('This repo has 2 branches and 1 tag.')
    const links = [...host.querySelectorAll('ul[aria-label="Branches"] a')]
    expect(links.map((a) => a.textContent)).toEqual(['e2e/1/base', 'e2e/1/feature'])
    expect(links[0]?.getAttribute('href')).toContain('ref=e2e%2F1%2Fbase')
  })

  it('still calls a repo with only deleted refs empty', () => {
    render(home([ref('refs/heads/old', null)]))
    expect(q('default-branch-unborn')).toBeNull()
    expect(host.querySelector('section[aria-label="Empty repository"]')).not.toBeNull()
  })
})

describe('the empty repo’s storage warning', () => {
  it('is hidden from a signed-out visitor and from a member who cannot push', () => {
    render(home([]))
    expect(host.textContent).not.toContain('No storage configured')
    identity = 'someone-else'
    role = 'triage'
    render(home([]))
    expect(host.textContent).not.toContain('No storage configured')
  })

  it('shows to the owner and to whoever pushes here', () => {
    identity = OWNER
    render(home([]))
    expect(host.textContent).toContain('No storage configured')
    identity = 'another-maintainer'
    role = 'maintainer'
    render(home([]))
    expect(host.textContent).toContain('No storage configured')
    role = 'writer'
    render({ ...home([]), config: { protectedPatterns: ['refs/tags/**'] } } as unknown as RepoHome)
    expect(host.textContent).toContain('No storage configured')
  })
})

describe('the empty repo’s first-push steps', () => {
  it('offers setup before the visible push commands and folds setup, start-from-scratch and cost', () => {
    identity = OWNER
    render(home([]))
    const summaries = [...host.querySelectorAll('section[aria-label="Empty repository"] details > summary')].map((s) => s.textContent)
    expect(summaries).toEqual(['First time? Install tools & sign in', 'Already connected or retrying?', 'Start from scratch', 'Storage & push cost'])
    const lines = [...host.querySelectorAll('section[aria-label="Empty repository"] code')].map((c) => c.textContent)
    expect(lines).toContainEqual(expect.stringMatching(/^git remote add forge dash:\/\/r && git -c dash\.network=.+ push forge HEAD:refs\/heads\/main$/))
    expect(lines.join(' ')).not.toMatch(/git remote add origin|git branch -m|git config dash.network/)
    expect(host.textContent).toContain('keep its storage and spending limits')
    expect(lines).toContain('curl -fsSL https://raw.githubusercontent.com/PastaPastaPasta/dash-forge/master/install.sh | sh')
    const signIn = host.querySelector('[data-testid="empty-repo-sign-in"]')?.textContent ?? ''
    // This browser's key came from the 12 words: the terminal takes the same ones.
    expect(lines).toContainEqual(expect.stringMatching(/^dg auth login --mnemonic --network /))
    expect(signIn).toContain('Type your 12 words')
    expect(signIn).toMatch(/dg auth login --network /)
    expect(lines).toContainEqual(expect.stringMatching(/> README\.md && git add README\.md && git commit -m 'First commit' && git push -u origin HEAD:main$/))
    expect(host.textContent).toContain('Push your code to get started.')
  })

  it('leads with the wallet’s code for someone who signed in with their wallet', () => {
    identity = OWNER
    origin = 'app-connect'
    render(home([]))
    const lines = [...host.querySelectorAll('section[aria-label="Empty repository"] code')].map((c) => c.textContent)
    expect(lines).toContainEqual(expect.stringMatching(/^dg auth login --network /))
    const signIn = q('empty-repo-sign-in')?.textContent ?? ''
    expect(signIn).toContain(ACTIVE_NETWORK.network === 'testnet' ? 'DashPay 12.1.0 Android testnet build' : 'DashPay for Android or Dash Wallet for iOS')
    expect(signIn).toMatch(/dg auth login --mnemonic --network /)
  })

  it('does not ask for 12 words from someone who pasted a key', () => {
    identity = OWNER
    storage = 'session'
    render(home([]))
    expect(q('empty-repo-sign-in')?.textContent).toContain('Scan the QR code')
  })

  it('opens the install step on a first repo, and keeps it folded once the reader folded it', () => {
    identity = OWNER
    render(home([]))
    const tools = q('empty-repo-tools') as HTMLDetailsElement
    expect(tools.open).toBe(true)
    act(() => {
      tools.open = false
      tools.dispatchEvent(new Event('toggle'))
    })
    act(() => root.unmount())
    root = createRoot(host)
    render(home([]))
    expect((q('empty-repo-tools') as HTMLDetailsElement).open).toBe(false)
  })

  it('leaves the install step folded for someone who signed in here with dg, and signed out', () => {
    render(home([]))
    expect((q('empty-repo-tools') as HTMLDetailsElement).open).toBe(false)
    act(() => root.unmount())
    root = createRoot(host)
    identity = OWNER
    origin = 'dg'
    render(home([]))
    expect((q('empty-repo-tools') as HTMLDetailsElement).open).toBe(false)
  })

  it('waits for the first push and re-reads the repo when it arrives; a visitor’s page does not wait', () => {
    const reload = vi.fn(async (_options?: unknown) => true)
    const show = (h: RepoHome): void => act(() => root.render(<RepoHomeContent home={h} addr={addr} reload={reload} />))
    show(home([]))
    expect(q('empty-repo-waiting')).toBeNull()
    expect(pushed).toBeNull()
    identity = OWNER
    show(home([]))
    expect(q('empty-repo-waiting')?.textContent).toContain('Waiting for your first push')
    act(() => void pushed?.())
    // Nobody pressed for it: a failed read must not take the page away.
    expect(reload.mock.calls).toEqual([[{ quiet: true }]])
    // Copied nothing here: whoever pushed, this reader may still need the tools.
    expect(localStorage.getItem('forge:cli-tools-ready')).toBeNull()
    stillWaiting = false
    show(home([]))
    expect(q('empty-repo-waiting')).toBeNull()
    stillWaiting = true
    show({ ...home([]), membersOnlyRefs: true })
    expect(pushed).toBeNull()
    // Only deleted refs: it was pushed to before, so there is no first push to wait for.
    show(home([ref('refs/heads/old', null)]))
    expect(q('empty-repo-waiting')).toBeNull()
  })

  it('tells a visitor nothing is pushed yet instead of addressing them as the pusher', () => {
    render(home([]))
    expect(host.textContent).toContain('Nothing has been pushed yet.')
    expect(host.textContent).not.toContain('Push your code to get started.')
  })

  it('folds the push steps for someone who may be the owner signed out, or whose role could not be read', () => {
    render(home([]))
    const fold = host.querySelector<HTMLDetailsElement>('[data-testid="empty-push-steps"]')
    expect(fold?.open).toBe(false)
    expect(fold?.querySelector('summary')?.textContent).toBe('Is this your repo? Push to it')
    expect(fold?.textContent).toContain('Push an existing repository')
    identity = 'someone'
    roleFailed = true
    render(home([]))
    expect(q('empty-push-steps')).not.toBeNull()
  })

  it('shows a signed-in visitor no push steps', () => {
    identity = 'someone'
    render(home([]))
    expect(host.textContent).toContain('Nothing has been pushed yet.')
    expect(host.querySelectorAll('section[aria-label="Empty repository"] details, section[aria-label="Empty repository"] code')).toHaveLength(0)
  })
})

describe('an empty private repo', () => {
  const priv = (): RepoHome => {
    const h = home([])
    return { ...h, repo: { ...h.repo, visibility: 'private' } } as RepoHome
  }

  it('offers its owner to invite someone, and no one else', () => {
    identity = OWNER
    render(priv())
    expect(q('empty-repo-invite')?.querySelector('a')?.getAttribute('href')).toMatch(/^\/repo\/settings\/.*#collaborators$/)
    render(home([]))
    expect(q('empty-repo-invite')).toBeNull()
    identity = 'CJao2MVHL4x3f2Ko2xTUibnZ8G1t9exTPtvJnCbHAgDH'
    role = 'writer'
    render(priv())
    expect(q('empty-repo-invite')).toBeNull()
  })
})

describe('the empty repo’s heading names its owner as the header does', () => {
  const heading = (): string => host.querySelector('section[aria-label="Empty repository"] h2')?.textContent ?? ''

  it('names an organization by the name it chose, as plain text', () => {
    names.org = 'Acme Labs'
    render(home([]))
    expect(heading()).toBe('Acme Labs/e2e-cli is empty.')
    expect(host.querySelector('section[aria-label="Empty repository"] h2 a')).toBeNull()
  })

  it('names an owner with a DPNS name by it, over an organization’s own name', () => {
    names.dpns = 'alice.dash'
    names.org = 'Acme Labs'
    render(home([]))
    expect(heading()).toBe('alice.dash/e2e-cli is empty.')
  })

  it('keeps the short id while DPNS is read, and for an owner with no name', () => {
    names.dpns = undefined
    names.org = 'Acme Labs'
    render(home([]))
    expect(heading()).toBe(`${shortId(OWNER)}/e2e-cli is empty.`)
    names.dpns = null
    names.org = null
    render(home([]))
    expect(heading()).toBe(`${shortId(OWNER)}/e2e-cli is empty.`)
  })

  it('keeps the short id for an organization whose name is only its id', () => {
    names.org = shortId(OWNER)
    render(home([]))
    expect(heading()).toBe(`${shortId(OWNER)}/e2e-cli is empty.`)
  })
})

describe('an empty repo an organization owns, for a member of it who cannot push to main', () => {
  const MEMBER = 'CJao2MVHL4x3f2Ko2xTUibnZ8G1t9exTPtvJnCbHAgDH'
  const ask = (): Element | null => q('empty-repo-ask-org')
  const pushLines = (): (string | null)[] => [...host.querySelectorAll('section[aria-label="Empty repository"] code')].map((c) => c.textContent)
  const summaries = (): (string | null)[] => [...host.querySelectorAll('section[aria-label="Empty repository"] details > summary')].map((s) => s.textContent)
  beforeEach(() => {
    names.org = 'Acme Labs'
    orgs.records = [{ orgId: OWNER }]
    identity = MEMBER
  })

  it('asks them to have the organization make them a maintainer, in place of the push steps', () => {
    for (const r of [null, 'writer']) {
      role = r
      render(home([]))
      expect(host.querySelector('section[aria-label="Empty repository"] h2')?.textContent).toBe('Acme Labs/e2e-cli is empty.')
      expect(ask()?.textContent).toContain('Acme Labs maintains this repo. Ask it to make you a maintainer to push to main.')
      const link = ask()?.querySelector('a')
      expect(link?.textContent).toBe('Ask to be a maintainer')
      const url = new URL(link?.getAttribute('href') ?? '', 'https://forge.example')
      expect(url.pathname).toBe('/repo/settings/')
      expect(url.searchParams.get('add')).toBe(MEMBER)
      expect(url.hash).toBe('#collaborators')
      expect(host.textContent).not.toContain('Push an existing repository')
      expect(pushLines()).not.toContainEqual(expect.stringContaining(' HEAD:refs/heads/main'))
      expect(host.textContent).not.toContain('No storage configured')
      // Clone, setup and cost stay where they were, folded.
      expect(summaries()).toEqual(['First time? Install tools & sign in', 'Start from scratch', 'Storage & push cost'])
    }
  })

  it('shows neither the push steps nor the ask while their role is read', () => {
    roleKnown = false
    render(home([]))
    expect(ask()).toBeNull()
    expect(pushLines()).not.toContainEqual(expect.stringContaining(' HEAD:refs/heads/main'))
    expect(host.textContent).not.toContain('Nothing has been pushed yet.')
    expect(host.textContent).toContain('is empty.')
  })

  it('leaves a writer the push steps when main is not protected', () => {
    role = 'writer'
    const h = home([])
    render({ ...h, config: { protectedPatterns: ['refs/tags/**'] } } as unknown as RepoHome)
    expect(ask()).toBeNull()
    expect(pushLines()).toContainEqual(expect.stringContaining(' HEAD:refs/heads/main'))
  })

  it('shows the push steps once they maintain it', () => {
    role = 'maintainer'
    render(home([]))
    expect(ask()).toBeNull()
    expect(pushLines()).toContainEqual(expect.stringContaining(' HEAD:refs/heads/main'))
    expect(host.textContent).toContain('Push your code to get started.')
  })

  it('tells a writer outside the organization, or on a repo a person owns, that the first push to main is a maintainer’s', () => {
    role = 'writer'
    for (const records of [[], [{ orgId: 'another-org' }]]) {
      orgs.records = records
      render({ ...home([]), config: { protectedPatterns: ['refs/heads/main'] } } as unknown as RepoHome)
      expect(ask()).toBeNull()
      expect(host.textContent).toContain('Only maintainers can push to main, so the first push is theirs. Then push your own branch and open a pull request.')
      expect(pushLines()).toEqual([])
    }
  })

  it('leaves a writer the push steps on a repo without a config, which protects nothing', () => {
    role = 'writer'
    orgs.records = []
    render(home([]))
    expect(pushLines()).toContainEqual(expect.stringContaining(' HEAD:refs/heads/main'))
  })

  it('does not ask on a private repo, where the organization takes no member requests', () => {
    const h = home([])
    render({ ...h, repo: { ...h.repo, visibility: 'private' } } as RepoHome)
    expect(ask()).toBeNull()
  })
})

describe('the empty repo’s Create a new file action', () => {
  it('shows for the owner and maintainers, and stays hidden from visitors and triage members', () => {
    render(home([]))
    expect(q('empty-create-file')).toBeNull()

    identity = 'triage-user'
    role = 'triage'
    render(home([]))
    expect(q('empty-create-file')).toBeNull()

    identity = OWNER
    role = null
    render(home([]))
    const link = q('empty-create-file')
    expect(link?.textContent).toContain('Create a new file')
    expect(link?.getAttribute('href')).toContain('/repo/new/?')
  })
})
