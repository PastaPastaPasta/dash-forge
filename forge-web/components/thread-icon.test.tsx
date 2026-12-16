// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'

import type { InboxThread } from '@/lib/view/inbox'
import type { RowState } from '@/lib/view/thread-state'
import { ThreadIcon } from './thread-icon'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
afterEach(() => {
  for (const r of roots.splice(0)) act(() => r.unmount())
})

const repo = { id: 'R', ownerId: 'O', name: 'r', private: false }
const thread = (kind: 'issue' | 'pull'): InboxThread => {
  const target = { kind, number: 1, title: 't' }
  return { key: `R:${kind}:1`, repo, target, unread: 0, items: [{ id: 'c', kind: 'comment', repo, target, what: 'commented', actor: 'A', at: 1, read: true }] }
}

function render(t: InboxThread, state: RowState | undefined): HTMLElement {
  const el = document.createElement('div')
  const root = createRoot(el)
  roots.push(root)
  act(() => root.render(<ThreadIcon thread={t} state={state} />))
  return el
}

describe('ThreadIcon', () => {
  it('names a PR merged and an issue closed, with the state colour', () => {
    const pr = render(thread('pull'), 'done')
    expect(pr.querySelector('[data-testid="thread-state"]')?.getAttribute('data-state')).toBe('done')
    expect(pr.textContent).toBe('Merged pull request')
    expect(pr.querySelector('svg')?.getAttribute('class')).toContain('text-state-done')
    const issue = render(thread('issue'), 'done')
    expect(issue.textContent).toBe('Closed issue')
    expect(render(thread('pull'), 'closed').textContent).toBe('Closed pull request')
    expect(render(thread('issue'), 'open').textContent).toBe('Open issue')
  })

  it('keeps the plain icon until the state is read', () => {
    const el = render(thread('pull'), undefined)
    expect(el.querySelector('[data-testid="thread-state"]')).toBeNull()
    expect(el.querySelector('svg')?.getAttribute('class')).toContain('text-anvil-500')
  })
})
