/**
 * RC2 member roles (`design/v5/RECUT-OR-NEVER.md` §3, §5): what each role may write, and the
 * role a gated write claims (`r`). Pure: no SDK, no network.
 *
 * A `writer` document carries `role` (1 writer, 2 triage, 3 reader; absent: writer). Eight
 * document types carry a required `r`, and the writer leaf of their gate proves `role == r`:
 *
 * - `refUpdate`, `packManifest`, `chunk`, `checkRun`: `r` 1 only (push and checks: role 1).
 * - `label`, `milestone`, `transition`, `event`: `r` 1 or 2; a transition of kind 13/14/15
 *   (merge, draft, ready) and an event of kind 8, 15, 16, 19, 20 or 23 need `r` 1.
 * - forge-meta's `board` (UPDATE-3, `docs/design/boards.md` §3.1): `r` 1 only (writers define
 *   boards, triage does not); `card` (§3.2): `r` 1 or 2 (triage places cards).
 *
 * Maintainers (the repo owner's own maintainer document included), authors (`transition`
 * `asAuthor` > 0) and runners pass through other operands, so they always claim 1. A reader
 * writes none of these as a member. forge-core's writers claim `r` by the same rule.
 */

import { isApprover, type Membership, type Role } from './v2'

/**
 * The `writer` document's `role` integer per role (a maintainer has a document type of its own).
 * 4, bot, exists only on the mainnet registration (sakura's `writer.role` stops at 3).
 */
export const WRITER_ROLE_CODE = { writer: 1, triage: 2, reader: 3, bot: 4 } as const

/** A role a `writer` document grants. */
export type WriterRole = keyof typeof WRITER_ROLE_CODE

/**
 * The role a `writer` document's `role` grants. Read tolerant: an absent `role` (a pre-RC2
 * document) is a writer; 4 is a bot (mainnet); an out-of-range code (consensus admits none above
 * 4) grants nothing (null). Parity: forge-core `Role::from_writer_role_code`.
 */
export function writerRoleOf(code: unknown): WriterRole | null {
  const n = typeof code === 'bigint' ? Number(code) : code
  if (n === undefined || n === null || n === 1) return 'writer'
  if (n === 2) return 'triage'
  if (n === 3) return 'reader'
  if (n === 4) return 'bot'
  return null
}

/**
 * Whether a member with `role` receives a repo's members key (wraps, rotations, repairs), in
 * public and private repos alike: every human role does (DESIGN §3.5). Runners are never in it: a
 * `runner` document is not a membership. The switch is exhaustive so that a role that must not
 * hold the key has to say so here: a bot never does (DESIGN §3.5), so adding or removing one
 * rotates nothing. Parity: forge-core `members::holds_members_key`.
 */
export function holdsMembersKey(role: Role): boolean {
  switch (role) {
    case 'maintainer':
    case 'writer':
    case 'triage':
    case 'reader':
      return true
    case 'bot':
      return false
  }
}

/**
 * Whether `identity` holds a Bot row here and no human one: a bot, which never holds a repo's key
 * and writes members-only content with its own post key, not from a browser (DESIGN §3.5, §23).
 */
export function isBotOnly(members: readonly Membership[], identity: string): boolean {
  const rows = members.filter((m) => m.identity === identity)
  return rows.length > 0 && rows.every((m) => m.role === 'bot')
}

/**
 * The bots among `members` (a Bot row, `writer.role` 4): each once, in member order, but those in
 * `exclude`. Readers open a bot's members-only posts only from these (§23); maintainers send them
 * their post keys. Parity: forge-core `bot_keys::bots_of`, `keyring::bot_ids`.
 */
export function botsOf(members: readonly Membership[], exclude: readonly string[] = []): string[] {
  const out: string[] = []
  for (const m of members) if (m.role === 'bot' && !exclude.includes(m.identity) && !out.includes(m.identity)) out.push(m.identity)
  return out
}

