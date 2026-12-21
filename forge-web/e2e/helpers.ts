import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Browser, type Locator, type Page, type ConsoleMessage, type Request } from '@playwright/test'
import { homedir } from 'node:os'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { canonicalOfShort } from '../lib/short-url'
import {
  E2E_NETWORK,
  E2E_TARGET_NAME,
  JULY_POOL_IDS,
  deploymentFilePath,
  dgEnv,
  noFixtureReason,
  sdkOptions,
  skipsWithoutFixture,
  skipsWithoutRegistration,
} from './network'
import { E2E_DEVNET, loadSeedPulls, seedRepo, type SeedPulls } from './seed-summary'
export { E2E_DEVNET, E2E_NETWORK, dgEnv, loadSeedPulls, type SeedPulls }

/**
 * Stands in for a fixture owner when this network has no committed seed summary: a readable
 * value that no identity id can be, so a spec that needs the fixture fails naming the cause.
 */
const UNSEEDED = `no-seed-summary-for-${E2E_TARGET_NAME}`

/**
 * Skip the spec file when the network under test has no read fixture (testnet until the
 * registration commits `fixtures/testnet.json`; e2e/network.ts). Call it at the top of a spec that
 * reads {@link DEMO}, {@link EMPTY} or {@link MAINTAINER}; lib/e2e-network.test.ts fails a spec
 * that uses them without it. A no-op on a devnet with a committed fixture.
 */
export function skipWithoutFixture(): void {
  test.skip(skipsWithoutFixture(), noFixtureReason())
}

/**
 * The MAINTAINER test identity: a maintainer of {@link DEMO} and the owner of {@link EMPTY}, as
 * the seed summary (`forge-contracts/deployments/fixtures/<devnet-<E2E_DEVNET>|testnet>.json`) records it.
 */
export const MAINTAINER = seedRepo('empty')?.owner ?? UNSEEDED

/**
 * The forge-v2 READ fixture, written only by `forge-contracts/scripts/seed-v2-fixture.mjs`:
 * repo `forge-v2-demo` owned by OWNER (maintainers OWNER + MAINTAINER, writer COLLAB); main =
 * README.md, src/main.rs, lib/util.ts, docs/rules.md; branch feature/greeting; tag v0.1.0; a
 * published objectLocator. Issues and PRs share one dense per-repo number sequence
 * (forge-v2.md §6.2): issue #1 open + labelled `question` (pinned), #2 closed by its author, #3
 * closed + labelled `docs` (both #1 and #3 in milestone v0.2), #4 open; then three PRs, whose
 * numbers are read from the seed summary at runtime ({@link loadSeedPulls}) rather than
 * hard-coded here — `pulls.approved` open with MAINTAINER's approval, `pulls.merged` merged,
 * `pulls.reviewParity` by CONTRIB (not a member), the review-parity fixture: opened as a draft
 * (a kind-14 `transition`), head moved to c3 by the author (`headUpdate`), MAINTAINER requested,
 * MAINTAINER's request-changes review with one multi-line inline comment (`reviewId`), CONTRIB's
 * reply, the thread resolved by the author, the review dismissed by OWNER; a branch `policy`;
 * one star.
 * Only its seeder writes it (v2-writes w6 adds OWNER's approval to `pulls.approved`, nothing
 * else; the live test `lib/repo/v2.live.test.ts` writes its own scratch repo).
 * Its owner is read from the seed summary; override with E2E_V2_OWNER / E2E_V2_NAME.
 */
export const DEMO = {
  owner: process.env['E2E_V2_OWNER'] ?? seedRepo('demo')?.owner ?? UNSEEDED,
  name: process.env['E2E_V2_NAME'] ?? 'forge-v2-demo',
} as const

/**
 * The fixture's `forge-v2-empty`: a repo with nothing pushed (the empty-repo state). A fixture
 * seeded under other identities names its owner in E2E_V2_EMPTY_OWNER.
 */
export const EMPTY = { owner: process.env['E2E_V2_EMPTY_OWNER'] ?? MAINTAINER, name: 'forge-v2-empty' } as const

