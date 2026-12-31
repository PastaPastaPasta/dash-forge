'use client'

/**
 * PrivateMembers — Settings → Members for a private repo (`ux-dx-spec.md` §9,
 * `docs/security/private-repos.md` §5.5, §9):
 *
 * - the list with roles, and "key epoch 3 · rotated 2 d ago by alice" from the current anchor;
 * - Add member: the identity's usable ENCRYPTION key is checked first (none: Add stays disabled
 *   with the spec's message); then the membership document and a wrap of the current epoch, the
 *   cost of both shown before signing;
 * - Remove member: the spec's warning, then delete → rotate (wraps for every remaining member,
 *   self first, then the new anchor), its cost (remaining members + 1) shown before confirming;
 * - Change role: the member's document replaced, as on a public repo. Between Read, Triage and
 *   Write the key stays (they stay a member); from Maintain it rotates, and to Bot away from them.
 *
 * Only the owner creates or deletes membership documents (consensus enforces it); a rotation
 * needs the current key in this browser.
 */

import { Ticked } from '@/components/ui/ticked'
import { PrivateSettingsLink } from '@/components/private-settings-link'
import { useEffect, useMemo, useState } from 'react'
import { KeyRound } from 'lucide-react'
import type { RepoHome } from '@/lib/view'
import { plural, timeAgo } from '@/lib/view'
import { ConsentMissingError, changeMemberRole, readMembershipsFresh, repoContractIds } from '@/lib/repo'
import { ConsentCheck, CopyInviteButton, Invitations, mayAdd, useInviteAccepted } from '@/components/repo/invite-banner'
import { markInviteHandled } from '@/lib/view/home-invites'
import { forgetRoleChange, withRoleChange } from '@/lib/view/role-changes'
import { useDpnsName } from '@/hooks/use-dpns-name'
import { ROLE_LABEL, addBotText, grantableRoles, holdsMembersKey, membershipTitle } from '@/lib/rules/roles'
import { namedAction } from '@/lib/spend-toast'
import { noEncryptionKeyMessage } from '@/lib/auth/encryption-key'
import type { Role } from '@/lib/rules/v2'
import { memberDocOf } from '@/lib/repo'
import { RoleBadge, RolePicker, RoleSummary } from '@/components/repo/role-picker'
import {
  addMemberCost,
  addPrivateMember,
  hasUsableEncryptionKey,
  keyedRoleChangeCost,
  planRotation,
  precheckAdd,
  removalEffect,
  type PrivateWriteContext,
  type RemovalEffect,
  removalCost,
  removePrivateMember,
  type RotationPlan,
  type RotationStep,
  chainFrom,
  vanishing,
} from '@/lib/repo/private-members'
import type { PrivateSession } from '@/lib/repo/private-session'
import { useAuth } from '@/contexts/auth-context'
import { useAsync } from '@/hooks/use-async'
import { usePersonInput } from '@/hooks/use-person-input'
import { usePrivateWrite } from '@/hooks/use-private-write'
import { useBotRole } from '@/hooks/use-bot-role'
import { postKeysToasts } from '@/lib/repo/bot-keys'
import { ResolvedPerson } from '@/components/repo/resolved-person'
import { useSdk } from '@/hooks/use-sdk'
import { useWriteGuard } from '@/hooks/use-write-guard'
import type { ForgeContractKind } from '@/lib/deployments'
import { writeContractKind } from '@/lib/layout'
import { DOC } from '@/lib/repo'
import { previewDelete } from '@/lib/sdk'
import { Author } from '@/components/author'
import { OwnerAuthor } from '@/components/org/owner-author'
import { Button } from '@/components/ui/button'
import { RowMenu } from '@/components/ui/row-menu'
import { Field, Input } from '@/components/ui/input'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { MemberEnvOutcomeView, MemberEnvPlanView, useMemberEnvFlow } from '@/components/repo/member-env-plan'
import type { MemberChange } from '@/lib/env/member-change'
import { shortId } from '@/lib/utils'

/** The contracts adding `role` writes to: the member row (forge-core) and, for a key holder, its key share (a repoKey). */
function addContracts(repo: RepoHome['repo'], role: Role): ForgeContractKind[] {
  return holdsMembersKey(role) ? ['core', writeContractKind(repo.forge, DOC.repoKey)] : ['core']
}

