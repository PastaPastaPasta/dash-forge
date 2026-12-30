/**
 * The documents a PR page folds, as one composite reads them (`platform-parity-spec.md` §3.3,
 * review-parity §3.10): by the repo once it is known ({@link readPullDocs}), or by the page's
 * address alone ({@link readPullDocsAt}), so a first visit need not wait for the repo's own read.
 * Nothing is opened or folded here: a private repo's are its sealed documents.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'

import { NETWORKS, type Network } from '../constants'
import type { ForgeIds } from '../deployments'
import { DOC, contractOf, isIdentifier, ownerGuess, ownerLabel, repoSource, type RepoAddressParams, type RepoRef } from '../repo'
import { domainPage, repoOfDomainSub } from '../repo/chrome'
import { asIdentifierString, num } from '../repo/contract'
import { membersGeneration } from '../repo/members'
import { normalizeRepoName } from '../rules/v2'
import type { PlainDocument } from '../sdk'
import { queryDocumentsWithProof } from '../sdk'
import { compositeOf, docsAt, queryComposite, siblingOf, type CompositeSub } from '../sdk/composite'
import { homographSafe, prefetchDpnsNames } from './dpns'

/** Documents one PR read takes of each list at first. */
export const PULL_DOCS_PAGE = 100

/** One PR's documents: each list its first page, which is all of them when shorter than {@link PULL_DOCS_PAGE}. */
export interface PullDocs {
  readonly repoId: string
  readonly number: number
  readonly patch: PlainDocument
  readonly comments: readonly PlainDocument[]
  readonly events: readonly PlainDocument[]
  readonly authorEvents: readonly PlainDocument[]
  readonly reviews: readonly PlainDocument[]
  readonly transitions: readonly PlainDocument[]
  readonly labels: readonly PlainDocument[]
  readonly policies: readonly PlainDocument[]
  /** The repo's members, or null when this read left them to the repo's own (which reads them too). */
  readonly members: { readonly maintainers: readonly PlainDocument[]; readonly writers: readonly PlainDocument[]; readonly generation: number } | null
}

/** What hangs off the patch, which is the page or the sub-query `source`: five sub-queries, in this order. */
function threadSubs(forge: ForgeIds, source?: number): CompositeSub[] {
  const sub = (documentType: string, field: 'targetId' | 'patchId' = 'targetId'): CompositeSub => ({
    documentType,
    dataContractId: contractOf(forge, documentType),
    bind: { ...(source === undefined ? {} : { source }), sourceProperty: '$id', field },
    limit: PULL_DOCS_PAGE,
  })
  return [sub(DOC.comment), sub(DOC.event), sub(DOC.authorEvent), sub(DOC.review, 'patchId'), sub(DOC.transition)]
}

/** The repo's label definitions, by name. */
const labelsQuery = (repo: Pick<RepoRef, 'forge' | 'repoId'>) => repoSource(repo).repoQuery(DOC.label, { orderBy: [['name', 'asc'], ['$createdAt', 'asc']] })

/** PR `number` of `repo` with its thread, and the repo's labels, members and branch policies. Null when there is none. */
export async function readPullDocs(sdk: EvoSDK, repo: Pick<RepoRef, 'forge' | 'repoId'>, number: number): Promise<PullDocs | null> {
  const source = repoSource(repo)
  const members = (type: string): CompositeSub => siblingOf(source.repoQuery(type, { orderBy: [['memberId', 'asc']] }))
  const generation = membersGeneration()
  const res = await queryComposite(
    sdk,
    compositeOf(source.repoQuery(DOC.patch, { where: [['number', '==', number]] }), 1, [
      ...threadSubs(repo.forge),
      siblingOf(labelsQuery(repo)),
      members(DOC.maintainer),
      members(DOC.writer),
      siblingOf(source.repoQuery(DOC.policy, { orderBy: [['$createdAt', 'asc']] })),
    ]),
  )
  const patch = res.page[0]
  if (patch === undefined) return null
  const docs = (i: number): PlainDocument[] => docsAt(res, i)
  return {
    repoId: repo.repoId,
    number,
    patch,
    comments: docs(0),
    events: docs(1),
    authorEvents: docs(2),
    reviews: docs(3),
    transitions: docs(4),
    labels: docs(5),
    members: { maintainers: docs(6), writers: docs(7), generation },
    policies: docs(8),
  }
}