/** A repo route: `repoUrl('issue', '&number=2')` → `/repo/issue/?owner=…&name=…&number=2`. */
export function repoUrl(
  path = '',
  extra = '',
  repo: { readonly owner: string; readonly name: string } = DEMO,
): string {
  const q = `owner=${repo.owner}&name=${repo.name}${extra}`
  return path === '' ? `/repo/?${q}` : `/repo/${path}/?${q}`
}

const ROOT = resolve(__dirname, '../..')

/** True when the deployment record of the network under test registers the forge-v2 contracts. */
export function hasRegistration(): boolean {
  try {
    return Boolean(deployment().v2?.forgeCore?.contractId)
  } catch {
    return false
  }
}

/** Skip the spec file until the network's deployment record carries a forge-v2 registration (testnet before the registration PR). */
export function skipWithoutRegistration(): void {
  test.skip(skipsWithoutRegistration(hasRegistration()), `forge-contracts/deployments/${E2E_TARGET_NAME}.json records no forge-v2 registration yet`)
}

/**
 * The deployment record the build under test is made from (DAPI addresses, contract ids):
 * `devnet-<E2E_DEVNET>.json`, or `testnet.json` with E2E_NETWORK=testnet (whose `v2` is absent until
 * the registration commits it, so a spec reading it needs {@link skipWithoutFixture} too).
 */
export function deployment(): {
  dapiAddresses: string[]
  v2: { forgeCore: { contractId: string; contractGroupId: string }; forgeCollab: { contractId: string } }
} {
  return JSON.parse(readFileSync(deploymentFilePath(undefined, ROOT), 'utf8'))
}

/**
 * A connected evo-sdk in Node, for reading Platform independently of the app (`any`: the
 * module is imported by path at runtime, outside the app's typed import graph).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function nodeSdk(): Promise<any> {
  const evo = await import(pathToFileURL(join(ROOT, 'forge-web/node_modules/@dashevo/evo-sdk/dist/evo-sdk.module.js')).href)
  const sdk = new evo.EvoSDK(sdkOptions(E2E_NETWORK === 'devnet' ? deployment().dapiAddresses : undefined))
  await sdk.connect()
  return sdk
}

/**
 * The showcase mirrors' owners (`evidence/showcase` in the QA harness), by DPNS label. A devnet
 * reset re-mints them under new identity ids but the same names, so specs resolve the names
 * instead of hardcoding ids. `E2E_SHOWCASE_<KEY>` (an identity id) overrides one.
 */
export const SHOWCASE_OWNERS = {
  SHARKDP: 'unofficial-sharkdp-mirror',
  JQLANG: 'unofficial-jqlang-mirror',
  PREACTJS: 'unofficial-preactjs-mirror',
  CHARMBRACELET: 'unofficial-charmbracelet-mirror',
  JUNEGUNN: 'unofficial-junegunn-mirror',
  BURNTSUSHI: 'unofficial-burntsushi-mirror',
  DASHPAY: 'unofficial-dashpay-dash-mirror',
} as const

const showcaseOwnerCache = new Map<string, Promise<string>>()
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let showcaseSdk: Promise<any> | undefined

/**
 * A showcase repo `{ owner, name }` whose owner is the identity id its DPNS name resolves to
 * (read in Node through evo-sdk, independent of the app), or `E2E_SHOWCASE_<KEY>` when set.
 * Throws when the name does not resolve, which means the showcase is not mirrored on this devnet.
 */
export async function showcaseRepo(
  key: keyof typeof SHOWCASE_OWNERS,
  name: string,
): Promise<{ readonly owner: string; readonly name: string }> {
  const override = process.env[`E2E_SHOWCASE_${key}`]
  if (override) return { owner: override, name }
  let owner = showcaseOwnerCache.get(key)
  if (owner === undefined) {
    const label = `${SHOWCASE_OWNERS[key]}.dash`
    showcaseSdk ??= nodeSdk()
    owner = showcaseSdk.then(async (sdk) => {
      const id = await sdk.dpns.resolveName(label)
      if (!id) throw new Error(`${label} does not resolve on ${E2E_DEVNET}: the showcase mirrors are not there (set E2E_SHOWCASE_${key})`)
      return String(id)
    })
    // A rejection (name unresolved, or the lookup itself failed, e.g. mid a quorum rotation)
    // is not cached: the next call — this devnet's next spec file, or a caller that waited
    // out the rotation — gets to try again instead of replaying the same failure forever.
    owner.catch(() => {
      showcaseOwnerCache.delete(key)
      showcaseSdk = undefined
    })
    showcaseOwnerCache.set(key, owner)
  }
  return { owner: await owner, name }
}

