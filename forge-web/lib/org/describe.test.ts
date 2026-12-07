import { describe, expect, it } from 'vitest'

import { describeTransition, quoteUri, type DescribeNames } from './describe'
import type { DecodedTransition } from './transition'

const names: DescribeNames = { org: 'acme', orgId: 'ORG', person: (id) => id, repo: () => null }

const configWith = (uris: string[]): DecodedTransition =>
  ({ action: 'create', documentType: 'config', documentId: 'C', data: { defaultBranch: 'main', backend: { mode: 1, uris } } }) as unknown as DecodedTransition

describe('advertised storage in a co-signer description', () => {
  it('keeps each address one quoted token', () => {
    expect(describeTransition(configWith(['https://a.example/), protected']), names)).toBe(
      'Set up a repository with default branch main; files read from “https://a.example/), protected”',
    )
    expect(quoteUri('https://a.example/”, “https://b.example/')).toBe('“https://a.example/\\u{201d}, \\u{201c}https://b.example/”')
    expect(quoteUri('https://a.example/\\u{202e}\nx')).toBe('“https://a.example/\\\\u{202e} x”')
  })

  it('escapes bidi overrides and other non-ASCII', () => {
    expect(describeTransition(configWith(['https://a.example/\u202Egpj.exe']), names)).toBe(
      'Set up a repository with default branch main; files read from “https://a.example/\\u{202e}gpj.exe”',
    )
    expect(quoteUri('https://\u0430.example/')).toBe('“https://\\u{430}.example/”')
  })

  it('never cuts the host of a long address', () => {
    const host = `${'a'.repeat(200)}.example`
    expect(quoteUri(`https://${host}/p`)).toBe(`“https://${host}/p”`)
    const path = `/${'b'.repeat(40)}/tail-of-the-path`
    const shown = quoteUri(`https://${host}${path}`)
    expect(shown.startsWith(`“https://${host}/bbbbbbb`)).toBe(true)
    expect(shown.endsWith('…the-path”')).toBe(true)
    expect(shown).toContain('…')
    expect(quoteUri(`https://a.example/${'c'.repeat(100)}/end`)).toBe(`“https://a.example/${'c'.repeat(30)}…${'c'.repeat(27)}/end”`)
  })

  it('shows a long address whole when its host is not recognized', () => {
    const odd = `https:/${'a'.repeat(60)}.example/${'p'.repeat(100)}`
    expect(quoteUri(odd)).toBe(`“${odd}”`)
  })
})
