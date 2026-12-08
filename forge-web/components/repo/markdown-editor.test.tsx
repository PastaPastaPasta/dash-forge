// @vitest-environment jsdom
/**
 * The Markdown editor: Cmd/Ctrl+Enter submits, the cue under the field names a paid write's cost
 * first, Cmd/Ctrl+B formats, Cmd/Ctrl+Shift+P switches to the preview and back, and Escape
 * cancels an edit (asking first when the text changed).
 */

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/components/markdown-view', () => ({ MarkdownView: ({ source }: { source: string }) => <div data-testid="rendered">{source}</div> }))

import { MarkdownEditor } from './markdown-editor'
import type { CostPreview } from '@/lib/sdk'

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
  vi.restoreAllMocks()
})

const cost = { credits: 2_000_000, dash: 0.00002 } as unknown as CostPreview

function Harness(props: { onSubmit?: () => void; onCancel?: () => void; initial?: string; changed?: boolean }): JSX.Element {
  const [value, setValue] = useState(props.initial ?? '')
  return <MarkdownEditor id="f" label="Comment" value={value} onChange={setValue} onSubmit={props.onSubmit} submitLabel="comment" cost={cost} onCancel={props.onCancel} changed={props.changed ?? false} />
}

const field = (): HTMLTextAreaElement => el.querySelector('textarea')!
const key = (target: Element, init: KeyboardEventInit): void => {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
  })
}

