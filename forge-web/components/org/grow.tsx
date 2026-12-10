'use client'

/**
 * Making and growing an organization in Forge (docs/design/organizations.md §12.7): New
 * organization (name → Create → funding → steps), Add a member (→ Invite → a link and the steps),
 * joining from that link, the step list of a change, and the backup of the member's key. One
 * obvious next step per screen; the rest collapsed.
 */

import { Check, Circle, Link2, Loader2 } from 'lucide-react'
import Link from 'next/link'
import { useEffect, useState } from 'react'

import { writesPausedReason } from '@/lib/devnet-notice'
import { UnlockMore } from '@/components/auth/unlock-more'
import { FaucetButton } from '@/components/faucet-links'
import { SyncKeySheet, useSyncKeyGuard, ADD_SYNC_KEY, TURN_ON_ACTION } from '@/components/storage/sync-key-sheet'
import { Button } from '@/components/ui/button'
import { CostPreview } from '@/components/ui/cost-preview'
import { CopyRow } from '@/components/ui/copy-row'
import { FiatNote } from '@/components/ui/fiat-note'
import { Dialog } from '@/components/ui/dialog'
import { Field, Input } from '@/components/ui/input'
import { useOrgWriteGuard } from '@/components/org/use-org-guard'
import { useAuth } from '@/contexts/auth-context'
import { useCopy } from '@/hooks/use-copy'
import { useOrgKey } from '@/hooks/use-org-key'
import { approveChange, useChangeApproved } from '@/hooks/use-forge-org'
import { refreshOrgs, useOrgRecords } from '@/hooks/use-orgs'
import { usePathname, useSearchParams } from '@/hooks/use-route'
import { useSdk } from '@/hooks/use-sdk'
import { useUserSyncStatus } from '@/hooks/use-user-sync'
import { DEFAULT_NETWORK, NETWORKS } from '@/lib/constants'
import { faucetUrls, fillsAddress } from '@/lib/faucets'
import { changePartCost, inviteCost, orgCreateCost } from '@/lib/org/cost'
import { ORG_DEPOSIT_DASH, ORG_DEPOSIT_DUFFS, coreFunding } from '@/lib/org/funding'
import { orgNetworkName } from '@/lib/org/gate'
import { canDiscardOrg, changePartOf, createOrganization, discardOrgJournal, dgJoinCommand, dgSyncOnCommand, joinChange, joinLink, keyChangeViews, openPhrase, readOrgJournal, startChange, type ChangeStage, type CreateStep, type ForgeOrgRead, type KeyChangeView, type OrgJournal } from '@/lib/org/grow-service'
import { orgPortFor } from '@/lib/org/service'
import type { OrgRecord } from '@/lib/org/store'
import { ensureSdk } from '@/lib/sdk'
import { errorMessage } from '@/lib/utils'
import { keyStepOf } from '@/lib/user-sync/session'
import { resolveDpnsId, resolveDpnsName } from '@/lib/view/dpns'
import { shortIdentity } from '@/lib/view/format'
import { namedAction, spendAction } from '@/lib/spend-toast'
import { syncSettingsHref } from '@/lib/settings-links'

const NOTE = 'text-[12px] text-anvil-500 dark:text-anvil-400'
const CARD = 'rounded-lg border border-anvil-200 p-4 dark:border-anvil-800'

/**
 * The one next step when this browser lacks the sync key (§12.2): add the identity's key, or, for
 * an identity with no sync key yet, turn sync on with a first one, both from the recovery phrase.
 */
