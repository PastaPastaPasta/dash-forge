/**
 * The formatting actions of the Markdown editor (keyboard shortcuts Cmd/Ctrl+B, I, E, K and the
 * composer toolbar): inline wrap/unwrap, links, line-prefixed blocks/lists, and fenced code
 * blocks — always returning the updated text and where the selection/caret should land.
 */

export type MarkdownFormat =
  | 'heading'
  | 'bold'
  | 'italic'
  | 'quote'
  | 'code'
  | 'codeBlock'
  | 'link'
  | 'bulletList'
  | 'numberedList'
  | 'taskList'

export interface Edited {
  readonly value: string
  readonly start: number
  readonly end: number
}

const INLINE_MARKS: Readonly<Record<'bold' | 'italic' | 'code', string>> = {
  bold: '**',
  italic: '_',
  code: '`',
}

const LINE_PREFIX: Readonly<Record<'heading' | 'quote' | 'bulletList' | 'taskList', string>> = {
  heading: '### ',
  quote: '> ',
  bulletList: '- ',
  taskList: '- [ ] ',
}

/** The format a Cmd/Ctrl+key press asks for, if any. */
export function formatForKey(key: string): MarkdownFormat | null {
  switch (key.toLowerCase()) {
    case 'b':
      return 'bold'
    case 'i':
      return 'italic'
    case 'e':
      return 'code'
    case 'k':
      return 'link'
    default:
      return null
  }
}

/**
 * Toggle a per-line prefix across all lines touched by `[start, end)`. Maps `start` and `end`
 * through the exact per-line length deltas so the caret or selection stays aligned.
 */
function toggleLineLines(
  value: string,
  start: number,
  end: number,
  match: (line: string) => number,
  prefixFor: (index: number) => string,
): Edited {
  const blockStart = start === 0 ? 0 : value.lastIndexOf('\n', start - 1) + 1
  const effEnd = end > start && value[end - 1] === '\n' ? end - 1 : end
  const nextNl = value.indexOf('\n', effEnd)
  const blockEnd = nextNl === -1 ? value.length : nextNl
  const lines = value.slice(blockStart, blockEnd).split('\n')
  const matches = lines.map(match)
  const remove = matches.every((len) => len > 0)

  let offset = blockStart
  let newStart = start
  let newEnd = end
  let shift = 0
  const outLines: string[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const lineStart = offset
    const lineEnd = lineStart + line.length
    const delta = remove ? -matches[i]! : prefixFor(i).length
    const nextLine = remove ? line.slice(matches[i]!) : `${prefixFor(i)}${line}`
    outLines.push(nextLine)

    if (start >= lineStart && start <= lineEnd) {
      const removedLen = remove ? matches[i]! : 0
      newStart = remove ? lineStart + shift + Math.max(0, start - lineStart - removedLen) : start + shift + delta
    }
    if (end >= lineStart && end <= lineEnd) {
      const removedLen = remove ? matches[i]! : 0
      newEnd = remove ? lineStart + shift + Math.max(0, end - lineStart - removedLen) : end + shift + delta
    }
    shift += delta
    offset = lineEnd + 1
  }
  if (end > blockEnd) newEnd = end + shift

  const replaced = outLines.join('\n')
  const out = `${value.slice(0, blockStart)}${replaced}${value.slice(blockEnd)}`
  return { value: out, start: newStart, end: Math.max(newStart, newEnd) }
}

/** Wrap or unwrap a fenced code block around `[start, end)`. */
function applyCodeBlock(value: string, start: number, end: number): Edited {
  const selected = value.slice(start, end)
  const before = value.slice(0, start)
  const after = value.slice(end)
  const openFence = '```\n'
  const closeFence = '\n```'
  if (before.endsWith(openFence) && after.startsWith(closeFence)) {
    const out = `${before.slice(0, -openFence.length)}${selected}${after.slice(closeFence.length)}`
    return { value: out, start: start - openFence.length, end: end - openFence.length }
  }
  const lead = before.length > 0 && !before.endsWith('\n') ? '\n' : ''
  const trail = after.length > 0 && !after.startsWith('\n') ? '\n' : ''
  const inserted = `${lead}${openFence}${selected}${closeFence}${trail}`
  const innerStart = start + lead.length + openFence.length
  return {
    value: `${before}${inserted}${after}`,
    start: innerStart,
    end: innerStart + selected.length,
  }
}

/** `value` with `[start, end)` formatted as `format`, and the selection after it. */
export function applyFormat(value: string, start: number, end: number, format: MarkdownFormat): Edited {
  if (format === 'codeBlock') return applyCodeBlock(value, start, end)
  if (format === 'numberedList') {
    return toggleLineLines(
      value,
      start,
      end,
      (line) => /^\d+\.\s/.exec(line)?.[0].length ?? 0,
      (i) => `${i + 1}. `,
    )
  }
  if (format in LINE_PREFIX) {
    const prefix = LINE_PREFIX[format as keyof typeof LINE_PREFIX]
    return toggleLineLines(
      value,
      start,
      end,
      (line) => (line.startsWith(prefix) ? prefix.length : 0),
      () => prefix,
    )
  }

  const selected = value.slice(start, end)
  const before = value.slice(0, start)
  const after = value.slice(end)
  if (format === 'link') {
    // A selected URL becomes the target; any other selection the text, with `url` selected.
    if (/^https?:\/\/\S+$/.test(selected)) {
      const text = 'text'
      const out = `${before}[${text}](${selected})${after}`
      return { value: out, start: start + 1, end: start + 1 + text.length }
    }
    const out = `${before}[${selected}](url)${after}`
    const urlAt = start + selected.length + 3
    return { value: out, start: urlAt, end: urlAt + 3 }
  }
  const mark = INLINE_MARKS[format as keyof typeof INLINE_MARKS]
  // Wrapped already, just outside the selection: unwrap.
  if (before.endsWith(mark) && after.startsWith(mark)) {
    const out = `${before.slice(0, -mark.length)}${selected}${after.slice(mark.length)}`
    return { value: out, start: start - mark.length, end: end - mark.length }
  }
  const out = `${before}${mark}${selected}${mark}${after}`
  return { value: out, start: start + mark.length, end: end + mark.length }
}
