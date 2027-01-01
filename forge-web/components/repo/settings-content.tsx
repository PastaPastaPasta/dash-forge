'use client'

/**
 * SettingsContent — repo administration, GitHub-style: General (default branch, description,
 * topics), Branches (protected patterns, branch policy), Collaborators (the repo's
 * `maintainer` / `writer` documents), Storage, and the Danger zone (archive). Every write has a
 * pre-sign cost + confirm. Consensus is the real gate; the UI shows the controls and surfaces
 * the on-chain result. The config and policy sections live in `repo-settings-sections.tsx`.
 */

import { PrivateSettingsLink } from '@/components/private-settings-link'
import type { EncKeyContracts } from '@/lib/auth/encryption-key'
import { OrgManagesAccess, useOwnerKind } from '@/components/org/owner-chip'
import { useOrgRequester } from '@/components/org/use-org-requester'
import { onceSigned, requestSigners } from '@/lib/org/requests'
import { useOwnerName } from '@/components/org/owner-name'
import { changeRoleRequest, grantRequest, revokeRequest } from '@/lib/org/actions'
import { useEffect, useMemo, useRef, useState } from 'react'
import { repoHref, useParam } from '@/hooks/use-query-param'
import { ADD_SELF_PARAM, defaultAddRole } from '@/lib/org/repo-access'
import { Fingerprint } from 'lucide-react'
import type { RepoHome } from '@/lib/view'
import type { RepoRef } from '@/lib/repo'
import type { PrivateSession } from '@/lib/repo/private-session'
import { ConsentMissingError, changeMemberRole, findConsent, grantMember, invalidateMembers, memberDocOf, precheckMemberChange, readMembershipsCached, repoContractIds, revokeMember } from '@/lib/repo'
import { addMemberCost, keyedRoleChangeCost, planRotation, removalCost, removalEffect, roleChangeCost } from '@/lib/repo/private-members'
import { usePrivateWrite } from '@/hooks/use-private-write'
import { ResolvedPerson } from '@/components/repo/resolved-person'
import { AcceptSelfLink, ConsentCheck, CopyInviteButton, INVITE_PARAM, Invitations, mayAdd, useInviteAccepted } from '@/components/repo/invite-banner'
import { INVITEE_PARAM, markInviteHandled } from '@/lib/view/home-invites'
import { forgetRoleChange, withRoleChange } from '@/lib/view/role-changes'
import { useDpnsName } from '@/hooks/use-dpns-name'
import { MembersContentSetting, RemovalReads, useMembersKeyBlock } from '@/components/repo/audience'
import type { Membership, Role as MemberRole } from '@/lib/rules/v2'
import { NetworkBadge } from '@/components/ui/network-badge'
import { previewCreate, previewDelete } from '@/lib/sdk'
import { ROLE_LABEL, addBotText, grantableRoles, holdsMembersKey, membershipTitle } from '@/lib/rules/roles'
import { namedAction, type SpendActionLabels } from '@/lib/spend-toast'
import { RoleBadge, RolePicker, RoleSummary } from '@/components/repo/role-picker'
import { useWriteGuard } from '@/hooks/use-write-guard'
import { useSdk } from '@/hooks/use-sdk'
import { useAsync } from '@/hooks/use-async'
import { useBotRole } from '@/hooks/use-bot-role'
import { usePersonInput } from '@/hooks/use-person-input'
import { retryWhileMissing } from '@/lib/view/retry'
import { useAuth } from '@/contexts/auth-context'
import { Author } from '@/components/author'
import { EnforcedBy } from '@/components/ui/enforced-by'
import { Oid } from '@/components/ui/oid'
import { Button } from '@/components/ui/button'
import { Field, Input } from '@/components/ui/input'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { ErrorState, LoadingBlock } from '@/components/ui/states'
import { RepoStoragePolicy } from '@/components/storage/repo-storage-policy'
import { LOCAL_PUSHES_HINT, RepoShareDetails, RepoShareNotes, RotateCredentialsNote, StoppedShareLine, storageCardView } from '@/components/storage/repo-share-notes'
import { OwnerStorageUnsetLine } from '@/components/repo/merge-upload'
import { useRepoGrant, useRepoStorageShare, useStoppedShareNotice, type RepoShareState } from '@/hooks/use-repo-share'
import type { StopLine } from '@/lib/user-sync/maintainers'
import { useStorageConfig } from '@/hooks/use-storage-config'
import { useUserSyncStatus } from '@/hooks/use-user-sync'
import { PrivateMembers } from '@/components/repo/private-members'
import { MemberEnvOutcomeView, MemberEnvPlanView, useMemberEnvFlow } from '@/components/repo/member-env-plan'
import type { MemberChange } from '@/lib/env/member-change'
import { SettingsReadOnly } from '@/components/repo/settings-read-only'
import { PrivateRepoState } from '@/components/repo/private-repo-state'
import { WebhookSettings } from '@/components/repo/webhook-settings'
import { BanSettings } from '@/components/repo/ban-settings'
import { UnlockMore } from '@/components/auth/unlock-more'
import { useViewerRole } from '@/hooks/use-repo-chrome'
import { BranchSettings, Card, DangerZone, GeneralSettings, Section } from '@/components/repo/repo-settings-sections'
import { SettingsPane, SettingsShell, useSettingsSection } from '@/components/repo/settings-shell'
import { RowMenu } from '@/components/ui/row-menu'
import { shortId } from '@/lib/utils'

