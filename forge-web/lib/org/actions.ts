import type { EvoSDK } from '@dashevo/evo-sdk'

import { base58Encode, decodeIdentifier } from '../auth/base58'
import type { ForgeIds } from '../deployments'
import { DOC, type RepoRef } from '../repo/contract'
import { descriptionProblem, readTopicDocIds, repoEditChanges, topicChanges, topicDocData, topicsProblem, type RepoDocEdit } from '../repo/settings'
import { contractOf } from '../repo/source'
import { acceptInvite, checkRepoInput, firstConfigData, membershipData, normalizeRepoName, planMemberGrant, planMemberRevoke, planRoleChange, refuseMemberChangeWithEnvironments, repoCreateData, type CreateRepoInput } from '../repo/writes'
import { hasMembersKey } from '../repo/members-writes'
import { readNewestManifestOfKind } from '../repo/packs'
import { PACK_KIND } from '../constants'
import { ROLE_LABEL } from '../rules/roles'
import type { Role } from '../rules/v2'
import { queryDocumentsWithProof } from '../sdk'
import type { CreateRequestInput, LaterSpec } from './service'
import { declaredOrgLink, isDeclaredLink } from './gate'
import { DOC_ORG } from './platform'
import { rosterFields, rosterMismatch, type Roster } from './roster'
import { OrgUnavailableError, orgContractOf, type OrgPort } from './transport'
import { MAX_LINKS, PROFILE_FIELDS, type ProfileFields } from '../rules/profile'
import { profileData, profileFromDoc, sameProfile } from '../repo/profile'
import { sameValue } from './util'
import type { DecodedTransition, WriteSpec } from './transition'
import type { WriteAuth } from '../sdk/write'

interface StoredDoc {
  readonly revision?: bigint
  toObject(): Record<string, unknown>
}

const documentsOf = (sdk: EvoSDK) => (sdk as unknown as { documents: { get(c: string, t: string, id: string): Promise<StoredDoc | undefined | null> } }).documents

/**
 * Create a repository under an organization: `repo`, the organization's own `maintainer`, the first
 * `config`, and, with `creator`, a `maintainer` grant for the member who creates it (§12.5), whose
 * `consent` they write once the repository exists, so they push with their own identity.
 */
export async function newRepoRequest(sdk: EvoSDK, forge: ForgeIds, orgId: string, orgLabel: string, raw: CreateRepoInput, creator?: string): Promise<CreateRequestInput> {
  const name = normalizeRepoName(raw.name)
  const input: CreateRepoInput = { ...raw, name, visibility: 'public', membersOnly: false }
  checkRepoInput(input)
  const { documents } = await queryDocumentsWithProof(sdk, {
    dataContractId: forge.core,
    documentTypeName: DOC.repo,
    where: [
      ['$ownerId', '==', orgId],
      ['name', '==', name],
    ],
    limit: 1,
  })
  if (documents.length > 0) throw new Error(`${orgLabel} already has a repository named ${name}.`)
  const repoFor = (repoId: string): RepoRef => ({ forge, repoId, ownerId: orgId, name, visibility: 'public' })
  const maintainer: LaterSpec = {
    contractId: forge.core,
    after: ([repoId]) => ({ action: 'create', contractId: forge.core, documentType: DOC.maintainer, data: membershipData(repoFor(repoId as string), orgId) }),
  }
  const config: LaterSpec = {
    contractId: forge.core,
    after: ([repoId]) => ({ action: 'create', contractId: forge.core, documentType: DOC.config, data: firstConfigData(decodeIdentifier(repoId as string), 'public', input) }),
  }
  const grant: LaterSpec[] =
    creator === undefined || creator === orgId
      ? []
      : [{ contractId: forge.core, after: ([repoId]) => ({ action: 'create', contractId: forge.core, documentType: DOC.maintainer, data: membershipData(repoFor(repoId as string), creator) }) }]
  return {
    title: `Create ${orgLabel}/${name}`,
    specs: [{ action: 'create', contractId: forge.core, documentType: DOC.repo, data: repoCreateData(name, input, 'public') }, maintainer, config, ...grant],
  }
}

