/**
 * The cost model against every charge measured on moutai (protocol 14, 2026-09-27; D-011):
 * each preview must be an upper bound, at most 30 % above the actual, both when the page
 * knows which subtrees exist and when it does not (every surcharge counted).
 */

import { describe, expect, it } from 'vitest'

import {
  EXISTING,
  PUSH_COST_DASH,
  addCosts,
  LAST_STAR_DELETE_CREDITS,
  STEADY,
  admissionFor,
  creditsToDash,
  showing,
  shownCredits,
  estimateChunkCredits,
  estimateCreateCredits,
  previewCreate,
  previewDelete,
  previewReplace,
  priceBoardWrites,
  REPLACE_MIN_CREDITS,
  sumPreviews,
  textBytes,
  type FirstWrite,
  typicalIssueCredits,
  withAddressee,
} from './cost'

const S = STEADY
const t = (n: number): string => 'x'.repeat(n)
const PR = { baseRefName: 'refs/heads/main', sourceRefName: 'refs/heads/feat' }

/** [label, type, data, what was first, measured credits]. */
const MEASURED: ReadonlyArray<readonly [string, string, Record<string, unknown>, FirstWrite, number]> = [
  ['issue, steady', 'issue', { title: t(9) }, S, 59_032_460],
  ['issue, steady', 'issue', { title: t(10) }, S, 59_117_220],
  ['issue + 1,000 B body', 'issue', { title: t(10), body: t(1000) }, S, 86_871_560],
  ['issue + 4,000 B body', 'issue', { title: t(10), body: t(4000) }, S, 169_118_860],
  ['issue, author first in the repo', 'issue', { title: t(10) }, { ...S, authorInRepo: true }, 68_965_360],
  ['issue, author first anywhere', 'issue', { title: t(11) }, { ...S, authorInRepo: true, author: true, contract: true }, 90_466_200],
  ['issue, repo first', 'issue', { title: t(10) }, { ...S, repo: true, authorInRepo: true }, 83_177_180],
  ['issue, repo and author first', 'issue', { title: t(9) }, { ...S, repo: true, authorInRepo: true, author: true, contract: true }, 101_499_020],
  ['issue, QA B-COST first issue (+75.8 % before)', 'issue', { title: t(14) }, { ...S, repo: true, authorInRepo: true, author: true, contract: true }, 101_610_620],
  ['comment, steady', 'comment', { body: t(10) }, S, 52_164_800],
  ['comment 1,000 B', 'comment', { body: t(1000) }, S, 81_914_740],
  ['comment 4,000 B', 'comment', { body: t(4000) }, S, 163_076_560],
  ['comment, thread first', 'comment', { body: t(10) }, { ...S, target: true }, 62_443_060],
  ['comment, thread first', 'comment', { body: t(10) }, { ...S, target: true }, 63_695_380],
  ['comment, author first', 'comment', { body: t(10) }, { ...S, author: true }, 61_841_920],
  ['comment, both first', 'comment', { body: t(10) }, { ...S, target: true, author: true }, 74_374_660],
  ['comment, QA B-COST first (+43.9 % before)', 'comment', { body: t(212) }, { ...S, target: true, author: true }, 76_432_800],
  ['event, steady', 'event', {}, S, 43_173_040],
  ['event label', 'event', { value: t(8) }, S, 43_263_200],
  ['event, thread first', 'event', {}, { ...S, target: true }, 51_271_180],
  ['event, thread and feed first', 'event', {}, { ...S, target: true, repo: true }, 59_253_160],
  ['authorEvent, steady', 'authorEvent', {}, S, 41_497_400],
  ['authorEvent, thread first', 'authorEvent', {}, { ...S, target: true }, 49_618_080],
  ['authorEvent, thread and feed first', 'authorEvent', {}, { ...S, target: true, repo: true }, 57_422_380],
  // C-1 (2026-09-28, beta.5): the ranked star, and the trending beat (platform-parity-spec §4.4)
  ['star, steady', 'star', {}, S, 17_789_160],
  ['star, steady', 'star', {}, S, 17_693_260],
  ['star, the starrer\'s first', 'star', {}, { ...S, author: true }, 26_934_380],
  ['star, repo first', 'star', {}, { ...S, repo: true }, 36_152_660],
  ['star, repo first', 'star', {}, { ...S, repo: true }, 35_991_480],
  ['star, repo and starrer first', 'star', {}, { ...S, repo: true, author: true }, 45_250_660],
  ['starBeat, steady', 'starBeat', {}, S, 15_293_260],
  ['starBeat, the identity\'s first', 'starBeat', {}, { ...S, author: true }, 21_730_680],
  ['follow, steady', 'follow', {}, S, 28_275_800],
  ['follow, author first', 'follow', {}, { ...S, author: true }, 38_412_260],
  ['follow, author and contract first', 'follow', {}, { ...S, author: true, contract: true }, 50_169_500],
  ['writer, member first', 'writer', {}, { ...S, member: true }, 46_786_280],
  ['writer, steady', 'writer', {}, S, 39_390_080],
  ['maintainer, steady', 'maintainer', {}, S, 39_738_540],
  ['patch, repo and author first', 'patch', { title: t(10), ...PR }, { ...S, repo: true, author: true, sourceRef: true }, 125_775_560],
  ['patch, repo first', 'patch', { title: t(10), ...PR }, { ...S, repo: true, sourceRef: true }, 116_227_740],
  ['patch, steady', 'patch', { title: t(10), ...PR }, S, 72_324_740],
  ['patch, new source branch', 'patch', { title: t(10), ...PR, sourceRefName: 'refs/heads/feat2' }, { ...S, sourceRef: true }, 82_114_280],
  ['release, repo first', 'release', { tagName: 'v0.0.1' }, { ...S, repo: true }, 64_004_880],
  ['release, steady', 'release', { tagName: 'v0.0.2' }, S, 53_342_700],
  ['release + 200 B notes', 'release', { tagName: 'v0.0.3', notes: t(200) }, S, 58_413_140],
  // Bonsia (drive 4.2.0-beta.7, QA wave 3, 2026-09-30; Settings → Spend balance deltas, QW3-037).
  // A review there costs more than on moutai (35.9M steady), which these replace.
  ['bonsia review, steady', 'review', {}, S, 49_900_000],
  ['bonsia review, steady', 'review', {}, S, 49_600_000],
  ['bonsia review, PR first', 'review', {}, { ...S, target: true }, 69_700_000],
  ['bonsia review, PR first and first forge-collab write', 'review', {}, { ...S, target: true, contract: true }, 78_000_000],
  ['bonsia transition, steady', 'transition', {}, S, 54_000_000],
  ['bonsia transition, steady', 'transition', {}, S, 47_300_000],
  ['bonsia transition, thread first', 'transition', {}, { ...S, target: true }, 63_000_000],
  ['bonsia transition, thread and repo first', 'transition', {}, { ...S, target: true, repo: true }, 74_200_000],
  ['bonsia label', 'label', { name: 'bug', color: 'd73a4a' }, S, 35_100_000],
  ['bonsia label', 'label', { name: 'bug', color: 'd73a4a' }, S, 33_800_000],
  ['bonsia label, repo first', 'label', { name: 'bug', color: 'd73a4a' }, { ...S, repo: true }, 41_800_000],
  ['bonsia config, a later one', 'config', { defaultBranch: 'main' }, S, 28_100_000],
  ['bonsia config, a later one', 'config', { defaultBranch: 'main' }, S, 27_400_000],
  ['bonsia config, the repo\'s first', 'config', { defaultBranch: 'main' }, { ...S, repo: true }, 35_600_000],
  ['bonsia refUpdate, an existing ref', 'refUpdate', { refName: 'refs/heads/feature-ff' }, S, 59_000_000],
  ['bonsia refUpdate, a new ref name', 'refUpdate', { refName: 'refs/heads/feature-ff' }, { ...S, target: true }, 66_400_000],
  ['bonsia refUpdate, the repo\'s first', 'refUpdate', { refName: 'refs/heads/master' }, { ...S, target: true, repo: true }, 89_400_000],
  ['bonsia packManifest', 'packManifest', { uris: [t(209)] }, S, 85_800_000],
  ['bonsia packManifest, the repo\'s first', 'packManifest', { uris: [t(209)] }, { ...S, repo: true }, 134_300_000],
  ['bonsia topic', 'topic', { name: 'dash' }, S, 62_600_000],
  ['bonsia topic, the repo\'s first', 'topic', { name: 'dash' }, { ...S, repo: true }, 72_900_000],
  ['bonsia webhook', 'webhook', { url: 'https://example.org/qa3-cli-hook2', events: ['push'] }, S, 77_200_000],
  ['bonsia webhook, the repo\'s first', 'webhook', { url: 'https://example.org/qa3-hook', events: ['push'] }, { ...S, repo: true }, 102_100_000],
  ['bonsia fork repo', 'repo', { name: 'qa3-cb-dips-fork', description: t(62), defaultBranch: 'master', visibility: 'public' }, { ...S, author: true, contract: true }, 91_400_000],
]

