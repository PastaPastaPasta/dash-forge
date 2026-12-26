'use client'

/** The mirror's Action setup resumes per identity. CLI settings resume from the URL. */

import Link from 'next/link'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, GitFork, Lock } from 'lucide-react'
import { StepCard, type StepState } from '@/components/mirror/step-card'
import { CliStep, GithubStep, KeyStep, ReadyCard, RepoStep, RightsStep, StorageStep, WaitStep, WorkflowStep, storageChoice, storagePricing } from '@/components/mirror/mirror-steps'
import { Button } from '@/components/ui/button'
import { SignInButton } from '@/components/sign-in-button'
import { UnlockMore } from '@/components/auth/unlock-more'
import { LoadingBlock } from '@/components/ui/states'
import { CostPreview } from '@/components/ui/cost-preview'
import { FiatNote } from '@/components/ui/fiat-note'
import { NotDeployedState, isForgeDeployed } from '@/components/ui/network-badge'
import { useAuth } from '@/contexts/auth-context'
import { useAsync } from '@/hooks/use-async'
import { useSdk } from '@/hooks/use-sdk'
import { useStorageConfig } from '@/hooks/use-storage-config'
import { ACTIVE_NETWORK } from '@/lib/constants'
import { DOCS } from '@/lib/docs-links'
import { previewRepoCreate, repoCreationFirsts, resolveAnyRepoWith } from '@/lib/repo'
import { exportPrivateRepoKey, privateRefsFingerprint, readMirrorRefs, type ExportedRepoKey } from '@/lib/mirror/private-key'
import { errorMessage } from '@/lib/utils'
import { KEY_REGISTER_CREDITS, previewCredits, sumPreviews } from '@/lib/sdk'
import { creditsToDash } from '@/lib/sdk/cost'
import { PLATFORM_PROFILE, tileOf, type StorageProfile } from '@/lib/storage'
import { EMPTY_PROGRESS, clearMirrorProgress, loadMirrorProgress, refsFingerprint, resumed, saveMirrorProgress, withAnswer, type MirrorProgress, type RunnerKeyRecord } from '@/lib/mirror/progress'
import { actionHome, mirrorRepoInput, parseCliStorage, parseGithubRepo, sameGithubName, suggestForgeName, type GithubName, type MirrorCliSettings, type MirrorCliStorage } from '@/lib/mirror/wizard'
import { cliFirstRunCap, firstRunCap, suggestedKeyBudget } from '@/lib/mirror/cost'
import { MirrorCostRail, useMirrorCost } from '@/components/mirror/mirror-cost'
import { creditsAsDash, formatDate } from '@/lib/view/format'

type StepId = 'github' | 'rights' | 'storage' | 'setup' | 'repo' | 'key' | 'workflow' | 'wait' | 'cli'
/** The tasks of the set-up step, in order. */
type SetupTask = 'repo' | 'key' | 'workflow'
const SETUP_TASKS: readonly SetupTask[] = ['repo', 'key', 'workflow']
const isSetupTask = (s: StepId | null): s is SetupTask => s === 'repo' || s === 'key' || s === 'workflow'
const TITLES: Readonly<Record<StepId, string>> = {
  github: 'Which GitHub repository?',
  rights: 'Your right to copy it',
  storage: 'Where the code goes',
  setup: 'Set it up',
  repo: 'Your Forge repository',
  key: 'A runner key for the Action',
  workflow: 'Secrets and the workflow file',
  wait: 'The first copy',
  cli: 'Run it on your computer',
}

/** `cap: null`: sized from the estimate for the chosen storage (a typed or linked cap wins). `storage: null`: Pinata. */
const DEFAULT_CLI: { name: string | null; collab: boolean; cap: string | null; storage: MirrorCliStorage | null } = { name: null, collab: false, cap: null, storage: null }
/** The command-line settings an address carries. */
function cliFrom(params: URLSearchParams | null): typeof DEFAULT_CLI {
  if (params === null) return DEFAULT_CLI
  return { name: params.get('name'), collab: params.get('collab') === '1', cap: params.get('cap'), storage: parseCliStorage(params.get('storage')) }
}
const MIRROR_PARAMS = ['way', 'repo', 'name', 'collab', 'cap', 'storage']

