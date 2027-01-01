'use client'

/**
 * Clone box (`ux-dx-spec.md` §5.4): the `dash://owner/name` remote with copy, the git and dg
 * commands as tabs (the Dash remote first and recommended), and a .zip of the shown ref built in
 * the browser. Each command sits on one line that scrolls sideways, on phones too.
 *
 * An HTTPS clone URL shows only when the build names an optional forge-gateway
 * (`NEXT_PUBLIC_GATEWAY_URL`, `lib/gateway.ts`): `dash://` stays first, the HTTPS URL is labelled
 * with who runs it, and "verify" checks the gateway's refs against the ones this page proved.
 */

import { useId, useRef, useState } from 'react'
import Link from 'next/link'
import { Check, ChevronDown, Copy, Download, TerminalSquare } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { onTabListKeyDown } from '@/components/ui/tablist'
import { useBrowseReader } from '@/hooks/use-browse-reader'
import type { RepoAddress } from '@/hooks/use-query-param'
import { ACTIVE_NETWORK } from '@/lib/constants'
import { cn, errorMessage } from '@/lib/utils'
import { useCopy } from '@/hooks/use-copy'
import { saveBytes } from '@/lib/view/release-download'
import { GATEWAY, GatewayRefusal, gatewayCloneUrl, verifyGateway, type GatewayCheck, type GatewayConfig, type ProvedRef } from '@/lib/gateway'
import { formatBytes, isPublicRef, plural, selectedTip, tipOidOf, type RepoHome, type SelectedRef } from '@/lib/view'
import { dgNetworkFlags, INSTALL_COMMAND, repoCommands } from '@/lib/view/repo-commands'
import { resolveTip } from '@/lib/view/tip'
import { repoKey } from '@/lib/repo'
import { DOCS } from '@/lib/docs-links'
import {
  compressInWorker,
  planArchive,
  readZipFiles,
  substituteFiles,
  type ArchiveRefs,
  storedSize,
  ZIP_MAX_BYTES,
  zipFileName,
  ZipTooLargeError,
  type ZipProgress,
} from '@/lib/view/zip'

const ROW_LABEL = 'text-[11px] font-medium uppercase tracking-wide text-anvil-500 dark:text-anvil-400'

const HELP_LINK = 'hit-area font-medium text-forge-700 underline underline-offset-2 hover:text-forge-800 dark:text-forge-400 dark:hover:text-forge-300'

/** The two ways to clone a public repo where the build names a gateway: one command shows at a time. */
type CloneWay = 'dash' | 'git'
const CLONE_WAYS: readonly { readonly key: CloneWay; readonly label: string }[] = [
  { key: 'dash', label: 'Dash remote' },
  { key: 'git', label: 'Plain git' },
]