const over = (est: number, actual: number): number => est / actual - 1

describe('cost preview (D-011)', () => {
  it.each(MEASURED)('%s: still covers the historical charge when the page knows the subtrees', (_l, type, data, first, actual) => {
    const est = estimateCreateCredits(type, data, first)
    expect(over(est, actual)).toBeGreaterThanOrEqual(0)
    // ECON-05 reprices current schemas. Old star/event schemas were substantially cheaper.
    if (type !== 'star' && type !== 'event') expect(over(est, actual)).toBeLessThanOrEqual(0.3)
  })

  it.each(MEASURED)('%s: still an upper bound when nothing is known', (_l, type, data, _first, actual) => {
    expect(estimateCreateCredits(type, data)).toBeGreaterThanOrEqual(actual)
  })

  it('a repo creation (repo + maintainer + config) is bounded for a new and a returning owner', () => {
    const create = (first: FirstWrite) =>
      sumPreviews([
        previewCreate('repo', { name: 'cal2-mujwxyz', visibility: 'public' }, first),
        previewCreate('maintainer', {}, first),
        previewCreate('config', { defaultBranch: 'main' }, { ...first, repo: true }),
      ]).credits
    // Measured: 132.7M (a returning owner, 13-byte name), 159.7M (the owner's first; QA +23.4 %).
    expect(over(create(S), 132_684_960)).toBeGreaterThanOrEqual(0)
    expect(over(create(S), 132_684_960)).toBeLessThanOrEqual(0.3)
    expect(create({})).toBeGreaterThanOrEqual(159_654_180)
    // ECON-05: the current testnet first bundle is 168.08M; the older schema was cheaper.
    expect(over(create({}), 168_077_700)).toBeLessThanOrEqual(0.3)
    expect(create(S)).toBeGreaterThanOrEqual(139_158_660)
    // The fresh forge-core of the beta.6 reset (documentsCountable, ranked forkOf) measured
    // 136.9M for a returning owner and 166.3M for a first repo (dg, moutai, 2026-09-28).
    expect(create(S)).toBeGreaterThanOrEqual(136_941_620)
    expect(create({})).toBeGreaterThanOrEqual(166_290_800)
  })

  it('previews current-schema unstar and unfollow refunds conservatively', () => {
    expect(previewDelete('star').credits).toBeLessThan(0)
    expect(-previewDelete('star').credits).toBeLessThanOrEqual(33_210_733)
    expect(-previewDelete('follow').credits).toBeLessThanOrEqual(23_461_140)
  })
})

