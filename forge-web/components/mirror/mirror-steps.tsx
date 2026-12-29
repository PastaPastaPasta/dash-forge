'use client'

/**
 * The steps of the `/mirror` wizard (`components/mirror/mirror-wizard.tsx` orders them and keeps
 * their answers). Each step settles one fact and reports it with `onDone`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { EvoSDK } from '@dashevo/evo-sdk'
import { CheckCircle2, ExternalLink, GitFork, Loader2 } from 'lucide-react'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Field, Input } from '@/components/ui/input'
import { CopyRow } from '@/components/ui/copy-row'
import { SecretValue } from '@/components/ui/secret-value'
import { CostPreview } from '@/components/ui/cost-preview'
import { CHOICE_LABELS, ChoicePrice, MirrorCostNotes, MirrorCostSummary, RecordsPrice, useMirrorCost, type MirrorCostState } from '@/components/mirror/mirror-cost'
import { RUNNER_KEY_MAX_DASH, cliFirstRunCap, firstRunCap, formatDashAmount, importerEstimate } from '@/lib/mirror/cost'
import { FiatNote } from '@/components/ui/fiat-note'
import { CopyBlock } from '@/components/storage/copy-block'
import { StorageWizardView } from '@/components/storage/storage-wizard'
import { UnlockMore } from '@/components/auth/unlock-more'
import { useMasterKeyInput } from '@/components/auth/master-key-input'
import { Hint, LinkButton, linkButtonClass } from '@/components/mirror/step-card'
import { useAuth } from '@/contexts/auth-context'
import { useAsync } from '@/hooks/use-async'
import { useSdk } from '@/hooks/use-sdk'
import { useWriteGuard } from '@/hooks/use-write-guard'
import type { StorageConfigState } from '@/hooks/use-storage-config'
import { ACTIVE_NETWORK } from '@/lib/constants'
import { DOCS } from '@/lib/docs-links'
import { PRIVATE_REPOS_SETTINGS } from '@/lib/settings-links'
import { dgNetworkFlags } from '@/lib/view/repo-commands'
import { MIRROR_NAMED_PAGES, reposNamed } from '@/lib/view/discovery'
import { upstreamAliasPath } from '@/lib/short-url'
import { matchUpstream } from '@/lib/view/upstream-alias'
import type { ForgeIds } from '@/lib/deployments'
import { parseDashAmount } from '@/lib/auth'
import { encryptionKeyState, encryptionOps } from '@/lib/auth/encryption-key'
import { contractOf, createRepo, DOC, normalizeRepoName, previewRepoCreate, branchesOf, tagsOf, resolveAnyRepoWith, type CreateRepoStep, type PrivateCreate, type RepoCreationFirsts } from '@/lib/repo'
import { createEpochZero } from '@/lib/repo/private-members'
import { privateRefsFingerprint, readMirrorRefs, type ExportedRepoKey } from '@/lib/mirror/private-key'
import { CREDITS_PER_DASH, KEY_REGISTER_CREDITS, previewCredits } from '@/lib/sdk'
import { creditsToDash } from '@/lib/sdk/cost'
import { corsFix, PLATFORM_PROFILE, tileOf, type StorageProfile } from '@/lib/storage'
import { creditsAsDash, formatDate, plural, shortIdentity } from '@/lib/view/format'
import {
  DASH_FORGE_REPO,
  PLATFORM_STORAGE,
  RUNNER_KEY_DEFAULTS,
  checkGithubRepo,
  GithubCheckError,
  mirrorCliCommands,
  type MirrorCliSettings,
  type MirrorCliStorage,
  MIRROR_CLI_STORAGES,
  costCapProblem,
  cliCostCapProblem,
  ACTION_COST_CAP,
  dfk1,
  latestCommit,
  LATEST_RELEASE,
  PRIVATE_MIRROR_RELEASE,
  PINATA_RELEASE,
  LFS_NOTE,
  licenseNotice,
  mirrorRepoInput,
  mirrorStorageOf,
  newSecretUrl,
  newWorkflowUrl,
  parseGithubRepo,
  privateGithubRepo,
  RIGHTS_ACKNOWLEDGEMENT,
  RIGHTS_ACKNOWLEDGEMENT_PRIVATE,
  sameGithubName,
  type ActionHome,
  suggestForgeName,
  workflowRunsUrl,
  editWorkflowUrl,
  workflowSecrets,
  workflowYaml,
  type GithubName,
  type GithubRepo,
  type LicenseNotice,
  type MirrorStorage,
  type UsableMirrorStorage,
} from '@/lib/mirror/wizard'
import { ActionRunRateLimited, latestActionRun, type ActionRun } from '@/lib/mirror/action-run'
import { refsFingerprint, type MirrorProgress, type MirrorWay, type RunnerKeyRecord } from '@/lib/mirror/progress'
import { cn, errorMessage } from '@/lib/utils'
import { spendAction } from '@/lib/spend-toast'

const DAY_MS = 24 * 60 * 60 * 1000
const BUILD_COMMIT = process.env.FORGE_BUILD_COMMIT ?? ''

/** `value`, once it has stopped changing for `ms`. */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

function mib(kib: number): string {
  return kib < 1024 ? `${kib} KiB` : `${(kib / 1024).toFixed(1)} MiB`
}

// ---------------------------------------------------------------------------
// 1. GitHub repository
// ---------------------------------------------------------------------------

