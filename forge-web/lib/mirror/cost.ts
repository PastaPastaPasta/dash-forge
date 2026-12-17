/**
 * What a whole mirror costs, for each storage choice, from the GitHub repository's own numbers.
 *
 * The wizard used to show only the fee of its current step (creating the repository, or one small
 * push), which people read as the price of the mirror. This prices every part the mirror writes:
 *
 * - the first upload: the code (its pack bytes, on Platform only), every branch and tag, and
 *   every release;
 * - each later push;
 * - with issues and pull requests: one document per issue, PR, conversation comment, review
 *   comment and review, a transition for each closed or merged one, and a label event per label.
 *
 * Rates are the measured later-write charges (`docs/guides/costs.md`, testnet ECON-05) plus the
 * measured per-byte charge for the text each document carries, so the total is what a run is
 * expected to be charged, not the importer's per-write upper bound. {@link firstRunCap} adds the
 * importer's headroom back for a cap a first run fits under.
 *
 * Counts come from GitHub's REST API, anonymously, as the browser already reads the repository:
 * a page of one item and its `Link: rel="last"` count each list. GitHub stops paging a
 * repository's conversation comments at 30,000 ({@link GITHUB_COMMENT_COUNT_CAP}); past that they
 * are counted in windows of 30,000 ({@link countComments}). Reviews have no repository-wide count:
 * they are estimated from the review comments ({@link REVIEWS_PER_REVIEW_COMMENT}).
 */

import { CREDITS_PER_DASH, CREDITS_PER_TEXT_BYTE, PUSH_COST_DASH, estimateChunkCredits } from '../sdk/cost'
import { GITHUB_API, RUNNER_KEY_DEFAULTS, type GithubName } from './wizard'

/** GitHub's own count of a repository's conversation comments stops here. */
export const GITHUB_COMMENT_COUNT_CAP = 30_000

/** The most a runner key's budget can hold (`TOP_UP_MAX_DASH`: one identity update). */
export const RUNNER_KEY_MAX_DASH = 10

/** A mirror whose total reaches this is called expensive before anything is signed. */
export const EXPENSIVE_DASH = 1

/**
 * Measured later-write charges, DASH (`docs/guides/costs.md` "What each action costs", testnet
 * ECON-05; the dash-faucet/2-PR mirror runs agree within their first-write surcharges).
 */
export const MIRROR_RATES = {
  /** An issue with a short body: ~0.00070 later. */
  issue: 0.0007,
  /** A pull request: the issue's charge plus `patch`'s larger base (85M vs 71M credits). */
  pr: 0.00084,
  /** A conversation comment with a short body: ~0.00052 later. */
  comment: 0.00052,
  /** An anchored (review line) comment: ~0.00053 later. */
  reviewComment: 0.00053,
  /** A review: ~0.00040 later on a PR, ~0.00066 a PR's first; most PRs have a few. */
  review: 0.00048,
  /** A close, merge or reopen: 47.3M–56.5M credits. */
  transition: 0.00052,
  /** A label event: 43M–52M credits. */
  labelEvent: 0.00052,
  /** A branch or tag the first run writes (a ref update of a new name, its manifest share). */
  ref: 0.0008,
  /** A release (a short tag and notes): 61.7M–73.3M credits; its notes are priced per byte. */
  release: 0.0007,
  /** A text longer than its field (notes, a body): its artifact's manifests (180M credits), any storage. */
  longText: 0.0018,
} as const

/**
 * What `forge-import` reserves per document before it writes (`budget.rs`: each kind's index
 * overhead plus `estimate_document_storage` of its bytes, ~27,412 credits a byte and 18,000 flat):
 * the bound `cost-cap` and `--max-spend` are checked against, priced as each kind's first.
 */
const IMPORTER_OVERHEAD = { target: 150_000_000, comment: 80_000_000, review: 70_000_000, event: 87_000_000, transition: 84_000_000, refFirst: 92_000_000 } as const
const IMPORTER_PER_BYTE = 27_412
const IMPORTER_DOC_BYTES = 18_000 + 180 * IMPORTER_PER_BYTE

