import { beforeEach, describe, expect, it } from 'vitest'

import { resetMemoryStores } from '../idb'
import { clearInbox, loadItems, loadSubs } from './inbox'
import { STARTED_MS, forgetRoleChange, unfinishedRoleChanges, withRoleChange } from './role-changes'

const NET = 'testnet' as const
const left = async (members: { identity: string; createdAt: number }[] = [], now?: number): Promise<[string, string, string][]> =>
  [...(await unfinishedRoleChanges(NET, 'ME', 'R', members, now))].map(([id, c]) => [id, c.from, c.to])
const stopped = (id = 'X'): Promise<void> =>
  withRoleChange(NET, 'ME', 'R', id, 'reader', 'writer', async (removing) => {
    await removing()
    throw new Error('the tab closed')
  }).catch(() => undefined)

beforeEach(() => resetMemoryStores())

describe('a role change', () => {
  it('leaves nothing behind when it finishes, or fails before the old role goes', async () => {
    expect(await withRoleChange(NET, 'ME', 'R', 'X', 'reader', 'writer', async (removing) => removing().then(() => 'ok'))).toBe('ok')
    await withRoleChange(NET, 'ME', 'R', 'X', 'reader', 'writer', () => Promise.reject(new Error('no consent'))).catch(() => undefined)
    expect(await left()).toEqual([])
  })

  it('is offered to finish when it stopped after the old role went, in that repo only', async () => {
    await stopped()
    expect(await left()).toEqual([['X', 'reader', 'writer']])
    expect((await unfinishedRoleChanges(NET, 'ME', 'OTHER', [])).size).toBe(0)
    expect((await unfinishedRoleChanges(NET, 'YOU', 'R', [])).size).toBe(0)
  })

  it('is not offered while this tab is still making it', async () => {
    await withRoleChange(NET, 'ME', 'R', 'X', 'reader', 'writer', async (removing) => {
      await removing()
      expect(await left()).toEqual([])
    })
  })

  it('is over once they are added back, however, or were never removed', async () => {
    await stopped()
    expect(await left([{ identity: 'X', createdAt: 1 }])).toEqual([])
    expect(await left()).toEqual([['X', 'reader', 'writer']])
    await left([{ identity: 'X', createdAt: Date.now() + 1 }])
    expect(await left()).toEqual([])
    await stopped()
    await left([{ identity: 'X', createdAt: 1 }], Date.now() + STARTED_MS + 1)
    expect(await left()).toEqual([])
  })

  it('goes when they are dismissed, and on sign-out; the inbox beside it is unaffected', async () => {
    await stopped()
    await stopped('Y')
    expect(await loadItems(NET, 'ME')).toEqual([])
    expect(await loadSubs(NET, 'ME')).toBeUndefined()
    await forgetRoleChange(NET, 'ME', 'R', 'X')
    expect((await left()).map(([id]) => id)).toEqual(['Y'])
    await clearInbox(NET, 'ME')
    expect(await left()).toEqual([])
  })
})