/** A Collaborators write awaiting its confirm; `change` (public repos) deletes `role`'s document, then adds `to`. */
type MemberAction =
  | { readonly kind: 'grant' | 'revoke'; readonly member: string; readonly role: MemberRole }
  | { readonly kind: 'change'; readonly member: string; readonly role: MemberRole; readonly to: MemberRole }

/** Whether the member list shows a change as made. */
function listShows(a: MemberAction, rows: readonly Membership[]): boolean {
  const holds = (role: MemberRole): boolean => rows.some((m) => m.identity === a.member && m.role === role)
  return a.kind === 'change' ? holds(a.to) && !holds(a.role) : holds(a.role) === (a.kind === 'grant')
}

const makesMaintainer = (a: MemberAction): boolean => (a.kind === 'grant' ? a.role : a.kind === 'change' ? a.to : null) === 'maintainer'

export function SettingsContent({ home, reload }: { home: RepoHome; reload: () => void }): JSX.Element {
  // QW-079: a private repo's settings are its members' (GitHub answers anyone else with a 404).
  // Without the key nothing here is true: its branches are encrypted names, so the page would
  // claim it has none. A signed-out visitor or an outsider sees what every other tab shows them;
  // a member whose tab holds only the signing key (`locked`), or no encryption key yet
  // (`no-key`), still gets the page and the way to open it.
  // No access resolved yet reads as an outsider, as RepoScaffold does.
  const access = home.private?.access ?? 'outsider'
  if (home.repo.visibility === 'private' && (access === 'signed-out' || access === 'outsider' || access === 'bot')) {
    return <PrivateRepoState repo={home.repo} addr={{ owner: home.repo.ownerId, name: home.repo.name }} access={access} />
  }
  return <RepoSettings home={home} repo={home.repo} reload={reload} />
}

/** What a role change to or from Bot does to the key to members-only content (nothing to say otherwise). */
function changeKeyText(from: MemberRole, to: MemberRole): string {
  if (to === 'bot' && holdsMembersKey(from)) {
    return " A bot doesn't get the key to members-only content, so the key changes and they can't read what is posted next. As a bot they get a key for their own members-only posts."
  }
  if (from === 'bot' && holdsMembersKey(to)) return " They get the key to members-only content too, so they can read it. Their members-only posts as a bot can't be read any more."
  return ''
}

/** The cost of a key-aware removal from a public repo with members-only content, when this tab can plan its rotation. */
function keyedRemovalCost(
  session: PrivateSession | null,
  self: string | null,
  member: string,
  role: MemberRole,
  forge: EncKeyContracts,
  heldKeyId: number | readonly number[] | null,
): ReturnType<typeof removalCost> | null {
  if (session === null || self === null || heldKeyId === null) return null
  try {
    const effect = removalEffect(session.members, member, role)
    const plan = effect === 'none' ? null : planRotation(session, self, effect === 'rotate-exclude' ? [member] : [], forge, heldKeyId)
    return removalCost(session, self, member, role, plan)
  } catch {
    return null
  }
}

/**
 * The repo's members (its current `maintainer` / `writer` documents — the
 * ACL consensus enforces), and the ids a CLI or SDK user needs. The owner adds a member by
 * creating their document and removes one by deleting it; consensus refuses anyone else.
 */
