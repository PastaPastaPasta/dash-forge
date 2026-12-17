'use client'

import Link from 'next/link'
import { useSyncExternalStore } from 'react'

import { ConnectFlow } from '@/components/org/connect-flow'
import { AddMember, JoinCard, KeyChangeCard, NewOrganization, OrgKeyBackup, changeNeedsMyKey, isRecorded, memberIdentity } from '@/components/org/grow'
import { CopyRequestLink, FinishedNotes, RequestCard } from '@/components/org/request-card'
import { OwnerChip, signersText, useOwnerKind } from '@/components/org/owner-chip'
import { SignInButton } from '@/components/sign-in-button'
import { useAuth } from '@/contexts/auth-context'
import { useDpnsName } from '@/hooks/use-dpns-name'
import { OrgProfileEditor } from '@/components/org/org-profile-editor'
import { PublishOrg } from '@/components/org/publish-org'
import { RepoCard } from '@/components/repo-card'
import { EmptyState, ErrorState, LoadingBlock } from '@/components/ui/states'
import { useAsync } from '@/hooks/use-async'
import { ORGS_ON, needsViewer, useFinished, useOrgRecords, useOrgView } from '@/hooks/use-orgs'
import { useParam } from '@/hooks/use-query-param'
import { useForgeOrg } from '@/hooks/use-forge-org'
import { Button, buttonClass } from '@/components/ui/button'
import { useSdk } from '@/hooks/use-sdk'
import { DEFAULT_NETWORK } from '@/lib/constants'
import { findRequest } from '@/lib/org/requests'
import { givenName, isForgeRoom, type RequestView } from '@/lib/org/service'
import { useRouter } from 'next/navigation'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { dismissedRequests, subscribeDismissed, type OrgRecord } from '@/lib/org/store'
import { NEW_ORG_PARAM, orgNetworkName } from '@/lib/org/gate'
import { otherNetworkSite } from '@/lib/network-sites'
import { listReposByOwner } from '@/lib/view'
import { identityHref } from '@/lib/view/profile-links'
import { shortIdentity } from '@/lib/view/format'

export const NOT_ON_MAINNET = 'Organizations are not available on mainnet yet.'

export function OrgClient(): JSX.Element {
  if (!ORGS_ON) return <OrgsOff />
  return <OrgRoute />
}

function OrgsOff(): JSX.Element {
  const testnet = otherNetworkSite()
  return (
    <div className="mx-auto max-w-3xl" data-testid="org-off">
      <EmptyState
        heading="h1"
        title="Organizations"
        body={`${NOT_ON_MAINNET} They work on testnet, where DASH is free test money.`}
        action={
          testnet !== null ? (
            <a href={`${testnet.url}/org/`} className={buttonClass({ variant: 'primary' })} data-testid="org-off-next">
              Open Organizations on testnet
            </a>
          ) : (
            <Link href="/explore/" className={buttonClass({ variant: 'primary' })} data-testid="org-off-next">
              Explore repositories
            </Link>
          )
        }
      />
    </div>
  )
}

function OrgRoute(): JSX.Element {
  const id = useParam('id')
  const invite = useParam('invite')
  const join = useParam('join')
  const from = useParam('from')
  const fresh = useParam(NEW_ORG_PARAM) !== ''
  if (id !== '' && join !== '') return <JoinPage orgId={id} change={join} from={from} />
  return id === '' ? <OrgHub invite={invite} fresh={fresh} /> : <OrgPage orgId={id} />
}

