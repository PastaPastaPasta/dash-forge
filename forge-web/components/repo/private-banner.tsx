'use client'

/**
 * PrivateBanner — what a private repo's reader must know before its contents
 * (`docs/security/private-repos.md` §9; `ux-dx-spec.md` §9):
 *
 * - a member whose browser holds no encryption key: how to enable private repos;
 * - key alerts, never silent: "alice gave you a key that isn't this repo's key (epoch 3)"
 *   (KeyMismatch), "the key chain is broken at epoch 2 (anchor by carol)" (ChainBroken), and a
 *   member who cannot read the current epoch;
 * - for maintainers: documents under an unrecognised epoch, packs uploaded under an old key,
 *   and the repair check (§5.6) with a Repair button that shows its cost before spending; bots
 *   with no key for their members-only posts yet (§23), with a Send button.
 */

import { useState } from 'react'
import { AlertTriangle, KeyRound, ShieldAlert, Wrench } from 'lucide-react'
import type { RepoHome } from '@/lib/view'
import { plural } from '@/lib/view/format'
import { base58Encode } from '@/lib/auth/base58'
import { bytesToHex, type EpochAlert } from '@/lib/private'
import { currentBurned, missingBotKeys, planRepair, repairCost, runRepair, sendMissingBotKeys, type RepairPlan } from '@/lib/repo/private-members'
import { postKeyLettersCost } from '@/lib/repo/bot-keys'
import { botsOf } from '@/lib/rules/roles'
import { useAsync } from '@/hooks/use-async'
import { isMaintainer, type PrivateSession } from '@/lib/repo/private-session'
import { useAuth } from '@/contexts/auth-context'
import { usePrivateWrite } from '@/hooks/use-private-write'
import { Author } from '@/components/author'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { EncryptionKeyPanel } from '@/components/encryption-key-panel'
import { writeBlockReason } from '@/lib/repo/private-writes'
import { NO_KEY_SHARED_TEXT } from '@/lib/repo/members-writes'
import { ENCRYPTION_KEY_ELSEWHERE, ENCRYPTION_KEY_OTHER_APPROVAL } from '@/lib/auth/encryption-key'

function Note({ tone, icon, children, testId }: { tone: 'caution' | 'danger' | 'info'; icon: React.ReactNode; children: React.ReactNode; testId?: string }): JSX.Element {
  const klass =
    tone === 'danger'
      ? 'border-danger/40 bg-danger/5'
      : tone === 'caution'
        ? 'border-caution/40 bg-caution/5'
        : 'border-anvil-200 bg-anvil-50 dark:border-anvil-750 dark:bg-anvil-850'
  return (
    <div role={tone === 'info' ? 'note' : 'alert'} data-testid={testId} className={`mb-3 flex items-start gap-2 rounded-md border px-3 py-2 text-dense text-anvil-700 dark:text-anvil-200 ${klass}`}>
      <span className="mt-0.5 shrink-0">{icon}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  )
}

const who = (id: Uint8Array): JSX.Element => <Author identityId={base58Encode(id)} link={false} />

/** One key alert, in the words of `private-repos.md` §9. */
function AlertLine({ alert }: { alert: EpochAlert }): JSX.Element | null {
  switch (alert.kind) {
    case 'keyMismatch':
      return (
        <p>
          {who(alert.author)} gave you a key that isn&apos;t this repo&apos;s key (epoch {alert.epoch}).
        </p>
      )
    case 'chainBroken':
      return (
        <p>
          the key chain is broken at epoch {alert.epoch} (anchor by {who(alert.author)}).
        </p>
      )
    case 'epochGap':
      return (
        <p>
          a key epoch {alert.epoch} config by {who(alert.author)} skips an epoch number, so it is ignored.
        </p>
      )
    case 'publishedKeyMismatch':
      return (
        <p>
          {who(alert.author)} published a key for this repo&apos;s history that doesn&apos;t match it, so it is ignored.
        </p>
      )
    case 'rotationRequired':
      return null
  }
}


