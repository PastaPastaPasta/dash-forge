/**
 * Write cost estimates — calibrated against measured forge-v2 costs on testnet.
 *
 * The SDK has no fee estimator for a document transition, so the preview is a model:
 *
 *   (base of the type + first-write surcharges + 27,500 credits per text byte)
 *   × {@link HEADROOM}
 *
 * - The base approximates a document's cost when every index subtree it writes into
 *   already exists (a repo's tenth issue); the complete preview includes headroom.
 * - A **first write** also creates subtrees: a repo's first issue creates the repo's issue
 *   subtrees, an author's first issue their `$ownerId` subtree, a thread's first comment its
 *   `targetId` subtree. Each adds storage. {@link FirstWrite} names which ones a write may
 *   create; the UI reads that cheaply where it can (`lib/repo/first-write.ts`) and otherwise
 *   leaves it unknown, which reserves every possible subtree (overlapping watch trees count
 *   once). A preview is an upper bound either way.
 * - {@link HEADROOM} covers the few percent the same write varies by as the trees grow.
 *
 * ECON-05 calibration: dash-testnet-51, Platform 5.0.0-rc.4, SDK rc.3, 2026-10-17.
 * Stable proved balance deltas are in dash-forge-qa/evidence/testnet-rehearsal/econ/.
 * Updated bases cover the measured later writes; first-write surcharges cover new subtrees.
 *
 * Historical measurements on moutai, protocol 14, 2026-09-27 (balance deltas, credits):
 *   issue 10 B title: steady 59.0M / 59.1M; + 1,000 B body 86.9M; + 4,000 B 169.1M;
 *     author's first in the repo 69.0M; author's first anywhere (and first forge-collab
 *     write) 90.5M; repo's first 83.2M; repo's and author's first 101.5M.
 *   comment 10 B: steady 52.2M; 1,000 B 81.9M; 4,000 B 163.1M; thread's first 62.4M / 63.7M;
 *     author's first 61.8M; both 74.4M.
 *   event: steady 43.2M; thread's first 51.3M; thread's and repo feed's first 59.3M.
 *   authorEvent: steady 41.5M; thread's first 49.6M; both 57.4M.
 *   star: 27.4M; repo's first 37.7M. Unstar refunds 22.0M (32.3M for the repo's last star).
 * Measured on moutai, protocol 14 (drive / evo-sdk 4.2.0-beta.5), 2026-09-28, the C-1 shapes
 * (platform-parity-spec §4.4):
 *   star with its ranked axis: steady 17.7M (the starrer's other stars exist), the starrer's
 *     first in the repo's value tree 27.0M, the repo's first 36.0M. Unstar refunds 12.3M
 *     (23.3M for the repo's last star).
 *   starBeat (trending): steady 14.4M–15.3M; the identity's first 20.7M–21.7M. Never refunded.
 *   watch: the star's shape without the ranked axis (17.4M steady, repo's first 27.6M).
 *   follow: 28.3M; author's first 38.4M; author's first and first forge-collab write 50.2M.
 *     Unfollow refunds 23.5M (34.1M for the last).
 *   repo + maintainer + config: 132.7M; the owner's first repo (first forge-core write) 159.7M.
 *     After the fresh forge-core of the beta.6 reset (repo documentsCountable, ranked forkOf:
 *     every repo also writes the null forkOf entry and the type-wide count), measured on moutai
 *     drive 4.2.0-beta.6, 2026-09-28, with dg: 136.9M, the owner's first 166.3M; the
 *     +4.2M is repo's, within the estimate's headroom.
 *   writer / maintainer grant: 38.9M–39.7M; the member's first 46.8M.
 *   patch (10 B title): 72.3M; new source branch 82.1M; repo's first 116.2M; author's first
 *     patch anywhere as well 125.8M. review: 35.9M; the PR's first 40.2M / 41.9M.
 *   release (6 B tag): 53.3M; repo's first 64.0M; + 200 B notes 58.4M.
 *   limited key: registering 44.1M–47.1M; renewing (register + disable the old one) 27.3M.
 * Measured on bonsia (drive 4.2.0-beta.7, QA wave 3, 2026-09-30; spend-ledger balance deltas,
 * QW3-037), where several types cost more or less than on moutai:
 *   repo (fork, 62 B description) 91.4M; a first repo 81.5M–88.5M. config: a repo's first 35.5M,
 *     a later one (Settings) 27.4M–28.1M. topic 61.7M–62.6M; the repo's first 72.9M.
 *   refUpdate: an existing ref 58.7M–59.0M; a new ref name 66.0M–66.4M; the repo's first 89.4M.
 *   packManifest: 85.5M–87.4M; the repo's first 134.3M. webhook: 77.2M; the repo's first 102.1M.
 *   transition: 47.3M–56.5M; a thread's first 63M; with the repo's first of its kind 74.2M.
 *   label 33.8M–35.1M; the repo's first 41.8M. review 49.6M–49.9M; a PR's first 69.7M–78.0M.
 *   follow 37.0M (an identity's first follow of someone). A replace: the repo's description and
 *     topics 5.8M, a comment's body 7.8M.
 *
 * Platform accepts a write only when the key budget and the balance cover what Drive
 * estimates it may take, which is more than it charges: see {@link Admission}. The pre-sign
 * check (`lib/view/funds.ts`) compares against that, not the preview.
 *
 * The post-write actual (the balance change) is recorded next to each estimate in the spend
 * ledger, so drift shows up there (`ux-dx-spec.md` §4 rule 2).
 *
 * What a preview shows is not that bound: {@link CostPreview.expected} prices the same model with
 * every first-write fact not read yet taken as steady (except {@link LIKELY_FIRST}), which is what
 * the write is usually charged. The bound (`credits`) and what Platform must have available
 * (`admit`) are unchanged: every check, cap and ledger entry reads those.
 */