function OrgHub({ invite, fresh }: { invite: string; fresh: boolean }): JSX.Element {
  const { identity, locked, resuming } = useAuth()
  const records = useOrgRecords()
  const router = useRouter()
  const newMore = useRef<HTMLDetailsElement>(null)
  const collapsed = identity !== null && records.length > 0 && invite === ''
  useEffect(() => {
    if (fresh && collapsed) newMore.current?.scrollIntoView?.({ block: 'start' })
  }, [fresh, collapsed])
  const list =
    records.length > 0 ? (
      <ul className="divide-y divide-anvil-200 rounded-lg border border-anvil-200 dark:divide-anvil-800 dark:border-anvil-800" data-testid="org-list">
        {records.map((r) => (
          <OrgRow key={r.orgId} record={r} />
        ))}
      </ul>
    ) : null
  if (identity === null) {
    const what = invite !== '' ? 'connect the organization you were invited to' : locked ? 'make an organization' : 'make an organization or open yours'
    return (
      <div className="mx-auto max-w-3xl space-y-4">
        <h1 className="text-xl">Organizations</h1>
        {locked ? list : null}
        {resuming ? null : (
          <div className="space-y-3" data-testid="org-signed-out">
            <p className="text-dense">
              {locked ? 'Unlock' : 'Sign in'} to {what}.
            </p>
            <SignInButton />
          </div>
        )}
      </div>
    )
  }
  const create = <NewOrganization key={identity} onDone={(orgId) => router.push(`/org/?id=${encodeURIComponent(orgId)}`)} />
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <h1 className="text-xl">Organizations</h1>
      {list}
      {!collapsed ? (
        create
      ) : (
        <details ref={newMore} className="scroll-mt-16 rounded-lg border border-anvil-200 p-4 dark:border-anvil-800" open={fresh} data-testid="org-new-more">
          <summary className="cursor-pointer text-prose">New organization</summary>
          <div className="mt-3">{create}</div>
        </details>
      )}
      <details className="rounded-lg border border-anvil-200 p-4 dark:border-anvil-800" open={invite !== ''} data-testid="org-connect-more">
        <summary className="cursor-pointer text-prose">Already have a multisig group?</summary>
        <div className="mt-3">
          <ConnectFlow initial={invite} />
        </div>
      </details>
    </div>
  )
}

/** The invitee's page (§12.7): Join (shown with its cost), then the ceremony and signing run while it is open; a reload asks to Approve again. */
function JoinPage({ orgId, change, from }: { orgId: string; change: string; from: string }): JSX.Element {
  const { signer } = useAuth()
  const records = useOrgRecords()
  const forge = useForgeOrg(orgId, orgId, { seeds: from ? [from] : [] })
  const read = forge.read
  const view = forge.changes.find((c) => c.change.id === change) ?? null
  // Done, and nothing left for this tab (Finish keeps the share first): the organization opens.
  const finished = view?.stage === 'done' && !changeNeedsMyKey(view, signer?.identityId ?? null, isRecorded(records, orgId, view))
  const label = view?.change.body.label ?? 'the organization'
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <h1 className="flex flex-wrap items-center gap-2 text-xl">
        {label} <OwnerChip ownerId={orgId} />
      </h1>
      {read === null && forge.error === null ? <LoadingBlock label="Reading the invitation" /> : null}
      {forge.error !== null && read === null ? <ErrorState message={forge.error} onRetry={forge.reload} /> : null}
      {read !== null && view === null ? <p className="text-dense text-anvil-600 dark:text-anvil-300" data-testid="org-join-missing">This invitation isn&apos;t there, or it is no longer valid. Ask for a new link.</p> : null}
      {read !== null && view !== null ? <JoinCard read={read} change={change} label={label} /> : null}
      {read !== null && view !== null ? <KeyChangeCard view={view} read={read} /> : null}
      {finished ? (
        <Link href={`/org/?id=${encodeURIComponent(orgId)}`} className="text-dense font-medium text-forge-700 underline dark:text-forge-400" data-testid="org-join-done">
          Open {label}
        </Link>
      ) : null}
    </div>
  )
}

const NONE_DISMISSED: ReadonlySet<string> = new Set()

function useDismissed(orgId: string): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeDismissed,
    () => dismissedRequests(orgNetworkName(), orgId),
    () => NONE_DISMISSED,
  )
}

function OrgRow({ record: stored }: { record: OrgRecord }): JSX.Element {
  const { view } = useOrgView(stored.orgId)
  const record = view?.record ?? stored
  const waiting = view && !view.reconnect ? view.requests.filter(needsViewer).length : 0
  return (
    <li className="flex items-center justify-between gap-3 px-4 py-3">
      <Link href={`/org/?id=${encodeURIComponent(record.orgId)}`} className="font-medium hover:underline">
        {record.label}
      </Link>
      <span className="text-[12px] text-anvil-500 dark:text-anvil-400">
        {view?.reconnect ? 'Connect again · ' : waiting > 0 ? `${waiting} waiting for your signature · ` : ''}
        {signersText(record.threshold, record.members.length)}
      </span>
    </li>
  )
}

