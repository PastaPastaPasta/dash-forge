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

interface LineFormatSpec {
  /** Length of this format's own prefix on `line`, or 0 when absent. */
  readonly own: (line: string) => number
  /** Length of a competing prefix to swap out rather than stack, or 0 when absent. */
  readonly replace?: (line: string) => number
  /** Recompute every non-blank line's prefix when adding (keeps numbered lists sequential). */
  readonly renumber?: boolean
  /** Prefix to insert for the `itemIndex`-th formatted line (0-based). */
  readonly prefix: (itemIndex: number) => string
}

const LINE_FORMATS: Readonly<
  Record<'heading' | 'quote' | 'bulletList' | 'numberedList' | 'taskList', LineFormatSpec>
> = {
  heading: {
    own: (line) => /^###\s/.exec(line)?.[0].length ?? 0,
    replace: (line) => /^#{1,6}\s/.exec(line)?.[0].length ?? 0,
    prefix: () => '### ',
  },
  quote: {
    own: (line) => /^>[ \t]?/.exec(line)?.[0].length ?? 0,
    prefix: () => '> ',
  },
  bulletList: {
    own: (line) => /^[-*+]\s(?!\[[ xX]\](?:\s|$))/.exec(line)?.[0].length ?? 0,
    replace: (line) => /^(?:[-*+]\s\[[ xX]\](?:\s|$)|\d+\.\s)/.exec(line)?.[0].length ?? 0,
    prefix: () => '- ',
  },
  numberedList: {
    own: (line) => /^\d+\.\s/.exec(line)?.[0].length ?? 0,
    replace: (line) => /^[-*+]\s(?:\[[ xX]\](?:\s|$))?/.exec(line)?.[0].length ?? 0,
    renumber: true,
    prefix: (i) => `${i + 1}. `,
  },
  taskList: {
    own: (line) => /^[-*+]\s\[[ xX]\](?:\s|$)/.exec(line)?.[0].length ?? 0,
    replace: (line) => /^(?:[-*+]\s|\d+\.\s)/.exec(line)?.[0].length ?? 0,
    prefix: () => '- [ ] ',
  },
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
 * Toggle a per-line prefix across all lines touched by `[start, end)`.
 *
 * On multi-line selections, blank or whitespace-only lines are ignored when deciding whether to
 * remove and left untouched instead of turning into empty items. When adding, lines that already
 * carry the target prefix are preserved rather than stacked (except numbered lists, which renumber
 * sequentially), and competing list or heading prefixes are swapped cleanly.
 */
function toggleLineLines(value: string, start: number, end: number, spec: LineFormatSpec): Edited {
  const blockStart = start === 0 ? 0 : value.lastIndexOf('\n', start - 1) + 1
  const effEnd = end > start && value[end - 1] === '\n' ? end - 1 : end
  const nextNl = value.indexOf('\n', effEnd)
  const blockEnd = nextNl === -1 ? value.length : nextNl
  const lines = value.slice(blockStart, blockEnd).split('\n')
  const multiLine = lines.length > 1
  const ownLens = lines.map(spec.own)
  const isBlank = lines.map((line) => line.trim() === '')
  const activeIndices = lines.map((_, i) => i).filter((i) => !multiLine || !isBlank[i])
  const remove = activeIndices.length > 0 && activeIndices.every((i) => ownLens[i]! > 0)

  let offset = blockStart
  let newStart = start
  let newEnd = end
  let shift = 0
  let itemIndex = 0
  const outLines: string[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const lineStart = offset
    const lineEnd = lineStart + line.length
    let oldLen = 0
    let newPrefix = ''

    if (!multiLine || !isBlank[i]) {
      const ownLen = ownLens[i]!
      if (remove) {
        oldLen = ownLen
      } else {
        const candidate = spec.prefix(itemIndex++)
        if (ownLen > 0) {
          if (spec.renumber && line.slice(0, ownLen) !== candidate) {
            oldLen = ownLen
            newPrefix = candidate
          }
        } else {
          oldLen = spec.replace?.(line) ?? 0
          newPrefix = candidate
        }
      }
    }

    const delta = newPrefix.length - oldLen
    outLines.push(oldLen === 0 && newPrefix === '' ? line : `${newPrefix}${line.slice(oldLen)}`)

    if (start >= lineStart && start <= lineEnd) {
      const col = start - lineStart
      newStart = lineStart + shift + newPrefix.length + Math.max(0, col - oldLen)
    }
    if (end >= lineStart && end <= lineEnd) {
      const col = end - lineStart
      newEnd = lineStart + shift + newPrefix.length + Math.max(0, col - oldLen)
    }
    shift += delta
    offset = lineEnd + 1
  }
  if (end > blockEnd) newEnd = end + shift

  const replaced = outLines.join('\n')
  const out = `${value.slice(0, blockStart)}${replaced}${value.slice(blockEnd)}`
  return { value: out, start: newStart, end: Math.max(newStart, newEnd) }
}

const OPEN_FENCE_BEFORE = /(?:^|\n)(```[^\n`]*\n)$/
const CLOSE_FENCE_AFTER = /^\n```(?=\n|$)/
const CLOSE_FENCE_BARE = /^```(?=\n|$)/
const WRAPPED_SINGLE_FENCE = /^```[^\n`]*\n([\s\S]*?)\n```$/
const EMPTY_SINGLE_FENCE = /^```[^\n`]*\n```$/

/** Wrap or unwrap a fenced code block around `[start, end)`. */
function applyCodeBlock(value: string, start: number, end: number): Edited {
  const selected = value.slice(start, end)
  const before = value.slice(0, start)
  const after = value.slice(end)

  // Unwrap when fences (with or without a language tag) sit directly around the selection.
  const openBefore = OPEN_FENCE_BEFORE.exec(before)
  if (openBefore !== null) {
    const openLen = openBefore[1]!.length
    if (CLOSE_FENCE_AFTER.test(after)) {
      const out = `${before.slice(0, -openLen)}${selected}${after.slice(4)}`
      return { value: out, start: start - openLen, end: end - openLen }
    }
    if (selected.endsWith('\n') && CLOSE_FENCE_BARE.test(after)) {
      const inner = selected.slice(0, -1)
      const out = `${before.slice(0, -openLen)}${inner}${after.slice(3)}`
      return { value: out, start: start - openLen, end: start - openLen + inner.length }
    }
  }

  // Unwrap when the selection itself covers a single line-aligned fenced block.
  const atLineStart = start === 0 || before.endsWith('\n')
  const selectedTrailNl = selected.endsWith('\n')
  const atLineEnd = selectedTrailNl || after.length === 0 || after.startsWith('\n')
  if (atLineStart && atLineEnd) {
    const trimmed = selectedTrailNl ? selected.slice(0, -1) : selected
    const wrapped = WRAPPED_SINGLE_FENCE.exec(trimmed)
    const inner = wrapped !== null ? wrapped[1]! : EMPTY_SINGLE_FENCE.test(trimmed) ? '' : null
    if (inner !== null && !/^```/m.test(inner)) {
      const trail = selectedTrailNl ? '\n' : ''
      const out = `${before}${inner}${trail}${after}`
      return { value: out, start, end: start + inner.length }
    }
  }

  // Wrap: keep a trailing newline outside the closing fence so it doesn't leave a blank line inside.
  const body = selectedTrailNl ? selected.slice(0, -1) : selected
  const openFence = '```\n'
  const closeFence = '\n```'
  const lead = before.length > 0 && !before.endsWith('\n') ? '\n' : ''
  const trail = selectedTrailNl || (after.length > 0 && !after.startsWith('\n')) ? '\n' : ''
  const inserted = `${lead}${openFence}${body}${closeFence}${trail}`
  const innerStart = start + lead.length + openFence.length
  return {
    value: `${before}${inserted}${after}`,
    start: innerStart,
    end: innerStart + body.length,
  }
}

/** `value` with `[start, end)` formatted as `format`, and the selection after it. */
export function applyFormat(value: string, start: number, end: number, format: MarkdownFormat): Edited {
  if (format === 'codeBlock') return applyCodeBlock(value, start, end)
  if (format in LINE_FORMATS) {
    return toggleLineLines(value, start, end, LINE_FORMATS[format as keyof typeof LINE_FORMATS])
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
