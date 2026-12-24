// @vitest-environment jsdom
/**
 * Large and generated file diffs start held back, as GitHub's do: the file's header and +/- counts
 * show with one "Load diff" button instead of every line (a 1,121-line change made a commit page
 * 17,000 px tall). Picking the file in the list, a `#diff-file-N` link and inline comments on it
 * all show its lines.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DiffSides, FileChange, FilePatch, TextDiffLine } from '@/lib/view'
import { DiffView, InlineCommentsContext, LARGE_DIFF, deferReason, fileIndexOfHash, type InlineComments } from './diff-view'

vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }))
vi.mock('next/navigation', () => ({ usePathname: () => '/repo/commit/', useSearchParams: () => new URLSearchParams(), useRouter: () => ({ replace: () => undefined, push: () => undefined }) }))

const patches = new Map<string, FilePatch>()
vi.mock('@/lib/view', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/view')>()),
  loadFilePatch: (_sides: DiffSides, change: FileChange) => Promise.resolve(patches.get(change.path)!),
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const change = (path: string, status: FileChange['status'] = 'modified'): FileChange => ({ path, status, baseOid: 'a', headOid: 'b', baseMode: 0o100644, headMode: 0o100644, oid: 'b' })

function textPatch(c: FileChange, added: number): FilePatch {
  const full: TextDiffLine[] = Array.from({ length: added }, (_, i) => ({ kind: 'added', oldLine: null, newLine: i + 1, text: `line ${i + 1}` }))
  return { kind: 'text', change: c, full, added, deleted: 0 }
}

const SMALL = change('src/app.ts')
const BIG = change('static/index.html')
const LOCK = change('pnpm-lock.yaml')
const CHANGES = [SMALL, BIG, LOCK]

describe('deferReason', () => {
  it('holds back generated files and diffs over the threshold, never a placeholder', () => {
    expect(deferReason(SMALL, textPatch(SMALL, 3))).toBeNull()
    expect(deferReason(BIG, textPatch(BIG, LARGE_DIFF))).toBeNull()
    expect(deferReason(BIG, textPatch(BIG, LARGE_DIFF + 1))).toBe('large')
    expect(deferReason(LOCK, undefined)).toBe('generated')
    expect(deferReason(LOCK, { kind: 'placeholder', change: LOCK, reason: 'binary', note: 'Binary file.' })).toBeNull()
    expect(deferReason(BIG, undefined)).toBeNull()
  })
  it('reads only #diff-file-N fragments', () => {
    expect(fileIndexOfHash('#diff-file-12')).toBe(12)
    expect(fileIndexOfHash('#diff-file-')).toBeNull()
    expect(fileIndexOfHash('#L12')).toBeNull()
  })
})

describe('DiffView large and generated files', () => {
  let root: Root
  let el: HTMLDivElement

  beforeEach(() => {
    window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia
    Element.prototype.scrollIntoView = vi.fn()
    patches.clear()
    patches.set(SMALL.path, textPatch(SMALL, 3))
    patches.set(BIG.path, textPatch(BIG, 962))
    patches.set(LOCK.path, textPatch(LOCK, 10))
    el = document.createElement('div')
    document.body.append(el)
    root = createRoot(el)
  })
  afterEach(() => {
    act(() => root.unmount())
    el.remove()
    window.history.replaceState(null, '', '/')
  })

  async function show(inline: InlineComments | null = null): Promise<void> {
    vi.useFakeTimers()
    try {
      await act(async () => {
        root.render(
          <InlineCommentsContext.Provider value={inline}>
            <DiffView sides={{} as DiffSides} changes={CHANGES} truncated={false} />
          </InlineCommentsContext.Provider>,
        )
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500)
      })
    } finally {
      vi.useRealTimers()
    }
  }

  const file = (index: number): HTMLElement => el.querySelector<HTMLElement>(`#diff-file-${index}`)!
  const held = (index: number): HTMLElement | null => file(index).querySelector('[data-testid="diff-deferred"]')
  const table = (index: number): HTMLTableElement | null => file(index).querySelector('table')

  it('shows a small file, and holds back a large and a generated one with their counts in the header', async () => {
    await show()
    expect(table(0)).not.toBeNull()
    expect(held(0)).toBeNull()
    expect(held(1)?.textContent).toContain('Large diffs are not shown by default.')
    expect(table(1)).toBeNull()
    expect(file(1).textContent).toContain('+962')
    expect(held(2)?.textContent).toContain('Generated files are not shown by default.')
    expect(file(2).textContent).toContain('+10')
  })

  it('lists the files of a change of several, not of one (w30)', async () => {
    await show()
    expect(el.querySelector('[data-testid="diff-totals"]')).not.toBeNull()
    await act(async () => root.render(<DiffView key="one" sides={{} as DiffSides} changes={[SMALL]} truncated={false} />))
    expect(el.querySelector('[data-testid="diff-totals"]')).toBeNull()
    expect(file(0).textContent).toContain(SMALL.path)
  })

  it('"Load diff" shows the lines', async () => {
    await show()
    const button = held(1)!.querySelector('button')!
    expect(button.getAttribute('aria-label')).toBe('Load diff of static/index.html')
    await act(async () => button.click())
    expect(held(1)).toBeNull()
    expect(table(1)).not.toBeNull()
  })

  it('picking a held-back file in the file list shows its lines and jumps to it', async () => {
    await show()
    const pick = [...el.querySelectorAll('li button')].find((b) => b.textContent?.includes('pnpm-lock.yaml'))!
    await act(async () => (pick as HTMLButtonElement).click())
    expect(held(2)).toBeNull()
    expect(table(2)).not.toBeNull()
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled()
  })

  it('a #diff-file-N link shows that file, on arrival and when followed', async () => {
    window.history.replaceState(null, '', '/#diff-file-1')
    await show()
    expect(held(1)).toBeNull()
    expect(table(1)).not.toBeNull()
    expect(held(2)).not.toBeNull()
    window.history.replaceState(null, '', '/#diff-file-2')
    await act(async () => window.dispatchEvent(new HashChangeEvent('hashchange')))
    expect(held(2)).toBeNull()
  })

  it('a file with inline comments is never held back', async () => {
    const inline: InlineComments = { render: () => null, canComment: true, start: () => undefined, report: () => undefined, commented: (path) => path === BIG.path }
    await show(inline)
    expect(held(1)).toBeNull()
    expect(table(1)).not.toBeNull()
    expect(held(2)).not.toBeNull()
  })

  it('collapsing a held-back file and opening it again shows its lines', async () => {
    await show()
    const chevron = file(2).querySelector<HTMLButtonElement>('button[aria-expanded]')!
    await act(async () => chevron.click())
    expect(file(2).querySelector('[data-testid="diff-deferred"]')).toBeNull()
    await act(async () => chevron.click())
    expect(held(2)).toBeNull()
    expect(table(2)).not.toBeNull()
  })
})