function RepoSettings({ home, repo, reload }: { home: RepoHome; repo: RepoRef; reload: () => void }): JSX.Element {
  const { sdk, ready, network } = useSdk(repoContractIds(repo))
  const { identity, signer } = useAuth()
  const guard = useWriteGuard()
  const org = useOrgRequester(repo.ownerId)
  const orgOwned = org.record !== null && repo.visibility === 'public'
  const orgKind = useOwnerKind(repo.ownerId)
  // The owner's row names an organization as the header does, from the same cached reads.
  const ownerName = useOwnerName(repo.ownerId).orgName
  const isOwner = identity === repo.ownerId || orgOwned
  const blockedByGuard = !orgOwned && guard.disabledReason !== null
  const viewer = useViewerRole(repo)
  const viewerRole = viewer.role
  // Bot is offered only where the registered contract admits it (never on sakura's live set).
  const bots = useBotRole(repo.forge)
  // The encryption key is in this browser, but this tab resumed with the signing key only: the
  // page's one unlock sits under Collaborators (Storage points to it).
  const locked = home.private?.access === 'locked'
  // A public repo with members-only content (stream 1F): adding, removing and changing members
  // shares or changes its key, through the key-aware flows with this tab's encryption key.
  const keyed = home.repo.visibility === 'public' && home.lane !== undefined && home.lane.access !== 'none'
  const laneSession = home.lane?.access === 'member' ? home.lane.session : null
  const write = usePrivateWrite(repo)
  const ops = write.context?.ops ?? null
  const members = useAsync<Membership[]>(
    () => readMembershipsCached(sdk!, repo, network),
    [ready, repo.repoId, network],
    { enabled: ready && sdk !== null },
  )
  const memberRows = members.data ?? []
  // Maintainers use the owner's storage (forge-user): the share and grants, and a removal's epoch.
  const share = useRepoStorageShare(repo)
  // Settings sync carries this choice to the identity's other devices: the hint says so only then.
  const syncKind = useUserSyncStatus().kind
  const syncOn = syncKind === 'synced' || syncKind === 'syncing'
  const repoGrant = useRepoGrant(repo)
  // A removed maintainer could have copied the shared credentials: say so once.
  const [rotate, setRotate] = useState(false)
  // The identity the owner tried to add before they accepted: the invite is pending on them.
  const [awaiting, setAwaiting] = useState<string | null>(null)
  // A change that was made but that the member list does not show yet.
  const [unlisted, setUnlisted] = useState<MemberAction | null>(null)
  // A member added to a repo with members-only content before they have an encryption key.
  const [noKeyYet, setNoKeyYet] = useState<string | null>(null)
  const [memberId, setMemberId] = useState('')
  // The role picked in the add form, or null for its default (Maintain for an org member adding themselves).
  const [pickedRole, setRole] = useState<MemberRole | null>(null)
  const [action, setAction] = useState<MemberAction | null>(null)
  // The member row whose role picker is open (`role:identity`).
  const [changing, setChanging] = useState<string | null>(null)
  // The typed text is an identity id, or a DPNS name looked up once typing pauses (an unknown one is refused).
  const person = usePersonInput(memberId)
  const idError = person.error
  // Whether the typed identity accepted, read before Add prices anything (QW4-036).
  const typed = person.id
  const role = pickedRole ?? defaultAddRole(orgOwned, typed, identity)
  // "Ask to be a maintainer" on an empty org-owned repo: the form starts on the signed-in member themselves.
  const addSelf = useParam(ADD_SELF_PARAM)
  const prefilled = useRef(false)
  useEffect(() => {
    if (prefilled.current || addSelf === '' || identity === null || addSelf !== identity) return
    prefilled.current = true
    setMemberId(addSelf)
  }, [addSelf, identity])
  const consent = useInviteAccepted(repo, isOwner && repo.visibility !== 'private' ? typed : null)
  // Where the signed-in member typed in accepts their own invitation (an org member adding themselves).
  const acceptHref = typed !== null && typed === identity ? `${repoHref('/repo/settings', { owner: repo.ownerId, name: repo.name }, { [INVITE_PARAM]: role, [ADD_SELF_PARAM]: typed })}#collaborators` : undefined
  // The home's "accepted your invitation" opens Members on that person's row.
  const invitee = useParam(INVITEE_PARAM)
  // The confirm names the member as the page does: their DPNS name once read, else the short id.
  const actionName = useDpnsName(action?.member ?? '')
  const who = (member: string): string => (member === action?.member && actionName ? actionName : shortId(member))
  // A key-aware change needs this tab's encryption key: offer the unlock instead of failing on it.
  const keyBlock = useMembersKeyBlock(keyed && action !== null, network)
  // Environments (DESIGN §4.5, D34): every member change saves the ones whose people it changes
  // again, planned and priced here before signing, made around the change.
  const envChange: MemberChange | null =
    action === null ? null : action.kind === 'change' ? { kind: 'change', member: action.member, role: action.role, to: action.to } : { kind: action.kind, member: action.member, role: action.role }
  const envFlow = useMemberEnvFlow(home, envChange, action?.kind === 'revoke' && keyed && holdsMembersKey(action.role))
  // A role change to or from Bot moves the key to members-only content: priced with it.
  const changeCost = (member: string, from: MemberRole, to: MemberRole): ReturnType<typeof keyedRoleChangeCost> =>
    keyedRoleChangeCost(keyed ? laneSession : null, identity, member, from, to, repo.forge, ops?.keyIds ?? null)
  // The organization signs the membership documents an owner would; it changes no keyed repo's members.
  const orgCost = (a: MemberAction | null) =>
    org.cost(
      a?.kind === 'change' ? 2 : 1,
      a === null ? previewCreate('writer') : a.kind === 'change' ? roleChangeCost(a.role, a.to) : a.kind === 'grant' ? previewCreate(memberDocOf(a.role)) : previewDelete(memberDocOf(a.role)),
    )
  const runOrgAction = async (intent: string): Promise<void> => {
    if (!action) return
    const a = action
    await org.submit(
      (s) => (a.kind === 'change' ? changeRoleRequest(s, repo, a.member, a.role, a.to) : a.kind === 'grant' ? grantRequest(s, repo, a.member, a.role) : revokeRequest(s, repo, a.member, a.role)),
      intent,
      orgCost(a),
    )
  }
  /** How this action ended: `sentOnly` when it was sent but the member list does not show it. Its own, as its toast may outlast it. */
  const outcome = useMemo(() => ({ of: action, sentOnly: false }), [action])
  const memberToast = (title: string): SpendActionLabels => ({ running: title, done: () => (outcome.sentOnly ? 'Change sent, not listed yet' : title) })
  /** Read the member list again for the change it did not show. */
  const checkList = async (): Promise<void> => {
    if (!sdk || unlisted === null) return
    invalidateMembers(repo, network)
    const rows = await readMembershipsCached(sdk, repo, network).catch(() => null)
    if (rows !== null && listShows(unlisted, rows)) {
      setUnlisted(null)
      if (makesMaintainer(unlisted)) share.afterAdd(unlisted.member)
    }
    members.reload()
  }
  const runAction = async (intent: string): Promise<void> => {
    if (orgOwned) return runOrgAction(intent)
    if (!sdk || !signer || !action) throw new Error('sign in to continue')
    const planned = envFlow.envsPlanned
    // their consent is gone or not given yet: nothing about the membership was signed
    let awaitingConsent = false
    const consentMissing = (e: unknown): never => {
      if (e instanceof ConsentMissingError) awaitingConsent = true
      throw e
    }
    setUnlisted(null)
    outcome.sentOnly = false
    try {
      await envFlow.run(async () => {
        if (action.kind === 'change') {
          const { member, role: from, to } = action
          const changed = await withRoleChange(network, repo.ownerId, repo.repoId, member, from, to, (removing) =>
            changeMemberRole(sdk, signer, repo, member, from, to, intent, ops, planned, removing),
          ).catch(consentMissing)
          setNoKeyYet(changed.keyShared === false ? action.member : null)
        } else if (action.kind === 'grant') {
          const granted = await grantMember(sdk, signer, repo, action.member, action.role, intent, ops, planned).catch(consentMissing)
          // a bot never gets the members key (it gets its key for members-only posts instead)
          setNoKeyYet(granted.keyShared === false && action.role !== 'bot' ? action.member : null)
        } else {
          await revokeMember(sdk, signer, repo, action.member, action.role, intent, ops, planned)
        }
      }, async () => {
        // what would refuse an add before signing, checked before any environment is saved first
        if (action.kind !== 'revoke' && action.member !== repo.ownerId && (await findConsent(sdk, repo, action.member)) === null) consentMissing(new ConsentMissingError(action.member))
        // a promotion's earlier key taking over an epoch refuses the add after the first saves: check it first, as dg does
        const to = action.kind === 'change' ? action.to : action.role
        if (action.kind !== 'revoke' && to === 'maintainer') await precheckMemberChange(sdk, signer, repo, action.member, to, ops)
      })
    } catch (e) {
      if (!awaitingConsent) throw e
      // The invitation is pending on them instead of an error.
      setAwaiting(action.member)
      setAction(null)
      if (action.kind === 'grant') consent.recheck()
      return
    }
    // Their consent stands after a removal: the home stops listing it as someone ready to join.
    if (action.kind === 'revoke' && identity !== null) {
      void markInviteHandled(network, identity, repo.repoId, action.member)
      void forgetRoleChange(network, identity, repo.repoId, action.member)
    }
    if (action.kind === 'change') {
      setChanging(null)
    } else if (action.kind === 'grant') {
      if (identity !== null) void forgetRoleChange(network, identity, repo.repoId, action.member)
      setAwaiting(null)
      setMemberId('')
    }
    // The members key changed hands: re-read the repo's key state (the page stays up meanwhile).
    if (keyed) write.done()
    // The write landed, but the node the next read hits may be a block behind: re-read until
    // the change shows (then it is what the cache holds), else keep the last answer.
    const done = action
    const confirmed = await retryWhileMissing(async () => {
      invalidateMembers(repo, network)
      return listShows(done, await readMembershipsCached(sdk, repo, network)) ? true : null
    }, 8)
    setUnlisted(confirmed === true ? null : done)
    outcome.sentOnly = confirmed !== true
    // A maintainer again, and it reads back: this tab grants them the owner's storage again.
    if (confirmed === true && makesMaintainer(done)) share.afterAdd(done.member)
    // Once the removal reads back: the owner's storage moves to a new epoch without them.
    if (done.role === 'maintainer' && (done.kind === 'revoke' || (done.kind === 'change' && done.to !== 'maintainer'))) {
      setRotate(await share.afterRemoval(done.member).catch(() => false))
    }
    // The notice under the list says what is left: the dialog closes without its "Done". Last, as a
    // dialog opened before this run ends would take its outcome.
    if (confirmed !== true) setAction(null)
    members.reload()
  }
  const maintainer = viewerRole === 'maintainer'
  const showDanger = maintainer || isOwner
  const section = useSettingsSection(viewerRole !== null && !maintainer && !isOwner ? 'collaborators' : 'general', (s) => s !== 'danger' || showDanger)
  const stopLine = useStoppedShareNotice(repo, section === 'storage')
  const memberManager = isOwner && repo.visibility !== 'private'
  // A member of the owning organization asks for changes to the details (General) and the members,
  // whose own description says so; every other pane stays a maintainer's.
  const orgMembersPane = orgOwned && identity !== null && !maintainer && section === 'collaborators'
  return (
    <SettingsShell addr={{ owner: repo.ownerId, name: repo.name }} active={section} showDanger={showDanger}>
      {(viewer.known || viewer.failed) && !orgMembersPane ? (
        <div className="mb-6">
          <SettingsReadOnly ownerId={repo.ownerId} role={viewerRole} org={orgOwned && section === 'general'} />
        </div>
      ) : null}

      <SettingsPane id="general" active={section}>
        <GeneralSettings home={home} maintainer={maintainer} owner={isOwner} onSaved={reload}>
          <PlatformDetails repo={repo} />
        </GeneralSettings>
      </SettingsPane>

      <SettingsPane id="branches" active={section}>
        <BranchSettings home={home} maintainer={maintainer} onSaved={reload} />
      </SettingsPane>

      <SettingsPane id="collaborators" active={section}>
      <Section
        id="collaborators"
        title="Members"
        description={
          orgOwned && org.record
            ? org.solo
              ? `${org.record.label} makes changes here at once and pays the fee.`
              : `Changes are requests: they take effect once ${requestSigners(org.record)} sign.`
            : 'People who can push, review or triage here. They join only after accepting an invitation.'
        }
      >
        {home.private?.access === 'member' ? (
          <PrivateMembers
            home={home}
            session={home.private.session}
            invitee={invitee}
            onMaintainer={(member, now) => {
              if (now) share.afterAdd(member)
              else void share.afterRemoval(member).then(setRotate, () => undefined)
            }}
          />
        ) : (
        <>
        {members.loading ? (
          <LoadingBlock label="Reading members" />
        ) : members.error ? (
          <ErrorState message={members.error} onRetry={members.reload} />
        ) : (
          <div className="rounded-lg border border-anvil-200 dark:border-anvil-800">
            {memberRows.length === 0 ? (
              <div className="px-4 py-6 text-center text-dense text-anvil-500 dark:text-anvil-400">
                No members. Nobody can push to this repo.
              </div>
            ) : (
              memberRows.map((m) => {
                const rowKey = `${m.role}:${m.identity}`
                return (
                  <div key={rowKey} className="border-b border-anvil-100 px-4 py-2.5 last:border-b-0 dark:border-anvil-850" data-testid="member-row">
                    <div className="flex items-center gap-3">
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
                        <Author identityId={m.identity} link={false} fallbackName={m.identity === repo.ownerId ? ownerName : null} />
                        <RoleBadge role={m.role} owner={m.identity === repo.ownerId} />
                      </div>
                      {m.identity !== repo.ownerId && memberManager ? (
                        <RowMenu
                          label={`Actions for ${shortId(m.identity)}`}
                          disabled={blockedByGuard}
                          expanded={changing === rowKey}
                          items={[
                            { label: changing === rowKey ? 'Keep role' : 'Change role', onSelect: () => setChanging((c) => (c === rowKey ? null : rowKey)) },
                            { label: 'Remove from repo', destructive: true, onSelect: () => setAction({ kind: 'revoke', member: m.identity, role: m.role }) },
                          ]}
                        />
                      ) : null}
                    </div>
                    {changing === rowKey ? (
                      <div className="mt-2">
                        <RolePicker
                          action
                          value={m.role}
                          visibility={repo.visibility}
                          bots={bots}
                          // Not the current role, nor a role whose document type they already hold in
                          // another row (a maintainer who is also a writer): the add would refuse it.
                          exclude={grantableRoles(repo.visibility, { bots }).filter(
                            (r) => r === m.role || memberRows.some((o) => o.identity === m.identity && o.role !== m.role && memberDocOf(o.role) === memberDocOf(r)),
                          )}
                          disabled={blockedByGuard}
                          onChange={(to) => {
                            if (orgOwned || guard.check(changeCost(m.identity, m.role, to))) setAction({ kind: 'change', member: m.identity, role: m.role, to })
                          }}
                        />
                        <p className="mt-1 text-[12px] text-anvil-500 dark:text-anvil-400">
                          They don&apos;t need to accept again.
                        </p>
                      </div>
                    ) : null}
                  </div>
                )
              })
            )}
          </div>
        )}
        {unlisted !== null && !listShows(unlisted, memberRows) ? (
          <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 text-dense text-anvil-700 dark:text-anvil-200" data-testid="member-unlisted">
            <span className="min-w-0 flex-1">
              {unlisted.kind === 'revoke'
                ? `${who(unlisted.member)}'s removal was sent, but this list doesn't show it yet.`
                : `${who(unlisted.member)}'s ${ROLE_LABEL[unlisted.kind === 'change' ? unlisted.to : unlisted.role]} access was sent, but this list doesn't show it yet.`}
            </span>
            <Button size="sm" disabled={members.loading} onClick={() => void checkList()}>
              Check again
            </Button>
          </div>
        ) : null}
        {locked ? (
          <div id="members-unlock" className="scroll-mt-20">
            <UnlockMore title={isOwner ? 'Unlock this tab to add or remove members' : "Unlock this tab to see the repo's key epoch"} testId="members-unlock" />
          </div>
        ) : orgOwned && keyed ? (
          <p className="text-[12px] text-anvil-500 dark:text-anvil-400">Member changes on a repo with members-only content are made by a maintainer of the organization&apos;s choosing, not by organization requests yet.</p>
        ) : !isOwner && orgKind.isOrg ? (
          <OrgManagesAccess />
        ) : isOwner && repo.visibility === 'private' ? (
          <p className="text-[12px] text-anvil-500 dark:text-anvil-400">
            To manage members, add your encryption key to this browser in <PrivateSettingsLink />.
          </p>
        ) : isOwner ? (
          <Card title="Add a member" hint="They open your invite link and accept, then you add them here.">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <div className="flex-1">
                <Field label="Identity ID or name" htmlFor="member-id">
                  <Input id="member-id" value={memberId} onChange={(e) => setMemberId(e.target.value)} placeholder="Identity id or name.dash" className="font-mono" spellCheck={false} />
                </Field>
              </div>
              <RolePicker value={role} onChange={setRole} visibility={repo.visibility} bots={bots} />
              {memberId.trim() === '' || (typed !== null && consent.accepted === false) ? (
                typed !== null && acceptHref !== undefined ? <AcceptSelfLink href={acceptHref} /> : <CopyInviteButton repo={repo} role={role} />
              ) : (
                <Button
                  variant="primary"
                  disabled={typed === null || !mayAdd(consent) || blockedByGuard}
                  onClick={() => {
                    if (typed !== null && (orgOwned || guard.check(previewCreate(memberDocOf(role))))) setAction({ kind: 'grant', member: typed, role })
                  }}
                >
                  Add
                </Button>
              )}
            </div>
            <RoleSummary role={role} />
            {idError ? <p className="mt-1 text-[12px] text-danger-700 dark:text-danger-400">{idError}</p> : null}
            <ResolvedPerson person={person} />
            {awaiting !== typed ? <ConsentCheck identity={typed} check={consent} {...(acceptHref !== undefined ? { acceptHref } : {})} /> : null}
            <Invitations
              repo={repo}
              members={members.data === null ? null : memberRows}
              awaiting={awaiting}
              disabled={blockedByGuard}
              role={role}
              focus={invitee}
              onPick={(id, r) => {
                if (orgOwned || guard.check(previewCreate(memberDocOf(r)))) setAction({ kind: 'grant', member: id, role: r })
              }}
            />
            {noKeyYet !== null ? (
              <p className="mt-2 text-[12px] text-caution-700 dark:text-caution-400" data-testid="member-key-not-shared">
                {shortId(noKeyYet)} has no encryption key yet, so they can&apos;t read members-only content. Once they add one, run Repair on the
                repo page to share the key with them.
              </p>
            ) : null}
          </Card>
        ) : null}
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-anvil-500 dark:text-anvil-400">
          <span>
            {orgOwned ? null : 'Removing someone takes effect immediately.'}
            {!isOwner && !orgKind.isOrg ? ' Only the owner can add or remove members.' : ''}
          </span>
          <EnforcedBy by="platform" />
        </p>
        <ConfirmDialog
          open={action !== null}
          onClose={() => setAction(null)}
          title={
            action?.kind === 'grant'
              ? action.role === 'bot'
                ? 'Add a bot'
                : `Add with ${ROLE_LABEL[action.role]} access`
              : action?.kind === 'change'
                ? `Change to ${ROLE_LABEL[action.to]} access`
                : action?.kind === 'revoke'
                  ? `Remove ${ROLE_LABEL[action.role]} access`
                  : 'Remove member'
          }
          // The toast says the role granted, not the document type (QW4-033: triage was "Writer added").
          toast={action === null ? undefined : orgOwned && !org.solo ? namedAction('Access change sent to co-signers') : memberToast(membershipTitle(action.kind, action.kind === 'change' ? action.to : action.role))}
          description={
            orgOwned && org.record
              ? `${action?.kind === 'grant' ? `Gives ${who(action.member)} ${ROLE_LABEL[action.role]} access` : action?.kind === 'change' ? `Changes ${who(action.member)}'s access from ${ROLE_LABEL[action.role]} to ${ROLE_LABEL[action.to]}` : action ? `Removes ${who(action.member)}'s ${ROLE_LABEL[action.role]} access` : ''}${org.solo ? `. ${org.record.label} makes the change now and pays the fee.` : ` ${onceSigned(org.record)}`}`
              : action?.kind === 'grant'
              ? action.role === 'bot'
                ? addBotText(who(action.member))
                : `Gives ${who(action.member)} ${ROLE_LABEL[action.role]} access.${keyed ? ' They get the key to members-only content too, so they can read it.' : ''}`
              : action?.kind === 'change'
                ? `Changes ${who(action.member)}'s access from ${ROLE_LABEL[action.role]} to ${ROLE_LABEL[action.to]}. They don't need to accept again.${keyed ? changeKeyText(action.role, action.to) : ''}`
                : action?.kind === 'revoke' && action.role === 'bot'
                  ? `Removes ${who(action.member)}, a bot. ${keyed ? `The key to members-only content doesn't change, and nobody can read ${who(action.member)}'s members-only posts any more.` : 'Its past posts stay.'}`
                  : keyed
                    ? 'Removes them from this repo and changes the key to its members-only content.'
                    : 'Removes them from this repo. Their past pushes and comments stay. Anything new they try is refused.'
          }
          orgCost={orgOwned ? orgCost(action).org : null}
          cost={orgOwned ? orgCost(action).member : envFlow.cost(
            action === null
              ? previewCreate('writer')
              : action.kind === 'revoke'
                ? keyed
                  ? keyedRemovalCost(laneSession, identity, action.member, action.role, repo.forge, ops?.keyIds ?? null) ?? previewDelete(memberDocOf(action.role))
                  : previewDelete(memberDocOf(action.role))
                : action.kind === 'change'
                  ? changeCost(action.member, action.role, action.to)
                  : keyed
                    ? addMemberCost(action.role)
                    : previewCreate(memberDocOf(action.role)),
          )}
          confirmLabel={
            orgOwned && !org.solo ? 'Sign & ask co-signers' : orgOwned ? (action?.kind === 'grant' ? 'Sign & add' : action?.kind === 'change' ? 'Sign & change' : 'Sign & remove') : action?.kind === 'grant' ? envFlow.confirmLabel('Sign & add', 'add') : action?.kind === 'change' ? envFlow.confirmLabel('Sign & change', 'change') : envFlow.confirmLabel('Sign & remove', 'remove')
          }
          blocked={orgOwned ? undefined : (envFlow.blocked ?? keyBlock)}
          request={orgOwned}
          onConfirm={runAction}
        >
          {/* What they could read: members-only discussion. Nothing is listed when they keep a
              role that holds the key. */}
          {action?.kind === 'revoke' && keyed && removalEffect(memberRows, action.member, action.role) !== 'none'
            ? <RemovalReads lane={keyed} />
            : null}
          {/* The environments the change saves again, for whom, what it can't, and a removal's checklist. */}
          {orgOwned ? null : <MemberEnvPlanView flow={envFlow} />}
        </ConfirmDialog>
        {org.dialog}
        <MemberEnvOutcomeView home={home} flow={envFlow} />
        </>
        )}
        {rotate ? <RotateCredentialsNote /> : null}
        <MembersContentSetting home={home} maintainer={maintainer} />
      </Section>
      </SettingsPane>

      <SettingsPane id="bans" active={section}>
        <BanSettings home={home} maintainer={maintainer} />
      </SettingsPane>

      <SettingsPane id="storage" active={section}>
        <Section id="storage" title="Storage" description="Where this repo's code and uploads are stored.">
          <Card title="Repository storage">
            <StorageBackend backend={home.backend} />
          </Card>
          {/* Where this browser stores packs it pushes here: a member's only (an outsider never pushes to this repo). */}
          {!(viewer.known && viewerRole === null) ? (
            syncOn ? (
              <SyncedPushesCard repo={repo} locked={locked} owner={identity !== null && identity === repo.ownerId} share={share} stopLine={stopLine} ownerUnset={repoGrant.status === 'none'} />
            ) : (
              <Card title="Your browser pushes" hint={LOCAL_PUSHES_HINT}>
                <RepoStoragePolicy repoId={repo.repoId} unlockAbove={locked} />
                {repoGrant.status === 'none' ? <OwnerStorageUnsetLine /> : null}
                <RepoShareNotes waiting={share.waiting} memberNeedsKey={share.memberNeedsKey} />
              </Card>
            )
          ) : null}
        </Section>
      </SettingsPane>

      <SettingsPane id="webhooks" active={section}>
        <WebhookSettings home={home} maintainer={maintainer} />
      </SettingsPane>

      {showDanger ? (
        <SettingsPane id="danger" active={section}>
          <DangerZone home={home} maintainer={maintainer} owner={isOwner} onSaved={reload} />
        </SettingsPane>
      ) : null}
    </SettingsShell>
  )
}

