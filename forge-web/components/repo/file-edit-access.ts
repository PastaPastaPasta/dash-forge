/**
 * Permissions, branch-protection, and branch-suggestion rules for web file editing
 * (create, edit, rename, delete, and initial commits on empty repositories).
 */

import { isListedMembersRef } from '@/lib/repo/members-branches'
import { BRANCH_PREFIX, branchNameProblem, refWriteBlock, shortRef } from '@/lib/repo/ref-admin'
import { matchesProtected } from '@/lib/rules'
import { collisionReason, refCollision, type Policy, type Role } from '@/lib/rules/v2'
import { capabilitiesOf } from '@/lib/rules/roles'
import { ARCHIVED_REASON, isLive, type RepoHome, type SelectedRef } from '@/lib/view'
import { privateComposeBlock } from './private-compose'

export type CommitMode = 'direct' | 'propose'

/** Access verdict when the viewer CAN edit or create files at the selected ref. */
export interface EditableAccess {
  readonly allowed: true
  readonly role: Role
  readonly refName: string
  readonly shortBranch: string
  /** Current commit OID (`''` when making the initial commit on an empty repository). */
  readonly baseTip: string
  /** True when creating the first commit on an empty repository's default branch. */
  readonly isInitial: boolean
  readonly isProtected: boolean
  readonly canDirect: boolean
  readonly canPropose: boolean
  readonly defaultMode: CommitMode
  readonly policyRequiresReview: boolean
  readonly protectedPatterns: readonly string[]
  readonly existingBranchRefs: readonly string[]
  readonly suggestedBranch: string
}

/** Access verdict when the viewer cannot edit at the selected ref. */
export interface BlockedAccess {
  readonly allowed: false
  readonly reason: string
}

export type FileEditAccess = EditableAccess | BlockedAccess

export interface FileEditAccessInput {
  readonly home: RepoHome
  readonly role: Role | null
  readonly selected: SelectedRef
  readonly policy?: Policy | null
  /** Allow targeting `refs/heads/${home.defaultBranch}` on an empty repository (no live commits). */
  readonly allowEmptyRepo?: boolean
}

/** Whether `policy` requires approvals, checks, or code-owner review before merging. */
export function policyRequiresReview(policy: Policy | null | undefined): boolean {
  if (!policy) return false
  return (
    policy.requiredApprovals > 0 ||
    policy.requireChecks === true ||
    (policy.requiredChecks !== undefined && policy.requiredChecks.length > 0) ||
    policy.requireCodeOwners === true
  )
}

/**
 * Validate a proposed branch name against git syntax, existing live refs (exact match and
 * path/case collisions), and protected patterns for `role`.
 */
export function validateNewBranchName(input: {
  readonly name: string
  readonly existingRefs: readonly string[]
  readonly patterns: readonly string[]
  readonly role: Role | null
}): string | null {
  const trimmed = input.name.trim()
  if (trimmed === '') return 'Enter a branch name.'
  const syntax = branchNameProblem(trimmed)
  if (syntax !== null) return `${syntax.charAt(0).toUpperCase()}${syntax.slice(1)}.`
  const refName = `${BRANCH_PREFIX}${trimmed}`
  if (input.existingRefs.includes(refName)) return `A branch named ${trimmed} already exists.`
  const hit = refCollision(input.existingRefs, refName)
  if (hit !== null) {
    const why = collisionReason(trimmed, shortRef(hit))
    return `${why.charAt(0).toUpperCase()}${why.slice(1)}.`
  }
  return refWriteBlock(input.role, refName, input.patterns, 'create this branch')
}

/**
 * Suggest a free branch name `<shortBranch>-patch-1` (incrementing past existing branches,
 * ref collisions, and protected patterns that `role` cannot write).
 */
export function suggestPatchBranch(
  shortBranch: string,
  existingRefs: readonly string[],
  patterns: readonly string[] = [],
  role: Role | null = 'maintainer',
): string {
  const clean = shortRef(shortBranch).replace(/\/+$/, '') || 'main'
  for (let n = 1; n <= 999; n++) {
    const candidate = `${clean}-patch-${n}`
    if (validateNewBranchName({ name: candidate, existingRefs, patterns, role }) === null) {
      return candidate
    }
  }
  // Fallback if a wildcard protected pattern blocks `<clean>-patch-*` for a writer.
  for (let n = 1; n <= 999; n++) {
    const candidate = `patch-${n}`
    if (validateNewBranchName({ name: candidate, existingRefs, patterns, role }) === null) {
      return candidate
    }
  }
  return ''
}

