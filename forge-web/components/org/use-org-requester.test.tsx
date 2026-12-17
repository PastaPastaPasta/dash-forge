// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { participantKeys, seedFromMnemonic } from '@/lib/org/derive'
import { lockAll, type OrgRecord, type Unlocked } from '@/lib/org/store'

const PHRASE = `${'abandon '.repeat(11)}about`
const ME = participantKeys(seedFromMnemonic(PHRASE)).authPub
const ORG_ID = 'Org1111111111111111111111111111111111111111'
const multisigMade: OrgRecord = {
  network: 'testnet',
  orgId: ORG_ID,
  room: 't_000102030405060708090a0b0c0d0e0f',
  relay: 'https://multisig.dashhq.org',
  authPub: ME,
  label: 'Acme',
  threshold: 2,
  members: [
    { index: 1, name: 'p1', authPub: ME },
    { index: 2, name: 'p2', authPub: 'b'.repeat(64) },
  ],
}
const forgeMade: OrgRecord = { ...multisigMade, room: ORG_ID }

const SIGNER = 'Me1111111111111111111111111111111111111111'
const auth = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => auth.value }))
const orgKey = vi.hoisted(() => ({ state: 'off' as string, existing: vi.fn(), phrase: vi.fn(), unlocked: vi.fn(), pointer: vi.fn() }))
vi.mock('@/hooks/use-org-key', () => ({ useOrgKey: () => orgKey }))
const orgs = vi.hoisted(() => ({ records: [] as OrgRecord[], threshold: 2 }))
vi.mock('@/hooks/use-orgs', () => ({
  ORGS_ON: true,
  refreshOrgs: () => undefined,
  useOrgRecords: () => orgs.records,
  useOrgView: () => ({ view: { members: [{ ownerId: 'Me1111111111111111111111111111111111111111' }], roster: { threshold: orgs.threshold, cid: 'c' }, requests: [] }, error: null, polling: false, reload: () => undefined }),
}))
const guard = vi.hoisted(() => vi.fn())
vi.mock('./use-org-guard', () => ({ useOrgWriteGuard: () => guard }))
const svc = vi.hoisted(() => ({ create: vi.fn(), solo: vi.fn(), state: null as unknown }))
vi.mock('@/lib/org/service', async (orig) => ({ ...(await orig<typeof import('@/lib/org/service')>()), createRequest: svc.create, ceremonyStateOf: () => svc.state }))
vi.mock('@/lib/org/grow-service', async (orig) => ({ ...(await orig<typeof import('@/lib/org/grow-service')>()), soloWrites: svc.solo }))
vi.mock('@/lib/constants', async (orig) => {
  const real = await orig<typeof import('@/lib/constants')>()
  const net = real.NETWORKS[real.DEFAULT_NETWORK]
  return { ...real, NETWORKS: { ...real.NETWORKS, [real.DEFAULT_NETWORK]: { ...net, v2: net.v2 ?? ({} as NonNullable<typeof net.v2>) } } }
})
// The wallet SDK behind mnemonic checks doesn't load in jsdom.
vi.mock('@/lib/auth/hd', async (orig) => ({ ...(await orig<typeof import('@/lib/auth/hd')>()), isValidMnemonic: async () => true }))
const orgBalance = vi.hoisted(() => ({ value: undefined as bigint | undefined }))
vi.mock('@/lib/sdk', async (orig) => ({ ...(await orig<typeof import('@/lib/sdk')>()), ensureSdk: async () => ({ identities: { balance: async () => orgBalance.value } }) }))

const { UnlockCancelled, useOrgRequester } = await import('./use-org-requester')
const { newRequestCost, soloMemberPart } = await import('@/lib/org/cost')
const { previewCreate, previewCredits } = await import('@/lib/sdk/cost')
const { creditsAsDash } = await import('@/lib/view/format')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const router = { push: vi.fn(), replace: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }
const sent = vi.fn()
const SOLO_NEED = previewCredits(1_000_000)
const ORG_PART = previewCredits(7_000_000)
const shown = vi.hoisted(() => ({ cost: null as unknown }))
const harness = vi.hoisted(() => ({ own: true, specs: [] as unknown[] }))

