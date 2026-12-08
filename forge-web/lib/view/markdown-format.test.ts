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

  it('leaves blank lines untouched and avoids prefix stacking on mixed selections', () => {
    // Blank lines inside a multi-line selection are ignored when deciding remove and left unprefixed.
    expect(applyFormat('- a\n\n- b', 0, 8, 'bulletList')).toEqual({ value: 'a\n\nb', start: 0, end: 4 })
    expect(applyFormat('a\n\nb', 0, 4, 'bulletList')).toEqual({ value: '- a\n\n- b', start: 2, end: 8 })
    expect(applyFormat('a\n   \nb', 0, 7, 'bulletList')).toEqual({ value: '- a\n   \n- b', start: 2, end: 11 })
    expect(applyFormat('a\n\nb', 0, 4, 'numberedList')).toEqual({ value: '1. a\n\n2. b', start: 3, end: 10 })
    expect(applyFormat('1. a\n\n2. b', 0, 10, 'numberedList')).toEqual({ value: 'a\n\nb', start: 0, end: 4 })
    expect(applyFormat('> a\n>\n> b', 0, 9, 'quote')).toEqual({ value: 'a\n\nb', start: 0, end: 4 })
    expect(applyFormat('> a\n\n> b', 0, 8, 'quote')).toEqual({ value: 'a\n\nb', start: 0, end: 4 })

    // Single blank line still inserts a prefix at the caret.
    expect(applyFormat('', 0, 0, 'bulletList')).toEqual({ value: '- ', start: 2, end: 2 })
    expect(applyFormat('a\n', 2, 2, 'quote')).toEqual({ value: 'a\n> ', start: 4, end: 4 })

    // Mixed already-prefixed and plain lines complete the format without doubling.
    expect(applyFormat('- a\nb', 0, 5, 'bulletList')).toEqual({ value: '- a\n- b', start: 0, end: 7 })
    expect(applyFormat('> a\nb', 0, 5, 'quote')).toEqual({ value: '> a\n> b', start: 0, end: 7 })
    expect(applyFormat('1. a\n- b', 0, 8, 'numberedList')).toEqual({ value: '1. a\n2. b', start: 0, end: 9 })
    expect(applyFormat('- a\n1. b', 0, 8, 'numberedList')).toEqual({ value: '1. a\n2. b', start: 3, end: 9 })

    // Competing heading or list prefixes swap cleanly instead of stacking.
    expect(applyFormat('## Title', 3, 8, 'heading')).toEqual({ value: '### Title', start: 4, end: 9 })
    expect(applyFormat('- [ ] todo', 0, 10, 'bulletList')).toEqual({ value: '- todo', start: 2, end: 6 })
    expect(applyFormat('- [x] done', 0, 10, 'taskList')).toEqual({ value: 'done', start: 0, end: 4 })
    expect(applyFormat('- one\n- two', 0, 11, 'taskList')).toEqual({ value: '- [ ] one\n- [ ] two', start: 6, end: 19 })
    expect(applyFormat('1. one\n2. two', 0, 13, 'bulletList')).toEqual({ value: '- one\n- two', start: 2, end: 11 })

    // Indented nested list items preserve leading whitespace instead of getting a second marker.
    expect(applyFormat('  - nested', 0, 10, 'bulletList')).toEqual({ value: '  nested', start: 0, end: 8 })
    expect(applyFormat('- parent\n  - nested', 0, 19, 'bulletList')).toEqual({ value: 'parent\n  nested', start: 0, end: 15 })
    expect(applyFormat('  - nested\nplain', 0, 16, 'bulletList')).toEqual({ value: '  - nested\n- plain', start: 0, end: 18 })
    expect(applyFormat('  - nested', 4, 10, 'taskList')).toEqual({ value: '  - [ ] nested', start: 8, end: 14 })
  })

  it('wraps and unwraps fenced code blocks with clean line breaks', () => {
    expect(applyFormat('let x = 1', 0, 9, 'codeBlock')).toEqual({ value: '```\nlet x = 1\n```', start: 4, end: 13 })
    expect(applyFormat('```\nlet x = 1\n```', 4, 13, 'codeBlock')).toEqual({ value: 'let x = 1', start: 0, end: 9 })
    expect(applyFormat('```ts\nlet x = 1\n```', 6, 15, 'codeBlock')).toEqual({ value: 'let x = 1', start: 0, end: 9 })
    expect(applyFormat('```ts\nlet x = 1\n```', 0, 19, 'codeBlock')).toEqual({ value: 'let x = 1', start: 0, end: 9 })
    expect(applyFormat('````\nx\n````', 5, 6, 'codeBlock')).toEqual({ value: 'x', start: 0, end: 1 })
    expect(applyFormat('x\ny', 0, 2, 'codeBlock')).toEqual({ value: '```\nx\n```\ny', start: 4, end: 5 })
    expect(applyFormat('hi', 2, 2, 'codeBlock')).toEqual({ value: 'hi\n```\n\n```', start: 7, end: 7 })
    // Content containing three-backtick fences wraps in a collision-safe 4-backtick fence and round-trips cleanly.
    const nested = 'a\n```\nb'
    const wrapped = applyFormat(nested, 0, nested.length, 'codeBlock')
    expect(wrapped).toEqual({ value: '````\na\n```\nb\n````', start: 5, end: 5 + nested.length })
    expect(applyFormat(wrapped.value, wrapped.start, wrapped.end, 'codeBlock')).toEqual({ value: nested, start: 0, end: nested.length })
    // Two separate fenced blocks (whether selected fully or from inside block 1 to inside block 2) are not unwrapped.
    const two = '```\na\n```\n\n```\nb\n```'
    expect(applyFormat(two, 0, two.length, 'codeBlock')).toEqual({
      value: `\`\`\`\`\n${two}\n\`\`\`\``,
      start: 5,
      end: 5 + two.length,
    })
    const across = applyFormat(two, 4, 16, 'codeBlock')
    expect(across.value.startsWith('```\n````\na\n```')).toBe(true)
  })

  it('maps keys to formats', () => {
    expect(formatForKey('b')).toBe('bold')
    expect(formatForKey('I')).toBe('italic')
    expect(formatForKey('e')).toBe('code')
    expect(formatForKey('k')).toBe('link')
    expect(formatForKey('x')).toBeNull()
  })
})
