/**
 * Whether anything was ever pushed to a repo: one light read (one composite, one row of each ref
 * update type), which the empty repo page repeats while its owner pushes from a terminal.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'

import { compositeOf, docsAt, queryComposite, siblingOf } from '../sdk/composite'
import { DOC, type RepoRef } from './contract'
import { repoSource } from './source'

export async function hasAnyPush(sdk: EvoSDK, repo: RepoRef): Promise<boolean> {
  const source = repoSource(repo)
  const first = { orderBy: [['refNameHash', 'asc']] as [string, 'asc'][] }
  const res = await queryComposite(
    sdk,
    compositeOf(source.repoQuery(DOC.refUpdate, first), 1, [siblingOf(source.repoQuery(DOC.protectedRefUpdate, first), 1)]),
  )
  return res.page.length > 0 || docsAt(res, 0).length > 0
}