export const SCREENSHOT_DIR = join(__dirname, 'screenshots')

export function shot(page: Page, name: string) {
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  return page.screenshot({ path: join(SCREENSHOT_DIR, `${name}.png`), fullPage: true })
}

export const DAPI_METHOD = /\/org\.dash\.platform\.dapi\.v0\.Platform\/(\w+)$/

/**
 * Room a request budget leaves for reads the SDK itself sends again to another node (a node
 * lagging behind, or mid quorum rotation, answers with an error the SDK retries): each retry is
 * one more request at the network. It is not room for any read the page's shape does not
 * account for; a budget built on it names every read it expects.
 */
export const DAPI_RESEND_SLACK = 2

/** Count the DAPI requests of `page` by gRPC method, from now on (P-1, #72). */
export function countDapi(page: Page, { except }: { readonly except?: (request: Request) => boolean } = {}): Map<string, number> {
  const counts = new Map<string, number>()
  page.on('request', (request: Request) => {
    const method = DAPI_METHOD.exec(request.url())?.[1]
    if (method !== undefined && except?.(request) !== true) counts.set(method, (counts.get(method) ?? 0) + 1)
  })
  return counts
}

/**
 * Count the `getDocuments` requests of `page` that query `documentType`, from now on. A
 * gRPC-web body is protobuf: the document type name travels as its plain bytes, so a byte
 * match isolates one type's queries (`packManifest` is a browse resolve's listing). A name that
 * is a prefix of another (`event` / `eventX`) would over-count; the forge types used here are not.
 */
export function countDocumentQueries(page: Page, documentType: string): { readonly count: () => number } {
  const needle = Buffer.from(documentType)
  let n = 0
  page.on('request', (request: Request) => {
    if (DAPI_METHOD.exec(request.url())?.[1] !== 'getDocuments') return
    if (request.postDataBuffer()?.includes(needle)) n++
  })
  return { count: () => n }
}

/** One `getDocuments` request, decoded far enough to classify it (the v1 wire, evo-sdk 4.2). */
export interface DocumentsRequest {
  readonly documentType: string
  /** Each where clause's field, and for an `in` the number of values. */
  readonly where: readonly { readonly field: string; readonly inCount: number | null }[]
  /** It selects a COUNT (a proved count), not documents. */
  readonly count: boolean
  /** It continues a query from a document (`start_after`, field 6): a later page of the same read. */
  readonly startAfter: boolean
}

function readVarint(b: Uint8Array, at: number): [number, number] {
  let v = 0
  let shift = 0
  for (;;) {
    const x = b[at++] as number
    v += (x & 0x7f) * 2 ** shift
    shift += 7
    if ((x & 0x80) === 0) return [v, at]
  }
}

/** The length-delimited fields of a protobuf message, `[field number, bytes]`; other wire types are skipped. */
function protoFields(b: Uint8Array): [number, Uint8Array][] {
  const out: [number, Uint8Array][] = []
  let at = 0
  while (at < b.length) {
    let key: number
    ;[key, at] = readVarint(b, at)
    const wire = key & 7
    if (wire === 0) [, at] = readVarint(b, at)
    else if (wire === 2) {
      let len: number
      ;[len, at] = readVarint(b, at)
      out.push([key >>> 3, b.subarray(at, at + len)])
      at += len
    } else if (wire === 1) at += 8
    else if (wire === 5) at += 4
    else break
  }
  return out
}

const fieldOf = (fields: readonly [number, Uint8Array][], n: number): Uint8Array | undefined => fields.find(([f]) => f === n)?.[1]
const text = (b: Uint8Array | undefined): string => (b ? Buffer.from(b).toString('utf8') : '')

