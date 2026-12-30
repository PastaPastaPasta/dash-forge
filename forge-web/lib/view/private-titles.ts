/**
 * The titles of private repos' issues and PRs in the lists that span repos (the home, the
 * notifications). Those lists are built from what is stored in this browser, which never holds a
 * decrypted title; a member whose tab is unlocked reads them here, and they stay in this tab's memory.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'

import type { ForgeIds } from '../deployments'
import { DOC, type RepoRef } from '../repo/contract'
import { gateFor } from '../repo/private-content'
import type { PrivateSession } from '../repo/private-session'
import { repoSource } from '../repo/source'
import { queryDocumentsWithProof } from '../sdk'
import type { InboxThread } from './inbox'
import { isPrivateThreadTitle, type RepoLite } from './mine'

/** Repos whose titles a list reads at most (each opens a session), and titles of one repo. */
export const TITLE_REPOS = 5
export const TITLES_PER_REPO = 100

/** A private repo's threads whose title is wanted: by kind, their numbers. */
export interface TitleWants {
  readonly repo: RepoLite
  readonly issues: readonly number[]
  readonly pulls: readonly number[]
}

/** The threads among `threads` showing a stand-in title, by repo; `skip`: keys already read. */
export function titleWants(threads: readonly InboxThread[], skip: (key: string) => boolean = () => false): TitleWants[] {
  const byRepo = new Map<string, { repo: RepoLite; issues: number[]; pulls: number[] }>()
  for (const t of threads) {
    if (!t.repo.private || t.target === undefined || !isPrivateThreadTitle(t.target.title) || skip(t.key)) continue
    const entry = byRepo.get(t.repo.id) ?? { repo: t.repo, issues: [], pulls: [] }
    byRepo.set(t.repo.id, entry)
    const list = t.target.kind === 'issue' ? entry.issues : entry.pulls
    if (list.length < TITLES_PER_REPO) list.push(t.target.number)
  }
  return [...byRepo.values()].slice(0, TITLE_REPOS)
}

export function privateRepoRef(forge: ForgeIds, repo: RepoLite): RepoRef {
  return { forge, repoId: repo.id, ownerId: repo.ownerId, name: repo.name, visibility: 'private' }
}

/** The decrypted titles of `wants`, by `kind:number`; one that does not open is left out. */
export async function readPrivateTitles(sdk: EvoSDK, repo: RepoRef, session: PrivateSession, wants: TitleWants): Promise<Map<string, string>> {
  const gate = gateFor({ ...repo, session })
  const out = new Map<string, string>()
  await Promise.all(
    (['issue', 'pull'] as const).map(async (kind) => {
      const type = kind === 'issue' ? DOC.issue : DOC.patch
      const numbers = [...new Set(kind === 'issue' ? wants.issues : wants.pulls)].sort((a, b) => a - b)
      if (numbers.length === 0) return
      const q = repoSource(repo).repoQuery(type, { where: [['number', 'in', numbers]], orderBy: [['number', 'asc']] })
      const { documents } = await queryDocumentsWithProof(sdk, { ...q, limit: numbers.length })
      for (const d of documents) {
        const opened = await gate.admit(type, d)
        const title = opened.ok ? opened.doc['title'] : undefined
        if (typeof title === 'string' && title !== '' && typeof d['number'] === 'number') out.set(`${kind}:${d['number']}`, title)
      }
    }),
  )
  return out
}

/** `threads` with the titles known by thread key in place of their stand-ins. */
export function withTitles(threads: readonly InboxThread[], titles: ReadonlyMap<string, string>): InboxThread[] {
  return threads.map((t) => {
    const title = titles.get(t.key)
    return title === undefined || t.target === undefined || !isPrivateThreadTitle(t.target.title) ? t : { ...t, target: { ...t.target, title } }
  })
}
