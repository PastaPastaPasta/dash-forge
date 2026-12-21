// @vitest-environment jsdom
/**
 * QW2-066: the issue and PR pickers (labels, assignees, reviewers, the list label filter) carry
 * no control inside a control (a checkbox in an option button), every button has a name, and
 * the assignee swatches are a named picture. QW2-060: in a private repo (where no milestone can
 * be defined yet) the milestone picker says so, rather than offering "Set milestone" that opens
 * onto "No open milestones".
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { LabelDef } from '@/lib/repo'
import { shortId } from '@/lib/utils'

vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }))
vi.mock('@/components/author', () => ({ Author: ({ identityId }: { identityId: string }) => <span>{identityId}</span> }))

const { AssigneePicker, LabelPicker, MilestonePicker, assigneesConfirm, labelsConfirm } = await import('./target-rail')
const { STANDARD_LABELS } = await import('@/lib/repo')
const { AssigneeAvatars } = await import('./issue-bits')
const { LabelFilter } = await import('./list-controls')
const { ReviewersCard } = await import('./reviewers-card')

const A = 'AaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaA'
const B = 'BbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbB'
const labels: LabelDef[] = [
  { name: 'bug', color: '#ee0701', description: "Something isn't working", retired: false, createdAt: 1, id: 'l1' },
  { name: 'docs', color: '#0075ca', description: '', retired: false, createdAt: 2, id: 'l2' },
]

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const render = (el: JSX.Element): void => act(() => root.render(el))
const click = (el: Element | null | undefined): void => act(() => (el as HTMLElement).click())
const button = (text: string): HTMLButtonElement | undefined =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text))

/** Every button has a name (text or aria-label) and holds no other control. */
function expectCleanButtons(): void {
  const buttons = [...host.querySelectorAll('button')]
  expect(buttons.length).toBeGreaterThan(0)
  for (const b of buttons) {
    expect(b.querySelector('input, button, select, textarea, a'), b.outerHTML).toBeNull()
    expect((b.getAttribute('aria-label') ?? b.textContent ?? '').trim(), b.outerHTML).not.toBe('')
  }
}

describe('issue sidebar pickers (QW2-066)', () => {
  it('the assignee picker: tick marks, not nested checkboxes, and a named add button', () => {
    render(<AssigneePicker assignees={[A]} members={[A, B]} canEdit onApply={() => undefined} />)
    click(button('Edit assignees'))
    const options = [...host.querySelectorAll('[data-testid="assignee-option"]')]
    expect(options.map((o) => o.getAttribute('aria-pressed'))).toEqual(['true', 'false'])
    expect(options.map((o) => o.querySelector('[data-checked]') !== null)).toEqual([true, false])
    expectCleanButtons()
    expect(host.querySelector('button[aria-label="Add this identity"]')).not.toBeNull()
  })

  it('the label picker: tick marks, not nested checkboxes', () => {
    render(<LabelPicker applied={['bug']} defs={labels} byName={new Map(labels.map((l) => [l.name, l]))} canEdit onApply={() => undefined} onDefine={() => undefined} />)
    click(button('Edit labels'))
    const options = [...host.querySelectorAll('[data-testid="label-option"]')]
    expect(options).toHaveLength(2)
    expect(options.map((o) => o.getAttribute('aria-pressed'))).toEqual(['true', 'false'])
    expectCleanButtons()
  })

  it('the list label filter: options are ticked, not nested checkboxes', () => {
    render(<LabelFilter labels={labels} selected={['docs']} onChange={() => undefined} />)
    click(button('Label'))
    const options = [...host.querySelectorAll('[role="option"]')]
    expect(options.map((o) => o.getAttribute('aria-selected'))).toEqual(['false', 'true'])
    expect(options.map((o) => o.querySelector('[data-checked]') !== null)).toEqual([false, true])
    expectCleanButtons()
  })

  it('the reviewer picker: tick marks, not nested checkboxes', () => {
    render(
      <ReviewersCard
        rows={[]}
        members={[{ identity: A, role: 'maintainer' }, { identity: B, role: 'writer' }] as never}
        author="Author"
        headOid={'0'.repeat(40)}
        membersKnown
        canRequest
        canDismiss={false}
        onRequest={() => undefined}
        onDismiss={() => undefined}
      />,
    )
    click(button('Request a review'))
    expect(host.querySelectorAll('[data-testid="reviewer-option"]')).toHaveLength(2)
    expectCleanButtons()
  })

  it('the assignee swatches are one named picture', () => {
    render(<AssigneeAvatars ids={[A, B]} />)
    const el = host.querySelector('[data-testid="assignees"]')
    expect(el?.getAttribute('role')).toBe('img')
    expect(el?.getAttribute('aria-label')).toBe(`Assigned to ${shortId(A)}, ${shortId(B)}`)
  })
})

