'use client'

/**
 * Fork — a forge-v2 fork from the browser (`ux-dx-spec.md` §1d, P0 #14), the same documents
 * `dg repo fork` writes: the fork's `repo` (with `forkOf`), its owner's `maintainer` and first
 * `config`, one `packManifest` per parent pack (copied to the forker's storage first when they
 * have some, else by reference), and the parent's branches and tags. As on GitHub, "Copy the <default> branch only" is ticked to start
 * with (QW3-010: forking dash copied 604 refs, one signed write each). The dialog prices all of
 * it, says roughly how long the writes take, and lists the steps as they run; an interrupted
 * fork, or one that stopped because a pack could not be copied, is finished by forking again
 * under the same name, or from the fork's own page (`unfinished-fork.tsx`). What an existing fork
 * has already is read first: only the rest is listed and priced.
 */

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Check, GitFork, Loader2 } from 'lucide-react'

import { checkFork, descriptionProblem, ForkUnfinishedError, forkRepoV2, normalizeRepoName, planFork, type ForkCheck, type ForkStep, type RepoRef } from '@/lib/repo'
import { CopyFailed, forkCopier, forkCopyProfile, pricedManifests, type CopyState } from '@/lib/storage/pin-copies'
import { redactSecrets } from '@/lib/redact'
import { withoutMirrorMarker } from '@/lib/view/mirror-source'
import { previewCreate, sumPreviews, type FirstWrite } from '@/lib/sdk'
import { errorMessage } from '@/lib/utils'
import { spendAction } from '@/lib/spend-toast'
import { formatBytes, plural } from '@/lib/view/format'
import { useAuth } from '@/contexts/auth-context'
import { useSdk } from '@/hooks/use-sdk'
import { useAsync } from '@/hooks/use-async'
import { useWriteGuard } from '@/hooks/use-write-guard'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Field, Input, Textarea } from '@/components/ui/input'
import { useStorageConfig } from '@/hooks/use-storage-config'
import { CostPreview } from '@/components/ui/cost-preview'
import { UnlockMore } from '@/components/auth/unlock-more'

const STEPS: readonly { step: ForkStep; label: string }[] = [
  { step: 'repo', label: 'The fork' },
  { step: 'maintainer', label: 'You, as its first maintainer' },
  { step: 'config', label: 'Initial config' },
  { step: 'manifests', label: "The parent's packs" },
  { step: 'refs', label: "The parent's branches and tags" },
]

/**
 * About how long one signed write takes, for the dialog's estimate: on bonsia a dips fork (32
 * writes) took about 90 s (QA wave 3). Writes run one after another.
 */
const SECONDS_PER_WRITE = 3

/** "under a minute" / "about 20 minutes" for `writes` signed writes in a row. */
export function forkDuration(writes: number): string {
  const minutes = Math.round((writes * SECONDS_PER_WRITE) / 60)
  return minutes < 1 ? 'under a minute' : `about ${plural(minutes, 'minute')}`
}

type Progress = Partial<Record<ForkStep, { state: 'running' | 'done'; count?: string }>>

/** A fork whose repo landed but that could copy no branches: some parent packs have no copy to point at. */
class IncompleteFork extends Error {
  constructor(readonly packs: number) {
    super('fork incomplete')
  }
}

/** What a fork takes from its parent, as on GitHub: its default branch and (editable) description. */
export interface ForkDefaults {
  readonly defaultBranch: string
  readonly description: string
}

/** Where a finished fork goes: its home, or (`then`) a page of the fork, e.g. a file's editor. */
export type ForkThen = (fork: { readonly owner: string; readonly name: string }) => string

