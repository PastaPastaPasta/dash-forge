import { describe, expect, it } from 'vitest'

import { pullFormHidden } from './pull-form'

const main = { repoId: 'R', refName: 'refs/heads/main' }
const base = { headKey: '', base: 'refs/heads/main', repoId: 'R' }

describe('New pull request form (w18)', () => {
  it('hides when the base is the only branch to pick', () => {
    expect(pullFormHidden({ ...base, options: [main] })).toBe(true)
  })
  it('shows when another branch, or a fork branch, can be picked', () => {
    expect(pullFormHidden({ ...base, options: [main, { repoId: 'R', refName: 'refs/heads/fix' }] })).toBe(false)
    expect(pullFormHidden({ ...base, options: [main, { repoId: 'F', refName: 'refs/heads/main' }] })).toBe(false)
  })
  it('shows when a link or draft names the head, even before it is listed', () => {
    expect(pullFormHidden({ ...base, headKey: 'F:refs/heads/fix', options: [main] })).toBe(false)
  })
  it('keeps the form on a repo with no branches (its own note explains)', () => {
    expect(pullFormHidden({ ...base, options: [] })).toBe(false)
  })
})
