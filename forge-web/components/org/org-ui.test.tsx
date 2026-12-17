// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useOrgsStore } from '@/hooks/use-orgs'
import { cardState } from '@/lib/org/requests'
import type { OrgView, RequestView } from '@/lib/org/service'
import { dismissedRequests, forgetOrg, lockAll, saveOrg, unlockedFor, type OrgRecord } from '@/lib/org/store'
import { participantKeys, seedFromMnemonic } from '@/lib/org/derive'
import { useState } from 'react'

const auth = vi.hoisted(() => ({ value: { identity: null } as Record<string, unknown> }))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => auth.value }))
const orgKey = vi.hoisted(() => ({ state: 'off' as string, existing: vi.fn(), phrase: vi.fn() }))
vi.mock('@/hooks/use-org-key', () => ({ useOrgKey: () => orgKey }))
const svc = vi.hoisted(() => ({ sign: vi.fn(), load: vi.fn() }))
vi.mock('@/lib/org/service', async (orig) => ({ ...(await orig<typeof import('@/lib/org/service')>()), signRequest: svc.sign, loadOrg: svc.load }))
// The wallet SDK behind mnemonic checks doesn't load in jsdom.
vi.mock('@/lib/auth/hd', async (orig) => ({ ...(await orig<typeof import('@/lib/auth/hd')>()), isValidMnemonic: async () => true }))
vi.mock('@/lib/sdk', async (orig) => ({ ...(await orig<typeof import('@/lib/sdk')>()), ensureSdk: async () => ({}) }))

const { FinishedNotes, RequestCard, finishedNote } = await import('./request-card')
const { NeedsSignature } = await import('./needs-signature')
const { EMPTY_PHRASE, PhraseField } = await import('./phrase-field')
const { syncedMemberKey } = await import('./org-key-unlock')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ME = 'a'.repeat(64)
const record: OrgRecord = {
  network: 'testnet',
  orgId: 'Org1111111111111111111111111111111111111111',
  room: 't_000102030405060708090a0b0c0d0e0f',
  relay: 'https://multisig.dashhq.org',
  authPub: ME,
  label: 'Acme',
  threshold: 2,
  members: [
    { index: 1, name: 'p1', authPub: ME },
    { index: 2, name: 'p2', authPub: 'b'.repeat(64) },
    { index: 3, name: 'p3', authPub: 'c'.repeat(64) },
  ],
}

function request(status: RequestView['status'], viewerSigned: boolean, collected = 1): RequestView {
  return {
    request: { id: '0123456789abcdef', title: 'x', forge: true, proposals: [], from: 'b'.repeat(64), at: new Date().toISOString(), malformed: false },
    status,
    card: cardState(status, collected, 2, viewerSigned, ['the nonce was already used'], 3),
    proposals: [{ id: 'p', decoded: null, problems: [], sentence: 'Give alice.dash Write access to Acme/widgets', done: false, gone: false, nonceUnread: false, superseded: false }],
    collected,
    needed: 2,
    proposer: 'p2',
    viewerAsked: false,
    signers: viewerSigned ? ['p2', 'p1'] : ['p2'],
    decliners: [],
    viewerSigned,
    viewerDeclined: false,
  }
}

const view = (requests: RequestView[], rec: OrgRecord = record): OrgView => ({ record: rec, roster: {} as OrgView['roster'], state: {} as OrgView['state'], members: [], requests, unreadLogs: 0, reconnect: false })

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useOrgsStore.setState({ views: {}, finished: {} })
  forgetOrg('testnet', record.orgId)
})

const render = (el: JSX.Element): HTMLDivElement => {
  act(() => root.render(el))
  return host
}
const buttons = (): string[] => [...host.querySelectorAll('button')].map((b) => b.textContent ?? '')

