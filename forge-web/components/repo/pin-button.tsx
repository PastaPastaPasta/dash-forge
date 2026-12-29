'use client'

import { dgNetworkFlags, shellWord } from '@/lib/view/repo-commands'
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Pin } from 'lucide-react'
import { useAuth } from '@/contexts/auth-context'
import { useWriteGuard } from '@/hooks/use-write-guard'
import { usePathname, useSearchParams } from '@/hooks/use-route'
import { PIN_ANCHOR, storageSetupHref } from '@/lib/settings-links'
import { pinPlanBytes } from '@/lib/storage/pin-targets'
import type { RepoRef } from '@/lib/repo/contract'
import { kuboUpCommand } from '@/lib/storage/kubo-connect'
import type { PinProgress, PinSummary } from '@/lib/storage/pin'
import { pinCost, pinLabel, type CopyRow } from '@/lib/storage/pin-copies'
import { DOCS } from '@/lib/docs-links'
import { useRepoPin } from '@/hooks/use-repo-pin'
import { usePinnable, usePrivatePinnable, usePublicPin } from '@/hooks/use-public-pin'
import { formatBytes, plural } from '@/lib/view/format'
import { cn } from '@/lib/utils'
import { Button, buttonClass } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { CostPreview } from '@/components/ui/cost-preview'
import { UnlockMore } from '@/components/auth/unlock-more'
import { CopyBlock } from '@/components/storage/copy-block'


function PinProgressList({ rows, summary }: { rows: readonly PinProgress[]; summary: PinSummary | null }): JSX.Element {
  return <div className="space-y-2 text-dense" aria-live="polite">
    <ol aria-label="Pin progress" className="max-h-64 space-y-1 overflow-auto">
      {rows.map((r) => <li key={r.index}>[{r.index}/{r.total}] {r.what} · {formatBytes(r.sizeBytes)} · {r.state}{r.why ? `: ${r.why}` : ''}</li>)}
    </ol>
    {summary ? <p>{summary.pinned + summary.already + summary.failed} blobs: {summary.pinned} pinned, {summary.already} already, {summary.failed} failed · {formatBytes(summary.sizeBytes)} on your node · cost 0 DASH</p> : null}
  </div>
}

function CopyProgressList({ rows }: { rows: readonly CopyRow[] }): JSX.Element | null {
  if (rows.length === 0) return null
  return <ol aria-label="Copy progress" aria-live="polite" className="max-h-64 space-y-1 overflow-auto">
    {rows.map((r) => <li key={r.index}>[{r.index}/{r.total}] pack {r.packHash.slice(0, 12)}… · {formatBytes(r.sizeBytes)} · {r.state}{r.why ? `: ${r.why}` : ''}</li>)}
  </ol>
}

export function PinButton({ repo, member }: { repo: RepoRef; member: boolean }): JSX.Element | null {
  const { identity } = useAuth()
  if (repo.visibility === 'public') return <PublicPin repo={repo} signedIn={identity !== null} />
  return identity !== null && member ? <PrivatePin repo={repo} /> : null
}

/** A member's Pin on a private repo, unless Platform keeps every pack and there is no release (held in place, unseen, while that is read). */
function PrivatePin({ repo }: { repo: RepoRef }): JSX.Element | null {
  const pinnable = usePrivatePinnable(repo)
  return pinnable === false ? null : <PrivatePinButton repo={repo} hidden={pinnable === null} />
}

/** Pin on a public repo, unless Platform already keeps every pack (held in place, unseen, while that is read). */
function PublicPin({ repo, signedIn }: { repo: RepoRef; signedIn: boolean }): JSX.Element | null {
  const pinnable = usePinnable(repo)
  if (!signedIn) return pinnable === false ? null : <SignedOutPinButton hidden={pinnable === null} />
  return <PublicPinButton repo={repo} pinnable={pinnable} />
}

const PIN_ABOUT = 'Pinning keeps a copy of this repo’s files on your own storage (a bucket or an IPFS node), so it stays available. Each copy is recorded on Dash Platform so readers can find it.'

/** Anyone can pin a public repo: signed out, the button opens the sign-in sheet, as Fork does. */
function SignedOutPinButton({ hidden }: { hidden: boolean }): JSX.Element {
  const guard = useWriteGuard()
  return <Button size="sm" className={hidden ? 'invisible' : undefined} aria-hidden={hidden || undefined} tabIndex={hidden ? -1 : undefined} onClick={() => guard.check(0, 'core', 'pin this repo', PIN_ABOUT)} disabled={guard.disabledReason !== null} title={guard.disabledReason ?? 'Pin this repository'} data-testid="pin-button"><Pin className="h-3.5 w-3.5" aria-hidden /> <span className="max-sm:sr-only">Pin</span></Button>
}

