import { describe, expect, it, vi } from 'vitest'

vi.mock('../sdk', async (orig) => ({
  ...(await orig<object>()),
  queryDocumentsWithProof: async (_sdk: unknown, q: { documentTypeName: string }) => ({ documents: q.documentTypeName === 'issue' ? [{ $id: 'a', number: 3 }, { $id: 'b', number: 4 }] : [] }),
}))
vi.mock('../repo/private-content', async (orig) => ({
  ...(await orig<object>()),
  gateFor: () => ({ visibility: 'private', admit: async (_t: string, d: { number: number }) => (d.number === 3 ? { ok: true, doc: { ...d, title: 'Setup fails' } } : { ok: false, reason: 'badTag' }) }),
}))

import type { EvoSDK } from '@dashevo/evo-sdk'
import type { ForgeIds } from '../deployments'
import type { PrivateSession } from '../repo/private-session'
import { groupThreads, type InboxItem } from './inbox'
import { privateRepoRef, readPrivateTitles, titleWants, withTitles } from './private-titles'

const repo = { id: 'R', ownerId: 'O', name: 'team', private: true }
const item = (number: number, title: string, over: Partial<InboxItem> = {}): InboxItem => ({ id: `${number}${title}`, kind: 'issue', repo, target: { kind: 'issue', number, title }, what: 'opened', actor: 'X', at: number, read: false, ...over })

describe('private titles', () => {
  it('are wanted for the stand-ins any build stored, in private repos alone', () => {
    const threads = groupThreads([item(3, 'Read private issue'), item(4, 'Private issue'), item(5, 'Named'), item(6, 'Private issue', { repo: { ...repo, id: 'P', private: false } })])
    expect(titleWants(threads)).toEqual([{ repo, issues: [4, 3], pulls: [] }])
    expect(titleWants(threads, (k) => k.endsWith(':3'))).toEqual([{ repo, issues: [4], pulls: [] }])
  })

  it('name the threads that open and leave the rest as they were', async () => {
    const threads = groupThreads([item(3, 'Private issue'), item(4, 'Private issue')])
    const read = await readPrivateTitles({} as EvoSDK, privateRepoRef({ core: 'c', collab: 'l' } as unknown as ForgeIds, repo), {} as PrivateSession, titleWants(threads)[0]!)
    expect([...read]).toEqual([['issue:3', 'Setup fails']])
    const named = withTitles(threads, new Map([['R:issue:3', read.get('issue:3')!]]))
    expect(named.map((t) => t.target?.title)).toEqual(['Private issue', 'Setup fails'])
  })
})
