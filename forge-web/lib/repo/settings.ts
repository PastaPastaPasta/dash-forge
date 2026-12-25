/**
 * Repository settings writes and reads (QA D-503: nothing wrote `config` after creation).
 *
 * - `config` (forge-core; maintainers only at consensus; append-only, newest wins): the default
 *   branch, the protected patterns and the archived flag. A change appends a new config carrying
 *   every other field over. Parity: forge-core `RepoService::update_config` / `ConfigChange`.
 * - The `repo` document (its owner only; `name`, `visibility`, `forkOf` immutable): description
 *   and topics, through {@link replaceDocumentIdempotent}. Parity: `RepoService::edit_repo`.
 * - `policy` (forge-collab; maintainers only; newest by `($createdAt, $id)` wins): read here,
 *   written by `setPolicy` (`review-writes.ts`). A client rule: consensus requires no approvals.
 *
 * A private repo's config is sealed (`docs/security/private-repos.md` §4): a plaintext config
 * there would publish the branch names and be malformed for members. {@link updateConfig} seals
 * it under the current write epoch, as `dg` does (`private-config.ts`).
 */

import type { EvoSDK } from '@dashevo/evo-sdk'

import { decodeIdentifier } from '../auth/base58'
import type { ForgeIds } from '../deployments'
import { contractKindOfType } from '../layout'
import { compareKey, isRc1BranchName, isRc1RefName, matchesProtected } from '../rules'
import type { Policy } from '../rules/v2'
import { branchName } from '../view/format'
import {
  ConsensusRefusal,
  DUPLICATE_UNIQUE_CODE,
  sumPreviews,
  createDocumentIdempotent,
  deleteDocumentIdempotent,
  previewCreate,
  previewCredits,
  previewDelete,
  previewReplace,
  queryAllDocuments,
  replaceDocumentIdempotent,
  type CostPreview,
  type FirstWrite,
  type PlainDocument,
  type ReplaceResult,
  type WriteAuth,
  type WriteResult,
} from '../sdk'
import { readConfigBundle, type RepoConfig } from './config'
import { chainLinkOf, sealPrivateConfig, sealedConfigBytes } from './private-config'
import { invalidatePrivateSession } from './private-session'
import { privateWriterWithSession, sealedIntent } from './private-writes'
import { assertNoPlaintext } from './writes'
import { repoContentWritten } from './push'
import { DOC, asIdentifierString, num, str, stringArray, withVis, type RepoRef } from './contract'
import { withoutUndeclaredVis } from './mainnet-fields'
import { contractOf, repoSource } from './source'

// ---------------------------------------------------------------------------------------------
// Pure rules (unit-tested; forge-core `repo.rs` holds the same limits)
// ---------------------------------------------------------------------------------------------

/** `config.protectedPatterns`: at most 8 globs of 1–100 characters (forge-core schema). */
export const MAX_PROTECTED_PATTERNS = 8
export const MAX_PATTERN_CHARS = 100
/**
 * `repo.topics` (RC1 R-20): at most 20, unique, 1–30 characters of {@link TOPIC_PATTERN}. A
 * public repo has one `topic` document per topic, and consensus caps those at 20 per repo too
 * (`atMost20`).
 */
export const MAX_TOPICS = 20
/** A topic: lowercase words of a–z and 0–9 joined by single dashes (`repo.topics.items`, `topic.name`). */
export const TOPIC_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/
/** `topic.name` / `repo.topics.items` `maxLength`. */
export const MAX_TOPIC_CHARS = 30
/** `repo.description`: at most 500 characters and 1000 UTF-8 bytes. */
export const DESCRIPTION_LIMITS = { chars: 500, bytes: 1000 } as const

/**
 * A change to a repo's config, as a delta: set the default branch, add protected patterns or
 * remove one, set the archived flag. Every other field carries over from the config it is applied
 * to, which {@link updateConfig} reads fresh at write time, so a change made elsewhere since the
 * page loaded (another pattern, the storage backend) is kept, not overwritten.
 */
export interface ConfigChange {
  readonly defaultBranch?: string
  readonly addPatterns?: readonly string[]
  readonly removePattern?: string
  readonly archived?: boolean
}

