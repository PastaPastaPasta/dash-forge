'use client'

/**
 * "New release" on the releases page (`ux-dx-spec.md` §5.9), maintainers only (consensus
 * refuses anyone else's `release`, and the role is re-read before anything uploads). Assets are
 * uploaded to the publisher's own storage (the repo's browser-push policy from Settings →
 * Storage), each verified and hashed, then one `release` document names them, with its cost
 * shown before signing. Nothing goes to Platform but that one small document.
 *
 * Retries are safe: the write's intent is held by the button (it survives closing the dialog)
 * and bound to the content, so "Retry" after an unconfirmed write finishes the same signed
 * transition, and edited content always signs a new one.
 *
 * On a private repo the release is a sealed revision (`private-repos.md` §16): the files are
 * sealed in this tab before they upload, the dialog shows the 1507-byte budget of the sealed
 * fields, and offers the sealed-only draft, pre-release and unpublish switches. What the form
 * leaves alone (a switch not touched, a blank title or notes) is carried from the tag's newest
 * revision. {@link EditReleaseButton} opens it for one sealed release: an edit, a yank or an
 * unpublish is a new revision that carries every other field.
 *
 * A tag that does not exist yet is created on publish (GitHub's "Create new tag: … on publish",
 * P1-4): the form names it as new and offers the branch to tag (the default branch first), and
 * the publish writes a lightweight tag at that branch's tip before the release.
 */

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { AlertTriangle, CheckCircle2, FilePlus2, Loader2, Lock, Pencil, Plus, RotateCcw, Tag, XCircle } from 'lucide-react'
import type { RepoHome } from '@/lib/view'
import { ARCHIVED_REASON, formatBytes, isLive, plural, tipOidOf } from '@/lib/view'
import { repoKey, type ReleaseList } from '@/lib/repo'
import { isUnpublish, notesShown, replaceReleaseNotesBody } from '@/lib/repo/releases'
import { BRANCH_PREFIX, TAG_PREFIX, shortRef } from '@/lib/repo/ref-admin'
import { sourceBranches } from '@/components/repo/branch-admin'
import { Author } from '@/components/author'
import { Time } from '@/components/repo/byline'
import { privateComposeBlock } from '@/components/repo/private-compose'
import {
  SEALED_RELEASE_BUDGET,
  carriedFields,
  newestRevision,
  sealedReleasePreview,
  type SealedReleaseWarning,
} from '@/lib/repo/sealed-release'
import {
  NO_STORAGE_GAP,
  ReleaseWriteError,
  type ReleaseStorageGap,
  type ResolvedRelease,
  assetFilesProblem,
  assetPlanProblem,
  carriedAssets,
  newestReleaseRevision,
  plannedAsset,
  publishRelease,
  releaseStorageGap,
  releaseTextProblem,
  tagProblem,
} from '@/lib/repo/new-release'
import { externalTargets, policyForRepo } from '@/lib/storage'
import { UnconfirmedWriteError, previewCreate, previewCredits, sumPreviews } from '@/lib/sdk'
import { spendAction } from '@/lib/spend-toast'
import { fieldEstimate, isLongBody, longBodyCredits } from '@/lib/repo/long-body'
import { LONG_BODY_MAX_BYTES, parseLongBody, utf8Bytes } from '@/lib/rules/long-body'
import { useSealedManifest } from '@/components/repo/sealed-release-assets'
import { LongComposeNote, useLongText, type LongCompose } from '@/components/repo/long-body'
import { invalidateSessionCache } from '@/lib/view/session-cache'
import { useAuth } from '@/contexts/auth-context'
import { useSdk } from '@/hooks/use-sdk'
import { useIntent } from '@/hooks/use-intent'
import { useStorageConfig } from '@/hooks/use-storage-config'
import { useGrantedStorage } from '@/hooks/use-repo-share'
import { repoHref, useRepoAddress } from '@/hooks/use-query-param'
import { useViewerRole } from '@/hooks/use-repo-chrome'
import { useWriteGuard } from '@/hooks/use-write-guard'
import { Button } from '@/components/ui/button'
import { UnlockMore } from '@/components/auth/unlock-more'
import { Dialog } from '@/components/ui/dialog'
import { useConfirmAction } from '@/components/ui/confirm-action'
import { Field, Input, Textarea } from '@/components/ui/input'
import { CostPreview } from '@/components/ui/cost-preview'
import { cn } from '@/lib/utils'

/** `reused`: a private repo's re-run names the file an earlier attempt sealed and stored (§16.5). */
type AssetState = { readonly state: 'waiting' | 'uploading' | 'failed' | 'reused' } | { readonly state: 'done'; readonly copies: number; readonly of: number }

function AssetStateIcon({ state }: { state: AssetState | undefined }): JSX.Element | null {
  switch (state?.state) {
    case 'uploading':
      return <Loader2 className="h-3.5 w-3.5 animate-spin text-anvil-500 dark:text-anvil-400" aria-hidden />
    case 'done':
      return state.copies < state.of ? (
        <AlertTriangle className="h-3.5 w-3.5 text-caution-700 dark:text-caution-400" aria-hidden />
      ) : (
        <CheckCircle2 className="h-3.5 w-3.5 text-verify-700 dark:text-verify-400" aria-hidden />
      )
    case 'reused':
      return <CheckCircle2 className="h-3.5 w-3.5 text-verify-700 dark:text-verify-400" aria-hidden />
    case 'failed':
      return <XCircle className="h-3.5 w-3.5 text-danger-700 dark:text-danger-400" aria-hidden />
    default:
      return null
  }
}