/** Keep Next's router tree intact and tolerate Safari's history write limit. */
function replaceMirrorUrl(url: URL): void {
  const state: unknown = window.history.state
  if (state === null || typeof state !== 'object' || !('__NA' in state)) return
  if (url.href === window.location.href) return
  try {
    window.history.replaceState(state, '', url)
  } catch {
    // The answers still work in memory when the browser refuses an address update.
  }
}

/** The repository a link asks to mirror (`?repo=`), or null when it names none. */
function askedRepo(query: URLSearchParams | null): GithubName | null {
  const text = query?.get('repo')
  if (!text) return null
  try {
    return parseGithubRepo(text)
  } catch {
    return null
  }
}

/** An empty wizard on the way (`?way=`) a link names. */
function startOn(query: URLSearchParams | null, startedAt: number): MirrorProgress {
  const way = query?.get('way')
  return { ...EMPTY_PROGRESS, way: way === 'action' || way === 'cli' ? way : null, startedAt }
}

/** Nothing left to come back to: its first copy landed, or it never got past choosing a source. */
function nothingPending(p: MirrorProgress): boolean {
  return p.mirroredAt !== null || (p.repo === null && p.runnerKey === null)
}

function clearMirrorUrl(): void {
  const url = new URL(window.location.href)
  for (const param of MIRROR_PARAMS) url.searchParams.delete(param)
  replaceMirrorUrl(url)
}

/** Which steps are answered. */
function doneSteps(p: MirrorProgress): Readonly<Record<StepId, boolean>> {
  return {
    github: p.github !== null,
    rights: p.github !== null && p.rightsAcknowledged,
    // A mirror whose Action was left for later (an older page asked) shows its ready card instead.
    setup: p.workflowAdded || (p.actionLater === true && p.repo !== null),
    cli: false,
    repo: p.repo !== null,
    // Picked before the repository now. A repository made earlier with the Action left for later
    // needs no pick until the Action is set up.
    storage: p.storage !== null || (p.repo !== null && p.actionLater === true),
    key: p.runnerKey?.saved === true,
    workflow: p.workflowAdded,
    wait: p.mirroredAt !== null,
  }
}

/** The one-line summary of each answered step. */
function summariesOf(p: MirrorProgress): Partial<Record<StepId, React.ReactNode>> {
  const home = p.github ? actionHome(p.github, p.runner) : null
  return {
    rights: home ? <>The Action runs in <span className="font-mono">{home.owner}/{home.name}</span></> : null,
    setup: p.actionLater ? 'The Action is not set up yet' : 'Repository, runner key and workflow are ready',
    github: p.github ? <span className="font-mono">github.com/{p.github.owner}/{p.github.name}{p.github.private ? ' (private)' : ''}</span> : null,
    repo: p.repo ? <span className="font-mono">{p.repo.name}{p.repo.visibility === 'private' ? ' (private)' : ''}</span> : null,
    storage: p.storage === null && p.repo !== null && p.actionLater === true ? 'Picked when you set up the Action' : storageSummary(p.storage),
    key: keySummary(p.runnerKey),
    workflow: p.workflowAdded ? '.github/workflows/forge-mirror.yml' : null,
  }
}

function storageSummary(storage: string | null): React.ReactNode {
  if (storage === PLATFORM_PROFILE) return 'Dash Platform'
  if (storage) return <span className="font-mono">{storage}</span>
  return null
}

/** The saved storage pick as the command line names its kind (Pinata when none is picked). */
function cliStorageOf(name: string | null, profiles: readonly StorageProfile[]): MirrorCliStorage {
  if (name === PLATFORM_PROFILE) return 'platform'
  const p = profiles.find((x) => x.name === name)
  return p !== undefined && tileOf(p) !== 'pinata' ? 'bucket' : 'pinata'
}

function keySummary(key: RunnerKeyRecord | null): React.ReactNode {
  if (key === null) return null
  // A negative key id: the person added a runner key of their own.
  if (key.keyId < 0) return 'Added by you'
  return <>Key {key.keyId}: {creditsAsDash(Number(key.budgetCredits))} DASH<FiatNote dash={creditsToDash(Number(key.budgetCredits))} kind="bound" /> until {formatDate(key.expiresAt)}</>
}

