import { CREDITS_PER_TEXT_BYTE, HEADROOM, creditsToDash, previewCreate, previewCredits, previewDelete, previewReplace, shownCredits, sumPreviews, type CostPreview } from '../sdk/cost'
import type { WriteSpec } from './transition'

/**
 * A member's own `forge-org` writes, measured on testnet (2026-11-28, forge-org 61dAELEs…, the QA
 * org's first connect, publish, sign and finish): an `orgMember` with its `orgShare` 124.8M credits
 * for the two; a request's four messages (two proposals, two signatures) 227.8M; a small proposal
 * alone 63.7M; signatures and send records about 43M each. These bounds, with the usual headroom,
 * are what a write is admitted against.
 */
const PROPOSAL_CREDITS = 70_000_000
const APPROVE_CREDITS = 45_000_000
const BROADCAST_CREDITS = 45_000_000
const MEMBER_CREDITS = 64_000_000
const SHARE_CREDITS = 61_000_000

/**
 * What each message is shown to charge, from 250 `orgMessage` writes on testnet (2026-12-05/06,
 * fees from Platform Explorer): proposals 56.2M–66.4M (a repository request's three, 56–61M),
 * signatures 43.2M–47.0M (55–59M only on a key change's identity update), send records
 * 39.4M–42.9M, a hello 40–50M, a key change naming two or three members 45–48M. A request's
 * total lands up to 10% under these, a key change's about 2% (its identity update's signature
 * runs ~10M over a plain one's); its bound stays the headroomed figure above.
 */
const PROPOSAL_EXPECTED = 66_000_000
const APPROVE_EXPECTED = 47_000_000
const BROADCAST_EXPECTED = 43_000_000
const CHANGE_EXPECTED = 45_000_000

const withHeadroom = (credits: number): number => Math.ceil(credits * HEADROOM)

/** Creating an organization, as `dg org create` quotes it (`crates/dg/src/org/cost.rs`): the creator's ceremony messages, and the identity and first profile the organization pays from its deposit. */
const CREATE_MESSAGES_CREDITS = 560_000_000
const CREATE_ORG_CREDITS = 162_000_000

export const orgCreateCost = (): { readonly member: number; readonly org: number } => ({ member: creditsToDash(withHeadroom(CREATE_MESSAGES_CREDITS)), org: creditsToDash(CREATE_ORG_CREDITS) })

interface OrgWrite {
  readonly bound: number
  readonly expected: number
}

function write(credits: number, expected?: number): OrgWrite {
  const bound = withHeadroom(credits)
  return { bound, expected: expected ?? bound }
}

function preview(writes: readonly OrgWrite[]): CostPreview {
  const credits = writes.reduce((a, w) => a + w.bound, 0)
  const largest = Math.max(0, ...writes.map((w) => w.bound))
  const expected = writes.reduce((a, w) => a + w.expected, 0)
  return previewCredits(credits, { budget: credits + largest, balance: credits + largest * 4 }, expected)
}

export interface OrgWriteCount {
  readonly proposals?: number
  readonly approvals?: number
  readonly broadcasts?: number
  /** The member's first write here: its `orgMember` and `orgShare` come first. */
  readonly member?: boolean
}

export function orgWritesCost({ proposals = 0, approvals = 0, broadcasts = 0, member = false }: OrgWriteCount): CostPreview {
  return preview([
    ...Array.from({ length: proposals }, () => write(PROPOSAL_CREDITS, PROPOSAL_EXPECTED)),
    ...Array.from({ length: approvals }, () => write(APPROVE_CREDITS, APPROVE_EXPECTED)),
    ...Array.from({ length: broadcasts }, () => write(BROADCAST_CREDITS, BROADCAST_EXPECTED)),
    ...(member ? [write(MEMBER_CREDITS), write(SHARE_CREDITS)] : []),
  ])
}

/** What naming one more identity adds to a sealed change: its base58 id and JSON framing, priced per byte. */
const CHANGE_MEMBER_CREDITS = 48 * CREDITS_PER_TEXT_BYTE

/**
 * Inviting a member (`startChange`): the change, a small proposal's size plus its `members` ids,
 * and the inviter's own hello, about a signature's; `bind`: the inviter's identity has no
 * `orgMember` here yet.
 */
export const inviteCost = (members: number, bind = false): CostPreview =>
  preview([
    write(PROPOSAL_CREDITS + members * CHANGE_MEMBER_CREDITS, CHANGE_EXPECTED + members * CHANGE_MEMBER_CREDITS),
    write(APPROVE_CREDITS, APPROVE_EXPECTED),
    ...(bind ? [write(MEMBER_CREDITS)] : []),
  ])

/** A new request of `parts` writes: its proposals and the creator's own signature on each. */
export const newRequestCost = (parts: number, member = false): CostPreview => orgWritesCost({ proposals: parts, approvals: parts, member })

/**
 * A signer change's `forge-org` messages, by payload bytes for a new set of `n` members (the
 * grow-v1 fixture, 1 of 1 → 2 of 2 and 2 of 2 → 2 of 3, forge-contracts/fixtures/org): each is one
 * `orgMessage` of {@link MESSAGE_BASE_CREDITS} plus its payload priced per byte.
 */
const CHANGE_BYTES = {
  hello: 330,
  config: (n: number) => 450 + 92 * n,
  accept: 300,
  commit: 350,
  reveal: (n: number) => 830 + 395 * n,
  complete: (n: number) => 815 + 36 * n,
  /** Part 1 (the identity update), 2 (the roster) and 3 (the profile link). */
  proposals: [1080, 1210, 955],
  approvals: [1000, 480, 480],
  broadcast: 300,
} as const

