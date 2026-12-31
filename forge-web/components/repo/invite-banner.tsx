'use client'

/**
 * InviteBanner — the invitee's side of adding a collaborator (RC1 R-06, `member_consent`).
 *
 * Consensus makes nobody a maintainer or writer without their own `consent` document for the
 * repo, so an invitation is two steps: the owner shares the repo's invite link (`&invite=1`,
 * Settings → Collaborators), the invitee accepts here (their `consent`), then the owner adds them.
 * The banner shows only on an invite link, to a signed-in viewer who is neither the owner nor a
 * member yet. Signed out (or locked), it shows the invitation with Sign in (Unlock) to accept,
 * as GitHub sends an invitee through sign-in to the accept page (QW2-012); the sheet opens over
 * this page, so the link's `&invite=1` is still there once they are in. Nothing on chain names an invitation: a consent is the invitee's standing "yes" to
 * this repo, and lets the owner add them again later.
 */

import { useEffect, useId, useRef, useState } from 'react'
import { useCopy } from '@/hooks/use-copy'
import { RowMenu } from '@/components/ui/row-menu'
import Link from 'next/link'
import { useSearchParams } from '@/hooks/use-route'
import { Check, ChevronDown, Copy, UserPlus } from 'lucide-react'
import { CONSENT_LAG_RETRIES, acceptInvite, findConsent, holdsKeyShareSince, readConsentRows, readMembershipsCached, readMembershipsFresh, repoContractIds, type ConsentRow, type RepoRef } from '@/lib/repo'
import type { Membership, Role } from '@/lib/rules/v2'
import { ROLE_LABEL, ROLE_SUMMARY, grantableRoles } from '@/lib/rules/roles'
import { repoHref } from '@/hooks/use-query-param'
import { BASE_PATH, shortRouteFor, withBasePath } from '@/lib/short-url'
import { useOwnerDpnsName } from '@/hooks/use-dpns-name'
import { CopyRow } from '@/components/ui/copy-row'
import { previewCreate } from '@/lib/sdk'
import { useSdk } from '@/hooks/use-sdk'
import { useAsync } from '@/hooks/use-async'
import { readUntil, retryUntil, retryWhileMissing } from '@/lib/view/retry'
import { accessThreadKey, markThreadSeen } from '@/lib/view/inbox'
import { forgetRoleChange, unfinishedRoleChanges, type RoleChange } from '@/lib/view/role-changes'
import { answeredConsents, inviteHandled, loadInviteMarks, markConsentsHandled, markInviteHandled, removedSince } from '@/lib/view/home-invites'
import { awaitAccess } from '@/lib/view/inbox-members'
import { toast } from '@/hooks/use-toasts'
import { usePollWhileVisible } from '@/hooks/use-poll-while-visible'
import { refreshPrivateHome } from '@/hooks/use-private-home'
import { viewerRoleChanged } from '@/hooks/use-repo-chrome'
import { useAuth } from '@/contexts/auth-context'
import { useUiStore } from '@/hooks/use-ui-store'
import { useWriteGuard } from '@/hooks/use-write-guard'
import { UnlockMore } from '@/components/auth/unlock-more'
import { Author } from '@/components/author'
import { OwnerAuthor } from '@/components/org/owner-author'
import { Button, buttonClass } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { cn } from '@/lib/utils'

/** The query parameter an invite link carries: the role the owner means to add them as (`1`: unstated). */
export const INVITE_PARAM = 'invite'

/**
 * The role an invite link names (`&invite=triage`) when the owner could grant it on a repo of
 * `visibility` (every role but the owner's, public or private), else null (`&invite=1`, anything else). Only a
 * hint: the owner picks the role when they add the member.
 */
export function invitedRole(param: string | null, visibility: 'public' | 'private'): Role | null {
  const role = grantableRoles(visibility).find((r) => r === param)
  return role ?? null
}

/**
 * " and suggests Triage access": how the banner names the role a link suggests (empty when it
 * names none). A suggestion only: the owner picks the role when adding the member.
 */