/** The link that fixes a {@link ReleaseStorageGap}, in words. */
function gapLinkLabel(gap: ReleaseStorageGap): string {
  if (gap.reason === 'no-profiles') return 'Set up storage'
  return gap.fix === 'repo' ? "Open this repo's storage settings" : 'Choose your default storage'
}

function stateText(s: AssetState | undefined): string {
  if (s === undefined) return ''
  if (s.state === 'done') return s.copies < s.of ? `stored, verified (${s.copies} of ${s.of} copies)` : `stored, verified (${plural(s.copies, 'copy', 'copies')})`
  if (s.state === 'reused') return 'stored by an earlier attempt'
  return s.state
}

/** Why this viewer cannot publish here now (archived, or a private repo's key it can't write under), or null. */
function publishBlock(home: RepoHome): string | null {
  // A private repo's release is sealed under the current key: only a member holding it writes one.
  return home.config?.archived === true ? ARCHIVED_REASON : privateComposeBlock(home)
}

export function NewReleaseButton({ home, releases, onPublished }: { home: RepoHome; releases: ReleaseList | null; onPublished: () => void }): JSX.Element | null {
  const { role, known } = useViewerRole(home.repo)
  const [open, setOpen] = useState(false)
  // Held here, not in the dialog: closing it must not lose a write's intent.
  const draft = useIntent()
  // A settled marker (no visible output): tests can tell "no button" from "not decided yet".
  if (role !== 'maintainer') return known ? <span hidden data-testid="new-release-role" data-role={role ?? 'none'} /> : null
  const blocked = publishBlock(home)
  return (
    <>
      <Button variant="primary" size="sm" onClick={() => setOpen(true)} disabled={blocked !== null} title={blocked ?? undefined} data-testid="new-release">
        <Plus className="h-3.5 w-3.5" aria-hidden /> New release
      </Button>
      {open ? (
        <NewReleaseDialog
          home={home}
          releases={releases}
          draft={draft.intent}
          onClose={() => setOpen(false)}
          onPublished={() => {
            draft.renew()
            onPublished()
          }}
        />
      ) : null}
    </>
  )
}

/**
 * A maintainer's "Edit" on one sealed release (§16.3), for an edit, a yank, an unpublish or a
 * draft or pre-release change: a new revision carrying every field it does not change. The
 * button only asks the page to open {@link useReleaseEditor}'s dialog, which lives outside the
 * release cards: the revision it writes remounts or removes the card, and the dialog's result
 * and warnings must outlive that.
 */
export function EditReleaseButton({ home, tag, onEdit, restore = false }: { home: RepoHome; tag: string; onEdit: (tag: string) => void; restore?: boolean }): JSX.Element | null {
  const { role } = useViewerRole(home.repo)
  if (role !== 'maintainer') return null
  const blocked = publishBlock(home)
  // An unpublished tag's editor publishes it again: "Restore" (QW-078).
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => onEdit(tag)}
      disabled={blocked !== null}
      title={blocked ?? (restore ? `Publish ${tag} again` : `Edit, yank or unpublish ${tag}`)}
      aria-label={`${restore ? 'Restore' : 'Edit'} release ${tag}`}
      data-testid={restore ? 'restore-release' : 'edit-release'}
    >
      {restore ? <RotateCcw className="h-3.5 w-3.5" aria-hidden /> : <Pencil className="h-3.5 w-3.5" aria-hidden />} {restore ? 'Restore' : 'Edit'}
    </Button>
  )
}

/**
 * The page-level state of the sealed-release editor: which tag's dialog is open (`edit` opens
 * one), and the dialog itself (`dialog`), rendered by the page outside every keyed card so it
 * stays open, with its warnings, until it is closed. The write's intent is held here too, so
 * closing the dialog does not lose it.
 */
export function useReleaseEditor(
  home: RepoHome,
  releases: ReleaseList | null,
  onPublished: () => void,
): { readonly edit: (tag: string) => void; readonly dialog: JSX.Element | null } {
  const [editing, setEditing] = useState<string | null>(null)
  const draft = useIntent()
  const dialog =
    editing === null ? null : (
      <NewReleaseDialog
        key={editing}
        home={home}
        releases={releases}
        draft={draft.intent}
        fixedTag={editing}
        onClose={() => setEditing(null)}
        onPublished={() => {
          draft.renew()
          onPublished()
        }}
      />
    )
  return { edit: setEditing, dialog }
}

/** A sealed-only switch: `null` until touched, when the tag's newest revision's value is carried. */
type Carried = boolean | null