import { isRoleGated } from '../rules/roles'

/** 1 DASH = 1e11 credits (parity with forge-core `credits_to_dash`). */
export const CREDITS_PER_DASH = 100_000_000_000

/** Measured marginal cost of one byte of document text (storage + the processing it adds). */
export const CREDITS_PER_TEXT_BYTE = 27_500

/** Estimates are scaled by this: the same write varies by a few percent as the trees grow. */
export const HEADROOM = 1.06

/**
 * The base allowance for each type with no text in steady state (every index subtree
 * already exists), in credits; the complete preview includes headroom. Types never measured fall back to {@link DEFAULT_BASE_CREDITS}.
 */
export const BASE_CREDITS: Readonly<Record<string, number>> = {
  // forge-core (ECON-05 testnet calibration; historical provenance in the header)
  repo: 66_000_000,
  maintainer: 42_000_000,
  writer: 43_000_000,
  config: 31_000_000,
  // ECON-05: releases 61.68–62M later, 73.26M first (short tag and notes).
  release: 64_000_000,
  label: 36_000_000,
  // An update of an existing ref (its name's subtree exists); its byte fields (the oids) are in.
  refUpdate: 61_000_000,
  protectedRefUpdate: 60_000_000,
  // Its byte fields (the pack hash) are in; its URIs are text. A chunk's fixed cost is
  // `CHUNK_FEES.flat`; `estimateChunkCredits` prices its bytes too.
  packManifest: 86_000_000,
  // ECON-05: mirrors 47.54–47.86M later, 63.53M repo-first (URI bytes add more).
  packMirror: 50_000_000,
  chunk: 140_000_000,
  // forge-collab
  issue: 71_000_000,
  patch: 85_000_000,
  comment: 52_000_000,
  // ECON-05: label events up to 51.77M; pin/unpin up to 56.84M.
  event: 59_000_000,
  authorEvent: 45_000_000,
  // Bonsia (QA wave 3): 47.3M–56.5M in a thread that has one; a thread's first, and the repo's
  // first of its kind, add their subtrees (74.1M for both, QA wave 2).
  transition: 53_500_000,
  // Bonsia (QA wave 3): 49.6M–49.9M; a PR's first review 69.7M–78.0M (35.9M on moutai).
  review: 47_500_000,
  policy: 34_000_000,
  // UPDATE-1: a maintainer's ban, with its maintainer reference (47.97M measured on sakura, 2026-10-05).
  ban: 48_000_000,
  // ECON-05: populated-repo stars 23.95–24.59M; a repo's first 57.11–58.53M.
  star: 26_000_000,
  // 28.3M on moutai; 37.0M on bonsia (QA wave 3) for a follow whose subtrees are not all known.
  follow: 31_000_000,
  starBeat: 15_300_000,
  // ECON-05: populated watches up to 37.91M; first repo/author watches up to 48.11M.
  // The 1.06 headroom covers the populated base; first-write trees are priced below.
  watch: 36_000_000,
  milestone: 45_000_000,
  checkRun: 76_000_000,
  // ECON-05: consent 31.14–31.22M later, 42.84M including the first-contract nonce.
  consent: 33_000_000,
  // ECON-05: bot push grants 28.27–28.42M later; the repository's first 44.10M.
  pushGrant: 30_000_000,
  // Bonsia (QA wave 3): a topic 61.7M–62.6M with its name; a webhook 77.2M, its secret and ids
  // being byte fields (`webhookCost` sizes them as text would not).
  topic: 63_000_000,
  webhook: 76_000_000,
  // ECON-05: short profile create 31.62M as the member's first forge-meta write.
  // Its contract nonce is priced separately by CONTRACT_FIRST_CREDITS.
  profile: 24_000_000,
  // UPDATE-2 (the passkey vault), measured on testnet (2026-10-26, passkey-vault.live.test.ts): a
  // later entry 33.11M, an identity's first 42.9M–51.5M. Its byte fields are in the base (not text).
  vaultEntry: 34_000_000,
  // UPDATE-3 (boards, `docs/design/boards.md` §3, §7), measured on testnet (2026-10-27,
  // boards.live.test.ts, three runs on the scratch set and one on the live set): a repository's later board
  // 53.7M-54.7M with a 740-byte name and Kanban definition (its text priced per byte, so 34.3M
  // fixed); a card for an item another member has a card for 42.8M-43.2M (column only, no text).
  board: 34_000_000,
  card: 43_000_000,
}

/**
 * Whether a create of `documentType` stores an RC2 member-roles integer the measured costs above
 * predate: the claimed role `r` on a role-gated type, or a `writer` document's `role` (one stored
 * byte each, about one text byte's credits: `RECUT-OR-NEVER.md` §6). Priced on every network: an
 * upper bound either way.
 */