describe('admission (D-012)', () => {
  /** What Drive required, read from its refusals on moutai: [type, data, budget, balance]. */
  const REQUIRED: ReadonlyArray<readonly [string, Record<string, unknown>, number, number | null]> = [
    ['issue', { title: t(9) }, 99_792_000, 137_129_680],
    ['issue', { title: t(9), body: t(1000) }, 126_900_000, 164_645_680],
    ['issue', { title: t(9), body: t(4000) }, 99_792_000 + 4000 * 27_200, 246_864_480],
    ['comment', { body: t(10) }, 79_623_000, 193_644_600],
    ['comment', { body: t(1000) }, 106_434_000, 220_859_200],
    ['event', {}, 68_580_000, 132_556_980],
    ['event', { value: t(8) }, 68_823_000, 132_803_980],
    ['authorEvent', {}, 68_499_000, 93_364_380],
    ['star', {}, 47_790_000, 66_486_120],
    ['follow', {}, 48_654_000, 67_706_240],
    ['writer', {}, 55_242_000, 73_672_920],
    ['config', {}, 35_775_000, 127_529_000],
    ['patch', { title: t(10), ...PR }, 131_463_000, 177_801_200],
    ['review', {}, 45_846_000, 139_876_060],
    ['release', { tagName: 'v0.0.1' }, 66_744_000, 156_319_620],
  ]
  it.each(REQUIRED)('%s: covers what Drive requires of the key budget and the balance', (type, data, budget, balance) => {
    const { admit } = previewCreate(type, data, STEADY)
    expect(admit.budget).toBeGreaterThanOrEqual(budget)
    if (balance !== null) expect(admit.balance).toBeGreaterThanOrEqual(balance)
  })

  it('QA B-BUDGET3: a key with 90M left is refused an issue that needs 100.2M, so the check must block it', () => {
    expect(previewCreate('issue', { title: 'bob budget issue' }).admit.budget).toBeGreaterThan(100_224_000)
  })

  it('a sequence is admitted write by write, after the earlier ones spent theirs', () => {
    const a = previewCreate('star', {}, STEADY)
    const b = previewCreate('follow', {}, STEADY)
    const sum = sumPreviews([a, b])
    expect(sum.admit.budget).toBe(Math.max(a.admit.budget, a.credits + b.admit.budget))
  })
})

describe('an edit is a range (QW3-037)', () => {
  it('runs from what an edit was measured to cost up to its upper bound', () => {
    const edit = previewReplace('comment', { body: t(100) })
    expect(edit.minCredits).toBe(REPLACE_MIN_CREDITS)
    // Bonsia: a comment's body 7.8M, the repo's description and topics 5.8M (quoted 18.8M, 19.9M).
    expect(edit.minCredits! * 0.75).toBeLessThanOrEqual(5_800_000)
    expect(edit.credits).toBeGreaterThanOrEqual(7_800_000)
  })
})