describe('request card', () => {
  it('collecting, not signed: one primary Sign button with the count, Decline as text, details collapsed', () => {
    const v = view([request('collecting', false)])
    render(<RequestCard view={v} request={v.requests[0]!} />)
    expect(host.textContent).toContain('Give alice.dash Write access to Acme/widgets')
    expect(host.textContent).toContain('Asked by p2')
    expect(buttons()).toContain('Sign (1 of 2 collected)')
    expect(host.querySelector('[data-testid="org-decline"]')?.textContent).toBe('Decline')
    const details = host.querySelector('details')!
    expect(details.open).toBe(false)
    expect(details.textContent).toContain('Signed by: p2')
  })

  it("says 'Asked by you' on the viewer's own request", () => {
    const v = view([{ ...request('collecting', true), viewerAsked: true }])
    render(<RequestCard view={v} request={v.requests[0]!} />)
    expect(host.textContent).toContain('Asked by you')
    expect(host.textContent).not.toContain('Asked by p2')
  })

  it('signed: says who it waits for and offers the link', () => {
    const v = view([request('collecting', true)])
    render(<RequestCard view={v} request={v.requests[0]!} />)
    expect(host.querySelector('[data-testid="org-signed"]')?.textContent).toBe('You signed · waiting for 1 more')
    expect(buttons().some((b) => b.includes('Copy link'))).toBe(true)
    expect(host.querySelector('[data-testid="org-sign"]')).toBeNull()
  })

  it('done, ready, expired, declined and invalid', () => {
    const v = view([request('done', true, 2)])
    render(<RequestCard view={v} request={v.requests[0]!} />)
    expect(host.querySelector('[data-testid="org-done"]')?.textContent).toContain('Done')
    expect(host.querySelector('[data-testid="org-sign"]')).toBeNull()

    const r = view([request('ready', true, 2)])
    render(<RequestCard view={r} request={r.requests[0]!} />)
    expect(buttons()).toContain('Finish')

    const e = view([request('expired', false)])
    render(<RequestCard view={e} request={e.requests[0]!} />)
    expect(host.textContent).toContain('Expired')

    const d = view([request('declined', false)])
    render(<RequestCard view={d} request={d.requests[0]!} />)
    expect(host.textContent).toContain('Declined: too many members declined it to reach 2 of 3.')
    expect(host.querySelector('[data-testid="org-sign"]')).toBeNull()

    const i = view([request('invalid', false)])
    render(<RequestCard view={i} request={i.requests[0]!} />)
    expect(host.textContent).toContain("Forge won't sign this: the nonce was already used.")
    expect(host.querySelector('[data-testid="org-sign"]')).toBeNull()
  })

  it('a request Forge will never sign offers a local Dismiss, which writes nothing', () => {
    const i = view([request('invalid', false)])
    render(<RequestCard view={i} request={i.requests[0]!} />)
    expect(dismissedRequests('testnet', record.orgId).has('0123456789abcdef')).toBe(false)
    act(() => (host.querySelector('[data-testid="org-dismiss"]') as HTMLButtonElement).click())
    expect(dismissedRequests('testnet', record.orgId).has('0123456789abcdef')).toBe(true)
    expect(host.querySelector('[data-testid="org-decline"]')).toBeNull()
  })
})

const SIGNED_IN = { identity: 'Me1111111111111111111111111111111111111111', signer: { identityId: 'Me1111111111111111111111111111111111111111' }, balance: '100000000000', grants: { core: true, collab: true, community: true, meta: true }, groupKey: true, keyLimits: null, funds: null, unlockScope: 'full' }
const forgeMade: OrgRecord = { ...record, room: record.orgId }
const dialogButton = (label: string): HTMLButtonElement => [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === label) as HTMLButtonElement

describe('request card states', () => {
  it("this device's own request still landing reads as recording, with no refusal and no Dismiss", () => {
    const r = { ...request('invalid', false), card: { kind: 'recording' as const } }
    const v = view([r])
    render(<RequestCard view={v} request={r} />)
    expect(host.querySelector('[data-testid="org-recording"]')?.textContent).toBe('Recording your request…')
    expect(host.textContent).not.toContain("Forge won't sign this")
    expect(host.querySelector('[data-testid="org-dismiss"]')).toBeNull()
    expect(host.querySelector('[data-testid="org-sign"]')).toBeNull()
  })
})

