/**
 * Repo home view-model (view glue) — composes the reads a repo page needs into one shape.
 *
 * The cold home view is size-independent: resolve the repo (its forge-core `repo` document),
 * read its current config + default branch, resolve refs, and read the
 * O(1) star count. The root tree / README ride the browse plane (locator) and are loaded
 * separately so the header can paint immediately.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'

import { NETWORKS, type Network } from '../constants'
import { hexToBase64 } from '../sdk'
import {
  branchesOf,
  configBundleOf,
  keepOwner,
  ownerGuess,
  ownerLabel,
  publicRefKey,
  readConfigBundle,
  readRefs,
  readRepoChrome,
  readRepoChromeById,
  readRepoChromeByLabel,
  readStarCount,
  refsFromRows,
  resolveAnyRepo,
  resolveOwner,
  repoKey,
  tagsOf,
  type ChromeTimelines,
  type RepoAddressParams,
  type RepoChrome,
  type RepoConfig,
  type RepoRef,
  type RepoTimelines,
  type ResolvedRef,
  type RepoDoc,
} from '../repo'
import { normalizeRepoName } from '../rules/v2'
import { isHiddenRepo } from './curation'
import { homographSafe, prefetchDpnsNames, seedFromDomains } from './dpns'
import { pageReadsDone } from '../page-reads'
import { isPublicRef } from './refs'
import { noteRepoGateways } from './storage-status'
import type { HomeStage } from './home-progress'
import type { PrivateSession } from '../repo/private-session'
import type { LetterReading } from '../repo/private-content'
import { membersOnlyRefsExist, readMembersRefs } from '../repo/members-branches'

/** Backend descriptor for the repo header badge / clone box. */
export interface BackendInfo {
  readonly mode: number
  /** Where the pack bytes live, by the config's backend mode; the badge shows it and draws its icons from it. */
  readonly kind: 'platform' | 'ipfs' | 's3' | 'https' | 'mixed'
  readonly uris: readonly string[]
}

/** `backendMode` 0..4, in order; any other mode reads as Platform. */
const BACKEND_KINDS = ['platform', 'ipfs', 's3', 'https', 'mixed'] as const

/** Describe a repo backend from its config for the badge + clone box. */
export function backendInfo(config: RepoConfig | null): BackendInfo {
  const mode = config?.backendMode ?? 0
  return { mode, kind: BACKEND_KINDS[mode] ?? 'platform', uris: config?.backendUris ?? [] }
}

/** Everything the repo header + rail render (excludes browse-plane tree/README). */
export interface RepoHome {
  readonly repo: RepoRef
  /** The `repo` document (description, display name, topics, fork). */
  readonly v2: RepoDoc
  /** The repo description (the `repo` document's). */
  readonly description: string
  readonly config: RepoConfig | null
  readonly defaultBranch: string
  readonly branches: readonly ResolvedRef[]
  readonly tags: readonly ResolvedRef[]
  /** `null` when the count read failed — rendered as unknown, never as a false 0. */
  readonly starCount: number | null
  readonly backend: BackendInfo
  /** A private repo: how this viewer reads it (set by the repo scaffold). */
  readonly private?: PrivateAccess
  /**
   * A public repo with members-only content, read by a signed-in member: how they read it (set by
   * the repo scaffold; absent for everyone else). With `member`, `repo.lane` holds the session.
   */
  readonly lane?: MembersAccess
  /**
   * A signed-in viewer's members access is still being read (a public repo): what the page says
   * to a reader who can't open members-only content waits, so a member never sees an outsider's
   * text first.
   */
  readonly laneLoading?: true
  /**
   * `branches` holds only the default branch and `tags` nothing: a home read for a page that
   * shows no other ref (an issue or PR list, {@link RepoHomeRefs}). A page that lists refs reads
   * its own home.
   */
  readonly refsPartial?: true
  /**
   * The refs are still being read (`loadRepoHome`'s `early`): an issue or PR list's home, shown while
   * its default branch's history reads (`branches` and `tags` are empty; nothing that needs a tip
   * reads from it), or the repo home's, whose default branch is in `branches` while the others read.
   */
  readonly refsPending?: true
  /** With `refsPending`: the read of the other refs failed, and the page says so where it lists them. */
  readonly refsFailed?: true
  /**
   * A public repo: whether it has members-only ref updates (`members-branches.ts`), which anyone
   * may know, never how many (DESIGN §10). Absent when this read did not see the ref rows.
   */
  readonly membersOnlyRefs?: boolean
  /**
   * A member's members-only refs were folded into `branches` and `tags` (each `audience:
   * 'members'`): how many members-only updates they could not open, and how many narrower
   * branches they hold no key for (`noAccess`: "A branch you don't have access to", never named;
   * `null`: their branch keys couldn't be read; `members-branches.ts`).
   */
  readonly membersRefs?: { readonly unreadable: number; readonly noAccess: number | null }
  /**
   * This build does not show the repo (`curation.json`, docs/hosted-curation.md): the home holds
   * only what the `repo` document says, and the repo scaffold shows "Not shown on this site"
   * instead of any page. Finding the repo by `(owner, name)` reads its page chrome in one request
   * (counts, refs, config), which is dropped unrendered; no browse index, further timeline or
   * content is read for it.
   */
  readonly hidden?: true
}