export function suggestedRoleWords(role: Role | null): string {
  return role === null ? '' : ` and suggests ${ROLE_LABEL[role]} access`
}

/**
 * The repo's invite link, suggesting `role` (empty outside a browser). A public repo whose owner has
 * a DPNS name gets its short form by that name (`/alice/project?repo=…&invite=writer`), pinned to the
 * repo by id so the name cannot lead anywhere else; otherwise the owner is written by identity id.
 */
export function inviteUrl(repo: RepoRef, role: Role, ownerName?: string | null): string {
  if (typeof window === 'undefined') return ''
  const named = repo.visibility === 'public' && typeof ownerName === 'string' && ownerName !== ''
  const href = repoHref('/repo', { owner: repo.ownerId, name: repo.name, ...(named ? { repoId: repo.repoId } : {}) }, { [INVITE_PARAM]: role })
  const at = href.indexOf('?')
  const short = named ? shortRouteFor(href.slice(0, at), href.slice(at + 1), ownerName) : null
  return new URL(short !== null ? `${BASE_PATH}${short}` : withBasePath(href), window.location.origin).toString()
}

/** The add form's action for someone who hasn't accepted yet: copy the invite link to send them. */
export function CopyInviteButton({ repo, role }: { repo: RepoRef; role: Role }): JSX.Element {
  const ownerName = useOwnerDpnsName(repo.ownerId)
  const [copied, copy] = useCopy(() => inviteUrl(repo, role, ownerName))
  return (
    <Button variant="primary" onClick={() => void copy()} data-testid="copy-invite">
      {copied ? <Check className="h-4 w-4" aria-hidden /> : <Copy className="h-4 w-4" aria-hidden />}
      {copied ? 'Copied' : 'Copy invite link'}
    </Button>
  )
}

/** How many more times a new member's page looks for their copy of the repo's key before it opens the repo anyway. */
const KEY_SHARE_ATTEMPTS = 8

type Standing = 'member' | 'accepted' | 'invited'