/**
 * "Your browser pushes" with settings sync on: maintainers get only storage set for this repo (its
 * own policy), never the owner's default. Mounted only with sync, so without it only master's reads run.
 */
function SyncedPushesCard(p: {
  readonly repo: RepoRef
  readonly locked: boolean
  readonly owner: boolean
  readonly share: RepoShareState
  readonly stopLine: StopLine | null
  readonly ownerUnset: boolean
}): JSX.Element {
  const storage = useStorageConfig()
  const policy = storage.config?.repoPolicies[p.repo.repoId]
  const shareable = policy?.targets.some((t) => storage.config?.profiles.some((x) => x.name === t && x.settings.kind !== 'platform')) ?? false
  const card = storageCardView({ syncOn: true, owner: p.owner, hasRepoStorage: policy !== undefined, repoStorageShareable: shareable, maintainers: p.share.maintainers?.length ?? 0, lends: p.share.lends, holders: p.share.granted.length + p.share.waiting.length })
  return (
    <Card title="Your browser pushes" hint={card.hint}>
      {p.stopLine !== null ? <StoppedShareLine line={p.stopLine} /> : null}
      <RepoStoragePolicy repoId={p.repo.repoId} unlockAbove={p.locked} {...(card.shareAction !== undefined ? { shareAction: card.shareAction } : {})} />
      {card.details ? <RepoShareDetails granted={p.share.granted} waiting={p.share.waiting} /> : null}
      {p.ownerUnset ? <OwnerStorageUnsetLine /> : null}
      <RepoShareNotes waiting={[]} memberNeedsKey={p.share.memberNeedsKey} />
    </Card>
  )
}

