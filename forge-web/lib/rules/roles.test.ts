import { describe, expect, it } from 'vitest'

import {
  RoleRefusedError,
  capabilitiesOf,
  claimedRole,
  addBotText,
  grantableRoles,
  holdsMembersKey,
  isBotOnly,
  ROLE_LABEL,
  ROLE_SUMMARY,
  verdictRefusal,
  isRoleGated,
  memberMayWriteEvent,
  membershipTitle,
  memberRoleLabel,
  roleLimit,
  whoCan,
  writerRoleOf,
} from './roles'
import type { Role } from './v2'

describe('writerRoleOf (read tolerant)', () => {
  it('absent or 1 is a writer, 2 triage, 3 reader, 4 a bot (mainnet); anything else grants nothing', () => {
    expect(writerRoleOf(undefined)).toBe('writer')
    expect(writerRoleOf(null)).toBe('writer')
    expect(writerRoleOf(1)).toBe('writer')
    expect(writerRoleOf(2n)).toBe('triage')
    expect(writerRoleOf(3)).toBe('reader')
    expect(writerRoleOf(0)).toBeNull()
    expect(writerRoleOf(4)).toBe('bot')
    expect(writerRoleOf(5)).toBeNull()
    expect(writerRoleOf('writer')).toBeNull()
  })
})

describe('claimedRole: the r a gated write carries', () => {
  const roles: (Role | null)[] = ['maintainer', 'writer', 'triage', 'reader', null]
  const claim = (type: string, data: Record<string, unknown>, role: Role | null): number | null | 'refused' => {
    try {
      return claimedRole(type, data, role)
    } catch (e) {
      if (e instanceof RoleRefusedError) return 'refused'
      throw e
    }
  }

  it('carries none on an ungated type, whatever the role', () => {
    for (const role of roles) for (const type of ['issue', 'comment', 'review', 'protectedRefUpdate', 'authorEvent', 'policy']) expect(claim(type, {}, role)).toBeNull()
    expect(isRoleGated('refUpdate')).toBe(true)
    expect(isRoleGated('protectedRefUpdate')).toBe(false)
  })

  it('push class and check runs: 1 for maintainers, writers and non-members (runners, the owner); refused for triage and readers', () => {
    for (const type of ['refUpdate', 'packManifest', 'chunk', 'checkRun']) {
      expect(roles.map((role) => claim(type, {}, role))).toEqual([1, 1, 'refused', 'refused', 1])
    }
  })

  it('label and milestone: 1 for maintainers and writers, 2 for triage, refused for readers', () => {
    for (const type of ['label', 'milestone']) expect(roles.map((role) => claim(type, {}, role))).toEqual([1, 1, 2, 'refused', 1])
  })

  it('boards (UPDATE-3): a board claims 1 and is refused for triage and readers; a card is triage-gated', () => {
    expect(roles.map((role) => claim('board', {}, role))).toEqual([1, 1, 'refused', 'refused', 1])
    expect(roles.map((role) => claim('card', {}, role))).toEqual([1, 1, 2, 'refused', 1])
    expect(isRoleGated('board') && isRoleGated('card')).toBe(true)
    expect(() => claimedRole('board', {}, 'triage')).toThrow(/a triage member cannot create, edit, close or delete boards/)
    expect(() => claimedRole('card', {}, 'reader')).toThrow(/a reader cannot move, add or archive items on a board/)
    expect(() => claimedRole('card', {}, 'bot')).toThrow(/a bot cannot/)
  })

  it('transition: triage closes, reopens and locks (2), never merges, drafts or readies; the author always claims 1', () => {
    for (const kind of [1, 2, 3, 4, 11, 12, 16, 17, 18, 19]) expect(roles.map((role) => claim('transition', { kind, asAuthor: 0 }, role))).toEqual([1, 1, 2, 'refused', 1])
    for (const kind of [13, 14, 15]) expect(roles.map((role) => claim('transition', { kind, asAuthor: 0 }, role))).toEqual([1, 1, 'refused', 'refused', 1])
    for (const kind of [1, 14, 15]) expect(roles.map((role) => claim('transition', { kind, asAuthor: 7 }, role))).toEqual([1, 1, 1, 1, 1])
  })

  it('event: triage writes its kinds (2), never 8, 15, 16, 19, 20 or 23; a reader none', () => {
    for (const kind of [4, 5, 6, 7, 11, 12, 13, 14, 17, 18]) expect(roles.map((role) => claim('event', { kind }, role))).toEqual([1, 1, 2, 'refused', 1])
    for (const kind of [8, 15, 16, 19, 20, 23]) expect(roles.map((role) => claim('event', { kind: BigInt(kind) }, role))).toEqual([1, 1, 'refused', 'refused', 1])
  })

  it('says why, naming the role', () => {
    expect(() => claimedRole('refUpdate', {}, 'triage')).toThrow('your role on this repo is triage: a triage member cannot push')
    expect(() => claimedRole('transition', { kind: 13, asAuthor: 0 }, 'triage')).toThrow(/cannot merge a pull request/)
    expect(() => claimedRole('event', { kind: 4 }, 'reader')).toThrow(/^your role on this repo is reader: a reader cannot/)
  })

  it('refuses a bot (role 4) every role-gated write as a member, as forge-core require_role does', () => {
    expect(() => claimedRole('refUpdate', {}, 'bot')).toThrow(/a bot cannot push/)
    expect(() => claimedRole('label', { name: 'x' }, 'bot')).toThrow(/a bot cannot/)
    expect(() => claimedRole('event', { kind: 4 }, 'bot')).toThrow(/a bot cannot/)
    // Its own issue's transition goes through the author operand.
    expect(claimedRole('transition', { kind: 2, asAuthor: 1 }, 'bot')).toBe(1)
    expect(roleLimit('bot', 'canLabel', 'add labels')).toMatch(/Your role here is bot/)
  })
})