function storesRoleByte(documentType: string): boolean {
  return isRoleGated(documentType) || documentType === 'writer'
}

/** Which index subtrees a create may be the first to write. Unknown fields count as first. */
export interface FirstWrite {
  /**
   * The identity's first write to this contract: Drive then also stores its identity-contract
   * nonce ({@link CONTRACT_FIRST_CREDITS}).
   */
  readonly contract?: boolean
  /** The thread's first of this type (a comment, event or review on one issue or PR). */
  readonly target?: boolean
  /** The repo's first of this type (issue, PR, event feed, star, release). */
  readonly repo?: boolean
  /** The author's first of this type in this repo (the author index's repo level). */
  readonly authorInRepo?: boolean
  /** The author's (or owner's) first of this type anywhere. */
  readonly author?: boolean
  /** The member's first membership of this role anywhere (`byMember`). */
  readonly member?: boolean
  /** The PR's source branch has no PR yet (`sourceRef`). */
  readonly sourceRef?: boolean
}

type Surcharge = Readonly<Partial<Record<keyof FirstWrite, number>>>

/** What each first subtree adds, by type (credits; measured, see the header). */
export const FIRST_WRITE_CREDITS: Readonly<Record<string, Surcharge>> = {
  issue: { repo: 14_500_000, authorInRepo: 10_500_000, author: 9_500_000 },
  // ECON-05: an existing author's first reply paid 70.53M (later replies 60.83–60.99M).
  // Reply composers keep target=true to cover the root's additional reply subtree.
  comment: { target: 18_000_000, author: 10_600_000 },
  event: { target: 8_300_000, repo: 8_000_000 },
  authorEvent: { target: 8_100_000, repo: 7_800_000 },
  // ECON-05: fused stars 24.59M populated, 58.53M repo-first, 66.15M author-first.
  star: { repo: 33_000_000, author: 9_400_000 },
  starBeat: { author: 6_400_000 },
  // ECON-05: repo-first and author-first each add ~10.4M. They do not stack in the
  // measured watches: firstWriteCredits takes the larger of these two allowances.
  watch: { repo: 10_400_000, author: 10_400_000 },
  pushGrant: { repo: 16_000_000 },
  // `target`: the first follow of an identity builds its byTarget value tree, ranked since C-1
  // (ECON-05: ~18.4M beyond a populated target's 19.11M).
  follow: { author: 10_200_000, target: 18_500_000 },
  repo: { author: 9_000_000 },
  maintainer: { member: 7_400_000 },
  writer: { member: 7_400_000 },
  patch: { repo: 45_000_000, author: 9_600_000, sourceRef: 9_800_000 },
  // A PR's first review builds both of its `patchId` subtrees (bonsia, QA wave 3).
  review: { target: 20_000_000 },
  release: { repo: 10_700_000 },
  // `target`: the thread's first transition (`perTarget`); `repo`: the repo's first of its kind.
  transition: { target: 11_000_000, repo: 11_000_000 },
  label: { repo: 8_000_000 },
  config: { repo: 8_600_000 },
  // ECON-05: queued checkRun 121.71M first (including its contract nonce), 71.98M later.
  checkRun: { repo: 36_000_000 },
  topic: { repo: 10_000_000 },
  webhook: { repo: 20_000_000 },
  // `target`: the first update of this ref name (its `refState` subtree); `repo`: the repo's first
  // ref update (its `reflog` and pusher subtrees too).
  refUpdate: { target: 7_000_000, repo: 23_000_000 },
  protectedRefUpdate: { target: 7_000_000, repo: 23_000_000 },
  packManifest: { repo: 47_000_000 },
  packMirror: { repo: 16_000_000 },
  // The owner's first entry builds its `byCredential` subtree: 51.5M first vs 33.1M on testnet.
  vaultEntry: { author: 18_000_000 },
  // UPDATE-3, measured on testnet (2026-10-27): `repo` the home repo's first board (its `byKey`
  // repo level: 62.8M-63.8M, 9.1M-9.5M over a later one) or a board's first card (`recent`:
  // 88.3M-89.1M, 17.8M-18.3M over an item's first); `target` an item's first card (`onItem`'s item
  // level: 70.5M-70.9M, 27.7M over a card for an item that has one).
  board: { repo: 10_000_000 },
  card: { repo: 18_500_000, target: 28_500_000 },
}

/**
 * An identity's first write to a contract also stores its identity-contract nonce. The nonce is
 * per contract, so on a four-contract set (D44) the first write of a type forge-meta holds
 * (`lib/layout.ts` `META_TYPES`) pays it even when the signer has written the type's old home:
 * a caller that knows the signer wrote a contract says so only for that contract
 * (`lib/repo/first-write.ts` `contractFirst`, `contractKindOfType`).
 */
export const CONTRACT_FIRST_CREDITS = 12_000_000

/**
 * Whether every first-write answer is known. A field left out (not read yet: `useFirstWrite`
 * answers `{}` until its reads land; or a read that failed, which `lib/repo/first-write.ts` leaves
 * out) counts its surcharge, so the preview is still the upper bound.
 */
export function firstWriteRead(first: FirstWrite): boolean {
  return (Object.keys(STEADY) as (keyof FirstWrite)[]).every((k) => first[k] !== undefined)
}

