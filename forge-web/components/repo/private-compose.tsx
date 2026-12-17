'use client'

/**
 * Whether this browser can write sealed content (an issue, comment, PR or review) to a private
 * repo, and what to say when it cannot (`docs/security/private-repos.md` §5.3, §9): only a
 * member holding the current key, while the epoch is writable (not burned, no non-member
 * holding it). The seal itself happens in `lib/repo/private-writes.ts` on every write.
 */

import { PrivateSettingsLink } from '@/components/private-settings-link'
import type { RepoRef } from '@/lib/repo'
import type { RepoHome } from '@/lib/view'
import { FORMER_MEMBER_TEXT } from '@/lib/view/audience'
import { BOT_WRITE_TEXT, MEMBERS_TEXT_LIMIT } from '@/lib/repo/members-writes'
import { SEALED_TEXT_LIMIT, sealedTextUse, writeBlockReason, type SealedKind } from '@/lib/repo/private-writes'
import { previewCreate, previewCredits, previewReplace, sumPreviews, type CostPreview, type FirstWrite } from '@/lib/sdk'
import { fieldEstimate, isLongBody, longBodyCredits } from '@/lib/repo/long-body'
import { utf8Bytes } from '@/lib/rules/long-body'
import { PAD_BUCKET, letterFraming, pads } from '@/lib/private'
import { admissionFor, estimateBytesCredits } from '@/lib/sdk/cost'
import { BODY_LIMIT, TITLE_LIMIT, textUse, type TextLimit } from '@/lib/view/text-limits'
import { TextCounter } from '@/components/ui/text-counter'
import { LongComposeNote, type LongCompose } from '@/components/repo/long-body'

const ADD_ENCRYPTION_KEY = 'Add your encryption key to this browser to write to this private repo.'

/** For a public repo: always null. For a private one: null when sealed writes can go ahead, else why not. */
export function privateComposeBlock(home: RepoHome, thread: 'public' | 'members' | 'specificPeople' = 'public', writtenWhilePrivate = false): string | null {
  // A member removed since reads a members-only thread they held the key for, but can't reply:
  // a public reply is refused there, and they can no longer write members-only content. A thread
  // written while the repo (made public since) was private takes their public reply (DESIGN §4.10).
  if (thread === 'members' && home.lane?.access === 'former' && !writtenWhilePrivate) return FORMER_MEMBER_TEXT
  return privateWriteBlock(home.repo, home.private)
}

/** {@link privateComposeBlock} from a repo and its private access (components without a home). */
export function privateWriteBlock(repo: RepoRef, access: RepoHome['private']): string | null {
  if (repo.visibility !== 'private') return null
  if (access?.access === 'no-key') return ADD_ENCRYPTION_KEY
  if (access?.access === 'locked') return 'Unlock to write to this private repo.'
  if (access?.access === 'bot') return BOT_WRITE_TEXT
  if (access?.access !== 'member') return 'Only members can write to a private repo.'
  return writeBlockReason(access.session.resolution)
}

/** The note shown in place of a composer on a private repo that cannot be written to. */
export function PrivateComposeNote({ reason }: { reason: string }): JSX.Element {
  return (
    <p className="text-dense text-anvil-500 dark:text-anvil-400" data-testid="private-compose-note">
      {reason === ADD_ENCRYPTION_KEY ? <>To write to this private repo, add your encryption key in <PrivateSettingsLink />.</> : reason}
    </p>
  )
}

/**
 * What a new document costs: on a private repo its text is stored sealed (`enc`: the text, 3
 * bytes of framing per field, and a 29-byte frame), priced as such; public ones as they are. An
 * `event` is sealed only when it carries a value (a label, assignee or milestone).
 */
