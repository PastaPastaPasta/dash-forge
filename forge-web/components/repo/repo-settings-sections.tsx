'use client'

/**
 * The repo settings sections that write `config`, the `repo` document and `policy` (QA
 * D-503): General (default branch, description, topics), Branches (protected patterns with a
 * glob preview, the branch policy) and the Danger zone (make a private repo public, archive). Every write goes through the
 * pre-sign cost preview and {@link ConfirmDialog}; a change that already holds signs nothing.
 *
 * What each control can promise:
 * - Protection is consensus-backed: a ref matching a pattern moves only through the
 *   maintainer-gated `protectedRefUpdate`, and a writer's plain `refUpdate` there is inert.
 * - The branch policy and the archived flag are client rules: every Forge client applies them,
 *   a maintainer can override the policy, and consensus enforces neither.
 * - A private repo's config is sealed under its current key, as `dg` writes it; a member whose
 *   tab can't open the repo yet is told to unlock first. The policy has no text and is written
 *   as is; the description and topics are public by design (`private-repos.md` §7).
 */

import Link from 'next/link'
import { OrgManagesAccess, useOwnerKind } from '@/components/org/owner-chip'
import { useOrgRequester } from '@/components/org/use-org-requester'
import { inlineOrgCost } from '@/lib/org/cost'
import { onceSigned } from '@/lib/org/requests'
import { namedAction } from '@/lib/spend-toast'
import { listingRequest } from '@/lib/org/actions'
import { useEffect, useState } from 'react'
import { Archive, Globe, Info, Lock, Plus, ShieldCheck, Trash2 } from 'lucide-react'
import { RowMenu } from '@/components/ui/row-menu'
import type { RepoHome } from '@/lib/view'
import { isLive, plural } from '@/lib/view'
import {
  CONFIG_LAG_MS,
  DEFAULT_CONFIG,
  DOC,
  MAX_PATTERN_CHARS,
  MAX_PROTECTED_PATTERNS,
  MERGE_METHODS,
  applyConfigChange,
  branchProblem,
  changeHolds,
  descriptionProblem,
  editRepoDoc,
  fullPattern,
  parseTopics,
  matchList,
  mayOverlap,
  patternLabel,
  patternMatches,
  patternSubject,
  patternsProblem,
  previewConfig,
  previewRepoEdit,
  readTopicDocNames,
  suggestionConfig,
  readConfig,
  readMembershipsCached,
  readPolicy,
  readRepoById,
  repoContractIds,
  repoKey,
  setPolicy,
  topicsProblem,
  updateConfig,
  type ConfigChange,
  type PatternLabel,
  type RepoDocEdit,
} from '@/lib/repo'
import { MAX_TOPICS, topicChanges } from '@/lib/repo/settings'
import { readPrivateConfigFresh, writeBlockReason } from '@/lib/repo/private-writes'
import { writeContractKind } from '@/lib/layout'
import { missingDefaultProtection } from '@/lib/rules'
import { ACTIVE_NETWORK } from '@/lib/constants'
import { DOCS } from '@/lib/docs-links'
import { loadMirrorProgress } from '@/lib/mirror/progress'
import { githubRepoOf } from '@/lib/view/mirror-check'
import { mirrorSourceOfRepo } from '@/lib/view/mirror-source'
import { readRunnersCached } from '@/lib/repo/checks'
import {
  CHECK_NAME_MAX_CHARS,
  MAX_REQUIRED_CHECKS,
  checksOk,
  draftOfPolicy,
  policyWithChecks,
  requiredChecksProblems,
  samePolicy,
  sourceOptions,
  sourceRole,
  newCheckRow,
  type CheckRow,
  type ChecksProblems,
  type RequiredChecksDraft,
  type SourceOption,
} from '@/lib/view/required-checks'
import type { Policy } from '@/lib/rules/v2'
import { previewCreate, type CostPreview as Cost, type FirstWrite } from '@/lib/sdk'
import { retryWhileMissing } from '@/lib/view/retry'
import { useSdk } from '@/hooks/use-sdk'
import { useAsync, type AsyncState } from '@/hooks/use-async'
import { useDpnsName } from '@/hooks/use-dpns-name'
import { useAuth } from '@/contexts/auth-context'
import { useWriteGuard } from '@/hooks/use-write-guard'
import { Button, buttonClass } from '@/components/ui/button'
import { disabledField, Field, Input, Textarea } from '@/components/ui/input'
import { CostPreview } from '@/components/ui/cost-preview'
import { EnforcedBy } from '@/components/ui/enforced-by'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { ErrorState, LoadingBlock } from '@/components/ui/states'
import { MakeRepoPublic } from '@/components/repo/make-repo-public'
import { madePublic } from '@/components/repo/conversion-status'
import { readMakePublicStatus } from '@/lib/repo/make-public-status'
import { cn, shortId } from '@/lib/utils'

// ---------------------------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------------------------

/** A settings section: its title, one line on what it is for, an optional action, then its content. */
export function Section({
  id,
  title,
  description,
  action,
  children,
}: {
  id?: string
  title: string
  description?: React.ReactNode
  action?: React.ReactNode
  children: React.ReactNode
}): JSX.Element {
  return (
    <section id={id} aria-labelledby={id ? `${id}-title` : undefined} className="scroll-mt-20">
      <header className="mb-5 flex flex-wrap items-start gap-3 border-b border-anvil-200 pb-4 dark:border-anvil-800">
        <div className="min-w-0 flex-1">
          <h2 id={id ? `${id}-title` : undefined} className="text-lg font-semibold text-anvil-900 dark:text-anvil-50">
            {title}
          </h2>
          {description !== undefined ? <p className="mt-1 text-dense text-anvil-600 dark:text-anvil-300">{description}</p> : null}
        </div>
        {action}
      </header>
      <div className="space-y-6">{children}</div>
    </section>
  )
}

/** One group of related settings inside a section, as a card with an optional title and action. */
export function Card({
  title,
  hint,
  action,
  children,
  testId,
  collapsed = false,
}: {
  title?: React.ReactNode
  hint?: React.ReactNode
  action?: React.ReactNode
  children: React.ReactNode
  testId?: string
  /** Only the title row shows (its action opens the rest). */
  collapsed?: boolean
}): JSX.Element {
  return (
    <div className="rounded-lg border border-anvil-200 dark:border-anvil-800" data-testid={testId}>
      {title !== undefined ? (
        <div className={cn('flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3', !collapsed && 'border-b border-anvil-100 dark:border-anvil-850')}>
          <div className="min-w-[10rem] flex-1">
            <h3 className="text-dense font-semibold text-anvil-900 dark:text-anvil-50">{title}</h3>
            {hint !== undefined ? <p className="mt-0.5 text-[12px] text-anvil-500 dark:text-anvil-400">{hint}</p> : null}
          </div>
          {action}
        </div>
      ) : null}
      {collapsed ? null : <div className="p-4">{children}</div>}
    </div>
  )
}