/**
 * Decode a `getDocuments` gRPC-web body (5-byte frame header, then `GetDocumentsRequest`) as
 * `platform.proto` defines v1: `document_type` 2, `where_clauses` 3 (`WhereClause`: `field` 1,
 * `value` 3; an `IN`'s value is a `list`, field 7, of values), `start_after` 6, `selects` 9
 * (`Select`: `function` 1, COUNT = 1). Null for another shape (v0).
 */
export function decodeDocumentsRequest(body: Buffer | null): DocumentsRequest | null {
  if (body === null || body.length < 6) return null
  const [versionField, inner] = protoFields(body.subarray(5))[0] ?? []
  if (versionField !== 2 || !inner) return null
  const fields = protoFields(inner)
  return {
    documentType: text(fieldOf(fields, 2)),
    where: fields
      .filter(([f]) => f === 3)
      .map(([, clause]) => {
        const c = protoFields(clause)
        const value = fieldOf(c, 3)
        const list = value ? fieldOf(protoFields(value), 7) : undefined
        const inCount = list ? protoFields(list).filter(([f]) => f === 1).length : null
        return { field: text(fieldOf(c, 1)), inCount }
      }),
    // `function` is a varint (key 0x08), which protoFields skips: read it in place.
    count: fields.some(([f, select]) => f === 9 && select[0] === 0x08 && select[1] === 1),
    startAfter: fieldOf(fields, 6) !== undefined,
  }
}

/**
 * Whether a DAPI request is one of the issue / PR sidebar's Boards reads (`readItemCards`): a
 * `card` or `board` read, or the owner's repositories (`repo` by `$ownerId` alone, which only
 * the sidebar reads). They go out once the page's own reads have answered (page-budget pb-6
 * checks that), so a thread page's cold budget leaves them out.
 */
export function isBoardsRailRead(method: string, body: Buffer | null): boolean {
  if (method !== 'getDocuments') return false
  const q = decodeDocumentsRequest(body)
  if (q === null) return false
  if (q.documentType === 'card' || q.documentType === 'board') return true
  return q.documentType === 'repo' && q.where.length === 1 && q.where[0]?.field === '$ownerId'
}

/** {@link isBoardsRailRead} of a Playwright request. */
export function isBoardsRailRequest(request: Request): boolean {
  const method = DAPI_METHOD.exec(request.url())?.[1]
  return method !== undefined && isBoardsRailRead(method, request.postDataBuffer())
}

/**
 * Collect console errors. Some noise is expected and benign in a WASM SPA hitting a live
 * devnet (transient DAPI request failures, favicon 404s, dev warnings). We only fail on
 * errors that indicate the *page itself* broke.
 */
export function collectPageErrors(page: Page): { errors: string[]; consoleErrors: string[] } {
  const errors: string[] = []
  const consoleErrors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (msg: ConsoleMessage) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  return { errors, consoleErrors }
}

/**
 * Locator for the app's read-error state ("That read did not land", "Could not reach Platform",
 * "Verification failed: Platform's answer did not match its proof"). The app renders one of these
 * whenever a proof-verified SDK read rejects.
 */
export function readErrorBanner(page: Page) {
  return page
    .getByText(/did not land|could not reach platform|that read|read failed|verification failed/i)
    .first()
}

/** Wait for `success`, failing fast with the app's read-error text instead of a bare timeout. */
export async function expectLanded(page: Page, success: Locator, timeout = 45_000): Promise<void> {
  await expect(success.or(readErrorBanner(page))).toBeVisible({ timeout })
  if (await readErrorBanner(page).isVisible()) {
    throw new Error(`read error: ${await readErrorBanner(page).innerText()}`)
  }
}

/**
 * The landing page's first recent-repo card. The feed shows up to six recent repos, described ones
 * first, and leaves out only test fixtures and repos created this week and never pushed.
 */
export async function firstRecentCard(page: Page, timeout = 45_000): Promise<Locator> {
  const feed = page.locator('section').filter({ hasText: 'Recent repos' }).first()
  const card = feed.locator('a[href*="/repo"]').first()
  await expectLanded(page, card, timeout)
  return card
}