describe('chunk storage (review M7)', () => {
  // forge-core `cost::push_fees::chunks`, and chunks measured on moutai beta.5 (PR #127).
  it('matches the CLI and covers every measured chunk', () => {
    expect(estimateChunkCredits(1 << 20)).toBe(39_384_827_200)
    // The quoted rate is derived from it: the same ~0.39 DASH/MiB as `dg` and costs.md.
    expect(PUSH_COST_DASH.perMib).toBe(0.39)
    expect(estimateChunkCredits(0)).toBe(0)
    const measured: ReadonlyArray<readonly [number, number]> = [
      [15_023, 478_722_620],
      [6_627, 255_326_420],
      [1_617, 99_148_140],
      [525, 80_268_140],
    ]
    for (const [bytes, paid] of measured) {
      // A document's payload is at most 14,700 bytes; its transition carries the rest.
      expect(estimateChunkCredits(Math.min(bytes, 14_700))).toBeGreaterThanOrEqual(paid - 27_700 * Math.max(0, bytes - 14_700))
    }
    // 1 MiB measured ≈0.33 DASH; the quote stays above it.
    expect(estimateChunkCredits(1 << 20) / 1e11).toBeGreaterThan(0.33)
  })
})

describe('the sign-in sheet quotes what the New issue form previews (L-73)', () => {
  it('is a newcomer’s issue with every first-write surcharge, not the old steady-state 62M', () => {
    const quoted = typicalIssueCredits()
    const firstShortIssue = previewCreate('issue', { title: 'A typical issue title' }).credits
    const steady = previewCreate('issue', { title: 'A typical issue title' }, STEADY).credits
    // The form showed ~0.0011–0.0013 DASH for a signed-out newcomer; the sheet said 0.00062.
    expect(quoted).toBeGreaterThanOrEqual(firstShortIssue)
    expect(quoted).toBeGreaterThan(1.5 * steady)
    expect(quoted / 1e11).toBeGreaterThan(0.0011)
    expect(quoted / 1e11).toBeLessThan(0.0014)
  })
})

describe('events that name an addressee (QW4-039)', () => {
  const within = (est: number, actual: number): void => {
    expect(over(est, actual)).toBeGreaterThanOrEqual(0)
    expect(over(est, actual)).toBeLessThanOrEqual(0.3)
  }
  it('cover what sakura charged for a steady event and for each refId event', () => {
    // A label removed in a thread that had events: 51.7M (dg, QA wave 4).
    within(estimateCreateCredits('event', { value: 'bug' }, S), 51_668_000)
    // An assignment (the identity in `value` and `refId`): previewed 46.9M, charged 67.4M.
    within(withAddressee(previewCreate('event', { value: t(44) }, S)).credits, 67_400_000)
    // A thread resolve: previewed 45.6M, charged 66.0M.
    within(withAddressee(previewCreate('event', {}, S)).credits, 66_000_000)
    // A review request as the PR's first event: previewed 54.4M, charged 74.0M.
    within(withAddressee(previewCreate('event', {}, { ...S, target: true })).credits, 74_000_000)
  })
  it('raises what must be admitted by the same amount', () => {
    const plain = previewCreate('event', {}, S)
    const named = withAddressee(plain)
    expect(named.admit.budget - plain.admit.budget).toBe(named.credits - plain.credits)
    expect(named.admit.balance - plain.admit.balance).toBe(named.credits - plain.credits)
  })
})