/**
 * An organization can't change the members of a repository with members-only content or
 * environments yet: those changes re-share keys and re-save environments, which a request does
 * not carry. Refused before anything is requested.
 */
async function refuseKeyedMemberChange(sdk: EvoSDK, repo: RepoRef): Promise<void> {
  if (repo.visibility !== 'public' || (await hasMembersKey(sdk, repo))) {
    throw new Error(`${repo.name} has members-only content, and an organization can't change its members yet`)
  }
  await refuseMemberChangeWithEnvironments(sdk, repo)
}

const MEMBER_TYPES: ReadonlySet<string> = new Set([DOC.maintainer, DOC.writer])

/**
 * Why a member change in a request can no longer be signed (§11.4): its repository now has
 * members-only content or environments. Null when it is not a member change, its repository is
 * not there yet (made by the same request), or nothing stands in the way.
 */
export async function memberChangeProblem(sdk: EvoSDK, forge: ForgeIds, orgId: string, d: DecodedTransition): Promise<string | null> {
  if (d.contractId !== forge.core || !MEMBER_TYPES.has(d.documentType)) return null
  const docs = documentsOf(sdk)
  const source = d.action === 'delete' ? ((await docs.get(forge.core, d.documentType, d.documentId))?.toObject() ?? null) : d.data
  const repoBytes = source?.['repoId']
  if (!(repoBytes instanceof Uint8Array)) return null
  const repoId = base58Encode(repoBytes)
  const stored = await docs.get(forge.core, DOC.repo, repoId)
  if (!stored) return null
  const data = stored.toObject()
  const name = typeof data['name'] === 'string' ? data['name'] : 'This repository'
  const repo: RepoRef = { forge, repoId, ownerId: orgId, name, visibility: data['visibility'] === 'private' ? 'private' : 'public' }
  const keyed = repo.visibility !== 'public' || (await hasMembersKey(sdk, repo))
  if (!keyed && (await readNewestManifestOfKind(sdk, repo, PACK_KIND.ENV_SNAPSHOT)) === null) return null
  return `${name} now has members-only content or environments, so an organization can't change its members; decline this request`
}

export async function grantRequest(sdk: EvoSDK, repo: RepoRef, memberId: string, role: Role): Promise<CreateRequestInput | null> {
  const plan = await planMemberGrant(sdk, repo, memberId, role)
  if (plan.heldId !== null) return null
  await refuseKeyedMemberChange(sdk, repo)
  return { title: `Give ${ROLE_LABEL[role]} access to ${repo.name}`, specs: [{ action: 'create', contractId: repo.forge.core, documentType: plan.documentType, data: plan.data }] }
}

export async function revokeRequest(sdk: EvoSDK, repo: RepoRef, memberId: string, role: Role): Promise<CreateRequestInput | null> {
  const plan = await planMemberRevoke(sdk, repo, memberId, role)
  if (plan === null) return null
  await refuseKeyedMemberChange(sdk, repo)
  return { title: `Remove ${ROLE_LABEL[role]} access to ${repo.name}`, specs: [{ action: 'delete', contractId: repo.forge.core, documentType: plan.documentType, documentId: plan.documentId }] }
}

export async function changeRoleRequest(sdk: EvoSDK, repo: RepoRef, memberId: string, from: Role, to: Role): Promise<CreateRequestInput> {
  await refuseKeyedMemberChange(sdk, repo)
  const { revoke, grant } = await planRoleChange(sdk, repo, memberId, from, to)
  return {
    title: `Change access to ${ROLE_LABEL[to]} on ${repo.name}`,
    specs: [
      { action: 'delete', contractId: repo.forge.core, documentType: revoke.documentType, documentId: revoke.documentId },
      { action: 'create', contractId: repo.forge.core, documentType: grant.documentType, data: grant.data },
    ],
  }
}