function OrgPage({ orgId }: { orgId: string }): JSX.Element {
  const records = useOrgRecords()
  const record = records.find((r) => r.orgId === orgId) ?? null
  const requestId = useParam('request')
  const sent = useParam('sent') === '1'
  const { view, error, reload } = useOrgView(orgId)
  const dismissed = useDismissed(orgId)
  const finished = useFinishedIds(orgId)

  if (record === null) return <VisitorOrgPage orgId={orgId} />

  if (isForgeRoom(record)) return <ForgeOrgPage orgId={orgId} record={record} requestId={requestId} sent={sent} />
  const shownRecord = view?.record ?? record
  const visible = view?.requests.filter((r) => !dismissed.has(r.request.id)) ?? []
  const isOpen = (r: RequestView): boolean => r.status === 'collecting' || r.status === 'ready' || r.status === 'invalid'
  const open = visible.filter((r) => isOpen(r) && !finished.has(r.request.id))
  const linked = view && requestId !== '' ? findRequest(view.requests, requestId) : null
  const focused = linked && !dismissed.has(linked.request.id) ? linked : null
  const shownLinked = focused !== null && !open.includes(focused) ? focused : null
  const earlier = visible.filter((r) => !isOpen(r) && r !== shownLinked)
  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <h1 className="text-xl" data-testid="org-title">
        {shownRecord.label} · Organization · {signersText(shownRecord.threshold, shownRecord.members.length)}
      </h1>
      <OrgProfileLink orgId={orgId} />

      {view?.reconnect ? (
        <div className="space-y-3" data-testid="org-reconnect">
          <p className="text-dense">The organization changed its keys, and none of yours is in its current roster. Connect it again with the new invite.</p>
          <ConnectFlow />
        </div>
      ) : null}

      {sent && requestId !== '' && (linked === null || focused !== null) ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-forge-500 p-4" data-testid="org-send">
          <p className="text-dense">Send this to your co-signers. They sign it from this page.</p>
          <CopyRequestLink orgId={orgId} requestId={focused?.request.id ?? requestId} />
        </div>
      ) : null}

      {view !== null ? <PublishOrg view={view} /> : null}
      {view !== null ? <OrgProfileEditor view={view} /> : null}

      <section className="space-y-3" aria-label="Open requests">
        <h2 className="text-prose">Open requests</h2>
        <FinishedNotes orgId={orgId} />
        {view === null && error === null ? <LoadingBlock label="Reading the organization's requests" /> : null}
        {error !== null && view === null ? <ErrorState message={error} onRetry={reload} /> : null}
        {view !== null && view.unreadLogs > 0 ? (
          <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="org-unread-logs">
            {view.unreadLogs === 1 ? "One member's messages" : `${view.unreadLogs} members' messages`} could not be read just now, so some signatures may be missing. Forge tries again shortly.
          </p>
        ) : null}
        {linked !== null && focused === null ? (
          <p className="text-dense text-anvil-600 dark:text-anvil-300" data-testid="org-dismissed">
            Dismissed ·{' '}
            <Link href={`/org/?id=${encodeURIComponent(orgId)}`} className="text-forge-700 underline dark:text-forge-400">
              Back to {shownRecord.label}
            </Link>
          </p>
        ) : null}
        {view !== null && open.length === 0 && linked === null ? <p className="text-dense text-anvil-500 dark:text-anvil-400">Nothing waiting.</p> : null}
        {view !== null && shownLinked !== null ? <RequestCard view={view} request={shownLinked} highlight /> : null}
        {view !== null ? open.map((r) => <RequestCard key={r.request.id} view={view} request={r} highlight={r.request.id === requestId} />) : null}
        {view !== null && earlier.length > 0 ? (
          <details>
            <summary className="cursor-pointer text-dense text-anvil-600 dark:text-anvil-300">Earlier requests ({earlier.length})</summary>
            <div className="mt-3 space-y-3">
              {earlier.map((r) => (
                <RequestCard key={r.request.id} view={view} request={r} />
              ))}
            </div>
          </details>
        ) : null}
      </section>

      <OrgRepos orgId={orgId} canCreate />

      <details className="rounded-lg border border-anvil-200 p-4 dark:border-anvil-800">
        <summary className="cursor-pointer text-prose">Signers ({shownRecord.members.length})</summary>
        <ul className="mt-2 space-y-1 text-dense">
          {shownRecord.members.map((m) => (
            <li key={m.authPub}>
              {m.name ? givenName(m.name) : `Signer ${m.index}`}
              {m.authPub === shownRecord.authPub ? <span className="text-anvil-500 dark:text-anvil-400"> (you)</span> : null}
            </li>
          ))}
        </ul>
        <p className="mt-2 text-[12px] text-anvil-500 dark:text-anvil-400">Change signers and the number of signatures required at multisig.dashhq.org.</p>
      </details>
    </div>
  )
}