/** `refs/heads/main` → `main` (the form `config.defaultBranch` stores). */
export const shortBranch = branchName

/**
 * The full ref pattern a user entry protects: a bare branch (`main`, `release/*`) becomes
 * `refs/heads/…`; anything already under `refs/` is kept. Consensus routing matches full ref
 * names, so a bare `main` would protect nothing.
 */
export function fullPattern(entry: string): string {
  const p = entry.trim()
  return p.startsWith('refs/') ? p : `refs/heads/${p}`
}

/**
 * Why `name` cannot be a default branch, or null: `config.defaultBranch` must match RC1
 * `$defs.branch` ({@link isRc1BranchName}: git's ref grammar, no leading `-`), and the branch it
 * names must be one a push can create (`refs/heads/<name>`, {@link isRc1RefName}).
 */
export function branchProblem(name: string): string | null {
  const short = shortBranch(name.trim())
  if (short === '') return 'Name a branch.'
  if (!isRc1BranchName(short) || !isRc1RefName(`refs/heads/${short}`)) {
    return 'Not a branch name git accepts: no spaces, control characters or any of ~ ^ : ? * [ \\; no leading - or .; no .. or @{; not ending in /, . or .lock; at most 244 bytes.'
  }
  return null
}

/** Why `patterns` would be refused by the `config` schema, or null. */
export function patternsProblem(patterns: readonly string[]): string | null {
  if (patterns.length > MAX_PROTECTED_PATTERNS) return `A repo holds at most ${MAX_PROTECTED_PATTERNS} protected patterns.`
  const seen = new Set<string>()
  for (const p of patterns) {
    const chars = [...p].length
    if (chars === 0 || chars > MAX_PATTERN_CHARS) return `A pattern is 1–${MAX_PATTERN_CHARS} characters.`
    // eslint-disable-next-line no-control-regex
    if (/[\s\u0000-\u001f\u007f]/.test(p)) return `${p} holds whitespace or a control character.`
    if (seen.has(p)) return `${p} is already protected.`
    seen.add(p)
  }
  return null
}

/**
 * How long a repo may show no config before it counts as having none: a create writes the repo,
 * then its maintainer document, then its config, and a node can lag a few blocks behind.
 */
export const CONFIG_LAG_MS = 10 * 60 * 1000

/**
 * The config whose patterns the default-protection suggestion judges, or `null` while they are
 * unknown: a private repo this viewer hasn't unlocked (its public view shows no patterns), a
 * private repo with no sealed config (only finishing its create can write one), or a repo too new
 * for a missing config to mean anything. A public repo older than {@link CONFIG_LAG_MS} with no
 * config (a create that stopped part-way) protects nothing, on the default branch its repo
 * document names (`repoDefaultBranch`, as readers take it).
 */
export function suggestionConfig(o: {
  readonly config: RepoConfig | null
  readonly sealed: boolean
  readonly unlocked: boolean
  readonly repoDefaultBranch: string
  readonly repoCreatedAt: number
  readonly now: number
}): RepoConfig | null {
  if (o.sealed && !o.unlocked) return null
  if (o.config !== null) return o.config
  if (o.sealed || o.now - o.repoCreatedAt <= CONFIG_LAG_MS) return null
  return { ...DEFAULT_CONFIG, defaultBranch: o.repoDefaultBranch }
}

/** `current` with `change` applied (the next config). */
export function applyConfigChange(current: RepoConfig, change: ConfigChange): RepoConfig {
  let patterns = [...current.protectedPatterns]
  for (const p of change.addPatterns ?? []) if (!patterns.includes(p)) patterns.push(p)
  if (change.removePattern !== undefined) patterns = patterns.filter((p) => p !== change.removePattern)
  return {
    ...current,
    ...(change.defaultBranch !== undefined ? { defaultBranch: shortBranch(change.defaultBranch.trim()) } : {}),
    protectedPatterns: patterns,
    ...(change.archived !== undefined ? { archived: change.archived } : {}),
  }
}

/**
 * Whether `config` shows `change` applied: only the edited field is compared, so a landed write
 * confirms even when an unrelated field (another pattern, the backend) changed elsewhere.
 */