/**
 * Determine whether and how the viewer can edit, create, or delete files on `selected`.
 */
export function fileEditAccess({
  home,
  role,
  selected,
  policy = null,
  allowEmptyRepo = false,
}: FileEditAccessInput): FileEditAccess {
  if (role === null || !capabilitiesOf(role).canPush) {
    return {
      allowed: false,
      reason: role === null ? 'Only maintainers and writers can edit files in this repo.' : 'Your role cannot edit files in this repo.',
    }
  }
  if (home.config?.archived) {
    return { allowed: false, reason: ARCHIVED_REASON }
  }
  const privBlock = privateComposeBlock(home)
  if (privBlock !== null) {
    return { allowed: false, reason: privBlock }
  }
  if (selected.pinned !== undefined) {
    return { allowed: false, reason: 'Switch to a branch to edit files.' }
  }
  if (selected.isTag) {
    return { allowed: false, reason: 'Switch to a branch to edit files.' }
  }

  const patterns = home.config?.protectedPatterns ?? []
  const liveBranches = home.branches.filter(isLive)
  const existingBranchRefs = liveBranches.map((b) => b.refName)

  // Initial commit on an empty repository targeting the default branch.
  if (selected.ref === undefined) {
    const canInit = allowEmptyRepo && liveBranches.length === 0 && selected.name === home.defaultBranch
    if (!canInit) {
      return { allowed: false, reason: 'Switch to an existing branch to edit files.' }
    }
    const refName = `${BRANCH_PREFIX}${home.defaultBranch}`
    const isProtected = matchesProtected(refName, patterns)
    const canDirect = role === 'maintainer' || !isProtected
    if (!canDirect) {
      return {
        allowed: false,
        reason: `${home.defaultBranch} is protected. Only maintainers can push the first commit.`,
      }
    }
    return {
      allowed: true,
      role,
      refName,
      shortBranch: home.defaultBranch,
      baseTip: '',
      isInitial: true,
      isProtected,
      canDirect: true,
      canPropose: false,
      defaultMode: 'direct',
      policyRequiresReview: false,
      protectedPatterns: patterns,
      existingBranchRefs,
      suggestedBranch: suggestPatchBranch(home.defaultBranch, existingBranchRefs, patterns, role),
    }
  }

  if (selected.ref.state.state === 'unborn') {
    return { allowed: false, reason: 'This branch was deleted. Switch to another branch to edit files.' }
  }
  if (selected.ref.state.state === 'diverged') {
    return { allowed: false, reason: 'This branch has diverged heads. Resolve it with git before editing.' }
  }
  if (home.repo.visibility === 'public' && (selected.ref.audience === 'members' || isListedMembersRef(home.repo.repoId, selected.ref.refName))) {
    return { allowed: false, reason: 'Members-only branches must be edited with git.' }
  }

  const refName = selected.ref.refName
  const shortBranch = shortRef(refName)
  const isProtected = matchesProtected(refName, patterns)
  const canDirect = role === 'maintainer' || !isProtected
  const suggestedBranch = suggestPatchBranch(shortBranch, existingBranchRefs, patterns, role)
  if (!canDirect && suggestedBranch === '') {
    return {
      allowed: false,
      reason: 'Branch protection rules block writers from creating branches here. Ask a maintainer to commit this change.',
    }
  }
  const reviewRequired = policyRequiresReview(policy)
  const defaultMode: CommitMode = !canDirect || (role === 'maintainer' && reviewRequired) ? 'propose' : 'direct'

  return {
    allowed: true,
    role,
    refName,
    shortBranch,
    baseTip: selected.ref.state.oid,
    isInitial: false,
    isProtected,
    canDirect,
    canPropose: true,
    defaultMode,
    policyRequiresReview: reviewRequired,
    protectedPatterns: patterns,
    existingBranchRefs,
    suggestedBranch,
  }
}