/** What the role change dialog says, for what the change does to the key. */
export function roleChangeText(name: string, from: Role, to: Role): string {
  const swap = `Changes ${name}'s access from ${ROLE_LABEL[from]} to ${ROLE_LABEL[to]}. They don't need to accept again.`
  if (to === 'bot') return `${swap} A bot doesn't hold the repo key, so the key rotates and ${name} can't read what is written next, except their own posts.`
  if (from === 'maintainer') return `${swap} The repo key rotates, because keys they handed out as a maintainer stop counting, and ${name} gets the new key too.`
  if (from === 'bot') return `${swap} They get the repo key, so they can read this repo. Their members-only posts as a bot can't be read any more.`
  return swap
}

/** What the remove dialog says, for what the removal will do. */
function removalText(effect: RemovalEffect, name: string, role: Role, kept: Role | null): string {
  if (role === 'bot') return `Removes ${name}, a bot. The repo key doesn't change, and nobody can read ${name}'s members-only posts any more.`
  if (effect === 'none') return `Removes ${name}'s ${role} role. They stay a maintainer, so the repo key does not change.`
  if (effect === 'rotate-keep') {
    return `Removes ${name}'s ${role} role; they stay a ${kept ?? 'member'}. The repo key rotates, because keys they handed out as a maintainer stop counting, and ${name} gets the new key too.`
  }
  return removeWarning(name)
}

/** The spec's removal warning, verbatim, with the member's name. */
function removeWarning(name: string): string {
  return `Removing ${name} rotates the repo key. New pushes, issues and comments will be unreadable to ${name}. Everything ${name} could already read stays readable to ${name} — encryption can't take back what was shared.`
}

function stepText(s: RotationStep): string {
  switch (s.kind) {
    case 'deleted':
      return 'Membership deleted.'
    case 'waiting':
      return `Waiting for ${s.what}…`
    case 'wrapped':
      return `Key for epoch ${s.epoch} handed to ${shortId(s.identity)}.`
    case 'anchored':
      return `Key epoch ${s.epoch} is in effect.`
    case 'burned':
      return `Key epoch ${s.epoch} had already reached a removed member: closed as chain-only.`
    case 'lost':
      return `Another maintainer set key epoch ${s.epoch} first; their key is in effect.`
    case 'reanchored':
      return `Key epoch ${s.epoch} re-anchored under your name.`
    case 'postKeys':
      return postKeysToasts(s.sent).map((t) => `${t.title}.`).join(' ')
  }
}

