import { afterEach, describe, expect, it, vi } from 'vitest'

const reads = vi.hoisted(() => ({ empty: new Map<string, boolean | Error>(), nonce: 0n as bigint | Error, queries: [] as unknown[] }))
vi.mock('../sdk', async (orig) => ({
  ...(await orig<typeof import('../sdk')>()),
  queryDocumentsWithProof: async (_sdk: unknown, q: { where: unknown[][] }) => {
    reads.queries.push(q)
    const key = String(q.where.map((w) => w[0]).join(','))
    const answer = reads.empty.get(key)
    if (answer instanceof Error) throw answer
    return { documents: answer === false ? [{}] : [] }
  },
}))

const { patchFirsts, previewRepoCreate, previewSoloRepoCreate } = await import('./first-write')
const { SOLO_CHECK_MARGIN_PERCENT, inviteCost, newRequestCost } = await import('../org/cost')
const { affordability } = await import('../view/funds')
const { CREDITS_PER_DASH, shownCredits, showing, previewCreate } = await import('../sdk/cost')
// A public PR's composer prices its text as a plain create (`composeCost`).
const composeCost = (_repo: unknown, type: string, data: Record<string, unknown>, first = {}) => previewCreate(type, data, first)

const sdk = {
  identities: {
    contractNonce: async () => {
      if (reads.nonce instanceof Error) throw reads.nonce
      return reads.nonce
    },
  },
} as never
const repo = { forge: { core: 'Core', collab: 'Collab' }, repoId: 'Repo1', ownerId: 'Owner1', name: 'r', visibility: 'public' } as never
const dash = (credits: number): number => credits / CREDITS_PER_DASH

afterEach(() => {
  reads.empty.clear()
  reads.nonce = 0n
  reads.queries = []
})

describe('a 1-of-1 organization creating a repository', () => {
  const known = { first: { contract: false, author: false, member: false }, rest: { contract: false, author: false, member: false } }

  it('shows the member its consent (0.000318 measured on testnet), not a co-signer request', () => {
    const solo = previewSoloRepoCreate({ name: 'w7-anvil' }, known, known)
    expect(dash(shownCredits(newRequestCost(4)))).toBeCloseTo(0.00452, 6)
    expect(dash(shownCredits(solo.member))).toBeGreaterThanOrEqual(0.000318)
    expect(dash(shownCredits(solo.member))).toBeLessThan(0.00036)
    // The member's first forge-core write also stores its contract nonce.
    expect(shownCredits(previewSoloRepoCreate({ name: 'w7-anvil' }, known, { first: { contract: true }, rest: {} }).member)).toBeGreaterThan(shownCredits(solo.member))
  })

  it("names what the organization pays: its repo's documents and the creator's maintainer (0.002044 measured)", () => {
    const solo = previewSoloRepoCreate({ name: 'w7-anvil' }, known, { first: { contract: false, member: true }, rest: {} })
    expect(dash(shownCredits(solo.org))).toBeGreaterThanOrEqual(0.002044)
    expect(dash(shownCredits(solo.org))).toBeLessThan(0.0023)
    expect(shownCredits(solo.org)).toBe(shownCredits(previewRepoCreate({ name: 'w7-anvil', visibility: 'public' }, known)) + shownCredits(previewCreate('maintainer', {}, { ...known.rest, member: true })))
  })

  it("checks the member's part at the amount it shows plus the margin and Drive's admission, not a co-signer request", () => {
    const solo = previewSoloRepoCreate({ name: 'w7-anvil' }, known, known)
    const consent = previewCreate('consent', {}, { contract: false })
    const shown = shownCredits(solo.member)
    const checked = Math.ceil((shown * (100 + SOLO_CHECK_MARGIN_PERCENT)) / 100)
    expect(solo.member.credits).toBe(checked)
    expect(shown).toBe(shownCredits(consent))
    expect(solo.member.admit).toEqual({ budget: Math.max(consent.admit.budget, checked), balance: Math.max(consent.admit.balance, checked) })
    expect(solo.member.admit.balance).toBeLessThan(newRequestCost(4).admit.balance)
    // Just enough for Drive to admit the part passes the precheck; the old request bound refused it.
    const balance = BigInt(solo.member.admit.balance)
    expect(affordability(solo.member, balance)).toEqual({ ok: true })
    expect(affordability(solo.member, balance - 1n).ok).toBe(false)
    expect(affordability(newRequestCost(4), balance).ok).toBe(false)
  })

  it("never checks below the part's own bound when the member's first forge-core write is unknown", () => {
    const solo = previewSoloRepoCreate({ name: 'w7-anvil' }, known, { first: {}, rest: {} })
    const consent = previewCreate('consent', {}, {})
    expect(shownCredits(solo.member)).toBe(shownCredits(consent))
    expect(solo.member.credits).toBe(consent.credits)
    expect(solo.member.admit.balance).toBeGreaterThanOrEqual(consent.credits)
  })
})