describe('MarkdownEditor', () => {
  it('submits on Ctrl+Enter and names the cost in the cue', () => {
    const submit = vi.fn()
    act(() => root.render(<Harness onSubmit={submit} />))
    const cue = el.querySelector('[data-testid=submit-cue]')!
    expect(cue.textContent).toMatch(/Ctrl\+Enter to comment · costs ~0\.00002\d* DASH/)
    expect(field().getAttribute('aria-describedby')).toBe('f-cue')
    key(field(), { key: 'Enter', ctrlKey: true })
    expect(submit).toHaveBeenCalledTimes(1)
    key(field(), { key: 'Enter' })
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it('shows no cue without a submit action', () => {
    act(() => root.render(<Harness />))
    expect(el.querySelector('[data-testid=submit-cue]')).toBeNull()
  })

  it('bolds the selection on Ctrl+B', () => {
    act(() => root.render(<Harness initial="make this bold" />))
    field().setSelectionRange(10, 14)
    key(field(), { key: 'b', ctrlKey: true })
    expect(field().value).toBe('make this **bold**')
    expect([field().selectionStart, field().selectionEnd]).toEqual([12, 16])
  })

  it('leaves Ctrl+B to the field on a Mac, where ⌘B bolds', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
    act(() => root.render(<Harness initial="bold" />))
    field().setSelectionRange(0, 4)
    key(field(), { key: 'b', ctrlKey: true })
    expect(field().value).toBe('bold')
    key(field(), { key: 'b', metaKey: true })
    expect(field().value).toBe('**bold**')
  })

  it('switches to the preview and back on Ctrl+Shift+P', () => {
    act(() => root.render(<Harness initial="**hi**" />))
    key(field(), { key: 'P', ctrlKey: true, shiftKey: true })
    const preview = el.querySelector('[data-testid=markdown-preview]') as HTMLElement
    expect(preview.textContent).toBe('**hi**')
    expect(document.activeElement).toBe(preview)
    key(preview, { key: 'P', ctrlKey: true, shiftKey: true })
    expect(document.activeElement).toBe(field())
  })

  it('cancels on Escape, asking in an in-app dialog when the text changed', async () => {
    const cancel = vi.fn()
    act(() => root.render(<Harness onCancel={cancel} />))
    key(field(), { key: 'Escape' })
    expect(cancel).toHaveBeenCalledTimes(1)

    const native = vi.spyOn(window, 'confirm')
    act(() => root.render(<Harness onCancel={cancel} changed />))
    key(field(), { key: 'Escape' })
    expect(native).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledTimes(1)
    const dialog = el.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain('Discard your changes?')

    // Cancelling the dialog keeps the edit open.
    const cancelBtn = [...dialog!.querySelectorAll('button')].find((b) => b.textContent === 'Cancel') as HTMLButtonElement
    await act(async () => {
      cancelBtn.click()
    })
    expect(el.querySelector('[role="dialog"]')).toBeNull()
    expect(cancel).toHaveBeenCalledTimes(1)

    // Confirming the dialog discards and calls onCancel.
    key(field(), { key: 'Escape' })
    const discardBtn = el.querySelector<HTMLButtonElement>('[data-testid="confirm-action"]')!
    await act(async () => {
      discardBtn.click()
    })
    expect(cancel).toHaveBeenCalledTimes(2)
  })

  it('supports arrow-key tab navigation with roving tabIndex', () => {
    act(() => root.render(<Harness initial="**hi**" />))
    const [writeTab, previewTab] = [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    expect(writeTab!.tabIndex).toBe(0)
    expect(previewTab!.tabIndex).toBe(-1)
    writeTab!.focus()
    key(writeTab!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(previewTab)
    expect(previewTab!.getAttribute('aria-selected')).toBe('true')
    expect(previewTab!.tabIndex).toBe(0)
    expect(writeTab!.tabIndex).toBe(-1)
    key(previewTab!, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(writeTab)
    expect(writeTab!.getAttribute('aria-selected')).toBe('true')
  })

  it('renders an accessible formatting toolbar inside the Write panel with roving focus and hides it in Preview', () => {
    act(() => root.render(<Harness initial="hello world" />))
    const writePanel = el.querySelector<HTMLDivElement>('#f-write-panel')!
    const toolbar = el.querySelector<HTMLDivElement>('[data-testid="markdown-toolbar"]')!
    expect(toolbar).not.toBeNull()
    expect(writePanel.contains(toolbar)).toBe(true)
    expect(toolbar.className).toContain('overflow-x-auto')
    expect(field().className).toContain('coarse:min-h-[120px]')
    expect(toolbar.getAttribute('role')).toBe('toolbar')
    expect(toolbar.getAttribute('aria-controls')).toBe('f')

    const buttons = [...toolbar.querySelectorAll<HTMLButtonElement>('button')]
    expect(buttons.length).toBe(10)
    expect(buttons.every((b) => b.className.includes('shrink-0'))).toBe(true)
    expect(buttons.map((b) => b.tabIndex)).toEqual([0, -1, -1, -1, -1, -1, -1, -1, -1, -1])

    // ArrowRight / ArrowLeft / End / Home move roving focus within the toolbar.
    buttons[0]!.focus()
    key(buttons[0]!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(buttons[1])
    expect(buttons[1]!.tabIndex).toBe(0)
    expect(buttons[0]!.tabIndex).toBe(-1)
    key(buttons[1]!, { key: 'End' })
    expect(document.activeElement).toBe(buttons[9])
    key(buttons[9]!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(buttons[0])
    key(buttons[0]!, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(buttons[9])
    key(buttons[9]!, { key: 'Home' })
    expect(document.activeElement).toBe(buttons[0])

    // Clicking a toolbar button formats the current textarea selection and keeps focus in the field.
    field().focus()
    field().setSelectionRange(6, 11)
    act(() => {
      el.querySelector<HTMLButtonElement>('[data-testid="md-tool-bold"]')!.click()
    })
    expect(field().value).toBe('hello **world**')
    expect([field().selectionStart, field().selectionEnd]).toEqual([8, 13])
    expect(document.activeElement).toBe(field())

    // Task list button prefixes the line.
    field().setSelectionRange(0, field().value.length)
    act(() => {
      el.querySelector<HTMLButtonElement>('[data-testid="md-tool-taskList"]')!.click()
    })
    expect(field().value).toBe('- [ ] hello **world**')

    // Preview tab hides the formatting toolbar.
    const previewTab = [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')][1]!
    act(() => previewTab.click())
    expect(el.querySelector('[data-testid="markdown-toolbar"]')).toBeNull()
  })
})