/** The source link each mirrored document records (`imported.url`, a GitHub URL). */
const IMPORTED_URL_BYTES = 80
/** The header and source link the importer adds to every mirrored text (`imported` + URL). */
const IMPORT_HEADER_BYTES = 180
/** A document's text field holds at most this; a longer text spills to an artifact. */
const FIELD_CAP_BYTES = 5120
/** The diff hunk and path a review comment keeps (`hunk.rs`: a mean of ~300 B, at most 640). */
const REVIEW_ANCHOR_BYTES = 340
/** Body sizes assumed when GitHub gave no sample. */
const DEFAULT_BODY = { item: 800, title: 50, comment: 500, reviewComment: 400, review: 100 } as const
/** Reviews per review comment: GitHub has no repository-wide count (bitcoin/bitcoin, paged 2026-12-09: 132,937 reviews, 164,117 review comments). */
export const REVIEWS_PER_REVIEW_COMMENT = 0.81

const DASH_PER_BYTE = CREDITS_PER_TEXT_BYTE / CREDITS_PER_DASH

/** What GitHub says about a public repository, for pricing its mirror. */
export interface GithubActivity {
  readonly issues: number
  readonly prs: number
  /** Open issues and PRs (GitHub's `open_issues_count`). */
  readonly open: number
  readonly comments: number
  /** There are more conversation comments than {@link countComments} counted. */
  readonly commentsAtLeast: boolean
  readonly reviewComments: number
  /** Estimated: GitHub has no repository-wide count of reviews. */
  readonly reviews: number
  readonly labelsPerItem: number
  readonly branches: number
  readonly tags: number
  readonly releases: number
  /** Open PRs: with `prs` synced, each head is pushed as a ref of its own. */
  readonly openPrs: number
  /** Mean bytes of a release's notes and asset list, and the share longer than the field. */
  readonly releaseText: { readonly bytes: number; readonly longShare: number }
  /** Mean body bytes in GitHub's samples. */
  readonly bodies: { readonly item: number; readonly title: number; readonly comment: number; readonly reviewComment: number }
  /** Bodies longer than the field in the samples: their share, and their mean full size. */
  readonly longBodies: { readonly item: LongShare; readonly comment: LongShare; readonly reviewComment: LongShare }
}

export interface LongShare {
  readonly share: number
  /** Mean bytes of the whole text (the artifact holds all of it, `sink.rs` `body_cost`). */
  readonly bytes: number
}

/** One priced part of a mirror. */
export interface CostLine {
  readonly key: string
  readonly label: string
  readonly count?: number
  readonly dash: number
}

/** One storage choice's price. */
export interface ChoiceCost {
  readonly kind: 'bucket' | 'platform'
  /** The first upload of code and releases: pack bytes (Platform only), refs, releases. */
  readonly firstUpload: readonly CostLine[]
  readonly firstUploadDash: number
  /** The releases' part of the first upload (the importer prices long notes higher). */
  readonly releasesDash: number
  /** Each later push (a small one; Platform adds the new code's bytes). */
  readonly perPushDash: number
  /** Issue, PR, comment and review records (the same for both choices), when counted. */
  readonly records: readonly CostLine[]
  readonly recordsDash: number
  /** What the importer reserves for those records before writing (its upper bound). */
  readonly recordsBoundDash: number
  /** The first upload alone (the wizard's default sync: code and releases). */
  readonly codeTotal: number
  /** The first upload with issues and PRs. */
  readonly fullTotal: number
}

export interface MirrorCost {
  readonly bucket: ChoiceCost
  readonly platform: ChoiceCost
  /** Pack bytes on Platform, MiB (GitHub's `size`). */
  readonly codeMib: number
  /** The counts were read (a public repository GitHub answered for). */
  readonly counted: boolean
}