/**
 * PR `number` of the repo `addr` names, read before the repo is known: by a `?repo=` pin as
 * {@link readPullDocs}, else from the owner (the DPNS name, or the identity it last resolved to)
 * through the repo and the patch in the same request. Whoever takes it checks it is the repo the
 * address turned out to name. Null when the address finds no such PR this way; throws when a node
 * refuses the composition.
 */
export async function readPullDocsAt(sdk: EvoSDK, network: Network, addr: RepoAddressParams, number: number): Promise<PullDocs | null> {
  const forge = NETWORKS[network].v2
  if (forge === null) return null
  if (addr.repoId) return isIdentifier(addr.repoId) ? readPullDocs(sdk, { forge, repoId: addr.repoId }, number) : null
  const name = normalizeRepoName(addr.name)
  const owner = isIdentifier(addr.owner) ? addr.owner : ownerGuess(network, addr.owner)
  const label = owner === null ? ownerLabel(addr.owner) : null
  if (name === null || (owner === null && label === null)) return null
  // The repo is the page (its owner known), or the first sub-query of the owner's name.
  const byLabel = label !== null
  const page = byLabel
    ? domainPage(network, homographSafe(label))
    : { dataContractId: forge.core, documentTypeName: DOC.repo, where: [['$ownerId', '==', owner] as const, ['name', '==', name] as const] }
  const ofRepo = { ...(byLabel ? { source: 0 } : {}), sourceProperty: '$id', field: 'repoId' }
  const patchAt = byLabel ? 1 : 0
  const res = await queryComposite(
    sdk,
    compositeOf(page, 1, [
      ...(byLabel ? [repoOfDomainSub(forge, name)] : []),
      // As the repo's name: the first number from `number` on, checked below.
      { documentType: DOC.patch, dataContractId: contractOf(forge, DOC.patch), bind: ofRepo, where: [['number', '>=', number]], orderBy: [['repoId', 'asc'], ['number', 'asc']], limit: 1 },
      ...threadSubs(forge, patchAt),
      { documentType: DOC.policy, dataContractId: contractOf(forge, DOC.policy), bind: ofRepo, orderBy: [['repoId', 'asc'], ['$createdAt', 'asc']], limit: PULL_DOCS_PAGE },
    ]),
    { plainFallback: false },
  )
  const repo = byLabel ? docsAt(res, 0)[0] : res.page[0]
  const patch = docsAt(res, patchAt)[0]
  if (repo === undefined || repo['name'] !== name || patch === undefined || num(patch, 'number') !== number) return null
  const docs = (i: number): PlainDocument[] => docsAt(res, patchAt + 1 + i)
  const repoId = asIdentifierString(repo['$id'])
  // Platform takes no lookup on the labels' index, so they follow, beside the names the thread shows.
  const people = [patch, ...docs(0), ...docs(1), ...docs(2), ...docs(3), ...docs(4)].map((d) => asIdentifierString(d['$ownerId']))
  const [labels] = await Promise.all([queryDocumentsWithProof(sdk, { ...labelsQuery({ forge, repoId }), limit: PULL_DOCS_PAGE }), prefetchDpnsNames(sdk, people, network)])
  return {
    repoId,
    number,
    patch,
    comments: docs(0),
    events: docs(1),
    authorEvents: docs(2),
    reviews: docs(3),
    transitions: docs(4),
    policies: docs(5),
    labels: labels.documents,
    members: null,
  }
}
