/**
 * The header jump box (`ux-dx-spec.md` §5.2, §5.11): `owner/name`, `owner/name#n`, `@name`, an
 * identity id and `#n` inside a repo (issue or PR n of it) go straight there; any other text
 * opens the search results (`/explore/?q=`), which list repos, the profile and organizations.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'

import { DOC, num, readStateCodes, repoSource, str, titleOf, type RepoRef } from '../repo'
import { statusOfCode } from '../rules/transition'
import { queryDocumentsWithProof } from '../sdk'
import { isIdentityId } from '../utils'

export type Jump =
  | { readonly kind: 'repo'; readonly owner: string; readonly name: string; readonly number?: number }
  | { readonly kind: 'number'; readonly number: number }
  /** `@name` or an identity id: only a profile. */
  | { readonly kind: 'profile'; readonly name: string }
  /** Anything else: searched, never guessed at. */
  | { readonly kind: 'search'; readonly text: string }
  | { readonly kind: 'invalid'; readonly message: string }

const NUMBER = /^#(\d{1,10})$/
const REPO = /^@?([^\s/#@]+)\/([^\s/#]+?)(?:#(\d{1,10}))?$/
const PROFILE = /^@([^\s/#@]+)$/

/** Parse what was typed. `inRepo`: the page is a repo page, so `#n` has a repo to mean. */
export function parseJump(input: string, inRepo: boolean): Jump | null {
  const q = input.trim()
  if (q === '') return null
  const n = NUMBER.exec(q)
  if (n) {
    if (!inRepo) return { kind: 'invalid', message: '#n works inside a repo; try owner/name#n' }
    return { kind: 'number', number: Number(n[1]) }
  }
  const r = REPO.exec(q)
  if (r) {
    const owner = r[1] ?? ''
    return r[3] === undefined ? { kind: 'repo', owner, name: r[2] ?? '' } : { kind: 'repo', owner, name: r[2] ?? '', number: Number(r[3]) }
  }
  const p = PROFILE.exec(q)
  if (p) return { kind: 'profile', name: p[1] ?? '' }
  if (isIdentityId(q)) return { kind: 'profile', name: q }
  return { kind: 'search', text: q }
}

/** The search results for `text`. */
export function searchHref(text: string): string {
  return `/explore/?q=${encodeURIComponent(text.trim())}`
}

/** Which of issue n and PR n exist in `repo` (a `(repoId, number)` lookup each). */
export async function numberTargets(sdk: EvoSDK, repo: RepoRef, number: number): Promise<{ issue: boolean; pull: boolean }> {
  const exists = async (type: string): Promise<boolean> => {
    const { documents } = await queryDocumentsWithProof(sdk, repoSource(repo).repoQuery(type, { where: [['number', '==', number]], limit: 1 }))
    return documents.length > 0
  }
  const [issue, pull] = await Promise.all([exists(DOC.issue), exists(DOC.patch)])
  return { issue, pull }
}

/** An issue a PR's description closes ("Fixes #12"), as the merge box offers to close it. */
export interface LinkedIssue {
  readonly id: string
  readonly number: number
  readonly title: string
  readonly author: string
  /** Its proved state (the sum of its transitions). */
  readonly open: boolean
}

/** At most this many "Fixes #n" a merge offers to close (each is one transition). */
export const LINKED_ISSUES_MAX = 10

/**
 * The issues among `numbers` (a PR's `linkedIssues`, QW-015), with their proved state: one
 * `(repoId, number)` lookup each and one sum query for their states. A number that is a PR, or
 * that nothing holds, is left out; at most {@link LINKED_ISSUES_MAX}.
 */
export async function linkedIssueTargets(sdk: EvoSDK, repo: RepoRef, numbers: readonly number[]): Promise<LinkedIssue[]> {
  const wanted = [...new Set(numbers)].slice(0, LINKED_ISSUES_MAX)
  if (wanted.length === 0) return []
  const docs = await Promise.all(
    wanted.map(async (n) => (await queryDocumentsWithProof(sdk, repoSource(repo).repoQuery(DOC.issue, { where: [['number', '==', n]], limit: 1 }))).documents[0] ?? null),
  )
  const found = docs.filter((d): d is NonNullable<typeof d> => d !== null)
  const ids = found.map((d) => str(d, '$id'))
  const codes = ids.length === 0 ? new Map<string, number>() : await readStateCodes(sdk, repo, ids)
  return found.map((d) => {
    const id = str(d, '$id')
    return { id, number: num(d, 'number'), title: titleOf(d), author: str(d, '$ownerId'), open: statusOfCode(codes.get(id) ?? 0).open }
  })
}