function textDash(bytes: number): number {
  return Math.min(bytes, FIELD_CAP_BYTES) * DASH_PER_BYTE
}

function line(key: string, label: string, count: number, each: number): CostLine {
  return { key, label, count, dash: count * each }
}

function sum(lines: readonly CostLine[]): number {
  return lines.reduce((s, l) => s + l.dash, 0)
}

/** A long text's artifact: its manifests, and on Platform the chunks of the whole text. */
function longTextDash(kind: 'bucket' | 'platform', bytes: number): number {
  return MIRROR_RATES.longText + (kind === 'platform' && bytes > 0 ? estimateChunkCredits(bytes) / CREDITS_PER_DASH : 0)
}

function longCount(a: GithubActivity): { count: number; bytes: number } {
  const parts = [
    [a.issues + a.prs, a.longBodies.item],
    [a.comments, a.longBodies.comment],
    [a.reviewComments, a.longBodies.reviewComment],
  ] as const
  const count = parts.reduce((t, [n, l]) => t + n * l.share, 0)
  const bytes = count > 0 ? parts.reduce((t, [n, l]) => t + n * l.share * l.bytes, 0) / count : 0
  return { count: Math.round(count), bytes }
}

/** The issue, PR, comment and review records a mirror with `issues,prs` writes. */
export function recordLines(a: GithubActivity, kind: 'bucket' | 'platform' = 'bucket'): CostLine[] {
  const r = MIRROR_RATES
  const header = IMPORT_HEADER_BYTES
  const closed = Math.max(0, a.issues + a.prs - a.open)
  const long = longCount(a)
  const lines = [
    line('issues', 'Issues', a.issues, r.issue + textDash(header + a.bodies.item) + a.bodies.title * DASH_PER_BYTE),
    line('prs', 'Pull requests', a.prs, r.pr + textDash(header + a.bodies.item) + a.bodies.title * DASH_PER_BYTE),
    line('comments', 'Comments', a.comments, r.comment + textDash(header + a.bodies.comment)),
    line('reviewComments', 'Review comments', a.reviewComments, r.reviewComment + textDash(header + a.bodies.reviewComment + REVIEW_ANCHOR_BYTES)),
    line('reviews', 'Reviews (estimated)', a.reviews, r.review + textDash(header + DEFAULT_BODY.review)),
    line('transitions', 'Closes and merges', closed, r.transition),
    line('labels', 'Labels on them', Math.round(a.labelsPerItem * (a.issues + a.prs)), r.labelEvent),
    line('prHeads', 'Open PR branches', a.openPrs, r.ref),
    line('longTexts', 'Long texts kept whole', long.count, longTextDash(kind, long.bytes)),
  ]
  return lines.filter((l) => (l.count ?? 0) > 0)
}

/** What `forge-import` reserves for the records before it writes ({@link IMPORTER_OVERHEAD}). */
export function recordsBound(a: GithubActivity, kind: 'bucket' | 'platform'): number {
  const o = IMPORTER_OVERHEAD
  const doc = (overhead: number, bytes: number): number => (overhead + IMPORTER_DOC_BYTES + IMPORTER_PER_BYTE * bytes) / CREDITS_PER_DASH
  // `sink.rs`: a text field as `text_doc` counts it (its bytes plus 160), the source URL, and an
  // issue's or PR's title (its own `text_doc`) and 100 bytes of state fields.
  const text = (bytes: number): number => IMPORT_HEADER_BYTES + Math.min(bytes, FIELD_CAP_BYTES) + 160 + IMPORTED_URL_BYTES
  const items = a.issues + a.prs
  const closed = Math.max(0, items - a.open)
  const long = longCount(a)
  return (
    items * doc(o.target, text(a.bodies.item) + a.bodies.title + 160 + 100) +
    a.comments * doc(o.comment, text(a.bodies.comment)) +
    a.reviewComments * doc(o.comment, text(a.bodies.reviewComment) + REVIEW_ANCHOR_BYTES + 64) +
    a.reviews * doc(o.review, text(DEFAULT_BODY.review) + 43) +
    closed * doc(o.transition, 40) +
    a.labelsPerItem * items * doc(o.event, 135) +
    a.openPrs * (o.refFirst / CREDITS_PER_DASH) +
    long.count * longTextDash(kind, long.bytes) * 1.2
  )
}