/** The home of a repo this build hides: its document, and nothing of what was read to find it. */
function hiddenHome(repo: RepoRef, v2: RepoDoc): RepoHome {
  return { repo, v2, description: '', config: null, defaultBranch: v2.defaultBranch ?? 'main', branches: [], tags: [], starCount: null, backend: backendInfo(null), hidden: true }
}

/**
 * Which refs a home resolves: `all` (every branch and tag), or `default` (the default branch
 * alone, when the repo's ref updates are past one page: the issue and PR lists, which show no
 * other ref, then skip reading the whole history, 8 requests on the dash mirror), or `first` (every
 * ref, the default branch told first: the repo home, which opens on that branch).
 */
export type RepoHomeRefs = 'all' | 'default' | 'first'

/**
 * How the viewer reads a private repo: `signed-out` and `outsider` see only what is public
 * (`ux-dx-spec.md` §6.3), `no-key` is a member whose browser holds no encryption key yet,
 * `locked` a member whose tab resumed a signing-only session (unlock to read), `bot` a Bot (never
 * given the key), and
 * `member` reads through its decryption session (`repo.session`).
 */
export type PrivateAccess =
  | { readonly access: 'signed-out' | 'outsider' | 'no-key' | 'locked' | 'bot' }
  | { readonly access: 'member'; readonly session: PrivateSession }

/**
 * How a signed-in member reads a public repo's members-only content: `none`, it has none (nobody
 * turned it on); `no-key`, their browser holds no encryption key; `locked`, the tab resumed
 * signing-only; `no-key-shared`, no maintainer has shared the key with them yet (E311, a member
 * added by an older client: a maintainer's Repair shares it); `bot`, a Bot, never given the key; `member`, they read it through
 * their members-key session (`repo.lane`); `former`, a member removed since who still holds key
 * shares of earlier epochs: they read what was written under those (DESIGN §12 item 6, as `dg`),
 * through the same session, and write nothing members-only. Never changes the public config,
 * branches or packs.
 */
export type MembersAccess =
  | { readonly access: 'none' | 'no-key' | 'locked' | 'no-key-shared' | 'bot' }
  | { readonly access: 'member' | 'former'; readonly session: PrivateSession }

/**
 * A member's view of a public repo's members-only content: the plain {@link RepoHome} with the
 * members-key session on `repo.lane` (only the content gate reads it). Its config, default
 * branch, branches, tags and backend are the public ones, untouched (DESIGN §4.1 acceptance).
 */
export function withMembersSession(home: RepoHome, session: PrivateSession, access: 'member' | 'former' = 'member'): RepoHome {
  return { ...home, repo: { ...home.repo, lane: session }, lane: { access, session } }
}

/**
 * A member's home with their members-only branches and tags folded in (`members-branches.ts`): each
 * listed beside the public ones with `audience: 'members'` and its real tip, so the branch list,
 * the ref switcher and the code pages reach them. The public refs stay exactly what everyone reads.
 */
export async function withMembersRefs(sdk: EvoSDK, home: RepoHome): Promise<RepoHome> {
  const lane = home.repo.lane
  if (lane === undefined || home.repo.visibility !== 'public' || home.repo.published === lane) return home
  const refs = await readMembersRefs(sdk, home.repo, lane)
  return {
    ...home,
    branches: [...home.branches.filter(isPublicRef), ...refs.branches],
    tags: [...home.tags.filter(isPublicRef), ...refs.tags],
    membersOnlyRefs: home.membersOnlyRefs === true || refs.branches.length + refs.tags.length + refs.unreadable > 0,
    membersRefs: { unreadable: refs.unreadable, noAccess: refs.noAccess },
  }
}

/**
 * `home` for a reader with a letter reader (`letter-session.ts`): on `repo.letters`, which only
 * the content gate reads; it opens the specific-people documents that name this reader.
 */
export function withLetterReader(home: RepoHome, letters: LetterReading): RepoHome {
  return { ...home, repo: { ...home.repo, letters } }
}

/**
 * A member's view of a private repo: the plain {@link RepoHome} re-read through `session` (the
 * decrypted config timeline, refs grouped by their decrypted names). Lives in memory only.
 */