describe('capabilitiesOf', () => {
  it('triage: close, lock, label, assign, milestone, request reviews, resolve; nothing that needs role 1', () => {
    const t = capabilitiesOf('triage')
    expect([t.canCloseReopen, t.canLock, t.canLabel, t.canAssign, t.canMilestone, t.canRequestReview, t.canResolve]).toEqual(Array(7).fill(true))
    expect([t.canPush, t.canMerge, t.canDraftReady, t.canDismiss, t.canRetarget, t.canPin, t.canPostChecks, t.canRerunChecks, t.canBypass, t.canManageSettings]).toEqual(Array(10).fill(false))
  })

  it('a reader and a non-member: no member writes', () => {
    for (const role of ['reader', null, undefined] as const) expect(Object.values(capabilitiesOf(role)).every((v) => v === false)).toBe(true)
  })

  it('a writer: everything but bypass and settings; a maintainer: everything', () => {
    const w = capabilitiesOf('writer')
    expect(w.canPush && w.canMerge && w.canDraftReady && w.canDismiss && w.canPin && w.canPostChecks && w.canRerunChecks && w.canCloseReopen).toBe(true)
    expect([w.canBypass, w.canManageSettings]).toEqual([false, false])
    expect(Object.values(capabilitiesOf('maintainer')).every((v) => v === true)).toBe(true)
  })

  it('agrees with claimedRole: a capability a role lacks is a write it is refused', () => {
    const t = capabilitiesOf('triage')
    expect(t.canPush).toBe(false)
    expect(() => claimedRole('packManifest', {}, 'triage')).toThrow(RoleRefusedError)
    expect(t.canPin).toBe(false)
    expect(() => claimedRole('event', { kind: 19 }, 'triage')).toThrow(RoleRefusedError)
    expect(t.canLabel).toBe(true)
    expect(claimedRole('event', { kind: 4 }, 'triage')).toBe(2)
  })

  it('a CI re-run request (kind 26): consensus admits triage, the convention does not', () => {
    expect(capabilitiesOf('triage').canRerunChecks).toBe(false)
    expect(() => claimedRole('event', { kind: 26 }, 'triage')).toThrow(/cannot re-run checks/)
    expect(claimedRole('event', { kind: 26 }, 'writer')).toBe(1)
    expect(claimedRole('event', { kind: 26 }, 'maintainer')).toBe(1)
    expect(memberMayWriteEvent('triage', 26)).toBe(false)
    expect(memberMayWriteEvent('writer', 26)).toBe(true)
  })
})

describe('memberMayWriteEvent', () => {
  it('triage writes its kinds as a member; a writer-only kind or a hide goes elsewhere', () => {
    expect(memberMayWriteEvent('triage', 13)).toBe(true)
    expect(memberMayWriteEvent('triage', 16)).toBe(false)
    expect(memberMayWriteEvent('triage', 24)).toBe(false)
    expect(memberMayWriteEvent('writer', 16)).toBe(true)
    expect(memberMayWriteEvent('reader', 13)).toBe(false)
    expect(memberMayWriteEvent(null, 13)).toBe(false)
  })
})

describe('holdsMembersKey', () => {
  it('every human role holds the members key, readers included (DESIGN §3.5)', () => {
    for (const role of ['maintainer', 'writer', 'triage', 'reader'] as const) expect(holdsMembersKey(role)).toBe(true)
  })
})

describe('isBotOnly', () => {
  it('is a Bot row and no human one', () => {
    const row = (identity: string, role: Role) => ({ identity, role, createdAt: 1 })
    expect(isBotOnly([row('a', 'bot')], 'a')).toBe(true)
    expect(isBotOnly([row('a', 'bot'), row('a', 'maintainer')], 'a')).toBe(false)
    expect(isBotOnly([row('b', 'bot')], 'a')).toBe(false)
    expect(isBotOnly([], 'a')).toBe(false)
  })
})

