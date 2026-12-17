import { describe, expect, it, vi } from 'vitest'

import type { ResolvedRef } from '@/lib/repo'
import type { Policy } from '@/lib/rules/v2'
import { selectRef, type RepoHome } from '@/lib/view'
import { fileEditAccess, policyRequiresReview, suggestPatchBranch, validateNewBranchName } from './file-edit-access'

vi.mock('@/lib/repo/members-branches', () => ({
  isListedMembersRef: vi.fn((_repoId: string, refName: string) => refName === 'refs/heads/secret-members'),
}))

const OID = 'aa'.repeat(20)

function makeRef(refName: string, extra: Partial<ResolvedRef> = {}): ResolvedRef {
  return {
    refName,
    refNameHash: '',
    state: { state: 'resolved', oid: OID },
    ...extra,
  } as unknown as ResolvedRef
}

function makeHome(overrides: Partial<RepoHome> = {}): RepoHome {
  return {
    repo: { repoId: 'R1', ownerId: 'OWNER', name: 'demo', visibility: 'public', forge: {} },
    v2: {},
    description: '',
    config: { defaultBranch: 'main', protectedPatterns: ['refs/heads/main'], archived: false, backendUris: [], backendMode: 0 },
    defaultBranch: 'main',
    branches: [makeRef('refs/heads/main'), makeRef('refs/heads/dev')],
    tags: [makeRef('refs/tags/v1.0.0')],
    starCount: 0,
    backend: { mode: 0, kind: 'platform', uris: [] },
    ...overrides,
  } as unknown as RepoHome
}

describe('fileEditAccess', () => {
  it('blocks viewers without push capability, archived repos, and unwritable private repos', () => {
    const home = makeHome()
    const main = selectRef(home.branches, home.tags, home.defaultBranch, 'main')

    expect(fileEditAccess({ home, role: null, selected: main }).allowed).toBe(false)
    expect(fileEditAccess({ home, role: 'reader', selected: main }).allowed).toBe(false)
    expect(fileEditAccess({ home, role: 'triage', selected: main }).allowed).toBe(false)

    const archived = makeHome({ config: { ...home.config!, archived: true } })
    expect(fileEditAccess({ home: archived, role: 'maintainer', selected: main }).allowed).toBe(false)

    const lockedPrivate = makeHome({
      repo: { ...home.repo, visibility: 'private' },
      private: { access: 'locked' },
    } as Partial<RepoHome>)
    expect(fileEditAccess({ home: lockedPrivate, role: 'maintainer', selected: main })).toEqual({
      allowed: false,
      reason: 'Unlock to write to this private repo.',
    })
  })

  it('rejects tags, pinned commit OIDs, diverged branches, deleted branches, and public members-only branches', () => {
    const home = makeHome({
      branches: [
        makeRef('refs/heads/main'),
        makeRef('refs/heads/diverged', {
          state: {
            state: 'diverged',
            heads: [
              { oid: OID, author: 'me', createdAt: 1, id: '1' },
              { oid: 'bb'.repeat(20), author: 'other', createdAt: 2, id: '2' },
            ],
          },
        }),
        makeRef('refs/heads/deleted', { state: { state: 'unborn' } }),
        makeRef('refs/heads/members-only', { audience: 'members' }),
        makeRef('refs/heads/secret-members'),
      ],
    })

    const tag = selectRef(home.branches, home.tags, home.defaultBranch, 'v1.0.0')
    const pinned = selectRef(home.branches, home.tags, home.defaultBranch, OID)
    const diverged = selectRef(home.branches, home.tags, home.defaultBranch, 'diverged')
    const deleted = selectRef(home.branches, home.tags, home.defaultBranch, 'deleted')
    const membersAudience = selectRef(home.branches, home.tags, home.defaultBranch, 'members-only')
    const listedMembers = selectRef(home.branches, home.tags, home.defaultBranch, 'secret-members')

    for (const selected of [tag, pinned, diverged, deleted, membersAudience, listedMembers]) {
      expect(fileEditAccess({ home, role: 'maintainer', selected }).allowed).toBe(false)
    }
  })

  it('allows direct commit for maintainer on protected branch and defaults to propose when policy requires review', () => {
    const home = makeHome()
    const main = selectRef(home.branches, home.tags, home.defaultBranch, 'main')

    const noPolicy = fileEditAccess({ home, role: 'maintainer', selected: main, policy: null })
    expect(noPolicy).toMatchObject({
      allowed: true,
      canDirect: true,
      canPropose: true,
      defaultMode: 'direct',
      isProtected: true,
      suggestedBranch: 'main-patch-1',
    })

    const approvalPolicy: Policy = { requiredApprovals: 1 }
    const withPolicy = fileEditAccess({ home, role: 'maintainer', selected: main, policy: approvalPolicy })
    expect(withPolicy).toMatchObject({
      allowed: true,
      canDirect: true,
      canPropose: true,
      defaultMode: 'propose',
      policyRequiresReview: true,
    })

    expect(policyRequiresReview({ requiredApprovals: 0, requireChecks: true })).toBe(true)
    expect(policyRequiresReview({ requiredApprovals: 0, requiredChecks: ['ci'] })).toBe(true)
    expect(policyRequiresReview({ requiredApprovals: 0, requireCodeOwners: true })).toBe(true)
    expect(policyRequiresReview({ requiredApprovals: 0 })).toBe(false)
  })

  it('forces propose-only for writers on protected branches and allows direct on unprotected branches', () => {
    const home = makeHome()
    const main = selectRef(home.branches, home.tags, home.defaultBranch, 'main')
    const dev = selectRef(home.branches, home.tags, home.defaultBranch, 'dev')

    expect(fileEditAccess({ home, role: 'writer', selected: main })).toMatchObject({
      allowed: true,
      canDirect: false,
      canPropose: true,
      defaultMode: 'propose',
      isProtected: true,
    })

    expect(fileEditAccess({ home, role: 'writer', selected: dev })).toMatchObject({
      allowed: true,
      canDirect: true,
      canPropose: true,
      defaultMode: 'direct',
      isProtected: false,
    })
  })

  it('allows initial commit on an empty repository targeting defaultBranch', () => {
    const empty = makeHome({ branches: [], tags: [] })
    const selected = selectRef(empty.branches, empty.tags, empty.defaultBranch, '')

    expect(fileEditAccess({ home: empty, role: 'maintainer', selected, allowEmptyRepo: true })).toMatchObject({
      allowed: true,
      isInitial: true,
      refName: 'refs/heads/main',
      baseTip: '',
      canDirect: true,
      canPropose: false,
      defaultMode: 'direct',
    })

    // Writer cannot push the first commit to a protected default branch on an empty repo
    expect(fileEditAccess({ home: empty, role: 'writer', selected, allowEmptyRepo: true }).allowed).toBe(false)

    // Without allowEmptyRepo, unborn default branch is blocked (e.g. /repo/edit)
    expect(fileEditAccess({ home: empty, role: 'maintainer', selected, allowEmptyRepo: false }).allowed).toBe(false)

    // Empty repo whose default branch looks like a hex commit prefix (`cafe`) works with explicit branch selection
    const hexEmpty = makeHome({ defaultBranch: 'cafe', branches: [], tags: [], config: { defaultBranch: 'cafe', protectedPatterns: [], archived: false, backendUris: [], backendMode: 0 } })
    expect(
      fileEditAccess({
        home: hexEmpty,
        role: 'maintainer',
        selected: { name: 'cafe', ref: undefined, isTag: false },
        allowEmptyRepo: true,
      }),
    ).toMatchObject({ allowed: true, isInitial: true, refName: 'refs/heads/cafe' })
  })

  it('refuses writers cleanly when protected patterns block every branch they could create', () => {
    const locked = makeHome({
      config: { defaultBranch: 'main', protectedPatterns: ['refs/heads/**'], archived: false, backendUris: [], backendMode: 0 },
    })
    const main = selectRef(locked.branches, locked.tags, locked.defaultBranch, 'main')
    const access = fileEditAccess({ home: locked, role: 'writer', selected: main })
    expect(access.allowed).toBe(false)
    if (!access.allowed) expect(access.reason).toContain('maintainer')
  })
})