export function PrivateMembers({
  home,
  session,
  invitee = '',
  onMaintainer,
}: {
  home: RepoHome
  session: PrivateSession
  invitee?: string
  /** `member` became (`now`) or stopped being a maintainer: the owner's shared storage follows. */
  onMaintainer?: (member: string, now: boolean) => void
}): JSX.Element {
  const { sdk, ready, network } = useSdk(repoContractIds(home.repo))
  const { identity } = useAuth()
  const guard = useWriteGuard()
  const write = usePrivateWrite(home.repo)
  const repo = home.repo
  const isOwner = identity === repo.ownerId
  // Bot is offered only where the registered contract admits it (never on sakura's live set).
  const bots = useBotRole(repo.forge)
  const current = session.resolution.currentEpoch
  const anchor = current === null ? undefined : session.anchors.get(current)

  const [memberId, setMemberId] = useState('')
  const [role, setRole] = useState<Role>('writer')
  // The identity an add was refused for because they had not accepted the invitation (RC1 R-06).
  const [awaiting, setAwaiting] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [asked, setRemoving] = useState<{ member: string; role: Role } | null>(null)
  // The role they hold now: a change made just before may have landed since the row was drawn.
  const removing = useMemo(() => {
    if (asked === null) return null
    const row = session.members.find((m) => m.identity === asked.member && memberDocOf(m.role) === memberDocOf(asked.role))
    return row === undefined || row.role === asked.role ? asked : { member: asked.member, role: row.role }
  }, [asked, session.members])
  // The member row whose role picker is open (`role:identity`), and the change its confirm asks about.
  const [picking, setPicking] = useState<string | null>(null)
  const [changing, setChanging] = useState<{ member: string; role: Role; to: Role } | null>(null)
  const [steps, setSteps] = useState<string[]>([])

  // The typed text is an identity id, or a DPNS name looked up once typing pauses (an unknown one is refused).
  const person = usePersonInput(memberId)
  const trimmed = person.id ?? ''
  // Environments (DESIGN §4.5, D34): an add or a removal saves the ones whose people it changes
  // again, planned and priced before signing, made around the change.
  const envChange: MemberChange | null = adding
    ? { kind: 'grant', member: trimmed, role }
    : removing !== null
      ? { kind: 'revoke', member: removing.member, role: removing.role }
      : changing !== null
        ? { kind: 'change', ...changing }
        : null
  const envFlow = useMemberEnvFlow(home, envChange, removing !== null && holdsMembersKey(removing.role))
  const planned = (): PrivateWriteContext | null => (write.context === null ? null : { ...write.context, environmentsPlanned: envFlow.envsPlanned })
  const idError = person.error
  const keyCheck = useAsync(
    () => hasUsableEncryptionKey(sdk!, repo.forge, trimmed),
    [ready, trimmed],
    { enabled: ready && sdk !== null && trimmed !== '' && idError === null },
  )
  const noKey = keyCheck.data === false
  // Whether they accepted, read before Add prices anything (QW4-036), as their key is.
  const consent = useInviteAccepted(repo, isOwner && trimmed !== '' && idError === null ? trimmed : null)
  // The confirms name the member as the page does: their DPNS name once read, else the short id.
  const addingName = useDpnsName(adding ? trimmed : '')
  const removingName = useDpnsName(removing?.member ?? '')
  const changingName = useDpnsName(changing?.member ?? '')
  const changeCost = (member: string, from: Role, to: Role): ReturnType<typeof keyedRoleChangeCost> => keyedRoleChangeCost(session, identity, member, from, to, repo.forge, write.context?.ops.keyIds ?? null)
  // "Add as …" on an accepted invitation (QW-075): as on a public repo, it opens the confirm, once
  // the form has checked the identity's encryption key (the add hands them the repo key). If they
  // have none, the form says so and nothing opens. Their acceptance is not read again: the
  // invitation is listed from it (and the add checks it before signing).
  const [pickedAdd, setPickedAdd] = useState<string | null>(null)
  useEffect(() => {
    if (pickedAdd === null) return
    // The field no longer holds the picked id (edited, or another pick): the pick is dropped.
    if (pickedAdd !== trimmed) {
      setPickedAdd(null)
      return
    }
    if (!keyCheck.settled) return
    setPickedAdd(null)
    if (keyCheck.data === true && guard.check(addMemberCost(role), addContracts(repo, role))) setAdding(true)
  }, [pickedAdd, trimmed, keyCheck.settled, keyCheck.data, guard, role, repo])

  const removalPlan = useMemo((): { plan: RotationPlan | null; error: string | null } => {
    if (removing === null || identity === null || write.context === null) return { plan: null, error: null }
    // Removing one role of someone who keeps the other rotates nothing (they stay a member).
    const effect = removalEffect(session.members, removing.member, removing.role)
    if (effect === 'none') return { plan: null, error: null }
    try {
      const exclude = effect === 'rotate-exclude' ? [removing.member] : []
      const from = chainFrom(session, removing.member, removing.role)
      return { plan: planRotation(session, identity, exclude, repo.forge, write.context.ops.keyIds, from), error: null }
    } catch (e) {
      return { plan: null, error: e instanceof Error ? e.message : String(e) }
    }
  }, [removing, identity, session, repo.forge.core, write.context])

  // A change that rotates the key says why it can't before anything is written, as a removal does.
  const changeError = useMemo((): string | null => {
    if (changing === null || identity === null || write.context === null) return null
    const leaves = changing.to === 'bot'
    if (changing.role !== 'maintainer' && !(leaves && holdsMembersKey(changing.role))) return null
    try {
      planRotation(session, identity, leaves ? [changing.member] : [], repo.forge, write.context.ops.keyIds, chainFrom(session, changing.member, changing.role))
      return null
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
  }, [changing, identity, session, repo.forge, write.context])

  // A change that failed after the maintainer role went (the key rotation, say) still took it away.
  const reportIfLeft = async (member: string): Promise<void> => {
    const rows = await readMembershipsFresh(sdk!, repo, network).catch(() => null)
    if (rows !== null && !rows.some((m) => m.identity === member && m.role === 'maintainer')) onMaintainer?.(member, false)
  }

  const locked = write.context === null
  // An add under a key someone left with is let through or refused, with the reason, by its own check.
  const cannotRead = session.resolution.writeEpoch === null && (current === null || !session.resolution.keys.has(current))

  return (
    <div className="space-y-3" data-testid="private-members">
      <div className="rounded-lg border border-anvil-200 dark:border-anvil-800">
        {session.members.map((m) => {
          const rowKey = `${m.role}:${m.identity}`
          return (
            <div key={rowKey} className="border-b border-anvil-100 px-4 py-2.5 last:border-b-0 dark:border-anvil-850" data-testid="member-row">
              <div className="flex items-center gap-3">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
                  {m.identity === repo.ownerId ? <OwnerAuthor ownerId={m.identity} link={false} /> : <Author identityId={m.identity} link={false} />}
                  <RoleBadge role={m.role} owner={m.identity === repo.ownerId} />
                </div>
                {m.identity !== repo.ownerId && isOwner ? (
                  <RowMenu
                    label={`Actions for ${shortId(m.identity)}`}
                    disabled={guard.disabledReason !== null || locked || !canChainFrom(session, m.identity, m.role)}
                    expanded={picking === rowKey}
                    items={[
                      { label: picking === rowKey ? 'Keep role' : 'Change role', onSelect: () => setPicking((p) => (p === rowKey ? null : rowKey)) },
                      {
                        label: 'Remove from repo',
                        destructive: true,
                        onSelect: () => {
                          setSteps([])
                          setRemoving({ member: m.identity, role: m.role })
                        },
                      },
                    ]}
                  />
                ) : null}
              </div>
              {picking === rowKey ? (
                <div className="mt-2">
                  <RolePicker
                    action
                    value={m.role}
                    visibility="private"
                    bots={bots}
                    exclude={grantableRoles('private', { bots }).filter(
                      (r) => r === m.role || session.members.some((o) => o.identity === m.identity && o.role !== m.role && memberDocOf(o.role) === memberDocOf(r)),
                    )}
                    disabled={guard.disabledReason !== null || locked}
                    onChange={(to) => {
                      if (guard.check(changeCost(m.identity, m.role, to), addContracts(repo, to))) setChanging({ member: m.identity, role: m.role, to })
                    }}
                  />
                  <p className="mt-1 text-[12px] text-anvil-500 dark:text-anvil-400">They don&apos;t need to accept again.</p>
                </div>
              ) : null}
            </div>
          )
        })}
      </div>

      {isOwner ? (
        <div className="rounded-lg border border-anvil-200 p-4 dark:border-anvil-800">
          <h4 className="mb-2 text-dense font-medium">Add a member</h4>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="flex-1">
              <Field label="Identity ID or name" htmlFor="member-id">
                <Input id="member-id" value={memberId} onChange={(e) => setMemberId(e.target.value)} placeholder="Identity id or name.dash" className="font-mono" spellCheck={false} />
              </Field>
            </div>
            <RolePicker value={role} onChange={setRole} visibility="private" bots={bots} />
            {trimmed === '' || (idError === null && consent.accepted === false) ? (
              <CopyInviteButton repo={repo} role={role} />
            ) : (
            <Button
              variant="primary"
              disabled={idError !== null || keyCheck.data !== true || !mayAdd(consent) || guard.disabledReason !== null || locked || cannotRead}
              onClick={() => {
                if (guard.check(addMemberCost(role), addContracts(repo, role))) setAdding(true)
              }}
            >
              Add
            </Button>
            )}
          </div>
          <RoleSummary role={role} />
          {idError ? <p className="mt-1 text-[12px] text-danger-700 dark:text-danger-400">{idError}</p> : null}
          <ResolvedPerson person={person} />
          {noKey ? (
            <p className="mt-2 text-[12px] text-caution-700 dark:text-caution-400" data-testid="member-no-key">
              <Ticked text={noEncryptionKeyMessage(shortId(trimmed))} />
            </p>
          ) : null}
          {keyCheck.error ? <p className="mt-1 text-[12px] text-danger-700 dark:text-danger-400">Couldn&apos;t read that identity: {keyCheck.error}</p> : null}
          {awaiting !== trimmed ? <ConsentCheck identity={trimmed !== '' && idError === null ? trimmed : null} check={consent} /> : null}
          {locked ? (
            <p className="mt-2 text-[12px] text-anvil-500 dark:text-anvil-400">To add or remove members, add or unlock your encryption key in <PrivateSettingsLink />.</p>
          ) : null}
          <Invitations
            repo={repo}
            members={session.members}
            awaiting={awaiting}
            disabled={locked}
            role={role}
            focus={invitee}
            onPick={(id, r) => {
              // The add runs through the form: it checks their encryption key and hands them the key.
              setMemberId(id)
              setRole(r)
              setPickedAdd(id.trim())
            }}
          />
        </div>
      ) : (
        <p className="text-[12px] text-anvil-500 dark:text-anvil-400">Only the owner can add or remove members.</p>
      )}

      <ConfirmDialog
        open={adding}
        onClose={() => setAdding(false)}
        title={role === 'bot' ? 'Add a bot' : `Add with ${ROLE_LABEL[role]} access`}
        toast={namedAction(membershipTitle('grant', role))}
        description={
          role === 'bot'
            ? addBotText(addingName ?? shortId(trimmed))
            : `Gives ${addingName ?? shortId(trimmed)} ${ROLE_LABEL[role]} access and shares the repo's key with them.${role === 'reader' ? ' With Read access they can read the repo and its history, open issues and pull requests, and comment, but not push or approve.' : ''}`
        }
        cost={envFlow.cost(addMemberCost(role))}
        confirmLabel={envFlow.confirmLabel('Sign & add', 'add')}
        blocked={envFlow.blocked}
        onConfirm={async (intent) => {
          const context = planned()
          if (context === null) throw new Error('unlock with your encryption key first')
          try {
            await envFlow.run(async () => {
              await addPrivateMember(context, trimmed, role, intent)
            }, async () => {
              // what would refuse the add after a promotion's first saves, checked before any is made
              if (role === 'maintainer') await precheckAdd(context, trimmed, role)
            })
            if (identity !== null) void forgetRoleChange(network, identity, repo.repoId, trimmed)
            if (role === 'maintainer') onMaintainer?.(trimmed, true)
            setMemberId('')
            setAwaiting(null)
          } catch (e) {
            if (!(e instanceof ConsentMissingError)) throw e
            // Nothing was signed: the invitation is pending on them.
            setAwaiting(trimmed)
            setAdding(false)
            consent.recheck()
          } finally {
            write.done()
          }
        }}
      >
        <MemberEnvPlanView flow={envFlow} />
      </ConfirmDialog>
      <ConfirmDialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={removing === null ? 'Remove member' : `Remove ${ROLE_LABEL[removing.role]} access`}
        toast={removing === null ? undefined : namedAction(membershipTitle('revoke', removing.role))}
        description={
          removing === null
            ? ''
            : removalText(
                removalEffect(session.members, removing.member, removing.role),
                removingName ?? shortId(removing.member),
                removing.role,
                session.members.find((m) => m.identity === removing.member && m.role !== removing.role)?.role ?? null,
              )
        }
        cost={
          removalPlan.error !== null ? 'pending' : removing === null
            ? null
            : envFlow.cost(
                removalPlan.plan === null && memberDocOf(removing.role) === 'writer'
                  ? previewDelete(memberDocOf(removing.role))
                  : removalCost(session, identity ?? '', removing.member, removing.role, removalPlan.plan),
              )
        }
        confirmLabel={envFlow.confirmLabel('Sign & remove', 'remove')}
        blocked={removalPlan.error !== null
          ? <p className="text-dense text-danger-700 dark:text-danger-400" role="alert">{removalPlan.error}</p>
          : envFlow.blocked}
        onConfirm={async (intent) => {
          const context = planned()
          if (context === null || removing === null) throw new Error('unlock with your encryption key first')
          if (removalPlan.error !== null) throw new Error(removalPlan.error)
          const leaving = removing
          try {
            await envFlow.run(async () => {
              await removePrivateMember(context, leaving.member, leaving.role, intent, (s) => setSteps((prev) => [...prev, stepText(s)]))
            })
            if (identity !== null) {
              void markInviteHandled(network, identity, repo.repoId, leaving.member)
              void forgetRoleChange(network, identity, repo.repoId, leaving.member)
            }
            if (leaving.role === 'maintainer') onMaintainer?.(leaving.member, false)
          } catch (e) {
            if (leaving.role === 'maintainer') await reportIfLeft(leaving.member)
            throw e
          } finally {
            write.done()
          }
        }}
      >
        {removing?.role === 'maintainer' ? <VanishingNote session={session} leaving={removing.member} /> : null}
        {removing !== null && removalPlan.plan !== null && removalPlan.plan.unreachable.length > 0 ? (
          <p className="text-[12px] text-caution-700 dark:text-caution-400">
            {plural(removalPlan.plan.unreachable.length, 'remaining member')} {removalPlan.plan.unreachable.length === 1 ? 'has' : 'have'} no
            encryption key and won&apos;t get the new key.
          </p>
        ) : null}
        <MemberEnvPlanView flow={envFlow} />
      </ConfirmDialog>
      <ConfirmDialog
        open={changing !== null}
        onClose={() => setChanging(null)}
        title={changing === null ? 'Change role' : `Change to ${ROLE_LABEL[changing.to]} access`}
        toast={changing === null ? undefined : namedAction(membershipTitle('change', changing.to))}
        description={changing === null ? '' : roleChangeText(changingName ?? shortId(changing.member), changing.role, changing.to)}
        cost={changing === null ? null : changeError !== null ? 'pending' : envFlow.cost(changeCost(changing.member, changing.role, changing.to))}
        confirmLabel={envFlow.confirmLabel('Sign & change', 'change')}
        blocked={changeError !== null
          ? <p className="text-dense text-danger-700 dark:text-danger-400" role="alert">{changeError}</p>
          : envFlow.blocked}
        onConfirm={async (intent) => {
          const context = planned()
          if (context === null || changing === null) throw new Error('unlock with your encryption key first')
          if (changeError !== null) throw new Error(changeError)
          const { member, role: from, to } = changing
          try {
            await envFlow.run(
              async () => {
                await withRoleChange(network, repo.ownerId, repo.repoId, member, from, to, (removing) =>
                  changeMemberRole(context.sdk, context.auth, repo, member, from, to, intent, context.ops, context.environmentsPlanned, removing),
                )
              },
              async () => {
                if (to === 'maintainer') await precheckAdd(context, member, to)
              },
            )
            setPicking(null)
            if (from === 'maintainer' || to === 'maintainer') onMaintainer?.(member, to === 'maintainer')
          } catch (e) {
            if (from === 'maintainer') await reportIfLeft(member)
            throw e
          } finally {
            write.done()
          }
        }}
      >
        {changing?.role === 'maintainer' ? <VanishingNote session={session} leaving={changing.member} /> : null}
        <MemberEnvPlanView flow={envFlow} />
      </ConfirmDialog>
      <MemberEnvOutcomeView home={home} flow={envFlow} />
      <p className="flex items-center gap-1.5 text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="key-epoch">
        <KeyRound className="h-3.5 w-3.5 text-anvil-500 dark:text-anvil-400" aria-hidden />
        {current === null ? (
          'No repo key yet.'
        ) : (
          <>
            Repo key
            {anchor !== undefined && anchor.createdAt > 0 ? (
              <>
                {' '}
                {current === 0 ? 'created' : 'rotated'} {timeAgo(anchor.createdAt)} by <Author identityId={anchor.owner} link={false} />
              </>
            ) : null}{' '}
            · epoch {current}
          </>
        )}
      </p>
      {steps.length > 0 ? (
        <ol className="space-y-0.5 text-[12px] text-anvil-500 dark:text-anvil-400" aria-live="polite">
          {steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
      ) : null}
    </div>
  )
}

/** The key epochs a maintainer's removal drops (§5.3), and the members who stay and lose them. */
function VanishingNote({ session, leaving }: { session: PrivateSession; leaving: string }): JSX.Element | null {
  const { epochs, losing } = vanishing(session, leaving)
  if (epochs.length === 0) return null
  return (
    <p className="text-[12px] text-caution-700 dark:text-caution-400" data-testid="removal-vanishing">
      Key epoch {epochs.join(', ')} was set by {shortId(leaving)} and no other maintainer holds it: it goes with their role, and anything
      written under it becomes unreadable
      {losing.length > 0 ? (
        <>
          , also to{' '}
          {losing.map((id, i) => (
            <span key={id}>
              {i > 0 ? ', ' : ''}
              <Author identityId={id} link={false} />
            </span>
          ))}
        </>
      ) : null}
      .
    </p>
  )
}

/** Whether this browser can read the epoch the rotation after removing `role` from `member` chains from. */
function canChainFrom(session: PrivateSession, member: string, role: Role): boolean {
  const from = chainFrom(session, member, role)
  return from !== null && session.resolution.keys.has(from)
}
