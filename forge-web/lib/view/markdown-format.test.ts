import { describe, expect, it } from 'vitest'
import { applyFormat, formatForKey } from './markdown-format'

describe('applyFormat', () => {
  it('wraps the selection and keeps it selected', () => {
    expect(applyFormat('a word here', 2, 6, 'bold')).toEqual({ value: 'a **word** here', start: 4, end: 8 })
    expect(applyFormat('a word here', 2, 6, 'italic')).toEqual({ value: 'a _word_ here', start: 3, end: 7 })
    expect(applyFormat('a word here', 2, 6, 'code')).toEqual({ value: 'a `word` here', start: 3, end: 7 })
  })

  it('unwraps a selection that is wrapped already', () => {
    expect(applyFormat('a **word** here', 4, 8, 'bold')).toEqual({ value: 'a word here', start: 2, end: 6 })
  })

  it('puts an empty mark pair at the caret', () => {
    expect(applyFormat('ab', 1, 1, 'bold')).toEqual({ value: 'a****b', start: 3, end: 3 })
  })

  it('makes a link, selecting the part left to type', () => {
    expect(applyFormat('see docs', 4, 8, 'link')).toEqual({ value: 'see [docs](url)', start: 11, end: 14 })
    const url = 'see https://example.org'
    expect(applyFormat(url, 4, url.length, 'link')).toEqual({ value: 'see [text](https://example.org)', start: 5, end: 9 })
  })

  it('toggles heading, quote, bullet list, and task list prefixes across lines', () => {
    expect(applyFormat('Title', 0, 5, 'heading')).toEqual({ value: '### Title', start: 4, end: 9 })
    expect(applyFormat('### Title', 4, 9, 'heading')).toEqual({ value: 'Title', start: 0, end: 5 })
    expect(applyFormat('a\nb', 0, 3, 'quote')).toEqual({ value: '> a\n> b', start: 2, end: 7 })
    expect(applyFormat('> a\n> b', 2, 7, 'quote')).toEqual({ value: 'a\nb', start: 0, end: 3 })
    expect(applyFormat('one\ntwo', 0, 7, 'bulletList')).toEqual({ value: '- one\n- two', start: 2, end: 11 })
    expect(applyFormat('- one\n- two', 2, 11, 'bulletList')).toEqual({ value: 'one\ntwo', start: 0, end: 7 })
    expect(applyFormat('todo', 0, 4, 'taskList')).toEqual({ value: '- [ ] todo', start: 6, end: 10 })
    expect(applyFormat('- [ ] todo', 6, 10, 'taskList')).toEqual({ value: 'todo', start: 0, end: 4 })
  })

  it('does not prefix the following line when selection ends right after a newline', () => {
    expect(applyFormat('one\ntwo', 0, 4, 'bulletList')).toEqual({ value: '- one\ntwo', start: 2, end: 6 })
  })

  it('toggles numbered lists with sequential numbers', () => {
    expect(applyFormat('first\nsecond', 0, 12, 'numberedList')).toEqual({ value: '1. first\n2. second', start: 3, end: 18 })
    expect(applyFormat('1. first\n2. second', 3, 18, 'numberedList')).toEqual({ value: 'first\nsecond', start: 0, end: 12 })
  })

  it('wraps and unwraps fenced code blocks with clean line breaks', () => {
    expect(applyFormat('let x = 1', 0, 9, 'codeBlock')).toEqual({ value: '```\nlet x = 1\n```', start: 4, end: 13 })
    expect(applyFormat('```\nlet x = 1\n```', 4, 13, 'codeBlock')).toEqual({ value: 'let x = 1', start: 0, end: 9 })
    expect(applyFormat('hi', 2, 2, 'codeBlock')).toEqual({ value: 'hi\n```\n\n```', start: 7, end: 7 })
  })

  it('maps keys to formats', () => {
    expect(formatForKey('b')).toBe('bold')
    expect(formatForKey('I')).toBe('italic')
    expect(formatForKey('e')).toBe('code')
    expect(formatForKey('k')).toBe('link')
    expect(formatForKey('x')).toBeNull()
  })
})