function Harness(): JSX.Element {
  const r = useOrgRequester(ORG_ID)
  const cost = r.cost(1, ORG_PART, harness.own ? SOLO_NEED : undefined)
  shown.cost = cost
  return (
    <>
      <button
        data-testid="send"
        onClick={() => void r.submit(async () => ({ specs: harness.specs }) as never, undefined, cost).then(sent, (e: unknown) => sent(e))}
      >
        Send
      </button>
      {r.dialog}
    </>
  )
}

let host: HTMLDivElement
let root: Root
const render = (): void =>
  act(() =>
    root.render(
      <AppRouterContext.Provider value={router as never}>
        <Harness />
      </AppRouterContext.Provider>,
    ),
  )
const q = (id: string): HTMLElement | null => document.querySelector(`[data-testid="${id}"]`)
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await act(async () => await Promise.resolve())
}
const send = async (): Promise<void> => {
  await act(async () => q('send')!.click())
  await settle()
}
const typePhrase = (input: HTMLInputElement, value: string): void =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
const signedWith = (): string => (svc.create.mock.calls[0]![2] as Unlocked).keys.authPub

const SIGNED_IN = { identity: SIGNER, signer: { identityId: SIGNER }, isLoading: false, locked: false, logout: () => undefined }

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  svc.create.mockResolvedValue('0123456789abcdef')
  guard.mockReturnValue(true)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  lockAll()
  vi.resetAllMocks()
  auth.value = {}
  orgKey.state = 'off'
  orgs.threshold = 2
  svc.state = null
  orgBalance.value = undefined
  harness.own = true
  harness.specs = []
})

describe("the write guard's amount", () => {
  it("guards a 1-of-1 organization's write with the part its confirm showed, and a request with the request's cost", async () => {
    auth.value = { ...SIGNED_IN, unlockScope: 'full' }
    orgKey.state = 'ready'
    orgKey.existing.mockResolvedValue(PHRASE)
    orgs.records = [forgeMade]
    render()
    await send()
    await vi.waitFor(() => expect(svc.create).toHaveBeenCalledTimes(1))
    expect(guard).toHaveBeenLastCalledWith(newRequestCost(0, false), 'ask the co-signers')

    orgs.threshold = 1
    svc.state = { ceremonies: {} }
    render()
    await send()
    await vi.waitFor(() => expect(svc.solo).toHaveBeenCalledTimes(1))
    expect(guard).toHaveBeenLastCalledWith(soloMemberPart(SOLO_NEED), 'ask the co-signers')
    expect(svc.create).toHaveBeenCalledTimes(1)
  })

  it("a 1-of-1 organization's change the member writes nothing for: shown and guarded as nothing, the organization's part apart", async () => {
    auth.value = { ...SIGNED_IN, unlockScope: 'full' }
    orgKey.state = 'ready'
    orgKey.existing.mockResolvedValue(PHRASE)
    orgs.records = [forgeMade]
    harness.own = false
    render()
    expect(shown.cost).toEqual({ member: newRequestCost(1, false), org: null })

    orgs.threshold = 1
    svc.state = { ceremonies: {} }
    orgBalance.value = 7_000_000n
    render()
    expect(shown.cost).toEqual({ member: previewCredits(0), org: ORG_PART })
    await send()
    await vi.waitFor(() => expect(svc.solo).toHaveBeenCalledTimes(1))
    expect(guard).toHaveBeenLastCalledWith(previewCredits(0), 'ask the co-signers')
  })

  it("refuses a 1-of-1 organization's change its balance can't pay for, before anything is signed", async () => {
    auth.value = { ...SIGNED_IN, unlockScope: 'full' }
    orgKey.state = 'ready'
    orgKey.existing.mockResolvedValue(PHRASE)
    orgs.records = [forgeMade]
    orgs.threshold = 1
    svc.state = { ceremonies: {} }
    orgBalance.value = 2_000_000n
    harness.specs = [{ action: 'create', contractId: 'c', documentType: 'topic', data: { name: 'rust' } }]
    render()
    await send()
    await vi.waitFor(() => expect(sent).toHaveBeenCalledWith(expect.any(Error)))
    const short = previewCreate('topic', { name: 'rust' }).admit.balance - 2_000_000
    expect(String((sent.mock.calls.at(-1) as [Error])[0].message)).toContain(`Acme's balance (${creditsAsDash(2_000_000)} DASH) doesn't cover this change: it needs ${creditsAsDash(short)} DASH more. Nothing was sent.`)
    expect(svc.solo).not.toHaveBeenCalled()
    expect(orgKey.existing).not.toHaveBeenCalled()
  })

  it("checks a 1-of-1 organization's balance against the writes as built, not the confirm's preview", async () => {
    auth.value = { ...SIGNED_IN, unlockScope: 'full' }
    orgKey.state = 'ready'
    orgKey.existing.mockResolvedValue(PHRASE)
    orgs.records = [forgeMade]
    orgs.threshold = 1
    svc.state = { ceremonies: {} }
    orgBalance.value = 2_000_000n
    harness.specs = [{ action: 'delete', contractId: 'c', documentType: 'topic', documentId: 'd' }]
    render()
    await send()
    await vi.waitFor(() => expect(svc.solo).toHaveBeenCalledTimes(1))
  })
})

