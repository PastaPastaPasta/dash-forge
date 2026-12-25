import { describe, expect, it } from 'vitest'

import type { DiscoveredRepo } from './discovery'
import { orgResults, repoResults, searchBoxText, searchTerms } from './search'

const ME = 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr'
const OTHER = '7Ej2YTftCL23mVwvhviak8ZJMmpqcsVj7CU5KPxzyy4h'

const repo = (slug: string, ownerId = ME): DiscoveredRepo => ({
  key: `${slug}-${ownerId.slice(0, 4)}`,
  ownerId,
  name: slug,
  slug,
  description: '',
  createdAt: 0,
  visibility: 'public',
})

describe('searchTerms', () => {
  it('a word: index prefix and a DPNS label to resolve exactly', () => {
    expect(searchTerms(' Hello ')).toEqual({ text: 'Hello', needle: 'hello', prefix: 'hello', dpnsLabel: 'hello', identityId: null })
    expect(searchTerms('@alice.dash')).toMatchObject({ needle: 'alice.dash', dpnsLabel: 'alice' })
  })
  it('free text: no repo prefix and no DPNS read', () => {
    expect(searchTerms('W8 Walk Guild')).toMatchObject({ needle: 'w8 walk guild', prefix: null, dpnsLabel: null })
    expect(searchTerms('ab').dpnsLabel).toBeNull()
    expect(searchTerms('my_repo').dpnsLabel).toBeNull()
    expect(searchTerms('my_repo').prefix).toBe('my_repo')
  })
  it('text with a slash reads no repo prefix (the heading and the index would disagree)', () => {
    expect(searchTerms('a/b/c').prefix).toBeNull()
  })
  it('an identity id is its own profile', () => {
    expect(searchTerms(ME).identityId).toBe(ME)
  })
})

describe('repoResults', () => {
  it('finds my repo whose name contains the text, which the name-prefix index cannot (w8-hello for "hello")', () => {
    const indexed = [repo('hello-world', OTHER), repo('hellofresh', OTHER)]
    const known = [repo('w8-hello'), repo('unrelated')]
    expect(repoResults(indexed, known, 'hello').map((r) => r.slug)).toEqual(['w8-hello', 'hello-world', 'hellofresh'])
  })
  it('puts exact names first and lists each repo once', () => {
    const mine = repo('hello')
    const indexed = [repo('hello-a', OTHER), mine, repo('hello', OTHER)]
    const out = repoResults(indexed, [mine, repo('say-hello')], 'hello')
    expect(out.map((r) => r.key)).toEqual([mine.key, repo('hello', OTHER).key, repo('say-hello').key, repo('hello-a', OTHER).key])
  })
  it('then lists the repos of the person the text names, and descriptions that contain it, from the repos already read', () => {
    const known = [{ ...repo('2crow', OTHER), description: 'Decentralized Escrow' }, repo('tool', ME), repo('other', OTHER)]
    expect(repoResults([], known, 'escrow').map((r) => r.slug)).toEqual(['2crow'])
    expect(repoResults([], known, 'alice', ME).map((r) => r.slug)).toEqual(['tool'])
    expect(repoResults([], known, 'nothing')).toEqual([])
  })
  it('matches display names case-insensitively, and nothing for empty text', () => {
    expect(repoResults([], [{ ...repo('x1'), name: 'Hello Tool' }], 'hello tool')).toHaveLength(1)
    expect(repoResults([repo('a')], [repo('b')], '')).toEqual([])
  })
})

describe('orgResults', () => {
  const orgs = [
    { orgId: OTHER, label: 'W8 Walk Guild' },
    { orgId: ME, label: 'Other Co' },
  ]
  it('matches the name inside, case-insensitively, or the id exactly', () => {
    expect(orgResults(orgs, searchTerms('w8 walk guild'))).toEqual([orgs[0]])
    expect(orgResults(orgs, searchTerms('guild'))).toEqual([orgs[0]])
    expect(orgResults(orgs, searchTerms(ME))).toEqual([orgs[1]])
    expect(orgResults(orgs, searchTerms('zzz'))).toEqual([])
  })
})

describe('searchBoxText', () => {
  it('mentions organizations in neither the label nor the placeholder where they are off (mainnet)', () => {
    const off = searchBoxText(false)
    expect(`${off.label} ${off.placeholder}`).not.toMatch(/organi[sz]ation/i)
    expect(off).toEqual({ label: 'Search repos and profiles', placeholder: 'Search repos and people…' })
    expect(searchBoxText(true).label).toBe('Search repos, profiles and organizations')
  })
})
