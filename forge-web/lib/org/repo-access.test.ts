import { describe, expect, it } from 'vitest'

import type { RepoHome } from '@/lib/view'
import { ADD_SELF_PARAM, askMaintainHref, asksOrgForMaintain, branchProtected, defaultAddRole, orgMemberRequestsApply } from './repo-access'

const ORG = 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr'
const ME = 'CJao2MVHL4x3f2Ko2xTUibnZ8G1t9exTPtvJnCbHAgDH'

const home = (visibility: 'public' | 'private', lane?: { access: string }): Pick<RepoHome, 'repo' | 'lane'> =>
  ({ repo: { ownerId: ORG, visibility }, lane }) as unknown as Pick<RepoHome, 'repo' | 'lane'>

describe('orgMemberRequestsApply', () => {
  it('holds for a public repo without members-only content', () => {
    expect(orgMemberRequestsApply(home('public'))).toBe(true)
    expect(orgMemberRequestsApply(home('public', { access: 'none' }))).toBe(true)
  })
  it('does not hold for a private repo, nor one with members-only content', () => {
    expect(orgMemberRequestsApply(home('private'))).toBe(false)
    expect(orgMemberRequestsApply(home('public', { access: 'member' }))).toBe(false)
  })
})

describe('branchProtected', () => {
  const cfg = (protectedPatterns: string[]): Pick<RepoHome, 'config'> => ({ config: { protectedPatterns } }) as unknown as Pick<RepoHome, 'config'>
  it('matches the default branch against the protected patterns', () => {
    expect(branchProtected(cfg(['refs/heads/main', 'refs/tags/**']), 'main')).toBe(true)
    expect(branchProtected(cfg(['refs/heads/main']), 'refs/heads/main')).toBe(true)
    expect(branchProtected(cfg(['refs/tags/**']), 'main')).toBe(false)
    expect(branchProtected(cfg([]), 'main')).toBe(false)
  })
  it('treats a repo whose config is not read as protected, as a new repo is', () => {
    expect(branchProtected({ config: null }, 'main')).toBe(true)
  })
})

describe('asksOrgForMaintain', () => {
  const base = { orgMember: true, requestsApply: true, viewer: ME, ownerId: ORG, role: null, roleKnown: true, roleFailed: false, protectedBranch: true } as const

  it('asks an org member who holds no role, or only Write on a protected branch', () => {
    expect(asksOrgForMaintain(base)).toBe('ask')
    expect(asksOrgForMaintain({ ...base, role: 'writer' })).toBe('ask')
    expect(asksOrgForMaintain({ ...base, role: 'triage' })).toBe('ask')
    expect(asksOrgForMaintain({ ...base, role: 'triage', protectedBranch: false })).toBe('ask')
  })

  it('leaves a writer the push steps when the branch is not protected', () => {
    expect(asksOrgForMaintain({ ...base, role: 'writer', protectedBranch: false })).toBeNull()
  })

  it('never asks a maintainer, someone outside the organization, or a signed-out visitor', () => {
    expect(asksOrgForMaintain({ ...base, role: 'maintainer' })).toBeNull()
    expect(asksOrgForMaintain({ ...base, orgMember: false })).toBeNull()
    expect(asksOrgForMaintain({ ...base, viewer: null })).toBeNull()
    expect(asksOrgForMaintain({ ...base, viewer: ORG })).toBeNull()
  })

  it('holds both back while the role is read, and falls back to the push steps if the read fails', () => {
    expect(asksOrgForMaintain({ ...base, roleKnown: false })).toBe('pending')
    expect(asksOrgForMaintain({ ...base, roleKnown: false, roleFailed: true })).toBeNull()
  })

  it('stays quiet where the organization cannot take the request', () => {
    expect(asksOrgForMaintain({ ...base, requestsApply: false })).toBeNull()
  })
})

describe('defaultAddRole', () => {
  it('starts an org member adding themselves on Maintain', () => {
    expect(defaultAddRole(true, ME, ME)).toBe('maintainer')
  })
  it('keeps Write for anyone else, and on a repo a person owns', () => {
    expect(defaultAddRole(true, ORG, ME)).toBe('writer')
    expect(defaultAddRole(true, null, ME)).toBe('writer')
    expect(defaultAddRole(true, ME, null)).toBe('writer')
    expect(defaultAddRole(false, ME, ME)).toBe('writer')
  })
})

it('askMaintainHref opens Settings → Members with the viewer in the add form', () => {
  const href = askMaintainHref({ owner: ORG, name: 'tools' }, ME)
  const url = new URL(href, 'https://forge.example')
  expect(url.pathname).toBe('/repo/settings/')
  expect(url.searchParams.get('owner')).toBe(ORG)
  expect(url.searchParams.get('name')).toBe('tools')
  expect(url.searchParams.get(ADD_SELF_PARAM)).toBe(ME)
  expect(url.hash).toBe('#collaborators')
})