export function InviteBanner({ repo }: { repo: RepoRef }): JSX.Element | null {
  const params = useSearchParams()
  const invited = params.get(INVITE_PARAM) !== null
  // The role the owner picked for the link: what the banner says they will be added as.
  const offered = invitedRole(params.get(INVITE_PARAM), repo.visibility)
  const suggested = suggestedRoleWords(offered)
  const { sdk, ready, network } = useSdk(repoContractIds(repo))
  const { identity, signer, locked, resuming, vaultsLoaded, vaultsError, lockedIdentity, unlockScope } = useAuth()
  const openLogin = useUiStore((s) => s.openLogin)
  const guard = useWriteGuard()
  const [confirming, setConfirming] = useState(false)
  // The identity whose accept this tab confirmed (the write's proof, or the consent it found). A
  // node that has not indexed that consent yet answers "none"; that must not turn the banner back
  // into "Accept invitation" (D-10). Keyed by identity so a switched account starts over.
  const [acceptedBy, setAcceptedBy] = useState<string | null>(null)
  const accepted = acceptedBy !== null && acceptedBy === identity
  const applies = invited && identity !== null && identity !== repo.ownerId
  const standing = useAsync<Standing>(
    async (signal) => {
      const read = async (): Promise<Standing> => {
        const members = await readMembershipsCached(sdk!, repo, network)
        if (members.some((m) => m.identity === identity)) return 'member'
        return (await findConsent(sdk!, repo, identity!)) !== null ? 'accepted' : 'invited'
      }
      if (!accepted) return read()
      // After this tab's accept, re-read until a node shows it (bounded; stops on unmount).
      return (await readUntil(read, [(s) => s !== 'invited'], { attempts: 8, signal })) ?? 'accepted'
    },
    [ready, repo.repoId, identity ?? '', network],
    { enabled: applies && ready && sdk !== null },
  )
  // The owner adds them from another browser: look for it while this page is open, then show the
  // repo as a member sees it, without a reload.
  const who = `${network}:${repo.repoId}:${identity ?? ''}`
  const [added, setAdded] = useState<{ readonly who: string; readonly done: boolean; readonly keySince?: number } | null>(null)
  const joined = added?.who === who ? added : null
  // Once accepted here, only a read that finds them a member changes what the banner says.
  const shown: Standing | null = joined?.done === true ? 'member' : accepted && standing.data !== 'member' ? 'accepted' : standing.data
  const looking = useRef<AbortSignal | null>(null)
  const visit = useRef(new AbortController())
  useEffect(() => {
    const here = new AbortController()
    visit.current = here
    setAdded(null)
    return () => here.abort()
  }, [who])
  const look = async (): Promise<void> => {
    const { signal } = visit.current
    if (looking.current === signal || signal.aborted || sdk === null || identity === null) return
    looking.current = signal
    try {
      const mine = (await readMembershipsFresh(sdk, repo, network)).find((m) => m.identity === identity)
      if (mine === undefined || signal.aborted) return
      setAdded({ who, done: false })
      // The add writes the membership first and the member's copy of the key a moment later.
      let shared = true
      if (repo.visibility === 'private' && mine.role !== 'bot') {
        shared = await retryUntil(() => holdsKeyShareSince(sdk, repo, identity, mine.createdAt).catch(() => false), Boolean, KEY_SHARE_ATTEMPTS, undefined, signal)
      }
      if (signal.aborted) return
      void markThreadSeen(network, identity, accessThreadKey(repo.repoId), Math.max(Date.now(), mine.createdAt)).catch(() => undefined)
      toast({ tone: 'ok', title: `You have ${ROLE_LABEL[mine.role]} access to ${repo.name} now` })
      refreshPrivateHome(repo)
      viewerRoleChanged()
      setAdded({ who, done: true, ...(shared ? {} : { keySince: mine.createdAt }) })
    } catch {
      // Read again on the next round.
      if (!signal.aborted) setAdded(null)
    } finally {
      if (looking.current === signal) looking.current = null
    }
  }
  usePollWhileVisible(applies && ready && sdk !== null && shown === 'accepted', () => void look(), shown)
  // Closed before the owner adds them: their notifications look for it on every check.
  useEffect(() => {
    if (applies && identity !== null && shown === 'accepted') void awaitAccess(network, identity, repo.repoId)
  }, [applies, network, identity, repo.repoId, shown])
  // The repo opened before its key was shared: open it again once it is.
  const keySince = joined?.keySince
  const lookForKey = async (): Promise<void> => {
    const { signal } = visit.current
    if (sdk === null || identity === null || keySince === undefined) return
    if (!(await holdsKeyShareSince(sdk, repo, identity, keySince).catch(() => false)) || signal.aborted) return
    setAdded({ who, done: true })
    refreshPrivateHome(repo)
  }
  usePollWhileVisible(ready && keySince !== undefined, () => void lookForKey(), keySince)
  // Once it is known whether this browser holds a key (Sign in vs Unlock), and never to the
  // owner's own locked session.
  const asksSignIn = invited && identity === null && !resuming && (vaultsLoaded || vaultsError !== null) && lockedIdentity !== repo.ownerId
  const setPageSignIn = useUiStore((s) => s.setPageSignIn)
  useEffect(() => {
    if (!asksSignIn) return
    setPageSignIn(true)
    return () => setPageSignIn(false)
  }, [asksSignIn, setPageSignIn])
  if (asksSignIn) {
    return (
      <div role="note" data-testid="invite-banner-signed-out" className="mb-3 flex items-start gap-2 rounded-md border border-forge-500/40 bg-forge-500/5 px-3 py-2 text-dense text-anvil-700 dark:text-anvil-200">
        <UserPlus className="mt-0.5 h-4 w-4 shrink-0 text-forge-700 dark:text-forge-400" aria-hidden />
        <div className="min-w-0 flex-1">
          <p>
            <OwnerAuthor ownerId={repo.ownerId} link={false} /> invited you to collaborate on this repo{suggested}. {locked ? 'Unlock' : 'Sign in'} to accept
            the invitation.
          </p>
          <Button
            size="sm"
            variant="primary"
            className="mt-2"
            data-testid="invite-sign-in"
            onClick={() => openLogin(undefined, { action: 'accept this invitation', credits: previewCreate('consent').credits, ...(repo.visibility === 'private' && !locked ? { privateRepo: true } : {}) })}
          >
            {locked ? 'Unlock to accept' : 'Sign in to accept'}
          </Button>
        </div>
      </div>
    )
  }
  if (!applies) return null
  // A read that failed says so (with a retry) rather than hiding the invitation.
  if (standing.error && shown !== 'accepted') {
    return (
      <p role="alert" data-testid="invite-error" className="mb-3 text-[12px] text-danger-700 dark:text-danger-400">
        Couldn&apos;t check this invitation: {standing.error}{' '}
        <button type="button" className="underline" onClick={standing.reload}>
          Try again
        </button>
      </p>
    )
  }
  if (shown === null || shown === 'member') return null
  const cost = previewCreate('consent')
  return (
    <div role="note" data-testid="invite-banner" className="mb-3 flex items-start gap-2 rounded-md border border-forge-500/40 bg-forge-500/5 px-3 py-2 text-dense text-anvil-700 dark:text-anvil-200">
      <UserPlus className="mt-0.5 h-4 w-4 shrink-0 text-forge-700 dark:text-forge-400" aria-hidden />
      <div className="min-w-0 flex-1">
        {shown === 'accepted' ? (
          <div role="status" data-testid="invite-accepted">
            <p className="font-medium">
              {joined !== null ? (
                'You were added. Opening the repo…'
              ) : (
                <>
                  You accepted. Waiting for <OwnerAuthor ownerId={repo.ownerId} link={false} /> to add you.
                </>
              )}
            </p>
            {joined === null ? <p className="mt-0.5 text-[12px] text-anvil-600 dark:text-anvil-400">This page updates by itself once they do. You can also close it: your notifications tell you.</p> : null}
            {/* A reload keeps the signing key only: unlocked while they wait, the repo opens without another step. */}
            {repo.visibility === 'private' && unlockScope === 'signing' ? (
              <div className="mt-2">
                <UnlockMore title="Unlock now, so the repo opens by itself" testId="invite-unlock" forgot={false} />
              </div>
            ) : null}
          </div>
        ) : (
          <>
            <p>
              <OwnerAuthor ownerId={repo.ownerId} link={false} /> invited you to collaborate on this repo{suggested}.
            </p>
            {offered !== null ? <RoleWhat role={offered} /> : null}
            <Button
              size="sm"
              variant="primary"
              className="mt-2"
              data-testid="invite-accept"
              disabled={signer === null || guard.disabledReason !== null}
              onClick={() => {
                if (guard.check(cost, 'core', 'accept this invitation')) setConfirming(true)
              }}
            >
              Accept invitation
            </Button>
            <p className="mt-1.5 text-[12px] text-anvil-600 dark:text-anvil-400">They add you once you accept, and choose your role then.</p>
          </>
        )}
      </div>
      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        title="Accept the invitation"
        description="Records your consent to join this repo. The owner then adds you; your consent stays until you delete it, so they can add you again later."
        cost={cost}
        confirmLabel="Sign & accept"
        onConfirm={async (intent) => {
          if (!sdk || !signer) throw new Error('sign in to continue')
          const result = await acceptInvite(sdk, signer, repo, intent)
          if (result.confirmed) setAcceptedBy(signer.identityId)
          standing.reload()
        }}
      />
    </div>
  )
}