/**
 * The first-write facts a write usually has when they were not read, for the shown estimate: a new
 * PR comes from a branch with no PR yet, and most reviews are a PR's first. Every other fact not
 * read is shown as steady.
 */
export const LIKELY_FIRST: Readonly<Record<string, FirstWrite>> = {
  patch: { sourceRef: true },
  review: { target: true },
}

/** `first` with each fact not read taken as the usual one ({@link LIKELY_FIRST}, else steady). */
export function likelyFirst(documentType: string, first: FirstWrite = {}): FirstWrite {
  const out: Record<string, boolean | undefined> = { ...STEADY, ...LIKELY_FIRST[documentType] }
  for (const [k, v] of Object.entries(first)) if (v !== undefined) out[k] = v
  return out as FirstWrite
}

/** Nothing is a first write: every subtree exists. */
export const STEADY: FirstWrite = {
  contract: false,
  target: false,
  repo: false,
  authorInRepo: false,
  author: false,
  member: false,
  sourceRef: false,
}

/**
 * A write into a repo that already holds documents of its type and, for a ref update, a ref of
 * that name (a merge's pack and base-branch update): no repo or ref subtree to build. Whether the
 * signer has written to the contract stays unknown.
 */
export const EXISTING: FirstWrite = { repo: false, target: false }

const DEFAULT_BASE_CREDITS = 50_000_000
/** A delete of a type never measured: a conservative refund estimate. */
const DEFAULT_DELETE_CREDITS = -20_000_000

/**
 * Approximate credits returned if a document is deleted soon after creation (negative = refund).
 * Values use conservative immediate measurements, not upper or lower bounds. Older documents
 * return less, possibly zero: Platform spreads the storage deposit over 2,000 epochs
 * (rs-dpp `FEE_DISTRIBUTION_TABLE`), about 50 years on mainnet or 83 days on testnet.
 * Copy therefore says "refunds about X if deleted soon; less as it ages".
 *
 * ECON-05 testnet fused stars and watches refunded 33.21–33.36M immediately, including
 * the last star. Use about 32M for all three cases; older C-1 refund amounts no longer
 * describe the current schema.
 */
export const LAST_STAR_DELETE_CREDITS = -32_000_000

export const DELETE_CREDITS: Readonly<Record<string, number>> = {
  // ECON-05: eight immediate unstar/unwatch refunds were 33.21–33.36M.
  star: -32_000_000,
  watch: -32_000_000,
  // ECON-05: milestone deletes refunded 13.75–13.88M.
  milestone: -13_000_000,
  // ECON-05: unfollows refunded 11.81M with another follower, 22.75M for the last.
  follow: -11_000_000,
  // ECON-05: removing a non-owner maintainer refunded 20.03M.
  maintainer: -19_000_000,
  // ECON-05: removing a writer refunded 19.53M with other memberships remaining.
  writer: -19_000_000,
  // ECON-05: populated-repo label deletes refunded 13.85–13.89M.
  label: -13_000_000,
  // ECON-05: immediate comment deletes refunded 39.46–40.18M.
  comment: -38_000_000,
  review: -20_000_000,
  // Deleting a webhook revision (its URL and sealed secret) refunded 81.8M on bonsia (QA wave 2,
  // collab); it was promised the 20M default.
  // ECON-05: short webhook removals refunded 67.01–67.04M on testnet.
  webhook: -65_000_000,
  // ECON-05: a short profile delete refunded 17.25M.
  profile: -16_000_000,
  // UPDATE-2: entry deletes refunded 26.7M and 37.0M on testnet (the last one more); the low end.
  vaultEntry: -26_000_000,
}

/**
 * An `IdentityKeyLimitsUpdate` (top up a key's budget / expiry), signed by the master key and
 * paid from the identity balance. Measured on moutai (2026-09-26): 2,267,600 credits.
 */
export const KEY_LIMITS_UPDATE_CREDITS = 2_300_000

/**
 * Disabling a key (Settings → "Revoke on chain"): one master-key `IdentityUpdate` that only
 * disables. Measured on bonsia (QA wave 3): 1.7M–2.3M credits; the preview is the upper bound.
 */
export const KEY_DISABLE_CREDITS = 2_300_000

/**
 * An `IdentityUpdate` that adds this browser's limited key (a renewal also disables the old one
 * in the same update), signed by the master key and paid from the identity balance. Platform
 * meters it (storage + processing, no flat fee; the key's budget is a cap, not escrow), so the
 * cost depends on what the identity already holds. Measured on moutai (2026-09-27):
 * - the identity's first budgeted, contract-bound key added by an update: 44.1M (a minted
 *   identity) and 47.1M (QA B-COST sign-in);
 * - a later one, or a renewal (register + disable the old key): 27.2M-27.4M (the mobile QA
 *   pass, three registrations; a renewal here, 27.3M); on bonsia (beta.7, QA wave 2) a sign-in's
 *   key 26.8M-27.8M.
 * The preview is the upper bound for each case; the ledger records the measured actual.
 * (Disabling alone, a revoke, is {@link KEY_DISABLE_CREDITS}.)
 */
export const KEY_REGISTER_CREDITS = 48_000_000
/** Adding a key when the identity already holds a budgeted one, e.g. a renewal (see above). */
export const KEY_RENEW_CREDITS = 28_000_000
/**
 * The least adding this browser's key was measured to cost (bonsia, a sign-in's key: 26.8M): the
 * low end of a key registration's range in Settings → Spend (QW-043).
 */
