// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { idbPut, resetMemoryStores } from '@/lib/idb'
import { orgNetworkName } from '@/lib/org/gate'
import type { ForgeChange } from '@/lib/org/grow'
import type { ForgeOrgRead, KeyChangeView } from '@/lib/org/grow-service'
import { orgCreateCost } from '@/lib/org/cost'

const ALICE = 'A'.repeat(43)
const BOB = 'B'.repeat(43)
const auth = vi.hoisted(() => ({ value: { identity: null, signer: null } as Record<string, unknown> }))
const key = vi.hoisted(() => ({ state: 'ready' as string }))
const sync = vi.hoisted(() => ({ status: { kind: 'local', syncedAt: null } as Record<string, unknown> }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => auth.value }))
vi.mock('@/hooks/use-sdk', () => ({ useSdk: () => ({ sdk: null, ready: false }) }))
vi.mock('@/hooks/use-user-sync', () => ({ useUserSyncStatus: () => sync.status }))
vi.mock('@/hooks/use-route', () => ({ usePathname: () => '/org/', useSearchParams: () => new URLSearchParams('id=Org1&join=00000000000000b2') }))
vi.mock('@/components/auth/unlock-more', () => ({ UnlockMore: ({ title, testId }: { title: string; testId: string }) => <div data-testid={testId}>{title}</div> }))
const sheet = vi.hoisted(() => ({ modes: [] as string[] }))
vi.mock('@/components/storage/sync-key-sheet', () => ({
  useSyncKeyGuard: () => () => true,
  ADD_SYNC_KEY: 'Add the sync key',
  TURN_ON_ACTION: 'Turn on sync',
  SyncKeySheet: ({ mode }: { mode: string }) => {
    sheet.modes.push(mode)
    return null
  },
}))
vi.mock('@/hooks/use-org-key', () => ({
  useOrgKey: () => ({ state: key.state, phrase: async () => 'words', existing: async () => 'words', unlocked: async () => ({}), pointer: async () => undefined }),
}))
vi.mock('@/components/ui/fiat-note', () => ({ FiatNote: ({ dash }: { dash: number }) => <span data-testid="fiat-note">{` (~${dash})`}</span> }))
const guard = vi.hoisted(() => ({ allow: true, calls: [] as unknown[][] }))
vi.mock('@/components/org/use-org-guard', () => ({ useOrgWriteGuard: () => (...a: unknown[]) => (guard.calls.push(a), guard.allow) }))

const { AddMember, NewOrganization, KeyChangeCard, JoinCard, OrgFunding, changeNeedsMyKey, changeSteps, createSteps } = await import('./grow')
const { changePartCost, inviteCost } = await import('@/lib/org/cost')
const { approveChange, isChangeApproved, resetChangeApprovals } = await import('@/hooks/use-forge-org')
const { changePartOf, keyChangeViews } = await import('@/lib/org/grow-service')
const { formatDash } = await import('@/lib/view/format')
const { ORG_DEPOSIT_DASH, ORG_DEPOSIT_DUFFS } = await import('@/lib/org/funding')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  key.state = 'ready'
  sync.status = { kind: 'local', syncedAt: null }
  auth.value = { identity: ALICE, signer: { identityId: ALICE } }
  resetMemoryStores()
  resetChangeApprovals()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const change = (hellos: (string | null)[]): ForgeChange => ({
  id: '00000000000000b2',
  envelope: 'e',
  author: 'a'.repeat(64),
  authorIdentity: ALICE,
  createdAt: 1,
  body: { forge: 1, change: '00000000000000b2', network: 'testnet', label: 'Acme', threshold: 2, members: [ALICE, BOB], keys: [{ slot: 'master', keyId: 4, purpose: 'AUTHENTICATION', securityLevel: 'MASTER' }] } as ForgeChange['body'],
  hellos: hellos.map((h, i) => (h === null ? null : { identity: [ALICE, BOB][i]!, authPub: h, name: h, transportPub: h, envelope: h })),
  config: null,
  cid: null,
})
const viewOf = (c: ForgeChange, stage: KeyChangeView['stage']): KeyChangeView => ({ change: c, ceremony: null, parts: [], stage, joined: c.hellos.filter((h) => h !== null).length, size: 2, threshold: 2, ready: false, landed: false, problems: [], expectedParts: 0 })
const current = { config: { participants: [{ index: 1, name: 'alice', authPub: 'a'.repeat(64), transportPub: '' }, { index: 2, name: 'bob', authPub: 'b'.repeat(64), transportPub: '' }] } } as unknown as ForgeOrgRead['current']
const readOf = (c: ForgeChange): ForgeOrgRead => ({ orgId: 'Org1', room: 'Org1', identity: null, changes: [c], state: { hellos: {}, ceremonies: {}, proposals: {}, messageCount: 0 }, current, bindings: new Map([[ALICE, new Set(['a'.repeat(64)])], [BOB, new Set(['b'.repeat(64)])]]), log: [] })