/**
 * Answer the run's inline storage question ("Waiting for your choice: store the pack … on Dash
 * Platform?") if the upload step asks before `done` shows. It asks only after the pack is built
 * (seconds in), so this waits for either; `isVisible` alone would not wait.
 */
export async function answerStorageQuestion(page: Page, done: Locator, timeout = 180_000): Promise<void> {
  const ask = page.getByTestId('storage-question')
  await expect(ask.or(done)).toBeVisible({ timeout })
  if (await ask.isVisible()) {
    await expect(ask.locator('xpath=ancestor::li[1]')).toHaveAttribute('data-state', 'waiting')
    await ask.getByRole('button', { name: /sign & store on platform/i }).click()
  }
}

/**
 * The merge box's Storage row, before the merge: the spec identities configure no storage, so the
 * pack goes to Platform and "Allow storing on Platform" is pre-checked with a DASH price.
 */
export async function expectPlatformPreAllowed(panel: Locator): Promise<void> {
  const row = panel.getByTestId('storage-row')
  await expect(row).toContainText('Dash Platform (no storage configured)', { timeout: 120_000 })
  await expect(row.getByTestId('allow-platform')).toBeChecked()
  await expect(row.getByTestId('cost-preview')).toContainText('DASH')
}

/**
 * Wait until the repo scaffold has finished its loading view (`repo-loading`: connecting to
 * Platform, finding the repo, loading its branches), i.e. the WASM SDK connected and the
 * forge-v2 `repo` document resolved. Resolves when either real content or an explicit terminal
 * state (error / not-found) is on screen.
 */
export async function waitForRepoResolved(page: Page, timeout = 60_000): Promise<void> {
  const loading = page.getByTestId('repo-loading')
  await loading.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {
    /* the shell may already be gone if the SDK was warm */
  })
  await loading.waitFor({ state: 'hidden', timeout }).catch(() => {
    /* fall through — assertions below decide pass/fail */
  })
}

/**
 * Run axe (WCAG 2.1 A/AA) and return the serious/critical violations; everything is logged.
 * Target: 0 serious/critical on every page.
 */
export async function runAxe(page: import('@playwright/test').Page, label: string) {
  // axe reads computed colours: mid-way through a fade-in (the sign-in modal's 150 ms) text is
  // blended with the backdrop and fails contrast it passes once shown. Let finite animations end
  // first (infinite ones, such as a spinner, never do and are not waited for). Best effort: WebKit
  // can report a repeating skeleton pulse with a finite end, so give up after 5 s rather than fail.
  await page
    .waitForFunction(
      () => document.getAnimations().every((a) => a.playState !== 'running' || (a.effect?.getComputedTiming().endTime ?? Infinity) === Infinity),
      undefined,
      { timeout: 5_000 },
    )
    .catch(() => undefined)
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze()

  const seriousOrCritical = results.violations.filter(
    (v) => v.impact === 'serious' || v.impact === 'critical',
  )
  const other = results.violations.filter(
    (v) => v.impact !== 'serious' && v.impact !== 'critical',
  )

  const fmt = (vs: typeof results.violations) =>
    vs
      .map(
        (v) =>
          `  [${v.impact}] ${v.id}: ${v.help} (${v.nodes.length} node(s))\n` +
          v.nodes
            .map(
              (n) =>
                `      target: ${n.target.join(' ')}\n` +
                `      summary: ${(n.failureSummary ?? '').replace(/\n/g, ' ')}\n` +
                `      html: ${n.html.slice(0, 160)}`,
            )
            .join('\n'),
      )
      .join('\n')

  // eslint-disable-next-line no-console
  console.log(
    `\n[a11y ${label}] serious/critical: ${seriousOrCritical.length}, other: ${other.length}` +
      (seriousOrCritical.length ? `\nSERIOUS/CRITICAL:\n${fmt(seriousOrCritical)}` : '') +
      (other.length ? `\nother:\n${fmt(other)}` : '') +
      '\n',
  )

  return seriousOrCritical
}

/**
 * Where a spec's own identities live when it must not write as the shared fixtures
 * (`E2E_IDENTITY_DIR`, the same variable the CLI suite honours); unset: the fixture pool.
 */