/** `folded`: starts as its one-line header, which opens it (phones). `highlight`: Copy is the page's main action. */
export function CloneBox({ home, addr, selected, folded = false, highlight = false }: { home: RepoHome; addr: RepoAddress; selected: SelectedRef; folded?: boolean; highlight?: boolean }): JSX.Element {
  const cmd = repoCommands(addr.owner, addr.name)
  const [installing, setInstalling] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [open, setOpen] = useState(!folded)
  const gateway = GATEWAY !== null && home.repo.visibility === 'public' ? GATEWAY : null
  const moreId = useId()
  const bodyId = useId()
  const waysId = useId()
  const [way, setWay] = useState<CloneWay>('dash')
  const panel = (key: CloneWay) =>
    gateway === null ? {} : { role: 'tabpanel', id: `${waysId}-${key}-panel`, 'aria-labelledby': `${waysId}-${key}`, hidden: way !== key }
  const title = (
    <>
      <TerminalSquare className="h-3.5 w-3.5 text-anvil-500 dark:text-anvil-400" aria-hidden /> Clone
    </>
  )

  const install = (
    <button type="button" onClick={() => setInstalling(true)} className={HELP_LINK}>
      Install
    </button>
  )

  return (
    <section
      aria-label="Clone"
      data-testid="clone-box"
      className="min-w-0 rounded-lg border border-anvil-200 bg-white dark:border-anvil-750 dark:bg-anvil-900"
    >
      {folded ? (
        <h2 className="text-dense font-medium">
          <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-controls={bodyId} data-testid="clone-toggle" className="flex w-full items-center gap-1.5 px-3 py-2 coarse:min-h-11">
            {title}
            <ChevronDown className={cn('ml-auto h-3.5 w-3.5 text-anvil-500 transition-transform dark:text-anvil-400', open && 'rotate-180')} aria-hidden />
          </button>
        </h2>
      ) : (
        <div className="flex items-center justify-between px-3 py-2">
          <h2 className="flex items-center gap-1.5 text-dense font-medium">{title}</h2>
        </div>
      )}
      <div id={bodyId} hidden={!open} className="space-y-2.5 border-t border-anvil-200 p-3 dark:border-anvil-800">
        {gateway !== null ? (
          <div role="tablist" aria-label="Clone with" onKeyDown={onTabListKeyDown} className="flex rounded-md border border-anvil-300 p-0.5 dark:border-anvil-700">
            {CLONE_WAYS.map(({ key, label }) => (
              <button
                key={key}
                type="button"
                role="tab"
                id={`${waysId}-${key}`}
                aria-selected={way === key}
                aria-controls={`${waysId}-${key}-panel`}
                tabIndex={way === key ? 0 : -1}
                onClick={() => setWay(key)}
                data-testid={`clone-way-${key}`}
                className={cn(
                  'flex-1 rounded px-2 py-1 text-[12px] coarse:min-h-11',
                  way === key
                    ? 'bg-anvil-200 font-medium text-anvil-900 dark:bg-anvil-800 dark:text-anvil-50'
                    : 'text-anvil-600 hover:text-anvil-900 dark:text-anvil-300 dark:hover:text-anvil-50',
                )}
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}
        <div {...panel('dash')}>
          <CommandBox text={cmd.gitClone} what="git clone command" highlight={highlight} />
          <p className="mt-1.5 text-[12px] text-anvil-600 dark:text-anvil-300">
            {gateway !== null ? 'Verified from Dash Platform, no server. ' : null}Needs git-remote-dash · {install}
          </p>
        </div>
        {gateway !== null ? (
          <div {...panel('git')}>
            <GatewayRow key={home.repo.repoId} gateway={gateway} home={home} addr={addr} highlight={highlight} />
          </div>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ZipDownload home={home} addr={addr} selected={selected} />
          <button
            type="button"
            onClick={() => setMoreOpen((o) => !o)}
            aria-expanded={moreOpen}
            aria-controls={moreId}
            data-testid="clone-more"
            className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-[12px] font-medium text-anvil-600 hover:bg-anvil-100 hover:text-anvil-900 coarse:min-h-11 coarse:px-2.5 dark:text-anvil-300 dark:hover:bg-anvil-800 dark:hover:text-anvil-50"
          >
            More options
            <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', moreOpen && 'rotate-180')} aria-hidden />
          </button>
        </div>
        <div id={moreId} hidden={!moreOpen} className="space-y-3 border-t border-anvil-100 pt-3 dark:border-anvil-850" data-testid="clone-more-panel">
          <div className="space-y-1">
            <p className={ROW_LABEL}>Remote URL</p>
            <CommandBox text={cmd.remote} what="clone URL" />
          </div>
          <div className="space-y-1">
            <p className={ROW_LABEL}>dg CLI</p>
            <CommandBox text={cmd.dgClone} what="dg repo clone command" />
          </div>
          <p className="text-[12px] text-anvil-500 dark:text-anvil-400" data-testid="clone-default-branch">
            Checks out <span className="font-mono">{home.defaultBranch}</span>.
          </p>
        </div>
      </div>
      <InstallSheet open={installing} onClose={() => setInstalling(false)} />
    </section>
  )
}

const COPY_HIGHLIGHTED = 'bg-forge-700 text-white hover:bg-forge-800'
const COPY_PLAIN =
  'border-l border-anvil-300 bg-white text-anvil-700 hover:bg-anvil-100 hover:text-anvil-900 dark:border-anvil-700 dark:bg-anvil-900 dark:text-anvil-200 dark:hover:bg-anvil-800 dark:hover:text-anvil-50'

/**
 * A command on one line that scrolls sideways rather than wrapping mid-id, with a Copy button
 * that says when it copied. `what` completes the button's name for screen readers; `highlight`
 * makes Copy the page's main action.
 */
export function CommandBox({ text, what, compact = false, highlight = false }: { text: string; what: string; compact?: boolean; highlight?: boolean }): JSX.Element {
  const [copied, copy] = useCopy(text)
  return (
    <span
      className={cn(
        'flex min-w-0 flex-1 items-stretch overflow-hidden rounded-md border border-anvil-300 bg-anvil-50 dark:border-anvil-700 dark:bg-anvil-950',
        compact ? 'text-[12px]' : 'text-dense',
      )}
    >
      <code
        tabIndex={0}
        className={cn(
          'min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-anvil-900 outline-none [scrollbar-width:thin] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-forge-500 dark:text-anvil-100',
          compact ? 'px-1.5 py-0.5' : 'px-2 py-1.5',
        )}
      >
        {text}
      </code>
      <button
        type="button"
        onClick={() => void copy()}
        className={cn(
          'inline-flex shrink-0 items-center gap-1 px-2 font-medium coarse:min-h-11 coarse:px-3',
          highlight ? COPY_HIGHLIGHTED : COPY_PLAIN,
          compact ? 'text-[11px]' : 'text-[12px]',
        )}
      >
        {copied ? <Check className={cn('h-3.5 w-3.5', !highlight && 'text-verify-700 dark:text-verify-400')} aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
        {copied ? 'Copied!' : 'Copy'}
        {copied ? null : <span className="sr-only"> {what}</span>}
      </button>
      <span role="status" className="sr-only">
        {copied ? 'Copied to clipboard' : ''}
      </span>
    </span>
  )
}

/** The refs this page proved, as {@link verifyGateway} compares them. */
export function provedRefs(home: RepoHome): ProvedRef[] {
  // A mirror serves the public lane only: a member's members-only refs are no omission of its.
  return [...home.branches, ...home.tags].filter(isPublicRef).flatMap((r) => {
    const oid = tipOidOf(r)
    if (oid === null) return []
    const s = r.state
    const changedAt = s.state === 'resolved' ? s.createdAt : s.state === 'diverged' ? (s.heads[0]?.createdAt ?? null) : null
    // Without the ref's history only its live tips are known valid: anything else is a mismatch.
    const tipsEver = r.tipsEver ?? (s.state === 'diverged' ? s.heads.map((h) => h.oid) : [oid])
    return [{ name: r.refName, oid, changedAt, tipsEver }]
  })
}

type VerifyState = { kind: 'idle' } | { kind: 'checking' } | { kind: 'done'; check: GatewayCheck } | { kind: 'unreachable' } | { kind: 'refused'; message: string } | { kind: 'error'; message: string }

const short = (oid: string | null): string => (oid === null ? '-' : oid.slice(0, 10))

/**
 * The HTTPS clone URL of the build's gateway, and "verify": the gateway's served refs and
 * manifest against the refs this page proved. A gateway that is down only fails the check.
 */
export function GatewayRow({ gateway, home, addr, highlight = false }: { gateway: GatewayConfig; home: RepoHome; addr: RepoAddress; highlight?: boolean }): JSX.Element {
  const url = gatewayCloneUrl(gateway, addr.owner, addr.name)
  const [state, setState] = useState<VerifyState>({ kind: 'idle' })
  const verify = async (): Promise<void> => {
    setState({ kind: 'checking' })
    const proved = provedRefs(home)
    // A home that resolved only the default branch judges only the refs it proved.
    const names = new Set(proved.map((p) => p.name))
    const inScope = home.refsPartial === true ? (n: string) => names.has(n) : undefined
    try {
      const check = await verifyGateway(url, proved, { repoId: home.repo.repoId, network: ACTIVE_NETWORK.key }, { inScope })
      setState({ kind: 'done', check })
    } catch (e) {
      // A fetch the browser blocked or that never connected (a gateway too old to send CORS headers
      // on its errors, a proxy's error page, the network) is a TypeError with no detail worth showing.
      setState(
        e instanceof TypeError
          ? { kind: 'unreachable' }
          : e instanceof GatewayRefusal
            ? { kind: 'refused', message: e.message }
            : { kind: 'error', message: errorMessage(e) },
      )
    }
  }
  return (
    <div data-testid="gateway-clone">
      <CommandBox text={`git clone ${url}`} what="HTTPS clone command" highlight={highlight} />
      <p className="mt-1.5 text-[12px] text-anvil-600 dark:text-anvil-300">
        Read-only copy on {gateway.label} (centralized) ·{' '}
        <button type="button" onClick={() => void verify()} disabled={state.kind === 'checking'} className={HELP_LINK} data-testid="gateway-verify">
          Verify
        </button>{' '}
        ·{' '}
        <Link href={DOCS.plainGitClone} className={HELP_LINK} aria-label="About plain git clones" data-testid="gateway-about">
          About
        </Link>
      </p>
      <GatewayVerdict state={state} url={url} />
    </div>
  )
}

function GatewayVerdict({ state, url }: { state: VerifyState; url: string }): JSX.Element | null {
  if (state.kind === 'idle') return null
  const base = 'mt-1.5 text-[12px] leading-snug'
  if (state.kind === 'checking') {
    return (
      <p role="status" className={`${base} text-anvil-500 dark:text-anvil-400`}>
        Checking the gateway against Dash Platform…
      </p>
    )
  }
  if (state.kind === 'unreachable' || state.kind === 'refused' || state.kind === 'error') {
    return (
      <p role="status" className={`${base} text-caution-700 dark:text-caution-400`} data-testid="gateway-verdict">
        {state.kind === 'unreachable'
          ? "Couldn't reach the gateway for this repo. One it hasn't copied before can take a minute: try again shortly. The Dash remote doesn't need it."
          : state.kind === 'refused'
            ? `The gateway says: “${state.message}”. The Dash remote doesn't need it.`
            : `The gateway could not be checked (${state.message}). The Dash remote doesn't need it.`}
      </p>
    )
  }
  const { check } = state
  const counts = (v: string) => check.refs.filter((r) => r.verdict === v).length
  const asOf = check.manifest !== null ? ` Its snapshot is from Platform block ${check.manifest.platformHeight}.` : ''
  const odd = check.refs.filter((r) => r.verdict !== 'match').slice(0, 5)
  const tone =
    check.verdict === 'match'
      ? 'text-verify-700 dark:text-verify-400'
      : check.verdict === 'stale'
        ? 'text-caution-700 dark:text-caution-400'
        : 'text-danger-700 dark:text-danger-400'
  const stale = check.refs.filter((r) => r.verdict === 'stale')
  const of = `${stale.length} of ${plural(check.refs.length, 'ref')}`
  const headline =
    check.verdict === 'match'
      ? `Matches Dash Platform: ${plural(counts('match'), 'ref')} checked.`
      : check.verdict === 'stale'
        ? `${
            stale.every((r) => r.served === null)
              ? `The gateway hasn't copied ${of} yet, so plain git misses ${stale.length === 1 ? 'it' : 'them'}.`
              : `The gateway is behind Dash Platform on ${of}, so plain git clones ${stale.some((r) => r.served === null) ? 'an older or incomplete' : 'an older'} copy.`
          } Clone with dash:// for the latest.`
        : 'Does not match Dash Platform: clone with dash:// instead.'
  return (
    <div className={`${base} ${tone} [overflow-wrap:anywhere]`} data-testid="gateway-verdict">
      <div role="status">
        <p>{headline}</p>
        {check.problems.map((p) => (
          <p key={p}>{p}</p>
        ))}
      </div>
      <details className="mt-0.5 text-anvil-500 dark:text-anvil-400" data-testid="gateway-verdict-details">
        <summary className="w-fit cursor-pointer select-none coarse:inline-flex coarse:min-h-11 coarse:items-center">Details</summary>
        {asOf ? <p>{asOf.trim()}</p> : null}
        {odd.length > 0 ? (
          <ul className="mt-0.5 font-mono">
            {odd.map((r) => (
              <li key={r.name}>
                {r.verdict} {r.name.replace(/^refs\/(heads|tags)\//, '')} {short(r.served)} (Platform {short(r.proved)}): {r.why}
              </li>
            ))}
          </ul>
        ) : null}
        <p>
          Full check: <span className="font-mono">dg verify-mirror {url} {dgNetworkFlags(ACTIVE_NETWORK)}</span>
        </p>
      </details>
    </div>
  )
}

/** The repo's tags and branches, as `%(describe)` and `%d` in an export-subst file read them. */
function archiveRefs(home: RepoHome): ArchiveRefs {
  const named = (refs: RepoHome['tags'], prefix: string) =>
    refs.flatMap((r) => {
      const oid = tipOidOf(r)
      return oid === null ? [] : [{ name: r.refName.replace(prefix, ''), oid }]
    })
  return { tags: named(home.tags.filter(isPublicRef), 'refs/tags/'), heads: named(home.branches.filter(isPublicRef), 'refs/heads/') }
}

function ZipDownload({ home, addr, selected }: { home: RepoHome; addr: RepoAddress; selected: SelectedRef }): JSX.Element | null {
  const state = useBrowseReader(home.repo)
  const [progress, setProgress] = useState<ZipProgress | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  // Keyed by ref: another ref may well fit.
  const [tooLargeRef, setTooLargeRef] = useState<string | null>(null)
  const cancel = useRef<AbortController | null>(null)
  const tip = selectedTip(selected)
  if (tip === null) return null

  const busy = progress !== null
  const run = async (): Promise<void> => {
    if (state.kind !== 'ready') return
    const reader = state.reader
    cancel.current = new AbortController()
    setMessage(null)
    setProgress({ phase: 'listing', files: 0, filesTotal: 0, bytes: 0 })
    try {
      // A short pinned id resolved to its commit, and a tag to what it names (L-01, L-32).
      // As `git archive` (QW-026): the tree's export-ignore and export-subst, modes, the commit's time.
      const plan = await planArchive(reader, (await resolveTip(reader, tip, { repoKey: repoKey(home.repo), pinned: selected.pinned !== undefined })).oid)
      const { files } = plan
      const stored = storedSize(files)
      if (stored > ZIP_MAX_BYTES) throw new ZipTooLargeError(stored)
      const entries = await readZipFiles(reader, files, setProgress, cancel.current.signal)
      await substituteFiles(reader, plan, entries, archiveRefs(home), { signal: cancel.current.signal, onProgress: setProgress })
      const name = zipFileName(addr.name, selected.name)
      const prefix = `${name.replace(/\.zip$/, '')}/`
      const rooted: Record<string, Uint8Array> = {}
      const modes: Record<string, number> = {}
      for (const f of files) modes[prefix + f.path] = f.mode
      for (const [path, bytes] of Object.entries(entries)) rooted[prefix + path] = bytes
      const zip = await compressInWorker(rooted, setProgress, cancel.current.signal, { modes, mtime: plan.mtime, comment: plan.commit?.oid ?? null })
      saveBytes(zip, name, 'application/zip')
      setMessage(`Saved ${name} (${formatBytes(zip.length)}, ${plural(files.length, 'file')}, each verified).`)
    } catch (e) {
      if (e instanceof ZipTooLargeError) setTooLargeRef(tip)
      else setMessage(cancel.current?.signal.aborted ? 'Cancelled.' : `The zip could not be built: ${errorMessage(e)}`)
    } finally {
      setProgress(null)
      cancel.current = null
    }
  }

  const label =
    progress === null
      ? null
      : progress.phase === 'listing'
        ? 'Listing files…'
        : progress.phase === 'reading'
          ? `Reading ${progress.files} of ${plural(progress.filesTotal, 'file')} (${formatBytes(progress.bytes)})`
          : progress.phase === 'describing'
            ? 'Describing the commit for export-subst (git describe)…'
            : `Compressing ${formatBytes(progress.bytes)}…`

  const statusText = label ?? message
  return (
    <div>
      {tooLargeRef === tip ? (
        <p className="text-[12px] text-caution-700 dark:text-caution-400">Too large for a browser zip; clone instead.</p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            onClick={() => void run()}
            // The archive can name the repo's tags (export-subst), so it waits for them.
            disabled={busy || state.kind !== 'ready' || home.refsPending === true}
            loading={busy}
            title={state.kind === 'ready' && home.refsPending !== true ? `Download .zip of ${selected.name} (built in your browser, up to ${formatBytes(ZIP_MAX_BYTES)})` : state.kind === 'ready' ? 'Available once the branches and tags load' : 'Available once the code loads'}
            data-testid="zip-download"
          >
            {busy ? null : <Download className="h-3.5 w-3.5" aria-hidden />}
            Download .zip
          </Button>
          {busy ? (
            <button type="button" onClick={() => cancel.current?.abort()} className="text-[12px] underline">
              Cancel
            </button>
          ) : null}
        </div>
      )}
      <p role="status" className={statusText ? 'mt-1 text-[12px] text-anvil-600 dark:text-anvil-300' : 'sr-only'}>
        {statusText ?? ''}
      </p>
    </div>
  )
}

/** The release list: archives, SHA256SUMS and build attestations. */
const RELEASES_URL = 'https://github.com/PastaPastaPasta/dash-forge/releases'
const BUILDING_URL = 'https://github.com/PastaPastaPasta/dash-forge/blob/master/docs/BUILDING.md'

/**
 * Where the CLI comes from (`ux-dx-spec.md` §7.6; `docs/INSTALL.md`). The checksum-verified
 * installer of the latest release leads; building from source (any commit) is folded below it.
 */
function InstallSheet({ open, onClose }: { open: boolean; onClose: () => void }): JSX.Element {
  const link = 'text-forge-700 underline dark:text-forge-400'
  return (
    <Dialog open={open} onClose={onClose} title="Install git-remote-dash and dg" description="Needed for git clone dash://… and pushes.">
      <div className="space-y-3 text-dense">
        <div>
          <h3 className="mb-1 font-medium">Prebuilt binaries (Linux and macOS)</h3>
          <div className="mb-1.5 flex">
            <CommandBox text={INSTALL_COMMAND} what="install command" />
          </div>
          <p className="text-[12px] text-anvil-500 dark:text-anvil-400">
            It downloads the latest release, checks its SHA-256 (and its GitHub attestation when <span className="font-mono">gh</span> is signed in),
            then installs into <span className="font-mono">~/.local/bin</span>. Windows: the .zip on the{' '}
            <a href={RELEASES_URL} target="_blank" rel="noreferrer noopener" className={link}>
              Releases page
            </a>
            .
          </p>
          <p className="mt-1 text-[12px] text-anvil-500 dark:text-anvil-400">
            Sign in for this network with <span className="font-mono">dg auth login {dgNetworkFlags(ACTIVE_NETWORK)}</span>: it records the network as your default. A dg newer than v0.3.2 uses mainnet when nothing is set; v0.3.2 uses testnet.
          </p>
        </div>
        <details>
          <summary className="cursor-pointer font-medium">From source (any OS)</summary>
          <div className="mt-1.5">
          <div className="mb-1.5 flex">
            <CommandBox text="git clone https://github.com/PastaPastaPasta/dash-forge && cd dash-forge" what="source clone command" />
          </div>
          <div className="mb-1.5 flex">
            <CommandBox text="cargo install --locked --path crates/dg && cargo install --locked --path crates/git-remote-dash" what="cargo install command" />
          </div>
          <p className="text-[12px] text-anvil-500 dark:text-anvil-400">
            Needs Rust and protoc 25 or newer (
            <a href={BUILDING_URL} target="_blank" rel="noreferrer noopener" className={link}>
              build guide
            </a>
            ). On Windows, run the same commands in PowerShell.
          </p>
          </div>
        </details>
        <p className="text-[12px] text-anvil-500 dark:text-anvil-400">
          Then check it: <span className="font-mono">dg doctor</span>. Shell completions: <span className="font-mono">dg completions zsh</span>.
        </p>
      </div>
    </Dialog>
  )
}
