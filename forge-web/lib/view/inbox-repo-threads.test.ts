/**
 * Wave 20: a comment in a recent thread of a repo I own or write to reaches me, as GitHub's
 * watching does, though I never took part; a mention of me in it makes me follow the thread.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'
import { beforeEach, describe, expect, it } from 'vitest'

import { idbGet, idbPut, resetMemoryStores } from '../idb'
import type { DocumentQuery } from '../sdk'
import { MAX_REPO_THREADS, MAX_REPO_THREADS_PER_REPO, REPO_THREAD_WINDOW_MS, loadItems, pollOnce, withRepoThreads, type InboxItem, type RepoReason, type Subscriptions } from './inbox'
import { listParticipation } from './participation'

const ME = 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr'
const OTHER = '7Ej2YTftCL23mVwvhviak8ZJMmpqcsVj7CU5KPxzyy4h'
const REPO_ID = '8H5JaQm8Z765UunuttoUuVsVMCmDoy2EBKgmGKYpdB2z'
const REPO = { id: REPO_ID, ownerId: ME, name: 'demo', private: false }
const ISSUE_ID = 'CR1u2SvFB97NvTF5zoqtYjjP4t2M5PyKEgFqPkKVThZP'
const FORGE = { core: 'CORE', collab: 'COLLAB', community: 'COMMUNITY', group: 'GROUP' }
const DAY = 24 * 60 * 60_000

beforeEach(() => resetMemoryStores())

const subsFor = (reason: RepoReason, repo = REPO): Subscriptions => ({ at: 0, repos: [{ repo, reason }], threads: [], droppedRepos: 0, droppedThreads: 0 })
const opened = (id: string, number: number, at: number, over: Partial<InboxItem> = {}): InboxItem => ({
  id,
  kind: 'issue',
  repo: REPO,
  target: { kind: 'issue', number, title: `Issue ${number}` },
  what: 'opened an issue',
  actor: OTHER,
  at,
  read: true,
  ...over,
})

describe('withRepoThreads', () => {
  const now = 100 * DAY

  it("follows the newest issues and PRs opened in a repo I own or write to, from when each was opened", () => {
    const items = [opened('a', 1, now - DAY), opened('b', 2, now - 2 * DAY, { kind: 'pull', target: { kind: 'pull', number: 2, title: 'PR 2' } }), opened('c', 3, now - 20 * DAY)]
    const out = withRepoThreads(subsFor('owner'), items, now)
    expect(out.threads.map((t) => [t.id, t.kind, t.number, t.reason, t.since])).toEqual([
      ['a', 'issue', 1, 'watching', now - DAY],
      ['b', 'pull', 2, 'watching', now - 2 * DAY],
    ])
    expect(now - 20 * DAY < now - REPO_THREAD_WINDOW_MS).toBe(true)
  })

  it('keeps the threads I follow already, and caps the rest at the newest', () => {
    const many = Array.from({ length: MAX_REPO_THREADS + 3 }, (_, i) => opened(`t${i}`, i + 1, now - i * 1000, { repo: { ...REPO, id: `R${i % 3}` } }))
    const repos = [0, 1, 2].map((i) => ({ repo: { ...REPO, id: `R${i}` }, reason: 'writer' as const }))
    const followed: Subscriptions = { ...subsFor('writer'), repos, threads: [{ id: 't0', kind: 'issue', number: 1, title: 'Issue 1', repo: REPO, reason: 'commented', since: 5 }] }
    const out = withRepoThreads(followed, many, now)
    expect(out.threads[0]).toEqual(followed.threads[0])
    expect(out.threads.slice(1).map((t) => t.id)).toEqual(many.slice(1, MAX_REPO_THREADS + 1).map((i) => i.id))
  })

  it("leaves out a repo I only read, watch or starred, and what isn't a new issue or PR", () => {
    for (const reason of ['reader', 'watched', 'starred'] as const) expect(withRepoThreads(subsFor(reason), [opened('a', 1, now)], now).threads).toEqual([])
    const comment = opened('c', 1, now, { kind: 'comment', what: 'commented' })
    expect(withRepoThreads(subsFor('owner'), [comment], now).threads).toEqual([])
  })

  it('leaves room for the other repos when one is busy', () => {
    const OTHER_REPO = { ...REPO, id: 'OTHER-REPO' }
    const busy = Array.from({ length: 8 }, (_, i) => opened(`b${i}`, i + 1, now - i * 1000))
    const quiet = opened('q', 1, now - 9000, { repo: OTHER_REPO })
    const subs: Subscriptions = { ...subsFor('owner'), repos: [{ repo: REPO, reason: 'owner' }, { repo: OTHER_REPO, reason: 'maintainer' }] }
    const out = withRepoThreads(subs, [...busy, quiet], now)
    expect(out.threads.map((t) => t.id)).toEqual([...busy.slice(0, MAX_REPO_THREADS_PER_REPO).map((i) => i.id), 'q'])
  })
})

/** A chain of documents answering `==`, `in` and `>` / `>=` where clauses. */
function chainSdk(docs: readonly Record<string, unknown>[]): EvoSDK {
  const holds = (d: Record<string, unknown>, [f, op, v]: readonly unknown[]): boolean => {
    const x = d[f as string]
    if (op === 'in') return (v as unknown[]).includes(x)
    if (op === '==') return x === v
    return op === '>' ? (x as number) > (v as number) : op === '>=' ? (x as number) >= (v as number) : (x as number) <= (v as number)
  }
  return {
    contracts: { fetch: async () => ({ schemas: {} }) },
    documents: {
      query: async (q: DocumentQuery) => {
        const rows = docs.filter((d) => d['type'] === q.documentTypeName && (q.where ?? []).every((w) => holds(d, w)))
        return new Map(rows.slice(0, q.limit ?? 100).map((d) => [String(d['$id']), d]))
      },
    },
  } as unknown as EvoSDK
}

describe('a comment in my repo', () => {
  it('reaches me though I never took part, and a mention in it makes me follow the thread', async () => {
    const subs: Subscriptions = { ...subsFor('owner'), at: 1000 }
    await idbPut('inbox', `devnet:${ME}:subs`, subs)
    const sdk = chainSdk([
      { type: 'issue', $id: ISSUE_ID, $ownerId: OTHER, $createdAt: 1500, repoId: REPO_ID, number: 1, title: 'Help', body: 'Something broke' },
      { type: 'comment', $id: 'cm1', $ownerId: OTHER, $createdAt: 1800, repoId: REPO_ID, targetId: ISSUE_ID, body: 'Friendly ping, @alice' },
    ])
    // The first poll finds the new issue; the next follows its comments.
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 2000, name: 'alice.dash' })
    await pollOnce(sdk, 'devnet', FORGE, ME, { now: 3000, name: 'alice.dash' })
    const items = await loadItems('devnet', ME)
    expect(items.map((i) => [i.id, i.kind, i.what, i.reason ?? null])).toEqual([
      ['cm1', 'comment', 'commented', 'mention'],
      [ISSUE_ID, 'issue', 'opened an issue', null],
    ])
    expect(await listParticipation('devnet', ME)).toEqual([{ targetId: ISSUE_ID, reason: 'mentioned', at: 1800 }])
    // Never stored: the stored subscriptions are still what I took part in.
    expect(((await idbGet('inbox', `devnet:${ME}:subs`)) as Subscriptions).threads).toEqual([])
  })
})
