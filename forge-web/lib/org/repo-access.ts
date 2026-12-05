import type { Role } from '@/lib/rules/v2'
import { matchesProtected } from '@/lib/rules/matchesProtected'
import type { RepoHome } from '@/lib/view'
import { repoHref } from '@/hooks/use-query-param'

/** The query parameter that prefills the add-member form with the signed-in member themselves. */
export const ADD_SELF_PARAM = 'add'

/**
 * Whether the organization that owns `home` can take a member request to add someone: a public
 * repo without members-only content (Settings refuses org requests otherwise).
 */
export function orgMemberRequestsApply(home: Pick<RepoHome, 'repo' | 'lane'>): boolean {
  return home.repo.visibility === 'public' && (home.lane === undefined || home.lane.access === 'none')
}

/** Whether only maintainers can push `branch` (no config read yet: a new repo protects its default branch). */
export function branchProtected(home: Pick<RepoHome, 'config'>, branch: string): boolean {
  if (home.config === null) return true
  return matchesProtected(branch.startsWith('refs/heads/') ? branch : `refs/heads/${branch}`, home.config.protectedPatterns)
}

/** Where the org member's empty-repo state stands: asking the organization, still reading their role, or neither. */
export type OrgPushAsk = 'ask' | 'pending' | null

/**
 * Whether an empty org-owned repo asks the signed-in organization member to have the organization
 * make them a maintainer before the push steps: only a maintainer can make the first push to a
 * protected default branch, and the organization is its only maintainer until it adds one.
 */
export function asksOrgForMaintain(p: {
  readonly orgMember: boolean
  readonly requestsApply: boolean
  readonly viewer: string | null
  readonly ownerId: string
  readonly role: Role | null
  readonly roleKnown: boolean
  /** The role read failed: the push steps stay, as for anyone else. */
  readonly roleFailed: boolean
  readonly protectedBranch: boolean
}): OrgPushAsk {
  if (!p.orgMember || !p.requestsApply || p.viewer === null || p.viewer === p.ownerId || p.roleFailed) return null
  if (!p.roleKnown) return 'pending'
  if (p.role === 'maintainer' || (p.role === 'writer' && !p.protectedBranch)) return null
  return 'ask'
}

/** The role the add-member form starts on: Maintain for an organization member adding themselves, else Write. */
export function defaultAddRole(orgOwned: boolean, member: string | null, viewer: string | null): Role {
  return orgOwned && member !== null && member === viewer ? 'maintainer' : 'writer'
}

/** Settings → Members with the add form prefilled with `viewer` (who the form then offers Maintain). */
export function askMaintainHref(addr: { readonly owner: string; readonly name: string }, viewer: string): string {
  return `${repoHref('/repo/settings', addr, { [ADD_SELF_PARAM]: viewer })}#collaborators`
}