describe('a new pull request', () => {
  // The re-walk's PR: a short title, no description, `main` ← a feature branch, its head.
  const input = { title: 'Add the anvil readme', body: '', baseRefName: 'main', sourceRepoId: 'Repo1', sourceRefName: 'w7/anvil-readme', headOid: 'a'.repeat(40) }

  it("reads the repo's and the author's first PR, and the author's first forge-collab write", async () => {
    reads.empty.set('repoId', true)
    reads.empty.set('$ownerId', true)
    reads.nonce = 3n
    expect(await patchFirsts(sdk, repo, 'Author1')).toEqual({ contract: false, target: false, repo: true, authorInRepo: false, author: true, member: false })
    expect(reads.queries).toEqual([
      expect.objectContaining({ dataContractId: 'Collab', documentTypeName: 'patch', where: [['repoId', '==', 'Repo1']], orderBy: [['number', 'asc']], limit: 1 }),
      expect.objectContaining({ dataContractId: 'Collab', documentTypeName: 'patch', where: [['$ownerId', '==', 'Author1']], orderBy: [['repoId', 'asc'], ['number', 'asc']], limit: 1 }),
    ])
  })

  it('leaves a failed read and the source branch unknown', async () => {
    reads.empty.set('repoId', new Error('down'))
    reads.empty.set('$ownerId', false)
    reads.nonce = new Error('down')
    // Its own author: `contractFirst` keeps a proved write for the session.
    const first = await patchFirsts(sdk, repo, 'Author2')
    expect(first).toEqual({ target: false, authorInRepo: false, author: false, member: false })
    expect('sourceRef' in first).toBe(false)
  })

  it('shows at or slightly above the 0.00156 charged for a new author\'s first PR in a repo; the bound is unchanged', () => {
    const bound = composeCost(repo, 'patch', input)
    const before = dash(shownCredits(bound))
    const shown = showing(bound, composeCost(repo, 'patch', input, { contract: false, target: false, repo: true, authorInRepo: false, author: true, member: false }))
    expect(before).toBeLessThan(0.00156)
    expect(dash(shownCredits(shown))).toBeGreaterThanOrEqual(0.00156)
    expect(dash(shownCredits(shown))).toBeLessThan(0.00156 * 1.1)
    expect(shown.credits).toBe(bound.credits)
    expect(shown.admit).toEqual(bound.admit)
  })

  it('a returning author in a repo with PRs still sees the steady estimate', () => {
    const bound = composeCost(repo, 'patch', input)
    const steady = showing(bound, composeCost(repo, 'patch', input, { contract: false, target: false, repo: false, authorInRepo: false, author: false, member: false }))
    expect(shownCredits(steady)).toBe(shownCredits(bound))
  })
})

describe('inviting a member', () => {
  it("prices the change with its members and the inviter's hello, and the inviter's orgMember when it has none", () => {
    expect(dash(shownCredits(inviteCost(2)))).toBeCloseTo(0.0009464, 6)
    expect(inviteCost(16).credits).toBeGreaterThan(inviteCost(2).credits)
    expect(inviteCost(2, true).credits - inviteCost(2).credits).toBe(Math.ceil(64_000_000 * 1.06))
  })
})
