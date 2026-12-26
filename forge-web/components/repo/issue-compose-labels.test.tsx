// @vitest-environment jsdom
/**
 * The New issue dialog's Labels row (W23): for those who can label in a public repo, picked
 * labels are applied once the issue is open, the standard set is offered while the repo has no
 * labels (each defined only when used, and priced), and a failed label write keeps the issue.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { IssueListPage, LabelDef } from '@/lib/repo'
import type { IssueChooser, IssueTemplate } from '@/lib/view/issue-templates'

vi.mock('next/link', async () => {
  const { forwardRef } = await import('react')
  return { default: forwardRef<HTMLAnchorElement, React.AnchorHTMLAttributes<HTMLAnchorElement>>((props, ref) => <a ref={ref} {...props} />) }
})
const replaced: string[] = []
let search = 'new=1'
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: (href: string) => replaced.push(href), push: (href: string) => replaced.push(href) }),
  usePathname: () => '/repo/issues/',
  useSearchParams: () => new URLSearchParams(search),
}))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, ready: true, network: 'devnet', status: { phase: 'ready' } }) }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ identity: 'alice', signer: {}, locked: false }) }))
vi.mock('@/hooks/use-mirror-trust', () => ({ useMirrorTrust: () => null }))
let role: string | null = 'maintainer'
vi.mock('@/hooks/use-repo-chrome', () => ({ useRepoWriteGeneration: () => 0, useViewerRole: () => ({ role, known: true, failed: false, retry: () => {} }) }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ check: () => true, failed: (e: unknown) => String(e), disabledReason: null }) }))
vi.mock('@/hooks/use-first-write', () => ({ useFirstWrite: () => ({}) }))
vi.mock('@/hooks/use-dpns-name', () => ({ useDpnsName: () => null, useSettledDpnsName: () => null }))
vi.mock('@/components/repo/use-repo-totals', () => ({ useRepoTotals: () => 0 }))
vi.mock('@/components/repo/use-milestones', () => ({ useMilestones: () => ({ data: [] }) }))
vi.mock('@/components/repo/mirror-note', () => ({ MirrorNote: () => null, MirrorComposeHint: () => null }))
vi.mock('@/components/repo/byline', () => ({ Byline: () => <span>someone</span> }))
vi.mock('@/components/repo/target-href', () => ({ useRepoLinks: () => null }))
let chooser: IssueChooser | null = null
vi.mock('@/components/repo/issue-templates', () => ({
  useIssueChooser: () => chooser,
  useDefaultBranchReader: () => ({ reader: null, tip: null }),
  TemplatePicker: ({ templates, onPick }: { templates: readonly IssueTemplate[]; onPick: (t: IssueTemplate) => void }) => (
    <>
      {templates.map((t) => (
        <button key={t.file} type="button" onClick={() => onPick(t)}>{`Template ${t.name}`}</button>
      ))}
    </>
  ),
  ContactLinks: () => null,
}))
const toasts: { title: string }[] = []
vi.mock('@/hooks/use-toasts', async (orig) => ({ ...(await orig<typeof import('@/hooks/use-toasts')>()), toast: (t: { title: string }) => toasts.push(t) }))

let defs: LabelDef[] = []
/** The definitions a fresh read finds at submit (someone else's since the dialog read `defs`), when set. */
let freshDefs: LabelDef[] | null = null
const writes: string[] = []
let failLabel: string | null = null
let failDefine: string | null = null
vi.mock('@/lib/repo', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/repo')>()
  return {
    ...real,
    queryIssues: async (): Promise<IssueListPage> =>
      ({ rows: [], pinned: [], pinsUnread: false, matching: 0, hasNext: false, openCount: 0, closedCount: 0, searchedOf: null, stateComplete: true, labels: [], labelsComplete: true, hidden: 0, hiddenBy: { malformed: 0, sealed: 0 } }) as never,
    issueFirsts: async () => ({}),
    readLabels: async () => defs,
    createIssue: async () => {
      writes.push('issue')
      return { documentId: 'D', number: 7 }
    },
    // `ensureStandardLabel`'s own rules are lib/repo/label-milestone-writes.test.ts's: a fresh read, then a definition only when none exists.
    ensureStandardLabel: async (_sdk: unknown, _auth: unknown, _repo: unknown, label: LabelDef) => {
      const held = (freshDefs ?? defs).find((l) => l.name.toLowerCase() === label.name.toLowerCase())
      if (held !== undefined) return held.name
      if (label.name === failDefine) throw new Error('refused')
      writes.push(`define ${label.name} ${label.color}`)
      return label.name
    },
    setLabel: async (_sdk: unknown, _auth: unknown, _repo: unknown, input: { label: string }) => {
      if (input.label === failLabel) throw new Error('refused')
      writes.push(`label ${input.label}`)
    },
  }
})