/** Price a mirror of a repository of `sizeKib` (GitHub's `size`) for both storage choices. */
export function estimateMirrorCost(sizeKib: number, activity: GithubActivity | null): MirrorCost {
  const codeMib = Math.max(0, sizeKib) / 1024
  const refs = activity ? activity.branches + activity.tags : 1
  const releases = activity?.releases ?? 0
  const text = activity?.releaseText ?? { bytes: 0, longShare: 0 }
  const releaseEach = MIRROR_RATES.release + textDash(text.bytes) + text.longShare * MIRROR_RATES.longText
  const common = [line('refs', 'Branches and tags', refs, MIRROR_RATES.ref), line('releases', 'Releases', releases, releaseEach)].filter((l) => (l.count ?? 0) > 0)
  const releasesDash = releases * releaseEach
  const choice = (kind: 'bucket' | 'platform'): ChoiceCost => {
    const records = activity ? recordLines(activity, kind) : []
    const recordsDash = sum(records)
    const firstUpload = kind === 'platform'
      ? [{ key: 'code', label: `Code on Platform (${formatMib(codeMib)})`, dash: codeMib * PUSH_COST_DASH.perMib }, ...common]
      : [{ key: 'code', label: `Code in Pinata or your bucket (${formatMib(codeMib)})`, dash: 0 }, ...common]
    const firstUploadDash = Math.max(sum(firstUpload), kind === 'platform' ? PUSH_COST_DASH.platform.max : PUSH_COST_DASH.byo.max)
    return {
      kind,
      firstUpload,
      firstUploadDash,
      releasesDash,
      perPushDash: kind === 'platform' ? PUSH_COST_DASH.platform.max : PUSH_COST_DASH.byo.max,
      records,
      recordsDash,
      recordsBoundDash: activity ? recordsBound(activity, kind) : 0,
      codeTotal: firstUploadDash,
      fullTotal: firstUploadDash + recordsDash,
    }
  }
  return { bucket: choice('bucket'), platform: choice('platform'), codeMib, counted: activity !== null }
}

export function formatMib(mib: number): string {
  if (mib >= 1024) return `${(mib / 1024).toFixed(1)} GiB`
  if (mib >= 10) return `${Math.round(mib)} MiB`
  if (mib >= 0.1) return `${mib.toFixed(1)} MiB`
  return `${mib > 0 ? Math.max(1, Math.round(mib * 1024)) : 0} KiB`
}

/** DASH for copy: two significant figures below 1, whole or one decimal above. */
export function formatDashAmount(dash: number): string {
  if (dash >= 100) return String(Math.round(dash))
  if (dash >= 10) return dash.toFixed(1).replace(/\.0$/, '')
  if (dash >= 1) return dash.toFixed(2).replace(/0$/, '').replace(/\.$/, '')
  if (dash <= 0) return '0'
  return Number(dash.toPrecision(2)).toString()
}

/**
 * A per-run `cost-cap` the first run fits under. `forge-import` refuses a run whose estimate is
 * above the cap, and its estimate is an upper bound: 1.08–1.27x the charge for code and refs, up
 * to about 2x for releases, and for issue and comment documents what it reserves for each
 * ({@link recordsBound}). So the cap is that bound plus 0.05 DASH, rounded up to a cent; at least 0.1.
 * `dg import --max-spend` is checked against the same estimate.
 */
export function firstRunCap(choice: ChoiceCost, records: boolean): string {
  return String(Math.max(0.1, Math.ceil((importerEstimate(choice, records) + 0.05) * 100) / 100))
}