/** An `orgMessage` before its payload: a signature of about 480 bytes measured 43M. */
const MESSAGE_BASE_CREDITS = 30_000_000

/** The `org` slot of the synced settings, replaced with the organization's pointer once a change is done. */
const POINTER_CREDITS = 40_000_000

/** One `orgMessage` write of `bytes` of payload, with headroom. */
export const messageCredits = (bytes: number): number => withHeadroom(MESSAGE_BASE_CREDITS + bytes * CREDITS_PER_TEXT_BYTE)

/** What is left of one member's part in a signer change (see {@link changePartOf}). */
export interface ChangePart {
  /** Members of the new set. */
  readonly members: number
  /** Its `orgMember` for this organization, when it has none. */
  readonly bind: boolean
  readonly hello: boolean
  /** The author's config, once everyone joined. */
  readonly config: boolean
  /** Its key ceremony messages (accept, commit, reveal, complete). */
  readonly ceremony: boolean
  /** The key change's parts it posts (the author) and signs, by kind (0 identity update, 1 roster, 2 profile), and the send records of those it may finish. */
  readonly proposals: readonly number[]
  readonly approvals: readonly number[]
  readonly broadcasts: number
  /** Its sealed share of the new keys and the pointer in its synced settings. */
  readonly keep: boolean
}

/** What a member's tab writes for the rest of a signer change: an estimate with the usual headroom. */
export function changePartCost(p: ChangePart): CostPreview {
  const n = p.members
  const bounds = [
    ...(p.bind ? [withHeadroom(MEMBER_CREDITS)] : []),
    ...(p.hello ? [messageCredits(CHANGE_BYTES.hello)] : []),
    ...(p.config ? [messageCredits(CHANGE_BYTES.config(n))] : []),
    ...(p.ceremony ? [CHANGE_BYTES.accept, CHANGE_BYTES.commit, CHANGE_BYTES.reveal(n), CHANGE_BYTES.complete(n)].map(messageCredits) : []),
    ...p.proposals.map((i) => messageCredits(CHANGE_BYTES.proposals[i] ?? CHANGE_BYTES.proposals[1])),
    ...p.approvals.map((i) => messageCredits(CHANGE_BYTES.approvals[i] ?? CHANGE_BYTES.approvals[1])),
    ...Array.from({ length: p.broadcasts }, () => messageCredits(CHANGE_BYTES.broadcast)),
    ...(p.keep ? [withHeadroom(SHARE_CREDITS), withHeadroom(POINTER_CREDITS)] : []),
  ]
  return preview(bounds.map((bound) => ({ bound, expected: bound })))
}

/** The room, in percent, a 1-of-1 organization member's precheck leaves over the part its preview shows. */
export const SOLO_CHECK_MARGIN_PERCENT = 10

/**
 * A 1-of-1 organization member's part (§12.5): shown as estimated, checked at that amount plus
 * {@link SOLO_CHECK_MARGIN_PERCENT}, never below the part's own bound, and never below what Drive
 * needs to admit it: the organization's writes land before this part, so a refusal would leave
 * them without it. The preview and the precheck read this one value.
 */
export function soloMemberPart(part: CostPreview): CostPreview {
  const shown = shownCredits(part)
  const checked = Math.max(part.credits, Math.ceil((shown * (100 + SOLO_CHECK_MARGIN_PERCENT)) / 100))
  return previewCredits(checked, { budget: Math.max(part.admit.budget, checked), balance: Math.max(part.admit.balance, checked) }, shown)
}

/** Who pays for an organization's change. */
export interface OrgCost {
  /** What the signed-in member pays. */
  readonly member: CostPreview
  /** What the organization pays from its own balance as the change is sent: a 1-of-1 organization's writes (§12.5); null for a request. */
  readonly org: CostPreview | null
}

/**
 * The cost of a change of `parts` writes that the organization's identity pays `writes` for. A
 * request: the member pays its proposals and its own signatures (`member`: its first write here).
 * A 1-of-1 organization (§12.5): the organization signs and pays the writes at once; the member
 * pays only `own`, its own writes (a `consent`), as {@link soloMemberPart}, or nothing.
 */
export function orgChangeCost(solo: boolean, parts: number, writes: CostPreview, opts: { readonly member?: boolean; readonly own?: CostPreview } = {}): OrgCost {
  if (!solo) return { member: newRequestCost(parts, opts.member), org: null }
  return { member: opts.own ? soloMemberPart(opts.own) : previewCredits(0), org: writes }
}

/** A change's price beside its button: the organization's part when it pays at once (the confirm shows the member's), else the member's. */
export function inlineOrgCost(c: OrgCost): { readonly cost: CostPreview; readonly costLabel?: string } {
  return c.org ? { cost: c.org, costLabel: 'The organization pays' } : { cost: c.member }
}

/** What a 1-of-1 organization's writes cost it, priced from the writes as built: every first-write subtree counts, and a replace pays for every byte it states. */
export function writesCost(specs: readonly WriteSpec[]): CostPreview {
  if (specs.length === 0) return previewCredits(0)
  return sumPreviews(specs.map((s) => (s.action === 'create' ? previewCreate(s.documentType, s.data) : s.action === 'replace' ? previewReplace(s.documentType, s.data) : previewDelete(s.documentType))))
}