/** `primary` (the default) styles it as the page's main action: where forking is the next step, not in the repo's header. */
export function ForkButton({ parent, defaults, primary = true }: { parent: RepoRef; defaults: ForkDefaults; primary?: boolean }): JSX.Element {
  const { identity } = useAuth()
  const guard = useWriteGuard()
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        size="sm"
        variant={primary ? 'primary' : 'outline'}
        onClick={() => {
          // Signed out, the sheet names the fork (L-62); its price is in the fork dialog, which
          // reads the parent's packs and refs first.
          if (guard.check(0, 'core', 'fork this repo')) setOpen(true)
        }}
        disabled={guard.disabledReason !== null}
        title={guard.disabledReason ?? 'Fork this repository'}
      >
        <GitFork className="h-3.5 w-3.5" aria-hidden /> Fork
      </Button>
      {open && identity !== null ? <ForkDialog parent={parent} defaults={defaults} owner={identity} onClose={() => setOpen(false)} /> : null}
    </>
  )
}

export function ForkDialog({
  parent,
  defaults,
  owner,
  onClose,
  then,
  lead,
  finish,
}: {
  parent: RepoRef
  defaults: ForkDefaults
  owner: string
  onClose: () => void
  then?: ForkThen
  /** Why this fork is being made, in place of the dialog's usual description. */
  lead?: string
  /** Opened from an unfinished fork's own page: that fork's name, and what to do once it is done. */
  finish?: { readonly name: string; readonly onDone: () => void }
}): JSX.Element {
  const { sdk, ready } = useSdk()
  const { signer } = useAuth()
  const guard = useWriteGuard()
  const router = useRouter()
  const storage = useStorageConfig()
  const target = forkCopyProfile(storage.usable)
  const [byReference, setByReference] = useState(false)
  const copyTo = byReference ? null : target
  const unreadable = target === null && !storage.loading && (storage.sealed || (storage.usable === null && storage.error !== null))
  const [copies, setCopies] = useState<Record<string, { state: CopyState; why?: string }>>({})

  const [name, setName] = useState(finish?.name ?? parent.name)
  // The parent's description, less a mirror's "(mirror of …)" marker: a fork is no mirror (QW3-011).
  const [description, setDescription] = useState(() => withoutMirrorMarker(defaults.description))
  // The "default branch only" box as the person left it; null until they touch it.
  const [onlyPicked, setOnlyPicked] = useState<boolean | null>(null)
  const descriptionError = descriptionProblem(description)
  const [check, setCheck] = useState<ForkCheck | null>(null)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [checkAgain, setCheckAgain] = useState(0)
  // Asked to copy into a fork that is already usable (its other branches).
  const [copyMore, setCopyMore] = useState(false)
  const [progress, setProgress] = useState<Progress | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  // A fork to write into: what it lacks is planned from its own packs and refs.
  const intoId = check?.kind === 'resume' || (check?.kind === 'ready' && copyMore) ? check.repoId : null
  const fresh = useAsync(() => planFork(sdk!, parent), [ready, parent.repoId], { enabled: ready && sdk !== null && finish === undefined && intoId === null })

  let nameError: string | null = null
  let normalized = ''
  try {
    normalized = normalizeRepoName(name)
    if (owner === parent.ownerId && normalized === parent.name) nameError = 'This repository is yours; pick another name for the fork.'
  } catch (e) {
    nameError = errorMessage(e)
  }

  // A name the owner already uses for something else: suggest `<name>-fork` once.
  const [suggested, setSuggested] = useState(false)
  const [typed, setTyped] = useState(false)
  useEffect(() => {
    if (!sdk || nameError !== null) return
    let live = true
    setCheckError(null)
    const t = setTimeout(() => {
      checkFork(sdk, parent, owner, normalized).then(
        (c) => {
          if (!live) return
          if (c.kind === 'taken' && !suggested && normalized === parent.name) {
            setSuggested(true)
            setName(`${parent.name}-fork`)
            return
          }
          setCheck(c)
        },
        (e) => {
          if (!live) return
          setCheck(null)
          setCheckError(errorMessage(e))
        },
      )
    }, 300)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [sdk, parent, owner, normalized, nameError, suggested, checkAgain])

  const missing = useAsync(
    () => planFork(sdk!, parent, { forge: parent.forge, repoId: intoId!, ownerId: owner, name: normalized, visibility: 'public' }),
    [ready, parent.repoId, intoId ?? '', checkAgain],
    { enabled: ready && sdk !== null && intoId !== null },
  )
  const plan = intoId === null ? fresh : missing
  const p = plan.data
  const parentRefs = p?.parentRefs ?? []
  // A fork already begun keeps the default branch it was made with, while its parent still has it.
  const own = p?.defaultBranch ?? null
  const defaultBranch = own !== null && parentRefs.some((r) => r.refName === `refs/heads/${own}`) ? own : defaults.defaultBranch
  const defaultRef = `refs/heads/${defaultBranch}`

  // GitHub's default: the default branch alone. A fork that has other refs of its parent's was
  // copying them all (its default branch goes last), so finishing it takes the rest too.
  const copiedOthers = parentRefs.some((r) => r.refName !== defaultRef && p?.forkRefs.includes(r.refName))
  const defaultOnly = onlyPicked ?? !(copyMore || copiedOthers)
  // The refs this fork copies: the default branch alone, or every branch and tag.
  const refs = useMemo(() => (p?.refs ?? []).filter((r) => !defaultOnly || r.refName === defaultRef), [p, defaultOnly, defaultRef])
  const setup = p?.setup
  const cost = useMemo(() => {
    const manifests = p === null ? [] : pricedManifests(p, copyTo)
    // After the fork's repo document, the owner has written to forge-core, and the new repo has
    // no config, pack or ref yet: its first of each builds the repo's subtrees, and each ref name
    // is new to it (QW3-037: the plan priced every write as a steady one).
    const after: FirstWrite = { contract: false }
    return sumPreviews([
      ...(setup?.includes('repo') ? [previewCreate('repo', { name: normalized || parent.name, description: description.trim(), defaultBranch: defaults.defaultBranch, visibility: 'public' })] : []),
      ...(setup?.includes('maintainer') ? [previewCreate('maintainer', {}, after)] : []),
      ...(setup?.includes('config') ? [previewCreate('config', { defaultBranch: defaults.defaultBranch }, { ...after, repo: true })] : []),
      ...manifests.map((m, i) => previewCreate('packManifest', { uris: m.uris }, { ...after, repo: i === 0 })),
      ...refs.map((r, i) => previewCreate('refUpdate', { refName: r.refName }, { ...after, repo: i === 0, target: true })),
    ])
  }, [p, copyTo, refs, setup, normalized, parent.name, description, defaults.defaultBranch])

  const submitLabel = check?.kind === 'resume' ? 'Finish the fork' : check?.kind === 'ready' ? 'Copy to your fork' : 'Sign & fork'
  // Closed first: the fork's page may be drawn in place of this one, with the dialog still over it.
  const goToFork = (forkName: string, created = false): void => {
    onClose()
    if (finish) return finish.onDone()
    router.push(then ? then({ owner, name: forkName }) : `/repo/?owner=${encodeURIComponent(owner)}&name=${encodeURIComponent(forkName)}${created ? '&created=1' : ''}`)
  }

  const run = async (): Promise<void> => {
    if (!sdk || !signer || pending || nameError !== null || descriptionError !== null || check?.kind === 'taken') return
    if (!guard.check(cost)) return
    setPending(true)
    setError(null)
    setProgress({})
    setCopies({})
    const copy = copyTo
      ? forkCopier(sdk, parent, copyTo, {
          // The repository was written before the first copy, so the next press finishes it.
          again: 'Finish the fork',
          cli: 'dg repo fork',
          onCopy: (hash, state, why) => setCopies((prev) => ({ ...prev, [hash]: { state, ...(why ? { why } : {}) } })),
        })
      : undefined
    try {
      // Every document of the fork shows in one toast, with their total (QW3-039). A fork that
      // could copy no branches did not finish: its toast says so.
      const result = await spendAction(
        check?.kind === 'ready'
          ? { running: `Copying from ${parent.name}…`, done: `Copied more of ${parent.name} to ${normalized}`, failed: `Copying from ${parent.name} stopped part-way` }
          : { running: `Forking ${parent.name}…`, done: `Forked ${parent.name} as ${normalized}`, failed: `Fork of ${parent.name} stopped part-way` },
        async (tag) => {
          const r = await forkRepoV2(
            sdk,
            tag(signer),
            parent,
            { name: normalized, description: description.trim(), defaultBranch: defaults.defaultBranch, defaultBranchOnly: defaultOnly, ...(copy ? { copy } : {}), ...(p === null ? {} : { expected: { packs: p.manifests.map((m) => m.packHash), refs: refs.map((r) => r.refName) } }) },
            (step) =>
              setProgress((prev) => ({
                ...(prev ?? {}),
                [step.step]: { state: step.state === 'start' ? 'running' : 'done', ...(step.total ? { count: `${step.done ?? 0} of ${step.total}` } : {}) },
              })),
          )
          if (r.unreferenceable.length > 0) throw new IncompleteFork(r.unreferenceable.length)
          return r
        },
      )
      goToFork(result.name, true)
    } catch (e) {
      setError(
        e instanceof IncompleteFork
          ? `Forked, but ${e.packs} of the parent's packs have no copy a fork can point at, so no branches were copied. Push your branches to the fork.`
          : e instanceof CopyFailed || e instanceof ForkUnfinishedError
            ? e.message
            : redactSecrets(guard.failed(e)),
      )
      setPending(false)
      // Part of the fork may stand now: what is left is read and priced afresh.
      setCheckAgain((n) => n + 1)
    }
  }

  // A fork that already works: opening it is the action, and nothing here is priced or signed.
  const forked = check?.kind === 'ready' && !copyMore
  // The repo and config are written: only what is missing from the fork is.
  const adding = check?.kind === 'resume' || check?.kind === 'ready'
  // Until the name is checked, neither a price nor "you already have one" is known.
  const checking = check === null && checkError === null && nameError === null && !typed
  const writes = (setup?.length ?? 0) + (p?.manifests.length ?? 0) + refs.length
  // Everything the parent offers is in the fork already.
  const nothing = intoId !== null && p !== null && writes === 0
  // An interrupted fork no press can finish: what else it wrote would be paid for and lead nowhere.
  // One not yet set up still is: nobody can push to it before its maintainer and config are there.
  const stuck = check?.kind === 'resume' && !setup?.length && (p?.unreferenceable.length ?? 0) > 0
  const copyable = (p?.manifests ?? []).filter((m) => !p?.onPlatform.has(m.packHash))
  const toCopy = copyTo ? copyable : []
  // Stored settings this tab cannot open: never fall back to by-reference without being asked.
  const blocked = unreadable && !byReference && copyable.length > 0
  return (
    <Dialog
      open
      onClose={pending ? () => undefined : onClose}
      title={finish ? 'Finish the fork' : `Fork ${parent.name}`}
      description={pending ? 'Keep this tab open. If it stops, you can finish it later without paying twice.' : finish ? `Copies what is still missing from ${parent.name}.` : check?.kind === 'ready' ? `You already have a fork of ${parent.name}.` : lead ?? (copyTo ? "A new repository of yours, with its own copy of this one's files." : "A new repository of yours that points at this one's packs.")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          {forked ? (
            <Button variant="primary" onClick={() => goToFork(normalized)} data-testid="fork-open">
              Open your fork
            </Button>
          ) : blocked || stuck ? null : (
            <Button variant="primary" onClick={run} loading={pending || storage.loading} disabled={nameError !== null || descriptionError !== null || check === null || check.kind === 'taken' || plan.data === null || nothing || guard.disabledReason !== null}>
              {submitLabel}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-3">
        {/* While it runs, only its steps. */}
        {pending ? null : (
          <>
            {finish ? null : (
              <Field label="Fork name" htmlFor="fork-name" hint="Lowercase; letters, digits, and . _ - (max 63). Permanent.">
                <Input id="fork-name" value={name} onChange={(e) => {
                  setName(e.target.value)
                  setTyped(true)
                  // Only another name is checked again: a trailing space keeps what is known of this one.
                  if (sameName(e.target.value, name)) return
                  setCheck(null)
                  setCheckError(null)
                  if (copyMore) {
                    setCopyMore(false)
                    setOnlyPicked(null)
                  }
                }} className="font-mono" spellCheck={false} />
              </Field>
            )}
            {nameError ? <p className="-mt-1 text-[12px] text-danger-700 dark:text-danger-400">{nameError}</p> : null}
            {suggested && normalized === `${parent.name}-fork` ? (
              <p className="-mt-1 text-[12px] text-anvil-600 dark:text-anvil-400">You already have a repository named {parent.name}, so this suggests {normalized}.</p>
            ) : null}
            {check?.kind === 'taken' ? <p className="-mt-1 text-[12px] text-danger-700 dark:text-danger-400">You already have a repository named {normalized} that is not a fork of this one.</p> : null}
            {check?.kind === 'resume' && !finish && p !== null && !stuck ? <p className="-mt-1 text-[12px] text-caution-700 dark:text-caution-400">An earlier fork under this name did not finish; this completes it without paying twice.</p> : null}
            {forked ? (
              <p className="-mt-1 text-[12px] text-anvil-600 dark:text-anvil-400" data-testid="fork-ready">
                To make another fork, type a different name.{' '}
                <button
                  type="button"
                  className="hit-area underline"
                  onClick={() => {
                    setCopyMore(true)
                    setOnlyPicked(null)
                  }}
                  data-testid="fork-copy-more"
                >
                  Copy more branches into this one
                </button>
              </p>
            ) : null}
            {check?.kind === 'ready' && copyMore ? <p className="-mt-1 text-[12px] text-anvil-600 dark:text-anvil-400">Only what your fork does not have yet is written. Your branches are not moved.</p> : null}
            {checkError !== null ? (
              <p role="alert" className="-mt-1 text-[12px] text-danger-700 dark:text-danger-400">
                Couldn&apos;t check this name: {checkError}{' '}
                <button type="button" className="hit-area underline" onClick={() => setCheckAgain((n) => n + 1)}>
                  Try again
                </button>
              </p>
            ) : null}
            {checking ? (
              <p className="text-dense text-anvil-600 dark:text-anvil-400" role="status">
                <Loader2 className="mr-1 inline h-3.5 w-3.5 animate-spin" aria-hidden /> Checking your forks…
              </p>
            ) : null}
            {forked || checking ? null : (
              <>
                {/* An existing fork keeps the repo and config its first run wrote: nothing here would apply. */}
                {adding ? null : (
                  <>
                    <Field label="Description (optional)" htmlFor="fork-description" hint="The parent's, to start with. You can change it later in Settings.">
                      <Textarea id="fork-description" value={description} onChange={(e) => setDescription(e.target.value)} className="min-h-[56px]" maxLength={500} />
                    </Field>
                    {descriptionError ? <p className="-mt-1 text-[12px] text-danger-700 dark:text-danger-400">{descriptionError}</p> : null}
                    <p className="text-[12px] text-anvil-600 dark:text-anvil-400" data-testid="fork-default-branch">
                      Default branch: <span className="font-mono">{defaults.defaultBranch}</span>, as in {parent.name}.
                    </p>
                  </>
                )}

                {plan.error ? (
                  <p role="alert" className="text-dense text-danger-700 dark:text-danger-400">
                    Couldn&apos;t read what to fork: {plan.error}{' '}
                    <button type="button" className="hit-area underline" onClick={plan.reload}>
                      Try again
                    </button>
                  </p>
                ) : p === null && checkError !== null ? null : p === null ? (
                  <p className="text-dense text-anvil-600 dark:text-anvil-400">
                    <Loader2 className="mr-1 inline h-3.5 w-3.5 animate-spin" aria-hidden /> Reading the parent&apos;s packs and branches…
                  </p>
                ) : (
                  <>
                    {nothing && defaultOnly && p.refs.length === 0 ? null : p.unreferenceable.length === 0 ? (
                      <label className="flex items-start gap-2 text-dense coarse:min-h-11">
                        <input
                          type="checkbox"
                          className="mt-0.5 h-4 w-4 shrink-0 accent-forge-700"
                          checked={defaultOnly}
                          onChange={(e) => setOnlyPicked(e.target.checked)}
                          data-testid="fork-default-only"
                        />
                        <span>
                          Copy the <span className="font-mono">{defaultBranch}</span> branch only
                          <span className="block text-[12px] text-anvil-600 dark:text-anvil-400">
                            {parent.name} has {plural(branchCount(parentRefs), 'branch', 'branches')} and {plural(parentRefs.length - branchCount(parentRefs), 'tag')}; each one copied
                            is a signed write.{defaultOnly ? ' Untick to copy them all.' : ''}
                          </span>
                        </span>
                      </label>
                    ) : null}
                    {stuck ? null : nothing ? (
                      <p className="text-dense text-anvil-700 dark:text-anvil-200" data-testid="fork-nothing">
                        {p.unreferenceable.length > 0 ? 'There is nothing more to copy.' : `Your fork already has everything this copies from ${parent.name}.`}
                      </p>
                    ) : (
                      <p className="text-dense text-anvil-700 dark:text-anvil-200" data-testid="fork-plan">
                        {setup?.includes('repo') ? 'Repository, maintainer and config, ' : setup?.length ? `Still to write: ${setup.join(' and ')}, ` : 'Still to copy: '}{intoId !== null && p.manifests.length === 0
                          ? null
                          : `${plural(p.manifests.length, 'pack manifest')} ${copyTo && toCopy.length > 0 ? `(${toCopy.length} copied to ${copyTo.name}, ${formatBytes(toCopy.reduce((n, m) => n + m.sizeBytes, 0))})` : 'by reference'}, and `}
                        {copiedRefs(refs)}{intoId === null ? ' copied' : ''}:{' '}
                        {plural(writes, 'signed write')}, {forkDuration(writes)}.
                      </p>
                    )}
                    {defaultOnly && !parentRefs.some((r) => r.refName === defaultRef) && parentRefs.length > 0 ? (
                      <p className="text-[12px] text-caution-700 dark:text-caution-400" data-testid="fork-no-default">
                        {parent.name} has no <span className="font-mono">{defaultBranch}</span> branch yet: untick to copy its other branches.
                      </p>
                    ) : null}
                    {p.unreferenceable.length > 0 ? (
                      <p className="text-[12px] text-caution-700 dark:text-caution-400">
                        {plural(p.unreferenceable.length, 'pack')} {p.unreferenceable.length === 1 ? 'has' : 'have'} no copy a fork can point at, so branches will not be copied.{stuck ? ' Push them to the fork from a clone instead.' : ''}
                      </p>
                    ) : null}
                    {nothing || stuck ? null : <CostPreview cost={cost} />}
                  </>
                )}

                {target ? (
                  <details className="text-dense">
                    <summary className="cursor-pointer">Storage</summary>
                    <label className="mt-1 flex items-start gap-2">
                      <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0 accent-forge-700" checked={byReference} onChange={(e) => setByReference(e.target.checked)} data-testid="fork-by-reference" />
                      Don&apos;t copy to {target.name}: keep the files on {parent.name}&apos;s storage.
                    </label>
                  </details>
                ) : storage.loading ? null : blocked ? (
                  <div className="space-y-2" data-testid="fork-storage-locked">
                    {storage.sealed ? (
                      <UnlockMore title="Unlock this tab to copy the files to your storage" />
                    ) : (
                      <p className="text-dense">
                        Couldn&apos;t open your storage settings.{' '}
                        <Button variant="outline" size="sm" onClick={storage.reload}>
                          Try again
                        </Button>
                      </p>
                    )}
                    <Button variant="ghost" size="sm" onClick={() => setByReference(true)} data-testid="fork-skip-copy">
                      Fork without copying
                    </Button>
                  </div>
                ) : unreadable && byReference ? (
                  <p className="text-[12px] text-anvil-600 dark:text-anvil-400" data-testid="fork-storage">
                    Files stay on {parent.name}&apos;s storage.{' '}
                    <button type="button" className="underline" onClick={() => setByReference(false)}>
                      Copy them to your storage
                    </button>
                  </p>
                ) : (
                  <p className="text-[12px] text-anvil-600 dark:text-anvil-400" data-testid="fork-storage">
                    Files stay on {parent.name}&apos;s storage.{' '}
                    <Link className="underline" href="/settings/storage/">
                      Set up storage
                    </Link>{' '}
                    to keep your own copy.
                  </p>
                )}
              </>
            )}
          </>
        )}
        {Object.keys(copies).length > 0 ? (
          <details className="text-dense">
            <summary className="cursor-pointer">Copies to {copyTo?.name}</summary>
            <ol aria-label="Copy progress" className="mt-1 max-h-48 space-y-1 overflow-auto">
              {Object.entries(copies).map(([hash, c]) => (
                <li key={hash}>
                  pack {hash.slice(0, 12)}… · {c.state}
                  {c.why ? `: ${c.why}` : ''}
                </li>
              ))}
            </ol>
          </details>
        ) : null}
        {progress ? (
          <ol aria-label="Fork steps" className="space-y-1 rounded-md border border-anvil-200 p-3 dark:border-anvil-800">
            {STEPS.map(({ step, label }) => {
              const s = progress[step]
              return (
                <li key={step} className="flex items-center gap-2 text-dense" data-state={s?.state ?? 'todo'}>
                  {s?.state === 'done' ? (
                    <Check className="h-4 w-4 text-verify-700 dark:text-verify-400" aria-hidden />
                  ) : s?.state === 'running' ? (
                    <Loader2 className="h-4 w-4 animate-spin text-anvil-500 dark:text-anvil-400" aria-hidden />
                  ) : (
                    <span className="h-4 w-4 rounded-full border border-anvil-300 dark:border-anvil-700" aria-hidden />
                  )}
                  {label}
                  {s?.count ? <span className="text-[12px] text-anvil-600 dark:text-anvil-400">{s.count}</span> : null}
                </li>
              )
            })}
          </ol>
        ) : null}
        {error ? (
          <p role="alert" className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-dense text-danger-700 dark:text-danger-400 break-words">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  )
}

/** Whether two spellings are one repo name (neither is, when invalid). */
function sameName(a: string, b: string): boolean {
  try {
    return normalizeRepoName(a) === normalizeRepoName(b)
  } catch {
    return false
  }
}

/** How many of `refs` are branches. */
function branchCount(refs: readonly { refName: string }[]): number {
  return refs.filter((r) => r.refName.startsWith('refs/heads/')).length
}

/** "the main branch", "3 branches and 1 tag", "no branches": what a fork copies. */
function copiedRefs(refs: readonly { refName: string }[]): string {
  const branches = branchCount(refs)
  const tags = refs.length - branches
  if (refs.length === 0) return 'no branches'
  const parts = [branches > 0 ? plural(branches, 'branch', 'branches') : null, tags > 0 ? plural(tags, 'tag') : null].filter((x) => x !== null)
  return parts.join(' and ')
}