// ECON-05: dash-testnet-51, Platform 5.0.0-rc.4, SDK rc.3, 2026-10-17.
// Exact write keys and proved balances: dash-forge-qa/evidence/testnet-rehearsal/econ/measurements.jsonl.
const TESTNET_MEASURED: typeof MEASURED = [
  ['raw-repo-0', 'repo', {"name": "econ-raw-0","visibility": "public","defaultBranch": "main","description": "calibrate"}, { ...S, author: true, contract: true }, 81_849_220],
  ['raw-repo-3', 'repo', {"name": "econ-raw-3","visibility": "public","defaultBranch": "main","description": "calibrate"}, { ...S }, 60_241_880],
  ['raw-maintainer-0', 'maintainer', {}, { ...S, member: true }, 48_168_800],
  ['raw-maintainer-3', 'maintainer', {}, { ...S }, 40_920_060],
  ['writer-0', 'writer', {}, { ...S, member: true }, 48_877_240],
  ['writer-3', 'writer', {}, { ...S }, 41_650_160],
  ['raw-config-1', 'config', {"defaultBranch": "main","vis": "public"}, { ...S, repo: true }, 38_045_720],
  ['config-3', 'config', {"defaultBranch": "cal3"}, { ...S }, 29_494_940],
  ['consent-0', 'consent', {}, { ...S, contract: true }, 42_839_440],
  ['consent-3', 'consent', {}, { ...S }, 31_215_860],
  ['issue-0', 'issue', {"title": "econ-issue","body": "calibrate"}, { ...S, repo: true, authorInRepo: true, author: true, contract: true }, 117_808_320],
  ['issue-3', 'issue', {"title": "econ-issue","body": "calibrate"}, { ...S }, 69_855_300],
  ['comment-0', 'comment', {"body": "calibrate"}, { ...S, target: true, author: true }, 72_014_300],
  ['comment-3', 'comment', {"body": "calibrate"}, { ...S }, 51_890_900],
  ['close-0', 'transition', {}, { ...S, target: true, repo: true }, 73_186_060],
  ['reopen-3', 'transition', {}, { ...S }, 46_214_080],
  ['label-event-0', 'event', {"value": "label0"}, { ...S, target: true, repo: true }, 76_225_420],
  ['label-event-3', 'event', {"value": "label3"}, { ...S }, 51_769_020],
  ['pin-1', 'event', {}, { ...S }, 56_838_320],
  ['label-0', 'label', {"name": "label0","color": "#123456"}, { ...S, repo: true, contract: true }, 50_530_880],
  ['label-3', 'label', {"name": "label3","color": "#123456"}, { ...S }, 34_455_940],
  ['check-run-0', 'checkRun', {"name": "econ-calibrate","status": "queued","vis": "public"}, { ...S, repo: true, contract: true }, 121_714_760],
  ['check-run-3', 'checkRun', {"name": "econ-calibrate","status": "queued","vis": "public"}, { ...S }, 71_981_000],
  ['manifest-0', 'packManifest', {}, { ...S, repo: true }, 129_455_720],
  ['manifest-2', 'packManifest', {}, { ...S }, 81_766_040],
  ['ref-0', 'refUpdate', {"refName": "refs/heads/calibrate","vis": "public"}, { ...S, target: true, repo: true }, 89_178_000],
  ['ref-3', 'refUpdate', {"refName": "refs/heads/calibrate","vis": "public"}, { ...S }, 58_498_440],
  ['protected-ref-0', 'protectedRefUpdate', {"refName": "refs/heads/protected","vis": "public"}, { ...S, target: true, repo: true }, 88_638_020],
  ['protected-ref-3', 'protectedRefUpdate', {"refName": "refs/heads/protected","vis": "public"}, { ...S }, 57_844_660],
  ['star-0', 'star', {}, { ...S, repo: true, author: true, contract: true }, 66_149_800],
  ['star-populated-member-3', 'star', {}, { ...S }, 24_593_920],
  ['watch-0', 'watch', {}, { ...S, repo: true }, 48_060_980],
  ['watch-populated-stranger-3', 'watch', {}, { ...S }, 37_908_400],
  ['pack-mirror-0', 'packMirror', {"uris": ["https://econ.example.invalid/pack"]}, { ...S, repo: true }, 63_533_420],
  ['pack-mirror-3', 'packMirror', {"uris": ["https://econ.example.invalid/pack"]}, { ...S }, 47_864_040],
  ['runner-0', 'runner', {}, { ...S }, 47_334_320],
  ['profile-0', 'profile', {"displayName": "econ-0"}, { ...S, contract: true }, 31_619_780],
  ['profile-stranger-after-meta', 'profile', {"displayName": "econ-4"}, { ...S }, 23_029_920],
  ['push-grant-0', 'pushGrant', {"prefix": "refs/heads/bot/econ0/"}, { ...S, repo: true }, 44_099_020],
  ['push-grant-3', 'pushGrant', {"prefix": "refs/heads/bot/econ3/"}, { ...S }, 28_268_880],
  ['author-event-0', 'authorEvent', {"value": "refs/heads/econ0"}, { ...S, target: true, repo: true }, 58_728_080],
  ['author-event-3', 'authorEvent', {"value": "refs/heads/econ3"}, { ...S }, 43_064_220],
  ['raw-review-0', 'review', {"body": "calibrate"}, { ...S, target: true }, 65_549_200],
  ['raw-review-3', 'review', {"body": "calibrate"}, { ...S }, 39_941_500],
  ['review-0', 'review', {"body": "calibrate"}, { ...S, target: true, contract: true }, 75_303_740],
  ['review-3', 'review', {"body": "calibrate"}, { ...S, target: true }, 66_668_100],
  ['raw-review-comment-0', 'comment', {"body": "calibrate","path": "README.md"}, { ...S, target: true, author: true }, 73_350_140],
  ['raw-review-comment-3', 'comment', {"body": "calibrate","path": "README.md"}, { ...S }, 53_056_320],
  ['reply-0', 'comment', {"body": "calibrate"}, { ...S, target: true }, 70_528_180],
  ['reply-3', 'comment', {"body": "calibrate"}, { ...S, target: true }, 60_830_560],
  ['release-0', 'release', {"tagName": "econ0","notes": "calibrate"}, { ...S, repo: true }, 73_262_500],
  ['release-3', 'release', {"tagName": "econ3","notes": "calibrate"}, { ...S }, 61_877_260],
  ['raw-topic-unique-0', 'topic', {"name": "cal-econ0"}, { ...S }, 61_574_520],
  ['raw-topic-unique-3', 'topic', {"name": "cal-econ3"}, { ...S }, 62_311_740],
  ['raw-draft-0', 'transition', {}, { ...S, repo: true, target: true }, 73_481_440],
  // These merges write different targets; each builds that target's first transition trees.
  ['raw-merge-1 (target first)', 'transition', {}, { ...S, target: true }, 56_271_120],
  ['raw-merge-2 (target first)', 'transition', {}, { ...S, target: true }, 56_335_980],
  ['raw-merge-3 (target first)', 'transition', {}, { ...S, target: true }, 56_376_320],
  ['merge-policy-cleared-3 (steady)', 'transition', {}, { ...S }, 47_422_820],
  ['policy-0', 'policy', {"mergeMethods": ["any"]}, { ...S }, 34_888_040],
  ['raw-pr-0', 'patch', {"title": "econ-pr","body": "calibrate","baseRefName": "refs/heads/main","sourceRefName": "refs/heads/econ","vis": "public"}, { ...S, repo: true, author: true, sourceRef: true, contract: true }, 149_002_420],
  ['raw-pr-3', 'patch', {"title": "econ-pr","body": "calibrate","baseRefName": "refs/heads/main","sourceRefName": "refs/heads/econ","vis": "public"}, { ...S }, 81_510_300],
]