import type { RepoHome } from '@/lib/view'
import { IssuesContent } from './issues-content'

const home = (visibility: 'public' | 'private'): RepoHome =>
  ({ repo: { repoId: 'r', forge: { core: 'C', collab: 'L', group: 'G' }, ownerId: 'o', name: 'n', visibility }, description: '', config: null }) as unknown as RepoHome
const def = (name: string, color = '#1d76db'): LabelDef => ({ name, color, description: '', retired: false, createdAt: 1, id: name })

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  replaced.length = 0
  search = 'new=1'
  writes.length = 0
  toasts.length = 0
  defs = []
  freshDefs = null
  chooser = null
  role = 'maintainer'
  failLabel = null
  failDefine = null
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
const button = (text: string): HTMLButtonElement | undefined => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)
const option = (name: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>('[data-testid="issue-labels"] [data-testid="label-option"]')].find((b) => b.querySelector(`[data-label="${name}"]`) !== null)
const labelsRow = (): HTMLElement | null => document.querySelector('[data-testid="issue-labels"]')
const costText = (): string => document.querySelector('[data-testid="cost-preview"]')?.textContent ?? ''

async function open(visibility: 'public' | 'private' = 'public'): Promise<void> {
  act(() => root.render(<IssuesContent home={home(visibility)} addr={{ owner: 'o', name: 'n' }} />))
  await settle()
  await settle()
}

