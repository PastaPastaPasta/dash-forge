import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import { previewRepoEdit } from '../repo/settings'
import { HEADROOM, previewCreate, previewCredits, previewDelete, previewReplace, shownCredits, sumPreviews } from '../sdk/cost'
import { formatDash } from '../view/format'
import { inviteCost, newRequestCost, orgChangeCost, orgWritesCost, soloMemberPart, writesCost, type OrgWriteCount } from './cost'

/** Cases dg checks too (crates/dg/src/org/cost.rs): the same messages show the same charge. */
const SHARED = JSON.parse(readFileSync(resolve(__dirname, '../../../forge-contracts/fixtures/org/cost-v1.json'), 'utf8')) as {
  cases: (OrgWriteCount & { name: string; bound: number; expected: number })[]
}

/** Charges of real `orgMessage` writes on testnet (2026-12-06, Platform Explorer fees, credits); shown estimates stay at or up to 10% above. */
const CHARGED = {
  // 7X4AP1C… asking for a repository: three proposals, then its signature on each.
  repoRequest: [59_557_720, 56_362_180, 60_860_060, 45_383_340, 45_023_080, 44_522_840],
  // DUwbZtM… signing that request last: a signature on each part, then each part's send record.
  completingSign: [45_193_160, 44_441_740, 44_978_920, 42_886_220, 40_872_120, 41_044_780],
  // HsdWPyL… inviting a third member: the key change naming three members, then its hello.
  invite3: [47_998_020, 41_926_800],
  // HsdWPyL… asking for a key change: the identity update, roster and profile proposals with signatures.
  keyChangeRequest: [61_045_100, 64_758_200, 58_782_520, 58_861_760, 44_675_700, 43_406_780],
}

const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0)

describe('org message estimates', () => {
  it.each([
    ['a repository request (3 parts)', newRequestCost(3), CHARGED.repoRequest],
    ['a key change request (3 parts)', newRequestCost(3), CHARGED.keyChangeRequest],
    ['a signature that completes a 3-part request', orgWritesCost({ approvals: 3, broadcasts: 3 }), CHARGED.completingSign],
    ['inviting a third member', inviteCost(3), CHARGED.invite3],
  ])('shows %s at or a little above what testnet charged', (_, cost, charged) => {
    const shown = shownCredits(cost)
    expect(shown).toBeGreaterThanOrEqual(sum(charged))
    expect(shown / sum(charged)).toBeLessThan(1.1)
  })

  it('keeps the headroomed bound and admission for the write checks', () => {
    const cost = newRequestCost(2)
    expect(cost.credits).toBe(2 * Math.ceil(70_000_000 * HEADROOM) + 2 * Math.ceil(45_000_000 * HEADROOM))
    expect(cost.admit.budget).toBe(cost.credits + Math.ceil(70_000_000 * HEADROOM))
    expect(shownCredits(cost)).toBeLessThan(cost.credits)
  })

  it("shows a member's first write (orgMember and orgShare) at its bound", () => {
    expect(shownCredits(newRequestCost(1, true)) - shownCredits(newRequestCost(1))).toBe(Math.ceil(64_000_000 * HEADROOM) + Math.ceil(61_000_000 * HEADROOM))
  })

  it.each(SHARED.cases.map((c) => [c.name, c] as const))('agrees with dg on %s', (_, c) => {
    const cost = orgWritesCost(c)
    expect(cost.credits).toBe(c.bound)
    expect(shownCredits(cost)).toBe(c.expected)
  })
})

describe('who pays for an organization change', () => {
  // The re-walk's description edit (2026-12-06): the 1-of-1 organization paid 6,720,000 credits, its member nothing.
  const description = previewRepoEdit({ description: 'fx1206 rewalk 1-of-1 org repo, edited' })
  const shownDash = (credits: number): string => formatDash(credits / 1e11)

  it('a 1-of-1 organization: the member pays nothing and the organization pays the edit itself', () => {
    const c = orgChangeCost(true, 1, description)
    expect(c.member.credits).toBe(0)
    expect(c.member.admit).toEqual({ budget: 0, balance: 0 })
    expect(c.org).toBe(description)
    expect(shownCredits(c.org!)).toBeGreaterThanOrEqual(6_720_000)
    expect(shownDash(shownCredits(c.org!))).not.toBe(shownDash(shownCredits(newRequestCost(1))))
  })

  it("a 1-of-1 organization: the member's own write (a consent) is its part, checked with the margin", () => {
    const consent = previewCreate('consent')
    expect(orgChangeCost(true, 3, description, { own: consent }).member).toEqual(soloMemberPart(consent))
  })

  it('a 2-of-2 organization: the member pays the request (~0.00113 DASH for one part), the organization nothing yet', () => {
    const c = orgChangeCost(false, 1, description)
    expect(c.member).toEqual(newRequestCost(1))
    expect(shownDash(shownCredits(c.member))).toBe('0.00113')
    expect(c.org).toBeNull()
    expect(orgChangeCost(false, 1, description, { member: true }).member).toEqual(newRequestCost(1, true))
  })
})

describe("a 1-of-1 organization's writes as built", () => {
  it('prices each write by what it states: a create with every first-write subtree, a whole replace, a delete', () => {
    const repo = { name: 'acme', description: 'A repo', topics: ['rust'] }
    expect(writesCost([])).toEqual(previewCredits(0))
    expect(
      writesCost([
        { action: 'replace', contractId: 'c', documentType: 'repo', documentId: 'r', revision: 2n, data: repo },
        { action: 'delete', contractId: 't', documentType: 'topic', documentId: 'old' },
        { action: 'create', contractId: 't', documentType: 'topic', data: { name: 'rust' } },
      ]),
    ).toEqual(sumPreviews([previewReplace('repo', repo), previewDelete('topic'), previewCreate('topic', { name: 'rust' })]))
  })
})