describe('testnet ECON-05 calibration', () => {
  it('counts overlapping watch subtrees once and retains the contract nonce', () => {
    const repoFirst = estimateCreateCredits('watch', {}, { ...S, repo: true })
    const authorFirst = estimateCreateCredits('watch', {}, { ...S, author: true })
    const both = estimateCreateCredits('watch', {}, { ...S, repo: true, author: true })
    expect(both).toBe(repoFirst)
    expect(both).toBe(authorFirst)
    expect(both).toBeGreaterThanOrEqual(48_109_940)
    // The measured watches followed consent; model a watch as the first contract write too.
    expect(estimateCreateCredits('watch')).toBeGreaterThanOrEqual(48_109_940 + 12_000_000)
    expect(estimateCreateCredits('watch')).toBeLessThanOrEqual((48_109_940 + 12_000_000) * 1.1)
  })

  it.each(TESTNET_MEASURED)('%s: bounds the charge with known first-write trees', (_key, type, data, first, actual) => {
    const estimate = estimateCreateCredits(type, data, first)
    expect(estimate).toBeGreaterThanOrEqual(actual)
    expect(estimate).toBeLessThanOrEqual(actual * 1.3)
    expect(estimateCreateCredits(type, data)).toBeGreaterThanOrEqual(actual)
    const { admit } = previewCreate(type, data, first)
    expect(admit.budget).toBeGreaterThanOrEqual(estimate)
    expect(admit.balance).toBeGreaterThanOrEqual(estimate)
  })
})

// Immediate testnet refunds; an older document can refund less as its deposit ages.
describe('testnet ECON-05 refund previews', () => {
  it('keeps about figures within 10% of immediate fused-star/watch and comment refunds', () => {
    for (const [type, measured] of [['star', 33_210_733], ['watch', 33_354_593], ['comment', 39_459_678]] as const) {
      expect(-previewDelete(type).credits).toBeGreaterThanOrEqual(measured * 0.9)
      expect(-previewDelete(type).credits).toBeLessThanOrEqual(measured)
    }
    expect(-LAST_STAR_DELETE_CREDITS).toBeGreaterThanOrEqual(33_210_733 * 0.9)
    expect(-LAST_STAR_DELETE_CREDITS).toBeLessThanOrEqual(33_210_733)
  })

  it.each([
    ['star', 33_210_733],
    ['watch', 33_354_593],
    ['follow', 11_805_728],
    ['maintainer', 20_009_087],
    ['writer', 19_526_126],
    ['label', 13_742_908],
    ['comment', 39_459_678],
    ['review', 22_695_548],
    ['webhook', 67_008_654],
    ['milestone', 13_748_776],
    ['profile', 17_234_709],
  ])('%s uses a conservative approximation of an immediate refund', (type, refunded) => {
    expect(-previewDelete(type as string).credits).toBeLessThanOrEqual(refunded as number)
  })
})