describe('signing with the synced organization key', () => {
  const PHRASE = `${'abandon '.repeat(11)}about`
  const synced: OrgRecord = { ...forgeMade, authPub: participantKeys(seedFromMnemonic(PHRASE)).authPub }
  const repoDone = (status: RequestView['status']): RequestView => {
    const r = request(status, true, 2)
    return { ...r, proposals: [{ ...r.proposals[0]!, decoded: { documentType: 'repo', action: 'create', data: { name: 'widgets' } } as unknown as RequestView['proposals'][number]['decoded'] }] }
  }
  beforeEach(() => {
    auth.value = SIGNED_IN
    svc.load.mockRejectedValue(new Error('offline'))
  })
  afterEach(() => {
    auth.value = { identity: null }
    orgKey.state = 'off'
    orgKey.existing.mockReset()
    orgKey.phrase.mockReset()
    svc.sign.mockReset()
    svc.load.mockReset()
    lockAll()
  })

  const openSign = (rec: OrgRecord): void => {
    const v = view([request('collecting', false)], rec)
    render(<RequestCard view={v} request={v.requests[0]!} />)
    act(() => (host.querySelector('[data-testid="org-sign"]') as HTMLButtonElement).click())
  }

  it('a Forge-made organization signs with the key its synced settings hold, asking for no phrase', async () => {
    orgKey.state = 'ready'
    orgKey.existing.mockResolvedValue(PHRASE)
    svc.sign.mockResolvedValue(repoDone('done'))
    openSign(synced)
    expect(document.querySelector('[data-testid="org-phrase"]')).toBeNull()
    await act(async () => dialogButton('Sign').click())
    expect(orgKey.phrase).not.toHaveBeenCalled()
    expect((svc.sign.mock.calls[0]![3] as { keys: { authPub: string } }).keys.authPub).toBe(synced.authPub)
    expect(useOrgsStore.getState().finished[record.orgId]).toEqual([{ id: '0123456789abcdef', text: 'Done: Acme/widgets was created.', href: `/repo/?owner=${record.orgId}&name=widgets&created=1` }])
  })

  it('never creates a key: with none synced, or another one, it asks for the phrase', async () => {
    orgKey.state = 'ready'
    orgKey.existing.mockResolvedValue(null)
    openSign(synced)
    expect(document.querySelector('[data-testid="org-phrase"]')).toBeNull()
    await act(async () => dialogButton('Sign').click())
    expect(svc.sign).not.toHaveBeenCalled()
    expect(orgKey.phrase).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain("Your synced settings don't hold your key for Acme. Enter its recovery phrase.")
    expect(document.querySelector('[data-testid="org-phrase"]')).not.toBeNull()

    act(() => root.render(<></>))
    orgKey.existing.mockResolvedValue(PHRASE)
    openSign(forgeMade)
    await act(async () => dialogButton('Sign').click())
    expect(svc.sign).not.toHaveBeenCalled()
    expect(document.querySelector('[data-testid="org-phrase"]')).not.toBeNull()
  })

  it('asks for the phrase without synced settings, and always for an organization made elsewhere', () => {
    orgKey.state = 'no-sync'
    openSign(forgeMade)
    expect(document.querySelector('[data-testid="org-phrase"]')).not.toBeNull()
    act(() => root.render(<></>))
    orgKey.state = 'ready'
    openSign(record)
    expect(document.querySelector('[data-testid="org-phrase"]')).not.toBeNull()
  })

  it('a reloaded tab, locked, offers its Unlock instead of the phrase; once unlocked it signs with the synced key', async () => {
    const unlockMore = vi.fn(async () => {
      auth.value = { ...auth.value, unlockScope: 'full' }
      orgKey.state = 'ready'
    })
    auth.value = { ...SIGNED_IN, unlockScope: 'signing', vaults: [{ identityId: SIGNED_IN.identity, methods: ['passphrase'] }], controller: { unlockMore }, isLoading: false, locked: false, logout: () => undefined }
    orgKey.state = 'no-sync'
    orgKey.existing.mockResolvedValue(PHRASE)
    svc.sign.mockResolvedValue(repoDone('done'))
    const v = view([request('collecting', false)], synced)
    openSign(synced)
    expect((document.querySelector('[data-testid="org-sign-use-phrase"]') as HTMLDetailsElement).open).toBe(false)
    expect(document.querySelector('[data-testid="org-phrase"]')!.closest('details')?.getAttribute('data-testid')).toBe('org-sign-use-phrase')
    expect(document.querySelector('[data-testid="org-sign-unlock"]')?.textContent).toContain('Unlock this tab to sign')
    expect(dialogButton('Sign').disabled).toBe(true)

    const field = document.querySelector('#org-sign-unlock-passphrase') as HTMLInputElement
    act(() => {
      field.value = 'pw'
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => (field.form as HTMLFormElement).requestSubmit())
    expect(unlockMore).toHaveBeenCalledWith({ passphrase: 'pw' })
    render(<RequestCard view={v} request={v.requests[0]!} />)
    expect(document.querySelector('[data-testid="org-sign-unlock"]')).toBeNull()
    expect(document.querySelector('[data-testid="org-phrase"]')).toBeNull()
    await act(async () => dialogButton('Sign').click())
    expect(orgKey.phrase).not.toHaveBeenCalled()
    expect((svc.sign.mock.calls[0]![3] as { keys: { authPub: string } }).keys.authPub).toBe(synced.authPub)
  })

  it('while the synced key is still being read, Sign waits and no phrase is asked', () => {
    orgKey.state = 'checking'
    openSign(forgeMade)
    expect(document.querySelector('[data-testid="org-phrase"]')).toBeNull()
    expect(dialogButton('Sign').disabled).toBe(true)
  })

  it('a locked tab keeps the phrase one step away, for sync that is really off: entering it signs without an unlock', async () => {
    auth.value = { ...SIGNED_IN, unlockScope: 'signing', vaults: [{ identityId: SIGNED_IN.identity, methods: ['passphrase'] }], controller: { unlockMore: vi.fn() }, isLoading: false, locked: false, logout: () => undefined }
    orgKey.state = 'no-sync'
    svc.sign.mockResolvedValue(repoDone('done'))
    openSign(synced)
    expect(document.querySelector('[data-testid="org-sign-unlock"]')).not.toBeNull()
    const more = document.querySelector('[data-testid="org-sign-use-phrase"]') as HTMLDetailsElement
    expect(more.open).toBe(false)
    expect(more.querySelector('summary')!.textContent).toBe('Use the organization key instead')
    expect(dialogButton('Sign').disabled).toBe(true)

    const input = more.querySelector('[data-testid="org-phrase"]') as HTMLInputElement
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, PHRASE)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(dialogButton('Sign').disabled).toBe(false)
    await act(async () => dialogButton('Sign').click())
    await vi.waitFor(() => expect(svc.sign).toHaveBeenCalled())
    expect(orgKey.existing).not.toHaveBeenCalled()
    expect((svc.sign.mock.calls[0]![3] as { keys: { authPub: string } }).keys.authPub).toBe(synced.authPub)
  })

  it('a locked tab still asks for the phrase of an organization made outside Forge', () => {
    auth.value = { ...SIGNED_IN, unlockScope: 'signing' }
    orgKey.state = 'no-sync'
    openSign(record)
    expect(document.querySelector('[data-testid="org-phrase"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="org-sign-unlock"]')).toBeNull()
  })

  it('says it is done once the last signature is sent, even before the reads catch up; not while signatures are missing', async () => {
    orgKey.state = 'ready'
    orgKey.existing.mockResolvedValue(PHRASE)
    svc.sign.mockResolvedValue(request('collecting', true, 1))
    openSign(synced)
    await act(async () => dialogButton('Sign').click())
    expect(useOrgsStore.getState().finished[record.orgId]).toBeUndefined()

    act(() => root.render(<></>))
    svc.sign.mockResolvedValue(repoDone('ready'))
    openSign(synced)
    await act(async () => dialogButton('Sign').click())
    expect(useOrgsStore.getState().finished[record.orgId]?.map((n) => n.text)).toEqual(['Done: Acme/widgets was created.'])
  })

  it('discards an in-flight syncedMemberKey read if lockAll runs before it resolves', async () => {
    let resolvePhrase!: (value: string | null) => void
    const pending = new Promise<string | null>((resolve) => {
      resolvePhrase = resolve
    })
    const resPromise = syncedMemberKey({ state: 'ready', existing: () => pending } as never, synced)
    lockAll()
    resolvePhrase(PHRASE)
    expect(await resPromise).toBeNull()
    expect(unlockedFor(synced.authPub)).toBeNull()
    // Subsequent uninterrupted reads still unlock normally.
    const next = await syncedMemberKey({ state: 'ready', existing: async () => PHRASE } as never, synced)
    expect(next?.keys.authPub).toBe(synced.authPub)
    expect(unlockedFor(synced.authPub)).not.toBeNull()
  })
})

