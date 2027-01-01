/**
 * A member change is done only once it is: a node a block behind that lists no such membership, or
 * still lists the old one, is asked again rather than believed.
 */
import type { EvoSDK } from '@dashevo/evo-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ALICE = 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr'
const BOB = 'CJao2MVHL4x3f2Ko2xTUibnZ8G1t9exTPtvJnCbHAgDH'
type Row = Record<string, unknown>
const chain = vi.hoisted(() => ({
  /** What stands on the chain, by document type. */
  rows: {} as Record<string, Record<string, unknown>[]>,
  /** Answers of a node behind, taken first. */
  behind: [] as Record<string, unknown>[][],
  wrote: [] as string[],
  createFails: null as Error | null,
}))

vi.mock('../sdk', async (importOriginal) => {
  const real = await importOriginal<typeof import('../sdk')>()
  return {
    ...real,
    queryAllDocuments: vi.fn(async () => []),
    queryDocumentsWithProof: vi.fn(async (_sdk: unknown, q: { documentTypeName: string }) => ({
      documents: (q.documentTypeName === 'writer' ? chain.behind.shift() : undefined) ?? chain.rows[q.documentTypeName] ?? [],
    })),
    createDocumentIdempotent: vi.fn(async (_sdk: unknown, _a: unknown, p: { documentType: string; data: Record<string, unknown> }) => {
      if (chain.createFails !== null) throw chain.createFails
      chain.wrote.push(`add ${String(p.data['role'])}`)
      chain.rows[p.documentType] = [{ $id: 'new', ...p.data }]
      return { documentId: 'new', confirmed: true, cost: { credits: 0, dash: 0 }, actualCredits: null }
    }),
    deleteDocumentIdempotent: vi.fn(async (_sdk: unknown, _a: unknown, p: { documentType: string }) => {
      chain.wrote.push('delete')
      chain.rows[p.documentType] = []
      return { deleted: true, actualCredits: null }
    }),
  }
})
vi.mock('./contract-shape', () => ({ contractHasProperty: vi.fn(async () => true), contractAdmitsBots: vi.fn(async () => true) }))

import { ConsensusRefusal, UnconfirmedWriteError, type WriteAuth } from '../sdk'
import { DUPLICATE_UNIQUE_CODE } from '../sdk/write'
import type { RepoRef } from './contract'
import { changeMemberRole, grantMembershipDoc, MemberRoleTakenError, revokeMember } from './writes'

const FORGE = {
  core: 'A2KL77ngVM1ft1t1em2XKt1rWCBZANdAJMyfWrDGCcd1',
  collab: 'C1zHeeG7EUudXdB5ZyDQnXVU35hrCfvd1fRCybXEqaPS',
  community: 'E24SPCssqYzFQmjcQ1hNmiLXrzz1o9AqTv54tuWNkgHz',
  group: '6dV3kMBWHGR7pLKrHToMBQgbTpjqeE2VAyCEWmLbrkWC',
}
const REPO: RepoRef = { forge: FORGE, repoId: '8H5JaQm8Z765UunuttoUuVsVMCmDoy2EBKgmGKYpdB2z', ownerId: ALICE, name: 'demo', visibility: 'public' }
const sdk = {} as EvoSDK
const auth: WriteAuth = { identityId: ALICE, network: 'devnet', getSigningKeyWif: () => 'x' }
/** `writer` documents by the role number they carry (writer has none). */
const writer: Row = { $id: 'old' }
const triage: Row = { $id: 'old', role: 2 }
const duplicate = (): Error => new ConsensusRefusal(DUPLICATE_UNIQUE_CODE, 'Document has duplicate unique properties')

const settle = async <T>(p: Promise<T>): Promise<T | unknown> => {
  const out = p.then((v) => v as unknown, (e: unknown) => e)
  await vi.advanceTimersByTimeAsync(60_000)
  return out
}