const IDENTITY_DIR = process.env['E2E_IDENTITY_DIR'] || ''

const IDENTITIES_HOME = join(homedir(), '.config/dash-forge/test-identities')

/**
 * Testnet signs as no July-era identity (their keys are public, QA-05): neither one of the nine
 * ids, nor a file sitting directly in test-identities/ (where the July pool lives).
 */
function refuseJulyIdentity(file: string): void {
  if (E2E_NETWORK !== 'testnet') return
  if (dirname(resolve(file)) === IDENTITIES_HOME) {
    throw new Error(`${file}: the July-era testnet pool lives directly in ${IDENTITIES_HOME}; use E2E_IDENTITY_DIR or ${join(IDENTITIES_HOME, 'testnet-scratch')}`)
  }
  if (!existsSync(file)) return
  const id = String((JSON.parse(readFileSync(file, 'utf8')) as { identityId?: string }).identityId ?? '')
  if (JULY_POOL_IDS.includes(id)) throw new Error(`${file}: identity ${id} is a July-era testnet identity whose keys are public (QA-05); mint a fresh one`)
}

/**
 * A test identity file: E2E_IDENTITY_DIR, else `~/.config/dash-forge/test-identities/devnet-<name>/`
 * on a devnet and `.../testnet-scratch/` on testnet (never the July pool in test-identities/ itself).
 */
export function idFile(name: string): string {
  const file = IDENTITY_DIR
    ? join(IDENTITY_DIR, `${name}.identity.json`)
    : join(IDENTITIES_HOME, E2E_NETWORK === 'testnet' ? 'testnet-scratch' : `devnet-${E2E_DEVNET}`, `${name}.identity.json`)
  refuseJulyIdentity(file)
  return file
}

/** The identity id recorded in {@link idFile}. */
export function idOf(name: string): string {
  return (JSON.parse(readFileSync(idFile(name), 'utf8')) as { identityId: string }).identityId
}

/**
 * {@link idOf}, or '' when the identity file is missing, for a spec's top-level constants: the
 * spec's own `test.skip` then says why, instead of the whole file failing to load.
 */
export function idOrEmpty(name: string): string {
  return existsSync(idFile(name)) ? idOf(name) : ''
}

/**
 * Why a spec that writes to the read fixture must not run, or null. Identities of the spec's own
 * (E2E_IDENTITY_DIR) are meant to write to their own copy of the fixture: pointing them at the
 * shared one (DEMO / EMPTY left at their defaults) would write onto a repo only its seeder may.
 */
export function fixtureWriteBlocked(uses: 'demo' | 'empty' | 'both' = 'both'): string | null {
  if (!IDENTITY_DIR) return null
  const demo = uses !== 'empty' && !process.env['E2E_V2_OWNER']
  const empty = uses !== 'demo' && !process.env['E2E_V2_EMPTY_OWNER']
  if (demo || empty) {
    return `E2E_IDENTITY_DIR is set: also point ${demo ? 'E2E_V2_OWNER' : 'E2E_V2_EMPTY_OWNER'} at the fixture copy those identities seeded`
  }
  return null
}

export const PASSPHRASE = 'e2e passphrase for the vault'

/**
 * Where a signed-in browser's storage (the encrypted vault record in IndexedDB, nothing in
 * plaintext) is kept between runs, per devnet identity, so the specs reuse one limited key
 * per identity instead of registering a new one on every test (identities would otherwise
 * accumulate keys without bound). Gitignored (e2e/.playwright/).
 */
export function stateFile(name: string): string {
  // A spec's own identities (E2E_IDENTITY_DIR) must not reuse a fixture's saved vault.
  const who = IDENTITY_DIR ? `${name}-${idOf(name).slice(0, 8)}` : name
  return join(__dirname, '.playwright', 'auth', `${E2E_TARGET_NAME}-${who}.json`)
}

/**
 * Open the sign-in sheet and wait for `ready` in it. One click: a tap before hydration is caught
 * and replayed by the app itself (#115), so a click that opens nothing is a product bug, not
 * something to retry here.
 */