function NewReleaseDialog({
  home,
  releases,
  draft,
  fixedTag,
  onClose,
  onPublished,
}: {
  home: RepoHome
  releases: ReleaseList | null
  draft: string
  /** The tag of the release being edited (the field is then fixed). */
  fixedTag?: string
  onClose: () => void
  onPublished: () => void
}): JSX.Element {
  const repo = home.repo
  const sealedRepo = repo.visibility === 'private'
  const addr = useRepoAddress()
  const { sdk, network } = useSdk()
  const { signer } = useAuth()
  const guard = useWriteGuard()
  const [confirm, confirmDialog] = useConfirmAction()
  const { config: ownConfig, needsUnlock: storageNeedsUnlock } = useStorageConfig()
  // A maintainer's assets here also reach the storage the owner shared with them (this repo only).
  const config = useGrantedStorage(repo, ownConfig)
  const [tag, setTag] = useState(fixedTag ?? '')
  // The branch a new tag is made on (GitHub's release "Target"): the default branch until picked.
  const [tagTarget, setTagTarget] = useState(`${BRANCH_PREFIX}${home.defaultBranch}`)
  const [titleDraft, setTitle] = useState<string | null>(null)
  const [notesDraft, setNotes] = useState<string | null>(null)
  // Carried from the tag's newest revision until touched (a new tag starts unticked).
  const [yankedPick, setYanked] = useState<Carried>(null)
  const [draftChoice, setDraftFlag] = useState<Carried>(null)
  const [prereleaseChoice, setPrerelease] = useState<Carried>(null)
  const [unpublish, setUnpublish] = useState(false)
  const [warnings, setWarnings] = useState<readonly SealedReleaseWarning[]>([])
  const [files, setFiles] = useState<File[]>([])
  const [progress, setProgress] = useState<Record<string, AssetState>>({})
  const [phase, setPhase] = useState<'edit' | 'publishing' | 'unconfirmed' | 'done'>('edit')
  // What the finished write did (the form's own reading of the tag flips once the list reloads).
  const [done, setDone] = useState<'published' | 'unpublished' | null>(null)
  const [touched, setTouched] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState<string | null>(null)
  // After an unconfirmed release write: the release it named. Retry writes exactly it.
  const [pendingAssets, setPendingAssets] = useState<ResolvedRelease | null>(null)

  const policy = config && repo ? policyForRepo(config, repo.repoId) : null
  const profiles = useMemo(() => config?.profiles ?? [], [config])
  const targets = externalTargets(policy, profiles)
  // Why assets have nowhere to go, and the page that fixes it (L-10).
  const gap = config && repo ? releaseStorageGap(config, repo.repoId) : null
  const shownGap = gap ?? NO_STORAGE_GAP
  const fixHref = shownGap.fix === 'repo' ? `${repoHref('/repo/settings', addr)}#storage` : shownGap.reason === 'no-profiles' ? '/settings/storage/' : '/settings/storage/#policy-title'
  const trimmedTag = tag.trim()
  // Whether the tag exists now: a release names a tag, and one that does not exist is created on
  // publish at the chosen branch (an edit's tag is fixed: never created from here).
  const tagRef = home.tags.find((t) => t.refName === `${TAG_PREFIX}${trimmedTag}` && isLive(t)) ?? null
  const tagExists = tagRef !== null
  // What a public release records as its target: the tag's tip as this page read it (none while
  // two pushes race on it).
  const tagTip = tagRef?.state.state === 'resolved' ? tagRef.state.oid : null
  // A new revision of an existing tag supersedes it (newest per tag wins): what the form leaves
  // blank is kept, so a yank or a notes edit never drops the files (D-504). An unpublished tag's
  // newest revision also carries every field forward: publishing again restores it.
  const existing = (releases && (sealedRepo ? newestRevision(releases, trimmedTag) : newestReleaseRevision(releases, trimmedTag))) ?? null
  const sealedExisting = existing?.sealed?.fields
  const tagTargets = useMemo(() => sourceBranches(home), [home])
  // A tag with a release already (its tag deleted since) is a new revision, never a new tag: the
  // release names the commit it was published for.
  const newTag = fixedTag === undefined && trimmedTag !== '' && tagProblem(trimmedTag) === null && !tagExists && existing === null
  const targetRef = tagTargets.find((b) => b.refName === tagTarget) ?? tagTargets[0] ?? null
  const targetOid = targetRef === null ? null : tipOidOf(targetRef)
  const liveTag = existing !== null && !isUnpublish(existing)
  // Only a live tag can be unpublished: the switch left on for another tag says nothing.
  const unpublishing = unpublish && liveTag
  const publicUnpublishing = !sealedRepo && unpublishing
  const restoring = fixedTag !== undefined && existing !== null && !liveTag
  // An unpublish sends no files: the ones picked before do not count for it.
  const newFiles = unpublishing ? [] : files
  const kept = useMemo(() => carriedAssets(existing, files), [existing, files])
  const editing = fixedTag !== undefined
  const storedNotes = existing?.notes ?? ''
  const continued = editing && sealedExisting?.notesContinue === true
  const manifest = useSealedManifest(repo, sealedExisting, continued)
  const noteField = continued ? manifest.data?.manifest.notes : storedNotes
  const long = editing && noteField !== undefined && parseLongBody(noteField).kind !== 'plain'
  const longText = useLongText(repo, noteField ?? '', long)
  const incomplete = noteField === undefined || (long && (!longText.read || Boolean(longText.read.long?.incomplete)))
  const fullNotes = long ? longText.read?.text : noteField
  const originalBody = fullNotes === undefined ? existing?.notesBody ?? '' : sealedRepo ? fullNotes : notesShown(fullNotes).body
  const title = titleDraft ?? (editing ? existing?.name ?? '' : '')
  const notes = notesDraft ?? (editing ? originalBody : '')
  const changedTitle = editing && titleDraft !== null && title !== existing?.name
  const changedNotes = editing && notesDraft !== null && notes !== originalBody
  const nameInput = changedTitle ? title.trim() || null : editing ? '' : title.trim()
  const notesInput = changedNotes
    ? (sealedRepo ? notes.trimEnd() : replaceReleaseNotesBody(fullNotes ?? storedNotes, notes.trimEnd())) || null
    : editing ? '' : notes.trimEnd()
  const finalName = nameInput === null ? '' : nameInput || existing?.name || ''
  const finalNotes = notesInput === null ? '' : notesInput || storedNotes
  // New public notes longer than the field: stored whole (forge-v2.md §6.3; releases are a
  // maintainer's, and maintainers may). A private release's notes keep the field's 5,120 bytes here.
  const longNotes = !sealedRepo && Boolean(notesInput) && isLongBody(repo, 'release', finalNotes)
  const longNotesCompose: LongCompose = {
    long: longNotes,
    problem: longNotes && utf8Bytes(finalNotes) > LONG_BODY_MAX_BYTES ? `The notes hold at most ${LONG_BODY_MAX_BYTES} bytes.` : null,
    credits: longNotes && repo ? longBodyCredits(repo, utf8Bytes(finalNotes)) : 0,
  }
  // No switch shows on a first release, so no earlier tick (made for another tag) carries into it.
  const yankedChoice = existing === null ? null : yankedPick
  const yanked = yankedChoice ?? existing?.yanked ?? false
  const draftFlag = draftChoice ?? sealedExisting?.draft === true
  const prerelease = prereleaseChoice ?? sealedExisting?.prerelease === true
  // The sealed revision as the writer will build it: its budget (§16.2), whether it stores a new
  // asset list, and what that costs.
  const sealedPlan = useMemo(() => {
    if (!sealedRepo) return null
    const base = carriedFields(
      {
        tagName: trimmedTag,
        name: nameInput,
        yanked: yankedChoice ?? undefined,
        draft: draftChoice ?? undefined,
        prerelease: prereleaseChoice ?? undefined,
        unpublished: unpublishing,
      },
      sealedExisting,
    )
    return sealedReleasePreview(base, notesInput, newFiles.length)
  }, [sealedRepo, trimmedTag, nameInput, notesInput, yankedChoice, draftChoice, prereleaseChoice, unpublishing, sealedExisting, newFiles.length])
  const problem = publicUnpublishing
    ? tagProblem(trimmedTag)
    : tagProblem(trimmedTag) ??
      (newTag && targetOid === null ? `${trimmedTag} does not exist yet, and this repo has no branch to tag: push one first.` : null) ??
      releaseTextProblem({ name: finalName, notes: longNotes ? '' : finalNotes }) ??
      longNotesCompose.problem ??
      assetFilesProblem(newFiles, sealedRepo ? [] : kept) ??
      // A sealed revision whose notes continue stores an asset list even with no file.
      ((newFiles.length > 0 || sealedPlan?.storesList === true) && gap !== null ? gap.message : null) ??
      (sealedRepo ? null : assetPlanProblem(files, policy, profiles, kept))
  // The release document as it will be written, with placeholder hashes: sizes the cost.
  const publicCost = useMemo(() => {
    if (publicUnpublishing) {
      return previewCreate('release', {
        tagName: trimmedTag,
        name: existing?.name ?? '',
        notes: existing?.notes ?? '',
        yanked: existing?.yanked ?? false,
        assets: JSON.stringify(carriedAssets(existing, [])),
      })
    }
    return previewCreate('release', {
      tagName: trimmedTag,
      name: finalName,
      notes: longNotes && repo ? fieldEstimate(repo, 'release', finalNotes) : finalNotes,
      yanked,
      assets: JSON.stringify([...kept, ...files.map((f) => plannedAsset(f.name, f.size, policy, profiles))]),
    })
  }, [publicUnpublishing, trimmedTag, existing, finalName, finalNotes, yanked, kept, files, policy, profiles, longNotes, repo])
  const releaseCost = sealedPlan?.cost ?? (!publicUnpublishing && longNotes ? sumPreviews([publicCost, previewCredits(longNotesCompose.credits)]) : publicCost)
  // A new tag is one more write: a ref update of a new name.
  const cost = useMemo(() => (newTag ? sumPreviews([releaseCost, previewCreate('refUpdate', {}, { repo: false })]) : releaseCost), [newTag, releaseCost])
  const locked = phase !== 'edit'

  const publish = async (): Promise<void> => {
    setTouched(true)
    if (phase === 'publishing' || phase === 'done') return
    if (!sdk || !signer || !repo || problem !== null || !guard.check(cost)) return
    setPhase('publishing')
    setError(null)
    setWarnings([])
    setStatus('Checking you are a maintainer…')
    if (pendingAssets === null) setProgress(Object.fromEntries(newFiles.map((f) => [f.name, { state: 'waiting' } as AssetState])))
    let stored = 0
    let current: string | null = null
    try {
      const publish = (auth: typeof signer): ReturnType<typeof publishRelease> => publishRelease(
        sdk,
        auth,
        repo,
        {
          tagName: trimmedTag,
          name: nameInput,
          notes: notesInput,
          files: newFiles,
          draft,
          // Public releases state `yanked` explicitly so the write always matches the checkbox;
          // sealed revisions carry it when untouched (`undefined`).
          yanked: sealedRepo ? (yankedChoice ?? undefined) : yanked,
          sealed: sealedRepo ? { draft: draftChoice ?? undefined, prerelease: prereleaseChoice ?? undefined, unpublished: unpublishing } : undefined,
          ...(publicUnpublishing ? { unpublish: true } : {}),
          stored: pendingAssets ?? undefined,
          ...(newTag && targetOid !== null ? { createTag: { target: targetOid } } : {}),
          ...(tagTip !== null && !sealedRepo && !publicUnpublishing ? { tagTip } : {}),
        },
        { policy, profiles },
        (e) => {
          if (e.step === 'upload' && e.event.phase === 'start') {
            current = e.asset
            setProgress((p) => ({ ...p, [e.asset]: { state: 'uploading' } }))
            setStatus(`Uploading ${e.asset}…`)
          }
          if (e.step === 'uploaded') {
            stored += 1
            setProgress((p) => ({ ...p, [e.asset]: { state: 'done', copies: e.copies, of: e.copies + e.failures.length } }))
            setStatus(`${e.asset} stored and verified.`)
          }
          if (e.step === 'resealing') {
            // Everything is sealed again under the new key: the files upload again.
            stored = 0
            setProgress(Object.fromEntries(newFiles.map((f) => [f.name, { state: 'waiting' } as AssetState])))
            setStatus('This repo’s key changed during the upload: sealing and uploading again…')
          }
          if (e.step === 'reused') {
            setProgress(Object.fromEntries(newFiles.map((f) => [f.name, { state: 'reused' } as AssetState])))
            setStatus(newFiles.length > 0 ? 'An earlier attempt already stored these files and their asset list: nothing is uploaded again.' : 'An earlier attempt already stored the asset list: nothing is uploaded again.')
          }
          if (e.step === 'tag') setStatus(`Creating the tag ${trimmedTag}…`)
          if (e.step === 'release') setStatus(publicUnpublishing ? 'Unpublishing the release…' : sealedRepo ? 'Sealing and writing the release…' : 'Writing the release…')
        },
      )
      // A new tag and its release are one action, one toast (a ref update alone reads "Branch updated").
      const published = newTag
        ? await spendAction({ running: `Publishing ${trimmedTag}…`, done: `Tag and release ${trimmedTag} saved`, failed: `Tag ${trimmedTag} created; the release stopped` }, (tag) => publish(tag(signer)))
        : await publish(signer)
      invalidateSessionCache(`releases:${network}:${repoKey(repo)}`)
      setPendingAssets(null)
      setPhase('done')
      setWarnings(published.warnings ?? [])
      setStatus(unpublishing ? 'Release unpublished.' : restoring ? 'Release restored.' : 'Release published.')
      setDone(unpublishing ? 'unpublished' : 'published')
      onPublished()
    } catch (e) {
      // The file whose upload threw (a single target failing is not the file failing).
      const failedFile = current
      if (!(e instanceof ReleaseWriteError) && failedFile !== null) setProgress((p) => (p[failedFile]?.state === 'done' ? p : { ...p, [failedFile]: { state: 'failed' } }))
      const inner = e instanceof ReleaseWriteError ? e.cause : e
      const message = guard.failed(inner)
      // A sealed file gets a fresh file key every time it is sealed, so only a stored asset list
      // brings files back: after the release write failed, publishing the same files and notes
      // again names that list (§16.5); an upload that stopped before the list seals them afresh.
      const againListed = sealedRepo ? 'publishing the same files and notes again reuses them and their asset list, unless the key changes first' : 'publishing again reuses them'
      const againUnlisted = sealedRepo ? 'publishing again seals and uploads them afresh' : 'publishing again reuses them'
      const context =
        e instanceof ReleaseWriteError && e.assetsStored > 0
          ? ` The ${e.assetsStored === 1 ? 'asset was' : `${e.assetsStored} assets were`} uploaded and verified${sealedRepo ? '' : ' (content-addressed)'}: ${
              sealedRepo && inner instanceof UnconfirmedWriteError ? 'retrying reuses them' : againListed
            }.`
          : stored > 0
            ? ` ${plural(stored, 'asset')} ${stored === 1 ? 'was' : 'were'} stored before this; ${againUnlisted}.`
            : ''
      if (inner instanceof UnconfirmedWriteError && e instanceof ReleaseWriteError) {
        // The write may still land: keep the content AND its stored assets fixed, so a retry
        // uploads nothing and finishes the same signed write.
        setPendingAssets(e.resolved)
        setPhase('unconfirmed')
        setError(`${message}${context} Retry finishes the same write; nothing is signed twice.`)
      } else {
        // Returning to the unlocked form discards any earlier unconfirmed payload so later edits
        // are always built afresh from the form.
        setPendingAssets(null)
        setPhase('edit')
        setError(`${message}${context}`)
      }
      setStatus('Publishing stopped.')
    }
  }

  const busy = phase === 'publishing'
  const close = (): void => {
    if (busy) return
    if (phase === 'unconfirmed') {
      const closing = sealedRepo
        ? 'The release write may still land. Publishing again after closing, even with the same content, seals and signs a new revision (its files and asset list are encrypted afresh); retry here to finish this one.'
        : 'The release write may still land. Reopening with other content signs a new release; retry here to finish this one.'
      void confirm({
        title: 'Close while release is unconfirmed?',
        body: closing,
        confirmLabel: 'Close anyway',
      }).then((ok) => {
        if (ok) onClose()
      })
      return
    }
    onClose()
  }
  const shownProblem = touched || trimmedTag !== '' ? problem : null
  const disabledReason = guard.disabledReason ?? (shownProblem ?? (problem !== null ? 'fill in the tag' : null))

  return (
    <>
    <Dialog
      open
      onClose={close}
      title={fixedTag !== undefined ? (restoring ? `Restore release ${fixedTag}` : `Edit release ${fixedTag}`) : 'Publish a release'}
      description={
        sealedRepo
          ? 'Files are encrypted to this repo’s members in this tab, then uploaded to your storage.'
          : 'Files go to your own storage. The release itself is stored on Platform.'
      }
      className="max-w-lg"
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={busy}>
            {phase === 'done' ? 'Close' : 'Cancel'}
          </Button>
          {phase !== 'done' ? (
            <Button
              variant="primary"
              onClick={publish}
              loading={busy}
              disabled={problem !== null || guard.disabledReason !== null}
              title={disabledReason ?? undefined}
              aria-describedby="release-problem"
            >
              {phase === 'unconfirmed' ? 'Retry (finish the same write)' : unpublishing ? 'Sign & unpublish' : restoring ? 'Sign & restore' : 'Sign & publish'}
            </Button>
          ) : null}
        </>
      }
    >
      <div className="space-y-3">
        {/* QW-076: once written, the dialog is the result (status, warnings, where to go), not the
            form again: re-read against the new list, it would offer a "new revision" of the tag. */}
        {done !== null ? (
          <p className="text-dense text-anvil-700 dark:text-anvil-200" data-testid="release-done">
            {done === 'published' ? (
              <Link href={repoHref('/repo/release', addr, { tag: trimmedTag })} className="font-medium text-forge-700 underline underline-offset-2 dark:text-forge-400" data-testid="release-done-view">
                View release {trimmedTag}
              </Link>
            ) : (
              <>{trimmedTag} is off the list. Maintainers can restore it from Releases (Unpublished) by publishing the tag again.</>
            )}
          </p>
        ) : (
          <>
        <Field
          label="Tag"
          htmlFor="release-tag"
          hint={fixedTag !== undefined ? undefined : 'An existing tag, or a new one (e.g. v1.2.0) created on a branch you pick.'}
        >
          <Input
            id="release-tag"
            value={tag}
            onChange={(e) => setTag(e.target.value)}
            onBlur={() => setTouched(true)}
            className="font-mono"
            placeholder="v1.0.0"
            disabled={locked || fixedTag !== undefined}
            autoFocus={fixedTag === undefined}
            list={fixedTag === undefined ? 'release-tag-options' : undefined}
            autoComplete="off"
            spellCheck={false}
          />
          {fixedTag === undefined ? (
            <datalist id="release-tag-options">
              {home.tags.filter(isLive).map((t) => (
                <option key={t.refName} value={shortRef(t.refName)} />
              ))}
            </datalist>
          ) : null}
        </Field>
        {newTag && targetRef !== null ? (
          <div className="rounded-md border border-anvil-200 px-3 py-2 text-dense dark:border-anvil-800" data-testid="release-new-tag">
            <p className="flex items-start gap-1.5 text-anvil-700 dark:text-anvil-200">
              <Tag className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>
                New tag <span className="font-mono">{trimmedTag}</span>, created when you publish.
              </span>
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <label htmlFor="release-tag-target" className="text-[12px] font-medium text-anvil-600 dark:text-anvil-300">
                On branch
              </label>
              <select
                id="release-tag-target"
                value={targetRef.refName}
                onChange={(e) => setTagTarget(e.target.value)}
                disabled={locked}
                className="min-w-0 max-w-full rounded-md border border-anvil-300 bg-white px-2 py-1 font-mono text-dense dark:border-anvil-700 dark:bg-anvil-950 coarse:h-11"
                data-testid="release-tag-target"
              >
                {tagTargets.map((b) => (
                  <option key={b.refName} value={b.refName}>
                    {shortRef(b.refName)}
                  </option>
                ))}
              </select>
              {targetOid !== null ? <span className="font-mono text-[12px] text-anvil-500 dark:text-anvil-400">at {targetOid.slice(0, 7)}</span> : null}
            </div>
          </div>
        ) : null}
        {existing && sealedRepo ? (
          <p role="note" className="flex items-start gap-1.5 text-[12px] text-caution-700 dark:text-caution-400" data-testid="release-sealed-carry">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>
              {trimmedTag} {liveTag ? 'already has a release' : 'was unpublished'}
              {existing.name ? ` (“${existing.name}”)` : ''}. This is a new revision: it keeps the current assets (a new file of the same name replaces one) and the
              title, notes and switches you leave alone. {liveTag ? 'The old one is listed as previous.' : 'Publishing it again restores the release.'}
            </span>
          </p>
        ) : existing ? (
          <p role="note" className="flex items-start gap-1.5 text-[12px] text-caution-700 dark:text-caution-400" data-testid="release-public-carry">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>
              {publicUnpublishing ? (
                <>
                  Unpublishing takes {trimmedTag} off the Releases list and keeps its current title, notes, yank status and{' '}
                  {plural(carriedAssets(existing, []).length, 'asset')} verbatim so restoring it brings everything back.
                </>
              ) : liveTag ? (
                <>
                  {trimmedTag} already has a release{existing.name ? ` (“${existing.name}”)` : ''}. This one replaces it as the current release and keeps its{' '}
                  {plural(kept.length, 'asset')}
                  {existing.assets.length > kept.length ? ` (a new file of the same name replaces ${existing.assets.length - kept.length})` : ''}{editing ? '.' : ', and its title and notes where you leave them blank.'} The old one is listed as previous.
                  {existing.yanked && !yanked ? ' It is yanked now: publishing without "Yanked" ticked un-yanks it.' : ''}
                </>
              ) : (
                <>
                  {trimmedTag} was unpublished{existing.name ? ` (“${existing.name}”)` : ''}. Publishing it again restores the release and keeps its{' '}
                  {plural(kept.length, 'asset')}
                  {existing.assets.length > kept.length ? ` (a new file of the same name replaces ${existing.assets.length - kept.length})` : ''}{editing ? '.' : ', and its title and notes where you leave them blank.'}
                  {existing.yanked && !yanked ? ' It was yanked: publishing without "Yanked" ticked un-yanks it.' : ''}
                </>
              )}
            </span>
          </p>
        ) : null}
        {publicUnpublishing ? null : (
          <>
        <Field label="Title (optional)" htmlFor="release-title">
          <Input id="release-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={editing ? undefined : existing?.name || undefined} disabled={locked} />
        </Field>
        <Field label="Notes (optional)" htmlFor="release-notes" hint={incomplete ? "You can edit the notes once the full text is available." : "Markdown supported."}>
          <Textarea
            id="release-notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder={editing ? undefined : existing?.notesBody || undefined}
            disabled={locked || incomplete}
            {...(sealedPlan ? { 'aria-describedby': 'sealed-release-budget' } : {})}
          />
        </Field>
        {sealedPlan ? (
          <SealedBudget used={sealedPlan.used} limit={sealedPlan.limit} notesContinue={sealedPlan.notesContinue} storageMaybe={sealedPlan.storesList === 'maybe' && gap !== null} />
        ) : null}
        <LongComposeNote compose={longNotesCompose} text={finalNotes} />
        {/* Yanking withdraws a release that is out: nothing to withdraw on a first publish. */}
        {existing !== null ? (
        <label className="flex items-start gap-2 text-dense text-anvil-700 dark:text-anvil-200">
          <input type="checkbox" checked={yanked} onChange={(e) => setYanked(e.target.checked)} disabled={locked} className="mt-0.5" data-testid="release-yanked" />
          <span>
            Yanked: withdraw it (shown with a warning; its assets stay listed and downloadable).
          </span>
        </label>
        ) : null}
          </>
        )}
        {sealedRepo ? (
          <fieldset className="space-y-2" aria-label="Encrypted release switches">
            <label className="flex items-start gap-2 text-dense text-anvil-700 dark:text-anvil-200">
              <input type="checkbox" checked={draftFlag} onChange={(e) => setDraftFlag(e.target.checked)} disabled={locked} className="mt-0.5" data-testid="release-draft-switch" />
              <span>Draft: marked as a draft, never the latest release and not counted. Every member still sees it: a label, not access control.</span>
            </label>
            <label className="flex items-start gap-2 text-dense text-anvil-700 dark:text-anvil-200">
              <input type="checkbox" checked={prerelease} onChange={(e) => setPrerelease(e.target.checked)} disabled={locked} className="mt-0.5" data-testid="release-prerelease-switch" />
              <span>Pre-release: never the latest release (a tag like v2.0.0-rc.1 is one anyway).</span>
            </label>
          </fieldset>
        ) : null}
        {liveTag ? (
          <label className="flex items-start gap-2 text-dense text-anvil-700 dark:text-anvil-200">
            <input type="checkbox" checked={unpublish} onChange={(e) => setUnpublish(e.target.checked)} disabled={locked} className="mt-0.5" data-testid="release-unpublish" />
            <span>Unpublish: take the release down. Every field is kept (the yank too), so publishing the tag again restores it.</span>
          </label>
        ) : null}
        {unpublishing ? null : (
        <div className="space-y-1.5">
          <label htmlFor="release-assets" className="flex items-center gap-1.5 text-dense font-medium text-anvil-700 dark:text-anvil-200">
            <FilePlus2 className="h-3.5 w-3.5" aria-hidden /> Assets (optional)
          </label>
          <input
            id="release-assets"
            type="file"
            multiple
            disabled={locked}
            aria-describedby="release-assets-hint"
            onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
            className="block w-full text-dense text-anvil-700 file:mr-3 file:rounded-md file:border file:border-anvil-300 file:bg-transparent file:px-3 file:py-1.5 file:text-dense dark:text-anvil-200 dark:file:border-anvil-700"
          />
          {/* Storage is needed only for files (or a sealed revision's asset list): unlocking waits until then. */}
          {storageNeedsUnlock && (files.length > 0 || (sealedPlan !== null && sealedPlan.storesList !== false)) ? <UnlockMore title="Unlock to upload these files with your storage settings" testId="release-storage-unlock" /> : null}
          <p id="release-assets-hint" className="text-[12px] text-anvil-500 dark:text-anvil-400">
            {storageNeedsUnlock ? null : targets.length > 0 && sealedRepo ? (
              <>Encrypted in this tab, then uploaded to {targets.join(', ')} under the encrypted copy&apos;s hash and verified before the release is written. Up to 256 MiB per file.</>
            ) : targets.length > 0 ? (
              <>Uploaded to {targets.join(', ')} and verified before the release is written. Up to 256 MiB per file.</>
            ) : (
              <span data-testid="release-storage-gap" data-reason={shownGap.reason}>
                {shownGap.message}{' '}
                <Link href={fixHref} className="text-forge-700 underline dark:text-forge-400">
                  {gapLinkLabel(shownGap)}
                </Link>
              </span>
            )}
          </p>
          {files.length > 0 ? (
            <ul className="divide-y divide-anvil-100 rounded-md border border-anvil-200 text-dense dark:divide-anvil-850 dark:border-anvil-800" aria-label="Assets to publish">
              {files.map((f) => {
                const s = progress[f.name]
                return (
                  <li key={f.name} className="flex items-center gap-2 px-3 py-1.5" data-testid={`asset-${f.name}`} data-state={s?.state ?? 'waiting'}>
                    <AssetStateIcon state={s} />
                    <span className="min-w-0 flex-1 truncate font-mono">{f.name}</span>
                    <span className="text-[12px] text-anvil-500 dark:text-anvil-400">{formatBytes(f.size)}</span>
                    {s ? <span className={cn('text-[12px]', s.state === 'failed' ? 'text-danger-700 dark:text-danger-400' : 'text-anvil-500 dark:text-anvil-400')}>{stateText(s)}</span> : null}
                  </li>
                )
              })}
            </ul>
          ) : null}
        </div>
        )}
        <CostPreview cost={cost} />
          </>
        )}
        {warnings.map((w) => (
          <WrittenWarning key={w.message} warning={w} />
        ))}
        <p id="release-problem" className="text-[12px] text-caution-700 dark:text-caution-400">
          {shownProblem ?? ''}
        </p>
        <p role="status" aria-live="polite" className={cn('text-dense', phase === 'done' ? 'text-verify-700 dark:text-verify-400' : 'sr-only')}>
          {status}
        </p>
        {error ? (
          <div role="alert" className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-dense text-danger-700 break-words dark:text-danger-400">
            {error}
          </div>
        ) : null}
      </div>
    </Dialog>
    {confirmDialog}
    </>
  )
}