describe('finished requests', () => {
  it('says what was done, links a new repository, and clears once the page is left', () => {
    const plain = request('done', true, 2)
    expect(finishedNote(plain, record.orgId, 'Acme')).toEqual({ id: plain.request.id, text: 'Done: "x" was applied.', href: null })
    useOrgsStore.setState({ finished: { [record.orgId]: [{ id: 'r1', text: 'Done: Acme/widgets was created.', href: '/repo/?owner=o&name=widgets' }] } })
    render(<FinishedNotes orgId={record.orgId} />)
    const line = host.querySelector('[data-testid="org-finished"]')!
    expect(line.textContent).toContain('Done: Acme/widgets was created.')
    expect(line.querySelector('a')?.getAttribute('href')).toMatch(/owner=o&name=widgets$/)
    act(() => root.render(<></>))
    expect(useOrgsStore.getState().finished[record.orgId]).toBeUndefined()
  })
})

describe('org write guard', () => {
  it('a session whose keys each cover one Forge contract is asked to replace its key before signing', async () => {
    const { useUiStore } = await import('@/hooks/use-ui-store')
    const openLogin = vi.fn()
    useUiStore.setState({ openLogin })
    auth.value = { identity: 'Me1111111111111111111111111111111111111111', signer: { identityId: 'Me1111111111111111111111111111111111111111' }, balance: '100000000000', grants: { core: true, collab: true, community: true, meta: true }, groupKey: false, keyLimits: null, funds: null, unlockScope: 'full' }
    try {
      const v = view([request('collecting', false)])
      render(<RequestCard view={v} request={v.requests[0]!} />)
      act(() => (host.querySelector('[data-testid="org-sign"]') as HTMLButtonElement).click())
      expect(openLogin).toHaveBeenCalledWith('wallet-replace')
      expect(document.querySelector('[role="dialog"]')).toBeNull()
      openLogin.mockClear()
      auth.value = { ...auth.value, groupKey: null }
      render(<RequestCard view={v} request={v.requests[0]!} />)
      act(() => (host.querySelector('[data-testid="org-sign"]') as HTMLButtonElement).click())
      expect(openLogin).toHaveBeenCalledWith('wallet-replace')
      openLogin.mockClear()
      auth.value = { ...auth.value, groupKey: true }
      render(<RequestCard view={v} request={v.requests[0]!} />)
      act(() => (host.querySelector('[data-testid="org-sign"]') as HTMLButtonElement).click())
      expect(openLogin).not.toHaveBeenCalled()
    } finally {
      auth.value = { identity: null }
    }
  })
})