describe('role words (DESIGN §10)', () => {
  it('names the roles as GitHub does, with the picker help lines', () => {
    expect(grantableRoles('public').map((r) => ROLE_LABEL[r])).toEqual(['Read', 'Triage', 'Write', 'Maintain'])
    expect(ROLE_SUMMARY.reader).toBe("Can read members-only content and comment. Can't push or approve.")
    expect(ROLE_SUMMARY.triage).toBe('Can also close, label and assign.')
    // A protected branch (the default branch, by default) moves only by a maintainer.
    expect(ROLE_SUMMARY.writer).toBe('Can also approve pull requests, and push and merge to unprotected branches.')
  })

  it("names the owner's own maintainer row Owner, and every other row by its role (the rail and Settings alike)", () => {
    expect(memberRoleLabel('maintainer', true)).toBe('Owner')
    expect(memberRoleLabel('maintainer', false)).toBe('Maintain')
    expect(memberRoleLabel('writer', true)).toBe('Write')
    expect(memberRoleLabel('writer', false)).toBe('Write')
  })
})

describe('verdictRefusal: only Write and Maintain approve or request changes', () => {
  it('refuses Read and Triage, never a comment, an approver or a non-member', () => {
    expect(verdictRefusal('reader', 'approve')).toBe('Only people with Write access or more can approve.')
    expect(verdictRefusal('triage', 'requestChanges')).toBe('Only people with Write access or more can request changes.')
    expect(verdictRefusal('reader', 'comment')).toBeNull()
    expect(verdictRefusal('writer', 'approve')).toBeNull()
    expect(verdictRefusal('maintainer', 'requestChanges')).toBeNull()
    expect(verdictRefusal(null, 'approve')).toBeNull()
  })
})

describe('grantableRoles and roleLimit', () => {
  it('offers every role, a reader included, on public and private repos', () => {
    expect(grantableRoles('public')).toEqual(['reader', 'triage', 'writer', 'maintainer'])
    expect(grantableRoles('private')).toEqual(['reader', 'triage', 'writer', 'maintainer'])
  })

  it('offers Bot only where the registered contract admits it (never on a contract whose writer.role stops at 3)', () => {
    expect(grantableRoles('public', { bots: false })).not.toContain('bot')
    expect(grantableRoles('public', { bots: true })).toEqual(['reader', 'triage', 'writer', 'maintainer', 'bot'])
    expect(grantableRoles('private', { bots: true })).toContain('bot')
    // a bot is never a key holder (L4)
    expect(holdsMembersKey('bot')).toBe(false)
  })

  it("says Bot's help line and its Add text as DESIGN §10 does", () => {
    expect(ROLE_SUMMARY.bot).toBe(
      "An automated account. It can post comments and reviews. It can't approve or merge, it pushes only to branches a maintainer allows, and it reads members-only content only when someone asks it to. To report checks it also needs to be added as a CI runner.",
    )
    expect(addBotText('@ci-bot')).toBe(
      "Add @ci-bot as a bot? It will be able to post comments and reviews in this repo. It can't approve or merge, push unless a maintainer allows it, or read members-only content on its own. @ci-bot must accept.",
    )
  })

  it('explains a limit to triage and readers only', () => {
    expect(roleLimit('triage', 'canMerge', 'merge pull requests')).toBe("Your role here is triage: a triage member can't merge pull requests.")
    expect(roleLimit('reader', 'canLabel', 'label issues')).toBe("Your role here is reader: a reader can't label issues.")
    expect(roleLimit('writer', 'canMerge', 'x')).toBeNull()
    expect(roleLimit(null, 'canMerge', 'x')).toBeNull()
    // QW4-009: no limit for a role that has the capability.
    expect(roleLimit('triage', 'canLabel', 'create or edit labels')).toBeNull()
  })
})

describe('whoCan: copy names every role the table lets act (QW4-032)', () => {
  it('names triage wherever triage can act, and only there', () => {
    expect(whoCan('canLabel')).toBe('maintainers, writers and triage members')
    expect(whoCan('canLock', 'one')).toBe('a maintainer, writer or triage member')
    expect(whoCan('canMilestone')).toBe('maintainers, writers and triage members')
    expect(whoCan('canMerge')).toBe('maintainers and writers')
    expect(whoCan('canPin', 'one')).toBe('a maintainer or writer')
    expect(whoCan('canManageSettings')).toBe('maintainers')
    expect(whoCan('canManageSettings', 'one')).toBe('a maintainer')
  })
})

describe('membershipTitle: a membership toast names the role (QW4-033)', () => {
  it('says the role granted, removed or changed to, not the document type', () => {
    expect(membershipTitle('grant', 'triage')).toBe('Added with Triage access')
    expect(membershipTitle('grant', 'writer')).toBe('Added with Write access')
    expect(membershipTitle('grant', 'maintainer')).toBe('Added with Maintain access')
    expect(membershipTitle('revoke', 'reader')).toBe('Read access removed')
    expect(membershipTitle('change', 'triage')).toBe('Changed to Triage access')
  })
})