/**
 * The composer line §16.2 asks for on a private repo, as the issue composer's `SealedLimit`: how
 * much of the sealed budget the revision's tag, name, notes preview, flags and provenance use.
 */
function SealedBudget({
  used,
  limit,
  notesContinue,
  storageMaybe,
}: {
  used: number
  limit: number
  notesContinue: boolean
  /** The revision may store a new asset list, and no storage of the user's own is chosen. */
  storageMaybe: boolean
}): JSX.Element {
  return (
    <div
      id="sealed-release-budget"
      className={cn('text-[11px]', used > limit ? 'text-danger-700 dark:text-danger-400' : 'text-anvil-500 dark:text-anvil-400')}
      data-testid="sealed-release-budget"
    >
      <p className="flex items-start gap-1">
        <Lock className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
        <span>
          Encrypted to this repo&apos;s members: {SEALED_RELEASE_BUDGET}. This one uses {used} / {limit} bytes.
        </span>
      </p>
      {notesContinue ? <p className="mt-0.5 pl-4">The notes are longer: their start is kept here and the full notes continue in the encrypted asset list.</p> : null}
      {storageMaybe ? (
        <p className="mt-0.5 pl-4 text-caution-700 dark:text-caution-400">
          This may need storage of your own: if the release&apos;s encrypted asset list also holds files, it is stored again without the old notes.
        </p>
      ) : null}
    </div>
  )
}

/**
 * What the sealed writer said once the revision was written (§16.3, §16.5): with the other
 * maintainer's revision when this one is not the tag's newest.
 */
function WrittenWarning({ warning }: { warning: SealedReleaseWarning }): JSX.Element {
  const newer = warning.newer
  return (
    <div role="alert" className="rounded-md border border-caution/30 bg-caution/5 px-3 py-2 text-dense text-caution-700 break-words dark:text-caution-400" data-testid="release-written-warning">
      <p className="flex items-start gap-1.5">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>{warning.message}</span>
      </p>
      {newer ? (
        <p className="mt-1 flex flex-wrap items-center gap-1 pl-5 text-[12px]">
          The newest: {newer.name || newer.tagName} by <Author identityId={newer.publisher} /> · <Time ms={newer.createdAt} />
        </p>
      ) : null}
    </div>
  )
}