export function PrivateBanner({ home }: { home: RepoHome }): JSX.Element | null {
  // A public repo with members-only content: a member with no key shared yet (added by an older
  // client) is told so; a member who holds the key gets the same key alerts and, as a
  // maintainer, the repair check that shares the key with members who have none.
  const lane = home.lane
  if (lane?.access === 'no-key-shared') {
    return (
      <Note tone="caution" icon={<KeyRound className="h-4 w-4 text-caution-700 dark:text-caution-400" aria-hidden />} testId="members-no-key-shared">
        <p>{NO_KEY_SHARED_TEXT}</p>
      </Note>
    )
  }
  if (lane?.access === 'member') return <MemberAlerts home={home} session={lane.session} />
  const access = home.private
  if (access === undefined) return null
  if (access.access === 'no-key') {
    return (
      <section aria-label="Your encryption key" className="mb-3 space-y-2 rounded-md border border-caution/40 bg-caution/5 px-3 py-2 text-dense text-anvil-700 dark:text-anvil-200">
        <p className="flex items-center gap-2 font-medium">
          <KeyRound className="h-4 w-4 shrink-0 text-caution-700 dark:text-caution-400" aria-hidden /> You&apos;re a member, but this browser has no encryption key to read this repo.
        </p>
        <EncryptionKeyPanel inline={{ title: 'Unlock to view this private repo', testId: 'private-no-key', unlockTestId: 'private-unlock' }} />
        <p className="text-[12px] text-anvil-500 dark:text-anvil-400">
          If your identity has none yet, you can also run <code className="font-mono">dg auth keys add --encryption</code>.
        </p>
      </section>
    )
  }
  if (access.access !== 'member') return null
  return <MemberAlerts home={home} session={access.session} />
}