export async function loadPrivateHome(sdk: EvoSDK, home: RepoHome, session: PrivateSession): Promise<RepoHome> {
  const repo: RepoRef = { ...home.repo, session }
  const refs = await readRefs(sdk, repo, undefined, Promise.resolve(session.configHistory))
  const config = session.config ?? home.config
  return {
    ...home,
    repo,
    config,
    defaultBranch: session.config?.defaultBranch ?? 'main',
    branches: branchesOf(refs),
    tags: tagsOf(refs),
    backend: backendInfo(config),
    private: { access: 'member', session },
  }
}

/**
 * Resolve + compose a repo home view-model from its route address (`owner`, `name`, and an
 * optional `?repo=` pin). Returns null if nothing resolves. `found` is told the repo as
 * soon as its document is read, before the refs: a code page starts its browse index then, so
 * the two run side by side instead of one after the other (L-15). `onStage` is told each step
 * as it starts, for the loading view.
 */
export async function loadRepoHome(
  sdk: EvoSDK,
  params: RepoAddressParams & { readonly network: Network },
  found?: (repo: RepoRef) => void,
  {
    refs = 'all',
    onStage,
    early,
  }: {
    readonly refs?: RepoHomeRefs
    readonly onStage?: (stage: HomeStage) => void
    /**
     * With `refs: 'default'`: told a public repo's home without its refs (`refsPending`) as soon as
     * its config is in, when the default branch needs a read of its own, so a page that shows no
     * ref (the issue and PR lists) can start its reads then rather than after that branch's history.
     * With `refs: 'first'`: told the home with that branch once it is read, before every other ref is.
     */
    readonly early?: (home: RepoHome) => void
  } = {},
): Promise<RepoHome | null> {
  const onResolved = (repo: RepoRef): void => {
    onStage?.('refs')
    found?.(repo)
  }
  // One composite resolves the repo and reads its chrome: by `(owner, name)`, or, for a `?repo=`
  // pin (every in-app link carries one), by the pinned id, so a link to a repo since renamed (or
  // whose name now names another repo) costs that one request too.
  const forge = NETWORKS[params.network].v2
  const name = normalizeRepoName(params.name)
  if (forge !== null && name !== null) {
    onStage?.('owner')
    // A pinned repo is still read the plain way when the chrome read fails (a refused composite
    // whose plain fallback could not read the stars, say): `undefined` below.
    const readChromeOf = (ownerId: string): Promise<RepoChrome | null | undefined> =>
      params.repoId
        ? readRepoChromeById(sdk, forge, ownerId, params.repoId, name, params.network).catch(() => undefined)
        : readRepoChrome(sdk, forge, ownerId, name, params.network)
    // A repeat visit reads the repo under the identity the name last resolved to while the name is
    // resolved again: the read is used only when the two agree.
    const guess = ownerGuess(params.network, params.owner)
    const ahead = guess === null ? null : readChromeOf(guess)
    ahead?.catch(() => undefined)
    // A first visit reads name, repo and chrome in one request while the name is resolved: used,
    // like the guess, only when it found the repo of the identity the name resolves to.
    const label = guess === null ? ownerLabel(params.owner) : null
    const byLabel = label === null ? null : readRepoChromeByLabel(sdk, forge, homographSafe(label), name, params.network).catch(() => null)
    const ownerId = await resolveOwner(sdk, params.owner)
    keepOwner(params.network, params.owner, ownerId)
    if (ownerId === null) return null
    onStage?.('repo')
    const names = byLabel === null ? undefined : prefetchDpnsNames(sdk, [ownerId], params.network)
    const led = await byLabel
    const chrome = led != null && led.repo.ownerId === ownerId && (!params.repoId || led.repo.repoId === params.repoId) ? led : await (ahead !== null && ownerId === guess ? ahead : readChromeOf(ownerId))
    if (chrome === null) return null
    if (chrome !== undefined) {
      if (isHiddenRepo(chrome.repo.repoId, chrome.repo.ownerId)) return hiddenHome(chrome.repo, chrome.doc)
      if (chrome.ownerDomains === null) await names
      else seedFromDomains(params.network, [ownerId], chrome.ownerDomains)
      if (chrome.read !== null) {
        onResolved(chrome.repo)
        const { read } = chrome
        if (refs === 'default' && !read.whole) {
          const listed = await listHome(chrome, read, chrome.repo.visibility === 'public' ? early : undefined)
          if (listed !== null) return listed
        }
        if (refs === 'first' && early !== undefined && !read.refsWhole) {
          const first = await listHome(chrome, read)
          if (first !== null) {
            early({ ...first, refsPending: true })
            // The other refs (every ref update of the repo) would share the connection with its files.
            await pageReadsDone({ of: 'content', maxMs: OTHER_REFS_AFTER_MS })
          }
        }
        return homeFromTimelines(chrome, await read.all())
      }
      return composeHome(sdk, chrome.repo, chrome.doc, onResolved, chrome.starCount)
    }
  }
  onStage?.('repo')
  const resolved = await resolveAnyRepo(sdk, params)
  if (resolved === null) return null
  if (isHiddenRepo(resolved.repo.repoId, resolved.repo.ownerId)) return hiddenHome(resolved.repo, resolved.doc)
  return composeHome(sdk, resolved.repo, resolved.doc, onResolved)
}

