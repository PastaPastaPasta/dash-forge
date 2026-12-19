'use client'

/**
 * Reusable commit panel for browser file editing (create, edit/rename, delete, and empty-repo
 * initial commits). Handles commit summary/description, direct-vs-new-branch selection, commit
 * identity prompt, storage policy + cost preview, write guard + spend toast, resumable step
 * progress, and PR handoff via `savePrDraft` + `/repo/pulls/new`.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { GitBranch, GitCommit } from 'lucide-react'

import { UnlockMore } from '@/components/auth/unlock-more'
import { useCommitIdentityFields } from '@/components/repo/branch-commit-panel'
import { contributeHref, useForkParent } from '@/components/repo/fork-contribute'
import {
  validateNewBranchName,
  type CommitMode,
  type EditableAccess,
} from '@/components/repo/file-edit-access'
import { StorageRow, useMergeUpload } from '@/components/repo/merge-upload'
import { StepRow, type StepState } from '@/components/repo/step-list'
import { Button } from '@/components/ui/button'
import { CostPreview } from '@/components/ui/cost-preview'
import { Field, Input, Textarea } from '@/components/ui/input'
import { useAuth } from '@/contexts/auth-context'
import { forgetPrivateHome } from '@/hooks/use-private-home'
import { PROPOSE_PARAM, repoHref, useParam, type RepoAddress } from '@/hooks/use-query-param'
import { useSdk } from '@/hooks/use-sdk'
import { useWriteGuard } from '@/hooks/use-write-guard'
import {
  CommitStepError,
  CommitStopped,
  commitSteps,
  runKeyedFileCommit,
  type CommitStepId,
  type CommitTarget,
  type FileCommitRuns,
} from '@/lib/git/commit-runner'
import { FileEditError, type FileCommit } from '@/lib/git/file-commit'
import { publishMergeIndex } from '@/lib/merge/locator'
import { missingFromClosure } from '@/lib/merge/verify'
import { onPrivateSessionsClosed } from '@/lib/repo/private-session'
import { sealArtifact } from '@/lib/repo/private-writes'
import { BRANCH_PREFIX } from '@/lib/repo/ref-admin'
import { matchesProtected } from '@/lib/rules'
import { EXISTING, previewCreate, previewCredits, sumPreviews } from '@/lib/sdk'
import { spendAction } from '@/lib/spend-toast'
import { creditsAsDash, formatDash, type ObjectReader, type RepoHome } from '@/lib/view'
import { savePrDraft } from '@/lib/view/pr-draft'

const NEW_REF = { repo: false } as const

export interface CommittedResult {
  readonly commit: string
  readonly targetRef: string
  readonly shortBranch: string
  readonly isNewBranch: boolean
  readonly message: string
}

export interface FileCommitPanelProps {
  readonly home: RepoHome
  readonly addr: RepoAddress
  readonly access: EditableAccess
  /** Base repo reader (`null` when creating the initial commit on an empty repository). */
  readonly reader: ObjectReader | null
  readonly defaultSummary: string
  /** Submit button label when committing directly (and for delete). */
  readonly submitLabel: string
  /** Optional submit label when creating a new branch + PR (defaults to `submitLabel`). */
  readonly proposeLabel?: string
  readonly submitVariant?: 'primary' | 'danger'
  readonly disabled?: boolean
  readonly disabledReason?: string | null
  /** Estimated uncompressed bytes added by this commit, for StorageRow pricing. */
  readonly estimatedBytes: number
  /** Estimated object count added by this commit (default 3: blob, tree, commit). */
  readonly estimatedObjects?: number
  /** Changes whenever the underlying file edits change so Retry only resumes matching edits. */
  readonly draftKey: string
  readonly buildCommit: (who: { name: string; email: string }, message: string) => Promise<FileCommit>
  readonly onCommitted: (result: CommittedResult) => void
  readonly onBusyChange?: (busy: boolean) => void
  readonly onCancel?: () => void
  /** Leaves the page after a commit that opens a pull request (default `router.push`). */
  readonly navigate?: (href: string) => void
}

/** The author and message of {@link useTrialPack}'s build: the real ones are priced on top of it. */
const TRIAL_WHO = { name: 'x', email: 'x' }