describe('MilestonePicker (QW2-060)', () => {
  const setButton = (): HTMLButtonElement | undefined => button('Set milestone')
  it('says milestones are unavailable where none can be defined and none exist', () => {
    render(<MilestonePicker current={null} choices={[]} loading={false} canDefine={false} canEdit onChoose={() => undefined} />)
    expect(setButton()).toBeUndefined()
    expect(host.querySelector('[data-testid="milestone-unavailable"]')?.textContent).toMatch(/private repos/)
  })

  it('offers Set milestone where they can be defined, even with none yet', () => {
    render(<MilestonePicker current={null} choices={[]} loading={false} canDefine canEdit onChoose={() => undefined} />)
    expect(setButton()).toBeDefined()
    expect(host.querySelector('[data-testid="milestone-unavailable"]')).toBeNull()
  })

  it('offers it while the milestones are read, and when some exist', () => {
    render(<MilestonePicker current={null} choices={[]} loading canDefine={false} canEdit onChoose={() => undefined} />)
    expect(setButton()).toBeDefined()
    render(<MilestonePicker current={null} choices={[{ title: 'v1', closed: false }]} loading={false} canDefine={false} canEdit onChoose={() => undefined} />)
    expect(setButton()).toBeDefined()
  })
})

describe('label picker with and without labels', () => {
  const controlNames = (): string[] =>
    [...host.querySelectorAll('button, a, input')].map((el) => (el.getAttribute('aria-label') ?? el.textContent ?? '').trim())

  it('in a repo with no labels: says so, and offers one way forward, "Create a label", inline', () => {
    const onDefine = vi.fn()
    render(<LabelPicker applied={[]} defs={[]} byName={new Map()} canEdit onApply={() => undefined} onDefine={onDefine} manageHref="/repo/labels?r=x" />)
    click(button('Edit labels'))
    expect(host.querySelector('[data-testid="labels-empty"]')?.textContent).toBe('No labels in this repo yet')
    expect(controlNames()).toEqual(['Edit labels', 'Create a label'])
    expect(host.querySelector('[data-testid="manage-labels"]')).toBeNull()
    expect(host.querySelector('[role="group"][aria-label="Choose labels"]')).toBeNull()

    click(button('Create a label'))
    expect(button('Create a label')).toBeUndefined()
    const input = host.querySelector('input[aria-label="Label name"]') as HTMLInputElement
    expect(document.activeElement).toBe(input)
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'triage')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    click(button('Create label'))
    expect(onDefine).toHaveBeenCalledWith('triage', expect.any(String), '')
  })

  it('reopening a repo with no labels starts on "Create a label" again', () => {
    render(<LabelPicker applied={[]} defs={[]} byName={new Map()} canEdit onApply={() => undefined} onDefine={() => undefined} />)
    click(button('Edit labels'))
    click(button('Create a label'))
    click(button('Edit labels'))
    click(button('Edit labels'))
    expect(button('Create a label')).toBeDefined()
    expect(host.querySelector('input[aria-label="Label name"]')).toBeNull()
  })

  it('with labels: the link to the Labels page is "Manage labels", so no two controls share a name', () => {
    render(<LabelPicker applied={['bug']} defs={labels} byName={new Map(labels.map((l) => [l.name, l]))} canEdit onApply={() => undefined} onDefine={() => undefined} manageHref="/repo/labels?r=x" />)
    click(button('Edit labels'))
    const manage = host.querySelector('[data-testid="manage-labels"]')
    expect(manage?.textContent).toBe('Manage labels')
    expect(manage?.getAttribute('href')).toBe('/repo/labels?r=x')
    expect(host.querySelector('[data-testid="labels-empty"]')).toBeNull()
    expectCleanButtons()
    const names = controlNames()
    expect(new Set(names).size).toBe(names.length)
  })

  it('a repo whose labels are all retired, or a label applied without a definition, is not "no labels"', () => {
    const retired = labels.map((l) => ({ ...l, retired: true }))
    render(<LabelPicker applied={[]} defs={retired} byName={new Map()} canEdit onApply={() => undefined} onDefine={() => undefined} manageHref="/repo/labels?r=x" />)
    click(button('Edit labels'))
    expect(host.querySelector('[data-testid="labels-empty"]')).toBeNull()
    expect(host.querySelector('[data-testid="manage-labels"]')?.textContent).toBe('Manage labels')
    click(button('Edit labels'))
    render(<LabelPicker applied={['bug']} defs={[]} byName={new Map()} canEdit onApply={() => undefined} onDefine={() => undefined} />)
    click(button('Edit labels'))
    expect(host.querySelector('[data-testid="labels-empty"]')).toBeNull()
    expect(host.querySelectorAll('[data-testid="label-option"]')).toHaveLength(1)
  })

  it('in a public repo with no labels: offers the standard set to tick, and hands the ticks over on Apply', () => {
    const onApply = vi.fn()
    render(<LabelPicker applied={[]} defs={[]} byName={new Map()} canEdit onApply={onApply} onDefine={() => undefined} standard={STANDARD_LABELS} />)
    click(button('Edit labels'))
    expect(host.querySelector('[data-testid="labels-empty"]')).toBeNull()
    expect(host.querySelector('[data-testid="labels-standard"]')?.textContent).toContain('No labels in this repo yet')
    const options = [...host.querySelectorAll('[data-testid="label-option"]')]
    expect(options.map((o) => o.querySelector('[data-label]')?.getAttribute('data-label'))).toEqual(['bug', 'documentation', 'enhancement', 'good first issue', 'help wanted', 'question'])
    expect(options[0]?.textContent).toContain('Something isn’t working')
    expect(button('Create a label')).toBeDefined()
    click(options[0] as HTMLButtonElement)
    click(options[4] as HTMLButtonElement)
    click(button('Apply'))
    expect(onApply).toHaveBeenCalledWith({ add: ['bug', 'help wanted'], remove: [] })
    expectCleanButtons()
  })

  it('once the repo defines a label, the standard set is no longer offered', () => {
    render(<LabelPicker applied={[]} defs={labels} byName={new Map(labels.map((l) => [l.name, l]))} canEdit onApply={() => undefined} onDefine={() => undefined} standard={STANDARD_LABELS} />)
    click(button('Edit labels'))
    expect(host.querySelector('[data-testid="labels-standard"]')).toBeNull()
    expect(host.querySelectorAll('[data-testid="label-option"]')).toHaveLength(2)
  })

  it('with labels applied but none defined, still offers the standard set, less the applied names', () => {
    const onApply = vi.fn()
    render(<LabelPicker applied={['Bug', 'triage']} defs={[]} byName={new Map()} canEdit onApply={onApply} onDefine={() => undefined} standard={STANDARD_LABELS} />)
    click(button('Edit labels'))
    expect(host.querySelector('[data-testid="labels-standard"]')).not.toBeNull()
    const names = (): (string | null | undefined)[] => [...host.querySelectorAll('[data-testid="label-option"]')].map((o) => o.querySelector('[data-label]')?.getAttribute('data-label'))
    expect(names()).toEqual(['Bug', 'triage', 'documentation', 'enhancement', 'good first issue', 'help wanted', 'question'])
    click([...host.querySelectorAll('[data-testid="label-option"]')][2] as HTMLButtonElement)
    click(button('Apply'))
    expect(onApply).toHaveBeenCalledWith({ add: ['documentation'], remove: [] })
    expectCleanButtons()
  })
})

describe('labels confirm', () => {
  it('names the standard labels it creates first', () => {
    expect(labelsConfirm({ add: ['bug', 'triage'], remove: [] }, ['bug']).description).toContain('It first creates "bug" for this repo.')
    expect(labelsConfirm({ add: ['bug'], remove: [] }).description).not.toContain('creates')
  })
})

describe('assignees confirm', () => {
  it('names each person as the page does, and a short id only for one without a name', () => {
    const names = new Map([[A, 'w18contrib.dash']])
    const nameOf = (id: string): string => names.get(id) ?? shortId(id)
    const two = assigneesConfirm({ add: [A, B], remove: [] }, nameOf)
    expect(two.description).toContain(`assigns w18contrib.dash, ${shortId(B)}.`)
    expect(two.description).not.toContain(A)
    expect(assigneesConfirm({ add: [], remove: [A] }, nameOf).description).toContain('unassigns w18contrib.dash.')
  })
})