export const KEY_ADD_FLOOR_CREDITS = 26_500_000

/**
 * Registering a DPNS username that is not contested (#452): a `preorder` and a `domain` document
 * on the DPNS contract, paid from the identity balance (the identity's own unbound key signs, not
 * this browser's budgeted one). Measured: 71,000,000 credits for a 9-character name on bonsia
 * (QW2-080) and 72.6M (0.000726 DASH) for `qa5c-newbie-7x9` on sakura (qa5 evidence c/notes.md).
 * A 63-character label stores about 110 more bytes (the label and its normalized form, each
 * indexed), a few million credits more: the preview's bound is `dg auth name register`'s
 * (`crates/dg/src/auth/mod.rs` `DPNS_ESTIMATE_CREDITS`), the low end the measured charge.
 */
export const NAME_REGISTER_CREDITS = 100_000_000
/** The least a username registration was measured to cost (see {@link NAME_REGISTER_CREDITS}). */
export const NAME_REGISTER_FLOOR_CREDITS = 71_000_000
/**
 * What a contested username pays into its masternode vote from protocol version 14: 0.1 DASH
 * (platform v5.0.0-beta.3 `rs-platform-version/src/version/fee/vote_resolution_fund_fees/v2.rs`),
 * doubling once a contest holds 250 contenders. Quoted only to explain why the web does not
 * enter contests; nothing here pays it.
 */
export const NAME_CONTEST_FUND_CREDITS = 10_000_000_000

/**
 * What copy quotes for "an issue" (L-73): the preview a newcomer's first issue gets — a short
 * title and a paragraph, with every first-write surcharge, as the New issue form shows before
 * it is signed (so the sign-in sheet and the form never disagree). A steady-state issue by an
 * author who has written before costs about half this. Derived, not measured separately:
 * {@link previewCreate} is the one model.
 */
export function typicalIssueCredits(): number {
  return previewCreate('issue', { title: 'A typical issue title', body: 'x'.repeat(300) }).credits
}

/**
 * What Drive requires to be available before it accepts a write (`validate_fees_of_event`
 * v1, rs-drive-abci 4.2.0-beta.4), which is more than the write then costs:
 * - `budget`: what the signing key's remaining budget must cover (the estimated storage fee);
 * - `balance`: what the identity's balance must cover (the whole estimated fee).
 * A write short of either is refused before it runs, and nothing is charged.
 */
export interface Admission {
  readonly measured?: true
  readonly budget: number
  readonly balance: number
}

/**
 * Drive's requirement per type with no text, read from its refusals on moutai (2026-09-27):
 * `IdentityPublicKeyBudgetExceededError` and `IdentityInsufficientBalanceError` name it. Text
 * adds {@link ADMISSION_PER_TEXT_BYTE} to both (27.2k / 27.8k measured).
 */
export const ADMISSION_CREDITS: Readonly<Record<string, Admission>> = {
  issue: { budget: 99_600_000, balance: 136_900_000 },
  comment: { budget: 79_400_000, balance: 193_400_000 },
  event: { budget: 68_600_000, balance: 132_600_000 },
  authorEvent: { budget: 68_500_000, balance: 93_400_000 },
  star: { budget: 47_800_000, balance: 66_500_000 },
  follow: { budget: 48_700_000, balance: 67_800_000 },
  maintainer: { budget: 55_300_000, balance: 73_700_000 },
  writer: { budget: 55_300_000, balance: 73_700_000 },
  repo: { budget: 77_100_000, balance: 585_000_000 },
  config: { budget: 35_800_000, balance: 127_600_000 },
  patch: { budget: 130_400_000, balance: 176_700_000 },
  review: { budget: 45_900_000, balance: 140_000_000 },
  release: { budget: 66_600_000, balance: 156_200_000 },
}
/** What one byte of text adds to both requirements (measured 27.2k budget, 27.8k balance). */
export const ADMISSION_PER_TEXT_BYTE = 28_000
/** Margin on the measured requirements (they grow slowly with the trees, like the costs). */
const ADMISSION_MARGIN = 1.05
/** For a type never measured: requirements as a multiple of its preview (the largest seen). */
const DEFAULT_ADMISSION_FACTOR: Admission = { budget: 2, balance: 5 }

/**
 * What a small `git push` costs on Platform, in DASH, by where its packs go: the web's single
 * source for push costs (repository page, storage settings, cost card). `byo`: the pack
 * manifest, the ref update and the browse-index publish, packs in the pusher's own storage.
 * `platform`: the same plus the packs as Platform chunks, which add about `perMib` for each
 * MiB stored (≈0.0046–0.0050 DASH per 15 KB measured, 0.0055 quoted). Earlier copy said ~0.0003, the manifest-plus-ref estimate
 * without the per-document base fees (ledger D-009/D-010).
 *
 * Measured on moutai beta.5, 2026-09-27, see PR #127 (P-6; per-write balance deltas): a small push
 * 0.0021–0.0028 DASH with own storage, 0.0040–0.0046 with Platform storage; 15 KB on Platform
 * 0.0047 DASH. The G7 quick-start walkthrough agrees (0.0021 own storage; 0.0033–0.0044 Platform).
 *
 * Re-measured on bonsia (drive 4.2.0-beta.7, 2026-09-30, QA wave cli-dx; QW-080), where a push to
 * the default branch also writes its history index: own storage 0.0052 (first) and 0.0041;
 * packs on Platform 0.0040 (a tag), 0.0052 (a branch), 0.0102 and 0.0088 (the default branch,
 * whose index is a chunk too). These ranges follow bonsia.
 *
 * Testnet, 2026-11-19 new-user pass (F20): a 377-byte first push with packs on Platform charged
 * 0.0079 and a branch push 0.0040, inside the range. The helper's pre-push estimate for the same
 * push was 0.0136: it is an upper bound, which is why the copy says each push shows its own.
 */