export function changeHolds(config: RepoConfig, change: ConfigChange): boolean {
  return (
    (change.defaultBranch === undefined || config.defaultBranch === shortBranch(change.defaultBranch.trim())) &&
    (change.archived === undefined || config.archived === change.archived) &&
    (change.addPatterns ?? []).every((p) => config.protectedPatterns.includes(p)) &&
    (change.removePattern === undefined || !config.protectedPatterns.includes(change.removePattern))
  )
}

/** The refusal when a setting being edited changed elsewhere after the page loaded. */
export const STALE_SETTINGS = 'These settings changed since you opened this page — reload and try again.'

/**
 * Why `change`, planned against `seen` (the config the page showed), must not be applied to
 * `fresh` (the config in force now), or null: the field being edited moved since, so the user
 * decided on a state that no longer holds.
 */
export function staleProblem(seen: RepoConfig, fresh: RepoConfig, change: ConfigChange): string | null {
  const patternsMoved =
    seen.protectedPatterns.length !== fresh.protectedPatterns.length || seen.protectedPatterns.some((p, i) => p !== fresh.protectedPatterns[i])
  const moved =
    (change.defaultBranch !== undefined && seen.defaultBranch !== fresh.defaultBranch) ||
    (change.archived !== undefined && seen.archived !== fresh.archived) ||
    ((change.addPatterns !== undefined || change.removePattern !== undefined) && patternsMoved)
  return moved ? STALE_SETTINGS : null
}

/** Whether two configs hold the same fields (a write of `b` over `a` would change nothing). */
export function sameConfig(a: RepoConfig, b: RepoConfig): boolean {
  return (
    a.defaultBranch === b.defaultBranch &&
    a.archived === b.archived &&
    a.backendMode === b.backendMode &&
    a.protectedPatterns.length === b.protectedPatterns.length &&
    a.protectedPatterns.every((p, i) => p === b.protectedPatterns[i]) &&
    a.backendUris.length === b.backendUris.length &&
    a.backendUris.every((u, i) => u === b.backendUris[i]) &&
    a.movedTo === b.movedTo
  )
}

/** The config a repo without one has (forge-core `CurrentConfig::default`). */
export const DEFAULT_CONFIG: RepoConfig = {
  defaultBranch: 'main',
  protectedPatterns: [],
  archived: false,
  backendUris: [],
  backendMode: 0,
}

/** The `config` document data for `next` (without `repoId`). */
export function configData(next: RepoConfig): Record<string, unknown> {
  const backend: Record<string, unknown> = { mode: next.backendMode }
  if (next.backendUris.length > 0) backend['uris'] = [...next.backendUris]
  const data: Record<string, unknown> = {
    defaultBranch: next.defaultBranch,
    backend,
    archived: next.archived,
  }
  // An empty list is the same as none (`is_well_formed`), and omitting it is smaller.
  if (next.protectedPatterns.length > 0) data['protectedPatterns'] = [...next.protectedPatterns]
  // A move carries over every later write, like the other fields (a public repo's only).
  if (next.movedTo !== undefined) data['movedTo'] = decodeIdentifier(next.movedTo)
  return data
}

/**
 * The pre-sign cost of appending `next` as a config. `first`: what is known of the subtrees it
 * builds (a repo that has a config already: none of its own).
 */
export function previewConfig(next: RepoConfig, first: FirstWrite = {}, sealedEpoch: number | null = null): CostPreview {
  if (sealedEpoch === null) return previewCreate(DOC.config, configData(next), first)
  // A sealed config stores its `enc`, priced like that many bytes of text.
  const { defaultBranch: _branch, protectedPatterns: _patterns, ...plain } = configData(next)
  return previewCreate(DOC.config, { ...plain, epoch: sealedEpoch, enc: 'x'.repeat(sealedConfigBytes(next, sealedEpoch)) }, first)
}

/**
 * The refs a pattern matches, in `refNames` order, by short name (`main`, `v1.0`): `refNames`
 * are full ref names (`refs/heads/main`, `refs/tags/v1.0`).
 */
