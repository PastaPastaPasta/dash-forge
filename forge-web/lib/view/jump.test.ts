/**
 * The jump box: paths and ids go straight there; any other text opens the search results,
 * never a guess (a bare "hello" used to open an unrelated, empty hello.dash profile).
 */

import { describe, expect, it } from 'vitest'

import { parseJump, searchHref } from './jump'

const ME = 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr'

describe('parseJump', () => {
  it('reads owner/name, owner/name#n, @name, an identity id and #n as direct jumps', () => {
    expect(parseJump('alice/project', false)).toEqual({ kind: 'repo', owner: 'alice', name: 'project' })
    expect(parseJump('@alice/project#12', false)).toEqual({ kind: 'repo', owner: 'alice', name: 'project', number: 12 })
    expect(parseJump('@alice', false)).toEqual({ kind: 'profile', name: 'alice' })
    expect(parseJump(ME, false)).toEqual({ kind: 'profile', name: ME })
    expect(parseJump(' #42 ', true)).toEqual({ kind: 'number', number: 42 })
    expect(parseJump('', true)).toBeNull()
    expect(parseJump('   ', true)).toBeNull()
  })
  it('searches a bare word instead of jumping to a profile or repo of that name', () => {
    expect(parseJump('hello', false)).toEqual({ kind: 'search', text: 'hello' })
    expect(parseJump(' alice ', true)).toEqual({ kind: 'search', text: 'alice' })
  })
  it('searches free text, such as an organization name, rather than doing nothing', () => {
    expect(parseJump('W8 Walk Guild', false)).toEqual({ kind: 'search', text: 'W8 Walk Guild' })
    expect(parseJump('a/b/c', false)).toEqual({ kind: 'search', text: 'a/b/c' })
  })
  it('explains #n outside a repo', () => {
    expect(parseJump('#3', false)).toMatchObject({ kind: 'invalid' })
  })
})

describe('searchHref', () => {
  it('opens Explore with the text as its query', () => {
    expect(searchHref(' hello ')).toBe('/explore/?q=hello')
    expect(searchHref('W8 Walk Guild')).toBe('/explore/?q=W8%20Walk%20Guild')
  })
})
