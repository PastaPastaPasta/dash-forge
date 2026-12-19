/**
 * THE PARITY PROOF — for the pure rules.
 *
 * Loads every `forge-contracts/vectors/*.json` and asserts this TypeScript port produces the
 * vector's `expected` — the exact same suite the Rust reference runs at the bottom of
 * `crates/forge-core/src/rules.rs`. A vector's `rules` field picks the rule set: absent is
 * the base rules forge-v2 shares (ref resolution, protected-pattern matching, ref naming,
 * flatIndex staleness overlay, verdict labels), `"v2"` is FORGE_RULES_V2 (`./v2`); any other
 * value fails as unknown. If this is green, the two clients agree on all of those and on the
 * v2 issue/PR folds, numbering, pack-copy, approval, well-formedness and repo-name rules.
 *
 * SCOPE, stated precisely because it has been over-read: every vector hands the pure
 * functions a ready-made input array, so this suite proves the two ports FOLD identically
 * given identical input. It says nothing about whether each client FETCHES identical input.
 * A divergence in the read layer — one client paging a history to exhaustion while the other
 * stops at Platform's 100-row page — produces two different answers from two green
 * conformance runs. That class of bug is covered by the read-path tests next to each reader
 * (`lib/repo/pagination.test.ts` here), not by these vectors.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  ancestryFromPairs,
  defaultProtectedPatterns,
  displayRefName,
  matchesProtected,
  missingDefaultProtection,
  mergeBaseTips,
  overlayTree,
  prBaseTips,
  resolveRef,
  v2,
} from './index'
import { planPinTargets, type PinInput } from '../storage/pin-targets'
import { VERDICT_LABEL, verdictFromCode } from '../repo'
import { refUpdateType } from '../repo/push'
import { compareTagNames } from '../repo/ref-order'
import { releaseProvenance, type ProvenanceInput } from './releaseProvenance'
import { applyBans, banReasonLabel, standingBans, type Ban } from './bans'
import { auditMerge, type MergeAuditInput } from './merge-audit'
import { refHistory } from './refHistory'
import { letterPlan, type LetterInput } from './letters'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { encodeTlv, type DocFields } from '../private/tlv'
import { audAgrees, contentFields, eventFields, manifestR, type AudShape } from './aud'
import { audienceEdit, makePublicChanges, reviewTextCarriers, type CarrierComment, type CarrierReview } from './make-public'
import {
  EpochKeys,
  docEntries,
  encodeDocBundle,
  letterObjKey,
  membersObjKey,
  openLetterWithKey,
  openMembersWithKey,
  privateId,
  readRevision,
  type OpenResult,
  type PrivateDoc,
  type PrivateDocType,
} from '../private'
import { anchorContent } from '../repo/members-anchor'
import { longBodyStoredText, needsLongBodyArtifact, openPublicLongBody, parseLongBody } from './long-body'
import { rerunCounts, rerunFields, rerunRequest, type RerunEvent } from './ci-rerun'
import { embargoChecklist, embargoCounts, embargoDue, embargoOf, embargoRecord, encodeEmbargo, parseEmbargo, type EmbargoEvent, type EmbargoFacts, type EmbargoRecord, type EmbargoValue } from './embargo'
import { avatarSpec, botOperator, checkProfile, type BotClaim, type ProfileInput } from './profile'
import { backlinkFile, readBacklink } from './mirror-backlink'
import { checkMirrorUris, mirrorReadOrder, type MirrorReadInput } from './pack-mirror'
import { readPubkeyEntry, verifyCommitSignature, verifyTagSignature, type Signer } from './signature'
import { HandoffError, RECOVERY_PHRASE_WARNING, handoffRequest, openHandoffReply } from '../auth/key-handoff'
import { planRefs, syncDecision } from '../repo/fork'
import { webhookUrlSecret } from '../repo/webhooks'
import { assetNameProblem, assetNamesProblem } from './asset-name'
import { matchesText, mentions } from '../repo/issue-index'
import { parseSearchText, unresolvedQualifiers } from '../view/issue-query'
import { parsePullSearch, unresolvedPullQualifiers } from '../view/pull-query'
import type {
  ConfigDoc,
  Event,
  FlatIndex,
  IsAncestor,
  MergeBaseTips,
  RefState,
  RefUpdate,
  TreeDiff,
} from './types'

interface Vector {
  readonly name: string
  readonly description: string
  readonly case: string
  readonly rules?: string
  readonly input: unknown
  readonly expected: unknown
}

type Pairs = ReadonlyArray<readonly [string, string]>

interface ResolveRefInput {
  readonly updates: readonly RefUpdate[]
  readonly configHistory?: readonly ConfigDoc[]
  readonly refNameHash: string
  readonly ancestry?: Pairs
}

interface MatchesProtectedInput {
  readonly refName: string
  readonly patterns: readonly string[]
}

/**
 * A PR base ref's raw history: the fold's base tip and predicate come from `mergeBaseTips`,
 * or with `openedAt` (the PR's `$createdAt`) from `prBaseTips`.
 */
interface BaseHistory {
  readonly updates: readonly RefUpdate[]
  readonly configHistory?: readonly ConfigDoc[]
  readonly refNameHash: string
  readonly openedAt?: number
}

function baseTipsOf(h: BaseHistory): MergeBaseTips {
  return h.openedAt === undefined
    ? mergeBaseTips(h.updates, h.configHistory ?? [], h.refNameHash)
    : prBaseTips(h.updates, h.configHistory ?? [], h.refNameHash, h.openedAt)
}

/** The fold's base tip and merge predicate: from `baseHistory` when given, else as supplied. */
function foldBase(
  v: Vector,
  inp: { readonly baseHistory?: BaseHistory; readonly baseTip?: string | null; readonly ancestry?: Pairs },
): [string | undefined, IsAncestor] {
  if (inp.baseHistory === undefined) {
    return [inp.baseTip ?? undefined, ancestryFromPairs(inp.ancestry ?? [])]
  }
  expect(inp.baseTip ?? null, `vector ${v.name}: baseHistory replaces baseTip`).toBeNull()
  expect(inp.ancestry ?? [], `vector ${v.name}: baseHistory replaces ancestry`).toEqual([])
  const h = inp.baseHistory
  expect(Object.keys(h).filter((k) => !['updates', 'configHistory', 'refNameHash', 'openedAt'].includes(k))).toEqual([])
  const tips = baseTipsOf(h)
  return [tips.tip ?? undefined, (oid) => tips.historical.includes(oid)]
}

interface OverlayInput {
  readonly base: FlatIndex
  readonly diffs?: readonly TreeDiff[]
}

interface DisplayRefNameInput {
  readonly updates: readonly RefUpdate[]
  readonly refNameHash: string
}

const VECTORS_DIR = resolve(process.cwd(), '..', 'forge-contracts', 'vectors')

