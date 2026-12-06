import { CREDITS_PER_TEXT_BYTE, HEADROOM, previewCredits, type CostPreview } from '../sdk/cost'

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
