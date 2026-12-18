// @vitest-environment jsdom
/**
 * The sealed-release editor lives outside the release cards (`useReleaseEditor`): the revision an
 * edit writes gets a new `$id` (its card remounts) or, unpublished, leaves the list (its card goes).
 * The dialog, and the writer's §16.3 warnings in it, must survive that refresh until closed.
 */

import { longBodyTrailer } from '@/lib/rules/long-body'
import { notesShown } from '@/lib/repo/releases'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ReleaseList, ReleaseView } from '@/lib/repo'
import type { RepoHome } from '@/lib/view'

const { publish, sealedManifest, storage } = vi.hoisted(() => ({ publish: vi.fn(), sealedManifest: vi.fn(), storage: { needsUnlock: false } }))
vi.mock('./sealed-release-assets', () => ({ useSealedManifest: sealedManifest }))
vi.mock('@/lib/repo/new-release', async (orig) => ({ ...(await orig<typeof import('@/lib/repo/new-release')>()), publishRelease: publish }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ signer: { identityId: 'M', network: 'devnet' } }) }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: {}, network: 'devnet', ready: true }) }))
vi.mock('@/hooks/use-storage-config', () => ({ useStorageConfig: () => ({ config: null, needsUnlock: storage.needsUnlock }) }))
vi.mock('@/hooks/use-repo-chrome', () => ({ useViewerRole: () => ({ role: 'maintainer', known: true }) }))
vi.mock('@/hooks/use-write-guard', () => ({ useWriteGuard: () => ({ check: () => true, failed: (e: unknown) => String(e), disabledReason: null }) }))
vi.mock('@/hooks/use-query-param', async (orig) => ({ ...(await orig<typeof import('@/hooks/use-query-param')>()), useRepoAddress: () => ({ owner: 'o', repo: 'r' }) }))
vi.mock('@/components/repo/private-compose', () => ({ privateComposeBlock: () => null }))
vi.mock('@/components/author', () => ({ Author: ({ identityId }: { identityId: string }) => <span>{identityId}</span> }))
vi.mock('@/components/repo/byline', () => ({ Time: () => <span>now</span> }))
vi.mock('next/link', () => ({ default: (props: React.ComponentProps<'a'>) => <a {...props} /> }))
vi.mock('@/components/auth/unlock-more', () => ({ UnlockMore: ({ testId }: { testId?: string }) => <div data-testid={testId} /> }))

import { EditReleaseButton, useReleaseEditor } from './new-release'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const home = {
  repo: { forge: { core: 'C', collab: 'L', community: 'M', group: 'G' }, repoId: 'R', ownerId: 'O', name: 'r', visibility: 'private' },
  config: null,
  defaultBranch: 'main',
  branches: [],
  tags: [],
} as unknown as RepoHome
const revision = (id: string): ReleaseView => ({
  id, tagName: 'v1', name: 'One', notes: '', notesBody: '', omitted: null, published: null, yanked: false, delta: 0, assets: [], badAssets: 0, publisher: 'M', createdAt: 1,
  sealed: { epoch: 0, fields: { tag: 'v1', name: 'One' } },
})
const BEFORE: ReleaseList = { current: [revision('OLD')], previous: [] }
const WARNING = 'Your revision of release v1 is older than another one'

/** A releases list keyed by revision, as the page renders it, and the editor outside it. */
function Page({ after, initial = BEFORE }: { after: ReleaseList; initial?: ReleaseList }): JSX.Element {
  const [list, setList] = useState(initial)
  const editor = useReleaseEditor(home, list, () => setList(after))
  return (
    <>
      <ul>
        {list.current.map((r) => (
          <li key={r.id}>
            <EditReleaseButton home={home} tag={r.tagName} onEdit={editor.edit} />
          </li>
        ))}
      </ul>
      {editor.dialog}
    </>
  )
}

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  sealedManifest.mockReset().mockReturnValue({ data: null })
  publish.mockReset()
  publish.mockResolvedValue({ release: { documentId: 'NEW' }, assets: [], warnings: [{ message: WARNING, newer: revision('THEIRS') }], orphaned: [] })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const button = (text: RegExp): HTMLButtonElement => [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => text.test(b.textContent ?? '') || text.test(b.getAttribute('aria-label') ?? ''))!

async function editAndPublish(): Promise<void> {
  act(() => button(/Edit release v1/).click())
  expect(document.body.textContent).toContain('Edit release v1')
  await act(async () => button(/Sign & publish/).click())
}