describe('an organization request from outside the org pages, on a reloaded (locked) tab', () => {
  it('a Forge-made organization offers the tab Unlock, then signs with the synced key and asks for no phrase', async () => {
    const unlockMore = vi.fn(async () => {
      auth.value = { ...auth.value, unlockScope: 'full' }
      orgKey.state = 'ready'
    })
    auth.value = { ...SIGNED_IN, unlockScope: 'signing', vaults: [{ identityId: SIGNER, methods: ['passphrase'] }], controller: { unlockMore } }
    orgKey.state = 'no-sync'
    orgKey.existing.mockResolvedValue(PHRASE)
    orgs.records = [forgeMade]
    render()
    await send()

    expect(q('org-unlock-tab')?.textContent).toContain('Unlock this tab to sign')
    expect(document.body.textContent).not.toContain('multisig.dashhq.org')
    expect(document.body.textContent).toContain('organization key for Acme')
    const more = q('org-unlock-use-phrase') as HTMLDetailsElement
    expect(more.open).toBe(false)
    expect(more.querySelector('summary')!.textContent).toBe('Use the organization key instead')
    expect(svc.create).not.toHaveBeenCalled()

    const field = document.querySelector('#org-unlock-tab-passphrase') as HTMLInputElement
    act(() => {
      field.value = 'pw'
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => (field.form as HTMLFormElement).requestSubmit())
    expect(unlockMore).toHaveBeenCalledWith({ passphrase: 'pw' })
    render()
    await settle()
    await vi.waitFor(() => expect(svc.create).toHaveBeenCalledTimes(1))
    expect(signedWith()).toBe(ME)
    expect(orgKey.phrase).not.toHaveBeenCalled()
    expect(orgKey.unlocked).not.toHaveBeenCalled()
    expect(router.push).toHaveBeenCalledWith(expect.stringContaining('sent=1'))
    expect(q('org-unlock-tab')).toBeNull()
  })

  it('keeps the organization key one step away: entering it signs without unlocking the tab', async () => {
    auth.value = { ...SIGNED_IN, unlockScope: 'signing', vaults: [{ identityId: SIGNER, methods: ['passphrase'] }], controller: { unlockMore: vi.fn() } }
    orgKey.state = 'no-sync'
    orgs.records = [forgeMade]
    render()
    await send()

    const submit = q('org-unlock-submit') as HTMLButtonElement
    expect(submit.textContent).toBe('Use this key')
    expect(submit.disabled).toBe(true)
    typePhrase(q('org-unlock-use-phrase')!.querySelector('[data-testid="org-phrase"]') as HTMLInputElement, PHRASE)
    expect(submit.disabled).toBe(false)
    await act(async () => submit.click())
    await vi.waitFor(() => expect(svc.create).toHaveBeenCalledTimes(1))
    expect(signedWith()).toBe(ME)
    expect(orgKey.existing).not.toHaveBeenCalled()
  })

  it('an organization made in multisig.dashhq.org still asks for its phrase there', async () => {
    auth.value = { ...SIGNED_IN, unlockScope: 'signing' }
    orgKey.state = 'no-sync'
    orgs.records = [multisigMade]
    render()
    await send()

    expect(q('org-unlock-tab')).toBeNull()
    expect(document.body.textContent).toContain('Enter the recovery phrase you use in multisig.dashhq.org for Acme')
    typePhrase(q('org-phrase') as HTMLInputElement, PHRASE)
    await act(async () => (q('org-unlock-submit') as HTMLButtonElement).click())
    await vi.waitFor(() => expect(svc.create).toHaveBeenCalledTimes(1))
    expect(signedWith()).toBe(ME)
  })

  it('an unlocked tab with the synced key signs at once, with no dialog', async () => {
    auth.value = { ...SIGNED_IN, unlockScope: 'full' }
    orgKey.state = 'ready'
    orgKey.existing.mockResolvedValue(PHRASE)
    orgs.records = [forgeMade]
    render()
    await send()
    await vi.waitFor(() => expect(svc.create).toHaveBeenCalledTimes(1))
    expect(signedWith()).toBe(ME)
    expect(q('org-unlock-submit')).toBeNull()
  })

  it('synced settings without this key fall back to the phrase, in Forge words', async () => {
    auth.value = { ...SIGNED_IN, unlockScope: 'full' }
    orgKey.state = 'ready'
    orgKey.existing.mockResolvedValue(null)
    orgs.records = [forgeMade]
    render()
    await send()
    await vi.waitFor(() => expect(q('org-unlock-problem')?.textContent).toContain("Your synced settings don't hold your key for Acme"))
    expect(q('org-phrase')).not.toBeNull()
    expect(document.body.textContent).toContain('Enter your organization recovery phrase for Acme')
    expect(document.body.textContent).not.toContain('multisig.dashhq.org')
    expect(svc.create).not.toHaveBeenCalled()
  })

  it('a synced key that is not a member of this organization is never used: the phrase is asked instead', async () => {
    auth.value = { ...SIGNED_IN, unlockScope: 'full' }
    orgKey.state = 'ready'
    orgKey.existing.mockResolvedValue(`${'zoo '.repeat(11)}wrong`)
    orgs.records = [forgeMade]
    render()
    await send()
    await vi.waitFor(() => expect(q('org-unlock-problem')?.textContent).toContain("Your synced settings don't hold your key for Acme"))
    expect(orgKey.existing).toHaveBeenCalledTimes(1)
    expect(svc.create).not.toHaveBeenCalled()
    typePhrase(q('org-phrase') as HTMLInputElement, PHRASE)
    await act(async () => (q('org-unlock-submit') as HTMLButtonElement).click())
    await vi.waitFor(() => expect(svc.create).toHaveBeenCalledTimes(1))
    expect(signedWith()).toBe(ME)
  })

  it('while the synced key is read after the unlock, the dialog says so and then signs', async () => {
    auth.value = { ...SIGNED_IN, unlockScope: 'full' }
    orgKey.state = 'checking'
    orgKey.existing.mockResolvedValue(PHRASE)
    orgs.records = [forgeMade]
    render()
    await send()
    expect(q('org-unlock-reading')?.textContent).toBe('Reading your organization key…')
    expect(q('org-phrase')).toBeNull()
    expect(q('org-unlock-submit')).toBeNull()
    expect(svc.create).not.toHaveBeenCalled()
    orgKey.state = 'ready'
    render()
    await settle()
    await vi.waitFor(() => expect(svc.create).toHaveBeenCalledTimes(1))
    expect(signedWith()).toBe(ME)
  })

  it('Cancel sends nothing, and the next ask starts empty', async () => {
    auth.value = { ...SIGNED_IN, unlockScope: 'signing', vaults: [{ identityId: SIGNER, methods: ['passphrase'] }], controller: { unlockMore: vi.fn() } }
    orgKey.state = 'no-sync'
    orgs.records = [forgeMade]
    render()
    await send()
    typePhrase(q('org-unlock-use-phrase')!.querySelector('[data-testid="org-phrase"]') as HTMLInputElement, PHRASE)
    await act(async () => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!.click())
    await settle()
    expect(sent).toHaveBeenCalledWith(expect.any(UnlockCancelled))
    expect(svc.create).not.toHaveBeenCalled()
    await send()
    expect((q('org-unlock-use-phrase')!.querySelector('[data-testid="org-phrase"]') as HTMLInputElement).value).toBe('')
  })
})
