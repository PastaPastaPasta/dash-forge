import { describe, expect, it } from 'vitest'
import { nextStepCopy, nextStepTone } from './pull-next-step'

describe('nextStepCopy', () => {
  it("says a maintainer reviews next while nobody has, naming the repo", () => {
    expect(nextStepCopy('none', 'w18-journey', 'main-patch-3', true)).toEqual({
      title: 'Next: a maintainer reviews it',
      body: 'Maintainers of w18-journey can approve it, ask for changes, or merge it. Their reviews and comments show up on this page.',
    })
    expect(nextStepCopy(null, 'calc', null, false).title).toBe('Next: a maintainer reviews it')
  })

  it('points to the fork branch when changes are requested', () => {
    expect(nextStepCopy('changes', 'calc', 'fix-1', true).body).toBe('Read the requested changes in the conversation, then commit them to fix-1 in your fork. This page then offers to update the pull request.')
    expect(nextStepCopy('changes', 'calc', 'fix-1', false).body).toContain('commit them to fix-1.')
  })

  it('says nothing is needed once approved', () => {
    expect(nextStepCopy('approved', 'calc', 'fix-1', true)).toEqual({ title: 'Approved', body: 'A maintainer of calc can merge it now. Nothing else is needed from you unless they ask.' })
  })

  it('waits for review, not merge, while another branch rule is unmet', () => {
    expect(nextStepTone('approved', 1)).toBe('required')
    expect(nextStepTone('approved', 0)).toBe('approved')
    expect(nextStepTone('changes', 2)).toBe('changes')
  })
})