/**
 * The roles the owner may grant on a repo of `visibility`, in picker order (GitHub's: Read,
 * Triage, Write, Maintain, then Bot). Every human role is offered on every repo: a reader of a
 * public repo reads its members-only content (DESIGN §3.5), or what everyone reads when it has
 * none. Bot only where the registered forge-core admits it (`bots`: `writer.role` up to 4, the
 * mainnet registration; `lib/repo/contract-shape.ts` `contractAdmitsBots`), never on sakura's.
 */
export function grantableRoles(visibility: 'public' | 'private', options: { readonly bots?: boolean } = {}): readonly Role[] {
  void visibility
  return options.bots === true ? ['reader', 'triage', 'writer', 'maintainer', 'bot'] : ['reader', 'triage', 'writer', 'maintainer']
}

/** How a role is named to users, as on GitHub (DESIGN §10); the repo's owner is {@link OWNER_LABEL}. */
export const ROLE_LABEL: Readonly<Record<Role, string>> = {
  maintainer: 'Maintain',
  writer: 'Write',
  triage: 'Triage',
  reader: 'Read',
  bot: 'Bot',
}

/** The Add dialog's text for a bot (DESIGN §10 "Bots and runners"); `name` is how the bot is shown. */
export function addBotText(name: string): string {
  return `Add ${name} as a bot? It will be able to post comments and reviews in this repo. It can't approve or merge, push unless a maintainer allows it, or read members-only content on its own. ${name} must accept.`
}

/** The repo owner's word in copy (their own maintainer document shows as this). */
export const OWNER_LABEL = 'Owner'

/** A member row's word: {@link OWNER_LABEL} for the owner's own maintainer document, else the role's. */
export function memberRoleLabel(role: Role, owner: boolean): string {
  return owner && role === 'maintainer' ? OWNER_LABEL : ROLE_LABEL[role]
}

/** How a sentence names a holder of a role ("a triage member can't …"). */
export const ROLE_NOUN: Readonly<Record<Role, string>> = {
  maintainer: 'a maintainer',
  writer: 'a writer',
  triage: 'a triage member',
  reader: 'a reader',
  bot: 'a bot',
}

/** How a title names a holder of a role ("Triage member added"). */
export const ROLE_HOLDER: Readonly<Record<Role, string>> = {
  maintainer: 'Maintainer',
  writer: 'Writer',
  triage: 'Triage member',
  reader: 'Reader',
  bot: 'Bot',
}

/**
 * The toast of a membership change, by the role it grants, removes or changes to (QW4-033: a
 * `writer` document's own title, "Writer added", is wrong for the triage and reader roles).
 */
export function membershipTitle(kind: 'grant' | 'revoke' | 'change', role: Role): string {
  if (kind === 'change') return `Changed to ${ROLE_LABEL[role]} access`
  return kind === 'grant' ? `Added with ${ROLE_LABEL[role]} access` : `${ROLE_LABEL[role]} access removed`
}

/**
 * One line on what a role may do (the role picker's help and the badges' tooltips), DESIGN §10.
 * Each human role's line adds to the one before (Read, Triage, Write, Maintain); Bot's stands on
 * its own.
 */
export const ROLE_SUMMARY: Readonly<Record<Role, string>> = {
  reader: "Can read members-only content and comment. Can't push or approve.",
  triage: 'Can also close, label and assign.',
  writer: 'Can also approve pull requests, and push and merge to unprotected branches.',
  maintainer: 'Can also change settings, protected branches, releases and environments.',
  // copy-lint-ignore: DESIGN §10's Bot help line, verbatim; a bot's whole role in one place
  bot: "An automated account. It can post comments and reviews. It can't approve or merge, it pushes only to branches a maintainer allows, and it reads members-only content only when someone asks it to. To report checks it also needs to be added as a CI runner.",
}

/**
 * Why `role` may not give `verdict` (DESIGN §3.5, §10): only Write and Maintain approve or request
 * changes, so a Read or Triage member's is refused before signing and offered as a comment. Null
 * when it may (a comment, an approver, or a non-member, whose verdict is written as not counting).
 * Parity: forge-core `members::verdict_refusal`.
 */