export async function openSignIn(page: Page, ready: Locator): Promise<void> {
  // "Sign in", or "Session locked — Unlock" when this browser holds a locked key.
  await page.getByRole('banner').getByRole('button', { name: /^sign in$|unlock$/i }).first().click()
  const more = page.getByTestId('signin-more')
  await more.or(ready).first().waitFor({ state: 'visible', timeout: 30_000 })
  if (!(await ready.isVisible()) && (await more.isVisible())) await showOtherWays(page)
  await ready.waitFor({ state: 'visible', timeout: 30_000 })
}

/** Opens the sign-in sheet's collapsed "Other ways to sign in", where the tiles not shown up front sit. */
export async function showOtherWays(scope: Page | Locator): Promise<void> {
  const more = scope.getByTestId('signin-more')
  await more.waitFor({ state: 'visible', timeout: 60_000 })
  if ((await more.getAttribute('aria-expanded')) !== 'true') await more.click()
}

/** Opens the protection form's collapsed "Use a passphrase instead", where the passphrase fields sit. */
export async function usePassword(scope: Page | Locator): Promise<void> {
  const disclosure = scope.getByTestId('protect-password').first()
  if ((await disclosure.count()) === 0 || (await disclosure.getAttribute('open')) !== null) return
  await disclosure.locator('summary').click()
}