beforeEach(() => {
  vi.useFakeTimers()
  chain.rows = { writer: [writer], consent: [{ $id: 'c' }] }
  chain.behind = []
  chain.wrote = []
  chain.createFails = null
})
afterEach(() => void vi.useRealTimers())

describe('removing a member past a node behind', () => {
  it('sends the removal after a node says there is none to remove', async () => {
    chain.behind = [[]]
    expect(await settle(revokeMember(sdk, auth, REPO, BOB, 'writer'))).toMatchObject({ deleted: true })
    expect(chain.wrote).toEqual(['delete'])
  })

  it('is done, with nothing sent, once every read says they are gone', async () => {
    chain.rows['writer'] = []
    expect(await settle(revokeMember(sdk, auth, REPO, BOB, 'writer'))).toMatchObject({ deleted: true, actualCredits: 0 })
    expect(chain.wrote).toEqual([])
  })

  it('never says it is done while nodes disagree', async () => {
    chain.behind = [[], [writer], [], [writer], [], [writer]]
    const e = await settle(revokeMember(sdk, auth, REPO, BOB, 'writer'))
    expect(e).toBeInstanceOf(UnconfirmedWriteError)
    expect((e as Error).message).toMatch(/^They still have the writer role/)
    expect(chain.wrote).toEqual([])
  })
})

describe('changing a role past a node behind', () => {
  it('removes the old role before it adds the new one', async () => {
    // current role read, then the removal's own read answers from behind
    chain.behind = [[writer], []]
    expect(await settle(changeMemberRole(sdk, auth, REPO, BOB, 'writer', 'triage'))).toMatchObject({ documentId: 'new' })
    expect(chain.wrote[0]).toBe('delete')
    expect(chain.wrote).toHaveLength(2)
  })

  it('leaves alone a role set in another tab meanwhile', async () => {
    chain.behind = [[writer], [], [writer]]
    chain.rows['writer'] = [{ $id: 'theirs', role: 3 }]
    expect(await settle(changeMemberRole(sdk, auth, REPO, BOB, 'writer', 'triage'))).toMatchObject({ message: expect.stringMatching(/^they are no longer a writer here/) })
    expect(chain.wrote).not.toContain('delete')
  })

  it('goes on after taking a same-role membership another tab set, still listed by a node behind', async () => {
    const theirs: Row = { $id: 'theirs', role: 1 }
    chain.behind = [[writer], [], [theirs], [theirs], [theirs]]
    chain.rows['writer'] = [theirs]
    expect(await settle(changeMemberRole(sdk, auth, REPO, BOB, 'writer', 'triage'))).toMatchObject({ documentId: 'new' })
    expect(chain.wrote).toEqual(['delete', 'add 2'])
  })

  it('a repeat of a change that landed is done, with nothing signed', async () => {
    chain.rows['writer'] = [triage]
    expect(await settle(changeMemberRole(sdk, auth, REPO, BOB, 'writer', 'triage'))).toMatchObject({ documentId: 'old', actualCredits: 0 })
    expect(chain.wrote).toEqual([])
  })
})

describe('an add refused because they are listed already', () => {
  it('is done when the list shows them with that very role', async () => {
    chain.createFails = duplicate()
    chain.rows['writer'] = [triage]
    chain.behind = [[], []]
    expect(await settle(grantMembershipDoc(sdk, auth, REPO, BOB, 'triage'))).toMatchObject({ documentId: 'old' })
  })

  it('is not done when what stands is another role', async () => {
    chain.createFails = duplicate()
    chain.behind = [[]]
    expect(await settle(grantMembershipDoc(sdk, auth, REPO, BOB, 'triage'))).toBeInstanceOf(MemberRoleTakenError)
  })

  it('is not done while no read shows them', async () => {
    chain.createFails = duplicate()
    chain.rows['writer'] = []
    const e = await settle(grantMembershipDoc(sdk, auth, REPO, BOB, 'triage'))
    expect(e).toBeInstanceOf(UnconfirmedWriteError)
    expect((e as Error).message).toMatch(/isn't visible on Platform yet/)
  })
})