/** Record a runner key in `identityId`'s saved progress, whatever the page shows now. */
async function saveRunnerKeyFor(identityId: string, runnerKey: RunnerKeyRecord): Promise<void> {
  try {
    const saved = (await loadMirrorProgress(ACTIVE_NETWORK.key, identityId)) ?? { ...EMPTY_PROGRESS, startedAt: Date.now() }
    await saveMirrorProgress(ACTIVE_NETWORK.key, identityId, withAnswer(saved, { runnerKey }))
  } catch {
    /* as update(): the key is on Platform either way; only the resume point is lost */
  }
}

export function MirrorWizard(): JSX.Element {
  const { identity, resuming, signer, unlockScope } = useAuth()
  const { sdk } = useSdk()
  const storage = useStorageConfig()
  const forge = ACTIVE_NETWORK.v2
  const openedAt = useRef(Date.now())
  const [progress, setProgress] = useState<MirrorProgress>(EMPTY_PROGRESS)
  const progressRef = useRef(progress)
  const [loaded, setLoaded] = useState<string | null>(null)
  const [query, setQueryState] = useState<URLSearchParams | null>(null)
  const queryRef = useRef(query)
  const setQuery = useCallback((next: URLSearchParams): void => {
    queryRef.current = next
    setQueryState(next)
  }, [])
  // The repository a link names (GitHub address pages link here) when the saved answers are about
  // another one that is still being set up. Decided once, when those answers load.
  const [otherAsked, setOtherAsked] = useState<GithubName | null>(null)
  const [fresh, setFresh] = useState(0)
  /** A repository or runner key is being written for the setup shown: it must land there. */
  const [writing, setWriting] = useState(false)
  const [cli, setCli] = useState(DEFAULT_CLI)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    setQuery(params)
    setCli(cliFrom(params))
  }, [setQuery])
  const [reopened, setReopened] = useState<StepId | null>(null)
  // The runner key's `dfk1:` value lives only here, in this tab, until it is pasted into GitHub,
  // and only for the identity it was made on.
  const [makingKey, setMakingKey] = useState(true)
  const [made, setMade] = useState<{ identity: string; value: string } | null>(null)
  const [repoKeyState, setRepoKeyState] = useState<{ identity: string; repoId: string; result: ExportedRepoKey } | null>(null)
  const secret = made !== null && made.identity === identity ? made.value : null
  // A sign-out or switch drops the value itself, not only from view: switching back must not
  // bring the last identity's key back. The value of a key that finishes after a switch is
  // never kept (see onCreated).
  const identityRef = useRef(identity)
  identityRef.current = identity
  useEffect(() => {
    setMade(null)
    setRepoKeyState(null)
  }, [identity])

  const show = useCallback((next: MirrorProgress): void => {
    progressRef.current = next
    setProgress(next)
  }, [])

  // Only a signed-out person's picks can carry into their newly signed-in identity.
  const previousIdentity = useRef<string | null>(null)
  useEffect(() => {
    const previous = previousIdentity.current
    previousIdentity.current = identity
    setReopened(null)
    setOtherAsked(null)
    if (previous !== null && previous !== identity) {
      clearMirrorUrl()
      setQuery(new URLSearchParams())
      setCli(DEFAULT_CLI)
    }
    if (identity === null) {
      // Signed out: nothing of the last identity's stays on the page. A GitHub repository
      // checked from here on is the signed-out person's own, and resumes with them.
      setLoaded(null)
      openedAt.current = Date.now()
      show(EMPTY_PROGRESS)
      return
    }
    if (previous !== null) show(EMPTY_PROGRESS)
    setLoaded(null)
    let live = true
    loadMirrorProgress(ACTIVE_NETWORK.key, identity).then(
      (saved) => {
        if (!live) return
        const now = previous === null ? progressRef.current : EMPTY_PROGRESS
        const next = resumed(now, saved, openedAt.current)
        const asked = now.github === null ? askedRepo(queryRef.current) : null
        const other = asked !== null && next.github !== null && !sameGithubName(asked, next.github) ? asked : null
        show(other !== null && nothingPending(next) ? startOn(queryRef.current, openedAt.current) : next)
        if (other !== null && !nothingPending(next)) {
          setOtherAsked(other)
          // The address's settings are for the repository it names, never for the setup shown.
          setCli(DEFAULT_CLI)
        }
        setLoaded(identity)
      },
      () => live && setLoaded(identity),
    )
    return () => {
      live = false
    }
  }, [identity, show, setQuery])

  /** Record an answer (and save it); `keepOpen`: the step a person reopened stays open. */
  const update = useCallback(
    (patch: Partial<MirrorProgress>, keepOpen = false): void => {
      if (!keepOpen) setReopened(null)
      const p = progressRef.current
      const next = { ...withAnswer(p, patch), startedAt: p.startedAt || openedAt.current }
      show(next)
      if (identity !== null) void saveMirrorProgress(ACTIVE_NETWORK.key, identity, next).catch(() => undefined)
    },
    [identity, show],
  )

  const settled = identity === null ? !resuming : loaded === identity
  useEffect(() => {
    if (!settled || query === null || progress.way !== null) return
    const way = query.get('way')
    if (way === 'action' || way === 'cli') update({ way })
  }, [settled, query, progress.way, update])

  const keepAddress = otherAsked !== null
  // The key's secret is shown once, so it is not left behind before it is in GitHub.
  const mayLeave = !writing && (secret === null || progress.runnerKey?.saved === true)
  const finished = progress.way !== 'cli' && progress.mirroredAt !== null
  /** Start on the repository the link names; the saved answers stay until one about it is given. */
  const startAsked = (): void => {
    setMade(null)
    setReopened(null)
    setOtherAsked(null)
    openedAt.current = Date.now()
    setFresh((n) => n + 1)
    setCli(cliFrom(queryRef.current))
    show(startOn(queryRef.current, openedAt.current))
  }

  const mirrorCost = useMirrorCost(progress.github)
  const cliStorage = cli.storage ?? 'pinata'
  const cliSettings: MirrorCliSettings = { ...cli, storage: cliStorage, name: cli.name ?? suggestForgeName(progress.github?.name ?? ''), cap: cli.cap ?? cliFirstRunCap(mirrorCost.cost[cliStorage === 'platform' ? 'platform' : 'bucket'], cli.collab) }
  useEffect(() => {
    // No way chosen yet: a `?repo=` from a GitHub address stays until one is (sign-out clears it).
    if (!settled || query === null || progress.way === null) return
    // A link naming another repository keeps its address until that question is settled.
    if (keepAddress) return
    // The Action path resumes from this identity's saved progress, never from the address.
    if (progress.way === 'action' || progress.github?.private === true) {
      clearMirrorUrl()
      return
    }
    const timer = setTimeout(() => {
      const url = new URL(window.location.href)
      url.searchParams.set('way', 'cli')
      const source = progress.github ? `${progress.github.owner}/${progress.github.name}` : query.get('repo')
      if (source) url.searchParams.set('repo', source)
      if (progress.github !== null || cli.name !== null) url.searchParams.set('name', cliSettings.name)
      url.searchParams.set('collab', cliSettings.collab ? '1' : '0')
      if (cli.cap !== null) url.searchParams.set('cap', cli.cap)
      else url.searchParams.delete('cap')
      if (cli.storage !== null) url.searchParams.set('storage', cli.storage)
      else url.searchParams.delete('storage')
      replaceMirrorUrl(url)
    }, 300)
    return () => clearTimeout(timer)
  }, [settled, query, progress.way, progress.github, keepAddress, cli.name, cli.cap, cli.storage, cliSettings.name, cliSettings.collab])

  const restart = (): void => {
    setMade(null)
    setReopened(null)
    setOtherAsked(null)
    if (identity !== null) void clearMirrorProgress(ACTIVE_NETWORK.key, identity)
    clearMirrorUrl()
    setQuery(new URLSearchParams())
    setCli(DEFAULT_CLI)
    openedAt.current = Date.now()
    show({ ...EMPTY_PROGRESS, startedAt: openedAt.current })
  }

  const firsts = useAsync(() => repoCreationFirsts(sdk!, identity!, forge!.core), [identity ?? '', sdk !== null], { enabled: sdk !== null && identity !== null && forge !== null })

  const done = doneSteps(progress)
  const cliWay = progress.way === 'cli'
  const order: readonly StepId[] = cliWay
    ? ['github', 'cli']
    : ['github', 'rights', 'storage', 'setup', ...(progress.actionLater === true ? [] : (['wait'] as const))]
  const current = (isSetupTask(reopened) ? 'setup' : reopened) ?? order.find((s) => !done[s]) ?? (progress.actionLater === true ? null : 'wait')
  // The set-up task open now: the one reopened, else the first unanswered.
  const task: SetupTask = isSetupTask(reopened) ? reopened : SETUP_TASKS.find((t) => !done[t]) ?? 'workflow'
  const signedIn = identity !== null && loaded === identity

  // For a private destination, unwrap this repository's current write-epoch key in memory when
  // the workflow step is open (never persisted; dropped on identity switch or leaving the step).
  const exportFor = current === 'setup' && task === 'workflow' && signedIn && progress.repo && (progress.repo.visibility === 'private' || progress.github?.private === true) ? progress.repo : null
  useEffect(() => {
    if (exportFor === null || sdk === null || forge === null || signer === null || identity === null) {
      setRepoKeyState(null)
      return
    }
    let live = true
    void (async () => {
      try {
        const resolved = await resolveAnyRepoWith(sdk, forge, { owner: identity, name: exportFor.name, repoId: exportFor.repoId })
        if (!live) return
        if (!resolved) {
          if (identityRef.current === identity) {
            setRepoKeyState({ identity, repoId: exportFor.repoId, result: { status: 'error', reason: 'Could not load this repository from Platform. Export the key with dg below.' } })
          }
          return
        }
        const result = await exportPrivateRepoKey(sdk, signer, resolved.repo, ACTIVE_NETWORK.network)
        if (live && identityRef.current === identity) setRepoKeyState({ identity, repoId: exportFor.repoId, result })
      } catch (e) {
        if (live && identityRef.current === identity) setRepoKeyState({ identity, repoId: exportFor.repoId, result: { status: 'error', reason: errorMessage(e) } })
      }
    })()
    return () => {
      live = false
      setRepoKeyState(null)
    }
  }, [exportFor, sdk, forge, signer, identity, unlockScope])

  // The repository's refs before the workflow can run: the wait step watches for a change.
  const baselineFor = current === 'setup' && task === 'workflow' && signedIn && progress.refsBefore === null ? progress.repo : null
  useEffect(() => {
    if (baselineFor === null || sdk === null || forge === null || identity === null) return
    let live = true
    void (async () => {
      const result = await readMirrorRefs(sdk, forge, ACTIVE_NETWORK.network, identity, baselineFor)
      const fp = result?.refs
        ? result.visibility === 'private'
          ? await privateRefsFingerprint(result.refs)
          : refsFingerprint(result.refs)
        : null
      if (live && fp !== null && progressRef.current.repo?.repoId === baselineFor.repoId) update({ refsBefore: fp }, true)
    })().catch(() => undefined)
    return () => {
      live = false
    }
  }, [baselineFor, sdk, forge, identity, unlockScope, update])

  if (!isForgeDeployed() || forge === null) return <NotDeployedState />

  const stateOf = (s: StepId): StepState => {
    if (s === current) return 'active'
    return done[s] ? 'done' : 'todo'
  }
  const choice = storageChoice(progress.storage, storage.config?.profiles ?? [])
  const profile = storage.config?.profiles.find((p) => p.name === progress.storage) ?? null
  const chosenKind = choice?.ok && choice.kind === 'platform' ? 'platform' : 'bucket'
  const pricing = storagePricing(progress.storage, storage.config?.profiles ?? [])

  // An older page's "Later" is undone here, as its ready card's Set up the Action does.
  const changeSetup = (): void => (progress.actionLater === true ? update({ actionLater: false }) : setReopened(SETUP_TASKS.find((t) => !done[t]) ?? 'workflow'))
  const summaries = summariesOf(progress)
  const firstsOrNone = firsts.data ?? { first: {}, rest: {} }

  const body = (s: StepId): React.ReactNode => {
    if (s === 'github') return <GithubStep key={fresh} initial={progress.github} way={cliWay ? 'cli' : 'action'} prefill={query?.get('repo')} settled={settled} onDone={(github) => {
      setOtherAsked(null)
      const source = `${github.owner}/${github.name}`
      if ((progress.github && source !== `${progress.github.owner}/${progress.github.name}`) ||
        (cliWay && query?.has('repo') && source !== query.get('repo'))) setCli((c) => ({ ...c, name: null }))
      update({ github, ...(progress.way === null ? { way: 'action' as const } : {}) })
    }} />
    if (s === 'cli' && progress.github) return (
      <>
        <CliStep github={progress.github} settings={cliSettings} onSettings={(next) => setCli({ name: next.name, collab: next.collab, storage: next.storage, cap: next.cap === cliSettings.cap ? cli.cap : next.cap })} />
        <div className="space-y-2 border-t border-anvil-100 pt-3 dark:border-anvil-850">
          <button type="button" className="inline-flex items-center text-left text-dense text-forge-700 underline dark:text-forge-400 coarse:min-h-11" onClick={() => update({ way: 'action' })}>Keep it in sync automatically with a GitHub Action instead.</button>
          {mayLeave ? <div><Button variant="ghost" size="sm" onClick={restart}>Start over</Button></div> : null}
        </div>
      </>
    )
    if (!signedIn || progress.github === null) {
      return identity === null ? <SignInGate /> : <p className="text-dense text-anvil-500 dark:text-anvil-400">Opening your progress…</p>
    }
    const gh = progress.github
    const where = actionHome(gh, progress.runner)
    if (s === 'rights') return <RightsStep key={`${gh.owner}/${gh.name}`} github={gh} initialRunner={progress.runner} answered={progress.rightsAcknowledged} onDone={(runner) => update({ rightsAcknowledged: true, runner })} />
    // A step after the rights never opens without the acknowledgement.
    if (!progress.rightsAcknowledged) return null
    switch (s) {
      case 'setup':
        return (
          <ol className="space-y-3" aria-label="Set-up tasks">
            {SETUP_TASKS.map((t, i) => {
              const open = t === task
              const state: StepState = open ? 'active' : done[t] ? 'done' : 'todo'
              return (
                <li key={t} data-testid={`mirror-step-${t}`} data-state={state} aria-current={open ? 'step' : undefined} className="space-y-3">
                  <div className="flex items-start gap-2">
                    <span aria-hidden className={state === 'done' ? 'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-verify-700 text-white' : state === 'active' ? 'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-forge-700 text-[11px] font-semibold text-white' : 'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-anvil-300 text-[11px] text-anvil-500 dark:border-anvil-700 dark:text-anvil-400'}>
                      {state === 'done' ? <Check className="h-3 w-3" /> : String.fromCharCode(97 + i)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <h3 className={state === 'todo' ? 'text-dense text-anvil-500 dark:text-anvil-400' : 'text-dense font-medium'}>{TITLES[t]}</h3>
                      {state === 'done' && summaries[t] ? <div className="break-words text-[12px] text-anvil-600 dark:text-anvil-300">{summaries[t]}</div> : null}
                    </div>
                    {state === 'done' ? <Button variant="ghost" size="sm" onClick={() => setReopened(t)} aria-label={`Change: ${TITLES[t]}`}>Change</Button> : null}
                  </div>
                  {open ? <div className="space-y-4 pl-7">{body(t)}</div> : null}
                </li>
              )
            })}
          </ol>
        )
      case 'repo':
        return <RepoStep sdk={sdk} forge={forge} identity={identity} github={gh} firsts={firstsOrNone} mirrorCost={mirrorCost} pricing={pricing} onWriting={setWriting} onDone={(repo, created) => update(created ? { repo, refsBefore: '' } : { repo })} />
      case 'storage':
        return <StorageStep storage={storage} mirrorCost={mirrorCost} initial={progress.storage} onDone={(name) => update({ storage: name })} />
      case 'key':
        return (
          <KeyStep
            identity={identity}
            github={gh}
            home={where}
            record={progress.runnerKey}
            secret={secret}
            onMakingChange={setMakingKey}
            onWriting={setWriting}
            suggestedBudget={suggestedKeyBudget(firstRunCap(mirrorCost.cost[chosenKind], false))}
            firstRunDash={Number(firstRunCap(mirrorCost.cost[chosenKind], false))}
            onCreated={(runnerKey, value) => {
              if (identityRef.current === identity) {
                setMade({ identity, value })
                update({ runnerKey })
              } else {
                // Finished after a switch or sign-out: the page is someone else's now, so leave it
                // alone. The key is registered on this identity, so its record (never the value)
                // goes into this identity's saved progress.
                void saveRunnerKeyFor(identity, runnerKey)
              }
            }}
            onDone={(runnerKey) => update({ runnerKey })}
          />
        )
      case 'workflow':
        if (progress.repo === null || choice === null) return null
        // A bucket's settings (and the keys to paste) are sealed in the vault: open it first.
        if (progress.storage !== PLATFORM_PROFILE) {
          if (storage.needsUnlock) return <UnlockMore title="Unlock this tab to use your storage settings" testId="mirror-workflow-unlock" />
          if (storage.config === null) return <LoadingBlock label="Opening your storage settings" />
        }
        if (!choice.ok) return <p className="text-dense text-caution-700 dark:text-caution-400">{choice.reason}</p>
        const isPrivate = progress.repo.visibility === 'private' || gh.private === true
        const repoKeyResult = repoKeyState !== null && repoKeyState.identity === identity && repoKeyState.repoId === progress.repo.repoId ? repoKeyState.result : null
        return (
          <WorkflowStep
            identity={identity}
            github={gh}
            home={where}
            repoName={progress.repo.name}
            privateRepo={isPrivate}
            repoKeyResult={repoKeyResult}
            storage={choice}
            profile={profile}
            secret={secret}
            runnerKey={progress.runnerKey}
            mirrorCost={mirrorCost}
            onDone={() => update({ workflowAdded: true })}
          />
        )
      case 'wait':
        if (progress.repo === null) return null
        return (
          <WaitStep
            sdk={sdk}
            forge={forge}
            identity={identity}
            github={gh}
            home={where}
            repo={progress.repo}
            progress={progress}
            onBaseline={(refsBefore) => update({ refsBefore }, true)}
            onMirrored={(at) => update({ mirroredAt: at })}
            onRestart={restart}
          />
        )
    }
  }

  // Already copied once: the mirror comes first, and its answers follow with Change.
  const live = finished && current === 'wait' && signedIn && progress.github !== null && progress.repo !== null

  const repoCost =
    !cliWay && progress.github && !done.repo
      ? previewRepoCreate(mirrorRepoInput(progress.github, suggestForgeName(progress.github.name) || 'x'), firstsOrNone)
      : null
  const keyCost = progress.actionLater === true || !makingKey || done.key || progress.runnerKey?.keyId === -1 ? null : previewCredits(KEY_REGISTER_CREDITS)
  const left = [repoCost, keyCost].filter((c) => c !== null)

  return (
    <div className="mx-auto max-w-5xl">
      <div className="mb-5 flex items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-surface-raised ring-1 ring-inset ring-anvil-200 dark:ring-anvil-700">
          <GitFork className="h-5 w-5 text-fg-muted" aria-hidden />
        </span>
        <div>
          <h1 className="text-xl">Mirror a GitHub repository</h1>
          <p className="max-w-2xl text-dense text-anvil-500 dark:text-anvil-400">
            Keep a copy on Dash Forge that nobody can take down.
          </p>
        </div>
      </div>
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_16rem]">
        <ol className="min-w-0 space-y-3" aria-label="Mirror setup steps">
          {otherAsked !== null && progress.github ? (
            <li className="flex flex-wrap items-center gap-2 rounded-lg border border-anvil-200 bg-white p-3 text-dense dark:border-anvil-800 dark:bg-anvil-900" data-testid="mirror-other-asked">
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                You are still setting up github.com/{progress.github.owner}/{progress.github.name}.
                {cliWay && !mayLeave && !writing ? ' Its runner key is not saved in GitHub yet.' : null}
              </span>
              {mayLeave ? (
                <Button variant="outline" size="sm" onClick={startAsked}>
                  Mirror {otherAsked.owner}/{otherAsked.name} instead
                </Button>
              ) : cliWay && !writing ? (
                <Button variant="outline" size="sm" onClick={() => update({ way: 'action' })}>
                  Continue that setup
                </Button>
              ) : (
                <span className="text-anvil-500 dark:text-anvil-400">{writing ? 'Wait for this step to finish.' : 'Save the runner key in GitHub first.'}</span>
              )}
            </li>
          ) : null}
          {live ? (
            <li className="rounded-lg border border-verify/30 bg-white p-4 dark:bg-anvil-900" data-testid="mirror-step-wait" data-state="done">
              {body('wait')}
            </li>
          ) : null}
          {(live ? order.filter((s) => s !== 'wait') : order).map((s, i) => (
            <StepCard key={s} n={i + 1} id={s} title={TITLES[s]} state={stateOf(s)} summary={summaries[s]} onChange={s === 'wait' ? undefined : s === 'setup' ? changeSetup : () => setReopened(s)}>
              {body(s)}
            </StepCard>
          ))}
          {!cliWay && progress.actionLater === true && signedIn && progress.github && progress.repo && current === null ? (
            <ReadyCard key={progress.repo.repoId} identity={identity} github={progress.github} repo={progress.repo} storage={cliStorageOf(progress.storage, storage.config?.profiles ?? [])} onSetup={() => update({ actionLater: false })} />
          ) : null}
        </ol>
        <aside aria-label={cliWay ? 'What you need' : 'What this writes to Platform'} className="h-fit space-y-3 rounded-lg border border-anvil-200 bg-white p-3 text-dense dark:border-anvil-800 dark:bg-anvil-900 lg:sticky lg:top-20">
            {cliWay ? (
              <>
                <h2 className="text-dense font-medium text-fg-muted">What you need</h2>
                <ul className="space-y-2">
                  <RailItem label="dg and git-remote-dash" note={<><Link href={DOCS.quickStart} className="underline">Install guide</Link></>} />
                  <RailItem label="GitHub CLI (gh)" note="Signed in to read the source." />
                  <RailItem label="A funded identity" note="Estimate shown before writing." />
                </ul>
              </>
            ) : (
              <>
                <h2 className="text-dense font-medium text-anvil-500 dark:text-anvil-400">On Platform</h2>
                <ul className="space-y-2">
                  <RailItem label="Forge repository" note={done.repo ? 'done' : 'repo, maintainer and settings'} />
                  <RailItem label="Runner key" note={done.key ? 'done' : 'required for automatic sync'} />
                  <RailItem label="The mirror itself" note={progress.github ? <MirrorCostRail state={mirrorCost} kind={progress.storage !== null ? pricing.kind : null} label={pricing.label} /> : 'priced once you name the GitHub repository'} />
                </ul>
                {left.length > 0 ? (
                  <div className="space-y-1">
                    <p className="text-[12px] text-anvil-500 dark:text-anvil-400">Setup still to sign here (not the mirror)</p>
                    <CostPreview cost={sumPreviews(left)} />
                  </div>
                ) : null}
              </>
            )}
            {!cliWay && !live ? (
              <button type="button" className="block text-left text-[12px] text-forge-700 underline dark:text-forge-400 coarse:min-h-11" onClick={() => update({ way: 'cli' })} data-testid="mirror-use-cli">
                Use the command line instead
              </button>
            ) : null}
        </aside>
      </div>
    </div>
  )
}

function RailItem({ label, note }: { label: string; note: React.ReactNode }): JSX.Element {
  return (
    <li>
      <span className="block font-medium text-anvil-800 dark:text-anvil-100">{label}</span>
      <span className="block text-[12px] text-anvil-500 dark:text-anvil-400">{note}</span>
    </li>
  )
}

function SignInGate(): JSX.Element {
  return (
    <div className="space-y-2" data-testid="mirror-signin">
      <p className="flex items-center gap-2 text-dense">
        <Lock className="h-4 w-4 text-anvil-500" aria-hidden /> Sign in, or create an identity in this browser, to continue.
      </p>
      <p className="text-[12px] text-anvil-500 dark:text-anvil-400">The mirror is owned by your identity. Setting it up costs a few thousandths of a DASH. Each run is capped.</p>
      <SignInButton label="long" />
    </div>
  )
}
