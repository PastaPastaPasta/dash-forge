// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CliStep, KeyStep, ReadyCard, StorageStep, WorkflowStep } from './mirror-steps'
import { MirrorCostSummary, RecordsPrice, staticMirrorCost } from './mirror-cost'
import type { GithubActivity } from '@/lib/mirror/cost'
import { FIAT_RATES_KEY, FIAT_SETTINGS_KEY, setFiatSettings } from '@/lib/fiat/store'
import { PLATFORM_STORAGE, type GithubRepo, type MirrorCliSettings } from '@/lib/mirror/wizard'
import { EMPTY_STORAGE_CONFIG, type StorageProfile } from '@/lib/storage'
import { PINATA_PSA_ENDPOINT, PINATA_UPLOAD_API } from '@/lib/storage/ipfs'
import type { StorageConfigState } from '@/hooks/use-storage-config'

vi.mock('@/lib/constants', async (original) => {
  const m = await original<typeof import('@/lib/constants')>()
  return { ...m, ACTIVE_NETWORK: { ...m.ACTIVE_NETWORK, network: 'devnet', devnetName: 'sakura' } }
})
const counts = vi.hoisted(() => ({ activity: null as unknown }))
// No test reads GitHub: a repository's counts are `counts.activity` when set, else never arrive.
vi.mock('@/lib/mirror/cost', async (orig) => ({
  ...(await orig<typeof import('@/lib/mirror/cost')>()),
  githubActivity: () => (counts.activity ? Promise.resolve(counts.activity) : new Promise(() => {})),
}))
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ balance: null, isLoading: false }) }))
vi.mock('@/lib/mirror/wizard', async (original) => ({
  ...await original<typeof import('@/lib/mirror/wizard')>(),
  latestCommit: async () => 'a'.repeat(40),
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const BITCOIN: GithubActivity = {
  issues: 9119, prs: 26021, open: 882, comments: 254_900, commentsAtLeast: false, reviewComments: 164_200, reviews: 133_002,
  labelsPerItem: 0.8, branches: 6, tags: 377, releases: 74, openPrs: 492, releaseText: { bytes: 439, longShare: 0 }, bodies: { item: 1981, title: 50, comment: 840, reviewComment: 392 },
  longBodies: { item: { share: 0.06, bytes: 12_348 }, comment: { share: 0.01, bytes: 6229 }, reviewComment: { share: 0, bytes: 0 } },
}
const github: GithubRepo = { owner: 'octo', name: 'repo', sizeKib: 1024, description: '', defaultBranch: 'main', archived: false, fork: false, htmlUrl: '' }
const runnerKey = { keyId: 3, budgetCredits: '50000000000', expiresAt: 1_900_000_000_000, saved: true }
const storage: StorageConfigState = {
  config: EMPTY_STORAGE_CONFIG, usable: EMPTY_STORAGE_CONFIG, needsUnlock: false, storable: true,
  loading: false, error: null, sealed: false, storedSince: async () => false,
  save: async () => {}, reload: () => {}, discard: async () => {},
}
let host: HTMLDivElement
let root: Root
const render = async (element: JSX.Element): Promise<void> => { await act(async () => root.render(element)) }
const field = (id: string): HTMLElement => host.querySelector<HTMLInputElement>(`#${id}`)!.parentElement!
const fill = async (id: string, value: string): Promise<void> => {
  const input = host.querySelector<HTMLInputElement>(`#${id}`)!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

beforeEach(() => {
  localStorage.setItem(FIAT_RATES_KEY, JSON.stringify({ v: 1, source: 'ctx', fetchedAt: Date.now(), rates: { USD: 40, EUR: 36 } }))
  localStorage.setItem(FIAT_SETTINGS_KEY, JSON.stringify({ v: 1, enabled: true, currency: 'USD' }))
  window.dispatchEvent(new StorageEvent('storage', { key: FIAT_SETTINGS_KEY }))
  window.dispatchEvent(new StorageEvent('storage', { key: FIAT_RATES_KEY }))
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  counts.activity = null
  act(() => root.unmount())
  host.remove()
})

describe('mirror fiat costs and budgets', () => {
  it('prices each storage choice for the whole first upload, beside its DASH phrase', async () => {
    await render(<StorageStep storage={storage} github={github} mirrorCost={staticMirrorCost(github.sizeKib)} initial={null} onDone={() => {}} />)
    expect(host.textContent).toContain('the first upload costs about 0.0055 DASH (≈ $0.22 on mainnet) instead of 0.39 DASH (≈ $15.63 on mainnet)')
    expect(host.textContent).toContain("about 0.39 DASH (≈ $15.63 on mainnet) for this repository's first upload")
    expect(host.querySelector('[data-testid="mirror-cost-warning"]')).toBeNull()
  })

  it('picks a usable saved bucket by default, before Platform', async () => {
    const r2 = {
      name: 'r2',
      settings: { kind: 's3', provider: 'r2', endpoint: 'https://acct.r2.cloudflarestorage.com', region: 'auto', bucket: 'forge-packs', pathStyle: true, publicUrl: 'https://pub.example', prefix: '' },
      secrets: { accessKeyId: 'a', secretAccessKey: 's' },
    } as unknown as StorageProfile
    const config = { ...EMPTY_STORAGE_CONFIG, profiles: [r2] }
    await render(<StorageStep storage={{ ...storage, config, usable: config }} github={github} mirrorCost={staticMirrorCost(github.sizeKib)} initial={null} onDone={() => {}} />)
    expect(host.querySelector<HTMLInputElement>('input[name="mirror-storage"]')?.checked).toBe(true)
    expect(host.querySelector<HTMLInputElement>('[data-testid="mirror-storage-platform"]')?.checked).toBe(false)
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Use r2')).toBe(true)
  })

  it('picks a saved Pinata profile before a bucket', async () => {
    const r2 = {
      name: 'a-bucket',
      settings: { kind: 's3', provider: 'r2', endpoint: 'https://acct.r2.cloudflarestorage.com', region: 'auto', bucket: 'forge-packs', pathStyle: true, publicUrl: 'https://pub.example', prefix: '' },
      secrets: { accessKeyId: 'a', secretAccessKey: 's' },
    } as unknown as StorageProfile
    const pinata = {
      name: 'pinata',
      settings: { kind: 'ipfs-pinning-service', provider: 'pinning', api: PINATA_UPLOAD_API, gateway: '', publicGateway: '', pinningEndpoint: PINATA_PSA_ENDPOINT },
      secrets: { pinningToken: 'jwt' },
    } as unknown as StorageProfile
    const config = { ...EMPTY_STORAGE_CONFIG, profiles: [r2, pinata] }
    await render(<StorageStep storage={{ ...storage, config, usable: config }} github={github} mirrorCost={staticMirrorCost(github.sizeKib)} initial={null} onDone={() => {}} />)
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Use pinata')).toBe(true)
  })

  it('warns before an expensive mirror and picks the cheaper storage in one click', async () => {
    const big = { ...github, owner: 'bitcoin', name: 'bitcoin', sizeKib: 334_970 }
    await render(<StorageStep storage={storage} github={big} mirrorCost={staticMirrorCost(big.sizeKib, BITCOIN)} initial={null} onDone={() => {}} />)
    expect(host.querySelector('[data-testid="mirror-cost-warning"]')?.textContent).toContain('Storing this code on Dash Platform costs about 128 DASH')
    expect(host.querySelector('[data-testid="mirror-cost-records-warning"]')?.textContent).toContain('add about 497 DASH')
    expect(host.querySelector('[data-testid="mirror-cost-records"]')?.textContent).toContain('Optional: add issues, PRs and comments+497 DASH')
    expect(host.querySelector('[data-testid="mirror-cost-platform"]')?.textContent).toContain('Dash Platform · code backup128 DASH')
    expect(host.querySelector('[data-testid="mirror-cost-bucket"]')?.textContent).toContain('cheapest')
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="mirror-cost-pick-bucket"]')!.click())
    expect(host.querySelector('[data-testid="mirror-storage-wizard"]')).not.toBeNull()
  })

  it('calls totals lower bounds when GitHub gave no counts, and offers to read them again', async () => {
    const retry = vi.fn()
    const big = { ...github, sizeKib: 334_970 }
    const state = { ...staticMirrorCost(big.sizeKib), uncounted: 'GitHub didn’t give the repository’s counts.', retry }
    await render(<MirrorCostSummary github={big} state={state} />)
    expect(host.querySelector('[data-testid="mirror-cost-bucket"]')?.textContent).toContain('Pinata or your own bucket · code backupcheapestat least 0.0055 DASH')
    expect(host.querySelector('[data-testid="mirror-cost-warning"]')?.textContent).toContain('costs at least 128 DASH')
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!.click())
    expect(retry).toHaveBeenCalledOnce()
  })

  it('sizes the run cap from the first run, follows the issues box until typed, then keeps it', async () => {
    const big = { ...github, owner: 'bitcoin', name: 'bitcoin', sizeKib: 334_970 }
    const s3 = { ok: true as const, kind: 's3' as const, inputs: [['storage-kind', 's3']] as const, secrets: [] }
    await render(<WorkflowStep identity="identity" github={big} mirrorCost={staticMirrorCost(big.sizeKib, BITCOIN)} repoName="repo" storage={s3} profile={null} secret={null} runnerKey={null} onDone={() => {}} />)
    const cap = (): string => host.querySelector<HTMLInputElement>('#mirror-cost-cap')!.value
    const box = (): HTMLInputElement => [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((c) => /issues and pull requests/.test(c.closest('label')?.textContent ?? ''))!
    expect(cap()).toBe('0.59')
    expect(box().closest('label')?.querySelector('[data-testid="mirror-records-price"]')?.textContent).toContain('Adds about 497 DASH')
    await act(async () => box().click())
    expect(Number(cap())).toBeGreaterThan(700)
    expect(host.querySelector('[data-testid="mirror-cost-key-warning"]')).not.toBeNull()
    await fill('mirror-cost-cap', '2')
    await act(async () => box().click())
    expect(cap()).toBe('2')
  })

  it('warns at the key step when the first run can need more than a key holds, and keeps a typed budget', async () => {
    function Key({ suggested }: { suggested: string }): JSX.Element {
      return <KeyStep identity="identity" github={github} record={null} secret={null} suggestedBudget={suggested} firstRunDash={172.82} onCreated={() => {}} onDone={() => {}} />
    }
    await render(<Key suggested="0.5" />)
    expect(host.textContent).toContain('can need up to about 173 DASH')
    await render(<Key suggested="1.2" />)
    expect(host.querySelector<HTMLInputElement>('#runner-budget')!.value).toBe('1.2')
    await fill('runner-budget', '3')
    await render(<Key suggested="10" />)
    expect(host.querySelector<HTMLInputElement>('#runner-budget')!.value).toBe('3')
  })

  it('sizes the CLI cap for your own storage and says Platform would stop dg before it writes', async () => {
    counts.activity = BITCOIN
    const big = { ...github, owner: 'bitcoin', name: 'bitcoin', sizeKib: 334_970 }
    await render(<ul><ReadyCard identity="identity" github={big} repo={{ name: 'bitcoin' }} onSetup={() => {}} /></ul>)
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(host.querySelector<HTMLInputElement>('#mirror-cli-cap')!.value).toBe('0.59')
    expect(host.querySelector('[data-testid="mirror-records-price"]')?.textContent).toMatch(/Adds about 497 DASH.* with your own storage, about 515 DASH.* on Platform/)
    expect(host.textContent).toContain('Sized for a backup to your own storage. With packs on Platform (dg estimates about 173 DASH')
    await fill('mirror-cli-cap', '0.2')
    expect(host.textContent).toContain('even with your own storage: dg import would stop before it starts')
  })

  it('does not warn about a small repository whose cap is above what dg estimates', async () => {
    counts.activity = { ...BITCOIN, branches: 1, tags: 0, releases: 0, openPrs: 0 }
    await render(<ul><ReadyCard identity="identity" github={{ ...github, sizeKib: 50 }} repo={{ name: 'repo' }} onSetup={() => {}} /></ul>)
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    await fill('mirror-cli-cap', '0.05')
    expect(host.textContent).not.toContain('dg import would stop')
  })

  it('offers to count again when the comments were only partly counted', async () => {
    const retry = vi.fn()
    const partial = { ...BITCOIN, comments: 30_000, commentsAtLeast: true }
    await render(<MirrorCostSummary github={github} state={{ ...staticMirrorCost(github.sizeKib, partial), retry }} />)
    expect(host.querySelector('[data-testid="mirror-cost-records"]')?.textContent).toContain('+at least')
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Count again')!.click())
    expect(retry).toHaveBeenCalledOnce()
  })

  it('prices the issues box in every state: loading, uncounted, partial, none, and per storage', async () => {
    const text = (): string => host.querySelector('[data-testid="mirror-records-price"]')?.textContent ?? ''
    await render(<RecordsPrice state={{ ...staticMirrorCost(1), loading: true }} kind="bucket" />)
    expect(text()).toContain('Adds … (reading')
    await render(<RecordsPrice state={staticMirrorCost(1)} kind="bucket" />)
    expect(text()).toContain('Not priced')
    await render(<RecordsPrice state={staticMirrorCost(1, { ...BITCOIN, commentsAtLeast: true })} kind="bucket" />)
    expect(text()).toMatch(/^Adds at least \d+ DASH/)
    expect(text()).not.toContain('about at least')
    await render(<RecordsPrice state={staticMirrorCost(1, BITCOIN)} kind="platform" />)
    expect(text()).toContain('Adds about 515 DASH')
    expect(text()).not.toContain('on Platform')
    const none = { ...BITCOIN, issues: 0, prs: 0, open: 0, comments: 0, reviewComments: 0, reviews: 0, openPrs: 0 }
    await render(<RecordsPrice state={staticMirrorCost(1, none)} kind="bucket" />)
    expect(text()).toContain('Adds nothing')
    // Below the threshold with your own storage, above it on Platform: the command line warns.
    const mid = staticMirrorCost(1, BITCOIN)
    const split = { ...mid, cost: { ...mid.cost, bucket: { ...mid.cost.bucket, recordsDash: 0.9 }, platform: { ...mid.cost.platform, recordsDash: 1.1 } } }
    await render(<RecordsPrice state={split} />)
    expect(host.querySelector('[data-testid="mirror-records-price"]')?.className).toContain('text-caution-700')
    await render(<RecordsPrice state={split} kind="bucket" />)
    expect(host.querySelector('[data-testid="mirror-records-price"]')?.className).not.toContain('text-caution-700')
  })

  it('updates the runner budget bound as typed and hides it for invalid input', async () => {
    await render(<KeyStep identity="identity" github={github} record={null} secret={null} suggestedBudget="0.5" onCreated={() => {}} onDone={() => {}} />)
    expect(field('runner-budget').querySelector('label')?.textContent).toBe('Budget (DASH)')
    expect(field('runner-budget').textContent).toContain('≤ $20.00 on mainnet')
    await fill('runner-budget', '0.25')
    expect(field('runner-budget').textContent).toContain('≤ $10.00 on mainnet')
    await fill('runner-budget', '')
    expect(field('runner-budget').querySelector('[data-testid="fiat-note"]')).toBeNull()
  })

  it('says a private source budget is sized for a small repo', async () => {
    await render(<KeyStep identity="identity" github={github} record={null} secret={null} suggestedBudget="0.5" onCreated={() => {}} onDone={() => {}} />)
    expect(field('runner-budget').textContent).not.toContain('Sized for a small repo')
    await render(<KeyStep identity="identity" github={{ ...github, private: true }} record={null} secret={null} suggestedBudget="0.5" onCreated={() => {}} onDone={() => {}} />)
    expect(field('runner-budget').textContent).toContain("Sized for a small repo, since a private repo's size can't be read from here.")
    expect(field('runner-budget').textContent).toContain('For a large repo, set it higher now: the budget is fixed when the key is made.')
  })

  it('prices the registered runner key budget as a bound', async () => {
    await render(<KeyStep identity="identity" github={github} record={runnerKey} secret="fake-runner-secret" suggestedBudget="0.5" onCreated={() => {}} onDone={() => {}} />)
    expect(host.textContent).toContain('Key 3 is on your identity: 0.5 DASH budget (≤ $20.00 on mainnet), until')
    expect(host.querySelector('button [data-testid="fiat-note"]')).toBeNull()
  })

  it('prices the run cap, Action default and whole-budget warning without changing YAML', async () => {
    await render(<WorkflowStep identity="identity" github={github} mirrorCost={staticMirrorCost(github.sizeKib)} repoName="repo" storage={PLATFORM_STORAGE} profile={null} secret={null} runnerKey={runnerKey} onDone={() => {}} />)
    expect(field('mirror-cost-cap').querySelector('label')?.textContent).toBe('Cost cap per run (DASH)')
    expect(field('mirror-cost-cap').textContent).toContain("default of 0.05 DASH (≤ $2.00 on mainnet)")
    await fill('mirror-cost-cap', '0.75')
    expect(field('mirror-cost-cap').textContent).toContain('≤ $30.00 on mainnet')
    expect(host.textContent).toContain("whole budget of 0.5 DASH (≤ $20.00 on mainnet): a run")
    expect(host.querySelector('[data-testid="mirror-yaml"] pre')?.textContent).toContain("cost-cap: '0.75'")
    expect(host.querySelector('[data-testid="mirror-yaml"] [data-testid="fiat-note"]')).toBeNull()
    await fill('mirror-cost-cap', 'no')
    expect(field('mirror-cost-cap').querySelectorAll('[data-testid="fiat-note"]')).toHaveLength(1)
  })

  it('updates the CLI spending bound, preserves commands, and follows currency and off settings', async () => {
    function Cli(): JSX.Element {
      const [settings, setSettings] = useState<MirrorCliSettings>({ name: 'repo', collab: false, cap: '0.2' })
      return <CliStep github={github} settings={settings} onSettings={setSettings} />
    }
    await render(<Cli />)
    expect(field('mirror-cli-cap').querySelector('label')?.textContent).toBe('Spending cap (DASH)')
    expect(field('mirror-cli-cap').textContent).toContain('≤ $8.00 on mainnet')
    await fill('mirror-cli-cap', '0.4')
    expect(field('mirror-cli-cap').textContent).toContain('≤ $16.00 on mainnet')
    const commands = (): string[] => [...host.querySelectorAll('code')].map((c) => c.textContent ?? '')
    const before = commands()
    expect(before).toContain('dg auth login --budget 0.4 --network devnet --devnet-name sakura')
    await act(async () => setFiatSettings({ currency: 'EUR' }))
    expect(field('mirror-cli-cap').textContent).toContain('≤ €14.40 on mainnet')
    await act(async () => setFiatSettings({ enabled: false }))
    expect(host.querySelectorAll('[data-testid="fiat-note"]')).toHaveLength(0)
    expect(commands()).toEqual(before)
    await fill('mirror-cli-cap', '')
    await act(async () => setFiatSettings({ enabled: true }))
    expect(field('mirror-cli-cap').querySelector('[data-testid="fiat-note"]')).toBeNull()
  })

  it('covers the ready card through its shared CLI spending cap', async () => {
    await render(<ul><ReadyCard identity="identity" github={github} repo={{ name: 'repo' }} onSetup={() => {}} /></ul>)
    expect(host.textContent).toContain('Your Forge repo is ready')
    expect(host.querySelector<HTMLInputElement>('#mirror-cli-cap')!.value).toBe('0.1')
    expect(field('mirror-cli-cap').textContent).toContain('≤ $4.00 on mainnet')
    await fill('mirror-cli-cap', '0.5')
    expect(field('mirror-cli-cap').textContent).toContain('≤ $20.00 on mainnet')
    expect(host.textContent).toContain('--repo identity/repo')
  })
})
