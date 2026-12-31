import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import type { ResultLine } from '@/lib/view/code-match'
import { collapsed, FileHit } from './code-search-content'

const line = (n: number, hit: boolean): ResultLine => ({ n, text: `l${n}`, ranges: hit ? [[0, 1]] : [], clippedStart: false, clippedEnd: false })

describe('a result collapsed', () => {
  it('stops after the third matching line and its next line of context, even inside one run', () => {
    // An include block: ten matching lines in a row, with context either side.
    const lines = [line(3, false), ...Array.from({ length: 10 }, (_, i) => line(4 + i, true)), line(14, false)]
    expect(collapsed(lines).map((l) => l.n)).toEqual([3, 4, 5, 6])
    const spread = [line(1, true), line(2, false), line(9, false), line(10, true), line(11, false), line(20, true), line(21, false), line(40, true)]
    expect(collapsed(spread).map((l) => l.n)).toEqual([1, 2, 9, 10, 11, 20, 21])
  })
})

describe('a result file', () => {
  const file = { path: 'src/a.ts', pathRanges: [], language: 'TypeScript', matchLines: 1, lines: [line(172, false), line(173, true)] }
  const hrefs = (over: object): string[] =>
    [...renderToStaticMarkup(<FileHit file={{ ...file, ...over } as never} addr={{ owner: 'o', name: 'n' }} linkRef="" />).matchAll(/href="([^"]+)"/g)].map((m) => m[1] as string)

  it('opens at its first match from its name, and at the line from anywhere on that line', () => {
    const [name, ...lines] = hrefs({})
    expect(name).toMatch(/path=src%2Fa\.ts#L173$/)
    expect(lines.map((h) => h.split('#')[1])).toEqual(['L172', 'L172', 'L173', 'L173'])
  })

  it('opens at the top when only its path matched', () => {
    expect(hrefs({ matchLines: 0, lines: [] })).toEqual([expect.not.stringContaining('#')])
  })
})