export const PUSH_COST_DASH = {
  byo: { min: 0.004, max: 0.0055 },
  platform: { min: 0.004, max: 0.011 },
  /**
   * DASH per MiB of packs on Platform, to two decimals: derived from {@link estimateChunkCredits},
   * the same calibrated chunk fees `dg` (`fmt::platform_rate`) and `git push` quote, so the web,
   * the CLI and docs/guides/costs.md say one number (~0.39 since the beta.6 chunk-tree fit).
   */
  get perMib(): number {
    return Math.round((estimateChunkCredits(1 << 20) / CREDITS_PER_DASH) * 100) / 100
  },
} as const

/** A `min–max` DASH range for copy: `0.002–0.003`. */
export function dashRange({ min, max }: { readonly min: number; readonly max: number }): string {
  return `${min}–${max}`
}

/** A pre-sign cost preview for the confirm UI. */
export interface CostPreview {
  /**
   * Charge upper bound, or negative approximate refund for a delete soon after creation. Checks,
   * caps and the spend ledger read this (and {@link admit}); the preview shows {@link expected}.
   */
  readonly credits: number
  /**
   * What the write is expected to charge, when it is below `credits` (first-write facts not read
   * yet, writes the bound reserves that will not happen, a measured typical charge under a
   * headroomed bound): display only. Absent: `credits`.
   */
  readonly expected?: number
  /**
   * The low end, when the charge is known to range far below `credits` (an edit pays only for
   * the text it adds): the preview then shows `min–max`, as Settings → Spend does (QW3-037).
   */
  readonly minCredits?: number
  /** The shown charge ({@link shownCredits}) in DASH. */
  readonly dash: number
  /** What Platform needs available to accept it (see {@link Admission}). */
  readonly admit: Admission
}

/** Credit → DASH (display). */
export function creditsToDash(credits: number): number {
  return credits / CREDITS_PER_DASH
}

/** What a preview shows as the charge: its {@link CostPreview.expected} estimate, else its bound. */
export function shownCredits(preview: Pick<CostPreview, 'credits' | 'expected'>): number {
  return preview.expected ?? preview.credits
}

/**
 * A preview for a plain credit amount. `admit` defaults to the amount itself (a master-key
 * update, say, where no key budget is involved). `expected`: the charge shown, when below it.
 */
export function previewCredits(credits: number, admit?: Admission, expected?: number): CostPreview {
  const need = Math.max(0, credits)
  // A charge shows its expected part; a refund, or a sum whose expected part would flip it to a
  // refund, shows its bound.
  const shown = expected !== undefined && expected >= 0 && expected < credits ? expected : credits
  return { credits, ...(shown !== credits ? { expected: shown } : {}), dash: creditsToDash(shown), admit: admit ?? { budget: need, balance: need } }
}

/**
 * Several writes' plain sum: their bounds added, admitted as that sum (as {@link previewCredits}
 * admits a plain amount), showing their expected charges added.
 */
export function addCosts(...parts: readonly CostPreview[]): CostPreview {
  return previewCredits(
    parts.reduce((n, p) => n + p.credits, 0),
    undefined,
    parts.reduce((n, p) => n + shownCredits(p), 0),
  )
}

/**
 * `bound`'s bound and admission, showing `shown`'s charge: for a flow whose bound reserves a write
 * that is known not to happen (a merge that packs nothing writes no pack manifest).
 */
export function showing(bound: CostPreview, shown: CostPreview): CostPreview {
  return previewCredits(bound.credits, bound.admit, shownCredits(shown))
}

/** UTF-8 bytes of every string in `data` (the text a document stores beyond its fixed shape). */
export function textBytes(data: Readonly<Record<string, unknown>>): number {
  const encoder = new TextEncoder()
  let total = 0
  const walk = (v: unknown): void => {
    if (typeof v === 'string') total += encoder.encode(v).length
    else if (Array.isArray(v)) v.forEach(walk)
    else if (v !== null && typeof v === 'object' && !(v instanceof Uint8Array)) Object.values(v).forEach(walk)
  }
  walk(data)
  return total
}

/** The first-write surcharge of `documentType` for `first` (an unknown field counts). */
export function firstWriteCredits(documentType: string, first: FirstWrite = {}): number {
  const table = FIRST_WRITE_CREDITS[documentType] ?? {}
  const total = first.contract === false ? 0 : CONTRACT_FIRST_CREDITS
  let subtrees = 0
  for (const [k, credits] of Object.entries(table) as [keyof FirstWrite, number][]) {
    if (first[k] !== false) subtrees = documentType === 'watch' ? Math.max(subtrees, credits) : subtrees + credits
  }
  return total + subtrees
}