export function SyncFirst({ what }: { what: string }): JSX.Element {
  const { unlockScope } = useAuth()
  const status = useUserSyncStatus()
  const pathname = usePathname()
  const search = useSearchParams().toString()
  const [open, setOpen] = useState(false)
  const checkSync = useSyncKeyGuard()
  const paused = writesPausedReason()
  const step = keyStepOf(status)
  // A reloaded tab holds the signing key only: the sync key opens with the rest of the vault, here.
  if (unlockScope === 'signing') {
    return (
      <div data-testid="org-sync-first">
        <UnlockMore title={`Unlock this tab to ${what}`} testId={`org-sync-unlock-${what.replace(/\W+/g, '-')}`} />
      </div>
    )
  }
  return (
    <div className="space-y-2" data-testid="org-sync-first">
      <p className="text-dense">Turn on settings sync to {what}. Forge keeps your organization key with your synced settings, so every device you sign in on has it.</p>
      {step !== null ? (
        <>
          <Button variant="primary" disabled={step === 'first' && paused !== null} onClick={() => { if (checkSync(step)) setOpen(true) }} data-testid={step === 'add' ? 'org-sync-add' : 'org-sync-turn-on'}>
            {step === 'add' ? ADD_SYNC_KEY : TURN_ON_ACTION}
          </Button>
          {step === 'first' && paused ? <p>{paused}</p> : null}
          <SyncKeySheet mode={step} open={open} onClose={() => setOpen(false)} />
        </>
      ) : (
        <Link href={syncSettingsHref(search ? `${pathname}?${search}` : pathname)} className="text-dense font-medium text-forge-700 underline dark:text-forge-400" data-testid="org-sync-link">
          Turn on sync
        </Link>
      )}
    </div>
  )
}

export interface Step {
  readonly label: string
  readonly state: 'done' | 'now' | 'later'
  readonly detail?: string
}

export function StepList({ steps, testId }: { steps: readonly Step[]; testId?: string }): JSX.Element {
  return (
    <ol className="space-y-1.5" data-testid={testId}>
      {steps.map((s) => (
        <li key={s.label} className="flex items-start gap-2 text-dense" data-state={s.state}>
          {s.state === 'done' ? (
            <Check className="mt-0.5 h-4 w-4 shrink-0 text-verify-700 dark:text-verify-400" aria-hidden />
          ) : s.state === 'now' ? (
            <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-forge-700 dark:text-forge-400" aria-hidden />
          ) : (
            <Circle className="mt-0.5 h-4 w-4 shrink-0 text-anvil-300 dark:text-anvil-600" aria-hidden />
          )}
          <span>
            {s.label}
            {s.detail ? <span className={`block ${NOTE}`}>{s.detail}</span> : null}
          </span>
        </li>
      ))}
    </ol>
  )
}

const CREATE_STEPS: readonly { readonly step: CreateStep; readonly label: string }[] = [
  { step: 'key', label: 'Your organization key' },
  { step: 'funding', label: 'Funding' },
  { step: 'keys', label: 'Making its keys' },
  { step: 'identity', label: 'Creating the organization' },
  { step: 'profile', label: 'Publishing its profile' },
]

export function createSteps(at: CreateStep, detail?: string): Step[] {
  const order = CREATE_STEPS.map((s) => s.step)
  const now = at === 'done' ? order.length : order.indexOf(at)
  return CREATE_STEPS.map((s, i) => ({ label: s.label, state: i < now ? 'done' : i === now ? 'now' : 'later', ...(i === now && detail ? { detail } : {}) }))
}