export function verdictRefusal(role: Role | null | undefined, verdict: 'comment' | 'approve' | 'requestChanges'): string | null {
  if (verdict === 'comment' || role == null || isApprover(role)) return null
  return `Only people with Write access or more can ${verdict === 'approve' ? 'approve' : 'request changes'}.`
}

/** The action that turns a refused verdict into a comment (DESIGN §10). */
export const POST_AS_COMMENT = 'Post as a comment'

/** An approve or request changes from a Read or Triage member ({@link verdictRefusal}): refused before signing. */
export class VerdictRefusedError extends Error {
  constructor(message: string) {
    super(`${message} Post it as a comment instead.`)
    this.name = 'VerdictRefusedError'
  }
}

/** What a role may do as a member (an author keeps its author abilities whatever its role). */
export interface Capabilities {
  /** Push (`refUpdate`, `packManifest`, `chunk`), and update a PR's head as a member. */
  readonly canPush: boolean
  readonly canMerge: boolean
  /** Mark someone else's PR draft or ready. */
  readonly canDraftReady: boolean
  readonly canCloseReopen: boolean
  readonly canLock: boolean
  /** Apply labels, and define them (`label` documents). */
  readonly canLabel: boolean
  readonly canAssign: boolean
  /** Set a thread's milestone, and define milestones. */
  readonly canMilestone: boolean
  readonly canRequestReview: boolean
  readonly canResolve: boolean
  /** Dismiss a review (event kind 15). */
  readonly canDismiss: boolean
  /** Change a PR's base (event kind 8). */
  readonly canRetarget: boolean
  /** Pin or unpin (event kinds 19/20). */
  readonly canPin: boolean
  readonly canPostChecks: boolean
  /** Ask the runners to re-run a PR's checks (event kind 26; a client rule keeps it from triage, as GitHub needs write access). */
  readonly canRerunChecks: boolean
  /** Merge past an unmet branch policy, recorded as event kind 23 (maintainers only, a client rule). */
  readonly canBypass: boolean
  /** Protected branches, config, releases, members, moderation. */
  readonly canManageSettings: boolean
}

const NONE: Capabilities = {
  canPush: false,
  canMerge: false,
  canDraftReady: false,
  canCloseReopen: false,
  canLock: false,
  canLabel: false,
  canAssign: false,
  canMilestone: false,
  canRequestReview: false,
  canResolve: false,
  canDismiss: false,
  canRetarget: false,
  canPin: false,
  canPostChecks: false,
  canRerunChecks: false,
  canBypass: false,
  canManageSettings: false,
}

const TRIAGE: Capabilities = {
  ...NONE,
  canCloseReopen: true,
  canLock: true,
  canLabel: true,
  canAssign: true,
  canMilestone: true,
  canRequestReview: true,
  canResolve: true,
}

const WRITER: Capabilities = {
  ...TRIAGE,
  canPush: true,
  canMerge: true,
  canDraftReady: true,
  canDismiss: true,
  canRetarget: true,
  canPin: true,
  canPostChecks: true,
  canRerunChecks: true,
}

/** A policy bypass is a maintainer's (the clients' rule: consensus admits role 1 too). */
const MAINTAINER: Capabilities = { ...WRITER, canBypass: true, canManageSettings: true }

/** What `role` (null: not a member, or unknown) may do as a member. */
export function capabilitiesOf(role: Role | null | undefined): Capabilities {
  switch (role) {
    case 'maintainer':
      return MAINTAINER
    case 'writer':
      return WRITER
    case 'triage':
      return TRIAGE
    default:
      return NONE
  }
}

/** How a sentence names the holders of a role, plural ("triage members can …"). */
const ROLE_PLURAL: Readonly<Record<Role, string>> = {
  maintainer: 'maintainers',
  writer: 'writers',
  triage: 'triage members',
  reader: 'readers',
  bot: 'bots',
}

/** "a, b and c" / "a, b or c". */
export function listOf(words: readonly string[], joiner: 'and' | 'or'): string {
  if (words.length <= 1) return words[0] ?? ''
  return `${words.slice(0, -1).join(', ')} ${joiner} ${words[words.length - 1]}`
}