/**
 * Estimated credits to create one `documentType` document holding `data` (an upper bound).
 * `first` says which subtrees it may create; omitted, all of them.
 */
export function estimateCreateCredits(
  documentType: string,
  data: Readonly<Record<string, unknown>> = {},
  first: FirstWrite = {},
): number {
  const base = (BASE_CREDITS[documentType] ?? DEFAULT_BASE_CREDITS) + (storesRoleByte(documentType) ? CREDITS_PER_TEXT_BYTE : 0)
  return Math.ceil((base + firstWriteCredits(documentType, first) + CREDITS_PER_TEXT_BYTE * textBytes(data)) * HEADROOM)
}

/** What Drive needs available to accept one `documentType` document holding `bytes` of text. */
export function admissionFor(documentType: string, bytes: number, credits: number): Admission {
  const measured = ADMISSION_CREDITS[documentType]
  if (!measured) {
    return { budget: Math.ceil(credits * DEFAULT_ADMISSION_FACTOR.budget), balance: Math.ceil(credits * DEFAULT_ADMISSION_FACTOR.balance) }
  }
  const text = ADMISSION_PER_TEXT_BYTE * bytes
  const measuredBalance = Math.ceil((measured.balance + text) * ADMISSION_MARGIN)
  return {
    ...(measuredBalance >= credits ? { measured: true } : {}),
    // ECON-05: historical admission probes can be below today's actual charge.
    // Keep their extra headroom, but never admit less than the calibrated preview.
    budget: Math.max(credits, Math.ceil((measured.budget + text) * ADMISSION_MARGIN)),
    balance: Math.max(credits, measuredBalance),
  }
}

/** Preview for creating one document (an upper bound; see {@link estimateCreateCredits}). */
export function previewCreate(
  documentType: string,
  data: Readonly<Record<string, unknown>> = {},
  first: FirstWrite = {},
): CostPreview {
  const credits = estimateCreateCredits(documentType, data, first)
  const expected = estimateCreateCredits(documentType, data, likelyFirst(documentType, first))
  return previewCredits(credits, admissionFor(documentType, textBytes(data), credits), expected)
}

/**
 * What an `event` naming an identity or an item in `refId` (an assignment, a review request or
 * dismissal, a thread resolve, a hide of one comment) pays beyond one that names none: the
 * 32-byte id and its entry in the sparse `addressee (refId)` index, with that addressee's
 * subtree. Measured on sakura (Platform 5.0.0-beta.1, QA wave 4, QW4-039), where the previews
 * left it out: an assignment 67.3M–67.4M (previewed 46.9M), a review request 74.0M (54.4M), a
 * thread resolve 66.0M (45.6M), beside label events of 51.7M–59.4M in the same threads.
 */
export const ADDRESSEE_CREDITS = 16_000_000

/** `preview` of an event that also names an addressee in `refId` ({@link ADDRESSEE_CREDITS}). */
export function withAddressee(preview: CostPreview): CostPreview {
  const extra = Math.ceil(ADDRESSEE_CREDITS * HEADROOM)
  return previewCredits(
    preview.credits + extra,
    { ...preview.admit, budget: preview.admit.budget + extra, balance: preview.admit.balance + extra },
    shownCredits(preview) + extra,
  )
}

/** Estimated credits for a document that also stores `byteLen` bytes of byte-array fields. */
export function estimateBytesCredits(
  documentType: string,
  byteLen: number,
  data: Readonly<Record<string, unknown>> = {},
  first: FirstWrite = {},
): number {
  return estimateCreateCredits(documentType, data, first) + Math.ceil(CREDITS_PER_TEXT_BYTE * byteLen * HEADROOM)
}

/** The measured `chunk` fees, forge-core `cost::push_fees` (moutai beta.5, PR #127; the flat
 * re-fitted on the beta.6 showcase imports, where each chunk also pays for its levels of the
 * network-wide chunk tree). */
export const CHUNK_FEES = {
  /** Credits per byte of a chunk's signed transition. */
  perByte: 27_700,
  /** A chunk's cost beyond its bytes: its index entries and 16 levels of the chunk tree. */
  flat: 140_000_000,
  /**
   * Bytes a chunk's transition carries beyond its payload. Held equal to forge-core's
   * `CHUNK_OVERHEAD_BYTES` (the CLI quotes the same bound); RC2's `r` adds one byte, within the
   * fit's headroom.
   */
  overheadBytes: 130,
  /** Payload bytes per chunk document (three 4,900-byte fields, forge-core `pack::split`). */
  payload: 4900 * 3,
} as const

/**
 * Estimated credits to store `bytes` as Platform `chunk` documents: forge-core
 * `cost::push_fees::chunks`, so the web and `git push` quote the same upper bound (≈0.39 DASH
 * per MiB; measured ≈0.33). Platform storage is permanent.
 */
export function estimateChunkCredits(bytes: number): number {
  const { perByte, flat, overheadBytes, payload } = CHUNK_FEES
  const doc = (b: number) => perByte * (b + overheadBytes) + flat
  const full = Math.floor(bytes / payload)
  const rest = bytes % payload
  return full * doc(payload) + (rest > 0 ? doc(rest) : 0)
}