describe('a passkey entry (vaultEntry)', () => {
  // Measured on testnet (2026-10-26, passkey-vault.live.test.ts): a later entry 33,110,400, an
  // identity's first 51,513,300; the two deletes refunded 26,654,372 and 37,031,569.
  it('is priced at or above what testnet charged and refunds no more than the lower refund', () => {
    expect(previewCreate('vaultEntry', {}, S).credits).toBeGreaterThanOrEqual(33_110_400)
    expect(previewCreate('vaultEntry', {}, { ...S, author: true }).credits).toBeGreaterThanOrEqual(51_513_300)
    expect(-previewDelete('vaultEntry').credits).toBeLessThanOrEqual(26_654_372)
  })
})

describe('boards (UPDATE-3, measured on testnet)', () => {
  // boards.live.test.ts on testnet (2026-10-27): what each write cost, in credits
  const KANBAN = { name: 'Second board', spec: 'x'.repeat(728) }

  it('is priced at or above what testnet charged', () => {
    // a board: a repository's later one, and its first
    expect(previewCreate('board', KANBAN, S).credits).toBeGreaterThanOrEqual(54_681_460)
    expect(previewCreate('board', KANBAN, { ...S, repo: true }).credits).toBeGreaterThanOrEqual(63_818_180)
    // a card: for an item the board holds a card for, an item's first, and the board's first too
    expect(previewCreate('card', {}, S).credits).toBeGreaterThanOrEqual(43_197_820)
    expect(previewCreate('card', {}, { ...S, target: true }).credits).toBeGreaterThanOrEqual(70_860_620)
    expect(previewCreate('card', {}, { ...S, target: true, repo: true }).credits).toBeGreaterThanOrEqual(89_120_880)
    // replaces: a board closed or deleted (state only), a card moved (one rank digit), its fields set
    expect(previewReplace('board', {}).credits).toBeGreaterThanOrEqual(4_440_040)
    expect(previewReplace('board', { state: 1 }).credits).toBeGreaterThanOrEqual(4_386_040)
    expect(previewReplace('card', { rank: 'F' }).credits).toBeGreaterThanOrEqual(4_879_382)
    expect(previewReplace('card', { rank: 'F', f: '{"1":1,"2":3}' }).credits).toBeGreaterThanOrEqual(5_209_102)
  })

  it('prices a card as design §7 quotes: about 0.0004-0.0009 DASH to create, about 0.00005 to move', () => {
    // for an item another member has a card for, an item's first, a board's first
    const creates = [S, { ...S, target: true }, { ...S, target: true, repo: true }].map((first) => previewCreate('card', { rank: 'V' }, first).dash)
    expect(creates[0]).toBeGreaterThan(0.0004)
    expect(creates[2]).toBeLessThan(0.001)
    expect([...creates].sort()).toEqual(creates)
    const move = previewReplace('card', { rank: 'Vx' })
    expect(move.dash).toBeLessThan(0.00006)
    expect(move.minCredits).toBeLessThanOrEqual(move.credits)
  })

  it('admits a board or card replace as its create would be admitted (never probed)', () => {
    for (const type of ['board', 'card']) {
      const replace = previewReplace(type, { rank: 'F' })
      expect(replace.admit).toEqual(previewCreate(type, { rank: 'F' }).admit)
      expect(replace.admit.budget).toBeGreaterThan(replace.credits)
    }
  })

  it('prices a board by its definition’s bytes when the caller knows them', () => {
    const typical = priceBoardWrites(1, 0, { type: 'board' }).credits
    const large = priceBoardWrites(1, 0, { type: 'board', bytes: 4096 }).credits
    // every byte past the typical 1200 is priced (27,500 credits each, with headroom)
    expect(large - typical).toBeGreaterThanOrEqual((4096 - 1200) * 27_500)
    expect(large).toBeGreaterThan(previewCreate('board', { spec: 'x'.repeat(4000) }, { ...S, repo: true }).credits)
    expect(priceBoardWrites(0, 1, { type: 'board', bytes: 0 }).credits).toBe(previewReplace('board').credits)
  })

  it('priceBoardWrites sums creates and replaces, and nothing costs nothing', () => {
    expect(priceBoardWrites(0, 0).credits).toBe(0)
    const one = priceBoardWrites(1, 0).credits
    const replace = priceBoardWrites(0, 1).credits
    expect(replace).toBeLessThan(one / 5)
    expect(priceBoardWrites(3, 2).credits).toBe(3 * one + 2 * replace)
    // sealed writes store their framing too; a board pays for its definition's bytes
    expect(priceBoardWrites(1, 0, { sealed: true }).credits).toBeGreaterThan(one)
    expect(priceBoardWrites(1, 0, { type: 'board' }).credits).toBeGreaterThan(previewCreate('board').credits)
  })
})