/**
 * Who may `cap`, named from the role table (QW4-032: copy that said "maintainers and writers"
 * where triage can act too): `'plural'` "maintainers, writers and triage members", `'one'`
 * "a maintainer, writer or triage member". Every role note, dialog and hint names its roles
 * through this, so the words follow {@link capabilitiesOf}.
 */
export function whoCan(cap: keyof Capabilities, form: 'plural' | 'one' = 'plural'): string {
  const roles = (['maintainer', 'writer', 'triage', 'reader'] as const).filter((r) => capabilitiesOf(r)[cap])
  if (form === 'plural') return listOf(roles.map((r) => ROLE_PLURAL[r]), 'and')
  const [first, ...rest] = roles
  if (first === undefined) return ''
  // One article for the list: "a maintainer, writer or triage member".
  return listOf([ROLE_NOUN[first], ...rest.map((r) => ROLE_HOLDER[r].toLowerCase())], 'or')
}

/** The types whose gate admits role 1 only (`r` maximum 1). */
export const PUSH_GATED_TYPES: ReadonlySet<string> = new Set(['refUpdate', 'packManifest', 'chunk', 'checkRun'])
/** The types whose gate admits roles 1 and 2 (`r` 1..2). */
export const TRIAGE_GATED_TYPES: ReadonlySet<string> = new Set(['label', 'milestone', 'transition', 'event', 'card'])
/**
 * The member-gated types whose gate admits role 1 only and that are not pushes: a board's
 * definition (`board.r` is 1, rule `rClaim`; boards.md §3.1). Maintainers and writers define,
 * close and delete boards; triage only places cards on them.
 */
export const WRITER_GATED_TYPES: ReadonlySet<string> = new Set(['board'])
/** Transition kinds that need `r` 1 (`e_mergeOid`): merge, draft, ready. */
export const WRITER_TRANSITION_KINDS: ReadonlySet<number> = new Set([13, 14, 15])
/**
 * Event kinds that need `r` 1 (`t_triageKinds`): retarget, review dismiss, head update, pin,
 * unpin, policy bypass.
 */
export const WRITER_EVENT_KINDS: ReadonlySet<number> = new Set([8, 15, 16, 19, 20, 23])
/**
 * Event kinds a client convention keeps from triage though consensus admits them: a CI re-run
 * request (26, `ci-rerun.ts`) and a publication date (28, `embargo.ts`), which no reader counts
 * from triage, and a request to a bot (27, `agent-request.ts`), whose askers are writers or
 * maintainers. Parity: forge-core `members::CLIENT_WRITER_EVENT_KINDS`.
 */
export const CLIENT_WRITER_EVENT_KINDS: ReadonlySet<number> = new Set([26, 27, 28])

/** Whether `documentType` carries `r` (its gate proves the writer document's role). */
export function isRoleGated(documentType: string): boolean {
  return PUSH_GATED_TYPES.has(documentType) || TRIAGE_GATED_TYPES.has(documentType) || WRITER_GATED_TYPES.has(documentType)
}

/** A write the signer's role cannot make: refused before signing. */
export class RoleRefusedError extends Error {
  constructor(
    readonly role: Role,
    what: string,
  ) {
    super(`your role on this repo is ${role}: ${ROLE_NOUN[role]} cannot ${what}`)
    this.name = 'RoleRefusedError'
  }
}

function intOf(v: unknown): number | null {
  if (typeof v === 'number') return v
  if (typeof v === 'bigint') return Number(v)
  return null
}

const EVENT_WHAT: Readonly<Record<number, string>> = {
  8: 'change a pull request’s base branch',
  15: 'dismiss a review',
  16: 'update a pull request’s head',
  19: 'pin a conversation',
  20: 'unpin a conversation',
  23: 'record a policy bypass',
  26: 're-run checks',
  27: 'ask a bot to work on something',
}

