// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import { CodeOwnerReviewers, type OwnerReviewers } from './code-owners'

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