function OrgProfileLink({ orgId }: { orgId: string }): JSX.Element {
  return <Link href={identityHref(orgId)} className="text-dense text-forge-700 underline dark:text-forge-400">View public profile</Link>
}

/**
 * An organization this browser is not a member of: its name, "Organization · N of M" and its
 * repositories. Only a signed-in member of a multisig-made one has a next step here, collapsed:
 * connecting it with its group invite.
 */
function VisitorOrgPage({ orgId }: { orgId: string }): JSX.Element {
  const { identity } = useAuth()
  const owner = useOwnerKind(orgId)
  const dpns = useDpnsName(orgId)
  const name = owner.name ?? dpns ?? shortIdentity(orgId)
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <h1 className="flex flex-wrap items-center gap-2 text-xl" data-testid="org-title">
        {name} <OwnerChip ownerId={orgId} />
      </h1>
      <OrgProfileLink orgId={orgId} />
      {identity !== null && owner.isOrg && owner.forgeMade === false ? (
        <details className="rounded-lg border border-anvil-200 p-4 dark:border-anvil-800" data-testid="org-connect-more">
          <summary className="cursor-pointer text-prose">One of its members? Connect it</summary>
          <div className="mt-3">
            <ConnectFlow />
          </div>
        </details>
      ) : null}
      <OrgRepos orgId={orgId} />
    </div>
  )
}

function useFinishedIds(orgId: string): ReadonlySet<string> {
  const notes = useFinished(orgId)
  return useMemo(() => new Set(notes.map((n) => n.id)), [notes])
}

/** Read again when this tab finishes one of the organization's requests, and once more after the reads catch up. */
const REPOS_AGAIN_MS = 6_000

/** A request read before as not done now reads as done, finished by another member's signature (this tab's own are `skip`). */
export function turnedDone(before: ReadonlyMap<string, RequestView['status']>, requests: readonly RequestView[], skip: ReadonlySet<string>): boolean {
  return requests.some((r) => r.status === 'done' && !skip.has(r.request.id) && before.has(r.request.id) && before.get(r.request.id) !== 'done')
}

function useOrgRepos(orgId: string) {
  const { sdk, ready } = useSdk()
  const finished = useFinished(orgId).length
  const finishedIds = useFinishedIds(orgId)
  const requests = useOrgView(orgId).view?.requests
  const seen = useRef<ReadonlyMap<string, RequestView['status']> | null>(null)
  const repos = useAsync(() => listReposByOwner(sdk!, orgId, { network: DEFAULT_NETWORK, counts: true }), [orgId, ready], { enabled: ready && sdk !== null })
  const { reload } = repos
  useEffect(() => {
    if (finished === 0) return
    reload()
    const again = setTimeout(reload, REPOS_AGAIN_MS)
    return () => clearTimeout(again)
  }, [finished, reload])
  // Done reads as done once its writes read back, so one read of the repositories then is enough.
  useEffect(() => {
    if (requests === undefined) return
    const before = seen.current
    seen.current = new Map(requests.map((r) => [r.request.id, r.status]))
    if (before !== null && turnedDone(before, requests, finishedIds)) reload()
  }, [requests, finishedIds, reload])
  return repos
}

/**
 * An organization made or grown in Forge (§12.7): one primary action (New repository while it has
 * none, with Add a member as a secondary one; else Add a member), the change in progress, open
 * requests, and the rest collapsed.
 */