/** New organization (§12.7): a name, Create, then the steps; a closed tab resumes from its journal. */
export function NewOrganization({ onDone }: { onDone?: (orgId: string) => void }): JSX.Element {
  const { identity, signer } = useAuth()
  const key = useOrgKey()
  const [name, setName] = useState('')
  const [running, setRunning] = useState(false)
  const [step, setStep] = useState<{ at: CreateStep; detail?: string } | null>(null)
  const [deposit, setDeposit] = useState<{ address: string; duffs: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<OrgJournal | null | undefined>(undefined)
  const [discardOpen, setDiscardOpen] = useState(false)
  const network = orgNetworkName()

  useEffect(() => {
    if (identity === null) return
    let active = true
    void readOrgJournal(network, identity).then(
      (j) => { if (active) setPending(j ?? null) },
      (e: unknown) => { if (active) setError(errorMessage(e)) },
    )
    return () => { active = false }
  }, [identity, network])

  const refreshPending = async (creator: string): Promise<void> => {
    try {
      setPending((await readOrgJournal(network, creator)) ?? null)
    } catch (e) {
      setPending(undefined)
      setError(errorMessage(e))
    }
  }

  const run = async (label: string): Promise<void> => {
    const forge = NETWORKS[DEFAULT_NETWORK].v2
    if (signer === null || forge === null) {
      setError('Sign in to Forge first: the organization is created with your identity.')
      return
    }
    setRunning(true)
    setError(null)
    setStep({ at: 'key' })
    try {
      const phrase = await key.phrase()
      const sdk = await ensureSdk(DEFAULT_NETWORK)
      const port = orgPortFor(sdk, forge)
      const me = (await resolveDpnsName(sdk, signer.identityId, DEFAULT_NETWORK).catch(() => null)) ?? shortIdentity(signer.identityId)
      const record = await createOrganization(
        { sdk, port, forge, network, auth: signer },
        {
          label,
          name: me,
          phrase,
          lockIndex: 0,
          expectedChange: pending?.change ?? null,
          funding: coreFunding(sdk, DEFAULT_NETWORK, network, phrase),
          onStep: (at, detail) => setStep({ at, ...(detail ? { detail } : {}) }),
          onDeposit: (address, duffs) => setDeposit({ address, duffs }),
          pointer: (orgId, p) => key.pointer(orgId, p),
        },
      )
      refreshOrgs()
      setPending(null)
      onDone?.(record.orgId)
    } catch (e) {
      setError(errorMessage(e))
      await refreshPending(signer.identityId)
      setStep(null)
      setDeposit(null)
    } finally {
      setRunning(false)
    }
  }

  const discard = async (): Promise<void> => {
    if (!pending || pending.creator !== identity) return
    setDiscardOpen(false)
    setRunning(true)
    setError(null)
    try {
      await discardOrgJournal(pending)
      setPending(null)
      setName('')
      requestAnimationFrame(() => document.getElementById('org-name')?.focus())
    } catch (e) {
      setError(errorMessage(e))
      await refreshPending(identity)
    } finally {
      setRunning(false)
    }
  }

  if (key.state === 'no-sync') {
    return (
      <section className={CARD} data-testid="org-new">
        <h2 className="text-prose">New organization</h2>
        <div className="mt-3">
          <SyncFirst what="create an organization" />
        </div>
      </section>
    )
  }
  const faucet = faucetUrls().find(fillsAddress)
  const create = orgCreateCost()
  const createCost = { member: Number(create.member.toPrecision(2)), org: Number(create.org.toPrecision(2)) }
  return (
    <section className={CARD} data-testid="org-new">
      <h2 className="text-prose">New organization</h2>
      {step === null ? (
        pending ? (
          <div className="mt-3 space-y-2">
            <p className="text-dense [overflow-wrap:anywhere]">Continue setting up {pending.label} where you left off.</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" className="h-auto min-h-9 whitespace-normal [overflow-wrap:anywhere]" disabled={running} onClick={() => void run(pending.label)} data-testid="org-new-resume">
                Continue creating {pending.label}
              </Button>
              {canDiscardOrg(pending) ? (
                <Button disabled={running} onClick={() => setDiscardOpen(true)}>Discard</Button>
              ) : null}
            </div>
            <Dialog
              open={discardOpen}
              onClose={() => setDiscardOpen(false)}
              title="Discard organization setup?"
              description="Any DASH already sent stays at the deposit address. Discarding does not refund it, and it counts toward the next organization you create."
              footer={
                <>
                  <Button onClick={() => setDiscardOpen(false)}>Cancel</Button>
                  <Button variant="danger" onClick={() => void discard()}>Discard setup</Button>
                </>
              }
            >
              <p className="break-all font-mono text-dense">{pending.depositAddress}</p>
            </Dialog>
          </div>
        ) : (
          <form
            className="mt-3 space-y-3"
            onSubmit={(e) => {
              e.preventDefault()
              if (pending === null && name.trim()) void run(name.trim())
            }}
          >
            <p className="text-dense text-anvil-600 dark:text-anvil-300">An organization owns repositories. You start as its only signer and add members later.</p>
            <Field label="Name" htmlFor="org-name">
              <Input id="org-name" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} autoComplete="off" data-testid="org-name" />
            </Field>
            <p className="text-dense">Deposit at least {ORG_DEPOSIT_DUFFS / 1e8} DASH at the address shown next. We suggest {ORG_DEPOSIT_DASH} DASH<FiatNote dash={ORG_DEPOSIT_DASH} />.</p>
            <p className={NOTE}>You pay about {createCost.member} DASH<FiatNote dash={createCost.member} /> for setup. The organization pays about {createCost.org} DASH from its deposit.</p>
            <Button variant="primary" type="submit" disabled={pending !== null || name.trim() === '' || key.state !== 'ready'} data-testid="org-create">
              Create
            </Button>
          </form>
        )
      ) : (
        <div className="mt-3 space-y-3" data-testid="org-create-progress">
          <StepList steps={createSteps(step.at, step.detail)} testId="org-create-steps" />
          {step.at === 'funding' && deposit !== null && deposit.duffs < ORG_DEPOSIT_DUFFS ? (
            <OrgFunding address={deposit.address} faucet={faucet} received={deposit.duffs} />
          ) : null}
          {running ? <p className={NOTE}>You can close this page: opening it again continues.</p> : null}
        </div>
      )}
      {error ? (
        <p role="alert" className="mt-3 text-dense text-danger-700 dark:text-danger-400" data-testid="org-new-error">
          {error}
        </p>
      ) : null}
    </section>
  )
}