/**
 * The owner's side of an invitation (Settings → Collaborators, public and private repos alike):
 * the repo's invite link, the identity an add was just refused for (they have not accepted), and
 * the pending invitations, i.e. the consents of identities that are not members yet, each with
 * an add action (`onPick`: the add flow of the page, which a private repo runs with its key).
 */
export function Invitations({
  repo,
  members,
  awaiting,
  disabled,
  role,
  onPick,
  focus = '',
}: {
  repo: RepoRef
  /**
   * The current members (their consents are not pending), or null until they are
   * read: until then no consent is listed as pending (a member's would be).
   */
  members: readonly Pick<Membership, 'identity' | 'createdAt'>[] | null
  /** The identity an add was refused for because they had not accepted, or null. */
  awaiting: string | null
  disabled: boolean
  /**
   * The role picked on the page: the invite link suggests it. A pending invitation is added with
   * the role its own row picks (QW4-034): the link's role is not on chain, so it can't be known.
   */
  role: Role
  onPick: (identity: string, role: Role) => void
  /** The invitee the page was opened for (the home's "accepted your invitation"): their row is brought into view. */
  focus?: string
}): JSX.Element {
  const { sdk, ready, network } = useSdk(repoContractIds(repo))
  const ownerName = useOwnerDpnsName(repo.ownerId)
  // Every consent this page has read, per network and repo: a re-read that reaches a node without
  // a fresh accept keeps it listed, and a re-read that fails keeps the list rather than blanking
  // it. Merged after each read lands, so reads that overlap never drop one another's. (A consent
  // withdrawn meanwhile stays listed until a reload; adding them then says they have not
  // accepted, and nothing is signed.)
  const seen = useRef(new Map<string, readonly ConsentRow[]>())
  const key = `${network}:${repo.repoId}`
  const consents = useAsync<readonly ConsentRow[]>(
    async () => {
      let rows: ConsentRow[]
      try {
        rows = await readConsentRows(sdk!, repo)
      } catch (e) {
        const known = seen.current.get(key)
        if (known !== undefined) return known
        throw e
      }
      const known = seen.current.get(key) ?? []
      // A newer consent (withdrawn, then given again) replaces the one it follows.
      const merged = [...new Map([...known, ...rows].sort((a, b) => a.createdAt - b.createdAt).map((c) => [c.identity, c])).values()]
      seen.current.set(key, merged)
      return merged
    },
    [ready, repo.repoId, network],
    { enabled: ready && sdk !== null, initial: () => seen.current.get(key) },
  )
  // The invitee accepts in their own browser, and the node a read reaches may not have indexed it
  // yet: re-read while this page is open and visible, so a fresh accept shows without a reload.
  usePollWhileVisible(ready && sdk !== null, consents.reload, consents.data?.length ?? 0)
  const pending = members === null ? [] : (consents.data ?? []).filter((c) => c.identity !== repo.ownerId && !members.some((m) => m.identity === c.identity))
  // Someone removed (here or elsewhere), or dismissed on the home, agreed before that: still addable, but not waiting to be added.
  const { identity } = useAuth()
  const memberKey = members?.map((m) => m.identity).join(',') ?? ''
  const joined = members === null ? [] : answeredConsents(members, (consents.data ?? []).filter((c) => c.identity !== repo.ownerId))
  const joinedKey = joined.map((c) => `${c.identity}:${c.createdAt}`).join(',')
  useEffect(() => {
    if (identity !== null && joined.length > 0) void markConsentsHandled(network, identity, repo.repoId, joined)
  }, [network, identity, repo.repoId, joinedKey]) // eslint-disable-line react-hooks/exhaustive-deps
  // A role change noted here is let go once the members show it finished.
  useEffect(() => {
    if (identity !== null && members !== null) void unfinishedRoleChanges(network, identity, repo.repoId, members)
  }, [network, identity, repo.repoId, memberKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const settledBefore = useAsync(
    async () => {
      const marks = identity === null ? {} : await loadInviteMarks(network, identity)
      const done = pending.filter((c) => inviteHandled(marks, repo.repoId, c))
      const [removed, changes] = await Promise.all([
        removedSince(sdk!, repo, pending.filter((c) => !done.includes(c))),
        identity === null ? new Map<string, RoleChange>() : unfinishedRoleChanges(network, identity, repo.repoId, members ?? []),
      ])
      return { over: new Set([...done, ...removed].map((c) => c.identity)), changes }
    },
    [ready, network, identity ?? '', repo.repoId, memberKey, pending.map((c) => `${c.identity}:${c.createdAt}`).join(',')],
    { enabled: ready && sdk !== null && pending.length > 0 },
  )
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set())
  // Asked again after each read of the consents: a key share that could not be read is told apart then.
  const { reload: resettle } = settledBefore
  useEffect(() => {
    if (consents.data !== null) resettle()
  }, [consents.data, resettle])
  // Someone whose role change stopped after the old role went: finished with the role it was for.
  const unfinished = pending.flatMap((c) => {
    const change = settledBefore.data?.changes.get(c.identity)
    return change === undefined ? [] : [{ id: c.identity, change }]
  })
  const rest = pending.filter((c) => !unfinished.some((u) => u.id === c.identity))
  // A notification's link shows them under Ready to add, until they are dismissed here.
  const handled = rest.filter((c) => (c.identity !== focus || dismissed.has(c.identity)) && settledBefore.data?.over.has(c.identity) === true)
  const waiting = settledBefore.settled ? rest.filter((c) => !handled.includes(c)) : []
  const dismiss = async (id: string): Promise<void> => {
    if (identity === null) return
    setDismissed((ids) => new Set(ids).add(id))
    await Promise.all([markInviteHandled(network, identity, repo.repoId, id), forgetRoleChange(network, identity, repo.repoId, id)])
    resettle()
  }
  const rows = (list: readonly ConsentRow[], onDismiss?: (id: string) => void): JSX.Element[] =>
    list.map((c) => (
      <PendingInvite key={c.identity} id={c.identity} visibility={repo.visibility} disabled={disabled} focused={c.identity === focus} onPick={onPick} {...(onDismiss !== undefined ? { onDismiss } : {})} />
    ))
  const link = inviteUrl(repo, role, ownerName)
  return (
    <>
      {awaiting !== null ? (
        <p role="status" data-testid="invite-pending" className="mt-2 text-[12px] text-anvil-700 dark:text-anvil-200">
          <Author identityId={awaiting} link={false} /> hasn&apos;t accepted yet, so nothing was signed. Send them the invite link; once they
          accept, they show under Ready to add.
        </p>
      ) : null}
      {link !== '' ? (
        <details className="mt-3 text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="invite-link">
          <summary className="hit-area w-fit cursor-pointer hover:text-anvil-700 coarse:inline-flex coarse:min-h-11 coarse:items-center dark:hover:text-anvil-200">Show the invite link</summary>
          <p className="my-1">It suggests {ROLE_LABEL[role]} access. You choose the role when you add them.</p>
          <CopyRow text={link} label="Copy the invite link" />
        </details>
      ) : null}
      {unfinished.length > 0 ? (
        <div className="mt-3" data-testid="unfinished-role-changes">
          <h5 className="mb-1 text-[12px] font-medium text-anvil-600 dark:text-anvil-300">Role change not finished</h5>
          <p className="mb-1 text-[12px] text-anvil-500 dark:text-anvil-400">Their old role was removed, but the new one wasn&apos;t added yet. They have no access until you finish, and need no new invite.</p>
          <ul aria-label="Role change not finished">
            {unfinished.map((u) => (
              <UnfinishedChange key={u.id} id={u.id} change={u.change} disabled={disabled} onFinish={() => onPick(u.id, u.change.to)} onDismiss={() => void dismiss(u.id)} />
            ))}
          </ul>
        </div>
      ) : null}
      {waiting.length > 0 ? (
        <div className="mt-3" data-testid="pending-invites">
          <h5 className="mb-1 text-[12px] font-medium text-anvil-600 dark:text-anvil-300">Ready to add</h5>
          <p className="mb-1 text-[12px] text-anvil-500 dark:text-anvil-400">They agreed to join this repo. Pick the role to add them with.</p>
          <ul aria-label="Ready to add">{rows(waiting, identity === null ? undefined : (id) => void dismiss(id))}</ul>
        </div>
      ) : null}
      {handled.length > 0 ? (
        <details className="mt-3 text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="handled-invites">
          <summary className="hit-area w-fit cursor-pointer hover:text-anvil-700 coarse:inline-flex coarse:min-h-11 coarse:items-center dark:hover:text-anvil-200">
            Removed or dismissed ({handled.length})
          </summary>
          <p className="my-1">They agreed to join earlier, so you can add them again without a new invite.</p>
          <ul aria-label="Removed or dismissed">{rows(handled)}</ul>
        </details>
      ) : null}
      {consents.error ? <p className="mt-1 text-[12px] text-danger-700 dark:text-danger-400">Couldn&apos;t read the invitations: {consents.error}</p> : null}
    </>
  )
}

/**
 * One pending invitation: who accepted, and "Add as…" listing the roles, each opening the add's
 * confirm (QW4-034). An accept records consent only, never the role the invite link suggested,
 * so no role is preselected: a click can't grant a broader role than the owner meant.
 */
function PendingInvite({
  id,
  visibility,
  disabled,
  focused,
  onPick,
  onDismiss,
}: {
  id: string
  visibility: 'public' | 'private'
  disabled: boolean
  focused: boolean
  onPick: (identity: string, role: Role) => void
  /** Move them to "Removed or dismissed" (nothing is signed). */
  onDismiss?: (identity: string) => void
}): JSX.Element {
  const ref = useRef<HTMLLIElement>(null)
  const nameId = useId()
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView?.({ block: 'center' })
  }, [focused])
  return (
    <li
      ref={ref}
      className={cn('flex flex-wrap items-center gap-2 py-1', focused && '-mx-2 rounded-md bg-forge-500/10 px-2')}
      data-testid="pending-invite"
      data-identity={id}
      data-focused={focused ? 'true' : undefined}
    >
      <span id={nameId} className="min-w-0">
        <Author identityId={id} link={false} />
      </span>
      <div className="ml-auto flex items-center gap-1">
        {onDismiss !== undefined ? (
          <Button size="sm" variant="ghost" aria-describedby={nameId} onClick={() => onDismiss(id)} data-testid="dismiss-invite">
            Dismiss
          </Button>
        ) : null}
        <RowMenu
          label="Add as"
          describedBy={nameId}
          text={
            <>
              Add as…
              <ChevronDown className="h-3.5 w-3.5" aria-hidden />
            </>
          }
          triggerClassName={buttonClass({ variant: 'outline', size: 'sm' })}
          disabled={disabled}
          items={grantableRoles(visibility).map((r) => ({ label: ROLE_LABEL[r], onSelect: () => onPick(id, r) }))}
        />
      </div>
    </li>
  )
}