function MemberAlerts({ home, session }: { home: RepoHome; session: PrivateSession }): JSX.Element | null {
  const { identity } = useAuth()
  const r = session.resolution
  const maintainer = isMaintainer(session, identity)
  const alerts = r.alerts.filter((a) => a.kind !== 'rotationRequired')
  const closed = currentBurned(r)
  // Wrapped to this reader, but only to keys this browser does not hold: say which way to get one.
  const missing = session.missingKey ?? null
  const cannotReadCurrent = r.currentEpoch !== null && !r.keys.has(r.currentEpoch) && !closed && missing === null
  // Someone who left still has the key: a maintainer's repair note names them.
  const exposed = !maintainer && !closed && !cannotReadCurrent && missing === null ? writeBlockReason(r) : null
  const open = home.repo.visibility === 'public'
  const repair = identity === null ? null : planRepair(session, identity, home.repo.forge)
  const parts: JSX.Element[] = []
  if (alerts.length > 0) {
    parts.push(
      <Note key="alerts" tone="danger" icon={<ShieldAlert className="h-4 w-4 text-danger-700 dark:text-danger-400" aria-hidden />} testId="private-alerts">
        {alerts.map((a) => (
          <AlertLine key={`${a.kind}:${a.epoch}:${'author' in a ? bytesToHex(a.author) : ''}`} alert={a} />
        ))}
      </Note>,
    )
  }
  if (missing !== null) {
    parts.push(
      <Note key="missing-key" tone="caution" icon={<KeyRound className="h-4 w-4 text-caution-700 dark:text-caution-400" aria-hidden />} testId="private-missing-key">
        {missing.otherApproval ? ENCRYPTION_KEY_OTHER_APPROVAL : ENCRYPTION_KEY_ELSEWHERE}
      </Note>,
    )
  }
  if (cannotReadCurrent) {
    const setBy = r.currentEpoch === null ? undefined : session.anchors.get(r.currentEpoch)?.owner
    parts.push(
      <Note key="current" tone="caution" icon={<KeyRound className="h-4 w-4 text-caution-700 dark:text-caution-400" aria-hidden />} testId="private-no-current">
        You don&apos;t have the current key (epoch {r.currentEpoch}) yet, so new content is hidden. A maintainer who holds it may be
        able to hand it to you with Repair on this repo&apos;s page.
        {maintainer && setBy !== undefined ? (
          <>
            {' '}
            It was set by <Author identityId={setBy} link={false} />; if no other maintainer holds it, the owner can remove their maintainer role.
          </>
        ) : null}
      </Note>,
    )
  }
  if (exposed !== null) {
    parts.push(
      <Note key="exposed" tone="caution" icon={<KeyRound className="h-4 w-4 text-caution-700 dark:text-caution-400" aria-hidden />} testId="private-exposed">
        {open ? "The key to this repo's members-only content reached someone who is no longer a member; nothing members-only can be written until a maintainer runs Repair." : exposed}
      </Note>,
    )
  }
  if (closed && !maintainer) {
    parts.push(
      <Note key="closed" tone="caution" icon={<KeyRound className="h-4 w-4 text-caution-700 dark:text-caution-400" aria-hidden />} testId="private-closed">
        Key epoch {r.currentEpoch} is closed, so nothing {open ? 'members-only' : 'new'} can be written until a maintainer rotates the key from this repo&apos;s page.
      </Note>,
    )
  }
  if (maintainer && session.unanchoredDocs > 0) {
    parts.push(
      <Note key="unanchored" tone="info" icon={<AlertTriangle className="h-4 w-4 text-anvil-500 dark:text-anvil-400" aria-hidden />}>
        {plural(session.unanchoredDocs, 'document')} under an unrecognised epoch.
      </Note>,
    )
  }
  if (maintainer && session.suspectManifests.size > 0) {
    parts.push(
      <Note key="suspect" tone="info" icon={<AlertTriangle className="h-4 w-4 text-anvil-500 dark:text-anvil-400" aria-hidden />}>
        {plural(session.suspectManifests.size, 'pack')} {session.suspectManifests.size === 1 ? 'was' : 'were'} uploaded under an old key.
      </Note>,
    )
  }
  if (repair !== null && identity !== null) parts.push(<RepairNote key="repair" home={home} session={session} self={identity} plan={repair} />)
  // the repair sends missing post keys too: only when there is no repair to run is this asked on its own
  if (repair === null && maintainer && r.writeEpoch !== null && botsOf(session.members).length > 0) parts.push(<BotKeysNote key="bot-keys" home={home} session={session} />)
  return parts.length === 0 ? null : <>{parts}</>
}

/**
 * Bots with no key for their members-only posts from this maintainer for the current key (§23: a
 * bot added or a key rotated by a client that sent none), read once this tab can open its own
 * letters, with Send and its cost.
 */
function BotKeysNote({ home, session }: { home: RepoHome; session: PrivateSession }): JSX.Element | null {
  const write = usePrivateWrite(home.repo)
  const [open, setOpen] = useState(false)
  const epoch = session.resolution.writeEpoch
  // read again when the set of bots or the key changes, not on every membership change
  const botIds = botsOf(session.members).sort().join(',')
  const missing = useAsync(() => missingBotKeys(write.context!), [write.context !== null, home.repo.repoId, epoch, botIds], {
    enabled: write.context !== null,
  })
  const bots = missing.data?.ready ?? []
  const keyless = missing.data?.keyless ?? []
  if (bots.length === 0 && keyless.length === 0) return null
  return (
    <Note tone="caution" icon={<KeyRound className="h-4 w-4 text-caution-700 dark:text-caution-400" aria-hidden />} testId="bot-keys-missing">
      {bots.map((id) => (
        <p key={id}>
          <Author identityId={id} link={false} /> has no key for its members-only posts yet, so it can&apos;t post members-only.
        </p>
      ))}
      {keyless.map((id) => (
        <p key={id}>
          <Author identityId={id} link={false} /> has no encryption key yet, so it can&apos;t be sent its key for members-only posts.
        </p>
      ))}
      {bots.length > 0 ? (
        <div className="mt-2">
          <Button size="sm" variant="primary" disabled={write.context === null} onClick={() => setOpen(true)}>
            Send
          </Button>
        </div>
      ) : null}
      <ConfirmDialog
        open={open}
        onClose={() => setOpen(false)}
        title={bots.length === 1 ? 'Send the bot its key' : 'Send the bots their keys'}
        description={`Gives ${bots.length === 1 ? 'the bot its key' : `${bots.length} bots their keys`} for members-only posts. A bot's key opens only its own posts.`}
        cost={postKeyLettersCost(bots.length)}
        confirmLabel="Sign & send"
        onConfirm={async (intent) => {
          if (write.context === null) throw new Error('unlock with your encryption key first')
          try {
            await sendMissingBotKeys(write.context, intent)
          } finally {
            missing.reload()
          }
        }}
      />
    </Note>
  )
}