/**
 * The funding step (§12.5 step 2): the faucet on testnet; why the organization needs a deposit of its
 * own (it is a new identity, and identity credits can't create one: it starts from an asset lock to
 * its own address); the minimum and suggested amounts; what has arrived so far; and the address for
 * another wallet, open when there is no faucet.
 */
export function OrgFunding({ address, faucet, received = 0 }: { address: string; faucet: string | undefined; received?: number }): JSX.Element {
  const min = ORG_DEPOSIT_DUFFS / 1e8
  return (
    <div className="space-y-2" data-testid="org-funding">
      {faucet ? <FaucetButton url={faucet} address={address} amountDash={ORG_DEPOSIT_DASH} /> : null}
      <p className="text-dense" data-testid="org-funding-amount">
        Your identity&apos;s credits can&apos;t create another identity, so the organization starts from its own deposit. Send at least{' '}
        <span className="font-mono">{min} DASH</span>
        <FiatNote dash={min} />; <span className="font-mono">{ORG_DEPOSIT_DASH} DASH</span>
        <FiatNote dash={ORG_DEPOSIT_DASH} /> is suggested.
      </p>
      {received > 0 ? (
        <p className="text-dense" data-testid="org-funding-received">
          <span className="font-mono">{received / 1e8} DASH</span> has arrived. Send the rest to the same address.
        </p>
      ) : null}
      <details className={NOTE} open={!faucet}>
        <summary className="cursor-pointer">Fund it from another wallet</summary>
        <p className="mt-1 break-all font-mono" data-testid="org-deposit-address">
          {address}
        </p>
        <p>The deposit becomes the organization&apos;s credits.</p>
      </details>
    </div>
  )
}

const STAGE_INDEX: Record<ChangeStage, number> = { joining: 0, keys: 1, signing: 2, finishing: 2, done: 3, stale: -1 }

export function changeSteps(v: KeyChangeView): Step[] {
  const at = STAGE_INDEX[v.stage]
  const labels = [`Joined (${v.joined} of ${v.size})`, 'Making keys', 'Signing', 'Done']
  return labels.map((label, i) => ({ label, state: i < at || v.stage === 'done' ? 'done' : i === at ? 'now' : 'later' }))
}

function useLink(path: string): [boolean, () => Promise<void>, string] {
  const href = typeof window === 'undefined' ? path : `${window.location.origin}${process.env.NEXT_PUBLIC_BASE_PATH || ''}${path}`
  const [copied, copy] = useCopy(href)
  return [copied, copy, href]
}

function CopyJoinLink({ path }: { path: string }): JSX.Element {
  const [copied, copy, href] = useLink(path)
  return (
    <div className="space-y-1">
      <Button size="sm" variant="outline" onClick={() => void copy()} data-testid="org-copy-join">
        {copied ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Link2 className="h-3.5 w-3.5" aria-hidden />}
        {copied ? 'Copied' : 'Copy invite link'}
      </Button>
      <p className={`break-all font-mono ${NOTE}`} data-testid="org-join-link">
        {href}
      </p>
    </div>
  )
}

/**
 * Whether this tab's member key has a step to take in `view` (§12.3 client duties): the author's
 * config once everyone joined, and every later step of a member who joined; once done, keeping its
 * share while this browser's record of the organization is not the new set yet.
 */