/** Someone left without a role by a change that stopped midway: finish it, or leave them removed. */
function UnfinishedChange({ id, change, disabled, onFinish, onDismiss }: { id: string; change: RoleChange; disabled: boolean; onFinish: () => void; onDismiss: () => void }): JSX.Element {
  const nameId = useId()
  return (
    <li className="flex flex-wrap items-center gap-2 py-1" data-testid="unfinished-role-change" data-identity={id}>
      <span id={nameId} className="min-w-0">
        <Author identityId={id} link={false} />{' '}
        <span className="text-[12px] text-anvil-500 dark:text-anvil-400">
          {ROLE_LABEL[change.from]} to {ROLE_LABEL[change.to]}
        </span>
      </span>
      <div className="ml-auto flex items-center gap-1">
        <Button size="sm" variant="ghost" aria-describedby={nameId} onClick={onDismiss} data-testid="leave-removed">
          Leave removed
        </Button>
        <Button size="sm" variant="outline" aria-describedby={nameId} disabled={disabled} onClick={onFinish} data-testid="finish-role-change">
          Add as {ROLE_LABEL[change.to]}
        </Button>
      </div>
    </li>
  )
}

/**
 * Whether `identity` has accepted an invitation to `repo` (their `consent`), read as soon as the
 * owner has typed a whole identity id (QW4-036: Add used to price and confirm the write before it
 * found out, then signed nothing). A "none" is re-read as the add itself does
 * (`CONSENT_LAG_RETRIES`: a node behind a fresh accept), and while a read runs, a re-read
 * included, nothing is known (null). True for the owner, who needs no consent.
 */