function ForgeOrgPage({ orgId, record, requestId, sent }: { orgId: string; record: OrgRecord; requestId: string; sent: boolean }): JSX.Element {
  const { view, error, reload } = useOrgView(orgId)
  const forge = useForgeOrg(orgId, record.room, { seeds: record.identityId ? [record.identityId] : [] })
  const repos = useOrgRepos(orgId)
  const read = forge.read
  const current = read?.current ?? null
  const label = view?.record.label || record.label
  const threshold = current?.config.threshold ?? view?.roster.threshold ?? record.threshold
  const size = current?.config.participants.length ?? view?.roster.members.length ?? record.members.length
  const { signer } = useAuth()
  const records = useOrgRecords()
  const dismissed = useDismissed(orgId)
  // A done change stays while this member's tab still has its share to keep (Finish).
  const active = forge.changes.filter((c) => (c.stage !== 'done' && c.stage !== 'stale') || (c.stage === 'done' && changeNeedsMyKey(c, signer?.identityId ?? null, isRecorded(records, orgId, c))))
  const noRepos = repos.data !== null && repos.data.owned.length === 0
  const finished = useFinishedIds(orgId)
  const visible = view?.requests.filter((r) => !dismissed.has(r.request.id)) ?? []
  const isOpen = (r: RequestView): boolean => r.status === 'collecting' || r.status === 'ready' || r.status === 'invalid'
  const open = visible.filter((r) => isOpen(r) && !finished.has(r.request.id))
  const linked = view !== null && requestId !== '' ? findRequest(view.requests, requestId) : null
  const focused = linked !== null && !dismissed.has(linked.request.id) ? linked : null
  const shownLinked = focused !== null && !open.includes(focused) ? focused : null
  const earlier = visible.filter((r) => !isOpen(r) && r !== shownLinked)
  const showRequestLoading = read !== null && view === null && error === null
  const showRequestError = error !== null && view === null && (read !== null || forge.error !== error)
  const showRequestsSection =
    showRequestLoading ||
    showRequestError ||
    (view !== null &&
      (open.length > 0 ||
        shownLinked !== null ||
        earlier.length > 0 ||
        view.unreadLogs > 0 ||
        (linked !== null && focused === null)))
  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <h1 className="text-xl" data-testid="org-title">
        {label} · Organization · {signersText(threshold, size)}
      </h1>
      <OrgProfileLink orgId={orgId} />
      {sent && requestId !== '' && (linked === null || focused !== null) ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-forge-500 p-4" data-testid="org-send">
          <p className="text-dense">Send this to your co-signers. They sign it from this page.</p>
          <CopyRequestLink orgId={orgId} requestId={focused?.request.id ?? requestId} />
        </div>
      ) : null}
      {read === null && forge.error === null ? <LoadingBlock label="Reading the organization" /> : null}
      {forge.error !== null && read === null ? <ErrorState message={forge.error} onRetry={forge.reload} /> : null}
      {read !== null ? active.map((c) => <KeyChangeCard key={c.change.id} view={c} read={read} />) : null}
      {/* Forge-made orgs publish their roster/profile during creation and key changes, not via PublishOrg. */}
      {view !== null ? <OrgProfileEditor view={view} /> : null}
      {read !== null && current !== null && active.length === 0 && repos.data !== null ? (
        <OrgNextStep orgId={orgId} noRepos={noRepos}>
          {(close) => (
            <AddMember read={read} label={label} onInvited={() => {
              close()
              forge.reload()
            }} />
          )}
        </OrgNextStep>
      ) : null}
      <FinishedNotes orgId={orgId} />
      {showRequestsSection ? (
        <section className="space-y-3" aria-label="Open requests">
          <h2 className="text-prose">Open requests</h2>
          {showRequestLoading ? <LoadingBlock label="Reading the organization's requests" /> : null}
          {showRequestError ? <ErrorState message={error} onRetry={reload} /> : null}
          {view !== null && view.unreadLogs > 0 ? (
            <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="org-unread-logs">
              {view.unreadLogs === 1 ? "One member's messages" : `${view.unreadLogs} members' messages`} could not be read just now, so some signatures may be missing. Forge tries again shortly.
            </p>
          ) : null}
          {linked !== null && focused === null ? (
            <p className="text-dense text-anvil-600 dark:text-anvil-300" data-testid="org-dismissed">
              Dismissed ·{' '}
              <Link href={`/org/?id=${encodeURIComponent(orgId)}`} className="text-forge-700 underline dark:text-forge-400">
                Back to {label}
              </Link>
            </p>
          ) : null}
          {view !== null && shownLinked !== null ? <RequestCard view={view} request={shownLinked} highlight /> : null}
          {view !== null ? open.map((r) => <RequestCard key={r.request.id} view={view} request={r} highlight={r === linked} />) : null}
          {view !== null && earlier.length > 0 ? (
            <details>
              <summary className="cursor-pointer text-dense text-anvil-600 dark:text-anvil-300">Earlier requests ({earlier.length})</summary>
              <div className="mt-3 space-y-3">
                {earlier.map((r) => (
                  <RequestCard key={r.request.id} view={view} request={r} />
                ))}
              </div>
            </details>
          ) : null}
        </section>
      ) : null}
      <ReposSection orgId={orgId} canCreate={!noRepos} repos={repos} />
      <details className="rounded-lg border border-anvil-200 p-4 dark:border-anvil-800" data-testid="org-signers">
        <summary className="cursor-pointer text-prose">
          Signers ({size}){size > 1 ? ` · ${threshold} must sign` : ''}
        </summary>
        <ul className="mt-2 space-y-1 text-dense">
          {(current?.config.participants ?? []).map((p) => (
            <li key={p.authPub}>
              {p.name ? givenName(p.name) : `Signer ${p.index}`}
              {read && memberIdentity(read, p.authPub) === record.identityId ? <span className="text-anvil-500 dark:text-anvil-400"> (you)</span> : null}
            </li>
          ))}
        </ul>
        {current ? (
          <p className="mt-2 text-[12px] text-anvil-500 dark:text-anvil-400">
            Keys {current.config.keys.map((k) => k.keyId).join(', ')} · key set {current.cid.slice(0, 12)}
          </p>
        ) : null}
      </details>
      <OrgKeyBackup />
    </div>
  )
}