/** How long the edits rest before the trial build runs again. */
export const TRIAL_PACK_DELAY_MS = 300

/** The pack `buildCommit` makes with a placeholder author and message (null: it refused the edits). */
async function trialSize(
  buildCommit: (who: { name: string; email: string }, message: string) => Promise<FileCommit>,
): Promise<TrialPack['size']> {
  try {
    const built = await buildCommit(TRIAL_WHO, 'x')
    return { bytes: built.pack.bytes.length, objectCount: built.pack.objectCount }
  } catch {
    return null
  }
}

/** The size of a trial build, for the edits `build` makes (null size: the build refused them). */
export interface TrialPack {
  readonly size: { readonly bytes: number; readonly objectCount: number } | null
  /** False until the trial for the current edits has run: the price may still grow. */
  readonly settled: boolean
  /** Runs the trial for the current edits now and keeps it (the price shown then follows it). */
  readonly measure: () => Promise<TrialPack['size']>
}

/**
 * The size of the pack these edits make, from a trial build (`buildCommit` with a placeholder author
 * and message): the rewritten folder trees count too, so the Platform price agreed up front covers the
 * pack and its browse index, and the run never stops to ask again. Not settled until the trial for
 * the current `buildCommit` has run; a size whose build refused the edits is null.
 */