describe('New organization', () => {
  it('asks for a name, then Create; without sync, the one next step is turning sync on', async () => {
    await act(async () => root.render(<NewOrganization />))
    expect(host.querySelector('[data-testid="org-name"]')).not.toBeNull()
    expect((host.querySelector('[data-testid="org-create"]') as HTMLButtonElement).disabled).toBe(true)
    expect(host.textContent).toContain('You start as its only signer')
    key.state = 'no-sync'
    await act(async () => root.render(<NewOrganization key="b" />))
    expect(host.querySelector('[data-testid="org-name"]')).toBeNull()
    expect(host.querySelector('[data-testid="org-sync-first"]')).not.toBeNull()
    const link = host.querySelector('[data-testid="org-sync-link"]')!
    expect(link.textContent).toBe('Turn on sync')
    // Lands on the sync control, open, with a way back to this page.
    // (next/link drops the trailing slash the app's `trailingSlash` config keeps.)
    expect(link.getAttribute('href')).toMatch(/^\/settings\/storage\/?\?next=%2Forg%2F%3Fid%3DOrg1%26join%3D00000000000000b2#sync$/)
    sync.status = { kind: 'local', syncedAt: null, addKey: true }
    await act(async () => root.render(<NewOrganization key="c" />))
    expect(host.querySelector('[data-testid="org-sync-add"]')!.textContent).toBe('Add the sync key')
    expect(sheet.modes.at(-1)).toBe('add')
  })

  it('shows deposit and fees before creation, and only discards an unfinished setup on confirmation', async () => {
    const network = orgNetworkName()
    const storageKey = `org-create:${network}:${ALICE}`
    const pending = { change: 'draft', network, creator: ALICE, label: 'Anvil Guild', depositAddress: 'yDeposit', step: 'funding' }
    await idbPut('journal', storageKey, pending)
    await act(async () => root.render(<NewOrganization />))
    const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label)
    await act(async () => button('Discard')!.click())
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('Any DASH already sent stays at the deposit address')
    await act(async () => button('Cancel')!.click())
    expect(button('Continue creating Anvil Guild')).toBeDefined()
    await act(async () => button('Discard')!.click())
    await act(async () => button('Discard setup')!.click())
    expect(host.querySelector('#org-name')).not.toBeNull()
    expect(host.textContent).toContain(`Deposit at least ${ORG_DEPOSIT_DUFFS / 1e8} DASH`)
    expect(host.textContent).toContain(`suggest ${ORG_DEPOSIT_DASH} DASH`)
    expect(host.textContent).toContain(`You pay about ${Number(orgCreateCost().member.toPrecision(2))} DASH`)
    expect(host.textContent).toContain(`The organization pays about ${Number(orgCreateCost().org.toPrecision(2))} DASH`)
    await idbPut('journal', storageKey, { ...pending, lockTxid: 'saved' })
    await act(async () => root.render(<NewOrganization key="locked" />))
    expect(button('Continue creating Anvil Guild')).toBeDefined()
    expect(button('Discard')).toBeUndefined()
  })

  it('a reloaded tab (signing key only) is asked to unlock in place, not sent to turn sync on', async () => {
    key.state = 'no-sync'
    auth.value = { identity: ALICE, signer: { identityId: ALICE }, unlockScope: 'signing' }
    await act(async () => root.render(<NewOrganization />))
    expect(host.querySelector('[data-testid="org-sync-unlock-create-an-organization"]')!.textContent).toBe('Unlock this tab to create an organization')
    expect(host.querySelector('[data-testid="org-sync-link"]')).toBeNull()
    expect(host.textContent).not.toContain('Turn on')
  })

  it('an identity with no sync key yet (made in the browser): the one next step turns sync on with its phrase', async () => {
    key.state = 'no-sync'
    sync.status = { kind: 'local', syncedAt: null, firstKey: true }
    await act(async () => root.render(<NewOrganization />))
    expect(host.querySelector('[data-testid="org-sync-link"]')).toBeNull()
    expect(host.querySelector('[data-testid="org-sync-add"]')).toBeNull()
    expect(host.querySelector('[data-testid="org-sync-turn-on"]')!.textContent).toBe('Turn on sync')
    expect(sheet.modes.at(-1)).toBe('first')
  })

  it('shows the creation as a list of steps, one in progress', () => {
    const steps = createSteps('identity', 'Waiting')
    expect(steps.map((s) => s.state)).toEqual(['done', 'done', 'done', 'now', 'later'])
    expect(steps[3]!.detail).toBe('Waiting')
    expect(createSteps('done').every((s) => s.state === 'done')).toBe(true)
  })
})

