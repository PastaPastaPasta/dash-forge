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
  /** Length of this format's own prefix on `line` (after preserved indent), or 0 when absent. */
  readonly own: (line: string) => number
  /** Length of a competing prefix to swap out rather than stack, or 0 when absent. */
  readonly replace?: (line: string) => number
  /** Recompute every non-blank line's prefix when adding (keeps numbered lists sequential). */
  readonly renumber?: boolean
  /** Keep leading spaces/tabs ahead of list markers so nested items toggle in place. */
  readonly preserveIndent?: boolean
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
    preserveIndent: true,
    prefix: () => '- ',
  },
  numberedList: {
    own: (line) => /^\d+\.\s/.exec(line)?.[0].length ?? 0,
    replace: (line) => /^[-*+]\s(?:\[[ xX]\](?:\s|$))?/.exec(line)?.[0].length ?? 0,
    renumber: true,
    preserveIndent: true,
    prefix: (i) => `${i + 1}. `,
  },
  taskList: {
    own: (line) => /^[-*+]\s\[[ xX]\](?:\s|$)/.exec(line)?.[0].length ?? 0,
    replace: (line) => /^(?:[-*+]\s|\d+\.\s)/.exec(line)?.[0].length ?? 0,
    preserveIndent: true,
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
  const indents = lines.map((line) => (spec.preserveIndent ? /^[ \t]*/.exec(line)![0] : ''))
  const rests = lines.map((line, i) => line.slice(indents[i]!.length))
  const ownLens = rests.map(spec.own)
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
    const indent = indents[i]!
    const rest = rests[i]!
    const at = indent.length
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
          if (spec.renumber && rest.slice(0, ownLen) !== candidate) {
            oldLen = ownLen
            newPrefix = candidate
          }
        } else {
          oldLen = spec.replace?.(rest) ?? 0
          newPrefix = candidate
        }
      }
    }

    const delta = newPrefix.length - oldLen
    outLines.push(oldLen === 0 && newPrefix === '' ? line : `${indent}${newPrefix}${rest.slice(oldLen)}`)

    const mapPos = (pos: number): number => {
      const col = pos - lineStart
      const nextCol = col < at ? col : at + newPrefix.length + Math.max(0, col - at - oldLen)
      return lineStart + shift + nextCol
    }
    if (start >= lineStart && start <= lineEnd) newStart = mapPos(start)
    if (end >= lineStart && end <= lineEnd) newEnd = mapPos(end)
    shift += delta
    offset = lineEnd + 1
  }
  if (end > blockEnd) newEnd = end + shift

  const replaced = outLines.join('\n')
  const out = `${value.slice(0, blockStart)}${replaced}${value.slice(blockEnd)}`
  return { value: out, start: newStart, end: Math.max(newStart, newEnd) }
}

const OPEN_FENCE_LINE = /^ {0,3}(`{3,})[^\n`]*$/
const OPEN_FENCE_BEFORE = /(?:^|\n)( {0,3}(`{3,})[^\n`]*\n)$/
const CLOSE_FENCE_LINE = /^ {0,3}(`{3,})[ \t]*$/
const CLOSE_FENCE_AFTER = /^\n( {0,3}(`{3,})[ \t]*)(?=\n|$)/
const CLOSE_FENCE_BARE = /^( {0,3}(`{3,})[ \t]*)(?=\n|$)/

function isClosingFenceLine(line: string, minTicks: number): boolean {
  const m = CLOSE_FENCE_LINE.exec(line)
  return m !== null && m[1]!.length >= minTicks
}

function hasClosingFenceLine(text: string, minTicks: number): boolean {
  return text.split('\n').some((line) => isClosingFenceLine(line, minTicks))
}

function closingFenceLen(after: string, minTicks: number, leadingNewline: boolean): number {
  const m = (leadingNewline ? CLOSE_FENCE_AFTER : CLOSE_FENCE_BARE).exec(after)
  if (m === null || m[2]!.length < minTicks) return 0
  return m[0].length
}

/** Extract the body of a single line-aligned fenced block, or null if `trimmed` is not one. */
function unwrapWholeBlock(trimmed: string): string | null {
  const firstNl = trimmed.indexOf('\n')
  if (firstNl === -1) return null
  const open = OPEN_FENCE_LINE.exec(trimmed.slice(0, firstNl))
  if (open === null) return null
  const openTicks = open[1]!.length
  const lastNl = trimmed.lastIndexOf('\n')
  if (!isClosingFenceLine(trimmed.slice(lastNl + 1), openTicks)) return null
  if (lastNl === firstNl) return ''
  const inner = trimmed.slice(firstNl + 1, lastNl)
  return hasClosingFenceLine(inner, openTicks) ? null : inner
}

/** Pick a backtick fence strictly longer than any backtick run inside `body` (at least 3). */
function pickFence(body: string): string {
  let maxTicks = 2
  for (const m of body.matchAll(/`+/g)) {
    if (m[0].length > maxTicks) maxTicks = m[0].length
  }
  return '`'.repeat(maxTicks + 1)
}

/** Wrap or unwrap a fenced code block around `[start, end)`. */
function applyCodeBlock(value: string, start: number, end: number): Edited {
  const selected = value.slice(start, end)
  const before = value.slice(0, start)
  const after = value.slice(end)

  // Unwrap when matching fences (3+ backticks, with or without a language tag) directly surround the selection.
  const openBefore = OPEN_FENCE_BEFORE.exec(before)
  if (openBefore !== null) {
    const openLen = openBefore[1]!.length
    const openTicks = openBefore[2]!.length
    if (!hasClosingFenceLine(selected, openTicks)) {
      const closeAfter = closingFenceLen(after, openTicks, true)
      if (closeAfter > 0) {
        const out = `${before.slice(0, -openLen)}${selected}${after.slice(closeAfter)}`
        return { value: out, start: start - openLen, end: end - openLen }
      }
      if (selected.endsWith('\n')) {
        const closeBare = closingFenceLen(after, openTicks, false)
        if (closeBare > 0) {
          const inner = selected.slice(0, -1)
          const out = `${before.slice(0, -openLen)}${inner}${after.slice(closeBare)}`
          return { value: out, start: start - openLen, end: start - openLen + inner.length }
        }
      }
    }
  }

  // Unwrap when the selection itself covers a single line-aligned fenced block.
  const atLineStart = start === 0 || before.endsWith('\n')
  const selectedTrailNl = selected.endsWith('\n')
  const atLineEnd = selectedTrailNl || after.length === 0 || after.startsWith('\n')
  if (atLineStart && atLineEnd) {
    const trimmed = selectedTrailNl ? selected.slice(0, -1) : selected
    const inner = unwrapWholeBlock(trimmed)
    if (inner !== null) {
      const trail = selectedTrailNl ? '\n' : ''
      const out = `${before}${inner}${trail}${after}`
      return { value: out, start, end: start + inner.length }
    }
  }

  // Wrap: keep a trailing newline outside the closing fence and pick a collision-safe fence length.
  const body = selectedTrailNl ? selected.slice(0, -1) : selected
  const fence = pickFence(body)
  const openFence = `${fence}\n`
  const closeFence = `\n${fence}`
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