export async function listingRequest(sdk: EvoSDK, repo: RepoRef, edit: RepoDocEdit): Promise<CreateRequestInput | null> {
  if (edit.description !== undefined) {
    const p = descriptionProblem(edit.description)
    if (p) throw new Error(p)
  }
  if (edit.topics !== undefined) {
    const p = topicsProblem(edit.topics)
    if (p) throw new Error(p)
  }
  const changes = repoEditChanges(edit)
  if (Object.keys(changes).length === 0) return null
  const stored = (await documentsOf(sdk).get(repo.forge.core, DOC.repo, repo.repoId)) ?? null
  if (stored === null) throw new Error(`${repo.name} was not found`)
  const props: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(stored.toObject())) if (!k.startsWith('$')) props[k] = v
  for (const [k, v] of Object.entries(changes)) {
    if (v === undefined) delete props[k]
    else props[k] = v
  }
  const specs: WriteSpec[] = [{ action: 'replace', contractId: repo.forge.core, documentType: DOC.repo, documentId: repo.repoId, revision: stored.revision ?? 1n, data: props }]
  if (edit.topics !== undefined && repo.visibility === 'public') {
    const topicContract = contractOf(repo.forge, DOC.topic)
    const held = await readTopicDocIds(sdk, repo)
    const { added, removed } = topicChanges([...held.keys()], edit.topics)
    for (const name of removed) specs.push({ action: 'delete', contractId: topicContract, documentType: DOC.topic, documentId: held.get(name) as string })
    for (const name of added) specs.push({ action: 'create', contractId: topicContract, documentType: DOC.topic, data: await topicDocData(sdk, repo, name) })
  }
  return { title: `Edit the listing of ${repo.name}`, specs }
}

/** Whether the organization's profile carries exactly the declared link its roster calls for. */
export function declaresRoster(links: readonly unknown[], network: string, roster: Roster): boolean {
  const declared = links.filter(isDeclaredLink)
  return declared.length === 1 && declared[0] === declaredOrgLink(network, roster.threshold, roster.members.length)
}

/**
 * "Publish organization" (§10.5): one request that writes the `org` roster (create, or replace a
 * stale one) and adds the declared link to the organization's profile, keeping its other fields.
 * Null when both are already published.
 */
export async function publishRequest(sdk: EvoSDK, forge: ForgeIds, port: OrgPort, roster: Roster, network: string, label: string): Promise<CreateRequestInput | null> {
  const orgContract = orgContractOf(forge)
  if (orgContract === null) throw new OrgUnavailableError()
  const profileContract = contractOf(forge, DOC.profile)
  const [current, found] = await Promise.all([
    port.orgDoc(roster.orgId),
    queryDocumentsWithProof(sdk, { dataContractId: profileContract, documentTypeName: DOC.profile, where: [['$ownerId', '==', roster.orgId]], limit: 1 }),
  ])
  const specs: WriteSpec[] = []
  const data: Record<string, unknown> = { ...rosterFields(roster) }
  if (current === null) specs.push({ action: 'create', contractId: orgContract, documentType: DOC_ORG, data })
  else if (rosterMismatch(roster, { ...current.fields }) !== null) specs.push({ action: 'replace', contractId: orgContract, documentType: DOC_ORG, documentId: current.id, revision: current.revision, data })
  const link = declaredOrgLink(network, roster.threshold, roster.members.length)
  const profileId = found.documents[0]?.['$id']
  const stored = typeof profileId === 'string' ? await documentsOf(sdk).get(profileContract, DOC.profile, profileId) : null
  if (stored) {
    const props: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(stored.toObject())) if (!k.startsWith('$')) props[k] = v
    const links = Array.isArray(props['links']) ? (props['links'] as unknown[]) : []
    if (!declaresRoster(links, network, roster)) {
      const kept = links.filter((l) => !isDeclaredLink(l))
      if (kept.length >= MAX_LINKS) throw new Error(`${label}'s profile already has ${MAX_LINKS} links; remove one first, then publish.`)
      specs.push({ action: 'replace', contractId: profileContract, documentType: DOC.profile, documentId: profileId as string, revision: stored.revision ?? 1n, data: { ...props, links: [...kept, link] } })
    }
  } else {
    specs.push({ action: 'create', contractId: profileContract, documentType: DOC.profile, data: { links: [link] } })
  }
  return specs.length === 0 ? null : { title: `Publish ${label} as an organization`, specs }
}