/** How long the repo home's other branches and tags wait for the files it shows first. */
const OTHER_REFS_AFTER_MS = 20_000

/** A public repo's home from its chrome read and complete timelines (no further request). */
function homeFromTimelines(chrome: RepoChrome, timelines: RepoTimelines): RepoHome {
  const { config, history } = configBundleOf(chrome.repo, timelines.config)
  return { ...homeOf(chrome, config, refsFromRows(chrome.repo, timelines.refUpdate, timelines.protectedRefUpdate, history)), membersOnlyRefs: membersOnlyRefsExist(timelines) }
}

/**
 * A public repo's home for a page that shows no ref but the default branch ({@link RepoHomeRefs}
 * `default`), without reading on the timelines it does not need (the pack list): the config, and
 * every ref when the composite held them whole, else the default branch alone, from that one ref's
 * history (one equality read per ref-update type whose page came back full), not every ref's. Null
 * when the default branch does not resolve (an empty repo, a fork whose default was never pushed):
 * the full home decides what to show then.
 */
async function listHome(chrome: RepoChrome, read: ChromeTimelines, early?: (home: RepoHome) => void): Promise<RepoHome | null> {
  const { config, history } = configBundleOf(chrome.repo, await read.config())
  if (!read.refsWhole) early?.({ ...homeOf(chrome, config, []), refsPartial: true, refsPending: true })
  if (read.refsWhole) {
    const rows = await read.refs()
    return { ...homeOf(chrome, config, refsFromRows(chrome.repo, rows.refUpdate, rows.protectedRefUpdate, history)), membersOnlyRefs: membersOnlyRefsExist(rows) }
  }
  const refName = `refs/heads/${config?.defaultBranch ?? chrome.doc.defaultBranch ?? 'main'}`
  const rows = await read.ref(hexToBase64(publicRefKey(refName)))
  const branch = refsFromRows(chrome.repo, rows.refUpdate, rows.protectedRefUpdate, history).find((r) => r.refName === refName)
  if (branch === undefined || branch.state.state === 'unborn') return null
  return { ...homeOf(chrome, config, [branch]), refsPartial: true }
}

function homeOf(chrome: RepoChrome, config: RepoConfig | null, refs: readonly ResolvedRef[]): RepoHome {
  const { repo, doc: v2 } = chrome
  noteRepoGateways(repoKey(repo), 'config', config?.backendUris ?? [])
  return {
    repo,
    v2,
    description: v2.description,
    config,
    defaultBranch: config?.defaultBranch ?? v2.defaultBranch ?? 'main',
    branches: branchesOf(refs),
    tags: tagsOf(refs),
    starCount: chrome.starCount,
    backend: backendInfo(config),
  }
}

/** The home of a resolved repo, read with plain queries (a private repo, or one pinned by `?repo=`). */
async function composeHome(
  sdk: EvoSDK,
  repo: RepoRef,
  v2: RepoDoc,
  onResolved?: (repo: RepoRef) => void,
  knownStars?: number,
): Promise<RepoHome> {
  onResolved?.(repo)

  // One config query serves both the current config and the history readRefs folds with. The
  // public gateway the owner advertises (`config.backend.uris`, `https://<gw>/ipfs/`) reaches the
  // node holding this repo's IPFS content: noted the moment the config lands, so a browse index
  // prefetched alongside (`onResolved`) tries it first too.
  const bundlePromise = readConfigBundle(sdk, repo).then((bundle) => {
    noteRepoGateways(repoKey(repo), 'config', bundle.config?.backendUris ?? [])
    return bundle
  })
  const [{ config }, refs, starCount] = await Promise.all([
    bundlePromise,
    readRefs(sdk, repo, undefined, bundlePromise.then((b) => b.history)),
    knownStars ?? readStarCount(sdk, repo.forge, repo.repoId).catch(() => null),
  ])
  return {
    repo,
    v2,
    description: v2.description,
    config,
    defaultBranch: config?.defaultBranch ?? v2.defaultBranch ?? 'main',
    branches: branchesOf(refs),
    tags: tagsOf(refs),
    starCount,
    backend: backendInfo(config),
  }
}