function typeTitle(text: string): void {
  const input = document.querySelector<HTMLInputElement>('#issue-title')!
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    set.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('New issue Labels row', () => {
  it('offers the standard set in a repo with no labels, defines a picked one, then applies it', async () => {
    await open()
    expect(labelsRow()).not.toBeNull()
    const before = costText()
    act(() => button('Add')?.click())
    expect(document.querySelector('[data-testid="labels-standard"]')).not.toBeNull()
    expect([...document.querySelectorAll('[data-testid="issue-labels"] [data-testid="label-option"] [data-label]')].map((x) => x.getAttribute('data-label'))).toEqual([
      'bug', 'documentation', 'enhancement', 'good first issue', 'help wanted', 'question',
    ])
    act(() => option('bug')?.click())
    expect(labelsRow()?.querySelector('[aria-label="Remove label bug"]')).not.toBeNull()
    expect(costText()).not.toBe(before)
    typeTitle('Crash on load')
    await act(async () => button('Submit issue')?.click())
    await settle()
    expect(writes).toEqual(['issue', 'define bug #d73a4a', 'label bug'])
    expect(replaced.at(-1)).toContain('number=7')
    expect(toasts).toEqual([])
  })

  it('says a title is missing when Submit is pressed without one, and writes nothing', async () => {
    await open()
    const said = (): string | undefined => document.querySelector('#issue-title-error')?.textContent ?? undefined
    expect(said()).toBeUndefined()
    await act(async () => button('Submit issue')?.click())
    await settle()
    expect(said()).toBe('Add a title.')
    expect(document.querySelector('#issue-title')?.getAttribute('aria-describedby')).toBe('issue-title-error')
    expect(document.activeElement?.id).toBe('issue-title')
    expect(writes).toEqual([])
    typeTitle('Something')
    expect(said()).toBeUndefined()
    typeTitle('')
    expect(said()).toBe('Add a title.')
    // Closed and opened again, the dialog starts clean.
    search = ''
    await open()
    expect(document.querySelector('#issue-title')).toBeNull()
    search = 'new=1'
    await open()
    expect(document.querySelector('#issue-title')).not.toBeNull()
    expect(said()).toBeUndefined()
  })

  it('asks for a template when blank issues are off, and writes nothing', async () => {
    chooser = { templates: [], contactLinks: [], blankIssuesEnabled: false } as unknown as IssueChooser
    await open()
    typeTitle('Something')
    await act(async () => button('Submit issue')?.click())
    await settle()
    expect(document.querySelector('[data-testid="issue-lacking"]')?.textContent).toBe('Pick a template.')
    expect(writes).toEqual([])
  })

  it('submits on the first press while the picker is open: a press outside does not close it under the pointer', async () => {
    defs = [def('triage')]
    await open()
    typeTitle('Something')
    act(() => button('Add')?.click())
    act(() => option('triage')?.click())
    const submit = button('Submit issue')!
    act(() => submit.dispatchEvent(new Event('pointerdown', { bubbles: true })))
    expect(document.querySelector('[data-testid="issue-labels-picker"]')).not.toBeNull()
    await act(async () => submit.click())
    await settle()
    expect(writes).toEqual(['issue', 'label triage'])
  })

  it("picks from the repo's own labels when it has some, defining nothing", async () => {
    defs = [def('triage'), def('old', '#000000'), { ...def('gone'), retired: true }]
    await open()
    act(() => button('Add')?.click())
    expect(document.querySelector('[data-testid="labels-standard"]')).toBeNull()
    expect([...document.querySelectorAll('[data-testid="issue-labels"] [data-label]')].map((x) => x.getAttribute('data-label'))).toEqual(['triage', 'old'])
    act(() => option('triage')?.click())
    typeTitle('Something')
    await act(async () => button('Submit issue')?.click())
    await settle()
    expect(writes).toEqual(['issue', 'label triage'])
  })

  it('keeps the issue when a label write fails, and says so with a toast', async () => {
    defs = [def('triage'), def('ui')]
    failLabel = 'triage'
    await open()
    act(() => button('Add')?.click())
    act(() => option('triage')?.click())
    act(() => option('ui')?.click())
    typeTitle('Something')
    await act(async () => button('Submit issue')?.click())
    await settle()
    expect(writes).toEqual(['issue', 'label ui'])
    expect(toasts.map((t) => t.title)).toEqual(['The labels were not all applied'])
    expect(replaced.at(-1)).toContain('number=7')
  })

  it('skips a standard label whose definition failed, applies the rest, and keeps the issue', async () => {
    failDefine = 'bug'
    await open()
    act(() => button('Add')?.click())
    act(() => option('bug')?.click())
    act(() => option('question')?.click())
    typeTitle('Something')
    await act(async () => button('Submit issue')?.click())
    await settle()
    expect(writes).toEqual(['issue', 'define question #d876e3', 'label question'])
    expect(toasts.map((t) => t.title)).toEqual(['The labels were not all applied'])
    expect(replaced.at(-1)).toContain('number=7')
  })

  it('never redefines a standard label someone defined since the offer: applies theirs instead', async () => {
    await open()
    act(() => button('Add')?.click())
    act(() => option('bug')?.click())
    act(() => option('question')?.click())
    freshDefs = [def('Bug', '#000000')]
    typeTitle('Crash on load')
    await act(async () => button('Submit issue')?.click())
    await settle()
    expect(writes).toEqual(['issue', 'define question #d876e3', 'label Bug', 'label question'])
    expect(toasts).toEqual([])
  })

  it('applies a label picked and asked for by the template in another case once, as a definition spells it', async () => {
    defs = [def('bug'), def('Bug'), def('ui')]
    chooser = { templates: [{ file: 'bug.md', name: 'Bug report', about: '', title: '', labels: ['BUG', 'ui'], body: '' }], blankIssuesEnabled: true, contactLinks: [] }
    await open()
    act(() => button('Template Bug report')?.click())
    await settle()
    act(() => button('Add')?.click())
    act(() => option('bug')?.click())
    typeTitle('Crash on load')
    await act(async () => button('Submit issue')?.click())
    await settle()
    expect(writes).toEqual(['issue', 'label Bug', 'label ui'])
  })

  it("keeps the template's wording when only the template's labels failed", async () => {
    defs = [def('triage')]
    failLabel = 'triage'
    chooser = { templates: [{ file: 'bug.md', name: 'Bug report', about: '', title: '', labels: ['triage'], body: '' }], blankIssuesEnabled: true, contactLinks: [] }
    await open()
    act(() => button('Template Bug report')?.click())
    await settle()
    typeTitle('Something')
    await act(async () => button('Submit issue')?.click())
    await settle()
    expect(writes).toEqual(['issue'])
    expect(toasts.map((t) => t.title)).toEqual(["The template's labels were not all applied"])
  })

  it('is not offered to someone who cannot label', async () => {
    role = null
    await open()
    expect(labelsRow()).toBeNull()
  })

  it('is not offered in a private repo', async () => {
    await open('private')
    expect(labelsRow()).toBeNull()
  })
})