/** The links of an organization's profile that declare it (§10.5): an edit keeps them as they are. */
export const declaredLinks = (links: readonly unknown[]): string[] => links.filter(isDeclaredLink)

/** A profile's fields a member edits: all but its declared links. */
export function editableFields(stored: ProfileFields): ProfileFields {
  const links = (stored.links ?? []).filter((l) => !isDeclaredLink(l))
  const fields: ProfileFields = { ...stored }
  if (links.length > 0) fields.links = links
  else delete fields.links
  return fields
}

/**
 * The organization's profile set to `next` (normalized, without its declared link), as dg's
 * `profile_set` builds it: a create, or a replace of the stored document that keeps every other
 * property (signing keys, bot claim, key proofs) and its declared link. Null when nothing changes.
 */
export const PROFILE_MOVED = 'The profile changed since you opened it; open Edit profile again to start from the current one.'

/**
 * The organization's profile set to `next` (see above). With `base`, the editable fields the
 * edit started from: refused with {@link PROFILE_MOVED} when the stored profile no longer holds
 * them, so an edit never writes back over a change that landed meanwhile.
 */
export async function profileRequest(sdk: EvoSDK, forge: ForgeIds, orgId: string, label: string, next: ProfileFields, base?: ProfileFields): Promise<CreateRequestInput | null> {
  const contractId = contractOf(forge, DOC.profile)
  const found = await queryDocumentsWithProof(sdk, { dataContractId: contractId, documentTypeName: DOC.profile, where: [['$ownerId', '==', orgId]], limit: 1 })
  const profileId = found.documents[0]?.['$id']
  const stored = typeof profileId === 'string' ? await documentsOf(sdk).get(contractId, DOC.profile, profileId) : null
  const title = `Update ${label}'s profile`
  if (base !== undefined && !sameProfile(editableFields(stored ? profileFromDoc(stored.toObject()).fields : {}), base)) throw new Error(PROFILE_MOVED)
  if (!stored) {
    const data = profileData({ ...next, ...(next.links ? { links: next.links.filter((l) => !isDeclaredLink(l)) } : {}) })
    if (Array.isArray(data['links']) && data['links'].length === 0) delete data['links']
    return Object.keys(data).length === 0 ? null : { title, specs: [{ action: 'create', contractId, documentType: DOC.profile, data }] }
  }
  const props: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(stored.toObject())) if (!k.startsWith('$')) props[k] = v
  const data: Record<string, unknown> = { ...props }
  for (const f of PROFILE_FIELDS) delete data[f]
  Object.assign(data, profileData(next))
  const links = [...(next.links ?? []).filter((l) => !isDeclaredLink(l)), ...declaredLinks(Array.isArray(props['links']) ? props['links'] : [])]
  if (links.length > MAX_LINKS) throw new Error(`${label}'s profile can hold ${MAX_LINKS} links, its declared link included; remove one first.`)
  if (links.length > 0) data['links'] = links
  else delete data['links']
  const keys = new Set([...Object.keys(props), ...Object.keys(data)])
  if ([...keys].every((k) => sameValue(props[k], data[k]))) return null
  return { title, specs: [{ action: 'replace', contractId, documentType: DOC.profile, documentId: profileId as string, revision: stored.revision ?? 1n, data }] }
}

/** Before the organization grants `memberId` access, the member's own `consent` (§12.5): written here when the signed-in member is that member. */
export async function consentBeforeGrant(sdk: EvoSDK, forge: ForgeIds, auth: WriteAuth, orgId: string, documentType: string, data: Readonly<Record<string, unknown>>): Promise<void> {
  if (!MEMBER_TYPES.has(documentType) || !(data['repoId'] instanceof Uint8Array) || !(data['memberId'] instanceof Uint8Array)) return
  if (base58Encode(data['memberId']) !== auth.identityId || data['consentBy'] === undefined) return
  await acceptInvite(sdk, auth, { forge, repoId: base58Encode(data['repoId']), ownerId: orgId, name: '', visibility: 'public' })
}