/** The pin's state in its icon, for phones, where the label is not shown: filled once pinned, dotted when there are files to add. */
function PinIcon({ label }: { label: string }): JSX.Element {
  return <span className="relative">
    <Pin className={cn('h-3.5 w-3.5', label !== 'Pin' && 'max-sm:fill-current')} aria-hidden />
    {label.startsWith('Update') ? <span className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-forge-600 dark:bg-forge-400 sm:hidden" aria-hidden /> : null}
  </span>
}

function PublicPinButton({ repo, pinnable }: { repo: RepoRef; pinnable: boolean | null }): JSX.Element | null {
  const pin = usePublicPin(repo)
  const [open, setOpen] = useState(false)
  // Back from setting up storage (`storageSetupHref`): carry on where the dialog left off.
  useEffect(() => {
    if (location.hash !== `#${PIN_ANCHOR}`) return
    history.replaceState(history.state, '', `${location.pathname}${location.search}`)
    setOpen(true)
  }, [])
  // Records from before Platform packs were skipped still show, so they can be unpinned.
  const hasRecords = (pin.status.data?.mine.length ?? 0) > 0
  if (pinnable === false && !hasRecords && !open) return null
  const hidden = pinnable === null && !hasRecords
  const label = pinLabel(pin.status.data)
  return <>
    <Button size="sm" className={hidden ? 'invisible' : undefined} aria-hidden={hidden || undefined} tabIndex={hidden ? -1 : undefined} onClick={() => { pin.refresh(); setOpen(true) }} data-testid="pin-button"><PinIcon label={label} /> <span className="max-sm:sr-only">{label}</span></Button>
    {open ? <PublicPinDialog repo={repo} pin={pin} onClose={() => setOpen(false)} /> : null}
  </>
}

function PublicPinDialog({ repo, pin, onClose }: { repo: RepoRef; pin: ReturnType<typeof usePublicPin>; onClose: () => void }): JSX.Element {
  const pathname = usePathname()
  const search = useSearchParams().toString()
  const s = pin.status.data
  const missing = s?.missing.length ?? 0
  const onPlatform = s?.onPlatform.length ?? 0
  const tooLarge = s?.tooLarge.length ?? 0
  const hasPin = (s?.mine.length ?? 0) > 0
  const cost = s && pin.profile && missing > 0 ? pinCost(missing, pin.profile, !hasPin) : null
  const busy = pin.running !== null
  const close = (): void => { if (pin.running !== 'unpin') { pin.cancel(); onClose() } }
  const noStorage = !pin.storage.needsUnlock && !pin.storage.loading && pin.profiles.length === 0
  const pinned = hasPin && missing === 0 && tooLarge === 0
  const nothingToCopy = s !== null && missing === 0 && (s.packs.length === 0 || tooLarge > 0 || onPlatform > 0)
  const current = pin.rows.findLast((r) => r.state === 'copying')
  const follow = `dg repo pin ${shellWord(`${repo.ownerId}/${repo.name}`)} --follow ${dgNetworkFlags()}`

  let primary: JSX.Element | null = null
  if (pin.running === 'pin') primary = <Button onClick={pin.cancel}>Cancel</Button>
  else if (noStorage) primary = <Link href={storageSetupHref(`${pathname}${search ? `?${search}` : ''}#${PIN_ANCHOR}`)} className={buttonClass({ variant: 'primary', size: 'md' })}>Set up storage</Link>
  else if (cost) primary = <Button variant="primary" loading={busy} onClick={() => void pin.start(cost)}>{pinLabel(s)}</Button>
  else if (pinned || nothingToCopy) primary = <Button variant="primary" onClick={close}>Done</Button>

  return <Dialog open onClose={close} title={`Pin ${repo.name}`} description="Keep a copy of this repository's files on your own storage, so it stays available." footer={<>
    {hasPin && !busy ? <Button variant="ghost" onClick={() => void pin.unpin()} data-testid="pin-unpin">Unpin</Button> : null}
    {(pinned || nothingToCopy) && !busy ? null : <Button variant="ghost" onClick={close} disabled={pin.running === 'unpin'}>Close</Button>}
    {primary}
  </>}>
    <div className="space-y-3 text-dense">
      {pin.storage.needsUnlock ? <UnlockMore title="Unlock this tab to use your storage" />
        : pin.storage.error ? <p role="alert">{pin.storage.error}</p>
        : noStorage ? <p>Pinning needs storage of your own that others can read: an S3 or R2 bucket with a public URL, or an IPFS node. <Link className="underline" href={DOCS.selfHostBackend} target="_blank" rel="noreferrer noopener">Self-host guide</Link></p>
        : s === null ? <p>{pin.status.error ?? 'Reading this repository’s files…'}</p>
        : s.packs.length === 0 ? <p>This repository has no files to pin yet.</p>
        : missing === 0 && tooLarge > 0 ? <>
          <p data-testid="pin-state">{hasPin ? `${plural(s.mine.length, 'file')} ${s.mine.length === 1 ? 'has' : 'have'} a copy on your storage. ` : ''}{plural(tooLarge, 'file')} over 512 MiB {tooLarge === 1 ? 'is' : 'are'} too large for the browser; pin {tooLarge === 1 ? 'it' : 'them'} with:</p>
          <CopyBlock text={follow} label="Copy the pin command" />
        </>
        : pinned ? <p data-testid="pin-state">{onPlatform > 0 ? 'Pinned: every file has a copy on your storage or is kept on Dash Platform.' : 'Pinned: every file has a copy on your storage.'}</p>
        : missing === 0 && onPlatform > 0 ? <p data-testid="pin-state">Dash Platform keeps this repository’s files permanently, so there is nothing to pin.</p>
        : <>
          <p data-testid="pin-plan">{plural(missing, 'file')} · {formatBytes(s.missing.reduce((n, p) => n + p.sizeBytes, 0))} → {pin.profile?.name}</p>
          {pin.profiles.length > 1 ? <label className="block">Storage<select aria-label="Storage" className="ml-2 rounded border bg-transparent p-1" value={pin.profile?.name ?? ''} disabled={busy} onChange={(e) => pin.setChosen(e.target.value)}>{pin.profiles.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}</select></label> : null}
          {cost ? <CostPreview cost={cost} /> : null}
        </>}
      {pin.running === 'pin' ? <p role="status">{current ? `Copying ${current.index} of ${current.total}…` : 'Starting…'}</p> : null}
      {pin.running === 'unpin' ? <p role="status">Removing your records…</p> : null}
      {pin.notice ? <p role="status" data-testid="pin-notice">{pin.notice}</p> : null}
      {pin.error ? <p role="alert" className="text-danger-700 dark:text-danger-400">{pin.error}</p> : null}
      {pin.summary ? <p role="status">{plural(pin.summary.recorded, 'file')} pinned{pin.summary.failed ? `; ${pin.summary.failed} could not be copied (see details)` : ''}.</p> : null}
      <details className="rounded-md border border-anvil-200 px-3 py-2 dark:border-anvil-800">
        <summary className="cursor-pointer">Details</summary>
        <div className="mt-2 space-y-2">
          <CopyProgressList rows={pin.rows} />
          {missing > 0 && onPlatform > 0 ? <p>{plural(onPlatform, 'file')} {onPlatform === 1 ? 'is' : 'are'} kept on Dash Platform permanently, so {onPlatform === 1 ? 'it is' : 'they are'} not copied.</p> : null}
          {missing > 0 && tooLarge > 0 ? <p>{plural(tooLarge, 'file')} over 512 MiB {tooLarge === 1 ? 'needs' : 'need'} the command below.</p> : null}
          <p>Each file is recorded on Dash Platform so readers can find your copy. Unpin removes the records; the files stay on your storage.</p>
          {pin.profile && pin.profile.settings.kind !== 's3' ? <p>Your node will tell the IPFS network it holds these files.</p> : null}
          <p>Keep it in sync automatically:</p>
          <CopyBlock text={follow} label="Copy the follow command" />
        </div>
      </details>
    </div>
  </Dialog>
}

/** Files and addresses the private plan leaves out, each listed under Details. */
function privateSkipped(p: NonNullable<ReturnType<typeof useRepoPin>['plan']['data']>): number {
  return (p.unreadableSkipped ?? 0) + (p.invalidCidsSkipped ?? 0) + (p.conflictingCidsSkipped ?? 0) + (p.notOnIpfs ?? 0) + (p.unverifiableSkipped ?? 0) + (p.membersOnlySkipped ?? 0)
}

function PrivatePinButton({ repo, hidden }: { repo: RepoRef; hidden: boolean }): JSX.Element {
  const [open, setOpen] = useState(false)
  return <>
    <Button size="sm" className={hidden ? 'invisible' : undefined} aria-hidden={hidden || undefined} tabIndex={hidden ? -1 : undefined} onClick={() => setOpen(true)} data-testid="pin-button"><Pin className="h-3.5 w-3.5" aria-hidden /> <span className="max-sm:sr-only">Pin</span></Button>
    {open ? <PrivatePinDialog repo={repo} onClose={() => setOpen(false)} /> : null}
  </>
}

function PrivatePinDialog({ repo, onClose }: { repo: RepoRef; onClose: () => void }): JSX.Element {
  const pin = useRepoPin(repo)
  const [consent, setConsent] = useState(false)
  const [setup, setSetup] = useState<string | null>(null)
  useEffect(() => setSetup(kuboUpCommand(location.origin, location.pathname)), [])
  const p = pin.plan.data
  const canPin = !!p && !!pin.profile && !pin.storage.needsUnlock && consent
  const close = (): void => { pin.cancel(); onClose() }
  const nothing = p?.targets.length === 0 && !pin.running
  return <Dialog open onClose={close} title="Keep a copy of this repo's files on your IPFS node" footer={nothing ? <Button variant="primary" onClick={close}>Done</Button> : <>
    {pin.running ? <Button onClick={pin.cancel}>Cancel pinning</Button> : <Button variant="primary" disabled={!canPin} onClick={() => void pin.start(consent)}>Pin</Button>}
    <Button variant="ghost" onClick={close}>Close</Button>
  </>}>
    <div className="space-y-3 text-dense">
      {nothing && p ? <p data-testid="pin-state">{privateSkipped(p) === 0 ? 'This repository has no files to pin yet.' : p.notOnIpfs === privateSkipped(p) ? 'None of this repository’s files are on IPFS, so there is nothing to pin to your node.' : 'There is nothing your node can pin: see Details for why each file was skipped.'}</p>
        : !p ? <p>{pin.plan.error ?? 'Reading the repository’s files…'}</p>
        : <>
      <p>{plural(p.targets.length, 'file')} · {formatBytes(pinPlanBytes(p))} · cost 0 DASH (uses your disk){privateSkipped(p) > 0 ? ` · ${privateSkipped(p)} skipped (see Details)` : ''}</p>
      <label className="flex items-start gap-2"><input type="checkbox" checked={consent} disabled={pin.running} onChange={(e) => setConsent(e.target.checked)} />My IP address will be listed on IPFS as holding this private repo&apos;s encrypted files.</label>
      {pin.storage.needsUnlock ? <UnlockMore title="Unlock this tab to use your IPFS node" /> : pin.storage.error ? <p role="alert">{pin.storage.error}</p> : pin.storage.loading ? <p>Opening your storage profiles…</p> : pin.profiles.length === 0 ? <>
        {setup ? <CopyBlock text={setup} label="Copy the node setup command" /> : <p>Open Forge from its own address to connect a node.</p>}
        <Link className="underline" href="/settings/storage/">Connect a node in Settings → Storage</Link>
      </> : <label className="block">IPFS node<select aria-label="IPFS node" className="ml-2 rounded border bg-transparent p-1" value={pin.profile?.name ?? ''} disabled={pin.running} onChange={(e) => pin.setChosen(e.target.value)}>{pin.profiles.map((profile) => <option key={profile.name} value={profile.name}>{profile.name}</option>)}</select></label>}
      </>}
      {pin.error ? <p role="alert" className="text-danger-700 dark:text-danger-400">{pin.error}</p> : null}
      <PinProgressList rows={pin.rows} summary={pin.summary} />
      <details className="rounded-md border border-anvil-200 px-3 py-2 dark:border-anvil-800">
        <summary className="cursor-pointer">Details</summary>
        <div className="mt-2 space-y-2">
          {p?.unreadableSkipped ? <p>{plural(p.unreadableSkipped, 'file')} skipped: no reachable copy to check.</p> : null}
          {p?.invalidCidsSkipped ? <p>{plural(p.invalidCidsSkipped, 'IPFS address', 'IPFS addresses')} skipped: invalid CID.</p> : null}
          {p?.conflictingCidsSkipped ? <p>{plural(p.conflictingCidsSkipped, 'IPFS address', 'IPFS addresses')} skipped: conflicting file metadata.</p> : null}
          {p?.strangerCopiesIgnored ? <p>{plural(p.strangerCopiesIgnored, 'copy', 'copies')} ignored: no authorized pack.</p> : null}
          {p?.notOnIpfs ? <p>{plural(p.notOnIpfs, 'file')} {p.notOnIpfs === 1 ? 'is' : 'are'} not on IPFS.</p> : null}
          {p?.unverifiableSkipped ? <p>{plural(p.unverifiableSkipped, 'release file')} skipped: no recorded size or SHA-256.</p> : null}
          {p?.membersOnlySkipped ? <p>{plural(p.membersOnlySkipped, 'members-only file')} skipped (key not held).</p> : null}
          <p>Keep it up to date:</p>
          <CopyBlock text={`dg ipfs pin ${shellWord(`${repo.ownerId}/${repo.name}`)} --follow ${dgNetworkFlags()}`} label="Copy the follow command" />
        </div>
      </details>
    </div>
  </Dialog>
}