const TRANSITION_WHAT: Readonly<Record<number, string>> = {
  13: 'merge a pull request',
  14: 'convert a pull request to a draft',
  15: 'mark a pull request ready for review',
}

/**
 * The `r` a write of `documentType` holding `data` claims, by a signer whose best current role
 * is `role` (null: holds no membership document: the owner without one, a runner, or a stranger,
 * whom consensus judges by its other operands). Null for a type that carries no `r`.
 *
 * - push class and `checkRun`: 1; refused for triage and reader;
 * - `board`: 1; refused for triage and reader (boards.md §5.1);
 * - an author's transition (`asAuthor` > 0): 1;
 * - a maintainer, a role-1 writer, or no membership: 1;
 * - triage: 2, refused for the writer-only transition and event kinds;
 * - reader, and a bot (role 4, mainnet; it pushes only under a maintainer's grant, phase 4C):
 *   refused (parity: forge-core `require_role`, where a bot ranks below triage).
 *
 * @throws RoleRefusedError when consensus would refuse the write for the signer's role.
 */
export function claimedRole(documentType: string, data: Readonly<Record<string, unknown>>, role: Role | null): 1 | 2 | null {
  if (!isRoleGated(documentType)) return null
  if (PUSH_GATED_TYPES.has(documentType)) {
    if (role === 'triage' || role === 'reader' || role === 'bot') throw new RoleRefusedError(role, documentType === 'checkRun' ? 'post check runs' : 'push')
    return 1
  }
  if (WRITER_GATED_TYPES.has(documentType)) {
    if (role === 'triage' || role === 'reader' || role === 'bot') throw new RoleRefusedError(role, 'create, edit, close or delete boards')
    return 1
  }
  if (documentType === 'transition' && (intOf(data['asAuthor']) ?? 0) > 0) return 1
  if (role === null || role === 'maintainer' || role === 'writer') return 1
  const kind = intOf(data['kind'])
  if (role === 'reader' || role === 'bot') {
    const what =
      documentType === 'transition'
        ? 'change its state as a member (only as the author of your own issue or pull request)'
        : documentType === 'event'
          ? 'label, assign, or otherwise change issues and pull requests as a member'
          : documentType === 'card'
            ? 'move, add or archive items on a board'
            : `define ${documentType}s`
    throw new RoleRefusedError(role, what)
  }
  if (documentType === 'transition' && kind !== null && WRITER_TRANSITION_KINDS.has(kind)) {
    throw new RoleRefusedError(role, TRANSITION_WHAT[kind] as string)
  }
  if (documentType === 'event' && kind !== null && (WRITER_EVENT_KINDS.has(kind) || CLIENT_WRITER_EVENT_KINDS.has(kind))) {
    throw new RoleRefusedError(role, EVENT_WHAT[kind] as string)
  }
  return 2
}

/**
 * Why a member of `role` cannot `what` (a tooltip or a note beside a hidden or disabled control),
 * or null for a role this does not limit: one that has `cap`, the capability the control needs
 * (QW4-009: triage, who define labels, were told they couldn't), or a maintainer, a writer, or no
 * membership, which other notes cover.
 */
export function roleLimit(role: Role | null | undefined, cap: keyof Capabilities, what: string): string | null {
  if (role !== 'triage' && role !== 'reader' && role !== 'bot') return null
  if (capabilitiesOf(role)[cap]) return null
  return `Your role here is ${role}: ${ROLE_NOUN[role]} can't ${what}.`
}

/**
 * Whether `role` may write a member `event` of numeric `kind` (else the author's `authorEvent`, or
 * nothing): a maintainer or writer any kind, a triage member any but {@link WRITER_EVENT_KINDS}
 * (moderation's hide and unhide stay a maintainer's, proved by `asMaintainer`), a reader none.
 */
export function memberMayWriteEvent(role: Role | null | undefined, kind: number): boolean {
  if (role === 'maintainer' || role === 'writer') return true
  return role === 'triage' && !WRITER_EVENT_KINDS.has(kind) && !CLIENT_WRITER_EVENT_KINDS.has(kind) && kind !== 24 && kind !== 25
}
