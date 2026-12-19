// @vitest-environment jsdom
/** The approvals card says each thing once (Wave 25): who asked for changes, and the author's next step inside it. */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { PullApprovals } from '@/lib/view'

vi.mock('@/components/author', () => ({ Author: ({ identityId }: { identityId: string }) => <span>{identityId}</span> }))

import { Approvals } from './approvals'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const HEAD = 'ab'.repeat(20)

function approvals(over: Partial<PullApprovals> = {}): PullApprovals {
  return {
    approvers: [],
    changesRequested: ['maint'],
    roles: new Map([['maint', 'maintainer']]),
    summary: { rows: [{ reviewer: 'maint', standing: { kind: 'changes', role: 'maintainer' } }], approvedBy: { maintainers: 0, writers: 0 }, changesRequestedBy: ['maint'] },
    policy: null,
    policyStatus: null,
    ...over,
  }
}

const render = (a: PullApprovals, next: string | null = null): void => {
  act(() => root.render(<Approvals approvals={a} headOid={HEAD} proved={{ headOid: HEAD, approvals: 0, changesRequested: 1 }} next={next} />))
}
const count = (text: string): number => (host.textContent ?? '').split(text).length - 1

describe('Approvals', () => {
  it('names who requested changes once, as the headline', () => {
    render(approvals())
    expect(count('Changes requested')).toBe(1)
    expect(host.querySelector('[data-testid="merge-verdicts-headline"] [data-testid="fold-changes"]')?.textContent).toBe('Changes requested by maint')
    expect(host.textContent).not.toContain('requested changes')
    expect(host.textContent).toContain('verified')
  })

  it("says the author's next step in place of the counting note", () => {
    render(approvals(), 'Read the requested changes in the conversation, then commit them to fix in your fork.')
    expect(host.querySelector('[data-testid="pull-next-step"]')?.textContent).toContain('commit them to fix in your fork')
    expect(host.textContent).not.toContain('Counts each')
    expect(count('Changes requested')).toBe(1)
  })

  it('still lists reviewers who do not count, and who approved', () => {
    render(
      approvals({
        approvers: ['w'],
        summary: {
          rows: [
            { reviewer: 'maint', standing: { kind: 'changes', role: 'maintainer' } },
            { reviewer: 'w', standing: { kind: 'approved', role: 'writer' } },
            { reviewer: 'old', standing: { kind: 'stale', verdict: 'approve', commitOid: 'cd'.repeat(20) } },
          ],
          approvedBy: { maintainers: 0, writers: 1 },
          changesRequestedBy: ['maint'],
        },
      }),
    )
    expect(host.querySelector('[data-testid="fold-approved"]')?.textContent).toContain('Approved by 1 writer')
    expect(host.textContent).toContain('w')
    expect(host.textContent).toContain('stale — new commits since')
    expect(count('Changes requested')).toBe(1)
  })

  it('with no reviews yet, the next step stands in for "nobody has reviewed"', () => {
    const none = approvals({ changesRequested: [], summary: { rows: [], approvedBy: { maintainers: 0, writers: 0 }, changesRequestedBy: [] } })
    render(none)
    expect(host.textContent).toContain('No maintainer or writer has approved')
    render(none, 'Maintainers of calc can approve it, ask for changes, or merge it.')
    expect(host.textContent).not.toContain('No maintainer or writer has approved')
    expect(host.textContent).toContain('Maintainers of calc can approve it')
  })
})