/**
 * What a replace (an edit) costs: the processing of a document write plus the storage of the
 * changed text. Measured on moutai (2026-09-27): a patch title replaced with one of the same
 * length 17.0M credits, a comment body grown by 10 bytes 3.9M; on bonsia (QA wave 3) the repo's
 * description and topics 5.8M, a comment's body 7.8M. The estimate is the larger fixed part plus
 * every changed byte, an upper bound: text that replaces as much text pays only for the
 * difference, so the charge is usually far below it.
 */
export const REPLACE_BASE_CREDITS = 17_000_000
/**
 * The least a replace was measured to cost (3.9M, moutai): the low end of its range in Settings →
 * Spend, so an edit charged a fraction of its upper bound is not flagged as a miss (QW3-037).
 */
export const REPLACE_MIN_CREDITS = 3_500_000

/**
 * The fixed part of a replace of the types whose replace was measured far below
 * {@link REPLACE_BASE_CREDITS}, on testnet (UPDATE-3: boards.live.test.ts, scratch and live sets,
 * 2026-10-27): a board's rename, close, reopen or delete 3.4M-4.6M credits; a card's move (column
 * and a one-digit rank) 4.2M-4.9M, field values set 4.5M-5.2M, an archive 4.2M-4.8M. Each is the highest fixed part
 * measured with {@link HEADROOM} (the trees grow), and their text is priced per byte as for any
 * replace, an upper bound (a board's definition re-stated unchanged pays nothing for it).
 */
export const REPLACE_BASE_BY_TYPE: Readonly<Record<string, number>> = {
  board: 4_700_000,
  card: 5_150_000,
}

/** Preview for replacing a document's `changes`: a range, from {@link REPLACE_MIN_CREDITS}. */
export function previewReplace(documentType: string, changes: Readonly<Record<string, unknown>> = {}): CostPreview {
  const bytes = textBytes(changes)
  const credits = (REPLACE_BASE_BY_TYPE[documentType] ?? REPLACE_BASE_CREDITS) + CREDITS_PER_TEXT_BYTE * bytes
  // Drive estimates a replace like a create of the document; its requirement is at most that. A
  // type whose replace is priced apart but whose admission was never probed (a board or card) is
  // admitted as its create would be: the replace's own price would let a nearly spent budget through.
  const measured = ADMISSION_CREDITS[documentType]
  const admit = measured ? admissionFor(documentType, bytes, credits) : documentType in REPLACE_BASE_BY_TYPE ? previewCreate(documentType, changes).admit : undefined
  return { ...previewCredits(credits, admit), minCredits: REPLACE_MIN_CREDITS }
}

/**
 * The typical bytes one board write stores beyond its fixed shape, for {@link priceBoardWrites}
 * when the caller does not know them: a card's rank and a few field values; a board's name and a
 * template-sized definition (§2.7).
 * A private repository's write stores them sealed (`enc`), with 29 bytes of framing and padding
 * to 32 (`private-repos.md` §4.6).
 */
const BOARD_WRITE_BYTES = { card: 40, board: 1200 } as const
const SEALED_EXTRA_BYTES = 29 + 32

/**
 * What a multi-write board action costs before it is signed (`docs/design/boards.md` §5.3, §5.4,
 * §2.6's re-rank): `creates` member documents written for the first time (a card for an item the
 * signer has none for) and `replaces` replaces of the signer's own. `type`: `card` (the default)
 * or `board`; `sealed`: a private repository's (its fields in `enc`); `bytes`: the text each write
 * stores, when known (a board's name and canonical definition: `boardTextBytes`), else the typical.
 * Each create is priced with every first-write surcharge, an upper bound (the fees measured on
 * testnet, {@link BASE_CREDITS}).
 */
export function priceBoardWrites(
  creates: number,
  replaces: number,
  { type = 'card', sealed = false, bytes }: { readonly type?: 'card' | 'board'; readonly sealed?: boolean; readonly bytes?: number } = {},
): CostPreview {
  const n = (bytes ?? BOARD_WRITE_BYTES[type]) + (sealed ? SEALED_EXTRA_BYTES : 0)
  const sample = { text: 'x'.repeat(n) }
  const parts: CostPreview[] = []
  for (let i = 0; i < creates; i++) parts.push(previewCreate(type, sample))
  for (let i = 0; i < replaces; i++) parts.push(previewReplace(type, sample))
  return parts.length === 0 ? previewCredits(0) : sumPreviews(parts)
}

/** Preview for deleting one document of `documentType` (usually a refund: negative credits). */
export function previewDelete(documentType: string): CostPreview {
  return previewCredits(DELETE_CREDITS[documentType] ?? DEFAULT_DELETE_CREDITS)
}

/**
 * The sum of several previews written one after another (a repo creation is three
 * documents): the credits add up, and each write must be admitted after the ones before it
 * have spent theirs.
 */
export function sumPreviews(parts: readonly CostPreview[]): CostPreview {
  let credits = 0
  let shown = 0
  let spent = 0
  let budget = 0
  let balance = 0
  for (const p of parts) {
    budget = Math.max(budget, spent + p.admit.budget)
    balance = Math.max(balance, spent + p.admit.balance)
    credits += p.credits
    shown += shownCredits(p)
    spent += Math.max(0, p.credits)
  }
  const measured = parts.length > 0 && parts.every((p) => p.admit.measured)
  return previewCredits(credits, { budget, balance, ...(measured ? { measured: true } : {}) }, shown)
}
