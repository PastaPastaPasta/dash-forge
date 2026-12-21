// @vitest-environment jsdom
/**
 * The commit page's walk and the Verification card's view of it: the card shows a walk only for
 * the full id the page resolved the URL's id to, and a page that goes away stops its walk.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { BrowseReader } from '@/lib/browse'
import type { ResolvedRef } from '@/lib/repo'
import type { PinnedReach, RepoHome } from '@/lib/view'
import { resetCommitReach } from '@/lib/view/commit-reach'
import { Store } from '@/lib/view/diff-fixtures'
import type { ObjectReader } from '@/lib/view/tree-nav'

let search = ''
vi.mock('next/navigation', () => ({
  usePathname: () => '/repo/commit/',
  useSearchParams: () => new URLSearchParams(search),
}))

import { useCommitReach, useCommitReachCheck } from './use-commit-reach'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// r ← a ← tip on main; `off` is no ancestor of tip, but is of `side`'s tip.
const s = new Store()
const t = s.files({ 'f.txt': 'x' })
const r = s.commit(t)
const a = s.commit(t, [r])
const tip = s.commit(t, [a])
const off = s.commit(t, [r], 'off')
const sideTip = s.commit(t, [off], 'side tip')

const branch = (name: string, oid: string): ResolvedRef => ({ refName: `refs/heads/${name}`, refNameHash: '', state: { state: 'resolved', oid, author: 'x', createdAt: 1 } })
const home = { repo: { repoId: 'repo' }, defaultBranch: 'main', branches: [branch('main', tip), branch('side', sideTip)], tags: [] } as unknown as RepoHome
let SHORT = ''

let root: Root
let el: HTMLDivElement
let card: PinnedReach | undefined

function Page({ reader, loading, full }: { reader: ObjectReader; loading: boolean; full?: string }): null {
  useCommitReachCheck(reader as BrowseReader, home, SHORT, { loading, ...(full === undefined ? {} : { full }) })
  card = useCommitReach(home, SHORT)
  return null
}

async function render(props: { reader: ObjectReader; loading: boolean; full?: string }): Promise<void> {
  await act(async () => root.render(<Page {...props} />))
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((done) => setTimeout(done, 0))
  })
}

beforeEach(() => {
  search = ''
  SHORT = a.slice(0, 7)
  el = document.createElement('div')
  root = createRoot(el)
  card = undefined
})

afterEach(() => {
  act(() => root.unmount())
  resetCommitReach()
})

describe('useCommitReach', () => {
  it('shows only the walk of the commit the short id resolves to now', async () => {
    const reader = s.reader()
    await render({ reader, loading: false, full: a })
    await settle()
    expect(card?.result).toEqual({ state: 'found', back: 1 })

    await render({ reader, loading: true })
    expect(card?.result).toEqual({ state: 'checking' })
    // A commit the URL's id does not name (another commit, or the commit an annotated tag peels to): no walk is shown.
    await render({ reader, loading: false, full: off })
    await settle()
    expect(card).toBeUndefined()
  })

  it('a URL naming a commit that is not in the history settles not found', async () => {
    SHORT = off.slice(0, 7)
    await render({ reader: s.reader(), loading: false, full: off })
    await settle()
    expect(card?.result).toEqual({ state: 'not-found', checked: 3, reason: 'end' })
  })

  it('looks in the branch the commit was opened from (?branch=), not the default branch', async () => {
    SHORT = off.slice(0, 7)
    search = 'branch=side'
    await render({ reader: s.reader(), loading: false, full: off })
    await settle()
    expect(card?.name).toBe('side')
    expect(card?.result).toEqual({ state: 'found', back: 1 })
  })

  it('looks in the default branch when ?branch= names none of the repo’s', async () => {
    SHORT = a.slice(0, 7)
    search = 'branch=gone'
    await render({ reader: s.reader(), loading: false, full: a })
    await settle()
    expect(card?.name).toBe('main')
    expect(card?.result).toEqual({ state: 'found', back: 1 })
  })

  it("never vouches for an annotated tag by the commit it peels to", async () => {
    SHORT = 'f'.repeat(40)
    await render({ reader: s.reader(), loading: false, full: a })
    await settle()
    expect(card).toBeUndefined()
  })

  it('shows no walk while the short id is ambiguous', async () => {
    const reader = s.reader()
    await render({ reader, loading: false, full: a })
    await settle()
    expect(card?.result).toEqual({ state: 'found', back: 1 })
    await render({ reader, loading: true })
    expect(card?.result).toEqual({ state: 'checking' })
    await render({ reader, loading: false })
    expect(card).toBeUndefined()
  })

  it('stops reading once the page goes away', async () => {
    const reads: string[] = []
    const waiting: Array<() => void> = []
    const gated: ObjectReader = {
      readObject: (oid, opts) => {
        reads.push(oid)
        return new Promise((resolve, reject) => waiting.push(() => s.reader().readObject(oid, opts).then(resolve, reject)))
      },
    }
    SHORT = r.slice(0, 7)
    await render({ reader: gated, loading: false, full: r })
    await settle()
    expect(reads).toEqual([tip])
    act(() => root.unmount())
    root = createRoot(el)
    waiting.splice(0).forEach((go) => go())
    await settle()
    waiting.splice(0).forEach((go) => go())
    await settle()
    expect(reads).toEqual([tip])
  })
})