export function composeCost(
  repo: RepoRef,
  kind: SealedKind | 'event',
  input: Readonly<Record<string, unknown>>,
  first: FirstWrite = {},
  /** A public repo's members-only text is stored encrypted too (DESIGN §4.1): priced so; a message to specific people as its envelope. */
  audience: 'public' | 'members' | 'specificPeople' = 'public',
  /** A message to specific people: how many it goes to (the writer included), when known. */
  recipients?: number,
): CostPreview {
  // A body over its field is priced as the field it is written as, plus its artifact
  // (forge-v2.md §6.3: `longBodyField`).
  const body = input['body']
  const long = kind !== 'event' && typeof body === 'string' && isLongBody(repo, kind, body, input)
  const data = long ? { ...input, body: fieldEstimate(repo, kind, body, input) } : input
  const extra = long ? previewCredits(longBodyCredits(repo, utf8Bytes(body))) : null
  // A message to specific people has no long-body form: priced as it is written.
  if (audience === 'specificPeople') return composeDocCost(repo, kind, input, first, audience, recipients)
  const doc = composeDocCost(repo, kind, data, first, audience)
  return extra === null ? doc : sumPreviews([doc, extra])
}

/**
 * What an edit (or a make-public, which writes the text again) costs: a replace of what is written,
 * and, for a body over its field, its artifact (chunks and a `packManifest`), priced as
 * {@link composeCost} prices a new post's artifact. The write goes through `longBodyField` either
 * way, so pricing it as a plain replace quoted (and checked the balance against) far less than a
 * long body costs. The replace itself is priced as before, by its text (a sealed replace's few
 * bytes of framing are left to the replace estimate's margin).
 */
export function editCost(repo: RepoRef, kind: SealedKind, input: Readonly<Record<string, unknown>>): CostPreview {
  const body = input['body']
  const long = typeof body === 'string' && isLongBody(repo, kind, body, input)
  const replace = previewReplace(kind, long ? { ...input, body: fieldEstimate(repo, kind, body, input) } : input)
  return long ? sumPreviews([replace, previewCredits(longBodyCredits(repo, utf8Bytes(body)))]) : replace
}

/**
 * A members-only (`enc` v0x03) document's framing (§4.1): version (1), nonce (12), the key
 * commitment `COMMIT_obj` (32) and the AES-GCM tag (16), 61 bytes in all.
 */
const MEMBERS_FRAME = 1 + 12 + 32 + 16
/** A TLV record's header: its tag (1) and length (2). The padding record has one too. */
const RECORD_HEADER = 3

/**
 * The `enc` bytes of a members-only `kind` whose sealed fields hold `used` bytes in `fields`
 * records: the records, the padding record that ends the TLV on a multiple of 64 bytes (D28: an
 * issue, PR, comment or review), and the framing (`sealMembersDoc`'s length).
 */
export function membersEncBytes(kind: SealedKind | 'event', used: number, fields: number): number {
  const records = used + RECORD_HEADER * fields
  const tlv = pads(kind) ? Math.ceil((records + RECORD_HEADER) / PAD_BUCKET) * PAD_BUCKET : records
  return tlv + MEMBERS_FRAME
}

/** A recipient's id record in a message to specific people (tag 25: header and 32 bytes). */
const RECIPIENT_RECORD = RECORD_HEADER + 32

/**
 * The `enc` bytes of a message to `n` specific people (`enc` v0x04) whose sealed fields hold
 * `used` bytes in `fields` records: the records, one id record per recipient and the group's,
 * padded as a members-only one, and the framing with its slots.
 */
export function letterEncBytes(kind: SealedKind | 'event', used: number, fields: number, n: number): number {
  const records = used + RECORD_HEADER * fields + RECIPIENT_RECORD * n + RECORD_HEADER + 1
  const tlv = pads(kind) ? Math.ceil((records + RECORD_HEADER) / PAD_BUCKET) * PAD_BUCKET : records
  return tlv + letterFraming(n)
}

/** How many people a message's price assumes before its recipients are known. */
const PRICED_RECIPIENTS = 3