describe('suggestPatchBranch and validateNewBranchName', () => {
  it('increments past existing branches and respects collisions and protected patterns', () => {
    expect(suggestPatchBranch('main', ['refs/heads/main', 'refs/heads/main-patch-1', 'refs/heads/main-patch-2'])).toBe('main-patch-3')
    expect(suggestPatchBranch('release/v1', ['refs/heads/release/v1'], ['refs/heads/release/*'], 'writer')).toBe('patch-1')
    expect(suggestPatchBranch('main', ['refs/heads/main'], ['refs/heads/**'], 'writer')).toBe('')
  })

  it('validates syntax, duplicates, collisions, and protected patterns', () => {
    const existing = ['refs/heads/main', 'refs/heads/feature']
    const patterns = ['refs/heads/main', 'refs/heads/release/*']
    expect(validateNewBranchName({ name: 'main-patch-1', existingRefs: existing, patterns, role: 'writer' })).toBeNull()
    expect(validateNewBranchName({ name: 'bad..branch', existingRefs: existing, patterns, role: 'writer' })).not.toBeNull()
    expect(validateNewBranchName({ name: 'main', existingRefs: existing, patterns, role: 'maintainer' })).toMatch(/already exists/)
    expect(validateNewBranchName({ name: 'feature/sub', existingRefs: existing, patterns, role: 'maintainer' })).not.toBeNull()
    expect(validateNewBranchName({ name: 'MAIN', existingRefs: existing, patterns, role: 'maintainer' })).not.toBeNull()
    expect(validateNewBranchName({ name: 'release/v2', existingRefs: existing, patterns, role: 'writer' })).not.toBeNull()
    expect(validateNewBranchName({ name: 'release/v2', existingRefs: existing, patterns, role: 'maintainer' })).toBeNull()
  })
})