describe('the shown estimate beside the bound (live QA wave 6, testnet 2026-12-05)', () => {
  // A fast-forward merge into a protected main: its protectedRefUpdate and merge event charged
  // 122.8M together; deleting the source branch after it (a refUpdate) 59.9M. The preview showed
  // 381.9M (the bound, with a pack manifest the merge never wrote) and a 331.6M storage line.
  const MERGE = 122_800_000
  const BRANCH_DELETE = 59_900_000

  it('a fast-forward merge shows within 25 % of its charge; its bound and admission are unchanged', () => {
    const writes = [previewCreate('protectedRefUpdate'), previewCreate('event'), previewCreate('refUpdate', {}, EXISTING)]
    const bound = sumPreviews([previewCreate('packManifest', {}, EXISTING), ...writes])
    const cost = showing(bound, sumPreviews(writes))
    const charged = MERGE + BRANCH_DELETE
    expect(shownCredits(cost)).toBeGreaterThanOrEqual(charged)
    expect(shownCredits(cost)).toBeLessThanOrEqual(charged * 1.25)
    expect(cost.dash).toBe(creditsToDash(shownCredits(cost)))
    expect(cost.credits).toBe(bound.credits)
    expect(cost.admit).toEqual(bound.admit)
    expect(bound.credits).toBeGreaterThan(charged * 2)
  })

  it('the merge alone, without the branch delete, is within 25 % too', () => {
    const shown = shownCredits(sumPreviews([previewCreate('protectedRefUpdate'), previewCreate('event')]))
    expect(shown).toBeGreaterThanOrEqual(MERGE)
    expect(shown).toBeLessThanOrEqual(MERGE * 1.25)
  })

  it('shows a first-write fact not read as steady, while the bound and admission still count it', () => {
    const data = { body: t(10) }
    const p = previewCreate('comment', data)
    expect(p.credits).toBe(estimateCreateCredits('comment', data))
    expect(p.expected).toBe(estimateCreateCredits('comment', data, S))
    expect(p.dash).toBe(creditsToDash(estimateCreateCredits('comment', data, S)))
    expect(p.admit).toEqual(admissionFor('comment', textBytes(data), p.credits))
  })

  it('shows a fact read as first, and needs no separate estimate once every fact is read', () => {
    const first: FirstWrite = { ...S, repo: true, authorInRepo: true }
    const p = previewCreate('issue', {}, first)
    expect(p.expected).toBeUndefined()
    expect(shownCredits(p)).toBe(estimateCreateCredits('issue', {}, first))
    expect(shownCredits(previewCreate('issue', {}, { repo: true }))).toBe(estimateCreateCredits('issue', {}, { ...S, repo: true }))
  })

  it('shows a new PR from a branch with no PR yet, and a PR\'s first review, when not read', () => {
    expect(shownCredits(previewCreate('patch'))).toBe(estimateCreateCredits('patch', {}, { ...S, sourceRef: true }))
    expect(shownCredits(previewCreate('review'))).toBe(estimateCreateCredits('review', {}, { ...S, target: true }))
    expect(shownCredits(previewCreate('review', {}, { target: false }))).toBe(estimateCreateCredits('review', {}, S))
  })

  it('sums and addressees carry the shown estimate; their bound and admission are as before', () => {
    const parts = [previewCreate('comment'), previewCreate('event')]
    const sum = sumPreviews(parts)
    expect(sum.credits).toBe(parts[0]!.credits + parts[1]!.credits)
    expect(shownCredits(sum)).toBe(shownCredits(parts[0]!) + shownCredits(parts[1]!))
    const addressed = withAddressee(previewCreate('event'))
    expect(addressed.credits - previewCreate('event').credits).toBe(shownCredits(addressed) - shownCredits(previewCreate('event')))
  })

  it('a sum of a create and refunds never shows a charge as a refund, or a refund as a charge', () => {
    const mixed = sumPreviews([previewCreate('label'), ...Array.from({ length: 4 }, () => previewDelete('label'))])
    expect(mixed.credits).toBeGreaterThan(0)
    expect(shownCredits(mixed)).toBe(mixed.credits)
    const refund = sumPreviews([previewCreate('label', {}, S), ...Array.from({ length: 4 }, () => previewDelete('label'))])
    expect(refund.credits).toBeLessThan(0)
    expect(refund.expected).toBeUndefined()
    const added = addCosts(previewCreate('transition'), previewCreate('comment'))
    expect(added.credits).toBe(previewCreate('transition').credits + previewCreate('comment').credits)
    expect(added.admit).toEqual({ budget: added.credits, balance: added.credits })
    expect(shownCredits(added)).toBe(shownCredits(previewCreate('transition')) + shownCredits(previewCreate('comment')))
  })

  it('replaces, deletes and plain amounts show what they did', () => {
    for (const p of [previewReplace('comment', { body: t(10) }), previewDelete('comment'), previewCreate('issue', {}, S)]) {
      expect(p.expected).toBeUndefined()
      expect(p.dash).toBe(creditsToDash(p.credits))
    }
  })
})