describe('phrase field', () => {
  it('masks the phrase as typed, with a Show button', () => {
    const Harness = (): JSX.Element => {
      const [v, setV] = useState(EMPTY_PHRASE)
      return <PhraseField value={v} onChange={setV} />
    }
    render(<Harness />)
    expect(host.querySelector('label[for="org-phrase"]')?.textContent).toBe('Organization recovery phrase')
    expect(host.querySelector('details summary')?.textContent).toBe('Passphrase for this phrase (if you set one)')
    const input = host.querySelector('[data-testid="org-phrase"]') as HTMLInputElement
    expect(input.type).toBe('password')
    act(() => (host.querySelector('[data-testid="org-phrase-show"]') as HTMLButtonElement).click())
    expect((host.querySelector('[data-testid="org-phrase"]') as HTMLInputElement).type).toBe('text')
  })
})

describe('needs your signature', () => {
  it('is absent with no connected organization, and lists what waits for the viewer', () => {
    render(<NeedsSignature />)
    expect(host.querySelector('[data-testid="needs-signature"]')).toBeNull()

    act(() => saveOrg(record))
    act(() => useOrgsStore.setState({ views: { [record.orgId]: view([request('collecting', false), request('collecting', true), request('done', true, 2)]) } }))
    render(<NeedsSignature />)
    expect(host.querySelectorAll('[data-testid="org-request"]')).toHaveLength(1)
  })

  it("leaves this device's own request out while it is still being recorded, and says when one it signed is done", () => {
    act(() => saveOrg(record))
    const recording = { ...request('collecting', false), card: { kind: 'recording' as const } }
    act(() => useOrgsStore.setState({ views: { [record.orgId]: view([recording]) }, finished: { [record.orgId]: [{ id: 'r1', text: 'Done: "x" was applied.', href: null }] } }))
    render(<NeedsSignature />)
    expect(host.querySelector('[data-testid="needs-signature"]')).toBeNull()
    expect(host.querySelector('[data-testid="org-finished"]')?.textContent).toContain('Done: "x" was applied.')
  })
})