describe('funding a new organization', () => {
  it('says why it needs its own deposit, then the minimum and suggested amounts with fiat, beside the faucet', async () => {
    await act(async () => root.render(<OrgFunding address="yAddr" faucet="https://faucet.example/" />))
    expect(host.querySelector('[data-testid="faucet-button"]')).not.toBeNull()
    const line = host.querySelector('[data-testid="org-funding-amount"]')!
    const text = line.textContent!
    expect(text.indexOf("can't create another identity")).toBeLessThan(text.indexOf('Send at least'))
    expect(text).toContain(`Send at least ${ORG_DEPOSIT_DUFFS / 1e8} DASH`)
    expect(text).toContain(`${ORG_DEPOSIT_DASH} DASH (~${ORG_DEPOSIT_DASH}) is suggested`)
    expect([...line.querySelectorAll('[data-testid="fiat-note"]')].map((n) => n.textContent)).toEqual([` (~${ORG_DEPOSIT_DUFFS / 1e8})`, ` (~${ORG_DEPOSIT_DASH})`])
    expect(host.querySelector('[data-testid="org-funding-received"]')).toBeNull()
    expect((host.querySelector('[data-testid="org-funding"] details') as HTMLDetailsElement).open).toBe(false)
  })

  it('after a deposit below the minimum, says how much arrived and keeps the address', async () => {
    const part = ORG_DEPOSIT_DUFFS / 2
    await act(async () => root.render(<OrgFunding address="yAddr" faucet="https://faucet.example/" received={part} />))
    expect(host.querySelector('[data-testid="org-funding-received"]')!.textContent).toBe(`${part / 1e8} DASH has arrived. Send the rest to the same address.`)
    expect(host.querySelector('[data-testid="org-deposit-address"]')!.textContent).toBe('yAddr')
  })

  it('without a faucet, the address to send to is open', async () => {
    await act(async () => root.render(<OrgFunding address="yAddr" faucet={undefined} />))
    expect(host.querySelector('[data-testid="faucet-button"]')).toBeNull()
    expect((host.querySelector('[data-testid="org-funding"] details') as HTMLDetailsElement).open).toBe(true)
    expect(host.querySelector('[data-testid="org-deposit-address"]')!.textContent).toBe('yAddr')
  })
})