export function useInviteAccepted(repo: RepoRef, identity: string | null): { readonly accepted: boolean | null; readonly checking: boolean; readonly error: string | null; readonly recheck: () => void } {
  const { sdk, ready, network } = useSdk(repoContractIds(repo))
  const own = identity === repo.ownerId
  const state = useAsync<boolean>(
    async (signal) => (await retryWhileMissing(() => findConsent(sdk!, repo, identity!), CONSENT_LAG_RETRIES, undefined, signal)) !== null,
    [ready, repo.repoId, identity ?? '', network],
    { enabled: ready && sdk !== null && identity !== null && !own },
  )
  if (identity === null) return { accepted: null, checking: false, error: null, recheck: state.reload }
  if (own) return { accepted: true, checking: false, error: null, recheck: state.reload }
  const checking = !state.settled || state.loading
  // Check again on someone known not to have accepted keeps that answer while it reads: the form keeps its invite action.
  const known = state.settled && state.error === null ? state.data : null
  return { accepted: checking ? (known === false ? false : null) : known, checking, error: checking ? null : state.error, recheck: state.reload }
}

/**
 * Whether Add may open its confirm for a typed identity: not while the acceptance is being read,
 * nor once it is known to be missing. A read that failed leaves it to the add, which checks the
 * acceptance itself before signing.
 */
