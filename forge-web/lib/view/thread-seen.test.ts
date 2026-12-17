/** The chain time a thread page's read shows, and the marks made from it (wave 20). */

import { beforeEach, describe, expect, it } from 'vitest'

import { idbPut, resetMemoryStores } from '../idb'
import { loadItems, markThreadSeen, threadKeyOf, type InboxItem } from './inbox'
import type { IssueThread, MembersOnlyTarget, PullThread } from './issues-view'
import { threadSeenAt } from './thread-seen'

const ME = 'HwhCv9N5BHsbGNLzDR4tnZnqJ6VxtwJSLsM4aUWn2Tnr'
const REPO = { id: '8H5JaQm8Z765UunuttoUuVsVMCmDoy2EBKgmGKYpdB2z', ownerId: ME, name: 'demo', private: false }

const issueRead = (over: Partial<Record<string, unknown>> = {}): IssueThread =>
  ({
    issue: { createdAt: 1_000, updatedAt: 1_500 },
    timeline: [
      { kind: 'comment', at: 2_000, comment: { createdAt: 2_000 } },
      { kind: 'review', at: 2_500, review: { createdAt: 2_500 }, comments: [{ createdAt: 2_700 }], expected: 1 },
      { kind: 'transition', at: 2_200, transition: {} },
    ],
    membersOnly: [{ item: { createdAt: 2_600 } }],
    ...over,
  }) as unknown as IssueThread

describe('threadSeenAt', () => {
  it('is the newest document the read returned, never the device clock', () => {
    expect(threadSeenAt(issueRead())).toBe(2_700)
    expect(threadSeenAt(issueRead({ timeline: [], membersOnly: [] }))).toBe(1_500)
  })

  it('counts a PR’s comments and reviews, and a members-only target’s placeholder and replies', () => {
    const pull = { pull: { createdAt: 1_000, updatedAt: 1_000 }, comments: [{ createdAt: 3_000 }], reviews: [{ createdAt: 3_500 }], timeline: [], membersOnly: [] } as unknown as PullThread
    expect(threadSeenAt(pull)).toBe(3_500)
    const target = { placeholder: { createdAt: 900 }, number: 3, open: true, merged: false, comments: 1, timeline: [{ kind: 'comment', at: 1_200, comment: { createdAt: 1_200 } }] } as unknown as MembersOnlyTarget
    expect(threadSeenAt(target)).toBe(1_200)
    expect(threadSeenAt({ ...target, open: false, stateAt: 1_700 })).toBe(1_700)
  })

  it('is null while nothing is read', () => {
    expect(threadSeenAt(null)).toBeNull()
    expect(threadSeenAt(undefined)).toBeNull()
  })
})

describe('a page read older than the device clock', () => {
  beforeEach(() => resetMemoryStores())
  it('reads what it showed, not a comment posted after the read (a fast clock or a lagging node)', async () => {
    const item = (id: string, at: number): InboxItem => ({ id, kind: 'comment', repo: REPO, target: { kind: 'issue', number: 1, title: 'x' }, what: 'commented', actor: 'OTHER', at, read: false })
    await idbPut('inbox', `devnet:${ME}:item:SHOWN`, item('SHOWN', 2_000))
    // Posted after the newest document the node returned, still long before the device clock.
    await idbPut('inbox', `devnet:${ME}:item:LATER`, item('LATER', 2_800))
    const read = issueRead()
    expect(Date.now()).toBeGreaterThan(2_800)
    await markThreadSeen('devnet', ME, threadKeyOf(REPO.id, 'issue', 1), threadSeenAt(read)!)
    expect(Object.fromEntries((await loadItems('devnet', ME)).map((i) => [i.id, i.read]))).toEqual({ SHOWN: true, LATER: false })
  })
})
