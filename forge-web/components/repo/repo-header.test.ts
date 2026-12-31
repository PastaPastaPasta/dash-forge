/** Which repo tab a route lights (L-40: Stargazers lit Code). */

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { ArchivedBanner, TabLabel, VIEWS_WITH_OWN_H1, activeRepoTab, briefOnPhones, settingsTabFor, showsBoardsTab } from './repo-header'

describe('ArchivedBanner', () => {
  const addr = { owner: 'alice', name: 'notes' }
  it('gives a maintainer the way back: Settings, at the Danger zone', () => {
    const html = renderToStaticMarkup(createElement(ArchivedBanner, { addr, maintainer: true }))
    expect(html).toContain('This repo is archived: it is read-only.')
    expect(html).toMatch(/href="\/repo\/settings\/?\?owner=alice&amp;name=notes#danger"/)
  })

  it('tells anyone else the same, with no link', () => {
    const html = renderToStaticMarkup(createElement(ArchivedBanner, { addr, maintainer: false }))
    expect(html).toContain('This repo is archived: it is read-only.')
    expect(html).not.toContain('href')
  })
})

describe('TabLabel', () => {
  it('shortens Pull requests on a phone and keeps its name for a screen reader', () => {
    const html = renderToStaticMarkup(createElement(TabLabel, { label: 'Pull requests' }))
    expect(html).toBe('<span class="max-sm:sr-only">Pull requests</span><span class="sm:hidden" aria-hidden="true">PRs</span>')
    expect(renderToStaticMarkup(createElement(TabLabel, { label: 'Issues' }))).toBe('Issues')
  })
})

describe('briefOnPhones', () => {
  it('keeps Fork, Star and the description on the front page and drops them where the code is', () => {
    expect(briefOnPhones('/repo', true)).toBe(false)
    expect(briefOnPhones('/repo/', true)).toBe(false)
    for (const page of ['/repo/tree', '/repo/blob', '/repo/commit', '/repo/pull', '/repo/search']) expect(briefOnPhones(page, true)).toBe(true)
  })

  it('keeps them where the page shows only the header', () => {
    expect(briefOnPhones('/repo/tree', false)).toBe(false)
  })
})

describe('showsBoardsTab', () => {
  it('shows Boards where the network has them, and on a boards page only until it is known to have none', () => {
    expect(showsBoardsTab(true, 'issues')).toBe(true)
    expect(showsBoardsTab(null, 'boards')).toBe(true)
    expect(showsBoardsTab(undefined, 'boards')).toBe(true)
    expect(showsBoardsTab(false, 'boards')).toBe(false)
    expect(showsBoardsTab(null, 'issues')).toBe(false)
    expect(showsBoardsTab(false, 'code')).toBe(false)
  })
})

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