/**
 * The save row of an edited form: shown only once something changed, with the price and a way to
 * drop the edit. Nothing to save shows nothing (no disabled button to puzzle over).
 */
export function SaveBar({
  label = 'Save',
  disabled = false,
  cost,
  costLabel,
  onSave,
  onCancel,
}: {
  label?: string
  disabled?: boolean
  cost?: Cost | null
  /** Who pays, when not the signed-in user. */
  costLabel?: string
  onSave: () => void
  onCancel: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-anvil-100 pt-3 dark:border-anvil-850" data-testid="save-bar">
      <Button variant="primary" size="sm" disabled={disabled} onClick={onSave}>
        {label}
      </Button>
      <Button variant="ghost" size="sm" onClick={onCancel}>
        Cancel
      </Button>
      {cost ? <CostPreview cost={cost} label={costLabel} /> : null}
    </div>
  )
}

function Note({ children }: { children: React.ReactNode }): JSX.Element {
  return <p className="mt-2 text-[12px] text-anvil-500 dark:text-anvil-400">{children}</p>
}

function OwnerOnlyNote(): JSX.Element {
  return <Note>Only the owner can change this.</Note>
}

/** Why a maintainer can't change a private repo's config from this tab (`note` of {@link useConfigWrite}). */
function PrivateNote({ text }: { text: string }): JSX.Element {
  return (
    <p role="note" className="mt-3 flex items-center gap-2 text-dense text-anvil-500 dark:text-anvil-400">
      <Lock className="h-4 w-4 shrink-0 text-anvil-400" aria-hidden />
      {text}
    </p>
  )
}

/** Why this tab can't write `home`'s sealed config, or null (a public repo, or a member who can). */
function privateConfigNote(home: RepoHome): string | null {
  if (home.repo.visibility !== 'private') return null
  const p = home.private
  if (p?.access === 'member') return writeBlockReason(p.session.resolution)
  if (p?.access === 'no-key') return 'Add your encryption key to this browser (above) to change it.'
  return 'Unlock this tab to change it.'
}

// ---------------------------------------------------------------------------------------------
// A config write, shared by General, Branches and the Danger zone
// ---------------------------------------------------------------------------------------------

interface PendingConfig {
  readonly title: string
  readonly description: string
  readonly change: ConfigChange
  readonly confirmLabel: string
  /** Once the write holds on chain (e.g. clear the field it came from). */
  readonly onDone?: () => void
}

/**
 * The state and dialog of one config write: `ask(pending)` opens the confirm with the cost of
 * the resulting config; on confirm it appends the config, waits until a read shows it (the next
 * node may be a block behind), then asks the page to re-read the repo home.
 */
function useConfigWrite(home: RepoHome, onSaved: () => void) {
  const { sdk } = useSdk(repoContractIds(home.repo))
  const { signer, identity } = useAuth()
  const guard = useWriteGuard()
  const [pending, setPending] = useState<PendingConfig | null>(null)
  const current = home.config ?? DEFAULT_CONFIG
  // A repo with a config holds the config subtree already, and its owner has written to forge-core
  // (its repo document): a later config costs about three quarters of the first (QW3-037).
  const first: FirstWrite = {
    ...(home.config !== null ? { repo: false } : {}),
    ...(identity !== null && identity === home.repo.ownerId ? { contract: false } : {}),
  }
  // A private repo's member writes under the epoch their session writes to.
  const session = home.private?.access === 'member' ? home.private.session : null
  const sealedEpoch = home.repo.visibility === 'private' ? (session?.resolution.writeEpoch ?? 0) : null
  const cost = (change: ConfigChange): Cost => previewConfig(applyConfigChange(current, change), first, sealedEpoch)
  const note = privateConfigNote(home)
  const ask = (p: PendingConfig): void => {
    if (guard.check(cost(p.change))) setPending(p)
  }
  const run = async (intent: string): Promise<void> => {
    if (!sdk || !signer || pending === null) throw new Error('sign in to continue')
    const change = pending.change
    await updateConfig(sdk, signer, home.repo, home.config, change, intent)
    // The write was applied to a fresh read, so confirm by the edited field alone.
    const seen = await retryWhileMissing(async () => {
      // A failed read (a node, a vault locked meanwhile) is "not seen yet": the write may have landed.
      const read =
        home.repo.visibility === 'private' ? await readPrivateConfigFresh(sdk, signer, home.repo).catch(() => null) : await readConfig(sdk, home.repo)
      return read !== null && changeHolds(read, change) ? true : null
    }, 8)
    // Unconfirmed: keep the draft. Saving again is safe: a config that already holds the change signs nothing.
    if (seen === null) throw new Error("Sent, but Dash Platform doesn't show it yet. Reload in a minute to check.")
    pending.onDone?.()
    onSaved()
  }
  const dialog = (
    <ConfirmDialog
      open={pending !== null}
      onClose={() => setPending(null)}
      title={pending?.title ?? ''}
      description={pending?.description}
      cost={pending ? cost(pending.change) : null}
      confirmLabel={pending?.confirmLabel ?? 'Sign & save'}
      onConfirm={run}
    />
  )
  return {
    ask,
    cost,
    dialog,
    disabledReason: guard.disabledReason ?? note,
    current,
    locked: home.repo.visibility === 'private' && session === null,
    note,
  }
}

// ---------------------------------------------------------------------------------------------
// General: default branch, description, topics
// ---------------------------------------------------------------------------------------------