/**
 * The organization's next step (§12.7): New repository while it has none, with Add a member beside
 * it as a secondary action, so a 1-of-1 organization shows how to add a co-signer; else Add a member.
 * While the form is open, its Invite is the one primary button.
 */
export function OrgNextStep({ orgId, noRepos, children }: { orgId: string; noRepos: boolean; children: (close: () => void) => ReactNode }): JSX.Element {
  const [adding, setAdding] = useState(false)
  return (
    <div className="space-y-3">
      {noRepos || !adding ? (
        <div className="flex flex-wrap items-center gap-3">
          {noRepos ? (
            <Link href={`/new/?owner=${encodeURIComponent(orgId)}`} className={buttonClass({ variant: adding ? 'outline' : 'primary' })} data-testid="org-primary-new-repo">
              New repository
            </Link>
          ) : null}
          {adding ? null : (
            <Button variant={noRepos ? 'outline' : 'primary'} onClick={() => setAdding(true)} data-testid={noRepos ? 'org-add-member-open' : 'org-primary-add-member'}>
              Add a member
            </Button>
          )}
        </div>
      ) : null}
      {adding ? (
        <section className="rounded-lg border border-anvil-200 p-4 dark:border-anvil-800" data-testid="org-add-member-section">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-prose">Add a member</h2>
            <Button variant="ghost" size="sm" onClick={() => setAdding(false)} data-testid="org-add-member-cancel">
              Cancel
            </Button>
          </div>
          <div className="mt-3">{children(() => setAdding(false))}</div>
        </section>
      ) : null}
    </div>
  )
}

function OrgRepos({ orgId, canCreate = false }: { orgId: string; canCreate?: boolean }): JSX.Element {
  return <ReposSection orgId={orgId} canCreate={canCreate} repos={useOrgRepos(orgId)} />
}

function ReposSection({ orgId, canCreate, repos }: { orgId: string; canCreate: boolean; repos: ReturnType<typeof useOrgRepos> }): JSX.Element {
  return (
    <section className="space-y-3" aria-label="Repositories">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-prose">Repositories</h2>
        {canCreate ? (
          <Link href={`/new/?owner=${encodeURIComponent(orgId)}`} className="text-dense text-forge-700 underline dark:text-forge-400">
            New repository
          </Link>
        ) : null}
      </div>
      {repos.error ? <ErrorState message={repos.error} onRetry={repos.reload} /> : null}
      {repos.data === null && !repos.error ? <LoadingBlock /> : null}
      {repos.data !== null && repos.data.owned.length === 0 ? <p className="text-dense text-anvil-500 dark:text-anvil-400">No repositories yet.</p> : null}
      {repos.data !== null && repos.data.owned.length > 0 ? (
        <div className="grid gap-3 sm:grid-cols-2">
          {repos.data.owned.map((r) => (
            <RepoCard key={r.key} repo={r} showOwner={false} />
          ))}
        </div>
      ) : null}
    </section>
  )
}