/** The ids a CLI or SDK user needs, folded away under General. */
function PlatformDetails({ repo }: { repo: RepoRef }): JSX.Element {
  return (
    <details id="platform-details" className="group rounded-lg border border-anvil-200 px-4 py-3 dark:border-anvil-800" data-testid="platform-details">
      <summary className="hit-area flex cursor-pointer select-none items-center gap-2 text-dense font-medium text-anvil-600 hover:text-anvil-900 dark:text-anvil-300 dark:hover:text-anvil-50">
        <Fingerprint className="h-4 w-4 text-anvil-400 dark:text-anvil-500" aria-hidden />
        Platform &amp; contract IDs
      </summary>
      <dl className="mt-3 divide-y divide-anvil-100 overflow-hidden rounded-lg border border-anvil-200 dark:divide-anvil-850 dark:border-anvil-800">
        <DetailRow label="Repo id">
          <Oid value={repo.repoId} label="repo id" />
        </DetailRow>
        <DetailRow label="Owner identity">
          <Oid value={repo.ownerId} label="owner identity id" />
        </DetailRow>
        <DetailRow label="forge-core">
          <Oid value={repo.forge.core} label="forge-core contract id" />
        </DetailRow>
        <DetailRow label="forge-collab">
          <Oid value={repo.forge.collab} label="forge-collab contract id" />
        </DetailRow>
        <DetailRow label="forge-community">
          <Oid value={repo.forge.community} label="forge-community contract id" />
        </DetailRow>
        {repo.forge.meta !== undefined && (
          <DetailRow label="forge-meta">
            <Oid value={repo.forge.meta} label="forge-meta contract id" />
          </DetailRow>
        )}
        <DetailRow label="Network">
          <NetworkBadge always />
        </DetailRow>
      </dl>
    </details>
  )
}