export function mayAdd(check: { readonly accepted: boolean | null; readonly error: string | null }): boolean {
  return check.accepted === true || (check.accepted === null && check.error !== null)
}

/** What the add form knows of the typed identity's acceptance: checking, not accepted (with Check again), or a failed read. */
export function ConsentCheck({
  identity,
  check,
  acceptHref,
}: {
  identity: string | null
  check: ReturnType<typeof useInviteAccepted>
  /** The typed identity is the signed-in member's own: where they accept the invitation themselves. */
  acceptHref?: string
}): JSX.Element | null {
  if (identity === null) return null
  if (check.error !== null) {
    return (
      <p role="alert" className="mt-1 text-[12px] text-danger-700 dark:text-danger-400" data-testid="consent-check-error">
        Couldn&apos;t check whether they accepted: {check.error}{' '}
        <button type="button" className="underline" onClick={check.recheck}>
          Try again
        </button>
      </p>
    )
  }
  if (check.accepted === null) {
    return (
      <p role="status" className="mt-1 text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="consent-checking">
        Checking whether they accepted your invitation…
      </p>
    )
  }
  if (check.accepted) return null
  if (acceptHref !== undefined) {
    return (
      <p role="status" className="mt-1 text-[12px] text-caution-700 dark:text-caution-400" data-testid="consent-missing-self">
        You need to accept the invitation before you can be added. Once you have,{' '}
        <button type="button" className="underline" disabled={check.checking} onClick={check.recheck}>
          check again
        </button>
        .
      </p>
    )
  }
  return (
    <p role="status" className="mt-1 text-[12px] text-caution-700 dark:text-caution-400" data-testid="consent-missing">
      <Author identityId={identity} link={false} /> hasn&apos;t accepted your invitation yet. Send them the invite link; you can add them once
      they accept.{' '}
      <button type="button" className="underline" disabled={check.checking} onClick={check.recheck}>
        Check again
      </button>
    </p>
  )
}

/** The add form's action for the signed-in member who hasn't accepted their own invitation yet. */
export function AcceptSelfLink({ href }: { href: string }): JSX.Element {
  return (
    <Link href={href} className={buttonClass({ variant: 'primary' })} data-testid="accept-self">
      Accept the invitation
    </Link>
  )
}

/** What the suggested role may do, under the invitation. */
function RoleWhat({ role }: { role: Role }): JSX.Element {
  return (
    <p className="mt-1 text-[12px] text-anvil-600 dark:text-anvil-400" data-testid="invite-role">
      {ROLE_LABEL[role]}: {ROLE_SUMMARY[role]}
    </p>
  )
}