/** The command line's starting cap: {@link firstRunCap}, at most the 1000 DASH dg accepts. */
export function cliFirstRunCap(choice: ChoiceCost, records: boolean): string {
  return String(Math.min(1000, Number(firstRunCap(choice, records))))
}

/** About what `forge-import` estimates for a first run (an upper bound): it refuses a lower cap. */
export function importerEstimate(choice: ChoiceCost, records: boolean): number {
  return (choice.codeTotal - choice.releasesDash) * 1.35 + choice.releasesDash * 2 + (records ? choice.recordsBoundDash : 0)
}

/**
 * The runner key budget to suggest: enough for the first run's cap twice over (the first run and
 * the pushes after it), at least the default 0.5 DASH and at most {@link RUNNER_KEY_MAX_DASH}.
 */
export function suggestedKeyBudget(cap: string): string {
  const twice = Number(cap) * 2
  return String(Math.min(RUNNER_KEY_MAX_DASH, Math.max(RUNNER_KEY_DEFAULTS.budgetDash, Math.ceil(twice * 10) / 10)))
}

// ---------------------------------------------------------------------------
// Reading the counts from GitHub
// ---------------------------------------------------------------------------

type Fetch = typeof fetch

/** `Link: <…&page=N>; rel="last"` → N. */
export function lastPage(link: string | null): number | null {
  if (!link) return null
  const m = /[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(link)
  return m ? Number(m[1]) : null
}

async function getJson(url: string, fetchImpl: Fetch): Promise<{ body: unknown; link: string | null; remaining: number | null }> {
  const res = await fetchImpl(url, { headers: { Accept: 'application/vnd.github+json' }, credentials: 'omit' })
  if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(res.headers.get('x-ratelimit-reset'))
    const at = Number.isFinite(reset) && reset > 0 ? ` after ${new Date(reset * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ' later'
    throw new Error(`GitHub's limit on anonymous lookups from this address is used up: try again${at}`)
  }
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`)
  const remaining = Number(res.headers.get('x-ratelimit-remaining') ?? NaN)
  return { body: await res.json(), link: res.headers.get('link'), remaining: Number.isFinite(remaining) ? remaining : null }
}

/**
 * Anonymous core requests left after the counts, below which the comment windows are skipped: the
 * wizard's own lookups (the repository check, the pinned commit) share GitHub's 60 an hour.
 */
export const KEEP_FOR_WIZARD = 25

/** A list's length from a page of `perPage`: exact when it fits one page, else rounded up. */
async function countList(url: string, perPage: number, fetchImpl: Fetch): Promise<{ count: number; items: readonly Record<string, unknown>[]; remaining: number | null }> {
  const { body, link, remaining } = await getJson(`${url}${url.includes('?') ? '&' : '?'}per_page=${perPage}`, fetchImpl)
  const items = Array.isArray(body) ? (body as Record<string, unknown>[]) : []
  const last = lastPage(link)
  return { count: last === null ? items.length : last * perPage, items, remaining }
}

function bytes(v: unknown): number {
  return typeof v === 'string' ? new TextEncoder().encode(v).length : 0
}

async function searchCount(q: string, fetchImpl: Fetch, perPage = 1): Promise<{ total: number; items: readonly Record<string, unknown>[] }> {
  const { body } = await getJson(`${GITHUB_API}/search/issues?q=${encodeURIComponent(q)}&per_page=${perPage}`, fetchImpl)
  const b = body as { total_count?: unknown; items?: unknown }
  return { total: typeof b.total_count === 'number' ? b.total_count : 0, items: Array.isArray(b.items) ? (b.items as Record<string, unknown>[]) : [] }
}

function longShare(items: readonly Record<string, unknown>[], field: string): LongShare {
  const long = items.map((i) => bytes(i[field])).filter((n) => n > FIELD_CAP_BYTES)
  return { share: items.length === 0 ? 0 : long.length / items.length, bytes: long.length === 0 ? 0 : long.reduce((t, n) => t + n, 0) / long.length }
}

function meanBytes(items: readonly Record<string, unknown>[], field: string, fallback: number): number {
  const sizes = items.map((i) => bytes(i[field]))
  return sizes.length === 0 ? fallback : sizes.reduce((s, n) => s + n, 0) / sizes.length
}

/** The most 30,000-comment windows {@link countComments} walks before it stops counting. */
export const MAX_COMMENT_WINDOWS = 15

/**
 * Count a repository's conversation comments past GitHub's 30,000 (it pages no further): walk
 * windows of 30,000 by creation time, each starting at the last comment of the one before
 * (`since`, which GitHub matches on the update time, so a comment edited later can count twice:
 * an overcount, never under). bitcoin/bitcoin: 254,850 in 10 requests, against 252,205 paged.
 * Stops after {@link MAX_COMMENT_WINDOWS} windows with what it has counted (`atLeast`).
 */
export async function countComments(base: string, fetchImpl: Fetch, budget = MAX_COMMENT_WINDOWS): Promise<{ count: number; atLeast: boolean }> {
  const window = GITHUB_COMMENT_COUNT_CAP
  let total = 0
  let since: string | null = null
  for (let i = 0; i < Math.min(budget, MAX_COMMENT_WINDOWS); i++) {
    const at = since === null ? '' : `&since=${encodeURIComponent(since)}`
    const { body } = await getJson(`${base}/issues/comments?sort=created&direction=asc&per_page=100&page=${window / 100}${at}`, fetchImpl)
    const items = Array.isArray(body) ? (body as Record<string, unknown>[]) : []
    const lastAt = items.length === 100 ? items[99]?.['created_at'] : undefined
    if (typeof lastAt === 'string') {
      total += window
      since = lastAt
      continue
    }
    if (items.length > 0) return { count: total + window - 100 + items.length, atLeast: false }
    const rest = await countList(`${base}/issues/comments?sort=created&direction=asc${at}`, 100, fetchImpl)
    return { count: total + rest.count, atLeast: false }
  }
  return { count: Math.max(total, window), atLeast: true }
}

/**
 * Read a public repository's counts from GitHub: 9 anonymous requests (one of them a search),
 * and for a repository past 30,000 comments one more per 30,000 ({@link countComments}), as long
 * as {@link KEEP_FOR_WIZARD} requests stay for the wizard (else its comments are "at least").
 */
export async function readGithubActivity(repo: GithubName & { readonly openIssues?: number }, fetchImpl: Fetch = fetch): Promise<GithubActivity> {
  const base = `${GITHUB_API}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`
  const slug = `repo:${repo.owner}/${repo.name}`
  const [all, prs, openPrs, comments, reviewComments, branches, tags, releases, releaseSample] = await Promise.all([
    searchCount(slug, fetchImpl, 100),
    countList(`${base}/pulls?state=all`, 1, fetchImpl),
    countList(`${base}/pulls?state=open`, 1, fetchImpl),
    countList(`${base}/issues/comments?sort=created&direction=desc`, 100, fetchImpl),
    countList(`${base}/pulls/comments?sort=created&direction=desc`, 100, fetchImpl),
    countList(`${base}/branches`, 1, fetchImpl),
    countList(`${base}/tags`, 1, fetchImpl),
    countList(`${base}/releases`, 1, fetchImpl),
    countList(`${base}/releases`, 100, fetchImpl),
  ])
  // Progress saved before `openIssues` was read: ask GitHub's search instead.
  const open = repo.openIssues ?? (await searchCount(`${slug} is:open`, fetchImpl)).total
  const items = Math.max(all.total, prs.count)
  const left = Math.min(...[prs, openPrs, comments, reviewComments, branches, tags, releases].map((r) => r.remaining ?? Infinity))
  const windows = Number.isFinite(left) ? Math.max(0, left - KEEP_FOR_WIZARD) : MAX_COMMENT_WINDOWS
  const counted = comments.count >= GITHUB_COMMENT_COUNT_CAP ? await countComments(base, fetchImpl, windows) : { count: comments.count, atLeast: false }
  const notes = releaseSample.items.map((r) => bytes(r['body']))
  const assetBytes = releaseSample.items.map((r) => Math.min(4096, JSON.stringify(r['assets'] ?? []).length))
  const labels = all.items.map((i) => (Array.isArray(i['labels']) ? i['labels'].length : 0))
  return {
    issues: Math.max(0, items - prs.count),
    prs: prs.count,
    open,
    comments: counted.count,
    commentsAtLeast: counted.atLeast,
    reviewComments: reviewComments.count,
    reviews: Math.round(reviewComments.count * REVIEWS_PER_REVIEW_COMMENT),
    labelsPerItem: labels.length === 0 ? 0 : labels.reduce((s, n) => s + n, 0) / labels.length,
    branches: branches.count,
    tags: tags.count,
    releases: releases.count,
    openPrs: openPrs.count,
    releaseText: {
      bytes: notes.length === 0 ? 0 : notes.reduce((t, n, i) => t + Math.min(n, FIELD_CAP_BYTES) + (assetBytes[i] ?? 0) + 60, 0) / notes.length,
      longShare: notes.length === 0 ? 0 : notes.filter((n) => n > FIELD_CAP_BYTES).length / notes.length,
    },
    longBodies: { item: longShare(all.items, 'body'), comment: longShare(comments.items, 'body'), reviewComment: longShare(reviewComments.items, 'body') },
    bodies: {
      item: meanBytes(all.items, 'body', DEFAULT_BODY.item),
      title: meanBytes(all.items, 'title', DEFAULT_BODY.title),
      comment: meanBytes(comments.items, 'body', DEFAULT_BODY.comment),
      reviewComment: meanBytes(reviewComments.items, 'body', DEFAULT_BODY.reviewComment),
    },
  }
}

const cache = new Map<string, Promise<GithubActivity>>()
const STORE_PREFIX = 'forge.mirror.activity.v5:'
/** Counts are kept in this browser for a day: GitHub allows 60 anonymous requests an hour. */
export const ACTIVITY_TTL_MS = 24 * 60 * 60 * 1000

function stored(key: string): GithubActivity | null {
  try {
    const raw = localStorage.getItem(STORE_PREFIX + key)
    const saved = raw ? (JSON.parse(raw) as { at?: unknown; activity?: unknown }) : null
    const a = saved?.activity as Partial<GithubActivity> | undefined
    if (saved && typeof saved.at === 'number' && Date.now() - saved.at < ACTIVITY_TTL_MS && typeof a?.bodies?.title === 'number' && typeof a.releaseText === 'object' && typeof a.openPrs === 'number' && typeof a.longBodies?.reviewComment === 'object') {
      return a as GithubActivity
    }
  } catch {
    /* no storage: read GitHub again */
  }
  return null
}

function store(key: string, activity: GithubActivity): void {
  try {
    localStorage.setItem(STORE_PREFIX + key, JSON.stringify({ at: Date.now(), activity }))
  } catch {
    /* no storage: counts are read again next time */
  }
}

/** {@link readGithubActivity}, kept for a day in this browser (a failure is retried). */
export function githubActivity(repo: GithubName & { readonly openIssues?: number }): Promise<GithubActivity> {
  const key = `${repo.owner}/${repo.name}`.toLowerCase()
  let p = cache.get(key)
  if (!p) {
    const saved = stored(key)
    // A partial count is neither kept nor reused: the next lookup counts again.
    p = saved ? Promise.resolve(saved) : readGithubActivity(repo).then((a) => (a.commentsAtLeast ? cache.delete(key) : store(key, a), a))
    p.catch(() => cache.delete(key))
    cache.set(key, p)
  }
  return p
}