describe('the sealed release editor', () => {
  it('opens continued notes from the asset list and publishes cleared title and notes', async () => {
    const fields = { tag: 'v1', name: 'One', notes: 'First part', notesContinue: true, assetManifest: 'ab'.repeat(32) }
    const initial = { current: [{ ...revision('OLD'), notes: fields.notes, notesBody: fields.notes, sealed: { epoch: 0, fields } }], previous: [] }
    const page = () => <Page initial={initial} after={BEFORE} />
    act(() => root.render(page()))
    act(() => button(/Edit release v1/).click())
    const title = document.querySelector<HTMLInputElement>('#release-title')!
    const notes = document.querySelector<HTMLTextAreaElement>('#release-notes')!
    expect(sealedManifest).toHaveBeenCalledWith(home.repo, fields, true)
    expect(notes.disabled).toBe(true)
    sealedManifest.mockReturnValue({ data: { manifest: { notes: 'First part and the rest' } } })
    act(() => root.render(page()))
    expect(notes.disabled).toBe(false)
    expect(notes.value).toBe('First part and the rest')
    expect(title.value).toBe('One')
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(title, '')
      title.dispatchEvent(new Event('input', { bubbles: true }))
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(notes, '')
      notes.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => button(/Sign & publish/).click())
    expect(publish.mock.calls[0]![3]).toMatchObject({ name: null, notes: null })
  })

  it('asks to unlock storage, with no file picked, when notes continue in a new asset list', () => {
    storage.needsUnlock = true
    try {
      act(() => root.render(<Page after={BEFORE} />))
      act(() => button(/Edit release v1/).click())
      const notes = document.querySelector<HTMLTextAreaElement>('#release-notes')!
      const typeNotes = (text: string): void =>
        act(() => {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(notes, text)
          notes.dispatchEvent(new Event('input', { bubbles: true }))
        })
      typeNotes('Short notes')
      expect(document.querySelector('[data-testid="release-storage-unlock"]')).toBeNull()
      typeNotes('x'.repeat(3000))
      expect(document.querySelector('[data-testid="release-storage-unlock"]')).not.toBeNull()
    } finally {
      storage.needsUnlock = false
    }
  })

  it('keeps the dialog and its warnings when the edited card remounts under the new revision', async () => {
    act(() => root.render(<Page after={{ current: [revision('NEW')], previous: [revision('OLD')] }} />))
    await editAndPublish()
    expect(publish).toHaveBeenCalledOnce()
    expect(document.querySelector('[data-testid="release-written-warning"]')?.textContent).toContain(WARNING)
    expect(document.body.textContent).toContain('Release published.')
  })

  it('keeps them when an unpublish takes the card off the list', async () => {
    act(() => root.render(<Page after={{ current: [], previous: [revision('NEW'), revision('OLD')] }} />))
    await editAndPublish()
    expect(document.querySelector('[data-testid="edit-release"]')).toBeNull()
    expect(document.querySelector('[data-testid="release-written-warning"]')?.textContent).toContain(WARNING)
  })

  it('goes away only when closed', async () => {
    act(() => root.render(<Page after={{ current: [revision('NEW')], previous: [] }} />))
    await editAndPublish()
    act(() => button(/^Close$/).click())
    expect(document.querySelector('[data-testid="release-written-warning"]')).toBeNull()
  })
  it('shows the result, not the form again in "new revision" mode (QW-076)', async () => {
    act(() => root.render(<Page after={{ current: [revision('NEW')], previous: [revision('OLD')] }} />))
    await editAndPublish()
    // The form is gone: no tag field, no carry-over note, no second Sign & publish.
    expect(document.querySelector('#release-tag')).toBeNull()
    expect(document.querySelector('[data-testid="release-sealed-carry"]')).toBeNull()
    expect(button(/Sign & publish/)).toBeUndefined()
    const view = document.querySelector<HTMLAnchorElement>('[data-testid="release-done-view"]')
    expect(view?.textContent).toBe('View release v1')
    expect(view?.getAttribute('href')).toContain('tag=v1')
  })
})

