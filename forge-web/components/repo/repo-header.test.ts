/** Which repo tab a route lights (L-40: Stargazers lit Code). */

import { describe, expect, it } from 'vitest'

import { VIEWS_WITH_OWN_H1, activeRepoTab, settingsTabFor } from './repo-header'

describe('settingsTabFor', () => {
  it('gives a member of the owning organization Settings, as a maintainer, so Fork is not their primary button', () => {
    expect(settingsTabFor(null, true)).toBe('settings')
    expect(settingsTabFor('writer', true)).toBe('settings')
    expect(settingsTabFor('maintainer', false)).toBe('settings')
  })

  it('gives another member Members and an outsider no tab', () => {
    expect(settingsTabFor('writer', false)).toBe('members')
    expect(settingsTabFor('reader', false)).toBe('members')
    expect(settingsTabFor(null, false)).toBeNull()
  })
})

describe('activeRepoTab', () => {
  it.each([
    ['/repo', 'code'],
    ['/repo/', 'code'],
    ['/repo/tree/', 'code'],
    ['/repo/branches', 'code'],
    ['/repo/tags/', 'code'],
    ['/repo/commit', 'code'],
    ['/repo/blame/', 'code'],
    ['/repo/issue/', 'issues'],
    ['/repo/pulls/new/', 'pulls'],
    ['/repo/release', 'releases'],
    ['/repo/boards/', 'boards'],
    ['/repo/board', 'boards'],
    ['/repo/board/settings/', 'boards'],
    ['/repo/settings/', 'settings'],
    ['/repo/settings/environments/', 'settings'],
    ['/repo/settings/bots/', 'settings'],
  ] as const)('%s lights %s', (path, tab) => {
    expect(activeRepoTab(path)).toBe(tab)
  })

  it('lights no tab on Stargazers, as on GitHub', () => {
    expect(activeRepoTab('/repo/stargazers')).toBeNull()
    expect(activeRepoTab('/repo/labels/')).toBe('issues')
    expect(activeRepoTab('/repo/milestones')).toBe('issues')
    expect(activeRepoTab('/repo/stargazers/')).toBeNull()
    // The security policy page, like Stargazers, sits under no tab.
    expect(activeRepoTab('/repo/security/')).toBeNull()
  })
})

describe('VIEWS_WITH_OWN_H1', () => {
  it('includes /repo/board and /repo/activity so RepoHeader does not emit a duplicate h1', () => {
    expect(VIEWS_WITH_OWN_H1).toContain('/repo/board')
    expect(VIEWS_WITH_OWN_H1).toContain('/repo/activity')
  })
})