function composeDocCost(
  repo: RepoRef,
  kind: SealedKind | 'event',
  data: Readonly<Record<string, unknown>>,
  first: FirstWrite,
  audience: 'public' | 'members' | 'specificPeople',
  recipients?: number,
): CostPreview {
  const { used, fields, props } = sealedTextUse(kind, data)
  const members = repo.visibility === 'public' && audience === 'members'
  const letter = audience === 'specificPeople' && kind !== 'event'
  if ((repo.visibility !== 'private' && !members && !letter) || (fields === 0 && kind === 'event')) return previewCreate(kind, data, first)
  const bind = Object.fromEntries(Object.entries(data).filter(([k]) => !props.includes(k)))
  const sealedBytes = letter
    ? letterEncBytes(kind, used, fields, recipients ?? PRICED_RECIPIENTS)
    : members
      ? membersEncBytes(kind, used, fields)
      : used + 3 * fields + 29
  const credits = estimateBytesCredits(kind, sealedBytes, bind, first)
  return previewCredits(credits, admissionFor(kind, sealedBytes, credits))
}

/**
 * Whether a composer's text cannot be stored (D-049): on a private repo the sealed text limit,
 * else the contract's own (`body` 5,120 bytes and characters, `title` 1,024 bytes / 256
 * characters). A composer disables its submit on it, so nothing over-long is signed.
 */
export function composeTooLong(repo: RepoRef, kind: SealedKind, data: Readonly<Record<string, unknown>>, long?: LongCompose): boolean {
  // a body over the field that this viewer may store whole (`useLongCompose`) is written so; the
  // title still has its own limit
  if (long?.long) return long.problem !== null || (repo.visibility !== 'private' && typeof data['title'] === 'string' && textUse(data['title'], TITLE_LIMIT).over)
  if (repo.visibility === 'private') {
    const { used, limit } = sealedTextUse(kind, data)
    return limit !== null && used > limit
  }
  const over = (v: unknown, limit: TextLimit): boolean => typeof v === 'string' && textUse(v, limit).over
  return over(data['body'], BODY_LIMIT) || over(data['title'], TITLE_LIMIT)
}

/**
 * The public composer's live byte counter for a body (private repos show {@link SealedLimit}); a
 * text over the field (`long`, `useLongCompose`) shows where its whole text goes instead.
 */
export function BodyCounter({
  repo,
  text,
  field = 'text',
  long,
  members,
}: {
  repo: RepoRef
  text: string
  field?: string
  long?: LongCompose
  /** The composer writes members-only content of this kind: counted against its v0x03 room (5,053 bytes for a comment), not the public field's. */
  members?: keyof typeof MEMBERS_TEXT_LIMIT | undefined
}): JSX.Element | null {
  if (long?.long) return <LongComposeNote compose={long} text={text} />
  if (repo.visibility === 'private') return null
  const limit = members === undefined ? BODY_LIMIT : { chars: Math.min(BODY_LIMIT.chars, MEMBERS_TEXT_LIMIT[members]), bytes: MEMBERS_TEXT_LIMIT[members] }
  return <TextCounter text={text} limit={limit} field={field} />
}

/**
 * The composer line §4.3 asks for on a private repo: the combined size limit of the sealed text,
 * and how much of it is used. Null on a public repo.
 */
export function SealedLimit({ repo, kind, text, long }: { repo: RepoRef; kind: SealedKind; text: string; long?: LongCompose }): JSX.Element | null {
  // a body over the field says so in its BodyCounter (`long`) instead
  if (repo.visibility !== 'private' || long?.long) return null
  const used = new TextEncoder().encode(text).length
  const limit = SEALED_TEXT_LIMIT[kind]
  return (
    <p className={`mt-1 text-[11px] ${used > limit ? 'text-danger-700 dark:text-danger-400' : 'text-anvil-500 dark:text-anvil-400'}`} data-testid="sealed-limit">
      {kind === 'patch' ? 'Title, text and branch names' : kind === 'issue' ? 'Title and text' : kind === 'comment' ? 'Text and file path' : 'Text'} {used} / {limit} bytes
      (encrypted to this repo&apos;s members).
    </p>
  )
}