export function changeNeedsMyKey(view: KeyChangeView, me: string | null, recorded: boolean): boolean {
  if (me === null || view.stage === 'stale') return false
  const { change } = view
  const mine = change.body.members.indexOf(me)
  const joined = mine >= 0 && change.hellos[mine] !== null
  if (view.stage === 'done') return joined && !recorded
  if (view.stage === 'joining') return change.authorIdentity === me && change.config === null && change.hellos.every((h) => h !== null)
  return joined || change.authorIdentity === me
}

/** Whether this browser's record of the organization is `view`'s new set already. */
export const isRecorded = (records: readonly OrgRecord[], orgId: string, view: KeyChangeView): boolean =>
  records.some((r) => r.orgId === orgId && r.threshold === view.threshold && r.members.length === view.size)

/**
 * One pending change of signers: its steps, the link to send, and, when this member's tab has
 * steps to take, what they cost and Approve. The tab spends only after that press (or Join).
 */
export function KeyChangeCard({ view, read }: { view: KeyChangeView; read: ForgeOrgRead }): JSX.Element {
  const { signer } = useAuth()
  const key = useOrgKey()
  const guard = useOrgWriteGuard()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const me = signer?.identityId ?? null
  const mine = me !== null ? view.change.body.members.indexOf(me) : -1
  // Approve with a hello is a current signer's; an invitee joins from its own card (JoinCard), not here.
  const currentSigner = me !== null && (read.current?.config.participants ?? []).some((p) => memberIdentity(read, p.authPub) === me)
  const needsHello = mine >= 0 && view.change.hellos[mine] === null && currentSigner
  const isAuthor = me === view.change.authorIdentity
  const recorded = isRecorded(useOrgRecords(), read.orgId, view)
  const approved = useChangeApproved(read.orgId, view.change.id, me)
  const hasSteps = changeNeedsMyKey(view, me, recorded)
  const asks = needsHello || (hasSteps && !approved)
  // A reloaded tab holds the signing key only: its steps wait for the organization key, so ask for it here.
  const waitsForKey = key.state === 'no-sync' && (needsHello || hasSteps)
  const cost = asks && me !== null ? changePartCost(changePartOf(view, read, me, recorded)) : null
  const currentIds = new Set((read.current?.config.participants ?? []).map((p) => memberIdentity(read, p.authPub)))
  const incoming = view.change.body.members.filter((id) => !currentIds.has(id))
  const approve = async (): Promise<void> => {
    const forge = NETWORKS[DEFAULT_NETWORK].v2
    if (!signer || forge === null || cost === null || !guard(cost, view.stage === 'done' ? 'finish this change' : 'approve this change')) return
    setBusy(true)
    setError(null)
    try {
      if (needsHello) {
        const sdk = await ensureSdk(DEFAULT_NETWORK)
        const name = (await resolveDpnsName(sdk, signer.identityId, DEFAULT_NETWORK).catch(() => null)) ?? shortIdentity(signer.identityId)
        const phrase = openPhrase(await key.phrase())
        await spendAction(namedAction('Signer change approved'), (tag) =>
          joinChange({ sdk, port: orgPortFor(sdk, forge), forge, network: orgNetworkName(), auth: tag(signer) }, read, phrase, view.change.id, name),
        )
      }
      approveChange(read.orgId, view.change.id, signer.identityId)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className={`${CARD} space-y-3`} data-testid="org-change" data-stage={view.stage}>
      <h2 className="text-prose">
        Change signers to {view.threshold} of {view.size}
      </h2>
      {incoming.length > 0 ? (
        <p className="text-dense" data-testid="org-change-adds">
          Adds {incoming.map((id) => shortIdentity(id)).join(', ')} as {incoming.length === 1 ? 'a signer' : 'signers'}; {view.threshold} of {view.size} will sign.
        </p>
      ) : null}
      <StepList steps={changeSteps(view)} testId="org-change-steps" />
      {waitsForKey ? (
        <SyncFirst what={needsHello ? 'approve this change' : 'continue this change'} />
      ) : cost !== null ? (
        <div className="space-y-2">
          <CostPreview cost={cost} />
          <Button variant="primary" loading={busy} onClick={() => void approve()} data-testid="org-change-approve">
            {view.stage === 'done' ? 'Finish' : 'Approve'}
          </Button>
        </div>
      ) : null}
      {isAuthor && view.stage === 'joining' && view.joined < view.size ? (
        <div className="space-y-1">
          <p className="text-dense">Send this link to the new members. Their pages make the keys and sign by themselves.</p>
          <CopyJoinLink path={joinLink(read.orgId, view.change.id, view.change.authorIdentity)} />
          <details className={NOTE} data-testid="org-join-dg">
            <summary className="cursor-pointer">Using dg?</summary>
            <p className="mt-1">A new member who uses dg turns on settings sync first, if it is off (dg keeps the organization key there):</p>
            <CopyRow text={dgSyncOnCommand()} label="Copy the dg settings sync command" className="mt-1" />
            <p className="mt-1">Then joins with:</p>
            <CopyRow text={dgJoinCommand(read.orgId, view.change.id)} label="Copy the dg org join command" className="mt-1" />
          </details>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-dense text-danger-700 dark:text-danger-400">
          {error}
        </p>
      ) : null}
    </section>
  )
}

/** Add a member (§12.7): a Forge name or identity id and how many signatures, then Invite. */
export function AddMember({ read, label, onInvited }: { read: ForgeOrgRead; label: string; onInvited?: (change: string) => void }): JSX.Element {
  const { signer } = useAuth()
  const { sdk } = useSdk()
  const key = useOrgKey()
  const current = read.current
  const size = current?.config.participants.length ?? 0
  const [who, setWho] = useState('')
  const [threshold, setThreshold] = useState(current?.config.threshold ?? 1)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => setThreshold(current?.config.threshold ?? 1), [current?.cid, current?.config.threshold])
  if (current === null) return <></>
  const invite = async (): Promise<void> => {
    const forge = NETWORKS[DEFAULT_NETWORK].v2
    if (!signer || forge === null || sdk === null) return
    setBusy(true)
    setError(null)
    try {
      const text = who.trim()
      const id = /^[1-9A-HJ-NP-Za-km-z]{42,44}$/.test(text) ? text : await resolveDpnsId(sdk, text.replace(/\.dash$/i, ''), DEFAULT_NETWORK)
      if (!id) throw new Error(`No Forge identity is named ${text}.`)
      const members = [...new Set([...current.config.participants.map((p) => memberIdentity(read, p.authPub)).filter((x): x is string => x !== null), id])]
      if (members.length !== size + 1) throw new Error(members.length === size ? 'They are already a signer.' : "Forge couldn't match every current signer to a Forge identity.")
      const me = (await resolveDpnsName(sdk, signer.identityId, DEFAULT_NETWORK).catch(() => null)) ?? shortIdentity(signer.identityId)
      const phrase = openPhrase(await key.phrase())
      const change = await spendAction(namedAction(`Invitation for ${id === text ? shortIdentity(id) : text} created`), (tag) =>
        startChange({ sdk, port: orgPortFor(sdk, forge), forge, network: orgNetworkName(), auth: tag(signer) }, read, phrase, { members, threshold, label, name: me }),
      )
      setWho('')
      onInvited?.(change)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  if (key.state === 'no-sync') return <SyncFirst what="add a member" />
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault()
        void invite()
      }}
      data-testid="org-add-member"
    >
      <Field label="Forge name or identity id" htmlFor="org-member">
        <Input id="org-member" value={who} onChange={(e) => setWho(e.target.value)} autoComplete="off" spellCheck={false} data-testid="org-member" />
      </Field>
      <Field label="Signatures needed" htmlFor="org-threshold">
        <select
          id="org-threshold"
          value={threshold}
          onChange={(e) => setThreshold(Number(e.target.value))}
          className="rounded-md border border-anvil-300 bg-transparent px-2 py-1.5 text-dense dark:border-anvil-700"
          data-testid="org-threshold"
        >
          {Array.from({ length: size + 1 }, (_, i) => i + 1).map((n) => (
            <option key={n} value={n}>
              {n} of {size + 1}
            </option>
          ))}
        </select>
      </Field>
      <CostPreview cost={inviteCost(size + 1, signer !== null && (read.bindings.get(signer.identityId)?.size ?? 0) === 0)} />
      <Button variant="primary" type="submit" loading={busy} disabled={who.trim() === ''} data-testid="org-invite">
        Invite
      </Button>
      {error ? (
        <p role="alert" className="text-dense text-danger-700 dark:text-danger-400" data-testid="org-invite-error">
          {error}
        </p>
      ) : null}
    </form>
  )
}