export function GeneralSettings({
  home,
  maintainer,
  owner,
  onSaved,
  children,
}: {
  home: RepoHome
  maintainer: boolean
  owner: boolean
  onSaved: () => void
  /** What follows the settings (the Platform ids). */
  children?: React.ReactNode
}): JSX.Element {
  const cfg = useConfigWrite(home, onSaved)
  const live = home.branches.filter(isLive).map((b) => b.refName.slice('refs/heads/'.length))
  const options = live.includes(home.defaultBranch) ? live : [home.defaultBranch, ...live]
  const [branch, setBranch] = useState(home.defaultBranch)
  const shownBranch = options.includes(branch) ? branch : home.defaultBranch
  const branchErr = branchProblem(shownBranch)
  const branchChanged = shownBranch !== home.defaultBranch
  const canEdit = maintainer && !cfg.locked && live.length > 0

  return (
    <Section id="general" title="General">
      <RepoDocForm home={home} maintainer={maintainer} owner={owner} onSaved={onSaved} />
      {maintainer ? <MirrorCard home={home} /> : null}
      <Card title="Default branch" hint="Clones check it out and the repo page opens on it.">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="default-branch" className="sr-only">
            Default branch
          </label>
          <select
            id="default-branch"
            className={`min-w-[12rem] rounded-md border border-anvil-300 bg-white px-2 py-1.5 font-mono text-dense coarse:h-11 coarse:text-base dark:border-anvil-700 dark:bg-anvil-950 ${disabledField}`}
            value={shownBranch}
            disabled={!canEdit}
            onChange={(e) => setBranch(e.target.value)}
          >
            {options.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>
        </div>
        {live.length === 0 ? <Note>Push a branch first: the default is picked from the repo&apos;s branches.</Note> : null}
        {maintainer && cfg.note !== null ? <PrivateNote text={cfg.note} /> : null}
        {canEdit && branchChanged ? (
          <div className="mt-3">
            <SaveBar
              disabled={branchErr !== null || cfg.disabledReason !== null}
              cost={cfg.cost({ defaultBranch: shownBranch })}
              onCancel={() => setBranch(home.defaultBranch)}
              onSave={() =>
                cfg.ask({
                  title: `Make ${shownBranch} the default branch`,
                  description: `Appends a config naming ${shownBranch} the default branch; protected patterns and storage carry over. Clones check it out and the repo page opens on it.`,
                  change: { defaultBranch: shownBranch },
                  confirmLabel: 'Sign & update',
                })
              }
            />
          </div>
        ) : null}
      </Card>
      {children}
      {cfg.dialog}
    </Section>
  )
}

/**
 * A mirror's way back to its setup. The copy runs outside Forge (a GitHub Action, or dg), so
 * nothing here changes it: this says so. The wizard keeps one mirror's answers per browser, so it
 * is offered only while they are this repo's; otherwise the guide is.
 */
export function MirrorCard({ home }: { home: RepoHome }): JSX.Element | null {
  const { identity } = useAuth()
  const owner = identity !== null && identity === home.repo.ownerId
  const saved = useAsync(() => loadMirrorProgress(ACTIVE_NETWORK.key, identity!), [identity], { enabled: owner })
  const source = mirrorSourceOfRepo(home.v2, 'issue')
  const mine = saved.data?.repo?.repoId === home.repo.repoId ? saved.data : null
  // A private source is never named in the description, only in its owner's saved answers.
  const label = source?.label ?? (mine?.github ? `github.com/${mine.github.owner}/${mine.github.name}` : null)
  if (label === null) return null
  const fromGithub = source === null || githubRepoOf(source) !== null
  return (
    <Card
      title="Mirror"
      testId="mirror-settings"
      hint={
        <>
          Copies{' '}
          <a href={`https://${label}`} target="_blank" rel="noopener noreferrer" className="underline [overflow-wrap:anywhere] hover:text-forge-800 dark:hover:text-forge-400">
            {label}
          </a>
        </>
      }
      action={
        mine !== null ? (
          <Link href="/mirror/" className={buttonClass({ variant: 'outline', size: 'sm' })}>
            Mirror setup
          </Link>
        ) : undefined
      }
    >
      <p className="text-dense text-anvil-600 dark:text-anvil-300">
        What is copied, how often and where the code is stored are set where the copy runs: {fromGithub ? 'the GitHub Action’s workflow file, or your dg command' : 'your CI job, or your dg command'}.{' '}
        <Link href={fromGithub ? DOCS.mirror : DOCS.mirrorGitlab} className="underline hover:text-forge-800 dark:hover:text-forge-400">
          Guide
        </Link>
      </p>
    </Card>
  )
}

/**
 * The repo's visibility, read-only (QW2-063): GitHub lists it in Settings. It is set when the repo
 * is created; a public repo stays public, and a private one may be made public once (Danger zone).
 */
export function VisibilityRow({ home }: { home: RepoHome }): JSX.Element {
  const { visibility } = home.repo
  const { sdk, ready, network } = useSdk(repoContractIds(home.repo))
  const converted = madePublic(home)
  // Reuse the Danger zone's reader. No viewer record: describe published history, not a
  // locally chosen mode whose history step may not have landed yet.
  const status = useAsync(
    () => readMakePublicStatus(sdk!, home.repo, network, null),
    [ready, network, repoKey(home.repo), visibility, converted],
    { enabled: converted && ready && sdk !== null },
  )
  const mode = status.data?.converted === true ? (status.data.mode === 'everything' ? 'Everything' : 'Code only') : null
  const isPrivate = visibility === 'private'
  const Icon = isPrivate ? Lock : Globe
  return (
    <div data-testid="settings-visibility" data-visibility={visibility} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <p className="w-full shrink-0 text-dense font-medium text-anvil-800 sm:w-28 dark:text-anvil-100">Visibility</p>
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1.5 text-dense text-anvil-800 dark:text-anvil-100">
          <Icon className="h-3.5 w-3.5 shrink-0 text-anvil-500 dark:text-anvil-400" aria-hidden />
          <span className="font-medium">{isPrivate ? 'Private' : 'Public'}</span>
          <span className="text-anvil-500 dark:text-anvil-400">
            {isPrivate
              ? '· set when the repo was created'
              : converted
                ? ` — made public from Private${mode === null ? '' : ` (${mode})`}`
                : '· set when the repo was created, and permanent'}
          </span>
        </p>
        <p className="mt-0.5 text-[12px] text-anvil-500 dark:text-anvil-400">
          {isPrivate
            ? 'Code, ref names, issues, pull requests, comments and reviews are encrypted to members. That the repo exists, its name, owner, description, members and how many issues and pull requests it has are public.'
            : "Public items are readable by everyone. Members-only items, items sent to specific people and members-only branches keep their audience. A public repo can't become private again."}
        </p>
      </div>
    </div>
  )
}

/** Description and topics: the `repo` document, which only its owner can edit. */
function RepoDocForm({ home, maintainer, owner, onSaved }: { home: RepoHome; maintainer: boolean; owner: boolean; onSaved: () => void }): JSX.Element {
  const { sdk, ready } = useSdk(repoContractIds(home.repo))
  // The topic documents the save reconciles, for its price (the owner only: only they can save).
  const held = useAsync(() => readTopicDocNames(sdk!, home.repo), [ready, repoKey(home.repo)], { enabled: owner && ready && sdk !== null })
  const { signer } = useAuth()
  const guard = useWriteGuard()
  const org = useOrgRequester(home.repo.ownerId)
  const orgOwned = org.record !== null
  const orgKind = useOwnerKind(home.repo.ownerId)
  const mirrorSource = mirrorSourceOfRepo(home.v2, 'issue')
  const [description, setDescription] = useState(home.v2.description)
  const [topicsText, setTopicsText] = useState(home.v2.topics.join(', '))
  const [pending, setPending] = useState<RepoDocEdit | null>(null)
  const topics = parseTopics(topicsText)
  const edit: RepoDocEdit = {
    ...(description !== home.v2.description ? { description } : {}),
    ...(topics.join(',') !== home.v2.topics.join(',') ? { topics } : {}),
  }
  const changed = Object.keys(edit).length > 0
  const problem = descriptionProblem(description) ?? topicsProblem(topics)
  const cost = previewRepoEdit(edit, held.data, home.repo.visibility, home.repo.forge)
  const orgParts = (e: RepoDocEdit): number => {
    if (e.topics === undefined || home.repo.visibility !== 'public') return 1
    const { added, removed } = topicChanges(held.data ?? home.v2.topics, e.topics)
    return 1 + added.length + removed.length
  }
  // The organization signs the same documents its owner would: priced as an owner's edit.
  const orgCost = (e: RepoDocEdit) => org.cost(orgParts(e), previewRepoEdit(e, held.data, home.repo.visibility, home.repo.forge))
  const run = async (intent?: string): Promise<void> => {
    if (orgOwned && pending !== null) {
      const edit = pending
      await org.submit((s) => listingRequest(s, home.repo, edit), intent, orgCost(edit))
      return
    }
    if (!sdk || !signer || pending === null) throw new Error('sign in to continue')
    await editRepoDoc(sdk, signer, home.repo, pending)
    await retryWhileMissing(async () => {
      const doc = await readRepoById(sdk, home.repo.forge, home.repo.repoId)
      const ok =
        doc !== null &&
        (pending.description === undefined || doc.description === pending.description) &&
        (pending.topics === undefined || doc.topics.join(',') === pending.topics.join(','))
      return ok ? true : null
    }, 8)
    onSaved()
  }
  const reset = (): void => {
    setDescription(home.v2.description)
    setTopicsText(home.v2.topics.join(', '))
  }
  return (
    <Card title="Repository">
      <div className="space-y-4">
        <VisibilityRow home={home} />
        <Field
          label="Description"
          htmlFor="repo-description"
          hint={home.repo.visibility === 'private' ? 'Public, even for a private repo.' : owner && mirrorSource !== null ? `End it with “(mirror of ${mirrorSource.label})”: Forge finds the source by that.` : undefined}
        >
          <Textarea
            id="repo-description"
            className="min-h-[64px]"
            value={description}
            disabled={!owner}
            maxLength={500}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
        <Field label="Topics" htmlFor="repo-topics" hint={owner ? `Comma-separated, up to ${MAX_TOPICS}.` : undefined}>
          <Input id="repo-topics" value={topicsText} disabled={!owner} onChange={(e) => setTopicsText(e.target.value)} placeholder="rust, dash-platform" />
        </Field>
        {problem ? <p className="text-[12px] text-danger-700 dark:text-danger-400">{problem}</p> : null}
        {owner && changed ? (
          <SaveBar
            disabled={problem !== null || (!orgOwned && guard.disabledReason !== null)}
            {...(orgOwned ? inlineOrgCost(orgCost(edit)) : { cost })}
            onCancel={reset}
            onSave={() => {
              if (orgOwned) {
                setPending(edit)
                return
              }
              const topicDocs = edit.topics !== undefined && home.repo.visibility !== 'private'
              if (guard.check(cost, topicDocs ? ['core', writeContractKind(home.repo.forge, DOC.topic)] : 'core')) setPending(edit)
            }}
          />
        ) : !owner && maintainer ? (
          orgKind.isOrg ? <OrgManagesAccess what="details" /> : <OwnerOnlyNote />
        ) : null}
      </div>
      <ConfirmDialog
        open={pending !== null}
        onClose={() => setPending(null)}
        title="Edit the repo details"
        description={
          orgOwned && org.record
            ? org.solo
              ? `Replaces the description and topics. ${org.record.label} makes the change now and pays the fee.`
              : `Replaces the description and topics ${onceSigned(org.record)}`
            : home.repo.visibility === 'private'
            ? "Replaces the description and topics. The repo's name can't change."
            : "Replaces the description and topics. Each topic added or removed costs a little extra so Explore can count it. The repo's name and visibility can't change."
        }
        cost={pending === null ? null : orgOwned ? orgCost(pending).member : previewRepoEdit(pending, held.data, home.repo.visibility, home.repo.forge)}
        orgCost={pending !== null && orgOwned ? orgCost(pending).org : null}
        confirmLabel={orgOwned && !org.solo ? 'Sign & ask co-signers' : 'Sign & save'}
        toast={!orgOwned ? { running: 'Saving the repo details…', done: 'Repository details saved' } : namedAction(org.solo ? 'Repository details saved' : 'Details change sent to co-signers')}
        request={orgOwned}
        onConfirm={run}
      />
      {org.dialog}
    </Card>
  )
}

// ---------------------------------------------------------------------------------------------
// Branches: protected patterns and the branch policy
// ---------------------------------------------------------------------------------------------

/** What a pattern covers, under its name: "Branch", "Tags · v1.0, v1.1", "No match yet". */
function patternNote({ kind, exact }: PatternLabel, hits: readonly string[]): string {
  if (kind === 'all' || kind === 'raw') return hits.length === 0 ? 'No match yet' : matchList(hits)
  const what = kind === 'branch' ? 'Branch' : 'Tag'
  if (hits.length === 0) return `${what} · no match yet`
  if (exact) return what
  return `${kind === 'branch' ? 'Branches' : 'Tags'} · ${matchList(hits)}`
}

export function BranchSettings({ home, maintainer, onSaved }: { home: RepoHome; maintainer: boolean; onSaved: () => void }): JSX.Element {
  const cfg = useConfigWrite(home, onSaved)
  const refNames = [...home.branches, ...home.tags].filter(isLive).map((r) => r.refName)
  const patterns = cfg.current.protectedPatterns
  const [entry, setEntry] = useState('')
  const candidate = entry.trim() === '' ? '' : fullPattern(entry)
  const nextPatterns = candidate === '' ? patterns : [...patterns, candidate]
  const problem = candidate === '' ? null : patternsProblem(nextPatterns)
  const preview = candidate === '' ? [] : patternMatches(candidate, refNames)
  const canEdit = maintainer && !cfg.locked

  return (
    <Section id="branches" title="Branches" description="Only maintainers can push to a protected branch or tag.">
      <Card
        title="Protected branches and tags"
        action={<EnforcedBy by="both" />}
      >
        {maintainer ? <DefaultProtectionSuggestion home={home} cfg={cfg} /> : null}
        {patterns.length === 0 ? (
          <p className="text-dense text-anvil-500 dark:text-anvil-400">Nothing is protected yet. Any writer can push to any branch or tag.</p>
        ) : (
          <ul aria-label="Protected patterns" className="-my-1 divide-y divide-anvil-100 dark:divide-anvil-850">
            {patterns.map((p) => {
              const label = patternLabel(p)
              const subject = patternSubject(p)
              return (
                <li key={p} className="flex items-center gap-3 py-2" data-testid="protected-pattern" data-pattern={p}>
                  <ShieldCheck className="h-4 w-4 shrink-0 text-anvil-400 dark:text-anvil-500" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <p className={cn('truncate text-dense text-anvil-900 dark:text-anvil-50', label.kind === 'all' ? 'font-medium' : 'font-mono')} title={p}>{label.name}</p>
                    <p className="truncate text-[12px] text-anvil-500 dark:text-anvil-400">{patternNote(label, patternMatches(p, refNames))}</p>
                  </div>
                  {canEdit ? (
                    <RowMenu
                      label={`Actions for ${subject}`}
                      disabled={cfg.disabledReason !== null}
                      items={[
                        {
                          label: 'Unprotect',
                          destructive: true,
                          onSelect: () =>
                            cfg.ask({
                              title: `Unprotect ${subject}`,
                              description: `Writers can push to ${subject} again${mayOverlap(p, patterns) ? ', unless another rule covers it' : ''}. Pushes refused while it was protected stay refused.`,
                              change: { removePattern: p },
                              confirmLabel: 'Sign & unprotect',
                            }),
                        },
                      ]}
                    />
                  ) : null}
                </li>
              )
            })}
          </ul>
        )}
        {canEdit && patterns.length < MAX_PROTECTED_PATTERNS ? (
          <form
            className="mt-4 border-t border-anvil-100 pt-4 dark:border-anvil-850"
            onSubmit={(e) => {
              e.preventDefault()
              if (candidate === '' || problem !== null || cfg.disabledReason !== null) return
              cfg.ask({
                title: `Protect ${candidate}`,
                description: `Appends a config adding ${candidate}. From then on only maintainers can update ${preview.length > 0 ? matchList(preview) : 'the refs it matches'}; a writer's push there is refused.`,
                change: { addPatterns: [candidate] },
                confirmLabel: 'Sign & protect',
                // QW-072: a protected pattern leaves the field, not "already protected" under it.
                onDone: () => setEntry(''),
              })
            }}
          >
            <label htmlFor="protect-pattern" className="mb-1 block text-dense font-medium text-anvil-800 dark:text-anvil-100">
              Branch or pattern
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                id="protect-pattern"
                className="flex-1 font-mono"
                spellCheck={false}
                value={entry}
                onChange={(e) => setEntry(e.target.value)}
                placeholder="main  or  release/*"
              />
              {candidate !== '' ? (
                <Button type="submit" variant="primary" disabled={problem !== null || cfg.disabledReason !== null}>
                  Protect
                </Button>
              ) : null}
            </div>
            {problem ? <p className="mt-1 text-[12px] text-danger-700 dark:text-danger-400">{problem}</p> : null}
            {candidate !== '' && problem === null ? (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <p className="text-[12px] text-anvil-600 dark:text-anvil-300" data-testid="pattern-preview">
                  {preview.length === 0 ? `${candidate} matches nothing yet` : `Protects ${matchList(preview)}`}
                </p>
                <CostPreview cost={cfg.cost({ addPatterns: [candidate] })} />
              </div>
            ) : null}
            <details className="mt-2 text-[12px] text-anvil-500 dark:text-anvil-400">
              <summary className="hit-area inline-flex cursor-pointer select-none items-center gap-1 hover:text-anvil-700 dark:hover:text-anvil-200">
                <Info className="h-3.5 w-3.5 shrink-0" aria-hidden /> Pattern syntax
              </summary>
              <p className="mt-1">
                A bare name means <span className="font-mono">refs/heads/&lt;name&gt;</span>. <span className="font-mono">*</span> matches within one
                path segment; <span className="font-mono">**</span> crosses segments; <span className="font-mono">refs/tags/**</span> covers every
                tag. Up to {MAX_PROTECTED_PATTERNS} patterns.
              </p>
            </details>
          </form>
        ) : canEdit ? (
          <Note>{MAX_PROTECTED_PATTERNS} patterns is the most a repo holds: unprotect one to add another.</Note>
        ) : null}
        {maintainer && cfg.note !== null ? <PrivateNote text={cfg.note} /> : null}
      </Card>
      <PolicyEditor home={home} maintainer={maintainer} />
      {cfg.dialog}
    </Section>
  )
}

/** Where a maintainer's "not now" on the protection suggestion is kept, per repo and browser. */
const PROTECTION_DISMISSED = (repoId: string): string => `forge:protection-suggestion-dismissed:${repoId}`

function readDismissed(key: string): boolean {
  try {
    return window.localStorage.getItem(key) !== null
  } catch {
    return false
  }
}

/**
 * The one-click offer to complete the new-repository default (the default branch and every tag)
 * on a repo created before it, or one whose maintainers dropped it. Not offered on a fork or a
 * mirror (they follow their source, so they start unprotected), while the repo's patterns are
 * unknown (`suggestionConfig`), or once a maintainer dismissed it in this browser.
 */
function DefaultProtectionSuggestion({ home, cfg }: { home: RepoHome; cfg: ReturnType<typeof useConfigWrite> }): JSX.Element | null {
  const key = PROTECTION_DISMISSED(home.repo.repoId)
  const [dismissed, setDismissed] = useState(() => typeof window !== 'undefined' && readDismissed(key))
  const [now, setNow] = useState(() => Date.now())
  // A page opened while a missing config may still be on its way looks again once it can't be.
  const waitUntil = home.config === null ? home.v2.createdAt + CONFIG_LAG_MS + 1 : null
  useEffect(() => {
    if (waitUntil === null || waitUntil <= now) return
    const t = window.setTimeout(() => setNow(Date.now()), waitUntil - now)
    return () => window.clearTimeout(t)
  }, [waitUntil, now])
  const known = suggestionConfig({
    config: home.config,
    sealed: home.repo.visibility === 'private',
    unlocked: home.private?.access === 'member',
    repoDefaultBranch: home.defaultBranch,
    repoCreatedAt: home.v2.createdAt,
    now,
  })
  const missing = known === null ? [] : missingDefaultProtection(known.defaultBranch, known.protectedPatterns)
  if (missing.length === 0 || dismissed || home.v2.forkOf !== null || mirrorSourceOfRepo(home.v2, 'issue') !== null) return null
  const branch = missing.find((p) => p.startsWith('refs/heads/'))?.slice('refs/heads/'.length) ?? null
  const exposure =
    branch !== null && missing.length > 1
      ? `Any writer can push to ${branch} and create or move tags that no pattern protects yet.`
      : branch !== null
        ? `Any writer can push to ${branch}.`
        : 'Any writer can create or move tags that no pattern protects yet.'
  // What the button adds: a branch whose pattern would pass the limit is left out, its tags not.
  const tooLong = missing.some((p) => [...p].length > MAX_PATTERN_CHARS)
  const offer = missing.filter((p) => [...p].length <= MAX_PATTERN_CHARS)
  const offerBranch = offer.some((p) => p.startsWith('refs/heads/')) ? branch : null
  const offerTags = offer.some((p) => p.startsWith('refs/tags/'))
  const what = offerBranch !== null && offerTags ? `${offerBranch} and tags` : (offerBranch ?? 'tags')
  const full = offer.length === 0 ? null : patternsProblem([...(known?.protectedPatterns ?? []), ...offer])
  const note = [tooLong ? `${branch} is too long to protect by name.` : null, full !== null ? `${full} Remove one to make room.` : null]
    .filter((x) => x !== null)
    .join(' ')
  // With no config yet, the first one keeps the branch readers already take as the default.
  const change = { addPatterns: offer, ...(home.config === null && known !== null ? { defaultBranch: known.defaultBranch } : {}) }
  const dismiss = (): void => {
    try {
      window.localStorage.setItem(key, '1')
    } catch {
      // Storage blocked: the dismissal lasts until the page reloads.
    }
    setDismissed(true)
  }
  return (
    <div
      role="status"
      data-testid="protection-suggestion"
      className="mb-4 flex flex-col gap-2 rounded-md bg-anvil-50 px-3 py-2.5 sm:flex-row sm:items-center dark:bg-anvil-900"
    >
      <p className="flex-1 text-dense text-anvil-700 dark:text-anvil-200">
        {exposure} New repositories protect the default branch and every tag.
        {note !== '' ? ` ${note}` : null}
      </p>
      <div className="flex shrink-0 items-center gap-1.5">
        {offer.length > 0 && full === null ? (
          <Button
            size="sm"
            variant="primary"
            disabled={cfg.disabledReason !== null}
            onClick={() =>
              cfg.ask({
                title: `Protect ${what}`,
                description: `Appends a config adding ${offer.join(' and ')}. From then on only maintainers can ${
                  offerBranch !== null && offerTags ? `push to ${offerBranch} or create and move tags` : offerBranch !== null ? `push to ${offerBranch}` : 'create and move tags'
                }; a writer's push there is refused.`,
                change,
                confirmLabel: 'Sign & protect',
              })
            }
          >
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden /> Protect {what}
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" onClick={dismiss}>
          Not now
        </Button>
      </div>
    </div>
  )
}

/** The saved branch policy in a line, for the collapsed card. */
function policySummary(p: Policy): string {
  const parts = [
    p.requiredApprovals === 0 ? 'No approvals required' : `${plural(p.requiredApprovals, 'approval')} required${(p.approverRole ?? 0) === 1 ? ' from maintainers' : ''}`,
    (p.requiredChecks?.length ?? 0) > 0 ? plural(p.requiredChecks?.length ?? 0, 'required check') : p.requireChecks === true ? 'checks must pass' : null,
    p.requireCodeOwners === true ? 'code owners approve' : null,
  ].filter((x) => x !== null)
  return parts.join(' · ')
}

/** The branch policy (review-parity spec §3.6, §4.8): a client rule with maintainer override. */
function PolicyEditor({ home, maintainer }: { home: RepoHome; maintainer: boolean }): JSX.Element {
  const { sdk, ready, network } = useSdk(repoContractIds(home.repo))
  const { signer } = useAuth()
  const guard = useWriteGuard()
  const current = useAsync<Policy | null>(() => readPolicy(sdk!, home.repo), [ready, repoKey(home.repo)], { enabled: ready && sdk !== null })
  const [draft, setDraft] = useState<Policy | null>(null)
  const [checksDraft, setChecksDraft] = useState<RequiredChecksDraft | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [open, setOpen] = useState(false)
  const base: Policy = current.data ?? { requiredApprovals: 0, approverRole: 0, requireChecks: false, mergeMethods: 0 }
  const shown = draft ?? base
  const shownChecks = checksDraft ?? draftOfPolicy(base)
  // What a save writes: the other fields as edited, and the required checks as edited.
  const wanted = policyWithChecks(shown, shownChecks)
  const set = (p: Partial<Policy>): void => setDraft({ ...shown, ...p })
  // The pickable sources (the repo's runners and maintainers), through the cached reads the PR
  // and commit pages share; read only once a maintainer pins checks.
  const pinning = maintainer && shownChecks.pinned
  const sources = useAsync(
    async () => {
      const [members, runners] = await Promise.all([readMembershipsCached(sdk!, home.repo, network), readRunnersCached(sdk!, home.repo)])
      return sourceOptions(members, runners)
    },
    [ready, repoKey(home.repo), network],
    { enabled: ready && sdk !== null && pinning },
  )
  const valid = sources.data === null ? null : new Set(sources.data.map((o) => o.id))
  const problems = requiredChecksProblems(shownChecks, valid)
  // Against the defaults when the repo has no policy yet: an edit back to them writes nothing.
  const changed = (draft !== null || checksDraft !== null) && !samePolicy(wanted, base)
  const cost = previewCreate('policy')
  const methods = shown.mergeMethods ?? 0
  const checkCount = wanted.requiredChecks?.length ?? 0
  const checksClause = checkCount > 0 ? `, ${plural(checkCount, 'required check')}${(wanted.requiredCheckSources?.length ?? 0) > 0 ? ', each from its pinned source' : ''}` : ''
  const run = async (intent: string): Promise<void> => {
    if (!sdk || !signer || !changed) throw new Error('sign in to continue')
    await setPolicy(sdk, signer, home.repo, wanted, intent)
    // Until the new policy reads back in full (a change to one field alone must show too).
    await retryWhileMissing(async () => {
      const read = await readPolicy(sdk, home.repo)
      return read !== null && samePolicy(read, wanted) ? true : null
    }, 8)
    setDraft(null)
    setChecksDraft(null)
    current.reload()
  }

  const discard = (): void => {
    setDraft(null)
    setChecksDraft(null)
  }
  return (
    <>
    <Card
      testId="policy-editor"
      title="Branch policy"
      hint={current.error ? "Couldn't read the branch policy." : current.settled ? `${policySummary(base)}${changed ? ' · unsaved changes' : ''}` : undefined}
      action={
        <Button variant="outline" size="sm" aria-expanded={open} onClick={() => setOpen((o) => !o)} data-testid="policy-toggle">
          {open ? 'Close' : maintainer ? 'Edit' : 'View'}
        </Button>
      }
      collapsed={!open}
    >
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="policy-note">
        <span>Pull requests can&apos;t merge until these are met. Maintainers can override.</span>
        <EnforcedBy by="apps" />
      </p>
      {current.loading && !current.settled ? (
        <LoadingBlock label="Reading the branch policy" />
      ) : current.error ? (
        <ErrorState message={current.error} onRetry={current.reload} />
      ) : (
        <fieldset disabled={!maintainer} className="mt-4 space-y-3">
          <legend className="sr-only">Branch policy</legend>
          <label className="flex items-center gap-2 text-dense">
            <span className="w-44 text-anvil-700 dark:text-anvil-200">Required approvals</span>
            <Input
              type="number"
              min={0}
              max={10}
              className="w-20"
              aria-label="Required approvals"
              value={shown.requiredApprovals}
              onChange={(e) => set({ requiredApprovals: Math.max(0, Math.min(10, Number(e.target.value) || 0)) })}
            />
          </label>
          <label className="flex items-center gap-2 text-dense coarse:min-h-11">
            <input type="checkbox" className="h-4 w-4 accent-forge-700" checked={(shown.approverRole ?? 0) === 1} onChange={(e) => set({ approverRole: e.target.checked ? 1 : 0 })} />
            Only maintainers&apos; approvals count
          </label>
          <div className="text-dense">
            <span className="text-anvil-700 dark:text-anvil-200">Allowed merge methods</span>
            <div className="mt-1 flex flex-wrap gap-3">
              {MERGE_METHODS.map((m) => (
                <label key={m.key} className="flex items-center gap-1.5 coarse:min-h-11 coarse:min-w-11">
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-forge-700"
                    checked={methods === 0 || (methods & m.bit) !== 0}
                    onChange={(e) => {
                      const all = MERGE_METHODS.reduce((s, x) => s | x.bit, 0)
                      const now = methods === 0 ? all : methods
                      const next = e.target.checked ? now | m.bit : now & ~m.bit
                      set({ mergeMethods: next === all ? 0 : next })
                    }}
                  />
                  {m.label}
                </label>
              ))}
            </div>
          </div>
          <label className="flex items-center gap-2 text-dense coarse:min-h-11">
            <input type="checkbox" className="h-4 w-4 accent-forge-700" checked={shown.requireChecks === true} onChange={(e) => set({ requireChecks: e.target.checked })} />
            Require passing checks (every check reported on the head)
          </label>
          <label className="flex items-start gap-2 text-dense coarse:min-h-11">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 accent-forge-700"
              checked={shown.requireCodeOwners === true}
              onChange={(e) => set({ requireCodeOwners: e.target.checked })}
            />
            <span title="Each changed file assigned by CODEOWNERS on the base branch needs an approval from one of its owners.">
              Require approval from code owners
            </span>
          </label>
          <RequiredChecksEditor draft={shownChecks} onChange={setChecksDraft} problems={problems} sources={pinning ? sources : null} maintainer={maintainer} />
          {maintainer && changed ? (
            <SaveBar
              label="Save policy"
              disabled={!checksOk(problems) || guard.disabledReason !== null}
              cost={cost}
              onCancel={discard}
              onSave={() => {
                if (guard.check(cost, 'community')) setConfirming(true)
              }}
            />
          ) : null}
        </fieldset>
      )}
    </Card>
    <ConfirmDialog
      open={confirming}
      onClose={() => setConfirming(false)}
      title="Save the branch policy"
      description={`New policy: ${plural(wanted.requiredApprovals, 'required approval')}${(wanted.approverRole ?? 0) === 1 ? ' (maintainers)' : ''}${checksClause}${wanted.requireCodeOwners === true ? ', code owner approval' : ''}. It replaces the current one. Maintainers can override it when merging.`}
      cost={cost}
      confirmLabel="Sign & save"
      onConfirm={run}
    />
    </>
  )
}

/**
 * "Require status checks", the GitHub way: the checks that must pass by name, each optionally
 * pinned to the runner or maintainer that must report it. The contract takes a source for every
 * check or for none (`sourcesMatchNames`), so pinning is one switch for the whole list and, with
 * it on, every row picks its source. Validation is `requiredChecksProblems`.
 */
function RequiredChecksEditor({
  draft,
  onChange,
  problems,
  sources,
  maintainer,
}: {
  draft: RequiredChecksDraft
  onChange: (d: RequiredChecksDraft) => void
  problems: ChecksProblems
  /** The pickable sources while pinning (null: not pinning, or not a maintainer). */
  sources: Pick<AsyncState<SourceOption[]>, 'data' | 'error' | 'reload'> | null
  maintainer: boolean
}): JSX.Element {
  const rows = draft.rows
  const setRow = (i: number, row: Partial<CheckRow>): void => onChange({ ...draft, rows: rows.map((r, j) => (j === i ? { ...r, ...row } : r)) })
  const full = rows.length >= MAX_REQUIRED_CHECKS
  return (
    <div className="text-dense" data-testid="required-checks">
      <p className="text-anvil-700 dark:text-anvil-200" id="required-checks-label">
        Required checks by name
      </p>
      {maintainer ? (
        <p className="text-[12px] text-anvil-500 dark:text-anvil-400">
          When listed, only these checks must pass on the PR head (up to {MAX_REQUIRED_CHECKS}).
        </p>
      ) : null}
      {maintainer || draft.pinned || rows.length > 0 ? (
        <label className="mt-2 flex items-start gap-2 coarse:min-h-11">
          <input type="checkbox" className="mt-0.5 h-4 w-4 accent-forge-700" checked={draft.pinned} onChange={(e) => onChange({ ...draft, pinned: e.target.checked })} data-testid="pin-sources" />
          <span>
            Pin each check to a specific runner or maintainer
          </span>
        </label>
      ) : null}
      {rows.length > 0 ? (
        <ul className="mt-2 space-y-2" aria-labelledby="required-checks-label">
          {rows.map((row, i) => {
            const problem = problems.rows[i] ?? null
            const errorId = problem !== null ? `required-check-${row.key}-error` : undefined
            return (
              <li key={row.key} className="rounded-md border border-anvil-200 p-2 dark:border-anvil-800" data-testid="required-check-row">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <Input
                    aria-label={`Required check ${i + 1} name`}
                    placeholder="Check name, e.g. build"
                    value={row.name}
                    maxLength={CHECK_NAME_MAX_CHARS}
                    onChange={(e) => setRow(i, { name: e.target.value })}
                    aria-invalid={errorId !== undefined}
                    aria-describedby={errorId}
                    className="min-w-0 flex-1 font-mono"
                  />
                  {draft.pinned ? (
                    <SourcePicker
                      value={row.source}
                      options={sources?.data ?? null}
                      failed={sources?.error != null}
                      label={`Required check ${i + 1} source`}
                      onPick={(source) => setRow(i, { source })}
                      errorId={errorId}
                    />
                  ) : null}
                  {maintainer ? (
                    <Button variant="outline" size="sm" onClick={() => onChange({ ...draft, rows: rows.filter((_, j) => j !== i) })} aria-label={`Remove required check ${row.name.trim() || i + 1}`}>
                      <Trash2 className="h-3.5 w-3.5" aria-hidden />
                      <span className="sm:hidden">Remove</span>
                    </Button>
                  ) : null}
                </div>
                {problem !== null ? (
                  <p id={errorId} className="mt-1 text-[12px] text-danger-700 dark:text-danger-400">
                    {problem}
                  </p>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : (
        <p className="mt-2 text-[12px] text-anvil-500 dark:text-anvil-400">No checks are required by name.</p>
      )}
      {sources?.error ? (
        <p className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-caution-700 dark:text-caution-400">
          Couldn&apos;t read the runners and maintainers to pick from: {sources.error}
          <Button variant="outline" size="sm" onClick={sources.reload}>
            Retry
          </Button>
        </p>
      ) : null}
      {problems.form !== null ? <p className="mt-1 text-[12px] text-danger-700 dark:text-danger-400">{problems.form}</p> : null}
      {maintainer ? (
        <Button variant="outline" size="sm" className="mt-2" disabled={full} onClick={() => onChange({ ...draft, rows: [...rows, newCheckRow()] })} data-testid="add-required-check">
          <Plus className="h-3.5 w-3.5" aria-hidden /> {full ? `${MAX_REQUIRED_CHECKS} checks is the most a policy holds` : 'Add a required check'}
        </Button>
      ) : null}
    </div>
  )
}

/** The source of one pinned check: the repo's runners and maintainers (a stale pick stays listed, flagged). */
function SourcePicker({
  value,
  options,
  failed,
  label,
  onPick,
  errorId,
}: {
  value: string
  /** Null while they are read, or after the read failed (`failed`). */
  options: SourceOption[] | null
  failed: boolean
  label: string
  onPick: (id: string) => void
  /** The row's error message, when it has one. */
  errorId: string | undefined
}): JSX.Element {
  const stale = value !== '' && options !== null && !options.some((o) => o.id === value)
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onPick(e.target.value)}
      aria-invalid={errorId !== undefined}
      aria-describedby={errorId}
      className={`h-9 min-w-0 rounded-md border border-anvil-300 bg-white px-2 text-dense text-anvil-900 coarse:h-11 coarse:text-base sm:w-64 dark:border-anvil-700 dark:bg-anvil-950 dark:text-anvil-100 ${disabledField}`}
      data-testid="required-check-source"
    >
      <option value="" disabled>
        {failed ? "Couldn't read the sources" : options === null ? 'Reading runners and maintainers…' : options.length === 0 ? 'No runners or maintainers' : 'Pick a source…'}
      </option>
      {value !== '' && (options === null || stale) ? <SourceChoice id={value} role={stale ? 'no longer a runner or maintainer' : null} /> : null}
      {(options ?? []).map((o) => (
        <SourceChoice key={o.id} id={o.id} role={sourceRole(o)} />
      ))}
    </select>
  )
}

/** One source option, named by DPNS once resolved (an option holds text only). */
function SourceChoice({ id, role }: { id: string; role: string | null }): JSX.Element {
  const name = useDpnsName(id)
  const who = name ?? shortId(id)
  return <option value={id}>{role === null ? who : `${who} · ${role}`}</option>
}

// ---------------------------------------------------------------------------------------------
// Danger zone: archive
// ---------------------------------------------------------------------------------------------

export function DangerZone({ home, maintainer, owner = false, onSaved }: { home: RepoHome; maintainer: boolean; owner?: boolean; onSaved: () => void }): JSX.Element | null {
  const cfg = useConfigWrite(home, onSaved)
  const archived = cfg.current.archived
  if (!maintainer && !owner) return null
  return (
    <Section id="danger" title="Danger zone" description="Changes that affect everyone who uses this repo. Each one asks you to confirm first.">
      <MakeRepoPublic home={home} maintainer={maintainer} onSaved={onSaved} />
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-anvil-200 p-4 dark:border-anvil-800">
        <div className="min-w-0 flex-1">
          <p className="text-dense font-semibold text-anvil-900 dark:text-anvil-50">{archived ? 'Unarchive this repository' : 'Archive this repository'}</p>
          <p className="mt-0.5 text-[12px] text-anvil-500 dark:text-anvil-400">
            {archived
              ? 'Allow pushes, issues, pull requests and releases again.'
              : "Make it read-only: Forge apps stop new issues, pull requests, releases and pushes. You can unarchive it any time. Repos can't be deleted."}
          </p>
          <EnforcedBy by="apps" className="mt-1" />
        </div>
        {maintainer && !cfg.locked ? (
          <Button
            variant="outline"
            disabled={cfg.disabledReason !== null}
            onClick={() =>
              cfg.ask({
                title: archived ? 'Unarchive this repository' : 'Archive this repository',
                description: archived
                  ? 'Issues, pull requests, releases and pushes work again. Nothing else changes.'
                  : "Forge apps stop new issues, pull requests, releases and pushes until it's unarchived. Nothing is deleted, and you can unarchive it here any time.",
                change: { archived: !archived },
                confirmLabel: archived ? 'Sign & unarchive' : 'Sign & archive',
              })
            }
          >
            <Archive className="h-3.5 w-3.5" aria-hidden />
            {archived ? 'Unarchive' : 'Archive'}
          </Button>
        ) : null}
      </div>
      {maintainer && cfg.note !== null ? <PrivateNote text={cfg.note} /> : null}
      {cfg.dialog}
    </Section>
  )
}
