// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { RepoRef } from '@/lib/repo'
import { clearCodeOwnersCache } from '@/lib/view/codeowners'
import { Store } from '@/lib/view/diff-fixtures'

vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: null, ready: false, network: 'testnet' }) }))

import { CodeOwnerReviewers, useOwnerRequests, type OwnerReviewers } from './code-owners'

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

let root: Root | null = null
let host: HTMLDivElement | null = null
afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
})

function render(owners: OwnerReviewers): HTMLElement {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root!.render(<CodeOwnerReviewers owners={owners} partial={false} skip={new Set()} onToggle={() => {}} />))
  return host
}

describe('CodeOwnerReviewers', () => {
  it('says in one plain sentence that owners are not asked, never the read error', () => {
    const el = render({ file: 'CODEOWNERS', requests: null, loading: false, error: 'CODEOWNERS could not be read (object not in locator: ea062c99f4f18a5f0e6c9e31cf1ffa4850a18ffb)' })
    const text = el.querySelector('[data-testid="code-owners-error"]')?.textContent ?? ''
    expect(text).toBe("Code owners can't be asked for review from here, so request reviewers once the pull request is open.")
    expect(el.textContent).not.toMatch(/locator|ea062c9/)
  })

  it('shows nothing for a base without code owners', () => {
    expect(render({ file: null, requests: { request: [], skipped: [] }, loading: false, error: null }).textContent).toBe('')
  })
})

describe('useOwnerRequests', () => {
  const repo = { repoId: 'R', ownerId: 'O', name: 'r', visibility: 'public', forge: { core: 'C', collab: 'L', community: 'M', group: 'G' } } as unknown as RepoRef
  let seen: OwnerReviewers | null = null
  function Probe({ reader, baseOid }: { reader: Parameters<typeof useOwnerRequests>[0]['reader']; baseOid: string }): null {
    seen = useOwnerRequests({ repo, reader, readerKey: 'k', baseOid, changes: [], changesFailed: null, author: 'A' })
    return null
  }
  const mount = async (reader: Parameters<typeof useOwnerRequests>[0]['reader'], baseOid: string): Promise<void> => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    await act(async () => root!.render(<Probe reader={reader} baseOid={baseOid} />))
  }

  it('holds the form while the base repo is still loading', async () => {
    await mount('loading', 'ab'.repeat(20))
    expect(seen?.loading).toBe(true)
    expect(seen?.error).toBeNull()
  })

  it('says so when the base repo could not be loaded, and lets the form open', async () => {
    await mount('unavailable', 'ab'.repeat(20))
    expect(seen?.loading).toBe(false)
    expect(seen?.error).not.toBeNull()
  })

  it("reads the base's code owners through the reader it is given", async () => {
    clearCodeOwnersCache()
    const s = new Store()
    const tip = s.commit(s.files({ 'README.md': 'hi' }))
    await mount(s.reader(), tip)
    expect(seen?.loading).toBe(false)
    expect(seen?.error).toBeNull()
    expect(seen?.requests).toEqual({ request: [], skipped: [] })
  })
})