export function GithubStep({ initial, way = 'action', prefill = null, settled = true, onDone }: {
  initial: GithubRepo | null
  way?: MirrorWay
  prefill?: string | null
  settled?: boolean
  onDone: (repo: GithubRepo) => void
}): JSX.Element {
  const [mode, setMode] = useState<'public' | 'private'>(initial?.private === true ? 'private' : 'public')
  const [text, setText] = useState(initial ? `${initial.owner}/${initial.name}` : prefill ?? '')
  const [privateBranch, setPrivateBranch] = useState(initial?.private === true ? initial.defaultBranch : 'main')
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // GitHub would not show it publicly (private, or no such repo).
  const [hidden, setHidden] = useState<'private' | 'not-found' | null>(null)
  const [found, setFound] = useState<GithubRepo | null>(initial?.private === true ? null : initial)
  const autoChecked = useRef(false)
  const lookup = useRef(0)
  const clearCheck = useCallback((): void => {
    lookup.current++
    setError(null)
    setHidden(null)
    setFound(null)
    setChecking(false)
  }, [])
  const check = useCallback(async (input: string): Promise<void> => {
    clearCheck()
    const id = lookup.current
    setChecking(true)
    try {
      const result = await checkGithubRepo(parseGithubRepo(input))
      if (id === lookup.current) setFound(result)
    } catch (e) {
      if (id !== lookup.current) return
      setError(errorMessage(e))
      setHidden(e instanceof GithubCheckError && (e.kind === 'private' || e.kind === 'not-found') ? e.kind : null)
    } finally {
      if (id === lookup.current) setChecking(false)
    }
  }, [clearCheck])

  // A URL checks only after auth and saved progress settle, and never answers the step.
  useEffect(() => {
    // The address is read after the first render: an empty box takes it then.
    if (!settled || initial !== null || !prefill || autoChecked.current || (text !== prefill && text !== '') || mode !== 'public') return
    autoChecked.current = true
    setText(prefill)
    void check(prefill)
  }, [settled, initial, prefill, check, text, mode])

  let parsedPrivate: { owner: string; name: string } | null = null
  let privateParseError: string | null = null
  if (mode === 'private' && text.trim() !== '') {
    try {
      parsedPrivate = parseGithubRepo(text)
    } catch (e) {
      privateParseError = errorMessage(e)
    }
  }
  const switchToPrivate = (): void => {
    clearCheck()
    setMode('private')
  }

  return (
    <>
      <fieldset className="flex flex-wrap gap-4" data-testid="mirror-github-visibility">
        <legend className="sr-only">GitHub repository visibility</legend>
        <label className="flex items-center gap-2 text-dense">
          <input
            type="radio"
            name="mirror-github-vis"
            checked={mode === 'public'}
            onChange={() => setMode('public')}
            className="accent-forge-700"
          />
          Public repository
        </label>
        <label className="flex items-center gap-2 text-dense">
          <input
            type="radio"
            name="mirror-github-vis"
            checked={mode === 'private'}
            onChange={switchToPrivate}
            className="accent-forge-700"
          />
          Private repository
        </label>
      </fieldset>
      {mode === 'public' ? (
        <>
          <form
            className="flex flex-col gap-2 sm:flex-row sm:items-end"
            onSubmit={(e) => {
              e.preventDefault()
              void check(text)
            }}
          >
            <div className="min-w-0 flex-1">
              <Field label="GitHub repository" htmlFor="mirror-github">
                <Input
                  id="mirror-github"
                  value={text}
                  onChange={(e) => {
                    clearCheck()
                    setText(e.target.value)
                  }}
                  placeholder="owner/name, or paste its URL"
                  className="font-mono"
                  spellCheck={false}
                  autoCapitalize="off"
                  autoComplete="off"
                  autoFocus
                />
              </Field>
            </div>
            <Button type="submit" variant={found || hidden !== null ? 'outline' : 'primary'} loading={checking} disabled={text.trim() === ''}>
              Check on GitHub
            </Button>
          </form>
          <Hint>{text.trim() === '' ? 'Enter owner/name or paste a public GitHub URL.' : 'Checked directly from your browser. Choose Private repository above if it is private.'}</Hint>
          {error && hidden === null ? <Hint tone="danger">{error}</Hint> : null}
          {hidden !== null ? (
            <div className="space-y-2 rounded-md border border-anvil-200 p-3 dark:border-anvil-750" data-testid="mirror-github-hidden">
              <p role="status" className="text-dense">
                {hidden === 'not-found' ? 'Not found as a public repo. If it is private, continue as private; if not, check its owner and name.' : 'This repo is private on GitHub.'}
              </p>
              <Hint>A private source mirrors only into a private Forge repo.</Hint>
              <Button type="button" variant="primary" onClick={switchToPrivate} data-testid="mirror-github-as-private">
                Continue as a private repository
              </Button>
            </div>
          ) : null}
          {found ? (
            <div className="space-y-3 rounded-md border border-verify/30 bg-verify/5 p-3" data-testid="mirror-github-found">
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-dense">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-verify-700 dark:text-verify-400" aria-hidden />
                <a href={found.htmlUrl} target="_blank" rel="noopener noreferrer" className="min-w-0 font-mono font-medium [overflow-wrap:anywhere] text-anvil-900 underline-offset-2 hover:underline dark:text-anvil-50">
                  github.com/{found.owner}/{found.name}
                </a>
                <span className="text-anvil-500 dark:text-anvil-400">public · default branch <span className="font-mono">{found.defaultBranch}</span>{found.sizeKib > 0 ? ` · ${mib(found.sizeKib)}` : ''}</span>
              </p>
              {found.description ? <p className="text-dense text-anvil-600 dark:text-anvil-300">{found.description}</p> : null}
              {found.archived ? <Hint tone="caution">Archived on GitHub: the mirror gets what is there now, and nothing new will arrive.</Hint> : null}
              {found.empty === true ? <Hint tone="caution">It has no commits yet: the first run has nothing to push until something is pushed there.</Hint> : null}
              {way === 'cli' ? <LicenseLine repo={found} /> : null}
              <AlreadyMirrored github={found} />
              <details className="text-[12px] text-anvil-500 dark:text-anvil-400">
                <summary className="w-fit cursor-pointer hover:text-anvil-700 coarse:inline-flex coarse:min-h-11 coarse:items-center dark:hover:text-anvil-200">
                  About Git LFS
                </summary>
                <p className="mt-1">{LFS_NOTE}</p>
              </details>
              <Button variant="primary" onClick={() => onDone(found)} data-testid="mirror-github-continue">
                Continue
              </Button>
            </div>
          ) : null}
        </>
      ) : (
        <div className="space-y-3" data-testid="mirror-github-private">
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_11rem]">
            <Field label="GitHub repository" htmlFor="mirror-github">
              <Input id="mirror-github" value={text} onChange={(e) => setText(e.target.value)} placeholder="owner/name, or paste its URL" className="font-mono" spellCheck={false} autoCapitalize="off" autoComplete="off" autoFocus />
            </Field>
            <Field label="Default branch" htmlFor="mirror-github-branch">
              <Input id="mirror-github-branch" value={privateBranch} onChange={(e) => setPrivateBranch(e.target.value)} placeholder="main" className="font-mono" spellCheck={false} autoCapitalize="off" autoComplete="off" />
            </Field>
          </div>
          <Hint>Nothing is sent to GitHub from this browser. A private source mirrors only into a private Forge repository encrypted to its members.</Hint>
          {privateParseError ? <Hint tone="danger">{privateParseError}</Hint> : null}
          {parsedPrivate ? (
            <div className="space-y-3 rounded-md border border-anvil-200 p-3 dark:border-anvil-750" data-testid="mirror-github-private-summary">
              <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-dense">
                <span className="font-mono font-medium [overflow-wrap:anywhere] text-anvil-900 dark:text-anvil-50">github.com/{parsedPrivate.owner}/{parsedPrivate.name}</span>
                <span className="text-anvil-500 dark:text-anvil-400">private · default branch <span className="font-mono">{privateBranch.trim() || 'main'}</span></span>
              </p>
              <Button variant="primary" onClick={() => onDone(privateGithubRepo(parsedPrivate!, privateBranch))} data-testid="mirror-github-continue">
                Continue
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </>
  )
}

/** A mirror claim is information, never a reason to stop someone making their own copy. */
function AlreadyMirrored({ github }: { github: GithubRepo }): JSX.Element | null {
  const { sdk, network } = useSdk()
  const found = useAsync(() => reposNamed(sdk!, github.name.toLowerCase(), { network, pages: MIRROR_NAMED_PAGES }), [sdk !== null, network, github.owner, github.name], { enabled: sdk !== null })
  const match = found.data ? matchUpstream(github.owner, github.name, found.data) : null
  if (!match || match.mirrors.length === 0) return null
  return (
    <Hint>
      {match.partial ? 'At least ' : ''}{plural(match.mirrors.length, 'Forge repo says it mirrors', 'Forge repos say they mirror')} github.com/{github.owner}/{github.name}.{' '}
      <Link href={upstreamAliasPath(github.owner, github.name)} className="underline">See them</Link>. Anyone can keep their own copy.
    </Hint>
  )
}

/**
 * The licence GitHub detected, and what to check before copying (LEG-10). The wizard never signs
 * in to GitHub, so it cannot tell whether the repository is the person's own: it always asks.
 */
function LicenseLine({ repo }: { repo: GithubRepo }): JSX.Element {
  return (
    <div className="space-y-1" data-testid="mirror-license">
      <LicenseStatus notice={licenseNotice(repo)} />
      <Hint>Mirror a repository you own, or one whose licence lets you copy it. The copy, and every issue and comment in it, is public on Dash Platform and cannot be deleted from it.</Hint>
    </div>
  )
}

function LicenseStatus({ notice }: { notice: LicenseNotice }): JSX.Element {
  if (notice.unread) return <Hint tone="caution">This repository was checked before its licence was read. Check on GitHub again to see it.</Hint>
  if (notice.label !== null && !notice.warn) {
    return (
      <p className="text-dense text-anvil-600 dark:text-anvil-300">
        Licence detected by GitHub: <span className="font-mono">{notice.label}</span>
      </p>
    )
  }
  return (
    <Hint tone="caution">
      {notice.label === null
        ? 'GitHub detects no licence for this repository. Without one you may have no right to copy it.'
        : 'GitHub detects a licence it cannot name for this repository. Read it before you copy.'}
    </Hint>
  )
}

// ---------------------------------------------------------------------------
// 2. The right to copy it, and where the Action runs
// ---------------------------------------------------------------------------

/**
 * The rights acknowledgement (LEG-10), one button. A public source can also be followed from a
 * repository of the person's own (they need not maintain the source): the Action there runs on a
 * schedule with `github-repo` set. A private source can only be read from its own Actions.
 */
export function RightsStep({ github, initialRunner, answered = false, onDone }: {
  github: GithubRepo
  initialRunner: ActionHome | null
  /** The step was agreed to before: `initialRunner` null then means the source itself was chosen. */
  answered?: boolean
  onDone: (runner: ActionHome | null) => void
}): JSX.Element {
  const elsewhereAllowed = github.private !== true
  // Nothing is chosen on a first visit: the page cannot tell who maintains the source.
  const [where, setWhere] = useState<'source' | 'own' | null>(
    initialRunner !== null && elsewhereAllowed ? 'own' : answered || !elsewhereAllowed ? 'source' : null,
  )
  const [text, setText] = useState(initialRunner ? `${initialRunner.owner}/${initialRunner.name}` : '')
  // Asked only when GitHub will not show the repository to this browser.
  const [branch, setBranch] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // A lookup answers only the step, source and name it was made for.
  const lookup = useRef(0)
  useEffect(() => () => void (lookup.current += 1), [])
  const source = `${github.owner}/${github.name}`
  const agree = async (): Promise<void> => {
    if (where === null) {
      setError(`Say whether you maintain ${source}.`)
      return
    }
    if (where === 'source') return onDone(null)
    let name: GithubName
    try {
      name = parseGithubRepo(text)
    } catch (e) {
      setError(errorMessage(e))
      return
    }
    if (sameGithubName(name, github)) return onDone(null)
    if (branch !== null) return onDone({ ...name, defaultBranch: branch.trim() || 'main', hidden: true })
    const id = ++lookup.current
    setChecking(true)
    try {
      const found = await checkGithubRepo(name)
      if (id === lookup.current) onDone({ owner: found.owner, name: found.name, defaultBranch: found.defaultBranch })
    } catch {
      if (id === lookup.current) setBranch(initialRunner?.defaultBranch ?? 'main')
    } finally {
      if (id === lookup.current) setChecking(false)
    }
  }
  return (
    <>
      {elsewhereAllowed ? <LicenseLine repo={github} /> : null}
      {elsewhereAllowed ? (
        <fieldset className="space-y-2" data-testid="mirror-runner">
          <legend className="mb-1 text-dense">
            Do you maintain <span className="font-mono [overflow-wrap:anywhere]">{source}</span>?
          </legend>
          <label className={optionClass(where === 'source')}>
            <input type="radio" name="mirror-runner" className="mt-0.5 h-4 w-4 shrink-0 accent-forge-700" checked={where === 'source'} onChange={() => { lookup.current += 1; setChecking(false); setWhere('source'); setError(null) }} />
            <span className="min-w-0 flex-1">
              <span className="font-medium">Yes</span>{' '}
              <span className="text-anvil-500 dark:text-anvil-400">The GitHub Action runs there and mirrors every push.</span>
            </span>
          </label>
          <label className={optionClass(where === 'own')}>
            <input type="radio" name="mirror-runner" className="mt-0.5 h-4 w-4 shrink-0 accent-forge-700" checked={where === 'own'} onChange={() => { lookup.current += 1; setChecking(false); setWhere('own'); setError(null) }} />
            <span className="min-w-0 flex-1">
              <span className="font-medium">No</span>{' '}
              <span className="text-anvil-500 dark:text-anvil-400">The GitHub Action runs in a repository of yours and follows {source} every hour.</span>
            </span>
          </label>
          {where === 'own' ? (
            <div className="space-y-3 pl-6">
              <Field label="Your GitHub repository" htmlFor="mirror-runner-repo" hint="One for this mirror only. An empty one is fine. GitHub pauses its hourly run after 60 days without a commit there: turn it back on in its Actions tab.">
                <Input id="mirror-runner-repo" value={text} onChange={(e) => { lookup.current += 1; setChecking(false); setText(e.target.value); setError(null); setBranch(null) }} placeholder={`you/${github.name}-mirror`} className="font-mono" spellCheck={false} autoCapitalize="off" autoComplete="off" />
              </Field>
              {branch !== null ? (
                <Field label="Its default branch" htmlFor="mirror-runner-branch" hint="GitHub did not show this repository to this browser, so name its branch.">
                  <Input id="mirror-runner-branch" value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="main" className="font-mono" spellCheck={false} autoCapitalize="off" autoComplete="off" />
                </Field>
              ) : null}
            </div>
          ) : null}
          {error ? <Hint tone="danger">{error}</Hint> : null}
        </fieldset>
      ) : null}
      <p className="rounded-md border border-anvil-200 p-3 text-dense dark:border-anvil-750" data-testid="mirror-rights">
        {github.private === true ? RIGHTS_ACKNOWLEDGEMENT_PRIVATE : RIGHTS_ACKNOWLEDGEMENT}
      </p>
      <div>
        <Button variant="primary" loading={checking} onClick={() => void agree()} data-testid="mirror-rights-agree">I have the right to copy it</Button>
      </div>
    </>
  )
}

// ---------------------------------------------------------------------------
// 2. The Forge repository
// ---------------------------------------------------------------------------

const CREATE_STEPS: readonly [CreateRepoStep, string][] = [
  ['repo', 'The repo'],
  ['maintainer', 'You, as its first maintainer'],
  ['config', 'Config (default branch)'],
]

function CreateStepIcon({ state }: { state: 'running' | 'done' | undefined }): JSX.Element {
  if (state === 'done') return <CheckCircle2 className="h-4 w-4 text-verify-700 dark:text-verify-400" aria-hidden />
  if (state === 'running') return <Loader2 className="h-4 w-4 animate-spin text-anvil-500" aria-hidden />
  return <span className="h-4 w-4 rounded-full border border-anvil-300 dark:border-anvil-700" aria-hidden />
}

export function RepoStep({
  sdk,
  forge,
  identity,
  github,
  firsts,
  mirrorCost,
  pricing,
  onWriting,
  onDone,
}: {
  sdk: EvoSDK | null
  forge: ForgeIds
  identity: string
  github: GithubRepo
  /** Which of the creation's documents are this identity's first (priced higher). */
  firsts: RepoCreationFirsts
  mirrorCost: MirrorCostState
  /** The storage picked in the step before: its price is the one shown. */
  pricing: { kind: 'bucket' | 'platform'; label: string }
  /** Told while the repository is being created. */
  onWriting?: (writing: boolean) => void
  /** `created`: the wizard made it just now (so it has no refs yet). */
  onDone: (repo: { repoId: string; name: string; visibility: 'public' | 'private' }, created: boolean) => void
}): JSX.Element {
  const { signer, unlockScope } = useAuth()
  const guard = useWriteGuard()
  const mustBePrivate = github.private === true
  const encState = useAsync(() => encryptionKeyState(ACTIVE_NETWORK.network, identity), [identity, unlockScope ?? ''], { enabled: mustBePrivate })
  const [name, setName] = useState(() => suggestForgeName(github.name))
  const debounced = useDebounced(name.trim(), 400)
  let normalized: string | null = null
  let nameError: string | null = null
  try {
    normalized = debounced === '' ? null : normalizeRepoName(debounced)
  } catch (e) {
    nameError = errorMessage(e)
  }
  const existing = useAsync(() => resolveAnyRepoWith(sdk!, forge, { owner: identity, name: normalized! }), [identity, normalized ?? '', sdk !== null], {
    enabled: sdk !== null && normalized !== null,
  })
  const input = mirrorRepoInput(github, normalized ?? 'x')
  const description = input.description
  const cost = previewRepoCreate(input, firsts)
  const [progress, setProgress] = useState<Partial<Record<CreateRepoStep, 'running' | 'done'>> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const settled = normalized !== null && debounced === name.trim() && existing.settled && existing.error === null
  const privateBlocked = mustBePrivate && encState.data !== 'open'

  const create = async (): Promise<void> => {
    if (!signer || !sdk || normalized === null || privateBlocked) return
    if (!guard.check(cost, 'core', 'create the mirror repository')) return
    setError(null)
    setProgress({})
    onWriting?.(true)
    try {
      let privateCreate: PrivateCreate | undefined
      if (mustBePrivate) {
        const ops = await encryptionOps(sdk, ACTIVE_NETWORK.network, signer.identityId, contractOf(forge, DOC.repoKey))
        if (ops !== null) privateCreate = { ops, epochZero: createEpochZero }
      }
      const r = await spendAction({ running: 'Creating the repository…', done: 'Repository created', failed: 'Repository creation stopped part-way' }, (tag) =>
        createRepo(sdk, tag(signer), forge, input, (step, state) => setProgress((p) => ({ ...p, [step]: state === 'start' ? 'running' : 'done' })), privateCreate),
      )
      onDone({ repoId: r.repoId, name: r.name, visibility: mustBePrivate ? 'private' : 'public' }, true)
    } catch (e) {
      setProgress(null)
      setError(guard.failed(e))
    } finally {
      onWriting?.(false)
    }
  }

  return (
    <>
      <Field label="Forge repository name" htmlFor="mirror-forge-name" hint="Yours, on Dash Platform. Lowercase letters, digits and . _ - (max 63). Permanent.">
        <Input id="mirror-forge-name" value={name} onChange={(e) => setName(e.target.value)} className="font-mono" spellCheck={false} autoCapitalize="off" autoComplete="off" />
      </Field>
      {nameError ? <Hint tone="danger">{nameError}</Hint> : null}
      {existing.error ? <Hint tone="danger">Could not check the name: {existing.error}</Hint> : null}
      {settled && existing.data ? (
        mustBePrivate && existing.data.doc.visibility !== 'private' ? (
          <div className="space-y-2 rounded-md border border-danger-300 bg-danger-500/5 p-3 dark:border-danger-800" data-testid="mirror-repo-public-refused">
            <Hint tone="danger">
              <span className="font-mono font-medium">{existing.data.doc.name}</span> is public. A private GitHub repository cannot mirror into a public Forge repository — pick another name.
            </Hint>
          </div>
        ) : (
          <div className="space-y-2 rounded-md border border-anvil-200 p-3 dark:border-anvil-750" data-testid="mirror-repo-existing">
            <p className="text-dense">
              You already have <span className="font-mono font-medium">{existing.data.doc.name}</span>
              {existing.data.doc.visibility === 'private' ? ' (private)' : ''}
              {existing.data.doc.createdAt ? `, created ${formatDate(existing.data.doc.createdAt)}` : ''}. The mirror writes into it: nothing to create, no cost.
            </p>
            {existing.data.doc.visibility === 'private' ? <Hint>Encrypted to this repository&apos;s members.</Hint> : null}
            <Button variant="primary" onClick={() => onDone({ repoId: existing.data!.doc.repoId, name: existing.data!.doc.name, visibility: existing.data!.doc.visibility }, false)}>
              Mirror into {existing.data.doc.name}
            </Button>
          </div>
        )
      ) : (
        <>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-dense">
            <dt className="text-anvil-500 dark:text-anvil-400">Visibility</dt>
            <dd>{mustBePrivate ? 'Private (encrypted to members)' : 'Public'}</dd>
            {description ? (
              <>
                <dt className="text-anvil-500 dark:text-anvil-400">Description</dt>
                <dd className="min-w-0 break-words">{description}</dd>
              </>
            ) : null}
            <dt className="text-anvil-500 dark:text-anvil-400">Default branch</dt>
            <dd className="font-mono">{github.defaultBranch}</dd>
          </dl>
          <CostPreview cost={cost} label="One-time fee: create the empty repository" />
          <details className="text-dense" data-testid="mirror-repo-costs">
            <summary className={foldClass}>What the mirror itself costs</summary>
            <div className="mt-2 space-y-2">
              <Hint>
                {mustBePrivate
                  ? 'The fee above pays for the private repo, you as maintainer, its key wrap and sealed settings. The mirror’s runs pay for copying. The GitHub source name is kept out of the public description.'
                  : 'The fee above pays for the empty repo, you as its maintainer, and its settings. The mirror’s runs pay for copying.'}
              </Hint>
              <MirrorCostSummary github={github} state={mirrorCost} kind={pricing.kind} label={pricing.label} />
            </div>
          </details>
          {mustBePrivate && encState.data === 'locked' ? (
            <UnlockMore title="Unlock this tab to create a private repository" testId="mirror-repo-unlock" />
          ) : null}
          {mustBePrivate && encState.data === 'none' ? (
            <Hint tone="caution">
              Creating a private repository needs your encryption key in this browser. Add it in <Link href="/settings/" className="underline">Settings → Members-only and private content</Link> (or create the repo with <code className="font-mono">dg repo create {normalized ?? 'name'} --private</code>).
            </Hint>
          ) : null}
          {progress ? (
            <ol aria-label="Creation steps" className="space-y-1 text-dense">
              {CREATE_STEPS.map(([step, label]) => (
                <li key={step} className="flex items-center gap-2">
                  <CreateStepIcon state={progress[step]} />
                  {label}
                </li>
              ))}
            </ol>
          ) : null}
          {error ? <Hint tone="danger">{error}</Hint> : null}
          <Button variant="primary" onClick={() => void create()} loading={progress !== null} disabled={!settled || privateBlocked || guard.disabledReason !== null} title={guard.disabledReason ?? undefined}>
            {mustBePrivate ? `Sign & create private ${normalized ?? 'repository'}` : `Sign & create ${normalized ?? 'the repository'}`}
          </Button>
        </>
      )}
    </>
  )
}

// ---------------------------------------------------------------------------
// 3. Storage
// ---------------------------------------------------------------------------

/** The storage choice's name → what the Action gets, given the saved profiles. */
export function storageChoice(name: string | null, profiles: readonly StorageProfile[]): MirrorStorage | null {
  if (name === null) return null
  if (name === PLATFORM_PROFILE) return PLATFORM_STORAGE
  const p = profiles.find((x) => x.name === name)
  return p ? mirrorStorageOf(p) : { ok: false, reason: `The storage profile ${name} is no longer in this browser. Pick storage again.` }
}

/** Which price applies to the storage named `name`, and what it is called beside that price. */
export function storagePricing(name: string | null, profiles: readonly StorageProfile[]): { kind: 'bucket' | 'platform'; label: string } {
  if (name === PLATFORM_PROFILE) return { kind: 'platform', label: 'Dash Platform' }
  const p = profiles.find((x) => x.name === name)
  if (p === undefined) return { kind: 'bucket', label: CHOICE_LABELS.bucket }
  return { kind: 'bucket', label: tileOf(p) === 'pinata' ? 'Pinata' : `${p.name} (your bucket)` }
}

/** The line that opens a folded part of a step. */
const foldClass = 'w-fit cursor-pointer text-anvil-600 hover:text-anvil-900 coarse:inline-flex coarse:min-h-11 coarse:items-center dark:text-anvil-300 dark:hover:text-anvil-50'

function optionClass(selected: boolean): string {
  return cn('flex items-start gap-2.5 rounded-md border p-3 text-dense', selected ? 'border-forge-500 bg-forge-500/5' : 'border-anvil-200 dark:border-anvil-750')
}

/** Options that connect new storage here, before it is a saved profile. */
const NEW_PINATA = '\0pinata'
const NEW_BUCKET = '\0bucket'

/**
 * Where the mirror keeps the code, priced at the choice: the picked option shows its total, the
 * other choice is folded into "Compare". Pinata is the default when nothing is saved here, and
 * connects in place; a saved profile is picked as before (an IPFS pin first, then a bucket).
 */
export function StorageStep({ storage, mirrorCost, initial, onDone }: { storage: StorageConfigState; mirrorCost: MirrorCostState; initial: string | null; onDone: (name: string) => void }): JSX.Element {
  const { config, needsUnlock, storable } = storage
  const profiles = (config?.profiles ?? []).filter((p) => p.settings.kind !== 'platform')
  const hasPinata = profiles.some((p) => tileOf(p) === 'pinata')
  const usable = profiles.filter((p) => mirrorStorageOf(p).ok)
  // A pasted-key tab cannot keep storage settings: Platform is the one choice it can complete.
  const fallback = (usable.find((p) => p.settings.kind.startsWith('ipfs')) ?? usable[0])?.name ?? (!storable ? PLATFORM_PROFILE : hasPinata ? NEW_BUCKET : NEW_PINATA)
  const known = (n: string | null): n is string => n !== null && (n === PLATFORM_PROFILE || n === NEW_PINATA || n === NEW_BUCKET || profiles.some((p) => p.name === n))
  const [chosen, setPicked] = useState<string | null>(initial)
  const picked = known(chosen) ? chosen : fallback
  // A profile saved in the connect form is picked for the mirror at once (not one that merely
  // finished loading).
  const names = config === null ? null : profiles.map((p) => p.name).join('\n')
  const [seen, setSeen] = useState(names)
  if (names !== seen) {
    setSeen(names)
    // Profiles are kept sorted by name: the new one is the name not seen before.
    const added = seen === null || names === null ? undefined : usable.find((p) => !seen.split('\n').includes(p.name))?.name
    if ((picked === NEW_PINATA || picked === NEW_BUCKET) && added !== undefined) setPicked(added)
  }
  const connecting = picked === NEW_PINATA || picked === NEW_BUCKET
  const choice = connecting ? null : storageChoice(picked, config?.profiles ?? [])
  const profile = profiles.find((p) => p.name === picked) ?? null
  const origin = typeof window === 'undefined' ? 'https://forge.dashhq.org' : window.location.origin
  const cors = profile?.settings.kind === 's3' ? { bucket: profile.settings.bucket, ...corsFix(profile.settings.provider, profile.settings.bucket, origin) } : null
  const kind = picked === PLATFORM_PROFILE ? 'platform' : 'bucket'

  const option = (value: string, title: React.ReactNode, note: React.ReactNode, extra?: { disabledReason?: string; testId?: string }): JSX.Element => {
    const selected = picked === value
    return (
      <div key={value} className="space-y-2">
        <label className={cn(optionClass(selected), 'flex-wrap sm:flex-nowrap', extra?.disabledReason !== undefined && 'opacity-70')}>
          <input type="radio" name="mirror-storage" className="mt-0.5 h-4 w-4 shrink-0 accent-forge-700" checked={selected} disabled={extra?.disabledReason !== undefined} onChange={() => setPicked(value)} data-testid={extra?.testId} />
          <span className="min-w-0 flex-1">
            <span className="font-medium">{title}</span> <span className="text-anvil-500 dark:text-anvil-400">{note}</span>
            {extra?.disabledReason !== undefined ? <span className="mt-1 block text-[12px] text-caution-700 dark:text-caution-400">{extra.disabledReason}</span> : null}
          </span>
          {selected ? <span className="basis-full pl-[26px] sm:shrink-0 sm:basis-auto sm:pl-0 sm:text-right" data-testid="mirror-storage-price"><ChoicePrice state={mirrorCost} kind={kind} /></span> : null}
        </label>
        {selected && (value === NEW_PINATA || value === NEW_BUCKET) ? (
          needsUnlock ? (
            <UnlockMore title="Unlock this tab to use your storage settings" testId="mirror-storage-unlock" />
          ) : storable ? (
            <div data-testid="mirror-storage-wizard">
              <StorageWizardView key={value} storage={storage} embedded initialProvider={value === NEW_PINATA ? 'pinata' : null} providerOnly={value === NEW_PINATA} />
            </div>
          ) : (
            <Hint>This tab signs with a pasted key, which cannot keep storage settings. Sign in with your identity to connect {value === NEW_PINATA ? 'Pinata' : 'a bucket'}, or use Dash Platform.</Hint>
          )
        ) : null}
      </div>
    )
  }

  return (
    <>
      <p className="text-dense text-anvil-600 dark:text-anvil-300">Pick where the mirror keeps the code. Pinata or a bucket of your own keeps it off Platform, the cheapest way.</p>
      <fieldset className="space-y-2">
        <legend className="sr-only">Storage for the mirror</legend>
        {profiles.map((p) => {
          const m = mirrorStorageOf(p)
          const test = config?.lastTests[p.name]
          return option(
            p.name,
            <span className="font-mono">{p.name}</span>,
            <>
              {p.settings.kind === 's3' ? `${p.settings.bucket} · ${new URL(p.settings.endpoint).host}` : tileOf(p) === 'pinata' ? 'Pinata · IPFS' : p.settings.kind}
              {test ? ` · ${test.ok ? 'passed its checks' : 'failed some checks'} ${formatDate(test.at)}` : ''}
            </>,
            m.ok ? undefined : { disabledReason: m.reason },
          )
        })}
        {hasPinata || !storable ? null : option(NEW_PINATA, 'Pinata (IPFS)', 'nothing to run · connect with a Pinata API key', { testId: 'mirror-storage-pinata' })}
        {storable ? option(NEW_BUCKET, 'Your own bucket', 'R2, S3, B2, Garage…', { testId: 'mirror-storage-bucket' }) : null}
        {option(PLATFORM_PROFILE, 'Dash Platform', 'nothing to set up · permanent', { testId: 'mirror-storage-platform' })}
      </fieldset>
      {!storable ? <Hint>This tab signs with a pasted key, which cannot keep storage settings. Sign in with your identity to use Pinata or a bucket of your own.</Hint> : null}
      <MirrorCostNotes state={mirrorCost} kind={kind} runnerKey />

      {cors ? (
        <details className="rounded-md border border-anvil-200 p-3 text-dense dark:border-anvil-750" data-testid="mirror-cors">
          <summary className="cursor-pointer font-medium">CORS for {cors.bucket}: needed for the web to read it</summary>
          <p className="my-2 text-[12px] text-anvil-500 dark:text-anvil-400">{cors.where}</p>
          <CopyBlock text={cors.text} label="Copy the CORS policy" />
          <Hint>The Action itself needs no CORS. Readers of the mirror in a browser do. The storage test checks it.</Hint>
        </details>
      ) : null}

      {choice?.ok ? (
        <Button variant="primary" onClick={() => onDone(picked)} data-testid="mirror-storage-use">
          {picked === PLATFORM_PROFILE ? 'Use Dash Platform' : `Use ${picked}`}
        </Button>
      ) : null}
    </>
  )
}

// ---------------------------------------------------------------------------
// 4. The runner key
// ---------------------------------------------------------------------------

export function KeyStep({
  identity,
  github,
  home = github,
  record,
  secret,
  suggestedBudget,
  firstRunDash,
  onMakingChange,
  onWriting,
  onCreated,
  onDone,
}: {
  identity: string
  github: GithubRepo
  /** The repository the Action runs in, which holds its secrets. */
  home?: GithubName
  record: RunnerKeyRecord | null
  /** The budget to start from (more than the default when the mirror stores packs on Platform). */
  suggestedBudget: string
  /** What the first run may need with the chosen storage (its cap: code and releases). */
  firstRunDash?: number
  onMakingChange?: (making: boolean) => void
  /** Told while a key is being registered: its secret exists only once that ends. */
  onWriting?: (writing: boolean) => void
  /** The new key's `dfk1:` value, while this tab holds it (it is never stored). */
  secret: string | null
  onCreated: (record: RunnerKeyRecord, secret: string) => void
  onDone: (record: RunnerKeyRecord) => void
}): JSX.Element {
  // The master key signs this update and the identity's balance pays for it: this browser's own
  // key (its budget, expiry and grants) plays no part, so the write guard does not apply.
  const { createRunnerKey, isLoading, balance } = useAuth()
  const master = useMasterKeyInput(identity, { id: 'runner', fileLabel: 'Identity file for the runner key' })
  // Follows the suggestion (it grows once GitHub's counts arrive) until the person types one.
  const [typedBudget, setBudget] = useState<string | null>(null)
  const budget = typedBudget ?? suggestedBudget
  const [days, setDays] = useState(String(RUNNER_KEY_DEFAULTS.days))
  const [error, setError] = useState<string | null>(null)
  const [opened, setOpened] = useState(false)
  const [keyWay, setKeyWay] = useState<'make' | 'own'>('make')
  useEffect(() => onMakingChange?.(keyWay === 'make'), [keyWay, onMakingChange])

  let credits: bigint | null = null
  let budgetError: string | null = null
  try {
    credits = parseDashAmount(budget)
  } catch (e) {
    budgetError = errorMessage(e)
  }
  const dayCount = Number(days)
  const daysError = Number.isInteger(dayCount) && dayCount >= 1 && dayCount <= 365 ? null : 'from 1 to 365 days'
  const fee = previewCredits(KEY_REGISTER_CREDITS)
  const tooPoor = balance !== null && BigInt(balance) < BigInt(KEY_REGISTER_CREDITS)
  const until = Date.now() + (daysError ? RUNNER_KEY_DEFAULTS.days : dayCount) * DAY_MS

  const create = async (): Promise<void> => {
    if (credits === null || daysError !== null || !master.ready || tooPoor) return
    setError(null)
    onWriting?.(true)
    try {
      const request = { budgetCredits: credits, expiresAt: Date.now() + dayCount * DAY_MS }
      const key = await createRunnerKey(master.take(), request)
      onCreated(
        { keyId: key.keyId, budgetCredits: String(key.limits.total ?? request.budgetCredits), expiresAt: key.limits.expiresAt ?? request.expiresAt, saved: false },
        dfk1(ACTIVE_NETWORK.key, identity, key.keyId, key.wif),
      )
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      onWriting?.(false)
    }
  }

  if (record && secret) {
    return (
      <>
        <p className="flex items-center gap-2 text-dense text-verify-700 dark:text-verify-400">
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden /> <span>Key {record.keyId} is on your identity: {creditsAsDash(Number(record.budgetCredits))} DASH budget<FiatNote dash={creditsToDash(Number(record.budgetCredits))} kind="bound" />, until {formatDate(record.expiresAt)}.</span>
        </p>
        <div className="space-y-1">
          <p className="text-dense font-medium">
            Add this secret to <span className="font-mono [overflow-wrap:anywhere]">{home.owner}/{home.name}</span>, named <span className="font-mono">DASH_FORGE_KEY</span>
          </p>
          <SecretValue label="the DASH_FORGE_KEY value" value={secret} />
          <Hint tone="caution">Shown once: it is not stored in this browser. Copy it into GitHub now. If it is lost, make another.</Hint>
        </div>
        <div className="flex flex-wrap gap-2">
          <LinkButton href={newSecretUrl(home)} primary={!opened} onClick={() => setOpened(true)} testId="mirror-secret-link">
            <ExternalLink className="h-4 w-4" aria-hidden /> Add it on GitHub
          </LinkButton>
          <Button variant={opened ? 'primary' : 'outline'} onClick={() => onDone({ ...record, saved: true })} data-testid="mirror-secret-saved">
            I saved DASH_FORGE_KEY
          </Button>
        </div>
      </>
    )
  }

  return (
    <>
      <p className="text-dense text-anvil-600 dark:text-anvil-300">
        The Action signs with its own spend-capped, expiring key, enforced by Dash Platform.
      </p>
      <fieldset className="flex flex-wrap gap-4">
        <legend className="sr-only">Runner key</legend>
        <label className="flex items-center gap-2 text-dense">
          <input type="radio" name="mirror-key-way" checked={keyWay === 'make'} onChange={() => setKeyWay('make')} className="accent-forge-700" /> Make one here
        </label>
        <label className="flex items-center gap-2 text-dense">
          <input type="radio" name="mirror-key-way" checked={keyWay === 'own'} onChange={() => setKeyWay('own')} className="accent-forge-700" /> Add DASH_FORGE_KEY yourself
        </label>
      </fieldset>
      {keyWay === 'own' ? (
        <div className="space-y-2">
          <Hint>Sign dg in as {shortIdentity(identity)} first. A key of another identity needs its own access to this repo.</Hint>
          <CopyRow text={`dg auth export --new-key --budget ${RUNNER_KEY_DEFAULTS.budgetDash} --expires ${RUNNER_KEY_DEFAULTS.days}d --format dfk1 --reveal-secrets -o runner.dfk1 ${dgNetworkFlags(ACTIVE_NETWORK)}`} label="Copy the dg auth export command" />
          <Hint>The file&apos;s one line is the secret. Paste it as DASH_FORGE_KEY, then delete the file.</Hint>
          <Button variant="outline" onClick={() => onDone({ keyId: -1, budgetCredits: '0', expiresAt: 0, saved: true })}>I added DASH_FORGE_KEY</Button>
        </div>
      ) : (
        <div className="space-y-3">
          <Hint>Signed in with a wallet? Add DASH_FORGE_KEY yourself with dg.</Hint>
          {record && record.keyId >= 0 ? (
            <Hint tone="caution">
              Key {record.keyId} was made earlier and shown once. If it is not saved in GitHub, make another here (key {record.keyId} then signs nothing: nobody holds it).
            </Hint>
          ) : null}
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Field label="Budget (DASH)" htmlFor="runner-budget" hint={<>The most the key can ever spend{credits !== null ? <FiatNote dash={creditsToDash(Number(credits))} kind="bound" /> : null}.{github.private === true ? ' Sized for a small repo, since a private repo\'s size can\'t be read from here. For a large repo, set it higher now: the budget is fixed when the key is made.' : ''}</>}>
                <Input id="runner-budget" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} className="font-mono" autoComplete="off" aria-invalid={budgetError !== null} />
              </Field>
              {budgetError ? <Hint tone="danger">{budgetError}</Hint> : null}
              {firstRunDash !== undefined && firstRunDash > RUNNER_KEY_MAX_DASH ? (
                <Hint tone="caution">
                  This mirror&apos;s first run can need up to about {formatDashAmount(firstRunDash)} DASH<FiatNote dash={firstRunDash} />, more than a key can hold ({RUNNER_KEY_MAX_DASH} DASH). Pick Pinata or a bucket of your own, or do the first copy with dg import.
                </Hint>
              ) : null}
            </div>
            <div>
              <Field label="Expires after (days)" htmlFor="runner-days" hint={`Until ${formatDate(until)}.`}>
                <Input id="runner-days" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} className="font-mono" autoComplete="off" aria-invalid={daysError !== null} />
              </Field>
              {daysError ? <Hint tone="danger">Pick {daysError}.</Hint> : null}
            </div>
          </div>
          {master.element}
          <CostPreview cost={fee} />
          <Hint>The fee registers the key. Its budget is a cap, not a charge. Your master key signs this one update and is not stored.</Hint>
          {tooPoor ? <Hint tone="caution">Your identity&apos;s balance is below the fee. Top it up first.</Hint> : null}
          {master.error ? <Hint tone="danger">{master.error}</Hint> : null}
          {error ? <Hint tone="danger">{error}</Hint> : null}
          <Button variant="primary" loading={isLoading} disabled={!master.ready || credits === null || daysError !== null || tooPoor} onClick={() => void create()}>
            Sign once &amp; create the runner key
          </Button>
        </div>
      )}
    </>
  )
}

// ---------------------------------------------------------------------------
// 5. The workflow file and its secrets
// ---------------------------------------------------------------------------

export function WorkflowStep({
  identity,
  github,
  home = github,
  repoName,
  privateRepo = false,
  repoKeyResult = null,
  storage,
  profile,
  secret,
  runnerKey,
  mirrorCost,
  onDone,
}: {
  identity: string
  github: GithubRepo
  /** The repository the workflow is committed to (the source, or one of the person's own). */
  home?: ActionHome
  repoName: string
  privateRepo?: boolean
  repoKeyResult?: ExportedRepoKey | null
  storage: UsableMirrorStorage
  profile: StorageProfile | null
  secret: string | null
  runnerKey: RunnerKeyRecord | null
  mirrorCost: MirrorCostState
  onDone: () => void
}): JSX.Element {
  // Off by default, as in the Action (`sync: code,releases`) and as its own hint advises
  // (QW4-045): anyone who can open an issue or PR could make a run spend.
  const [collab, setCollab] = useState(false)
  // The cap follows the first run's price (storage, issues and PRs) until the person types one.
  const kind = storage.kind === 'platform' ? 'platform' : 'bucket'
  const [typedCap, setCostCap] = useState<string | null>(null)
  const costCap = typedCap ?? firstRunCap(mirrorCost.cost[kind], collab)
  // Typed by the person, else the build's commit, else the latest on master.
  const [typed, setCommit] = useState<string | null>(null)
  const master = useAsync(() => latestCommit(DASH_FORGE_REPO, 'master'), [], { enabled: BUILD_COMMIT === '' })
  const commit = typed ?? (BUILD_COMMIT || master.data || '')
  const [opened, setOpened] = useState(false)

  const yaml = useMemo(() => {
    try {
      return {
        text: workflowYaml({
          github,
          forgeRepo: `dash://${identity}/${repoName}`,
          network: ACTIVE_NETWORK.network,
          devnetName: ACTIVE_NETWORK.devnetName,
          storage,
          collab,
          costCap,
          commit: commit.trim(),
          privateRepo,
          runner: home,
        }),
        error: null,
      }
    } catch (e) {
      return { text: null, error: errorMessage(e) }
    }
  }, [github, home, identity, repoName, storage, collab, costCap, commit, privateRepo])
  const capError = costCapProblem(costCap)
  const overBudget = capError === null && runnerKey !== null && runnerKey.keyId >= 0 && Number(costCap) * CREDITS_PER_DASH > Number(runnerKey.budgetCredits)
  const secrets = workflowSecrets(storage, privateRepo)
  const repoKeyValue = repoKeyResult?.status === 'ok' ? repoKeyResult.value : null
  const valueOf = (name: string): string | null => {
    switch (name) {
      case 'DASH_FORGE_KEY':
        return secret
      case 'DASH_FORGE_REPO_KEY':
        return repoKeyValue
      case 'S3_ACCESS_KEY_ID':
        return profile?.secrets.accessKeyId ?? null
      case 'S3_SECRET_ACCESS_KEY':
        return profile?.secrets.secretAccessKey ?? null
      case 'PINATA_JWT':
        return profile?.secrets.pinningToken ?? null
      default:
        return null
    }
  }
  const noReleases = privateRepo && storage.kind === 'platform'
  // The runner key was saved in the step before: only what is still missing is asked for.
  const toAdd = secrets.filter((s) => s.name !== 'DASH_FORGE_KEY' || runnerKey?.saved !== true)
  // Until the latest commit is read, the file has none: nothing for the person to fix.
  const yamlError = commit === '' && master.loading ? null : yaml.error
  const problem = capError !== null || overBudget || yamlError !== null
  const [optionsOpen, setOptionsOpen] = useState(false)
  const copies = `${noReleases ? 'code' : 'code and releases'}${collab ? ', issues and pull requests' : ''}`

  return (
    <>
      {toAdd.length > 0 ? (
        <section aria-labelledby="mirror-secrets-title" className="space-y-2">
          <h3 id="mirror-secrets-title" className="text-dense font-medium">
            First, add {toAdd.length === 1 ? 'this secret' : `these ${toAdd.length} secrets`} to {home.owner}/{home.name}
          </h3>
          <p className="text-dense text-anvil-600 dark:text-anvil-300">
            Use exactly {toAdd.length === 1 ? 'this name' : 'these names'}. The first run starts when you commit the workflow, so {toAdd.length === 1 ? 'it' : 'they'} must be there before it.
          </p>
          <ol className="space-y-3" data-testid="mirror-secrets">
            {toAdd.map((s, i) => {
              const v = valueOf(s.name)
              return (
                <li key={s.name} className="space-y-1 text-dense">
                  <p>
                    {i + 1}. Name <span className="font-mono font-medium">{s.name}</span>, value: {s.what}.
                  </p>
                  <CopyRow text={s.name} label={`Copy the name ${s.name}`} />
                  {v !== null ? <SecretValue label={`the ${s.name} value`} value={v} /> : null}
                  {s.name === 'DASH_FORGE_REPO_KEY' ? (
                    <>
                      {repoKeyResult === null ? <Hint>Loading this repository&apos;s encryption key…</Hint> : null}
                      {repoKeyResult?.status === 'locked' ? (
                        <UnlockMore title="Unlock this tab to reveal this repository's encryption key" testId="mirror-repokey-unlock" />
                      ) : null}
                      {repoKeyResult?.status === 'none' ? (
                        <Hint>
                          This browser does not hold your encryption key. Add it in{' '}
                          <Link href={PRIVATE_REPOS_SETTINGS} target="_blank" rel="noopener" className="font-medium text-forge-700 underline dark:text-forge-400">Settings → Members-only and private content</Link> (opens a new tab), then reload this page and unlock it: the value shows here.
                        </Hint>
                      ) : null}
                      {repoKeyResult?.status === 'error' ? <Hint tone="danger">{repoKeyResult.reason}</Hint> : null}
                      {repoKeyResult?.status === 'none' || repoKeyResult?.status === 'error' ? (
                        <RepoKeyExportFallback repo={`${identity}/${repoName}`} github={home} commit={commit.trim()} />
                      ) : null}
                      <Hint>Scoped to this repository only — never exposes your other private repositories. If you rotate this repository&apos;s key later, update this secret.</Hint>
                    </>
                  ) : null}
                </li>
              )
            })}
          </ol>
          <LinkButton href={newSecretUrl(home)} testId="mirror-new-secret">
            <ExternalLink className="h-4 w-4" aria-hidden /> Open New repository secret
          </LinkButton>
          {storage.kind === 's3' ? <Hint>The Action writes with these keys. A token limited to this bucket (Object Read &amp; Write) is enough.</Hint> : null}
        </section>
      ) : null}

      <section aria-labelledby="mirror-workflow-title" className="space-y-3">
        <h3 id="mirror-workflow-title" className="text-dense font-medium">
          {toAdd.length > 0 ? 'Then add the workflow' : 'Add the workflow'}
        </h3>
        <p className="text-dense text-anvil-600 dark:text-anvil-300">
          GitHub opens with the file filled in. Commit it to <span className="font-mono">{home.defaultBranch}</span>: that starts the first copy.
        </p>
        {yaml.text ? (
          <div className="flex flex-wrap gap-2">
            <LinkButton href={newWorkflowUrl(home, home.defaultBranch, yaml.text)} primary={!opened} onClick={() => setOpened(true)} testId="mirror-create-workflow">
              <GitFork className="h-4 w-4" aria-hidden /> Create this file on GitHub
            </LinkButton>
            <Button variant={opened ? 'primary' : 'outline'} onClick={onDone} data-testid="mirror-workflow-done">
              Done: I committed it
            </Button>
          </div>
        ) : null}
        {yamlError ? <Hint tone="danger">{yamlError}</Hint> : null}
        <details className="text-dense" open={optionsOpen || problem} onToggle={(e) => setOptionsOpen(e.currentTarget.open)} data-testid="mirror-options">
          <summary className={foldClass}>
            Options: {copies}{capError === null ? `, at most ${costCap.trim()} DASH a run` : ''}
          </summary>
          <div className="mt-3 space-y-4">
            <label className="flex items-start gap-2 text-dense">
              <input type="checkbox" className="mt-0.5 h-4 w-4 accent-forge-700" checked={collab} onChange={(e) => setCollab(e.target.checked)} />
              <span>
                Mirror issues and pull requests too
                <span className="block text-[12px] text-anvil-500 dark:text-anvil-400">
                  {privateRepo
                    ? `The daily run copies them, encrypted to members. ${noReleases ? 'Code' : 'Code and releases'} still sync${noReleases ? 's' : ''}.`
                    : 'The daily run copies them. Anyone who opens one makes that run spend, up to the cap. Leave this off for a busy repo. Code and releases still sync.'}
                </span>
                <RecordsPrice state={mirrorCost} kind={kind} />
              </span>
            </label>
            {noReleases ? <Hint>Releases are left out: a private repo&apos;s release files need storage of your own, and on Platform a release with files would leave every run partial.</Hint> : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Field
                  label="Cost cap per run (DASH)"
                  htmlFor="mirror-cost-cap"
                  // Why it is above the Action's own default (QW4-045).
                  hint={<>{github.private === true || mirrorCost.uncounted !== null ? <>A starting guess: {github.private === true ? 'GitHub won’t tell this browser a private repo’s size' : 'GitHub didn’t give this repository’s counts'}. If the first run needs more, it stops safely at the cap (cap_exceeded): raise the cap and run it again. </> : <>Sized for this repository&apos;s first run{collab ? ', issues and PRs included' : ''}, with room for the run&apos;s own estimate, which prices every write high. </>}A run that would spend more stops first{capError === null ? <FiatNote dash={Number(costCap)} kind="bound" /> : null}. Lower it to the Action&apos;s default of {ACTION_COST_CAP} DASH<FiatNote dash={Number(ACTION_COST_CAP)} kind="bound" /> once the mirror is up.</>}
                >
                  <Input id="mirror-cost-cap" inputMode="decimal" value={costCap} onChange={(e) => setCostCap(e.target.value)} className="font-mono" autoComplete="off" aria-invalid={capError !== null} />
                </Field>
                {capError ? <Hint tone="danger">{capError}</Hint> : null}
                {overBudget && runnerKey ? (
                  <Hint tone="caution">
                    More than the runner key&apos;s whole budget of {creditsAsDash(Number(runnerKey.budgetCredits))} DASH<FiatNote dash={creditsToDash(Number(runnerKey.budgetCredits))} kind="bound" />: a run that needs it stops when the key runs out. Make a key with a larger budget in the runner key step.
                  </Hint>
                ) : null}
              </div>
              <div>
                <Field label="Dash Forge commit" htmlFor="mirror-commit" hint={BUILD_COMMIT ? 'The commit this site was built from.' : 'The latest on master. Pin one you have reviewed.'}>
                  <Input id="mirror-commit" value={commit} onChange={(e) => setCommit(e.target.value)} className="font-mono text-[12px]" spellCheck={false} autoComplete="off" />
                </Field>
                {master.error && commit === '' ? <Hint tone="danger">Could not read the latest commit from GitHub: {master.error}. Paste one.</Hint> : null}
              </div>
            </div>
            <MirrorCostSummary github={github} state={mirrorCost} kind={kind} label={profile ? storagePricing(profile.name, [profile]).label : undefined} records={collab} runnerKey heading="What this mirror costs" />
          </div>
        </details>
        {yaml.text ? (
          <details className="text-dense" data-testid="mirror-file">
            <summary className={foldClass}>See the file, or copy it</summary>
            <div className="mt-3 space-y-2">
              <Hint>
                It goes to <span className="font-mono [overflow-wrap:anywhere]">.github/workflows/forge-mirror.yml</span> in <span className="font-mono [overflow-wrap:anywhere]">{home.owner}/{home.name}</span>.
              </Hint>
              <div data-testid="mirror-yaml">
                <CopyBlock text={yaml.text} label="Copy the workflow file" />
              </div>
              <Hint>
                {privateRepo && PRIVATE_MIRROR_RELEASE === null ? (
                  <>Keep this commit: private mirrors need a release newer than {LATEST_RELEASE}, and there is none yet.</>
                ) : storage.kind === 'ipfs' && PINATA_RELEASE === null ? (
                  <>Keep this commit: Pinata storage needs a release newer than {LATEST_RELEASE}, and there is none yet.</>
                ) : (
                  <>Or use prebuilt binaries: pin a release tag (<span className="font-mono">action@{privateRepo ? PRIVATE_MIRROR_RELEASE : storage.kind === 'ipfs' ? PINATA_RELEASE : LATEST_RELEASE}</span> or later) and remove the <span className="font-mono">install</span> line.</>
                )}
              </Hint>
            </div>
          </details>
        ) : null}
      </section>
    </>
  )
}

/**
 * Exporting the repo key with dg. Until {@link PRIVATE_MIRROR_RELEASE}, `dg repo keys export` is
 * only in a source build, which still reports the last release's version: run it by its cargo path
 * so a released dg on PATH does not shadow it.
 */
function RepoKeyExportFallback({ repo, github, commit }: { repo: string; github: GithubName; commit: string }): JSX.Element {
  const fromSource = PRIVATE_MIRROR_RELEASE === null
  const rev = /^[0-9a-f]{40}$/.test(commit) ? ` --rev ${commit}` : ''
  const lines = [
    `${fromSource ? '~/.cargo/bin/dg' : 'dg'} repo keys export ${repo} --reveal-secrets -o repo.dfrk1 ${dgNetworkFlags(ACTIVE_NETWORK)}`,
    `gh secret set DASH_FORGE_REPO_KEY --repo ${github.owner}/${github.name} < repo.dfrk1`,
    'rm repo.dfrk1',
  ].join('\n')
  return (
    <details className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="mirror-repokey-dg">
      <summary className="w-fit cursor-pointer hover:text-anvil-700 coarse:inline-flex coarse:min-h-11 coarse:items-center dark:hover:text-anvil-200">
        Or export it with dg
      </summary>
      <div className="mt-1 space-y-1">
        {fromSource ? (
          <>
            <p>Needs dg built from source, at the commit the workflow pins:</p>
            <CopyRow text={`cargo install --locked --git https://github.com/${DASH_FORGE_REPO.owner}/${DASH_FORGE_REPO.name}${rev} dg`} label="Copy the cargo install command" />
            <p>
              Needs Rust 1.98+ and protoc 25+ (<Link href={DOCS.building} className="underline">Building from source</Link>).
            </p>
          </>
        ) : (
          <p>Needs dg {PRIVATE_MIRROR_RELEASE} or later.</p>
        )}
        <CopyBlock text={lines} label="Copy the dg export commands" />
      </div>
    </details>
  )
}

// ---------------------------------------------------------------------------
// 6. Waiting for the first mirror run
// ---------------------------------------------------------------------------

const POLL_MS = 10_000
/** GitHub allows 60 anonymous requests an hour: one every 75 s leaves room for the page's others. */
const RUN_POLL_MS = 75_000

/**
 * The workflow's newest run since `since`, polled until one succeeds (a failed run can be re-run,
 * or a fixed workflow committed); null until one is seen. A hidden tab does not ask.
 */
function useActionRun(home: GithubName, since: number, enabled: boolean): { run: ActionRun | null; stopped: boolean } {
  const [run, setRun] = useState<ActionRun | null>(null)
  const [stopped, setStopped] = useState(false)
  useEffect(() => {
    if (!enabled) return
    let stop = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async (): Promise<void> => {
      if (typeof document === 'undefined' || !document.hidden) {
        try {
          const latest = await latestActionRun(home, since)
          if (stop) return
          setRun(latest)
          if (latest?.status === 'completed' && latest.conclusion === 'success') return
        } catch (e) {
          if (stop) return
          if (e instanceof ActionRunRateLimited) {
            setStopped(true)
            return
          }
        }
      }
      if (!stop) timer = setTimeout(() => void poll(), RUN_POLL_MS)
    }
    void poll()
    return () => {
      stop = true
      if (timer) clearTimeout(timer)
    }
    // A new object for the same repository must not restart the polling.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [home.owner, home.name, since, enabled])
  return { run, stopped }
}

/** The GitHub run, in a line: queued, running, or how it ended. */
function RunLine({ run, now }: { run: ActionRun | null; now: number }): JSX.Element {
  if (run === null) return <Hint>On GitHub: no run yet.</Hint>
  if (run.status !== 'completed') {
    return <Hint>On GitHub: {run.status === 'in_progress' ? `running for ${minutes(now - run.createdAt)}` : 'queued'}. The first run builds Dash Forge&apos;s tools for about 10 minutes, then copies.</Hint>
  }
  return <Hint tone="ok">On GitHub: the run finished. Checking Platform for the copy.</Hint>
}

/** How long after the first copy the page still says how long setup took. */
const JUST_MIRRORED_MS = 10 * 60_000

function minutes(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s >= 172_800) return `${Math.floor(s / 86_400)} days`
  if (s >= 3_600) return `${Math.floor(s / 3_600)} h ${String(Math.floor((s % 3_600) / 60)).padStart(2, '0')} min`
  return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`
}

export function WaitStep({
  sdk,
  forge,
  identity,
  github,
  home = github,
  repo,
  progress,
  onBaseline,
  onMirrored,
  onRestart,
}: {
  sdk: EvoSDK | null
  forge: ForgeIds
  identity: string
  github: GithubRepo
  /** The repository the Action runs in. */
  home?: ActionHome
  repo: { repoId: string; name: string }
  progress: MirrorProgress
  /** No baseline was read before the workflow could run: the first check here is it. */
  onBaseline: (refsBefore: string) => void
  onMirrored: (at: number) => void
  onRestart: () => void
}): JSX.Element {
  const { unlockScope } = useAuth()
  const [now, setNow] = useState(Date.now())
  const [refs, setRefs] = useState<{ branches: number; tags: number } | null>(null)
  // The repository already had refs, and none has changed yet.
  const [unchanged, setUnchanged] = useState(0)
  const [needsUnlock, setNeedsUnlock] = useState(false)
  const [noKeyInBrowser, setNoKeyInBrowser] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mirroredAt = progress.mirroredAt
  const before = progress.refsBefore
  const isPrivateDest = progress.repo?.visibility === 'private' || github.private === true
  const followsSource = !sameGithubName(home, github)
  // A private source's Action runs in that private repository: GitHub shows its runs to members only.
  const runsHidden = github.private === true || home.hidden === true
  const actionRun = useActionRun(home, progress.startedAt, refs === null && progress.mirroredAt === null && !runsHidden)

  // The newest run ended without a copy: what stopped it is in its log.
  const failed = actionRun.run?.status === 'completed' && actionRun.run.conclusion !== 'success' ? actionRun.run : null

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    if (!sdk) return
    let stop = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async (): Promise<void> => {
      try {
        const result = await readMirrorRefs(sdk, forge, ACTIVE_NETWORK.network, identity, repo)
        if (!result) throw new Error(`${repo.name} was not found on Platform`)
        if (stop) return
        setError(null)
        if (result.refs === null) {
          setNeedsUnlock(result.locked)
          setNoKeyInBrowser(!result.locked && result.keyState === 'none')
          return
        }
        setNeedsUnlock(false)
        setNoKeyInBrowser(false)
        const all = result.refs
        const fp = result.visibility === 'private' ? await privateRefsFingerprint(all) : refsFingerprint(all)
        if (stop) return
        if (before === null) {
          // Take what is there now as the starting point, and wait for a change from it.
          onBaseline(fp)
          return
        }
        if (fp !== '' && fp !== before) {
          setRefs({ branches: branchesOf(all).length, tags: tagsOf(all).length })
          if (mirroredAt === null) onMirrored(Date.now())
          return
        }
        setUnchanged(all.length)
      } catch (e) {
        if (!stop) setError(errorMessage(e))
      }
      if (!stop) timer = setTimeout(() => void poll(), POLL_MS)
    }
    void poll()
    return () => {
      stop = true
      if (timer) clearTimeout(timer)
    }
    // Poll once per repo; `onMirrored` and `mirroredAt` only record the first sighting.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sdk, forge, identity, repo.name, repo.repoId, before, unlockScope])

  const href = `/repo/?owner=${encodeURIComponent(identity)}&name=${encodeURIComponent(repo.name)}`
  // Seen live once, it stays so: a return visit never waits for a first copy again.
  if (refs !== null || mirroredAt !== null) {
    return (
      <div className="space-y-3" data-testid="mirror-live">
        <h2 className="flex items-center gap-2 text-prose text-verify-700 dark:text-verify-400">
          <CheckCircle2 className="h-5 w-5" aria-hidden /> Your mirror is live
        </h2>
        <p className="text-dense text-anvil-600 dark:text-anvil-300">
          {refs !== null
            ? `${plural(refs.branches, 'branch', 'branches')} and ${plural(refs.tags, 'tag')} of github.com/${github.owner}/${github.name} are on Dash Platform, signed by your identity.`
            : `github.com/${github.owner}/${github.name} is copied to ${repo.name}.`}
          {mirroredAt !== null && progress.startedAt > 0 && now - mirroredAt < JUST_MIRRORED_MS ? ` Set up in ${minutes(mirroredAt - progress.startedAt)}, from opening this page to the first mirrored push.` : ''}
        </p>
        <p className="text-dense text-anvil-600 dark:text-anvil-300">{followsSource ? `The mirror follows github.com/${github.owner}/${github.name} every hour.` : 'Push anything to GitHub: the mirror follows on every push, issue and release, and reconciles daily.'}</p>
        <div className="flex flex-wrap gap-2">
          <Link href={href} className={linkButtonClass(true)}>
            Open {repo.name}
          </Link>
          <LinkButton href={editWorkflowUrl(home)} testId="mirror-edit-workflow">
            <ExternalLink className="h-4 w-4" aria-hidden /> Edit the workflow
          </LinkButton>
          <Button variant="ghost" onClick={onRestart}>
            Mirror another repository
          </Button>
        </div>
        {refs === null && error !== null ? <Hint>Couldn’t check it just now: {error}. Trying again.</Hint> : null}
        <Hint>The workflow file on GitHub sets what is copied, where the code is stored and the spending cap.</Hint>
      </div>
    )
  }
  return (
    <div className="space-y-3" data-testid="mirror-waiting">
      {noKeyInBrowser ? (
        <>
          <p className="text-dense">
            This browser does not hold your encryption key, so it cannot watch <span className="font-mono">{repo.name}</span>&apos;s private branches here.
          </p>
          <Hint>Watch the first run on GitHub Actions, then clone or check the repository with dg once it finishes.</Hint>
        </>
      ) : failed !== null ? (
        <div className="space-y-1" data-testid="mirror-run-failed">
          <p role="status" className="text-dense font-medium">The run on GitHub stopped before it copied anything here</p>
          <p className="text-dense text-anvil-600 dark:text-anvil-300">
            Open the run to see why, fix it, then press <span className="font-medium">Re-run jobs</span> there. This page follows the new run.
          </p>
        </div>
      ) : (
        <>
          <p className="flex items-center gap-2 text-dense">
            <Loader2 className="h-4 w-4 animate-spin text-forge-600" aria-hidden /> Waiting for the first copy to reach <span className="font-mono">{repo.name}</span>…
          </p>
          {runsHidden ? null : actionRun.stopped ? <Hint>GitHub isn&apos;t telling this browser how the run is going. Open it to check: a first run takes about 10 minutes.</Hint> : <RunLine run={actionRun.run} now={now} />}
          <Hint>
            Checking Platform every {POLL_MS / 1000} s{progress.startedAt > 0 ? `, ${minutes(now - progress.startedAt)} since you opened this page` : ''}. You can close this page: it picks up here.
          </Hint>
        </>
      )}
      {sdk === null ? <Hint>Connecting to Dash Platform…</Hint> : null}
      {needsUnlock ? <UnlockMore title="Unlock this tab to watch this private repository's branches" testId="mirror-wait-unlock" /> : null}
      {unchanged > 0 ? (
        <Hint>
          {repo.name} already had {plural(unchanged, 'ref')}, and none has changed yet. If it already matches GitHub, the run has nothing new to push: check it on GitHub.
        </Hint>
      ) : null}
      {error ? <Hint tone="caution">Last check failed: {error}. Trying again.</Hint> : null}
      <div className="flex flex-wrap gap-2">
        <LinkButton href={failed?.htmlUrl ?? workflowRunsUrl(home)} primary={failed !== null} testId="mirror-runs-link">
          <ExternalLink className="h-4 w-4" aria-hidden /> {failed !== null ? 'Open the run on GitHub' : 'Watch the run on GitHub'}
        </LinkButton>
        {noKeyInBrowser ? (
          <Link href={href} className={linkButtonClass(false)}>
            Open {repo.name}
          </Link>
        ) : null}
      </div>
      <details key={failed === null ? 'waiting' : 'failed'} open={failed !== null} className="text-dense">
        <summary className={foldClass}>{failed !== null ? 'What the log may say' : 'The run failed?'}</summary>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-[12px] text-anvil-600 dark:text-anvil-300">
          <li>
            <span className="font-mono">DASH_FORGE_KEY is empty</span>: the secret is missing or misnamed. <a href={newSecretUrl(home)} target="_blank" rel="noopener noreferrer" className="underline">Add it</a>, then re-run the job.
          </li>
          {isPrivateDest ? (
            <li>
              <span className="font-mono">E306</span> or <span className="font-mono">E310</span>: add or update the <span className="font-mono">DASH_FORGE_REPO_KEY</span> secret from the set-up step (or run <span className="font-mono">dg repo keys export</span>), then re-run the job.
            </li>
          ) : null}
          <li>
            <span className="font-mono">cap_exceeded</span>: the first run needs more than the cost cap. Raise <span className="font-mono">cost-cap</span> in the workflow and run it again from the Actions tab.
          </li>
          <li>A storage error: check the bucket&apos;s keys and endpoint with the storage test in Settings → Storage.</li>
        </ul>
      </details>
    </div>
  )
}

const CLI_STORAGE_LABELS: Readonly<Record<MirrorCliStorage, string>> = { pinata: 'Pinata', bucket: 'Your own bucket', platform: 'Dash Platform' }
const CLI_STORAGE_NOTES: Readonly<Record<MirrorCliStorage, string>> = { pinata: 'IPFS, nothing to run', bucket: 'R2, S3, B2, Garage…', platform: 'nothing to set up · permanent' }

/** Where dg import puts the code, the picked option priced beside it. */
function CliStorageChoice({ value, state, onChange }: { value: MirrorCliStorage; state: MirrorCostState; onChange: (storage: MirrorCliStorage) => void }): JSX.Element {
  return (
    <fieldset className="space-y-2" data-testid="mirror-cli-storage">
      <legend className="mb-1 text-dense">Where the code goes</legend>
      {MIRROR_CLI_STORAGES.map((s) => (
        <label key={s} className={cn(optionClass(value === s), 'flex-wrap sm:flex-nowrap')}>
          <input type="radio" name="mirror-cli-storage" className="mt-0.5 h-4 w-4 shrink-0 accent-forge-700" checked={value === s} onChange={() => onChange(s)} />
          <span className="min-w-0 flex-1">
            <span className="font-medium">{CLI_STORAGE_LABELS[s]}</span> <span className="text-anvil-500 dark:text-anvil-400">{CLI_STORAGE_NOTES[s]}</span>
          </span>
          {value === s ? <span className="basis-full pl-[26px] sm:shrink-0 sm:basis-auto sm:pl-0 sm:text-right" data-testid="mirror-storage-price"><ChoicePrice state={state} kind={s === 'platform' ? 'platform' : 'bucket'} /></span> : null}
        </label>
      ))}
    </fieldset>
  )
}

/** Shared by the public CLI path and the ready card's existing, owner-qualified repo. */
export function CliStep({ github, settings, onSettings, ownerId, privateDest }: {
  github: GithubRepo
  settings: MirrorCliSettings
  onSettings: (settings: MirrorCliSettings) => void
  ownerId?: string
  privateDest?: boolean
}): JSX.Element {
  const isPrivateDest = privateDest === true || github.private === true
  let nameError: string | null = null
  try {
    normalizeRepoName(settings.name)
  } catch (e) {
    nameError = errorMessage(e)
  }
  const capError = cliCostCapProblem(settings.cap)
  const mirrorCost = useMirrorCost(github)
  const kind = settings.storage === 'platform' ? 'platform' : 'bucket'
  const estimate = importerEstimate(mirrorCost.cost[kind], settings.collab)
  const capBelow = capError === null && !mirrorCost.loading && Number(settings.cap) < estimate
  const Heading = ownerId ? 'h4' : 'h3'
  const commands = nameError === null && capError === null ? mirrorCliCommands({ github, ...settings, ownerId }) : null
  const alias = upstreamAliasPath(github.owner, github.name)
  return (
    <div className="space-y-4" data-testid="mirror-cli">
      <fieldset className="space-y-3">
        <legend className="mb-2 text-dense font-medium">Settings</legend>
        <Field label="Forge repo name" htmlFor="mirror-cli-name">
          <Input id="mirror-cli-name" value={settings.name} readOnly={ownerId !== undefined} onChange={(e) => onSettings({ ...settings, name: e.target.value })} className="font-mono" autoCapitalize="off" autoComplete="off" spellCheck={false} aria-invalid={nameError !== null} />
        </Field>
        {nameError ? <Hint tone="danger">{nameError}</Hint> : null}
        <CliStorageChoice value={settings.storage} state={mirrorCost} onChange={(storage) => onSettings({ ...settings, storage })} />
        <label className="flex items-start gap-2 text-dense">
          <input type="checkbox" checked={settings.collab} onChange={(e) => onSettings({ ...settings, collab: e.target.checked })} className="mt-1 accent-forge-700" />
          <span>
            Issues and pull requests too
            <span className="block text-[12px] text-fg-muted">
              {isPrivateDest
                ? 'Takes longer and costs more on a busy repo. Encrypted to this private repository’s members.'
                : 'Takes longer and costs more on a busy repo. Every issue, comment and review becomes a permanent public copy.'}
            </span>
            <RecordsPrice state={mirrorCost} kind={kind} />
          </span>
        </label>
        <Field label="Spending cap (DASH)" htmlFor="mirror-cli-cap" hint={<>dg shows the estimate and asks before it writes. It stops before spending more than this{capError === null ? <FiatNote dash={Number(settings.cap)} kind="bound" /> : null}.</>}>
          <Input id="mirror-cli-cap" value={settings.cap} onChange={(e) => onSettings({ ...settings, cap: e.target.value })} inputMode="decimal" className="font-mono" autoComplete="off" aria-invalid={capError !== null} />
        </Field>
        {capError ? <Hint tone="danger">{capError}</Hint> : null}
        {capBelow ? (
          <Hint tone="caution">
            Below dg&apos;s estimate for this mirror on {settings.storage === 'platform' ? 'Platform' : 'your own storage'}, about {formatDashAmount(estimate)} DASH<FiatNote dash={estimate} />: dg import would stop before it starts.
          </Hint>
        ) : null}
        <MirrorCostSummary github={github} state={mirrorCost} kind={kind} label={CLI_STORAGE_LABELS[settings.storage]} records={settings.collab} />
      </fieldset>
      {commands ? (
        <>
          <section className="space-y-2" aria-label="Install and sign in">
            <Heading className="text-dense font-medium">a. Once: install and sign in</Heading>
            <p className="text-dense">You need dg and git-remote-dash (<Link href={DOCS.install} className="underline">install</Link>), and the GitHub CLI, signed in.</p>
            {ownerId ? <Hint>Sign dg in as {shortIdentity(ownerId)} to fill this repo.</Hint> : null}
            <CopyRow text={commands.login} label="Copy the dg sign-in command" />
            <Hint>Scan its QR code with your Dash wallet. With dg v0.2.0 or no wallet, add --mnemonic to type your 12 words. New to Dash? <code>{commands.newIdentity}</code> makes an identity.</Hint>
            <CopyRow text={commands.githubLogin} label="Copy the GitHub sign-in command" />
          </section>
          <section className="space-y-2" aria-label="Copy the repo">
            <Heading className="text-dense font-medium">{commands.createPrivate ? 'b. Create a private Forge repo, then copy' : 'b. Copy it'}</Heading>
            {commands.createPrivate ? (
              <>
                <CopyRow text={commands.createPrivate} label="Copy the private repo create command" />
                <Hint>Create the private Forge repository first. A private GitHub source is never mirrored into a public Forge repo.</Hint>
              </>
            ) : null}
            {commands.storage.length > 0 ? (
              <>
                <Hint>
                  {settings.storage === 'pinata'
                    ? <>Once: point dg at Pinata. At <span className="font-mono">dg storage add</span>, name it pinata, pick IPFS: Pinata and paste a Pinata JWT (Pinata → API Keys → New Key).</>
                    : <>Once: point dg at your bucket. <span className="font-mono">dg storage add</span> asks for its details (<Link href={DOCS.storage} className="underline">guide</Link>); then use the profile name you gave it.</>}
                </Hint>
                {commands.storage.map((c, i) => <CopyRow key={c} text={c} label={i === 0 ? 'Copy the storage add command' : 'Copy the storage use command'} />)}
              </>
            ) : (
              <Hint>Without storage of its own (dash.storage), dg import stores the code on Platform.</Hint>
            )}
            <CopyRow text={commands.copy} label="Copy the import command" />
            <Hint>{ownerId ? <>dg import writes into {settings.name} and replaces its branches and tags to match GitHub.</> : <>If you already have a repo with this name, dg import writes into it and replaces its branches and tags.</>}</Hint>
          </section>
          <section className="space-y-2" aria-label="Bring it up to date">
            <Heading className="text-dense font-medium">c. Bring it up to date</Heading>
            <p className="text-dense">Run the same command again. It copies only what changed, and costs nothing when nothing changed. To run it on a schedule, see <Link href={DOCS.mirrorKeepInSync} className="underline">Keep it in sync</Link>.</p>
          </section>
          {isPrivateDest ? (
            <p className="text-dense">dg prints the private repo&apos;s address when it&apos;s done.</p>
          ) : (
            <p className="text-dense">dg prints the repo&apos;s address when it&apos;s done. Copies with the GitHub name also appear at <Link href={alias} className="break-all text-forge-700 underline dark:text-forge-400">{alias}</Link>.</p>
          )}
        </>
      ) : null}
    </div>
  )
}

export function ReadyCard({ identity, github, repo, storage = 'pinata', onSetup }: {
  identity: string
  github: GithubRepo
  repo: { name: string; visibility?: 'public' | 'private' }
  /** The storage picked for this mirror, as dg names its kind. */
  storage?: MirrorCliStorage
  onSetup: () => void
}): JSX.Element {
  const mirrorCost = useMirrorCost(github)
  // Follows the saved pick (storage settings can open after this card) until one is picked here.
  const [chosen, setSettings] = useState<{ collab: boolean; cap: string | null; storage: MirrorCliStorage | null }>({ collab: false, cap: null, storage: null })
  const picked = chosen.storage ?? storage
  const settings: MirrorCliSettings = { name: repo.name, collab: chosen.collab, storage: picked, cap: chosen.cap ?? cliFirstRunCap(mirrorCost.cost[picked === 'platform' ? 'platform' : 'bucket'], chosen.collab) }
  return (
    <li className="space-y-4 rounded-lg border border-verify/30 bg-white p-4 dark:bg-anvil-900" data-testid="mirror-ready">
      <h2 className="text-prose">Your Forge repo is ready</h2>
      <div className="flex flex-wrap gap-2">
        <Link href={`/repo/?owner=${encodeURIComponent(identity)}&name=${encodeURIComponent(repo.name)}`} className={linkButtonClass(true)}>Open {repo.name}</Link>
        <Button variant="outline" onClick={onSetup}>Set up the Action</Button>
      </div>
      <h3 className="text-dense font-medium">Fill it now from the command line</h3>
      <CliStep github={github} settings={settings} onSettings={(next) => setSettings({ collab: next.collab, storage: next.storage === settings.storage ? chosen.storage : next.storage, cap: next.cap === settings.cap ? chosen.cap : next.cap })} ownerId={identity} privateDest={repo.visibility === 'private'} />
    </li>
  )
}