/** The Forge identity bound to a member key (from the identities read). */
export function memberIdentity(read: ForgeOrgRead, authPub: string): string | null {
  for (const [identity, keys] of read.bindings) if (keys.has(authPub)) return identity
  return null
}

/** The invitee's page (§12.7): "Join <org> as one of M signers", what joining costs, and Join; then the page runs while it is open. */
export function JoinCard({ read, change, label }: { read: ForgeOrgRead; change: string; label: string }): JSX.Element {
  const { signer } = useAuth()
  const key = useOrgKey()
  const guard = useOrgWriteGuard()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const kv = keyChangeViews(read).find((v) => v.change.id === change)
  if (!kv) return <p className="text-dense text-anvil-600 dark:text-anvil-300">Reading the invitation…</p>
  const view = kv.change
  const mine = signer ? view.body.members.indexOf(signer.identityId) : -1
  if (signer === null) return <p className="text-dense">Sign in to Forge with the identity this invitation names to join.</p>
  if (mine < 0) return <p className="text-dense" data-testid="org-join-not-you">This invitation names other Forge identities, not the one you are signed in with.</p>
  if (view.hellos[mine] !== null) return <></>
  // Joining starts this member's whole part: its tab makes the keys, signs and keeps its share.
  const cost = changePartCost(changePartOf(kv, read, signer.identityId, false))
  const join = async (): Promise<void> => {
    const forge = NETWORKS[DEFAULT_NETWORK].v2
    if (forge === null || !guard(cost, 'join')) return
    setBusy(true)
    setError(null)
    try {
      const sdk = await ensureSdk(DEFAULT_NETWORK)
      const me = (await resolveDpnsName(sdk, signer.identityId, DEFAULT_NETWORK).catch(() => null)) ?? shortIdentity(signer.identityId)
      const phrase = openPhrase(await key.phrase())
      await spendAction(namedAction(`Invitation to ${label} accepted`), (tag) =>
        joinChange({ sdk, port: orgPortFor(sdk, forge), forge, network: orgNetworkName(), auth: tag(signer) }, read, phrase, change, me),
      )
      approveChange(read.orgId, change, signer.identityId)
      refreshOrgs()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className={`${CARD} space-y-3`} data-testid="org-join">
      <h2 className="text-prose">
        Join {label} as one of {view.body.members.length} signers
      </h2>
      <p className={NOTE}>Joining makes your share of the organization&apos;s keys and signs the change. Keep this page open until it says done; closing it pauses.</p>
      {key.state === 'no-sync' ? (
        <SyncFirst what="join" />
      ) : (
        <>
          <CostPreview cost={cost} />
          <Button variant="primary" loading={busy} onClick={() => void join()} data-testid="org-join-button">
            Join
          </Button>
        </>
      )}
      {error ? (
        <p role="alert" className="text-dense text-danger-700 dark:text-danger-400" data-testid="org-join-error">
          {error}
        </p>
      ) : null}
    </section>
  )
}

/** "Back up your organization key" (§12.2): the member phrase behind a collapsed section and a click. */
export function OrgKeyBackup(): JSX.Element | null {
  const key = useOrgKey()
  const [phrase, setPhrase] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  if (key.state !== 'ready') return null
  return (
    <details className={CARD} data-testid="org-key-backup">
      <summary className="cursor-pointer text-prose">Back up your organization key</summary>
      <p className={`mt-2 ${NOTE}`}>Forge syncs these words for every organization you sign for. Recover your shares with multisig.dashhq.org or the Dash Threshold Identity command-line tool (dti).</p>
      {phrase === null ? (
        <Button
          size="sm"
          variant="outline"
          className="mt-2"
          onClick={() => void key.existing().then((p) => setPhrase(p ?? ''), (e: unknown) => setError(errorMessage(e)))}
          data-testid="org-key-show"
        >
          Show the words
        </Button>
      ) : (
        <p className="mt-2 font-mono text-dense" data-testid="org-key-words">
          {phrase || 'No organization key yet.'}
        </p>
      )}
      {error ? <p className={NOTE}>{error}</p> : null}
    </details>
  )
}