const BACKEND_NAME: Readonly<Record<RepoHome['backend']['kind'], string>> = {
  platform: 'Dash Platform',
  ipfs: 'IPFS',
  s3: "The owner's S3 storage",
  https: "The owner's web server",
  mixed: 'Several storages',
}

/** The backend the repo advertises to readers, by name, with its URIs. It never chooses where a push goes. */
function StorageBackend({ backend }: { backend: RepoHome['backend'] }): JSX.Element {
  return (
    <div className="space-y-1" data-testid="repo-storage-backend">
      <p className="text-dense font-medium text-anvil-900 dark:text-anvil-50">{BACKEND_NAME[backend.kind]}</p>
      {backend.uris.length > 0 ? (
        <ul className="min-w-0 space-y-0.5">
          {backend.uris.map((u) => (
            <li key={u} className="truncate font-mono text-[12px] text-anvil-500 dark:text-anvil-400">{u}</li>
          ))}
        </ul>
      ) : null}
      <p className="text-[12px] text-anvil-500 dark:text-anvil-400">What this repo tells readers. Each push goes to the storage that person uses, or to Dash Platform if they have none.</p>
    </div>
  )
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-2.5">
      <dt className="shrink-0 text-dense text-anvil-500 dark:text-anvil-400">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  )
}