/** Import the identity file once: the master key registers a limited key for this browser. */
export async function importIdentity(page: Page, name: string): Promise<void> {
  await openSignIn(page, page.getByTestId('tile-import'))
  await page.getByTestId('tile-import').click()
  await page.setInputFiles('input[type="file"]', idFile(name))
  await usePassword(page)
  await page.getByLabel('Passphrase', { exact: true }).fill(PASSPHRASE)
  await page.getByLabel('Repeat passphrase').fill(PASSPHRASE)
  await page.getByRole('button', { name: /create this browser's key/i }).click()
  await expect(page.getByTestId('funds-pill')).toBeVisible({ timeout: 120_000 })
}

/**
 * A browser context signed in as `name`. The first time, the identity file is imported (one
 * new limited key); afterwards the saved vault is restored and unlocked with the passphrase.
 * If the stored key stopped working (expired, disabled), it is imported again.
 */
export async function signedIn(browser: Browser, name: string, path = '/'): Promise<Page> {
  const saved = stateFile(name)
  const context = await browser.newContext(existsSync(saved) ? { storageState: saved } : {})
  const page = await context.newPage()
  await page.goto(path, { waitUntil: 'domcontentloaded' })
  let reused = false
  if (existsSync(saved)) {
    try {
      await unlock(page)
      reused = true
    } catch {
      await page.keyboard.press('Escape')
    }
  }
  if (!reused) {
    await importIdentity(page, name)
    mkdirSync(join(__dirname, '.playwright', 'auth'), { recursive: true, mode: 0o700 })
    await context.storageState({ path: saved, indexedDB: true })
  }
  return page
}

/**
 * After a page load: be signed in with the vault this context holds. The session an earlier
 * page load kept is picked up by itself (no prompt); a locked one (a context restored from a
 * saved state, whose wrapping key does not survive the copy) is unlocked with the passphrase.
 */
export async function unlock(page: Page): Promise<void> {
  const pill = page.getByTestId('funds-pill')
  const locked = page.getByRole('banner').getByTestId('session-unlock')
  await expect(pill.or(locked).or(page.getByRole('banner').getByRole('button', { name: /^sign in$/i }))).toBeVisible({ timeout: 60_000 })
  if (await pill.isVisible()) return
  const passphrase = page.getByLabel('Passphrase', { exact: true })
  await openSignIn(page, passphrase)
  await passphrase.fill(PASSPHRASE)
  await page.getByRole('button', { name: /^unlock$/i }).click()
  // signed in: the pill is there (a phone's header hides it) and the header's Unlock is gone
  await expect(pill).toBeAttached({ timeout: 60_000 })
  await expect(locked).toHaveCount(0, { timeout: 60_000 })
}

/** The header's funds pill (signed in) and its "Session locked — Unlock" button. */
export const FUNDS_PILL = 'funds-pill'
export const SESSION_UNLOCK = 'session-unlock'

/** Signed in: the funds pill, and no Unlock in the header, after the page settles. */
export async function expectSignedIn(page: Page): Promise<void> {
  await expect(page.getByTestId(FUNDS_PILL)).toBeVisible({ timeout: 60_000 })
  await expect(page.getByRole('banner').getByTestId(SESSION_UNLOCK)).toHaveCount(0)
}

/** Locked: the header's Unlock, and no funds pill, after the page settles. */
export async function expectLocked(page: Page): Promise<void> {
  await expect(page.getByRole('banner').getByTestId(SESSION_UNLOCK)).toBeVisible({ timeout: 60_000 })
  await expect(page.getByTestId(FUNDS_PILL)).toHaveCount(0)
}

/**
 * The kept session record this origin holds for the network under test (the IndexedDB row a reload picks up;
 * lib/auth/session-resume.ts), or null when nothing is kept. Rejects on an IndexedDB error.
 */
export function readKeptSession(page: Page): Promise<Record<string, unknown> | null> {
  return page.evaluate(
    (network) =>
      new Promise<Record<string, unknown> | null>((resolve, reject) => {
        const req = indexedDB.open('dash-forge')
        req.onerror = () => reject(req.error)
        req.onsuccess = () => {
          const db = req.result
          const get = db.transaction('vault').objectStore('vault').get(`session:${network}`)
          get.onerror = () => {
            db.close()
            reject(get.error)
          }
          get.onsuccess = () => {
            db.close()
            resolve((get.result as Record<string, unknown> | undefined) ?? null)
          }
        }
      }),
    E2E_NETWORK,
  )
}

/**
 * The route a page at `url` reads: its canonical query route, also once the address bar shows the
 * page's short URL (CJ-6), which the 404.html shim opens as that route.
 */
export function routeOf(url: URL | string): URL {
  const u = new URL(String(url))
  const route = canonicalOfShort(u.pathname, u.search.slice(1))
  return route === null ? u : new URL(`${route}${u.hash}`, u.origin)
}

/** A `toHaveURL` / `waitForURL` matcher: `want` against the route the page reads ({@link routeOf}). */
export function atRoute(want: RegExp | ((route: URL) => boolean)): (url: URL) => boolean {
  return (url) => {
    const route = routeOf(url)
    return typeof want === 'function' ? want(route) : want.test(route.href)
  }
}

const ownerNamesCache = new Map<string, Promise<readonly string[]>>()

/** The DPNS names identity `id` goes by on this devnet, read in Node (as {@link showcaseRepo} does). */
function ownerNames(id: string): Promise<readonly string[]> {
  let names = ownerNamesCache.get(id)
  if (names === undefined) {
    showcaseSdk ??= nodeSdk()
    names = showcaseSdk.then(async (sdk) => ((await sdk.dpns.usernames({ identityId: id, limit: 20 })) as unknown[]).map(String))
    // A failed read is not cached: the next caller reads again.
    names.catch(() => {
      ownerNamesCache.delete(id)
      showcaseSdk = undefined
    })
    ownerNamesCache.set(id, names)
  }
  return names
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * `owner=…` in a route pattern, for the identity `id`: its id, or one of its own DPNS names (the
 * label `alice` or the full `alice.dash`, any case), as the address bar's short URL writes the
 * owner once the page has read the name. Another identity's name does not match.
 */
export async function ownerIs(id: string): Promise<string> {
  const forms = new Set([escapeRe(id)])
  if (/^[1-9A-HJ-NP-Za-km-z]{42,44}$/.test(id)) {
    for (const name of await ownerNames(id)) {
      for (const form of [name, name.replace(/\.dash$/i, '')]) {
        forms.add(escapeRe(form))
        forms.add(escapeRe(form.toLowerCase()))
      }
    }
  }
  return `owner=(?:${[...forms].join('|')})`
}

/** Settings → This browser's key: open "Top up, renew or revoke this key" unless it is open already. */
export async function openKeyActions(page: Page): Promise<void> {
  const actions = page.getByTestId('key-master-actions')
  await expect(actions).toBeVisible({ timeout: 60_000 })
  if (!(await actions.evaluate((el) => (el as HTMLDetailsElement).open))) await actions.locator('summary').click()
}