export function patternMatches(pattern: string, refNames: readonly string[]): string[] {
  return refNames.filter((r) => matchesProtected(r, [pattern])).map((r) => r.replace(/^refs\/(heads|tags)\//, ''))
}

export interface PatternLabel {
  readonly name: string
  readonly kind: 'branch' | 'tag' | 'all' | 'raw'
  readonly exact: boolean
}

/** How Settings names a protected pattern: a branch or tag by its short name, every tag as "All tags". */
export function patternLabel(pattern: string): PatternLabel {
  if (pattern === 'refs/tags/**') return { name: 'All tags', kind: 'all', exact: false }
  if (pattern === 'refs/heads/**') return { name: 'All branches', kind: 'all', exact: false }
  const exact = !/[*?[\\]/.test(pattern)
  const [, space, name] = /^refs\/(heads|tags)\/(.+)$/.exec(pattern) ?? []
  if (name === undefined) return { name: pattern, kind: 'raw', exact }
  return { name, kind: space === 'heads' ? 'branch' : 'tag', exact }
}

/** A pattern in a sentence, with its kind: "branch main", "tags v*", "all tags". */
export function patternSubject(pattern: string): string {
  const { name, kind, exact } = patternLabel(pattern)
  if (kind === 'all') return name.toLowerCase()
  if (kind === 'raw') return name
  const many = kind === 'branch' ? 'branches' : 'tags'
  return `${exact ? kind : many} ${name}`
}

/** Whether another of `patterns` may cover refs that `pattern` does; exact for a pattern naming one ref. */
export function mayOverlap(pattern: string, patterns: readonly string[]): boolean {
  const others = patterns.filter((p) => p !== pattern)
  if (patternLabel(pattern).exact) return matchesProtected(pattern, others)
  const space = (p: string): string | undefined => /^refs\/(heads|tags)\//.exec(p)?.[1]
  const own = space(pattern)
  return others.some((p) => own === undefined || space(p) === undefined || space(p) === own)
}

/** "main", "main, dev and 3 more": a short list of matched names for one line. */
export function matchList(names: readonly string[], shown = 3): string {
  if (names.length <= shown) return names.join(', ')
  return `${names.slice(0, shown).join(', ')} and ${names.length - shown} more`
}

/** Why `topics` would be refused by the `repo` schema (or its `topic` documents), or null. */
export function topicsProblem(topics: readonly string[]): string | null {
  if (topics.length > MAX_TOPICS) return `A repo has at most ${MAX_TOPICS} topics.`
  const seen = new Set<string>()
  for (const t of topics) {
    if (t.length > MAX_TOPIC_CHARS || !TOPIC_PATTERN.test(t)) {
      return `${t}: use up to ${MAX_TOPIC_CHARS} of a–z and 0–9, words joined by single dashes (no leading, trailing or double -).`
    }
    if (seen.has(t)) return `${t} is listed twice.`
    seen.add(t)
  }
  return null
}

/** `a, b,c` → `['a', 'b', 'c']`. */
export function parseTopics(input: string): string[] {
  return input
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t !== '')
}

/** Why `description` would be refused by the `repo` schema, or null. */
export function descriptionProblem(description: string): string | null {
  const chars = [...description].length
  const bytes = new TextEncoder().encode(description).length
  if (chars > DESCRIPTION_LIMITS.chars || bytes > DESCRIPTION_LIMITS.bytes) {
    return `A description is at most ${DESCRIPTION_LIMITS.chars} characters and ${DESCRIPTION_LIMITS.bytes} bytes (accented letters and emoji take more than one).`
  }
  return null
}

/** Merge-method bits (review-parity spec §3.6). 0 means any. */
export const MERGE_METHODS = [
  { bit: 1, key: 'ff', label: 'Fast-forward' },
  { bit: 2, key: 'merge', label: 'Merge commit' },
  { bit: 4, key: 'squash', label: 'Squash' },
  { bit: 8, key: 'rebase', label: 'Rebase' },
] as const

/** The newest policy by `($createdAt, $id)` — the one in force — or null. */
export function newestPolicy(docs: readonly { createdAt: number; id: string; policy: Policy }[]): Policy | null {
  let best: { createdAt: number; id: string; policy: Policy } | null = null
  for (const d of docs) if (best === null || compareKey(d, best) > 0) best = d
  return best?.policy ?? null
}

/**
 * A raw `policy` document as a {@link Policy}. Required checks and their sources (RC1 R-08,
 * paired by position; set by `dg`) are read so the merge box pins them and a rewrite keeps them.
 */
export function toPolicy(doc: PlainDocument): Policy {
  const small = (field: string): number => (typeof doc[field] === 'number' ? num(doc, field) : 0)
  const checks = stringArray(doc, 'requiredChecks') ?? []
  const raw = doc['requiredCheckSources']
  const sources = Array.isArray(raw) ? raw.map(asIdentifierString).filter((id) => id !== '') : []
  return {
    requiredApprovals: small('requiredApprovals'),
    approverRole: small('approverRole'),
    requireChecks: doc['requireChecks'] === true,
    mergeMethods: small('mergeMethods'),
    ...(checks.length > 0 ? { requiredChecks: checks } : {}),
    // Kept only when paired with the names one for one (the contract's rule), else ignored.
    ...(sources.length > 0 && sources.length === checks.length ? { requiredCheckSources: sources } : {}),
    // UPDATE-1; a version-1 policy has none (off).
    ...(doc['requireCodeOwners'] === true ? { requireCodeOwners: true } : {}),
  }
}

// ---------------------------------------------------------------------------------------------
// Reads and writes
// ---------------------------------------------------------------------------------------------

/** `policy` documents as `{ createdAt, id, policy }`, in the order given. */
export function policyDocs(docs: readonly PlainDocument[]): { createdAt: number; id: string; policy: Policy }[] {
  return docs.map((d) => ({
    createdAt: typeof d['$createdAt'] === 'number' ? d['$createdAt'] : 0,
    id: typeof d['$id'] === 'string' ? d['$id'] : '',
    policy: toPolicy(d),
  }))
}

/** The policy in force among `policy` documents (newest by `($createdAt, $id)`), or null. */
export function policyFromDocs(docs: readonly PlainDocument[]): Policy | null {
  return newestPolicy(policyDocs(docs))
}

/** Every branch policy `repo` ever had, oldest first (`policy` documents are append-only). */
export async function readPolicyHistory(sdk: EvoSDK, repo: RepoRef): Promise<{ createdAt: number; id: string; policy: Policy }[]> {
  return policyDocs(await queryAllDocuments(sdk, repoSource(repo).repoQuery(DOC.policy, { orderBy: [['$createdAt', 'asc']] })))
}

/** The branch policy in force for `repo` (newest `policy`), or null. */
export async function readPolicy(sdk: EvoSDK, repo: RepoRef): Promise<Policy | null> {
  return newestPolicy(await readPolicyHistory(sdk, repo))
}

/** The config in force now, read fresh (the complete timeline, the rule's newest). */
async function readFreshConfig(sdk: EvoSDK, repo: RepoRef): Promise<RepoConfig | null> {
  return (await readConfigBundle(sdk, repo)).config
}

/**
 * Append a config applying `change` (maintainers only at consensus). The config in force is read
 * fresh right before signing and the change applied to it, so everything else (patterns added
 * elsewhere, the storage backend) carries over; if the field being edited moved since `seen`
 * (what the page showed), it refuses with {@link STALE_SETTINGS}. Returns null, signing nothing,
 * when the config already holds the change. A private repo's config is read from a fresh session
 * of the signer and written sealed under its current write epoch ({@link sealPrivateConfig}).
 * `read` / `write` / `writer` are injectable for tests.
 */
export async function updateConfig(
  sdk: EvoSDK,
  auth: WriteAuth,
  repo: RepoRef,
  seen: RepoConfig | null,
  change: ConfigChange,
  intent?: string,
  read: (sdk: EvoSDK, repo: RepoRef) => Promise<RepoConfig | null> = readFreshConfig,
  write: typeof createDocumentIdempotent = createDocumentIdempotent,
  writer: typeof privateWriterWithSession = privateWriterWithSession,
): Promise<WriteResult | null> {
  if (change.defaultBranch !== undefined) {
    const problem = branchProblem(change.defaultBranch)
    if (problem) throw new Error(problem)
  }
  const sealed = repo.visibility === 'private' ? await writer(sdk, auth, repo) : null
  let signing = false
  try {
    const fresh = sealed !== null ? sealed.session.config : await read(sdk, repo)
    const stale = staleProblem(seen ?? DEFAULT_CONFIG, fresh ?? DEFAULT_CONFIG, change)
    if (stale) throw new Error(stale)
    const now = fresh ?? DEFAULT_CONFIG
    const next = applyConfigChange(now, change)
    const problem = patternsProblem(next.protectedPatterns)
    if (problem) throw new Error(problem)
    if (fresh !== null && sameConfig(now, next)) return null
    const repoId = decodeIdentifier(repo.repoId)
    if (sealed !== null) {
      const { keys } = sealed.writer
      const data = { repoId, ...(await sealPrivateConfig(keys, auth.identityId, next, await chainLinkOf(sealed.session, keys.epoch))) }
      assertNoPlaintext(repo, DOC.config, data)
      const sealedFor = sealedIntent(intent, keys)
      signing = true
      return await write(sdk, auth, {
        contractId: repo.forge.core,
        documentType: DOC.config,
        data: withVis(repo.visibility, DOC.config, data),
        ...(sealedFor ? { intent: sealedFor } : {}),
      })
    }
    return await write(sdk, auth, {
      contractId: repo.forge.core,
      documentType: DOC.config,
      data: withVis(repo.visibility, DOC.config, { repoId, ...configData(next) }),
      ...(intent ? { intent } : {}),
    })
  } finally {
    if (sealed !== null) {
      sealed.session.close()
      if (signing) invalidatePrivateSession(repo)
    }
    // Landed, refused or unknown: the repo's cached config (the chrome store, the home, the browse
    // context) is read again, never answered by a read issued before this write.
    repoContentWritten(repo)
  }
}

/** An edit of the `repo` document; unset fields are left alone, empty clears. */
export interface RepoDocEdit {
  readonly description?: string
  readonly topics?: readonly string[]
}

/** The `replace` changes an edit makes (an empty value removes the property). */
export function repoEditChanges(edit: RepoDocEdit): Record<string, unknown> {
  const changes: Record<string, unknown> = {}
  if (edit.description !== undefined) changes['description'] = edit.description === '' ? undefined : edit.description
  if (edit.topics !== undefined) changes['topics'] = edit.topics.length === 0 ? undefined : [...edit.topics]
  return changes
}

/**
 * The pre-sign cost of an edit of the repo document, and of the `topic` documents a topics edit
 * creates and deletes so Explore can count repos per topic (a public repo only: see
 * {@link syncTopicDocs}). `held`: the topic documents the repo has ({@link readTopicDocNames});
 * null while unknown, priced as the worst case (every listed topic created, none deleted).
 */
export function previewRepoEdit(
  edit: RepoDocEdit,
  held: readonly string[] | null = [],
  visibility: RepoRef['visibility'] = 'public',
  forge?: Pick<ForgeIds, 'meta'>,
): CostPreview {
  const changes = repoEditChanges(edit)
  if (Object.keys(changes).length === 0) return previewCredits(0)
  if (edit.topics === undefined || visibility === 'private') return previewReplace(DOC.repo, changes)
  const { added, removed } = held === null ? { added: [...edit.topics], removed: [] } : topicChanges(held, edit.topics)
  // Only the owner edits, and they wrote the repo document to forge-core: no contract nonce where
  // topics live there. On a four-contract set they are in forge-meta (D44), which the owner may
  // never have written to, so the first topic is priced with it, unless the repo already holds
  // one (the owner wrote it there). Only the repo's first topic builds its subtree (QW3-037).
  const noNonce = contractKindOfType(DOC.topic, forge) === 'core' || (held !== null && held.length > 0)
  return sumPreviews([
    previewReplace(DOC.repo, changes),
    ...added.map((name, i) =>
      previewCreate(DOC.topic, withVis('public', DOC.topic, { name }), {
        ...(noNonce || i > 0 ? { contract: false } : {}),
        ...(held !== null && (held.length > 0 || i > 0) ? { repo: false } : {}),
      }),
    ),
    ...removed.map(() => previewDelete(DOC.topic)),
  ])
}

/** The topic names an edit from `before` to `after` adds and removes. */
export function topicChanges(before: readonly string[], after: readonly string[]): { added: string[]; removed: string[] } {
  return { added: after.filter((t) => !before.includes(t)), removed: before.filter((t) => !after.includes(t)) }
}

/** The repo's `topic` documents: name to document id. */
async function readTopicDocs(sdk: EvoSDK, repo: RepoRef): Promise<Map<string, string>> {
  const docs = await queryAllDocuments(sdk, repoSource(repo).repoQuery(DOC.topic, { orderBy: [['repoId', 'asc'], ['name', 'asc']] }))
  return new Map(docs.map((d) => [str(d, 'name'), str(d, '$id')]))
}

/** The names of the repo's `topic` documents (what a topics edit prices against). */
export async function readTopicDocNames(sdk: EvoSDK, repo: RepoRef): Promise<string[]> {
  return [...(await readTopicDocs(sdk, repo)).keys()]
}

/**
 * Bring the repo's `topic` documents (forge-core, owner-granted, C-1: what Explore counts per
 * topic) in line with `topics`: delete the extra ones, then create the missing ones. Idempotent;
 * the owner only (consensus refuses anyone else).
 *
 * RC1 R-20: a topic document is public-only (`vis: "public"`, proved against the repo's
 * visibility), so a private repo has none; its `repo.topics` stays, unindexed. Consensus caps a
 * repo at 20 topic documents (`atMost20`), so the deletes go first: on a full repo, swapping a
 * topic would otherwise be refused as a 21st.
 */
export async function syncTopicDocs(sdk: EvoSDK, auth: WriteAuth, repo: RepoRef, topics: readonly string[]): Promise<void> {
  if (repo.visibility === 'private') return
  const held = await readTopicDocs(sdk, repo)
  const { added, removed } = topicChanges([...held.keys()], topics)
  for (const name of removed) {
    await deleteDocumentIdempotent(sdk, auth, { contractId: contractOf(repo.forge, DOC.topic), documentType: DOC.topic, documentId: held.get(name) as string, repo: repo.repoId })
  }
  for (const name of added) {
    try {
      await createDocumentIdempotent(sdk, auth, {
        contractId: contractOf(repo.forge, DOC.topic),
        documentType: DOC.topic,
        // `repoId` as the identifier's 32 bytes, like every other write; `vis` only where the
        // contract still declares it (mainnet R-11 proves a public repo by the reference alone).
        data: await topicDocData(sdk, repo, name),
      })
    } catch (e) {
      // Tagged in between (another device): the (repoId, name) index is unique.
      if (!(e instanceof ConsensusRefusal && e.code === DUPLICATE_UNIQUE_CODE)) throw e
    }
  }
}

/** A public repo's `topic` document for `name`. */
export function topicDocData(sdk: EvoSDK, repo: RepoRef, name: string): Promise<Record<string, unknown>> {
  return withoutUndeclaredVis(sdk, contractOf(repo.forge, DOC.topic), DOC.topic, withVis(repo.visibility, DOC.topic, { repoId: decodeIdentifier(repo.repoId), name }))
}

/** The repo's `topic` documents: name to document id. */
export async function readTopicDocIds(sdk: EvoSDK, repo: RepoRef): Promise<Map<string, string>> {
  return readTopicDocs(sdk, repo)
}

/**
 * Edit the repo document's description and topics (its owner only; consensus refuses anyone
 * else and any change to `name`, `visibility` or `forkOf`). Signs nothing when it already holds
 * them. Plaintext by design, private repos included (`private-repos.md` §7).
 */
export async function editRepoDoc(sdk: EvoSDK, auth: WriteAuth, repo: RepoRef, edit: RepoDocEdit): Promise<ReplaceResult> {
  if (edit.description !== undefined) {
    const problem = descriptionProblem(edit.description)
    if (problem) throw new Error(problem)
  }
  if (edit.topics !== undefined) {
    const problem = topicsProblem(edit.topics)
    if (problem) throw new Error(problem)
  }
  const result = await replaceDocumentIdempotent(sdk, auth, {
    contractId: repo.forge.core,
    documentType: DOC.repo,
    documentId: repo.repoId,
    changes: repoEditChanges(edit),
    repo: repo.repoId,
  })
  if (edit.topics !== undefined) await syncTopicDocs(sdk, auth, repo, edit.topics)
  return result
}