function loadVectors(): Vector[] {
  const files = readdirSync(VECTORS_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()
  return files.map((f) => {
    const parsed: Vector = JSON.parse(readFileSync(resolve(VECTORS_DIR, f), 'utf8'))
    return parsed
  })
}

function runCaseBase(v: Vector): void {
  switch (v.case) {
    case 'resolve_ref': {
      const inp = v.input as ResolveRefInput
      const got = resolveRef(
        inp.updates,
        inp.configHistory ?? [],
        inp.refNameHash,
        ancestryFromPairs(inp.ancestry ?? []),
      )
      expect(got).toEqual(v.expected)
      break
    }
    case 'verdict_label': {
      const inp = v.input as { readonly code: number }
      const r = verdictFromCode(inp.code)
      expect({ label: VERDICT_LABEL[r.verdict], code: r.code }).toEqual(v.expected)
      break
    }
    case 'display_ref_name': {
      const inp = v.input as DisplayRefNameInput
      expect(displayRefName(inp.updates, inp.refNameHash) ?? null).toEqual(v.expected)
      break
    }
    case 'matches_protected': {
      const inp = v.input as MatchesProtectedInput
      expect(matchesProtected(inp.refName, inp.patterns)).toEqual(v.expected)
      break
    }
    case 'release_provenance': {
      expect(releaseProvenance(v.input as ProvenanceInput)).toEqual(v.expected)
      break
    }
    case 'ref_history': {
      const inp = v.input as {
        readonly refName: string
        readonly refNameHash: string
        readonly updates: readonly RefUpdate[]
        readonly configs?: readonly ConfigDoc[]
        readonly contains?: readonly (readonly [string, string, boolean])[]
      }
      const known = (old: string, next: string): boolean | null => inp.contains?.find(([o, n]) => o === old && n === next)?.[2] ?? null
      expect(refHistory(inp.refName, inp.refNameHash, inp.updates, inp.configs ?? [], known)).toEqual(v.expected)
      break
    }
    case 'ref_update_route': {
      const inp = v.input as { readonly refName: string; readonly patterns: readonly string[] | null; readonly pusherIsOwner: boolean }
      expect(refUpdateType(inp.refName, inp.patterns, inp.pusherIsOwner)).toEqual(v.expected)
      break
    }
    case 'missing_default_protection': {
      const inp = v.input as { readonly defaultBranch: string; readonly patterns: readonly string[] }
      expect(missingDefaultProtection(inp.defaultBranch, inp.patterns)).toEqual(v.expected)
      break
    }
    case 'default_protection': {
      expect(defaultProtectedPatterns((v.input as { readonly defaultBranch: string }).defaultBranch)).toEqual(v.expected)
      break
    }
    case 'tag_name_order': {
      onlyKeys(v, ['names'], {})
      const names = (v.input as { readonly names: readonly string[] }).names
      expect({ order: [...names].sort(compareTagNames) }).toEqual(v.expected)
      expect({ order: [...names].reverse().sort(compareTagNames) }).toEqual(v.expected)
      break
    }
    case 'overlay': {
      const inp = v.input as OverlayInput
      expect(overlayTree(inp.base, inp.diffs ?? [])).toEqual(v.expected)
      break
    }
    default:
      throw new Error(`unknown base vector case: ${v.case}`)
  }
}

/**
 * The keys each v2 input record may carry. The harness refuses any other key, at any depth,
 * as the Rust harness does, so a vector cannot carry a field (a retired `tokenRecords`, a misspelt
 * `supersedes`) that the rules silently ignore.
 */
const EVENT_KEYS = ['id', 'targetId', 'kind', 'actor', 'value', 'oid', 'refId', 'createdAt']
const MEMBERSHIP_KEYS = ['identity', 'role', 'createdAt']
const NESTED_KEYS: Readonly<Record<string, readonly string[]>> = {
  events: EVENT_KEYS,
  authorEvents: EVENT_KEYS,
  copies: ['id', 'packHash', 'ownerRole', 'createdAt', 'verified', 'supersedes'],
  reviews: ['id', 'reviewer', 'verdict', 'commitOid', 'createdAt'],
  memberships: MEMBERSHIP_KEYS,
  queries: ['identity', 'at'],
  policy: ['requiredApprovals', 'approverRole', 'requireChecks', 'mergeMethods'],
  comments: ['id', 'owner', 'reviewId', 'createdAt'],
  doc: [
    'kind', 'title', 'body', 'refName', 'baseRefName', 'sourceRefName',
    'refNameHash', 'baseRefNameHash', 'sourceRefNameHash',
    'defaultBranch', 'protectedPatterns', 'path', 'enc', 'epoch',
  ],
}

/** `v2_pack_list` rows carry manifest metadata `pack_copies` rows do not. */
const PACK_LIST_KEYS: Readonly<Record<string, readonly string[]>> = {
  ...NESTED_KEYS,
  copies: [
    'id', 'packHash', 'kind', 'createdAt', 'ownerRole', 'sizeBytes', 'objectCount',
    'chunkCount', 'supersedes', 'verified',
  ],
  asOf: ['createdAt', 'id'],
}

function onlyKeys(
  v: Vector,
  allowed: readonly string[],
  nested: Readonly<Record<string, readonly string[]>> = NESTED_KEYS,
): void {
  const input = v.input as Record<string, unknown>
  const extra = Object.keys(input).filter((k) => !allowed.includes(k))
  expect(extra, `vector ${v.name}: unknown input keys`).toEqual([])
  for (const [key, nestedAllowed] of Object.entries(nested)) {
    const value = input[key]
    if (value === undefined || value === null) continue
    for (const [i, rec] of (Array.isArray(value) ? value : [value]).entries()) {
      const bad = Object.keys(rec as object).filter((k) => !nestedAllowed.includes(k))
      expect(bad, `vector ${v.name}: unknown keys in ${key}[${i}]`).toEqual([])
    }
  }
}

function runCaseV2(v: Vector): void {
  switch (v.case) {
    case 'fold_issue': {
      onlyKeys(v, ['transitions', 'sum', 'events'], TRANSITION_NESTED)
      const inp = v.input as StateInput
      const [code] = stateOf(v, inp)
      expect(v2.issueStateV2(code, inp.events ?? [])).toEqual(v.expected)
      break
    }
    case 'fold_pr': {
      onlyKeys(v, ['transitions', 'sum', 'mergeOid', 'events', 'baseTip', 'ancestry', 'baseHistory'], TRANSITION_NESTED)
      const inp = v.input as StateInput & {
        readonly baseTip?: string | null
        readonly ancestry?: Pairs
        readonly baseHistory?: BaseHistory
      }
      const [baseTip, isAncestor] = foldBase(v, inp)
      const [code, mergeOid] = stateOf(v, inp)
      expect(v2.prStateV2(code, mergeOid, inp.events ?? [], baseTip, isAncestor)).toEqual(v.expected)
      break
    }
    case 'transition_moves': {
      onlyKeys(v, ['cases'], { cases: ['target', 'code', 'action', 'actor', 'targetNumber'] })
      const { cases } = v.input as {
        readonly cases: readonly {
          readonly target: v2.TransitionTarget
          readonly code: number
          readonly action: v2.MoveAction
          readonly actor: v2.Actor
          readonly targetNumber: number
        }[]
      }
      expect(cases.map((c) => v2.nextTransition(c.target, c.code, c.action, c.actor, c.targetNumber))).toEqual(v.expected)
      break
    }
    case 'transition_fold': {
      onlyKeys(v, ['sums'])
      expect((v.input as { readonly sums: readonly number[] }).sums.map(v2.threadStateOf)).toEqual(v.expected)
      break
    }
    case 'transition_status': {
      onlyKeys(v, ['codes'])
      expect((v.input as { readonly codes: readonly number[] }).codes.map(v2.statusOfCode)).toEqual(v.expected)
      break
    }
    case 'close_reason': {
      onlyKeys(v, ['targetNumber', 'transitions'], TRANSITION_NESTED)
      const inp = v.input as { readonly targetNumber: number; readonly transitions: readonly v2.Transition[] }
      expect(v2.currentCloseReason(inp.transitions, inp.targetNumber)).toEqual(v.expected)
      break
    }
    case 'transition_sum': {
      onlyKeys(v, ['transitions'], TRANSITION_NESTED)
      const { transitions } = v.input as { readonly transitions: readonly v2.Transition[] }
      expect({ code: v2.stateCode(transitions), mergeId: v2.mergeTransition(transitions)?.id ?? null }).toEqual(v.expected)
      break
    }
    case 'repo_counts': {
      onlyKeys(v, ['issues', 'patches', 'kinds'])
      const inp = v.input as { readonly issues: number; readonly patches: number; readonly kinds: Readonly<Record<string, number>> }
      const kinds = new Map(Object.entries(inp.kinds).map(([k, n]) => [Number(k), n] as const))
      expect(v2.repoCounts(inp.issues, inp.patches, kinds)).toEqual(v.expected)
      break
    }
    case 'dense_number': {
      onlyKeys(v, ['issues', 'patches'])
      const inp = v.input as { readonly issues: number; readonly patches: number }
      expect(v2.denseNumber(inp.issues, inp.patches)).toEqual(v.expected)
      break
    }
    case 'dense_refusal': {
      onlyKeys(v, ['messages'])
      expect((v.input as { readonly messages: readonly string[] }).messages.map(v2.namesDenseRule)).toEqual(v.expected)
      break
    }
    case 'check_run_write': {
      const run = ['status', 'startedAt', 'completedAt', 'conclusion', 'externalId']
      onlyKeys(v, ['stored', 'report', 'now'], { stored: run, report: run })
      const inp = v.input as { readonly stored: v2.StoredRun | null; readonly report: v2.RunReport; readonly now: number }
      expect(v2.checkRunWrite(inp.stored, inp.report, inp.now)).toEqual(v.expected)
      break
    }
    case 'upstream_number': {
      onlyKeys(v, ['upstreamNumber', 'author', 'repoOwner', 'memberships'])
      const inp = v.input as {
        readonly upstreamNumber: number | null
        readonly author: string
        readonly repoOwner: string
        readonly memberships: readonly v2.Membership[]
      }
      expect(v2.trustedUpstreamNumber(inp.upstreamNumber, inp.author, inp.repoOwner, new v2.RoleOracle(inp.memberships))).toEqual(v.expected)
      break
    }
    case 'fork_sync': {
      onlyKeys(v, ['forkTip', 'parentTip', 'forkInParent', 'parentInFork'])
      const i = v.input as { forkTip: string | null; parentTip: string | null; forkInParent: boolean; parentInFork: boolean }
      expect(syncDecision(i.forkTip, i.parentTip, i.forkInParent, i.parentInFork)).toEqual(v.expected)
      break
    }
    case 'fork_refs': {
      onlyKeys(v, ['parent', 'fork', 'onlyBranch'], { parent: ['refName', 'state'], fork: ['refName', 'state'] })
      const i = v.input as {
        parent: readonly { refName: string; state: RefState }[]
        fork: readonly { refName: string; state: RefState }[]
        onlyBranch: string | null
      }
      expect(planRefs(i.parent, i.fork, i.onlyBranch ?? undefined)).toEqual(v.expected)
      break
    }
    case 'pack_copies': {
      onlyKeys(v, ['copies'])
      const { copies } = v.input as { readonly copies: readonly v2.PackCopy[] }
      const want = v.expected as {
        readonly order?: readonly string[]
        readonly selected?: string | null
        readonly readOrder?: readonly v2.PackPick[]
      }
      expect(Object.keys(want).filter((k) => !['order', 'selected', 'readOrder'].includes(k))).toEqual([])
      expect(Object.keys(want).length).toBeGreaterThan(0)
      if (want.order !== undefined) {
        expect(v2.orderPackCopies(copies).map((c) => c.id)).toEqual(want.order)
      }
      if (want.selected !== undefined) {
        expect(v2.selectPackCopy(copies)?.id ?? null).toEqual(want.selected)
      }
      if (want.readOrder !== undefined) {
        expect(v2.packReadOrder(copies)).toEqual(want.readOrder)
      }
      break
    }
    case 'v2_pack_list': {
      onlyKeys(v, ['copies', 'asOf'], PACK_LIST_KEYS)
      const inp = v.input as {
        readonly copies: readonly v2.PackCopyRow[]
        readonly asOf?: v2.CopyKey | null
      }
      expect(v2.v2PackList(inp.copies, inp.asOf)).toEqual(v.expected)
      break
    }
    case 'planning_superseded': {
      onlyKeys(v, ['copies', 'kind'], PACK_LIST_KEYS)
      const inp = v.input as { readonly copies: readonly v2.PackCopyRow[]; readonly kind: number }
      expect(v2.planningSuperseded(inp.copies, inp.kind)).toEqual(v.expected)
      break
    }
    case 'approvals': {
      onlyKeys(v, ['reviews', 'memberships', 'headOid', 'dismissed', 'prAuthor'])
      const inp = v.input as {
        readonly reviews: readonly v2.Review[]
        readonly memberships: readonly v2.Membership[]
        readonly headOid: string
        readonly dismissed?: readonly string[]
        readonly prAuthor?: string
      }
      const oracle = new v2.RoleOracle(inp.memberships)
      expect(v2.countApprovals(inp.reviews, oracle, inp.headOid, new Set(inp.dismissed ?? []), inp.prAuthor ?? '')).toEqual(v.expected)
      break
    }
    case 'fold_review': {
      onlyKeys(v, ['events', 'authorEvents', 'targetAuthor', 'initialHead', 'knownRoots'])
      const inp = v.input as V2FoldInput & { readonly initialHead: string; readonly knownRoots?: readonly string[] }
      const got = v2.foldPrReviewV2(inp.events ?? [], inp.authorEvents ?? [], inp.targetAuthor, inp.initialHead, new Set(inp.knownRoots ?? []))
      expect(got).toEqual(v.expected)
      break
    }
    case 'policy': {
      onlyKeys(v, ['reviews', 'memberships', 'headOid', 'dismissed', 'prAuthor', 'policy'])
      const inp = v.input as {
        readonly reviews: readonly v2.Review[]
        readonly memberships: readonly v2.Membership[]
        readonly headOid: string
        readonly dismissed?: readonly string[]
        readonly prAuthor?: string
        readonly policy: v2.Policy
      }
      const oracle = new v2.RoleOracle(inp.memberships)
      const approvals = v2.countApprovals(inp.reviews, oracle, inp.headOid, new Set(inp.dismissed ?? []), inp.prAuthor ?? '')
      expect(v2.meetsPolicy(approvals, oracle, inp.policy)).toEqual(v.expected)
      break
    }
    case 'anchor': {
      onlyKeys(v, ['path', 'line', 'startLine', 'side', 'commitOid'])
      expect(v2.anchorOf(v.input as v2.AnchorFields)).toEqual(v.expected)
      break
    }
    case 'review_group': {
      onlyKeys(v, ['reviewId', 'reviewer', 'commentCount', 'comments'])
      const inp = v.input as {
        readonly reviewId: string
        readonly reviewer: string
        readonly commentCount?: number
        readonly comments: readonly v2.ReviewComment[]
      }
      expect(v2.groupReviewComments(inp.reviewId, inp.reviewer, inp.commentCount, inp.comments)).toEqual(v.expected)
      break
    }
    case 'suggestion': {
      onlyKeys(v, ['body', 'file', 'startLine', 'endLine', 'text'])
      const inp = v.input as { readonly body?: string; readonly file?: string; readonly startLine?: number; readonly endLine?: number; readonly text?: string }
      if (inp.body !== undefined) expect(v2.parseSuggestions(inp.body)).toEqual(v.expected)
      else expect(v2.applySuggestion(inp.file as string, inp.startLine as number, inp.endLine as number, inp.text ?? '')).toEqual(v.expected)
      break
    }
    case 'linked_issues': {
      onlyKeys(v, ['text'])
      expect(v2.linkedIssues((v.input as { readonly text: string }).text)).toEqual(v.expected)
      break
    }
    case 'checks': {
      onlyKeys(v, ['runs', 'headOid', 'memberships', 'runners', 'policy'], {
        runs: ['id', 'headOid', 'name', 'status', 'conclusion', 'reporter', 'createdAt'],
        memberships: MEMBERSHIP_KEYS,
        policy: ['requireChecks', 'requiredChecks', 'requiredCheckSources'],
      })
      const inp = v.input as {
        readonly runs: readonly v2.CheckRunRow[]
        readonly headOid: string
        readonly memberships: readonly v2.Membership[]
        readonly runners?: readonly string[]
        readonly policy: v2.ChecksPolicy
      }
      expect(v2.checksState(inp.runs, inp.headOid, new v2.RoleOracle(inp.memberships), new Set(inp.runners ?? []), inp.policy)).toEqual(v.expected)
      break
    }
    case 'thread_meta':
    case 'pinned': {
      onlyKeys(v, ['events'])
      const { events } = v.input as { readonly events: readonly Event[] }
      expect(v.case === 'pinned' ? v2.pinnedTargets(events) : v2.foldThreadMetaV2(events)).toEqual(v.expected)
      break
    }
    case 'hidden_items': {
      onlyKeys(v, ['threadId', 'threadAuthor', 'owner', 'maintainers', 'proved', 'events', 'comments', 'reviews'], {
        events: EVENT_KEYS,
        comments: ['id', 'author', 'reviewId'],
        reviews: ['id', 'author'],
      })
      const inp = v.input as v2.HideScope & {
        readonly events: readonly Event[]
        readonly comments?: readonly v2.ThreadItem[]
        readonly reviews?: readonly v2.ThreadItem[]
      }
      expect(v2.hiddenItems(inp.events, inp, inp.comments ?? [], inp.reviews ?? [])).toEqual(v.expected)
      break
    }
    case 'milestones': {
      onlyKeys(v, ['docs', 'items'], {
        docs: ['id', 'title', 'description', 'dueOn', 'closed', 'createdAt'],
        items: ['open', 'milestone'],
      })
      const inp = v.input as { readonly docs: readonly v2.MilestoneDoc[]; readonly items?: readonly v2.MilestoneItem[] }
      expect(v2.foldMilestonesV2(inp.docs, inp.items ?? [])).toEqual(v.expected)
      break
    }
    case 'trending': {
      onlyKeys(v, ['beats', 'grid', 'now', 'selector', 'limit'], { beats: ['repo', 'createdAt'], grid: ['range', 'step', 'phase'] })
      const inp = v.input as {
        readonly beats: readonly v2.StarBeat[]
        readonly grid: v2.TimeGrid
        readonly now: number
        readonly selector: v2.TrendingSelector
        readonly limit: number
      }
      expect({
        window: v2.trendingWindow(inp.grid, inp.now, inp.selector),
        ranking: v2.trendingRecount(inp.beats, inp.grid, inp.now, inp.selector, inp.limit),
      }).toEqual(v.expected)
      break
    }
    case 'well_formed':
    case 'content_well_formed': {
      onlyKeys(v, ['doc', 'visibility'])
      const inp = v.input as { readonly doc: v2.ContentDoc; readonly visibility: v2.Visibility }
      expect(v2.contentWellFormed(inp.doc, inp.visibility)).toEqual(v.expected)
      break
    }
    case 'git_plane_well_formed': {
      onlyKeys(v, ['doc', 'visibility'])
      const inp = v.input as { readonly doc: v2.ContentDoc; readonly visibility: v2.Visibility }
      // the git plane is a public repository's
      expect(inp.visibility).toBe('public')
      expect(v2.gitPlaneWellFormed(inp.doc)).toEqual(v.expected)
      break
    }
    case 'approval_count': {
      onlyKeys(v, ['visibility', 'reviews', 'memberships', 'headOid', 'dismissed', 'prAuthor'], {
        ...NESTED_KEYS,
        reviews: ['id', 'reviewer', 'verdict', 'commitOid', 'createdAt', 'sealed', 'opened', 'asMember'],
      })
      const inp = v.input as {
        readonly visibility: v2.Visibility
        readonly reviews: readonly v2.ReadReview[]
        readonly memberships: readonly v2.Membership[]
        readonly headOid: string
        readonly dismissed?: readonly string[]
        readonly prAuthor?: string
      }
      const counted = v2.countedReviews(inp.reviews, inp.visibility)
      const oracle = new v2.RoleOracle(inp.memberships)
      expect(v2.countApprovals(counted, oracle, inp.headOid, new Set(inp.dismissed ?? []), inp.prAuthor ?? '')).toEqual(v.expected)
      break
    }
    case 'mixed_edit': {
      onlyKeys(v, ['stored', 'edited'], { stored: NESTED_KEYS['doc'] as readonly string[], edited: NESTED_KEYS['doc'] as readonly string[] })
      const inp = v.input as { readonly stored: v2.ContentDoc; readonly edited: v2.ContentDoc }
      expect(v2.editKeepsAudience(inp.stored, inp.edited)).toEqual(v.expected)
      break
    }
    case 'make_public': {
      const op = (v.input as { readonly op: string }).op
      const doc = NESTED_KEYS['doc'] as readonly string[]
      if (op === 'edit') {
        onlyKeys(v, ['op', 'visibility', 'stored', 'edited', 'author', 'signer'], { stored: doc, edited: doc })
        const inp = v.input as { readonly visibility: v2.Visibility; readonly stored: v2.ContentDoc; readonly edited: v2.ContentDoc; readonly author: string; readonly signer: string }
        expect(audienceEdit(inp.visibility, inp.stored, inp.edited, inp.author, inp.signer)).toEqual(v.expected)
      } else if (op === 'replace') {
        onlyKeys(v, ['op', 'kind', 'opened', 'settableOnce'], { opened: ['title', 'body', 'path', 'baseRefName', 'sourceRefName', 'importedAuthor', 'importedUrl'] })
        const inp = v.input as { readonly kind: v2.ContentKind; readonly opened: DocFields; readonly settableOnce?: boolean }
        expect(makePublicChanges(inp.kind, inp.opened, inp.settableOnce === true)).toEqual(v.expected)
      } else {
        expect(op).toBe('reviewText')
        onlyKeys(v, ['op', 'reviews', 'comments'], {
          reviews: ['id', 'reviewer', 'sealed'],
          comments: ['id', 'owner', 'reviewId', 'replyTo', 'path', 'line', 'commitOid', 'sealed', 'createdAt'],
        })
        const inp = v.input as { readonly reviews: readonly CarrierReview[]; readonly comments: readonly CarrierComment[] }
        expect(reviewTextCarriers(inp.reviews, inp.comments)).toEqual(v.expected)
      }
      break
    }
    case 'aud': {
      // the mainnet fields (`tools/private-repos-vectors/aud.py`), against both contract shapes
      const op = (v.input as { readonly op: string }).op
      const version = (hex: string | undefined): number | null => (hex === undefined || hex === '' ? null : parseInt(hex.slice(0, 2), 16))
      if (op === 'content') {
        onlyKeys(v, ['op', 'type', 'shape', 'doc', 'role'], { shape: ['aud', 'mRole'], doc: ['enc', 'asMember'] })
        const inp = v.input as { readonly shape: AudShape; readonly doc: { readonly enc?: string; readonly asMember?: boolean }; readonly role: v2.Role | null }
        expect(contentFields(inp.shape, version(inp.doc.enc), inp.doc.asMember === true, inp.role)).toEqual(v.expected)
      } else if (op === 'read') {
        onlyKeys(v, ['op', 'type', 'doc'], { doc: ['enc', 'aud'] })
        const inp = v.input as { readonly doc: { readonly enc?: string; readonly aud?: number } }
        expect(audAgrees(inp.doc.aud ?? null, version(inp.doc.enc)) ? 'ok' : 'malformed').toEqual(v.expected)
      } else if (op === 'event') {
        onlyKeys(v, ['op', 'type', 'shape', 'target', 'value'], { shape: ['tAud', 'authorEnc'], target: ['aud', 'enc', 'bundled'] })
        const inp = v.input as { readonly type: string; readonly shape: AudShape; readonly target: { readonly aud?: number; readonly enc?: string; readonly bundled?: boolean }; readonly value: boolean }
        const target = { aud: inp.target.aud ?? null, enc: version(inp.target.enc), bundled: inp.target.bundled === true }
        expect(eventFields(inp.shape, inp.type === 'authorEvent', target, inp.value)).toEqual(v.expected)
      } else {
        expect(op).toBe('manifestR')
        onlyKeys(v, ['op', 'shape', 'kind', 'claimed'], { shape: ['maintKinds'] })
        const inp = v.input as { readonly shape: AudShape; readonly kind: number; readonly claimed: number }
        expect(manifestR(inp.shape, inp.kind, inp.claimed)).toEqual(v.expected)
      }
      break
    }
    case 'mixed_anchor': {
      onlyKeys(v, ['visibility', 'current', 'link'])
      const inp = v.input as {
        readonly visibility: v2.Visibility
        readonly current: { readonly defaultBranch: string; readonly protectedPatterns?: readonly string[]; readonly backendMode: number; readonly archived: boolean }
        readonly link?: { readonly prev: number; readonly prevKey?: string; readonly skipKey?: string; readonly burned?: boolean }
      }
      const got = anchorContent(
        inp.visibility,
        { defaultBranch: inp.current.defaultBranch, protectedPatterns: inp.current.protectedPatterns ?? [], backend: { mode: inp.current.backendMode }, archived: inp.current.archived },
        inp.link === undefined
          ? null
          : {
              prevEpoch: inp.link.prev,
              ...(inp.link.prevKey !== undefined ? { prevEpochKey: hexToBytes(inp.link.prevKey) } : {}),
              ...(inp.link.skipKey !== undefined ? { skipEpochKey: hexToBytes(inp.link.skipKey) } : {}),
              ...(inp.link.burned === true ? { burned: true } : {}),
            },
      )
      expect({ vis: got.vis, plaintext: Object.keys(got.plaintext).sort(), tlv: bytesToHex(encodeTlv(got.fields)) }).toEqual(v.expected)
      break
    }
    case 'merge_base_tips':
    case 'pr_base_tips': {
      onlyKeys(v, ['updates', 'configHistory', 'refNameHash', 'openedAt'])
      const inp = v.input as BaseHistory
      expect(inp.openedAt !== undefined, `vector ${v.name}: openedAt is given exactly for pr_base_tips`).toBe(v.case === 'pr_base_tips')
      expect(baseTipsOf(inp)).toEqual(v.expected)
      break
    }
    case 'search_issues': {
      onlyKeys(v, ['text'])
      const { text } = v.input as { readonly text: string }
      expect({ query: parseSearchText(text), unresolved: unresolvedQualifiers(text) }).toEqual(v.expected)
      break
    }
    case 'search_prs': {
      onlyKeys(v, ['text'])
      const { text } = v.input as { readonly text: string }
      expect({ query: parsePullSearch(text), unresolved: unresolvedPullQualifiers(text) }).toEqual(v.expected)
      break
    }
    case 'search_text': {
      onlyKeys(v, ['text', 'title', 'number', 'body', 'scope'])
      const inp = v.input as { readonly text: string; readonly title: string; readonly number: number; readonly body: string; readonly scope: 'any' | 'title' | 'body' }
      expect(matchesText(inp.text, { title: inp.title, number: inp.number, body: inp.body }, inp.scope)).toEqual(v.expected)
      break
    }
    case 'search_mentions': {
      onlyKeys(v, ['body', 'id', 'name'])
      const inp = v.input as { readonly body: string; readonly id: string; readonly name: string | null }
      expect(mentions(inp.body, inp.id, inp.name)).toEqual(v.expected)
      break
    }
    case 'pr_merge_base': {
      onlyKeys(v, ['baseRefName', 'openedAt', 'events', 'mergedAt'])
      const inp = v.input as {
        readonly baseRefName: string
        readonly openedAt: number
        readonly events: readonly Event[]
        readonly mergedAt?: number
      }
      expect(v2.prMergeBase(inp.baseRefName, inp.openedAt, inp.events, inp.mergedAt ?? null)).toEqual(v.expected)
      break
    }
    case 'ref_collision': {
      onlyKeys(v, ['existing', 'name'])
      const inp = v.input as { readonly existing: readonly string[]; readonly name: string }
      const collision = v2.refCollision(inp.existing, inp.name)
      expect({ collision, reason: collision === null ? null : v2.collisionReason(inp.name, collision) }).toEqual(v.expected)
      break
    }
    case 'merge_content': {
      onlyKeys(v, ['headOid', 'mergeOid', 'tipBefore', 'mergeParents', 'headInMerge', 'tipBeforeInMerge', 'mergeChange', 'prChange', 'baseChange'])
      expect(v2.mergeContent(v.input as v2.MergeFacts)).toEqual(v.expected)
      break
    }
    case 'merge_audit': {
      onlyKeys(v, ['mergedAt', 'merger', 'mergeOid', 'mergeHead', 'prAuthor', 'policies', 'protection', 'memberships', 'reviews', 'dismissals', 'runs', 'runners', 'bypasses'])
      expect(auditMerge(v.input as MergeAuditInput)).toEqual(v.expected)
      break
    }
    case 'ref_name_hashes': {
      onlyKeys(v, ['doc', 'refKey'])
      const inp = v.input as { readonly doc: v2.ContentDoc; readonly refKey?: string }
      expect(v2.refNameHashesAgree(inp.doc, inp.refKey ?? null)).toEqual(v.expected)
      break
    }
    case 'profile_input': {
      onlyKeys(v, ['displayName', 'bio', 'avatarConfig', 'links', 'location', 'company'])
      expect(checkProfile(v.input as ProfileInput)).toEqual(v.expected)
      break
    }
    case 'closed_by_pr': {
      onlyKeys(v, ['issue', 'closedByPr', 'closedAt', 'pr'])
      const inp = v.input as { readonly issue: number; readonly closedByPr: number | null; readonly closedAt: number; readonly pr: v2.ClosingPr | null }
      expect(v2.closedByPr(inp.issue, inp.closedByPr, inp.closedAt, inp.pr)).toEqual(v.expected)
      break
    }
    case 'profile_bot': {
      onlyKeys(v, ['botId', 'bot', 'operator'])
      const inp = v.input as { readonly botId: string; readonly bot: BotClaim | null; readonly operator: BotClaim | null }
      expect(botOperator(inp.botId, inp.bot, inp.operator)).toEqual(v.expected)
      break
    }
    case 'avatar_config': {
      onlyKeys(v, ['config', 'identityId'])
      const inp = v.input as { readonly config: string | null; readonly identityId: string }
      expect(avatarSpec(inp.config, inp.identityId)).toEqual(v.expected)
      break
    }
    case 'webhook_url': {
      onlyKeys(v, ['url'])
      expect(webhookUrlSecret((v.input as { readonly url: string }).url)).toEqual(v.expected)
      break
    }
    case 'asset_file_name': {
      onlyKeys(v, ['names'])
      expect((v.input as { readonly names: readonly string[] }).names.map((n) => assetNameProblem(n))).toEqual(v.expected)
      break
    }
    case 'asset_file_names': {
      onlyKeys(v, ['names'])
      expect(assetNamesProblem((v.input as { readonly names: readonly string[] }).names)).toEqual(v.expected)
      break
    }
    case 'repo_name': {
      onlyKeys(v, ['name'])
      const { name } = v.input as { readonly name: string }
      expect({ valid: v2.isValidRepoName(name), normalized: v2.normalizeRepoName(name) }).toEqual(
        v.expected,
      )
      break
    }
    case 'role_group_letter': {
      onlyKeys(v, ['owner', 'sender', 'members', 'keyless', 'request', 'exact', 'parents', 'membersOnlyParent'])
      expect(letterPlan(v.input as LetterInput)).toEqual(v.expected)
      break
    }
    case 'role_oracle': {
      onlyKeys(v, ['memberships', 'queries'])
      const inp = v.input as {
        readonly memberships: readonly v2.Membership[]
        readonly queries: readonly { readonly identity: string; readonly at: number }[]
      }
      const oracle = new v2.RoleOracle(inp.memberships)
      const got = inp.queries.map((q) => ({
        roleAt: oracle.roleAt(q.identity, q.at),
        memberAt: oracle.memberAt(q.identity, q.at),
        currentRole: oracle.currentRole(q.identity),
        approverAt: oracle.approverAt(q.identity, q.at),
      }))
      expect(got).toEqual(v.expected)
      break
    }
    case 'long_body': {
      onlyKeys(v, ['stored', 'full', 'room', 'sha256', 'blobHex'])
      const inp = v.input as { readonly stored?: string; readonly full?: string; readonly room?: number; readonly sha256?: string; readonly blobHex?: string }
      if (inp.full !== undefined) {
        const needs = needsLongBodyArtifact(inp.full, inp.room as number)
        expect({ needsArtifact: needs, stored: needs ? longBodyStoredText(inp.full, inp.room as number, inp.sha256 as string) : null }).toEqual(v.expected)
      } else if (inp.blobHex !== undefined) {
        const opened = openPublicLongBody(inp.stored as string, hexToBytes(inp.blobHex))
        expect(opened.ok ? { text: opened.text } : { error: opened.error }).toEqual(v.expected)
      } else {
        expect(parseLongBody(inp.stored as string)).toEqual(v.expected)
      }
      break
    }
    case 'code_owners': {
      onlyKeys(v, ['file', 'paths'])
      const inp = v.input as { readonly file: string; readonly paths: readonly string[] }
      const parsed = v2.parseCodeOwners(inp.file)
      const all = v2.ownersOfPaths(parsed, inp.paths)
      expect({
        owners: Object.fromEntries(inp.paths.map((p) => [p, v2.ownersOf(parsed, p)])),
        all,
        kinds: Object.fromEntries(all.map((t) => [t, v2.ownerKind(t)])),
        errors: parsed.errors,
      }).toEqual(v.expected)
      break
    }
    case 'code_owner_review': {
      onlyKeys(v, ['file', 'unreadable', 'paths', 'reviews', 'memberships', 'headOid', 'dismissed', 'prAuthor', 'policy', 'resolved'], {
        ...NESTED_KEYS,
        policy: [...(NESTED_KEYS['policy'] ?? []), 'requireCodeOwners'],
      })
      const inp = v.input as {
        readonly file: string | null
        readonly unreadable?: boolean
        readonly paths: readonly string[]
        readonly reviews: readonly v2.Review[]
        readonly memberships: readonly v2.Membership[]
        readonly headOid: string
        readonly dismissed?: readonly string[]
        readonly prAuthor: string
        readonly policy: v2.Policy
        readonly resolved?: Readonly<Record<string, string | null>>
      }
      const oracle = new v2.RoleOracle(inp.memberships)
      const approvals = v2.countApprovals(inp.reviews, oracle, inp.headOid, new Set(inp.dismissed ?? []), inp.prAuthor)
      const file: v2.OwnersFile = inp.unreadable === true ? { kind: 'unreadable' } : inp.file === null ? { kind: 'absent' } : { kind: 'parsed', owners: v2.parseCodeOwners(inp.file) }
      expect(v2.codeOwnerReview(file, inp.paths, approvals, oracle, inp.policy, new Map(Object.entries(inp.resolved ?? {})), inp.prAuthor)).toEqual(v.expected)
      break
    }
    case 'bans': {
      onlyKeys(v, ['owner', 'maintainers', 'bans', 'threadAuthor', 'comments', 'reviews', 'hidden'], {
        bans: ['id', 'identity', 'by', 'reason', 'createdAt'],
        comments: ['id', 'author', 'reviewId'],
        reviews: ['id', 'author'],
      })
      const inp = v.input as {
        readonly owner: string
        readonly maintainers?: readonly string[]
        readonly bans: readonly Ban[]
        readonly threadAuthor: string
        readonly comments?: readonly v2.ThreadItem[]
        readonly reviews?: readonly v2.ThreadItem[]
        readonly hidden?: v2.HiddenItems
      }
      const standing = standingBans(inp.bans, { owner: inp.owner, maintainers: inp.maintainers ?? [] })
      expect({
        banned: Object.fromEntries([...standing].map(([who, b]) => [who, b.id])),
        reasons: Object.fromEntries([...standing].map(([who, b]) => [who, banReasonLabel(b.reason)])),
        hidden: applyBans(inp.hidden ?? v2.NOTHING_HIDDEN, standing, inp.threadAuthor, inp.comments ?? [], inp.reviews ?? []),
      }).toEqual(v.expected)
      break
    }
    case 'code_owner_requests': {
      onlyKeys(v, ['tokens', 'resolved', 'memberships', 'author'])
      const inp = v.input as {
        readonly tokens: readonly string[]
        readonly resolved: Readonly<Record<string, string | null>>
        readonly memberships: readonly v2.Membership[]
        readonly author: string
      }
      const got = v2.codeOwnerRequests(inp.tokens, new Map(Object.entries(inp.resolved)), new v2.RoleOracle(inp.memberships), inp.author)
      expect(got).toEqual(v.expected)
      break
    }
    case 'ci_rerun': {
      const eventKeys = ['id', 'repoId', 'targetId', 'targetNumber', 'kind', 'refId', 'oid', 'value', 'valueHidden', 'actor', 'createdAt']
      onlyKeys(v, ['repoId', 'owner', 'memberships', 'events'], { ...NESTED_KEYS, events: eventKeys })
      const inp = v.input as { readonly repoId: string; readonly owner: string; readonly memberships: readonly v2.Membership[]; readonly events: readonly RerunEvent[] }
      const oracle = new v2.RoleOracle(inp.memberships)
      const got = inp.events.map((e) => {
        const request = rerunRequest(inp.repoId, e)
        return { request, counts: request === null ? null : rerunCounts(request, inp.owner, oracle) }
      })
      expect(got).toEqual(v.expected)
      break
    }
    case 'ci_rerun_write': {
      onlyKeys(v, ['repoId', 'cases'], { cases: ['sha', 'check'] })
      const inp = v.input as { readonly repoId: string; readonly cases: readonly { readonly sha: string; readonly check?: string }[] }
      const got = inp.cases.map((c) => {
        try {
          return rerunFields(inp.repoId, c.sha, c.check)
        } catch {
          return { error: true }
        }
      })
      expect(got).toEqual(v.expected)
      break
    }
    case 'embargo_value': {
      onlyKeys(v, ['parse', 'encode'], {})
      const inp = v.input as { readonly parse: readonly string[]; readonly encode: readonly EmbargoValue[] }
      const encoded = inp.encode.map((x) => {
        try {
          return encodeEmbargo(x)
        } catch {
          return null
        }
      })
      expect({ parse: inp.parse.map(parseEmbargo), encode: encoded }).toEqual(v.expected)
      break
    }
    case 'embargo': {
      const eventKeys = ['id', 'repoId', 'targetId', 'targetNumber', 'kind', 'refId', 'value', 'actor', 'createdAt']
      onlyKeys(v, ['repoId', 'owner', 'memberships', 'now', 'targets', 'events'], { ...NESTED_KEYS, events: eventKeys, targets: ['targetId', 'isIssue', 'facts'] })
      const inp = v.input as {
        readonly repoId: string
        readonly owner: string
        readonly memberships: readonly v2.Membership[]
        readonly now: number
        readonly targets: readonly { readonly targetId: string; readonly isIssue: boolean; readonly facts?: EmbargoFacts }[]
        readonly events: readonly EmbargoEvent[]
      }
      const oracle = new v2.RoleOracle(inp.memberships)
      const counted: EmbargoRecord[] = []
      const records = inp.events.map((e) => {
        const record = embargoRecord(inp.repoId, e)
        const counts = record === null ? null : embargoCounts(record, inp.owner, oracle)
        if (record !== null && counts === true) counted.push(record)
        return { record, counts }
      })
      const targets = inp.targets.map((t) => {
        const e = embargoOf(t.targetId, counted)
        return { embargo: e, due: e !== null && embargoDue(e, inp.now), checklist: e === null ? null : embargoChecklist(e, t.isIssue, t.facts ?? {}) }
      })
      expect({ records, targets }).toEqual(v.expected)
      break
    }
    case 'mirror_backlink': {
      onlyKeys(v, ['file', 'repoId'])
      const inp = v.input as { readonly file: string; readonly repoId: string }
      expect(readBacklink(inp.file, inp.repoId)).toEqual(v.expected)
      break
    }
    case 'pin_targets': {
      onlyKeys(v, ['owner', 'roles', 'manifests', 'releases'], {
        manifests: ['id', 'owner', 'sha256', 'kind', 'size', 'uris', 'createdAt', 'readable', 'sensitive', 'unreadable'],
        releases: ['owner', 'tag', 'assets'],
        assets: ['name', 'sha256', 'size', 'uris', 'sealedSha256', 'sealedSizeBytes'],
      })
      expect(planPinTargets(v.input as PinInput)).toEqual(v.expected)
      break
    }
    case 'pack_mirror_uris': {
      onlyKeys(v, ['uris'], {})
      expect(checkMirrorUris((v.input as { readonly uris: readonly string[] }).uris)).toEqual(v.expected)
      break
    }
    case 'pack_mirror_order': {
      onlyKeys(v, ['packHash', 'listed', 'visibility', 'mirrors'], { mirrors: ['id', 'ownerRole', 'createdAt', 'packHash', 'kind', 'uris'] })
      expect({ uris: mirrorReadOrder(v.input as MirrorReadInput) }).toEqual(v.expected)
      break
    }
    case 'mirror_backlink_file': {
      onlyKeys(v, ['repoIds'])
      expect({ file: backlinkFile((v.input as { readonly repoIds: readonly string[] }).repoIds) }).toEqual(v.expected)
      break
    }
    default:
      throw new Error(`unknown v2 vector case: ${v.case}`)
  }
}

/** Run one vector under the rule set its `rules` field names (absent = base). */
function runVector(v: Vector): void {
  if (v.rules === undefined) runCaseBase(v)
  else if (v.rules === 'v2') runCaseV2(v)
  else throw new Error(`unknown vector rule set "${v.rules}" in ${v.name}`)
}

interface V2FoldInput {
  readonly events?: readonly Event[]
  readonly authorEvents?: readonly Event[]
  readonly targetAuthor: string
}

/** A target's state: its transitions, or (a list row) only their proved `delta` sum. */
interface StateInput {
  readonly transitions?: readonly v2.Transition[]
  readonly sum?: number
  readonly mergeOid?: string
  readonly events?: readonly Event[]
}

const TRANSITION_NESTED: Readonly<Record<string, readonly string[]>> = {
  ...NESTED_KEYS,
  transitions: ['id', 'kind', 'actor', 'oid', 'asAuthor', 'createdAt', 'reason', 'dupNumber'],
}

/** The state code and merge oid, from exactly one of `transitions` and `sum` (parity: Rust `state_of`). */
function stateOf(v: Vector, inp: StateInput): [number, string | null] {
  expect(inp.sum !== null, `vector ${v.name}: sum is a number or absent`).toBe(true)
  expect((inp.transitions === undefined) !== (inp.sum === undefined), `vector ${v.name}: exactly one of transitions and sum`).toBe(true)
  if (inp.transitions !== undefined) {
    expect(inp.mergeOid, `vector ${v.name}: mergeOid goes with sum`).toBeUndefined()
    return [v2.stateCode(inp.transitions), v2.mergeTransition(inp.transitions)?.oid ?? null]
  }
  return [inp.sum as number, inp.mergeOid ?? null]
}

/** The maintainer's make-public bundle ops of the `make_public` case (WebCrypto: asynchronous). */
const BUNDLE_OPS: ReadonlySet<string> = new Set(['bundleKey', 'bundleOpen', 'bundleRead', 'bundleEncode'])

/** The private-doc header of a bundle vector (the `doc` of the other private vectors). */
const BUNDLE_DOC_KEYS = ['type', 'vis', 'ownerId', 'epoch', 'number', 'targetId', 'patchId', 'baseRefNameHash', 'sourceRefNameHash', 'id']

interface BundleDocIn {
  readonly type: PrivateDocType
  readonly vis?: 'public' | 'private'
  readonly ownerId: string
  readonly epoch: number
  readonly number?: number
  readonly targetId?: string
  readonly patchId?: string
  readonly baseRefNameHash?: string
  readonly sourceRefNameHash?: string
  readonly id?: string
}

function bundleDoc(d: BundleDocIn): PrivateDoc & { readonly id?: Uint8Array } {
  const opt = (h: string | undefined): Uint8Array | undefined => (h === undefined ? undefined : hexToBytes(h))
  return {
    type: d.type,
    ...(d.vis !== undefined ? { vis: d.vis } : {}),
    ownerId: privateId(d.ownerId),
    epoch: d.epoch,
    ...(d.number !== undefined ? { number: d.number } : {}),
    ...(d.targetId !== undefined ? { targetId: hexToBytes(d.targetId) } : {}),
    ...(d.patchId !== undefined ? { patchId: hexToBytes(d.patchId) } : {}),
    ...(d.baseRefNameHash !== undefined ? { baseRefNameHash: opt(d.baseRefNameHash) } : {}),
    ...(d.sourceRefNameHash !== undefined ? { sourceRefNameHash: opt(d.sourceRefNameHash) } : {}),
    ...(d.id !== undefined ? { id: hexToBytes(d.id) } : {}),
  }
}

function openedJson(r: OpenResult): unknown {
  if (r.status === 'readable') return { status: 'readable', fields: r.fields }
  return r.status === 'unreadable' ? { status: 'unreadable', reason: r.reason } : { status: 'malformed' }
}

/** The `make_public__bundle_*` ops (DESIGN §4.6, a maintainer's bundle; forge-core `run_make_public_bundle`). */
async function runBundleVector(v: Vector): Promise<void> {
  const op = (v.input as { readonly op: string }).op
  const docShape = { doc: BUNDLE_DOC_KEYS }
  if (op === 'bundleKey') {
    onlyKeys(v, ['op', 'repoId', 'doc', 'enc', 'epochKey', 'epoch', 'ownerKeys', 'reader'], { ...docShape, ownerKeys: ['id', 'purpose', 'keyType', 'data'], reader: ['identityId', 'keys'] })
    const inp = v.input as {
      readonly repoId: string
      readonly doc: BundleDocIn
      readonly enc: string
      readonly epochKey?: string
      readonly epoch?: number
      readonly ownerKeys?: readonly { readonly id: number; readonly purpose: number; readonly keyType: number; readonly data: string }[]
      readonly reader?: { readonly identityId: string; readonly keys: readonly string[] }
    }
    const repoId = hexToBytes(inp.repoId)
    const doc = bundleDoc(inp.doc)
    const enc = hexToBytes(inp.enc)
    let got: Uint8Array | null
    if (inp.epochKey !== undefined && inp.epoch !== undefined) {
      got = await membersObjKey(await EpochKeys.import(repoId, inp.epoch, hexToBytes(inp.epochKey)), doc, enc)
    } else {
      expect(inp.reader, `vector ${v.name}: a letter vector names its reader`).toBeDefined()
      const reader = inp.reader as NonNullable<typeof inp.reader>
      got = await letterObjKey(
        repoId,
        { ...doc, enc },
        (inp.ownerKeys ?? []).map((k) => ({ id: k.id, purpose: k.purpose, keyType: k.keyType, data: hexToBytes(k.data) })),
        { identityId: hexToBytes(reader.identityId), secrets: reader.keys.map((k) => hexToBytes(k)) },
      )
    }
    expect({ kObj: got === null ? null : bytesToHex(got) }).toEqual(v.expected)
  } else if (op === 'bundleOpen') {
    onlyKeys(v, ['op', 'repoId', 'doc', 'enc', 'key'], docShape)
    const inp = v.input as { readonly repoId: string; readonly doc: BundleDocIn; readonly enc: string; readonly key: string }
    const [repoId, enc, key] = [hexToBytes(inp.repoId), hexToBytes(inp.enc), hexToBytes(inp.key)]
    const doc = bundleDoc(inp.doc)
    const got = enc[0] === 0x04 ? await openLetterWithKey(repoId, doc, enc, key) : await openMembersWithKey(repoId, doc, enc, key)
    expect(openedJson(got)).toEqual(v.expected)
  } else if (op === 'bundleRead') {
    onlyKeys(v, ['op', 'repoId', 'visibility', 'maintainers', 'bundles', 'docs'], { bundles: ['owner', 'bytes'], docs: ['doc', 'enc', 'revision'] })
    const inp = v.input as {
      readonly repoId: string
      readonly visibility: v2.Visibility
      readonly maintainers: readonly string[]
      readonly bundles: readonly { readonly owner: string; readonly bytes: string }[]
      readonly docs: readonly { readonly doc: BundleDocIn; readonly enc: string; readonly revision: number }[]
    }
    const repoId = hexToBytes(inp.repoId)
    const entries = docEntries(
      inp.visibility === 'public',
      inp.maintainers.map((m) => hexToBytes(m)),
      inp.bundles.map((b) => ({ owner: hexToBytes(b.owner), bytes: hexToBytes(b.bytes) })),
    )
    const reads: unknown[] = []
    const alerts: unknown[] = []
    for (const d of inp.docs) {
      for (const k of Object.keys(d.doc)) expect(BUNDLE_DOC_KEYS, `vector ${v.name}: unknown doc key`).toContain(k)
      const doc = bundleDoc(d.doc)
      const id = doc.id as Uint8Array
      const { read, alerts: found } = await readRevision(repoId, doc, d.revision, hexToBytes(d.enc), entries.ofDoc(doc.type, id))
      const idHex = bytesToHex(id)
      alerts.push(...found.map((m) => ({ id: idHex, revision: m.revision, by: bytesToHex(m.by) })))
      if (read.state === 'public') reads.push({ id: idHex, revision: d.revision, state: 'public', by: bytesToHex(read.by), fields: read.fields })
      else if (read.state === 'editedAfter') reads.push({ id: idHex, revision: d.revision, state: 'editedAfter', by: bytesToHex(read.by), publishedRevision: read.publishedRevision })
      else reads.push({ id: idHex, revision: d.revision, state: 'none' })
    }
    expect({ reads, alerts }).toEqual(v.expected)
  } else {
    expect(op).toBe('bundleEncode')
    onlyKeys(v, ['op', 'entries'], { entries: ['kind', 'target', 'revision', 'key'] })
    const inp = v.input as { readonly entries: readonly { readonly kind: number; readonly target: string; readonly revision: number; readonly key: string }[] }
    const bytes = encodeDocBundle(inp.entries.map((e) => ({ kind: e.kind, target: hexToBytes(e.target), revision: e.revision, key: hexToBytes(e.key) })))
    expect({ bytes: bytesToHex(bytes) }).toEqual(v.expected)
  }
}

/** The signature cases (`./signature`): asynchronous, since OpenPGP.js is. */
const SIGNATURE_CASES: ReadonlySet<string> = new Set(['pubkey_entry', 'commit_signature', 'tag_signature'])

async function runSignatureVector(v: Vector): Promise<void> {
  if (v.case === 'pubkey_entry') {
    onlyKeys(v, ['entry'])
    expect(await readPubkeyEntry((v.input as { readonly entry: string }).entry)).toEqual(v.expected)
    return
  }
  if (v.case === 'tag_signature') {
    onlyKeys(v, ['tag', 'signers'], {})
    const inp = v.input as { readonly tag: string; readonly signers: readonly Signer[] }
    expect(await verifyTagSignature(new TextEncoder().encode(inp.tag), inp.signers)).toEqual(v.expected)
    return
  }
  onlyKeys(v, ['commit', 'signers'], {})
  const inp = v.input as { readonly commit: string; readonly signers: readonly Signer[] }
  expect(await verifyCommitSignature(new TextEncoder().encode(inp.commit), inp.signers)).toEqual(v.expected)
}

/** The key handoff cases (`../auth/key-handoff`): asynchronous, since WebCrypto is. */
const HANDOFF_CASES: ReadonlySet<string> = new Set(['key_handoff', 'key_handoff_open', 'copy'])

interface KeyHandoffInput {
  readonly network: string
  readonly browserSecret: string
  readonly ephemeralSecret?: string
  readonly nonce?: string
  readonly plaintext?: string
  readonly reply?: string
}

async function runHandoffVector(v: Vector): Promise<void> {
  if (v.case === 'copy') {
    onlyKeys(v, ['id'])
    const texts: Readonly<Record<string, string>> = { recoveryPhraseWarning: RECOVERY_PHRASE_WARNING }
    const text = texts[(v.input as { readonly id: string }).id]
    expect(text, `vector ${v.name}: unknown copy`).toBeDefined()
    expect({ text }).toEqual(v.expected)
    return
  }
  const inp = v.input as KeyHandoffInput
  const opened = async (reply: string): Promise<unknown> => {
    try {
      return { plaintext: new TextDecoder().decode(await openHandoffReply(reply, inp.network, hexToBytes(inp.browserSecret))) }
    } catch (e) {
      if (e instanceof HandoffError) return { error: e.kind }
      throw e
    }
  }
  if (v.case === 'key_handoff_open') {
    onlyKeys(v, ['network', 'browserSecret', 'reply'])
    expect(await opened(inp.reply as string)).toEqual(v.expected)
    return
  }
  // Sealing is dg's half (Rust checks the reply byte for byte); this side checks the request it
  // would show and that the reply opens to exactly the plaintext sealed.
  onlyKeys(v, ['network', 'browserSecret', 'ephemeralSecret', 'nonce', 'plaintext'])
  const expected = v.expected as { readonly request: string; readonly reply: string }
  expect(handoffRequest(inp.network, hexToBytes(inp.browserSecret)).text).toBe(expected.request)
  expect(await opened(expected.reply)).toEqual({ plaintext: inp.plaintext })
}

describe('FORGE_RULES conformance vectors', () => {
  const vectors = loadVectors()
  const base = vectors.filter((v) => v.rules === undefined)
  // `private_*` cases (private-repos.md §11) and the mixed-visibility envelope cases
  // (`mixed_doc_*`, `named_envelope*`, `named_artifact*`) and a repository made public's readers
  // (`converted_repo_*`) run in `lib/private/conformance.test.ts`;
  // the environment snapshots (`env_snapshot*`) in `lib/env/conformance.test.ts`; the key letters
  // (`key_letter`) in `lib/private/key-letter.conformance.test.ts`; bot access notices and requests
  // to bots (`access_notice`) in `lib/private/access-notice.conformance.test.ts`; the narrower branches
  // (`branch_key`) in `lib/private/branch-key.conformance.test.ts`; a bot's members-only posts
  // (`bot_post`) in `lib/private/bot-post.conformance.test.ts`; bot push grants (`bot_push`) in
  // `./push-grant.conformance.test.ts`; a private repository's sealed boards and cards
  // (`sealed_board`, boards.md §3.3) in `lib/private/board.conformance.test.ts`.
  // The members-only branch and PR cases (private-repos.md §19): `oid_blind`, `sealed_ref` and
  // `sealed_patch` run in `lib/private/members-git.conformance.test.ts`; `members_pack_plan` and
  // `publish_guard` pin the git remote helper's push planning and publish guard, which only the
  // Rust helper implements (forge-core `members_git`), so no web harness runs them. Check runs on
  // members-only branches (`members_check`, §19.9) run in `lib/private/members-check.conformance.test.ts`,
  // and the members-only browse index (`members_index`, kind 65) in `lib/browse/members-index.conformance.test.ts`.
  const MEMBERS_GIT_CASES = ['oid_blind', 'sealed_ref', 'sealed_patch', 'members_pack_plan', 'publish_guard']
  const isMembersGit = (v: Vector) => MEMBERS_GIT_CASES.includes(v.case) || v.case === 'members_check' || v.case === 'members_index'
  const isPrivate = (v: Vector) =>
    isMembersGit(v) ||
    ['private_', 'mixed_doc_', 'named_envelope', 'named_artifact', 'converted_repo_', 'seal_off_marker', 'env_snapshot', 'key_letter', 'access_notice', 'branch_key', 'bot_post', 'bot_push', 'sealed_board'].some((p) => v.case.startsWith(p))
  // boards (`board_*`, boards.md) run in `./boards.conformance.test.ts`
  const isBoard = (v: Vector) => v.case.startsWith('board_')
  const v2Vectors = vectors.filter((v) => v.rules === 'v2' && !isPrivate(v) && !isBoard(v))
  const privateVectors = vectors.filter(isPrivate)

  it('loads the full vector corpus', () => {
    expect(base.length).toBeGreaterThanOrEqual(45)
    expect(v2Vectors.length).toBeGreaterThanOrEqual(110)
    expect(privateVectors.length).toBeGreaterThanOrEqual(138)
    expect(vectors.filter((v) => v.case === 'branch_key').length).toBeGreaterThanOrEqual(59)
    expect(base.length + v2Vectors.length + privateVectors.length + vectors.filter(isBoard).length).toBe(vectors.length)
    // every members-git case is present (forge-core `members_git::conformance` runs all five)
    for (const c of MEMBERS_GIT_CASES) expect(vectors.filter((v) => v.case === c).length, c).toBeGreaterThanOrEqual(5)
    expect(vectors.filter(isMembersGit).length).toBeGreaterThanOrEqual(98)
    // the members-only content cases (private-repos.md §17) run byte for byte with forge-core
    const mixed = ['content_well_formed', 'git_plane_well_formed', 'approval_count', 'mixed_edit', 'mixed_anchor']
    expect(v2Vectors.filter((v) => mixed.includes(v.case)).length).toBeGreaterThanOrEqual(30)
  })

  it('knows every vector rule set', () => {
    const unknown = vectors.filter((v) => v.rules !== undefined && v.rules !== 'v2')
    expect(unknown.map((v) => `${v.name} (rules: ${v.rules})`)).toEqual([])
  })

  it('rejects a vector with an unknown rule set', () => {
    expect(() => runVector({ name: 'x', description: '', case: 'resolve_ref', rules: 'v1', input: {}, expected: null })).toThrow(
      /unknown vector rule set/,
    )
  })

  for (const v of base) {
    it(`base ${v.case} :: ${v.name}`, () => {
      runVector(v)
    })
  }
  for (const v of v2Vectors) {
    it(`v2 ${v.case} :: ${v.name}`, async () => {
      if (SIGNATURE_CASES.has(v.case)) await runSignatureVector(v)
      else if (HANDOFF_CASES.has(v.case)) await runHandoffVector(v)
      else if (v.case === 'make_public' && BUNDLE_OPS.has((v.input as { readonly op: string }).op)) await runBundleVector(v)
      else runVector(v)
    })
  }
})