function RepairNote({ home, session, self, plan }: { home: RepoHome; session: PrivateSession; self: string; plan: RepairPlan }): JSX.Element {
  const write = usePrivateWrite(home.repo)
  const [open, setOpen] = useState(false)
  let cost = null
  try {
    cost = write.context === null ? null : repairCost(session, plan, self, home.repo.forge, write.context.ops.keyIds)
  } catch {
    cost = null
  }
  const current = session.resolution.currentEpoch
  const canAct = current !== null && session.resolution.keys.has(current) && (plan.rotate.length > 0 || plan.wrap.length > 0 || plan.burned)
  const closer = current === null ? undefined : session.anchors.get(current)?.owner
  return (
    <Note tone="caution" icon={<Wrench className="h-4 w-4 text-caution-700 dark:text-caution-400" aria-hidden />} testId="private-repair">
      {plan.burned && closer !== undefined ? (
        <p data-testid="private-closed">
          key epoch {current} was closed by <Author identityId={closer} link={false} />
          {closer !== self ? ' (its key reached someone it must not)' : null}: nothing can be written until the key rotates.
          {closer !== self ? ' If this keeps happening, the owner can remove that maintainer.' : null}
        </p>
      ) : null}
      {plan.rotate.map((id) => (
        <p key={id}>
          rotating the repo key: <Author identityId={id} link={false} /> still had the current key.
        </p>
      ))}
      {plan.wrap.length > 0 ? (
        <p>
          {plural(plan.wrap.length, 'member')} {plan.wrap.length === 1 ? 'has' : 'have'} no copy of the current key yet.
        </p>
      ) : null}
      {plan.waiting.map((id) => (
        <p key={id}>
          <Author identityId={id} link={false} /> has no encryption key yet, so they can&apos;t be given the repo key.
        </p>
      ))}
      {canAct ? (
        <div className="mt-2">
          <Button size="sm" variant="primary" disabled={write.context === null || cost === null} onClick={() => setOpen(true)}>
            Repair
          </Button>
          {/* Only once the key state is read: right after sign-in it is still loading, not locked. */}
          {write.context === null && write.loading === false ? (
            <span className="ml-2 text-[12px] text-anvil-500 dark:text-anvil-400">Unlock with your encryption key to repair.</span>
          ) : null}
        </div>
      ) : null}
      <ConfirmDialog
        open={open}
        onClose={() => setOpen(false)}
        title="Repair the repo key"
        description={
          plan.rotate.length > 0 || plan.burned
            ? 'Rotates the key: a new key for every remaining member (yours first), then the new key epoch.'
            : 'Hands the current key to the members who have none.'
        }
        cost={cost}
        confirmLabel="Sign & repair"
        onConfirm={async (intent) => {
          if (write.context === null) throw new Error('unlock with your encryption key first')
          try {
            await runRepair(write.context, intent)
          } finally {
            // Some steps may have landed even when a later one failed: re-read either way.
            write.done()
          }
        }}
      />
    </Note>
  )
}
