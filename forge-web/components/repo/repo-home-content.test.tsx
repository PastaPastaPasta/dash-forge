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
let role: string | null = null
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity, signer: null }) }))
vi.mock('@/hooks/use-repo-chrome', () => ({ useViewerRole: () => ({ role, known: true, failed: false, retry: () => undefined }) }))
vi.mock('@/components/repo/conversion-status', () => ({ BeingMadePublicState: ({ empty }: { empty: JSX.Element }) => empty }))
// The owner's names, as the header's cached reads answer them: DPNS (undefined while read), the organization's own.
const names = vi.hoisted(() => ({ dpns: null as string | null | undefined, org: null as string | null }))
vi.mock('@/hooks/use-dpns-name', async (orig) => ({ ...(await orig<typeof import('@/hooks/use-dpns-name')>()), useSettledDpnsName: () => names.dpns }))
vi.mock('@/components/org/owner-chip', async (orig) => ({
  ...(await orig<typeof import('@/components/org/owner-chip')>()),
  useOwnerKind: () => ({ text: null, connected: false, isOrg: names.org !== null, name: names.org, forgeMade: null }),
}))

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
  role = null
  names.dpns = null
  names.org = null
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
    render(home([]))
    expect(host.textContent).toContain('No storage configured')
  })
})

describe('the empty repo’s first-push steps', () => {
  it('leads with pushing an existing repo and folds start-from-scratch, setup and cost behind disclosures', () => {
    identity = OWNER
    render(home([]))
    const summaries = [...host.querySelectorAll('section[aria-label="Empty repository"] details > summary')].map((s) => s.textContent)
    expect(summaries).toEqual(['Start from scratch', 'First time? Install tools & sign in', 'Storage & push cost'])
    const lines = [...host.querySelectorAll('section[aria-label="Empty repository"] code')].map((c) => c.textContent)
    expect(lines[0]).toMatch(/^git remote add origin dash:\/\//)
    // A repository made with `git init` is on master unless git was told otherwise: name the branch first (-m never overwrites one).
    expect(lines.slice(2, 4)).toEqual(['git branch -m main', 'git push -u origin main'])
    expect(lines).toContain('curl -fsSL https://raw.githubusercontent.com/PastaPastaPasta/dash-forge/master/install.sh | sh')
    // Released DashPay can't sign in on testnet, so there the command takes the 12 words.
    const signIn = host.querySelector('[data-testid="empty-repo-sign-in"]')?.textContent ?? ''
    if (ACTIVE_NETWORK.network === 'testnet') {
      expect(lines).toContainEqual(expect.stringMatching(/^dg auth login --mnemonic --network /))
      expect(signIn).toContain('Type your 12 words when it asks')
      expect(signIn).not.toContain('Scan the QR code')
    } else {
      expect(lines).toContainEqual(expect.stringMatching(/^dg auth login --network /))
      expect(signIn).toContain('Scan the QR code with DashPay for Android')
      expect(signIn).toMatch(/dg auth login --mnemonic --network /)
    }
    expect(lines).toContainEqual(expect.stringMatching(/> README\.md && git add README\.md && git commit -m 'First commit' && git push -u origin HEAD:main$/))
    expect(host.textContent).toContain('Push your code to get started.')
  })

  it('tells a visitor nothing is pushed yet instead of addressing them as the pusher', () => {
    render(home([]))
    expect(host.textContent).toContain('Nothing has been pushed yet.')
    expect(host.textContent).not.toContain('Push your code to get started.')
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