export function useTrialPack(
  buildCommit: (who: { name: string; email: string }, message: string) => Promise<FileCommit>,
): TrialPack {
  const [done, setDone] = useState<{ readonly build: typeof buildCommit; readonly size: TrialPack['size'] } | null>(null)
  useEffect(() => {
    let live = true
    const timer = setTimeout(() => {
      void trialSize(buildCommit).then((size) => {
        if (live) setDone({ build: buildCommit, size })
      })
    }, TRIAL_PACK_DELAY_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [buildCommit])
  const measure = useCallback(async () => {
    const size = await trialSize(buildCommit)
    setDone({ build: buildCommit, size })
    return size
  }, [buildCommit])
  return done?.build === buildCommit ? { size: done.size, settled: true, measure } : { size: null, settled: false, measure }
}

const EMPTY_READER: ObjectReader = {
  readObject: async () => {
    throw new Error('empty repository has no base objects')
  },
}

export function FileCommitPanel({
  home,
  addr,
  access,
  reader,
  defaultSummary,
  submitLabel,
  proposeLabel,
  submitVariant = 'primary',
  disabled = false,
  disabledReason = null,
  estimatedBytes,
  estimatedObjects = 3,
  draftKey,
  buildCommit,
  onCommitted,
  onBusyChange,
  onCancel,
  navigate,
}: FileCommitPanelProps): JSX.Element {
  const { sdk } = useSdk()
  const { signer, locked: sessionLocked } = useAuth()
  const guard = useWriteGuard()
  const router = useRouter()
  const identity = useCommitIdentityFields()
  const id = useId()

  const {
    upload,
    choiceFor,
    question: storageQuestion,
    questionStep,
    begin,
    storageNeedsUnlock,
    storageError,
    ownerStorageUnset,
  } = useMergeUpload(home.repo)

  // A fork's new branch is proposed to the repo it was forked from, as GitHub's fork editor does:
  // a pull request inside the fork is one its parent's maintainers never see. It starts there only
  // when the parent's Edit opened this editor: a fork owner editing their own fork commits to it.
  const forkParent = useForkParent(home)
  const proposeAsked = useParam(PROPOSE_PARAM) === '1'
  const defaultMode: CommitMode = forkParent !== null && proposeAsked && access.canPropose && !access.isInitial ? 'propose' : access.defaultMode

  const [summary, setSummary] = useState(defaultSummary)
  const [summaryTouched, setSummaryTouched] = useState(false)
  const [description, setDescription] = useState('')
  const [mode, setMode] = useState<CommitMode>(defaultMode)
  const [modeTouched, setModeTouched] = useState(false)
  const [newBranch, setNewBranch] = useState(access.suggestedBranch)
  const [branchTouched, setBranchTouched] = useState(false)
  const [allowTouched, setAllowTouched] = useState<boolean | null>(null)

  const [busy, setBusy] = useState(false)
  const [started, setStarted] = useState(false)
  const [steps, setSteps] = useState<Partial<Record<CommitStepId, StepState>>>({})
  const [details, setDetails] = useState<Partial<Record<CommitStepId, string>>>({})
  const [error, setError] = useState<string | null>(null)
  const [failedActionKey, setFailedActionKey] = useState<string | null>(null)
  const [waiting, setWaiting] = useState(false)
  const [rose, setRose] = useState<number | null>(null)
  const savedRuns = useRef<FileCommitRuns>(new Map())
  const runningRef = useRef(false)
  const privateSessionGenRef = useRef(0)

  useEffect(() => {
    if (!summaryTouched) setSummary(defaultSummary)
  }, [defaultSummary, summaryTouched])

  useEffect(() => {
    if (!modeTouched || (!access.canDirect && mode === 'direct') || (!access.canPropose && mode === 'propose')) {
      setMode(defaultMode)
    }
  }, [defaultMode, access.canDirect, access.canPropose, mode, modeTouched])

  useEffect(() => {
    if (!branchTouched) setNewBranch(access.suggestedBranch)
  }, [access.suggestedBranch, branchTouched])

  // Clear in-memory private commit drafts when private sessions close (vault lock / sign-out).
  useEffect(() => {
    if (home.repo.visibility !== 'private') return
    return onPrivateSessionsClosed(() => {
      privateSessionGenRef.current += 1
      setSummary('')
      setDescription('')
      setNewBranch('')
      setFailedActionKey(null)
      savedRuns.current.clear()
    })
  }, [home.repo.visibility])

  const held = busy || waiting
  useEffect(() => {
    onBusyChange?.(held)
  }, [held, onBusyChange])

  const trimmedSummary = summary.trim()
  const trimmedDesc = description.trim()
  const trimmedBranch = newBranch.trim()
  const effectiveMode: CommitMode = access.isInitial ? 'direct' : !access.canDirect ? 'propose' : mode
  const creatingBranch = effectiveMode === 'propose'

  const branchProblem = useMemo(
    () =>
      creatingBranch
        ? validateNewBranchName({
            name: trimmedBranch,
            existingRefs: access.existingBranchRefs,
            patterns: access.protectedPatterns,
            role: access.role,
          })
        : null,
    [creatingBranch, trimmedBranch, access.existingBranchRefs, access.protectedPatterns, access.role],
  )

  const targetRef = creatingBranch ? `${BRANCH_PREFIX}${trimmedBranch}` : access.refName
  const targetProtected = matchesProtected(targetRef, access.protectedPatterns)
  const currentTargetKind: CommitTarget['kind'] = access.isInitial ? 'initial' : creatingBranch ? 'create' : 'update'
  const currentMessage = trimmedDesc !== '' ? `${trimmedSummary}\n\n${trimmedDesc}` : trimmedSummary
  const currentActionKey = `${draftKey}:${currentTargetKind}:${targetRef}:${currentMessage}`
  const canRetry =
    failedActionKey !== null && failedActionKey === currentActionKey && savedRuns.current.has(currentActionKey)

  const refUpdateCost = useMemo(
    () =>
      previewCreate(
        targetProtected ? 'protectedRefUpdate' : 'refUpdate',
        {},
        creatingBranch ? NEW_REF : access.isInitial ? {} : EXISTING,
      ),
    [access.isInitial, creatingBranch, targetProtected],
  )

  const manifestAndRefCost = useMemo(
    () => sumPreviews([previewCreate('packManifest', {}, access.isInitial ? {} : EXISTING), refUpdateCost]),
    [access.isInitial, refUpdateCost],
  )

  const savedDone = canRetry ? savedRuns.current.get(currentActionKey)?.run.done : undefined
  const writesCost = savedDone?.includes('manifest') === true ? refUpdateCost : manifestAndRefCost
  const uploadPaid = savedDone?.includes('upload') === true

  const trial = useTrialPack(buildCommit)
  const who = identity.current
  const estimateFor = useCallback(
    (size: TrialPack['size']) => {
      // The author and committer lines each carry the name and email; 256 covers the rest of the header.
      const enc = new TextEncoder()
      const raw = enc.encode(`${trimmedSummary}\n\n${trimmedDesc}`).length + 2 * enc.encode(`${who.name}${who.email}`).length + 256
      // zlib's worst case for incompressible text: 5 bytes per 16 KiB stored block, plus its header and checksum.
      const commitBytesLen = raw + 5 * Math.ceil(raw / 16_383) + 11
      return {
        bytes: Math.max(estimatedBytes, 128, size?.bytes ?? 0) + commitBytesLen,
        objectCount: Math.max(estimatedObjects, 2, size?.objectCount ?? 0),
      }
    },
    [estimatedBytes, estimatedObjects, trimmedSummary, trimmedDesc, who.name, who.email],
  )
  const packEstimate = useMemo(() => estimateFor(trial.size), [estimateFor, trial.size])

  const choice = choiceFor(packEstimate)
  const allowPlatform = allowTouched ?? choice?.allowByDefault ?? false
  const preAgreedCredits =
    choice !== null && choice.platform.kind !== 'never' && allowPlatform ? choice.platformCredits : null
  const capInTotal = preAgreedCredits !== null && choice?.platform.kind !== 'fallback'
  const cost = useMemo(
    () => (capInTotal && preAgreedCredits !== null && !uploadPaid ? sumPreviews([previewCredits(preAgreedCredits), writesCost]) : writesCost),
    [capInTotal, preAgreedCredits, uploadPaid, writesCost],
  )
  /** The figure the panel shows for a storage cap of `credits`: the total when the cap is in it, else the cap. */
  const shownPrice = useCallback(
    (credits: number) => (capInTotal && !uploadPaid ? formatDash(sumPreviews([previewCredits(credits), writesCost]).dash) : creditsAsDash(credits)),
    [capInTotal, uploadPaid, writesCost],
  )

  const clickCost = savedDone?.includes('verify') ? writesCost : cost
  const unlockFirst = signer === null && sessionLocked
  const summaryProblem = trimmedSummary === '' ? 'Enter a commit summary.' : null
  const canSubmit =
    !busy &&
    !disabled &&
    summaryProblem === null &&
    branchProblem === null &&
    !storageNeedsUnlock &&
    storageError === null &&
    (access.isInitial || reader !== null) &&
    (unlockFirst || (upload !== null && guard.disabledReason === null))

  const blockedReason = canSubmit
    ? null
    : (disabledReason ??
      summaryProblem ??
      branchProblem ??
      (storageNeedsUnlock ? 'Unlock this tab to use your storage settings.' : null) ??
      (storageError !== null ? 'Fix your storage settings first.' : null) ??
      (unlockFirst ? null : guard.disabledReason) ??
      (!unlockFirst && upload === null ? 'Reading your storage settings…' : null) ??
      (!access.isInitial && reader === null ? 'Loading the branch…' : null))

  const submit = useCallback(async (): Promise<void> => {
    if (runningRef.current || disabled || summaryProblem !== null || branchProblem !== null) return
    if (storageNeedsUnlock || storageError !== null) return
    const who = identity.take()
    if (who === null) return
    if (!guard.check(clickCost, 'core', 'commit file changes') || !signer) return
    identity.keep(who)
    if (!sdk || upload === null || (!access.isInitial && reader === null)) {
      setWaiting(true)
      return
    }
    setWaiting(false)

    const sessionGen = privateSessionGenRef.current
    const sessionClosed = (): boolean =>
      home.repo.visibility === 'private' && privateSessionGenRef.current !== sessionGen

    runningRef.current = true
    setBusy(true)
    // Clicked before the trial of these edits ran: measure them now. Over the amount shown, stop
    // here and say so: the amount shown grows to the measured one, and the next click agrees to it.
    let agreedCredits = preAgreedCredits
    if (preAgreedCredits !== null && !trial.settled) {
      const fresh = choiceFor(estimateFor(await trial.measure()))?.platformCredits ?? null
      const grew = fresh !== null && fresh > preAgreedCredits
      if (sessionClosed() || (grew && shownPrice(fresh) !== shownPrice(preAgreedCredits))) {
        if (!sessionClosed() && fresh !== null) setRose(fresh)
        runningRef.current = false
        setBusy(false)
        return
      }
      if (grew) agreedCredits = fresh
    }
    setRose(null)
    setError(null)
    setFailedActionKey(null)
    setStarted(true)

    const message = currentMessage
    const target: CommitTarget = access.isInitial
      ? { kind: 'initial', refName: access.refName, role: access.role }
      : creatingBranch
        ? {
            kind: 'create',
            branchName: trimmedBranch,
            baseTip: access.baseTip,
            existingRefs: access.existingBranchRefs,
            role: access.role,
          }
        : { kind: 'update', refName: access.refName, baseTip: access.baseTip, role: access.role }

    const actionKey = currentActionKey
    if (!savedRuns.current.has(actionKey)) {
      savedRuns.current.clear()
      setSteps({})
      setDetails({})
    }

    begin(agreedCredits, (credits) => guard.check(sumPreviews([previewCredits(credits), writesCost]), 'core'))
    const targetLabel = creatingBranch ? trimmedBranch : access.shortBranch

    try {
      const result = await spendAction(
        {
          running: creatingBranch ? `Creating ${targetLabel}…` : `Committing to ${targetLabel}…`,
          done: creatingBranch ? `Created ${targetLabel}` : `Committed to ${targetLabel}`,
          failed: `Commit to ${targetLabel} stopped part-way`,
        },
        async (tag) => {
          const auth = tag(signer)
          const seal =
            home.repo.visibility === 'private'
              ? (plain: Uint8Array) => sealArtifact(sdk, auth, home.repo, plain)
              : null
          const verifyReader = reader ?? EMPTY_READER
          return runKeyedFileCommit(
            savedRuns.current,
            actionKey,
            access.baseTip,
            targetRef,
            () => buildCommit(who, message),
            (built) => {
              const intent = `file:${home.repo.repoId}:${built.commit}`
              return {
                sdk,
                auth,
                repo: home.repo,
                target,
                built,
                upload,
                seal,
                publishIndex: async (pack, packHash, beginWrite) => {
                  const r = await publishMergeIndex(sdk, auth, home.repo, pack, packHash, upload, `${intent}:index`, seal, beginWrite)
                  return r.kind === 'published' ? `fragment at packRef ${r.packRef}` : `skipped: ${r.reason}`
                },
                verifyPack: (pack, commitOid, baseTip) => missingFromClosure(pack, commitOid, baseTip, verifyReader),
                intent,
              }
            },
            (e) => {
              setSteps((s) => ({ ...s, [e.step]: e.state }))
              if (e.detail !== undefined) setDetails((d) => ({ ...d, [e.step]: e.detail }))
            },
          )
        },
      )

      if (home.repo.visibility === 'private') {
        forgetPrivateHome(home.repo)
      }

      // If the private session closed while the write was awaiting confirmation, drop any saved
      // build and suppress post-commit draft writes or navigation carrying decrypted names.
      if (sessionClosed()) {
        savedRuns.current.clear()
        return
      }

      if (creatingBranch) {
        savePrDraft(forkParent ?? home.repo, {
          title: trimmedSummary,
          body: trimmedDesc,
          // Into the parent, its form picks the base (its default branch).
          base: forkParent === null ? access.refName : '',
          head: `${home.repo.repoId}:${targetRef}`,
        })
      }

      onCommitted({
        commit: result.commit.commit,
        targetRef,
        shortBranch: targetLabel,
        isNewBranch: creatingBranch,
        message,
      })

      if (creatingBranch) {
        const go = navigate ?? router.push
        go(forkParent !== null ? contributeHref(forkParent, home.repo, targetLabel) : repoHref('/repo/pulls/new', addr, { base: access.refName, head: targetRef }))
      }
    } catch (e) {
      if (sessionClosed()) {
        savedRuns.current.clear()
        return
      }
      if (e instanceof CommitStepError) {
        guard.failed(e.failure)
        setSteps((s) => ({ ...s, [e.step]: 'failed' }))
        setError(e.message)
        setFailedActionKey(actionKey)
      } else if (e instanceof CommitStopped || e instanceof FileEditError) {
        setError(e.message)
      } else {
        setError(e instanceof Error ? e.message : String(e))
      }
    } finally {
      setBusy(false)
      runningRef.current = false
    }
  }, [
    disabled,
    trial,
    choiceFor,
    estimateFor,
    summaryProblem,
    branchProblem,
    identity,
    storageNeedsUnlock,
    storageError,
    guard,
    clickCost,
    writesCost,
    shownPrice,
    sdk,
    signer,
    upload,
    access,
    reader,
    trimmedDesc,
    trimmedSummary,
    creatingBranch,
    trimmedBranch,
    currentActionKey,
    currentMessage,
    targetRef,
    begin,
    preAgreedCredits,
    home.repo,
    buildCommit,
    onCommitted,
    navigate,
    router,
    addr,
    forkParent,
  ])

  useEffect(() => {
    if (waiting && sdk && upload !== null && (access.isInitial || reader !== null)) {
      setWaiting(false)
      void submit()
    }
  }, [waiting, sdk, upload, access.isInitial, reader, submit])

  const buttonText = creatingBranch && proposeLabel ? proposeLabel : submitLabel
  const waitingReason = !waiting
    ? null
    : !sdk
      ? 'Connecting to Dash Platform…'
      : upload === null
        ? 'Reading your storage settings…'
        : 'Loading the branch…'
  useEffect(() => {
    if (rose !== null && rose !== preAgreedCredits) setRose(null)
  }, [rose, preAgreedCredits])
  const roseNote =
    rose !== null && rose === preAgreedCredits && !held ? `The price went up to ~${shownPrice(rose)} DASH. Click ${buttonText} again to go ahead.` : null
  const stepList = useMemo(() => commitSteps(creatingBranch), [creatingBranch])

  return (
    <section
      aria-label="Commit changes"
      className="space-y-4 rounded-lg border border-anvil-200 bg-white p-4 dark:border-anvil-800 dark:bg-anvil-900"
      data-testid="file-commit-panel"
    >
      <div className="space-y-3">
        <Field label="Commit summary" htmlFor={`${id}-summary`}>
          <Input
            id={`${id}-summary`}
            value={summary}
            disabled={held}
            placeholder={defaultSummary}
            onChange={(e) => {
              setSummaryTouched(true)
              setSummary(e.target.value)
            }}
            data-testid="commit-summary"
          />
        </Field>
        <Field label="Extended description" htmlFor={`${id}-description`} hint="Optional.">
          <Textarea
            id={`${id}-description`}
            value={description}
            disabled={held}
            placeholder="Add more context for this change"
            className="min-h-[72px]"
            onChange={(e) => setDescription(e.target.value)}
            data-testid="commit-description"
          />
        </Field>
      </div>

      {access.isInitial ? (
        <p className="flex items-center gap-1.5 text-dense text-anvil-600 dark:text-anvil-300" data-testid="initial-branch-note">
          <GitCommit className="h-3.5 w-3.5 shrink-0" aria-hidden />
          Creates the initial commit on <span className="font-mono text-anvil-900 dark:text-anvil-50">{access.shortBranch}</span>.
        </p>
      ) : (
        <fieldset disabled={held} className="space-y-2 border-0 p-0">
          <legend className="sr-only">Target branch</legend>
          {access.canDirect ? (
            <label className="flex cursor-pointer items-start gap-2 text-dense text-anvil-800 coarse:min-h-11 dark:text-anvil-100">
              <input
                type="radio"
                name={`${id}-target`}
                value="direct"
                checked={effectiveMode === 'direct'}
                onChange={() => {
                  setModeTouched(true)
                  setMode('direct')
                }}
                className="mt-0.5 h-4 w-4 accent-forge-700"
                data-testid="commit-target-direct"
              />
              <span>
                Commit directly to <span className="font-mono font-medium">{access.shortBranch}</span>
              </span>
            </label>
          ) : (
            <p className="text-[12px] text-anvil-600 dark:text-anvil-300" data-testid="protected-branch-note">
              <span className="font-mono">{access.shortBranch}</span> is protected. Your change will open a pull request from a new branch.
            </p>
          )}

          {access.canPropose ? (
            <div className="space-y-2">
              <label className="flex cursor-pointer items-start gap-2 text-dense text-anvil-800 coarse:min-h-11 dark:text-anvil-100">
                <input
                  type="radio"
                  name={`${id}-target`}
                  value="propose"
                  checked={effectiveMode === 'propose'}
                  onChange={() => {
                    setModeTouched(true)
                    setMode('propose')
                  }}
                  className="mt-0.5 h-4 w-4 accent-forge-700"
                  data-testid="commit-target-propose"
                />
                <span>
                  {forkParent !== null ? `Create a new branch for this commit and propose it to the original ${forkParent.name}` : 'Create a new branch for this commit and start a pull request'}
                </span>
              </label>

              {access.canDirect && access.policyRequiresReview ? (
                <p className="pl-6 text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="policy-review-hint">
                  Branch rules require review before merging.
                </p>
              ) : null}

              {effectiveMode === 'propose' ? (
                <div className="space-y-1 pl-6">
                  <label htmlFor={`${id}-branch`} className="flex items-center gap-1.5 text-[12px] font-medium text-anvil-700 dark:text-anvil-200">
                    <GitBranch className="h-3.5 w-3.5" aria-hidden />
                    New branch name
                  </label>
                  <Input
                    id={`${id}-branch`}
                    value={newBranch}
                    disabled={held}
                    onChange={(e) => {
                      setBranchTouched(true)
                      setNewBranch(e.target.value)
                    }}
                    className="max-w-sm font-mono"
                    data-testid="commit-new-branch"
                  />
                  {branchProblem !== null ? (
                    <p role="alert" className="text-[12px] text-danger-700 dark:text-danger-400" data-testid="commit-branch-error">
                      {branchProblem}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </fieldset>
      )}

      {identity.fields}

      {storageNeedsUnlock ? (
        <UnlockMore
          title="Unlock this tab to use your storage settings for this commit."
          testId="file-commit-storage-unlock"
        />
      ) : storageError !== null ? (
        <p role="alert" className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-dense text-danger-700 dark:text-danger-400">
          Could not open your storage settings ({storageError}). Fix them in{' '}
          <Link href="/settings/storage/" className="underline">
            Settings → Storage
          </Link>{' '}
          and try again.
        </p>
      ) : (
        <StorageRow
          choice={choice}
          allowed={allowPlatform}
          onAllow={setAllowTouched}
          disabled={held}
          ownerUnset={ownerStorageUnset}
          noun="commit"
          priceChip={choice?.platform.kind === 'fallback'}
        />
      )}

      {started ? (
        <ol aria-label="Commit steps" className="space-y-1 rounded-md border border-anvil-200 p-3 dark:border-anvil-800" data-testid="file-commit-steps">
          {stepList.map(({ id: stepId, label }) => (
            <StepRow
              key={stepId}
              id={stepId}
              label={label}
              state={steps[stepId] ?? 'todo'}
              detail={details[stepId]}
              question={stepId === questionStep ? storageQuestion : null}
            />
          ))}
        </ol>
      ) : null}

      {error !== null ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-dense text-danger-700 dark:text-danger-400" data-testid="file-commit-error">
          <span className="min-w-0 flex-1 break-words">{error}</span>
          {canRetry && !busy ? (
            <Button size="sm" variant="outline" onClick={() => void submit()} data-testid="file-commit-retry">
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-3 pt-1">
        <Button
          type="button"
          variant={submitVariant}
          loading={busy || waiting}
          disabled={!canSubmit}
          title={blockedReason ?? undefined}
          onClick={() => void submit()}
          data-testid="file-commit-submit"
        >
          {buttonText}
        </Button>
        {onCancel !== undefined ? (
          <Button type="button" variant="ghost" disabled={busy} onClick={onCancel} data-testid="file-commit-cancel">
            Cancel
          </Button>
        ) : null}
        <CostPreview cost={cost} />
        {blockedReason && !busy ? (
          <span className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="file-commit-disabled-reason">
            {blockedReason}
          </span>
        ) : waitingReason !== null ? (
          <span role="status" className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="file-commit-waiting">
            {waitingReason}
          </span>
        ) : roseNote !== null ? (
          <span role="status" className="text-[12px] text-anvil-700 dark:text-anvil-200" data-testid="file-commit-price-rose">
            {roseNote}
          </span>
        ) : null}
      </div>
    </section>
  )
}