describe('the public release editor (Edit, Yank, Unpublish, Restore)', () => {
  const publicHome = {
    ...home,
    repo: { ...home.repo, visibility: 'public' },
  } as unknown as RepoHome
  const pubRev = (id: string, opts: { yanked?: boolean; delta?: number } = {}): ReleaseView => ({
    id,
    tagName: 'v1',
    name: 'One',
    notes: 'First notes',
    notesBody: 'First notes',
    omitted: null,
    published: null,
    yanked: opts.yanked ?? false,
    delta: opts.delta ?? 1,
    assets: [],
    badAssets: 0,
    publisher: 'M',
    createdAt: 1,
  })

  function PublicPage({ initial, restore = false }: { initial: ReleaseList; restore?: boolean }): JSX.Element {
    const [list, setList] = useState(initial)
    const editor = useReleaseEditor(publicHome, list, () => setList(initial))
    return (
      <>
        <EditReleaseButton home={publicHome} tag="v1" onEdit={editor.edit} restore={restore} />
        {editor.dialog}
      </>
    )
  }

  it.each(['Corrected notes', ''])('edits prefilled fields, keeping the import metadata when the body becomes "%s"', async (replacement) => {
    const prefix = '> Published on github.com by @ada on 2026-09-14\n\n'
    const footer = '\n\n---\n_forge-import: 1 of 2 assets are not mirrored here (too large)._'
    const release = { ...pubRev('R1'), notes: prefix + 'First notes' + footer }
    act(() => root.render(<PublicPage initial={{ current: [release], previous: [] }} />))
    act(() => button(/Edit release v1/).click())
    const title = document.querySelector<HTMLInputElement>('#release-title')!
    const notes = document.querySelector<HTMLTextAreaElement>('#release-notes')!
    expect(title.value).toBe('One')
    expect(notes.value).toBe('First notes')
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(title, '')
      title.dispatchEvent(new Event('input', { bubbles: true }))
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(notes, replacement)
      notes.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => button(/Sign & publish/).click())
    expect(publish.mock.calls[0]![3]).toMatchObject({ name: null, notes: prefix + replacement + footer })
    expect(notesShown(publish.mock.calls[0]![3].notes)).toMatchObject({ body: replacement, published: { author: 'ada' }, omitted: { count: 1 } })
  })

  it('keeps incomplete notes intact when editing other fields', async () => {
    const release = { ...pubRev('R1'), notes: 'First notes\n\n' + longBodyTrailer('ab'.repeat(32), 6000) }
    act(() => root.render(<PublicPage initial={{ current: [release], previous: [] }} />))
    await act(async () => button(/Edit release v1/).click())
    const notes = document.querySelector<HTMLTextAreaElement>('#release-notes')!
    expect(notes.disabled).toBe(true)
    expect(notes.value).toBe(release.notesBody)
    await act(async () => button(/Sign & publish/).click())
    expect(publish.mock.calls[0]![3].notes).toBe('')
  })

  it('pre-ticks Yanked when editing a yanked public release so editing notes does not silently un-yank it, and unticking un-yanks', async () => {
    publish.mockResolvedValue({ release: { documentId: 'NEW' }, assets: [] })
    act(() => root.render(<PublicPage initial={{ current: [pubRev('R1', { yanked: true })], previous: [] }} />))
    act(() => button(/Edit release v1/).click())
    const yankedBox = document.querySelector<HTMLInputElement>('[data-testid="release-yanked"]')!
    expect(yankedBox.checked).toBe(true)
    await act(async () => button(/Sign & publish/).click())
    expect(publish.mock.calls[0]![3]).toMatchObject({ tagName: 'v1', yanked: true })

    // Re-open and untick Yanked -> explicitly writes yanked: false.
    act(() => button(/^Close$/).click())
    act(() => button(/Edit release v1/).click())
    const yankedBox2 = document.querySelector<HTMLInputElement>('[data-testid="release-yanked"]')!
    act(() => yankedBox2.click())
    expect(yankedBox2.checked).toBe(false)
    expect(document.body.textContent).toContain('un-yanks it')
    await act(async () => button(/Sign & publish/).click())
    expect(publish.mock.calls[1]![3]).toMatchObject({ tagName: 'v1', yanked: false })
  })

  it('supports Unpublish on a live public release (hides edit fields and passes unpublish: true)', async () => {
    publish.mockResolvedValue({ release: { documentId: 'UNPUB' }, assets: [] })
    act(() => root.render(<PublicPage initial={{ current: [pubRev('R1')], previous: [] }} />))
    act(() => button(/Edit release v1/).click())
    const unpubBox = document.querySelector<HTMLInputElement>('[data-testid="release-unpublish"]')!
    expect(unpubBox.checked).toBe(false)
    act(() => unpubBox.click())
    expect(document.querySelector('#release-title')).toBeNull()
    expect(document.querySelector('#release-notes')).toBeNull()
    expect(document.querySelector('[data-testid="release-yanked"]')).toBeNull()
    await act(async () => button(/Sign & unpublish/).click())
    expect(publish.mock.calls[0]![3]).toMatchObject({ tagName: 'v1', unpublish: true })
    expect(document.body.textContent).toContain('Release unpublished.')
    expect(document.querySelector('[data-testid="release-done"]')?.textContent).toContain('off the list')
  })

  it('supports Restore on an unpublished public release (no Unpublish switch, button reads Sign & restore)', async () => {
    publish.mockResolvedValue({ release: { documentId: 'RESTORED' }, assets: [] })
    act(() => root.render(<PublicPage initial={{ current: [], previous: [pubRev('U1', { delta: -1 })] }} restore />))
    act(() => button(/Restore release v1/).click())
    expect(document.body.textContent).toContain('Restore release v1')
    expect(document.querySelector('[data-testid="release-unpublish"]')).toBeNull()
    expect(document.querySelector('[data-testid="release-public-carry"]')?.textContent).toContain('was unpublished')
    await act(async () => button(/Sign & restore/).click())
    expect(publish.mock.calls[0]![3]).toMatchObject({ tagName: 'v1', yanked: false })
    expect(publish.mock.calls[0]![3].unpublish).toBeUndefined()
    expect(document.body.textContent).toContain('Release restored.')
  })
})