describe('a change of signers', () => {
  it('the author sees the steps and the invite link while members join', async () => {
    const c = change(['a'.repeat(64), null])
    await act(async () => root.render(<KeyChangeCard view={viewOf(c, 'joining')} read={readOf(c)} />))
    expect(host.textContent).toContain('Change signers to 2 of 2')
    expect(host.textContent).toContain('Joined (1 of 2)')
    expect(host.querySelector('[data-testid="org-join-link"]')!.textContent).toContain('/org/?id=Org1&join=00000000000000b2&from=')
    const dg = host.querySelector<HTMLDetailsElement>('[data-testid="org-join-dg"]')!
    expect(dg.open).toBe(false)
    expect(dg.querySelector('summary')!.textContent).toBe('Using dg?')
    const lines = [...dg.querySelectorAll('code')].map((c) => c.textContent)
    expect(lines[0]).toMatch(/^dg storage sync add-key --network \S+/)
    expect(lines[1]).toMatch(/^dg org join Org1 00000000000000b2 --network \S+/)
    expect(dg.textContent).toContain('turns on settings sync first')
    expect(host.querySelector('[data-testid="org-change-approve"]')).toBeNull()
  })

  it('the dg join line names the network dg should use', async () => {
    const { dgJoinCommand } = await import('@/lib/org/grow-service')
    const { ACTIVE_NETWORK } = await import('@/lib/constants')
    expect(dgJoinCommand('Org1', 'b2', { ...ACTIVE_NETWORK, network: 'testnet', devnetName: null })).toBe('dg org join Org1 b2 --network testnet')
    expect(dgJoinCommand('Org1', 'b2', { ...ACTIVE_NETWORK, network: 'devnet', devnetName: 'sakura' })).toBe('dg org join Org1 b2 --network devnet --devnet-name sakura')
  })

  it('a current member named in it sees Approve; steps follow the stage', async () => {
    auth.value = { identity: BOB, signer: { identityId: BOB } }
    const c = change(['a'.repeat(64), null])
    await act(async () => root.render(<KeyChangeCard view={viewOf(c, 'joining')} read={readOf(c)} />))
    expect(host.querySelector('[data-testid="org-change-approve"]')!.textContent).toBe('Approve')
    const part = changePartOf(viewOf(c, 'joining'), readOf(c), BOB, false)
    expect(part.hello).toBe(true)
    expect(host.querySelector('[data-testid="org-change"] [data-testid="cost-preview"]')!.textContent).toContain(`~${formatDash(changePartCost(part).dash)} DASH`)
    expect(changeSteps(viewOf(c, 'signing')).map((s) => s.state)).toEqual(['done', 'done', 'now', 'later'])
    expect(changeSteps(viewOf(c, 'done')).every((s) => s.state === 'done')).toBe(true)
  })

  it('the invitee page says what joining is, with one button', async () => {
    auth.value = { identity: BOB, signer: { identityId: BOB } }
    const c = change(['a'.repeat(64), null])
    await act(async () => root.render(<KeyChangeCard view={viewOf(c, 'joining')} read={{ ...readOf(c), bindings: new Map([[ALICE, new Set(['a'.repeat(64)])]]) }} />))
    expect(host.querySelector('[data-testid="org-change-approve"]')).toBeNull()
    await act(async () => root.render(<JoinCard read={readOf(c)} change={c.id} label="Acme" />))
    expect(host.querySelector('h2')!.textContent).toBe('Join Acme as one of 2 signers')
    expect(host.querySelector('[data-testid="org-join-button"]')!.textContent).toBe('Join')
    auth.value = { identity: 'C'.repeat(43), signer: { identityId: 'C'.repeat(43) } }
    await act(async () => root.render(<JoinCard key="x" read={readOf(c)} change={c.id} label="Acme" />))
    expect(host.querySelector('[data-testid="org-join-not-you"]')).not.toBeNull()
  })

  it('shows what joining costs before Join is pressed: the whole part its tab then writes', async () => {
    auth.value = { identity: BOB, signer: { identityId: BOB } }
    const c = change(['a'.repeat(64), null])
    const read = { ...readOf(c), bindings: new Map([[ALICE, new Set(['a'.repeat(64)])]]) }
    await act(async () => root.render(<JoinCard read={read} change={c.id} label="Acme" />))
    const part = changePartOf(keyChangeViews(read)[0]!, read, BOB, false)
    expect(part).toMatchObject({ bind: true, hello: true, config: false, ceremony: true, proposals: [], approvals: [0, 1, 2], keep: true })
    const cost = host.querySelector('[data-testid="org-join"] [data-testid="cost-preview"]')!
    expect(cost.textContent).toContain(`~${formatDash(changePartCost(part).dash)} DASH`)
    const text = host.querySelector('[data-testid="org-join"]')!.textContent!
    expect(text.indexOf('~')).toBeLessThan(text.indexOf('Join', text.indexOf('~')))
  })

  it('a reloaded tab whose steps wait for the organization key asks to unlock in place, then the prompt goes', async () => {
    key.state = 'no-sync'
    auth.value = { identity: ALICE, signer: { identityId: ALICE }, unlockScope: 'signing' }
    const c = { ...change(['a'.repeat(64), 'b'.repeat(64)]), config: 'cfg', cid: 'cid' }
    await act(async () => root.render(<KeyChangeCard view={viewOf(c, 'signing')} read={readOf(c)} />))
    expect(host.querySelector('[data-testid="org-change-steps"] [data-state="now"]')!.textContent).toBe('Signing')
    expect(host.querySelector('[data-testid="org-sync-unlock-continue-this-change"]')!.textContent).toBe('Unlock this tab to continue this change')
    expect(host.querySelectorAll('[data-testid="org-sync-first"]')).toHaveLength(1)
    key.state = 'ready'
    auth.value = { identity: ALICE, signer: { identityId: ALICE }, unlockScope: 'full' }
    await act(async () => root.render(<KeyChangeCard view={viewOf(c, 'signing')} read={readOf(c)} />))
    expect(host.querySelector('[data-testid="org-sync-first"]')).toBeNull()
    // The unlock alone spends nothing: the tab waits for Approve.
    expect(host.querySelector('[data-testid="org-change-approve"]')!.textContent).toBe('Approve')
  })

  it("a member's tab with steps to take waits for Approve, shown with their cost; pressing it is the only way it spends", async () => {
    const c = change(['a'.repeat(64), 'b'.repeat(64)])
    const view = viewOf(c, 'joining')
    await act(async () => root.render(<KeyChangeCard view={view} read={readOf(c)} />))
    const part = changePartOf(view, readOf(c), ALICE, false)
    expect(part).toMatchObject({ config: true, ceremony: true, proposals: [0, 1, 2] })
    expect(host.querySelector('[data-testid="org-change"] [data-testid="cost-preview"]')!.textContent).toContain(`~${formatDash(changePartCost(part).dash)} DASH`)
    expect(host.querySelector('[data-testid="org-change-approve"]')!.textContent).toBe('Approve')
    // Everyone joined: no invite link left to send.
    expect(host.querySelector('[data-testid="org-join-link"]')).toBeNull()
    await act(async () => approveChange('Org1', c.id, ALICE))
    expect(host.querySelector('[data-testid="org-change-approve"]')).toBeNull()
    expect(host.querySelector('[data-testid="cost-preview"]')).toBeNull()
  })

  it('pressing Approve checks the cost with the write guard, then lets the tab go on', async () => {
    const c = change(['a'.repeat(64), 'b'.repeat(64)])
    await act(async () => root.render(<KeyChangeCard view={viewOf(c, 'joining')} read={readOf(c)} />))
    guard.allow = false
    await act(async () => (host.querySelector('[data-testid="org-change-approve"]') as HTMLButtonElement).click())
    expect(guard.calls.at(-1)).toEqual([changePartCost(changePartOf(viewOf(c, 'joining'), readOf(c), ALICE, false)), 'approve this change'])
    expect(isChangeApproved('Org1', c.id, ALICE)).toBe(false)
    guard.allow = true
    await act(async () => (host.querySelector('[data-testid="org-change-approve"]') as HTMLButtonElement).click())
    expect(isChangeApproved('Org1', c.id, ALICE)).toBe(true)
    expect(host.querySelector('[data-testid="org-change-approve"]')).toBeNull()
  })

  it('a done change this browser has not recorded asks to Finish (its share), with the cost', async () => {
    auth.value = { identity: BOB, signer: { identityId: BOB } }
    const c = { ...change(['a'.repeat(64), 'b'.repeat(64)]), config: 'cfg', cid: 'cid' }
    await act(async () => root.render(<KeyChangeCard view={viewOf(c, 'done')} read={readOf(c)} />))
    expect(host.querySelector('[data-testid="org-change-approve"]')!.textContent).toBe('Finish')
    expect(host.querySelector('[data-testid="org-change"] [data-testid="cost-preview"]')).not.toBeNull()
    expect(changePartOf(viewOf(c, 'done'), readOf(c), BOB, false)).toMatchObject({ hello: false, approvals: [], broadcasts: 0, keep: true })
  })

  it('asks for the key only when this member has a step to take', () => {
    const waiting = change(['a'.repeat(64), null])
    const everyone = change(['a'.repeat(64), 'b'.repeat(64)])
    // Joining: only the author, once everyone joined, posts the config.
    expect(changeNeedsMyKey(viewOf(waiting, 'joining'), ALICE, true)).toBe(false)
    expect(changeNeedsMyKey(viewOf(everyone, 'joining'), ALICE, true)).toBe(true)
    expect(changeNeedsMyKey(viewOf(everyone, 'joining'), BOB, true)).toBe(false)
    // Later steps: everyone who joined; not someone who has yet to join (Join or Approve asks them).
    expect(changeNeedsMyKey(viewOf(everyone, 'keys'), BOB, true)).toBe(true)
    expect(changeNeedsMyKey(viewOf(waiting, 'signing'), BOB, true)).toBe(false)
    expect(changeNeedsMyKey(viewOf(everyone, 'finishing'), 'C'.repeat(43), true)).toBe(false)
    // Done: keeping the share, until this browser records the organization.
    expect(changeNeedsMyKey(viewOf(everyone, 'done'), BOB, false)).toBe(true)
    expect(changeNeedsMyKey(viewOf(everyone, 'done'), BOB, true)).toBe(false)
    expect(changeNeedsMyKey(viewOf(everyone, 'stale'), ALICE, false)).toBe(false)
    expect(changeNeedsMyKey(viewOf(everyone, 'signing'), null, false)).toBe(false)
  })

  it('an invitee who has not joined yet is asked once, by the Join card', async () => {
    key.state = 'no-sync'
    auth.value = { identity: BOB, signer: { identityId: BOB }, unlockScope: 'signing' }
    const c = change(['a'.repeat(64), null])
    const read = { ...readOf(c), bindings: new Map([[ALICE, new Set(['a'.repeat(64)])]]) }
    await act(async () =>
      root.render(
        <>
          <JoinCard read={read} change={c.id} label="Acme" />
          <KeyChangeCard view={viewOf(c, 'joining')} read={read} />
        </>,
      ),
    )
    expect(host.querySelectorAll('[data-testid="org-sync-first"]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="org-join"] [data-testid="org-sync-first"]')).not.toBeNull()
  })
})

describe('adding a member', () => {
  it('shows what Invite costs before it is pressed', async () => {
    await act(async () => root.render(<AddMember read={readOf(change([null, null]))} label="Acme" />))
    const cost = host.querySelector('[data-testid="cost-preview"]')
    expect(cost?.textContent).toContain(`~${formatDash(inviteCost(3).dash)} DASH`)
    expect(host.querySelector('[data-testid="org-invite"]')).not.toBeNull()
  })

  it("adds the inviter's orgMember when this identity has none here yet", async () => {
    auth.value = { identity: 'C'.repeat(43), signer: { identityId: 'C'.repeat(43) } }
    await act(async () => root.render(<AddMember read={readOf(change([null, null]))} label="Acme" />))
    expect(host.querySelector('[data-testid="cost-preview"]')?.textContent).toContain(`~${formatDash(inviteCost(3, true).dash)} DASH`)
  })
})
