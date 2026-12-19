// @vitest-environment jsdom
/**
 * FileCommitPanel tests: full ref names passed to PR composer (`heads/topic`), suppressing
 * private completion callbacks if the vault locks mid-commit, Retry visibility & remaining-cost
 * check when a manifest has already landed vs changed submission inputs; a first commit's name and
 * email, kept as Commit is clicked (no separate Save).
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { EditableAccess } from '@/components/repo/file-edit-access'
import type { FileCommitRun, FileCommitRuns } from '@/lib/git/commit-runner'
import type { FileCommit } from '@/lib/git/file-commit'
import type { RepoHome } from '@/lib/view'

type RunKeyedHandler = (
  runs: FileCommitRuns,
  draftKey: string,
  baseTip: string,
  targetRef: string,
  build?: () => Promise<FileCommit>,
) => Promise<{ readonly commit: FileCommit; readonly run: FileCommitRun }>

const { pushMock, savePrDraftMock, forgetPrivateHomeMock, guardCheckMock, privateCloseListeners, runKeyedBox, prefsBox, prefsUpdate, platformKind, forkParentBox } =
  vi.hoisted(() => ({
    prefsUpdate: vi.fn(),
    forkParentBox: { parent: null as null | { repoId: string; ownerId: string; name: string } },
    prefsBox: { mergeName: 'Alice Example', mergeEmail: 'alice@example.com' },
    platformKind: { kind: 'only' as 'only' | 'fallback' },
    pushMock: vi.fn(),
    savePrDraftMock: vi.fn(),
    forgetPrivateHomeMock: vi.fn(),
    guardCheckMock: vi.fn(() => true),
    privateCloseListeners: new Set<() => void>(),
    runKeyedBox: {
      impl: (async (_runs, _key, baseTip, targetRef) => ({
        commit: {
          commit: 'bb'.repeat(20),
          tree: 'cc'.repeat(20),
          pack: { bytes: new Uint8Array(12), objectCount: 3, packHash: 'h' },
          files: ['a.txt'],
        },
        run: { baseTip, targetRef, commitOid: 'bb'.repeat(20), done: ['verify', 'upload', 'manifest', 'index', 'ref'] },
      })) as RunKeyedHandler,
    },
  }))

const priceBox = vi.hoisted(() => ({ byBytes: false, perByte: 1 }))
const sdkBox = vi.hoisted(() => ({ sdk: {} as object | null }))
const beginSpy = vi.hoisted(() => vi.fn())
const estimates = vi.hoisted(() => [] as ({ bytes: number; objectCount: number } | null)[])

const searchBox = vi.hoisted(() => ({ params: new URLSearchParams() }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: vi.fn() }),
  useSearchParams: () => searchBox.params,
  usePathname: () => '/repo/edit/',
}))

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))

vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({
    identity: 'USER1',
    signer: { identityId: 'USER1', network: 'testnet', getSigningKeyWif: () => '' },
    locked: false,
  }),
}))

vi.mock('@/hooks/use-sdk', () => ({
  useSdk: () => ({ sdk: sdkBox.sdk, ready: sdkBox.sdk !== null, network: 'testnet' }),
}))

vi.mock('@/hooks/use-write-guard', () => ({
  useWriteGuard: () => ({ check: guardCheckMock, failed: vi.fn(), disabledReason: null }),
}))

vi.mock('@/hooks/use-prefs', () => ({
  usePrefs: () => [{ ...prefsBox, palette: 'standard' }, prefsUpdate],
}))

vi.mock('@/hooks/use-private-home', () => ({
  forgetPrivateHome: (...args: unknown[]) => forgetPrivateHomeMock(...args),
}))

vi.mock('@/lib/view/pr-draft', () => ({
  savePrDraft: (...args: unknown[]) => savePrDraftMock(...args),
}))

vi.mock('@/components/repo/fork-contribute', async (orig) => ({
  ...(await orig<typeof import('@/components/repo/fork-contribute')>()),
  useForkParent: () => forkParentBox.parent,
}))

vi.mock('@/lib/spend-toast', () => ({
  spendAction: async <T,>(_labels: unknown, fn: (tag: <S>(s: S) => S) => Promise<T>) => fn((s) => s),
}))

vi.mock('@/components/repo/merge-upload', () => ({
  useMergeUpload: () => ({
    upload: vi.fn(async () => ({ storage: 1 as const, chunkCount: 0, uris: ['https://example.test/p'] })),
    choiceFor: (estimate: { bytes: number; objectCount: number } | null) => (estimates.push(estimate), priceBox.byBytes ? { label: 'Dash Platform', platform: { kind: platformKind.kind, reason: 'Default' }, platformCredits: (estimate?.bytes ?? 0) * priceBox.perByte, allowByDefault: true } : {
      label: 'Dash Platform',
      platform: { kind: platformKind.kind, reason: 'Default' },
      platformCredits: 1000,
      allowByDefault: true,
    }),
    question: null,
    questionStep: 'upload' as const,
    begin: beginSpy,
    storageNeedsUnlock: false,
    storageError: null,
    ownerStorageUnset: false,
  }),
  StorageRow: () => <div data-testid="storage-row" />,
}))

vi.mock('@/lib/repo/private-session', async (orig) => ({
  ...(await orig<typeof import('@/lib/repo/private-session')>()),
  onPrivateSessionsClosed: (listener: () => void) => {
    privateCloseListeners.add(listener)
    return () => {
      privateCloseListeners.delete(listener)
    }
  },
}))

vi.mock('@/lib/git/commit-runner', async (orig) => {
  const actual = await orig<typeof import('@/lib/git/commit-runner')>()
  return {
    ...actual,
    runKeyedFileCommit: (
      runs: FileCommitRuns,
      draftKey: string,
      baseTip: string,
      targetRef: string,
      build: () => Promise<FileCommit>,
    ) => runKeyedBox.impl(runs, draftKey, baseTip, targetRef, build),
  }
})

const { CommitStepError, commitRunKey } = await import('@/lib/git/commit-runner')
const { EXISTING, previewCreate, previewCredits, sumPreviews } = await import('@/lib/sdk')
const { CostPreview } = await import('@/components/ui/cost-preview')
const { FileCommitPanel } = await import('./file-commit-panel')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const BASE_TIP = 'aa'.repeat(20)
const addr = { owner: 'alice', name: 'project' }

function makeHome(visibility: 'public' | 'private' = 'public'): RepoHome {
  return {
    repo: { repoId: 'R1', ownerId: 'USER1', name: 'project', visibility, forge: {} },
    v2: {},
    description: '',
    config: { defaultBranch: 'main', protectedPatterns: ['refs/heads/main'], archived: false, backendUris: [], backendMode: 0 },
    defaultBranch: 'main',
    branches: [],
    tags: [],
    starCount: 0,
    backend: { mode: 0, kind: 'platform', uris: [] },
  } as unknown as RepoHome
}

function makeAccess(overrides: Partial<EditableAccess> = {}): EditableAccess {
  return {
    allowed: true,
    role: 'writer',
    refName: 'refs/heads/main',
    shortBranch: 'main',
    baseTip: BASE_TIP,
    isInitial: false,
    isProtected: true,
    canDirect: false,
    canPropose: true,
    defaultMode: 'propose',
    policyRequiresReview: false,
    protectedPatterns: ['refs/heads/main'],
    existingBranchRefs: ['refs/heads/main'],
    suggestedBranch: 'heads/topic',
    ...overrides,
  }
}

function setNativeValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  searchBox.params = new URLSearchParams()
  pushMock.mockReset()
  savePrDraftMock.mockReset()
  forgetPrivateHomeMock.mockReset()
  guardCheckMock.mockReset().mockReturnValue(true)
  prefsUpdate.mockReset()
  prefsBox.mergeName = 'Alice Example'
  forkParentBox.parent = null
  platformKind.kind = 'only'
  priceBox.byBytes = false
  priceBox.perByte = 1
  sdkBox.sdk = {}
  prefsBox.mergeEmail = 'alice@example.com'
  privateCloseListeners.clear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const q = (testId: string): HTMLElement | null => host.querySelector(`[data-testid="${testId}"]`)

describe('FileCommitPanel', () => {
  it('passes full ref names to /repo/pulls/new so branches like heads/topic resolve unambiguously', async () => {
    runKeyedBox.impl = async (_runs, _key, baseTip, targetRef) => ({
      commit: { commit: 'bb'.repeat(20), tree: 'cc'.repeat(20), pack: { bytes: new Uint8Array(12), objectCount: 3, packHash: 'h' }, files: ['a.txt'] },
      run: { baseTip, targetRef, commitOid: 'bb'.repeat(20), done: ['verify', 'upload', 'manifest', 'index', 'ref'] },
    })
    const onCommitted = vi.fn()

    act(() => {
      root.render(
        <FileCommitPanel
          home={makeHome('public')}
          addr={addr}
          access={makeAccess({ suggestedBranch: 'heads/topic' })}
          reader={{ readObject: vi.fn() }}
          defaultSummary="Update a.txt"
          submitLabel="Commit changes"
          proposeLabel="Propose changes"
          estimatedBytes={100}
          draftKey="d1"
          buildCommit={vi.fn()}
          onCommitted={onCommitted}
        />,
      )
    })

    await act(async () => {
      q('file-commit-submit')?.click()
      await Promise.resolve()
    })

    expect(onCommitted).toHaveBeenCalledTimes(1)
    expect(pushMock).toHaveBeenCalledWith(
      '/repo/pulls/new/?owner=alice&name=project&base=refs%2Fheads%2Fmain&head=refs%2Fheads%2Fheads%2Ftopic',
    )
  })

  it("a fork owner's own edit commits to the fork; the parent's Edit starts on propose (w19)", () => {
    forkParentBox.parent = { repoId: 'P1', ownerId: 'MAINT', name: 'project' }
    const panel = (key: string): JSX.Element => (
      <FileCommitPanel
        key={key}
        home={makeHome('public')}
        addr={addr}
        access={makeAccess({ canDirect: true, defaultMode: 'direct', suggestedBranch: 'main-patch-1' })}
        reader={{ readObject: vi.fn() }}
        defaultSummary="Update a.txt"
        submitLabel="Commit changes"
        estimatedBytes={100}
        draftKey="d-own-fork"
        buildCommit={vi.fn()}
        onCommitted={vi.fn()}
      />
    )
    act(() => root.render(panel('own')))
    expect((q('commit-target-direct') as HTMLInputElement).checked).toBe(true)
    expect(host.textContent).toContain('propose it to the original project')
    searchBox.params = new URLSearchParams('propose=1')
    act(() => root.render(panel('asked')))
    expect((q('commit-target-propose') as HTMLInputElement).checked).toBe(true)
  })

  it("on a fork, proposes the new branch to the parent's pull request form, not the fork's own (w18)", async () => {
    forkParentBox.parent = { repoId: 'P1', ownerId: 'MAINT', name: 'project' }
    searchBox.params = new URLSearchParams('propose=1')
    runKeyedBox.impl = async (_runs, _key, baseTip, targetRef) => ({
      commit: { commit: 'bb'.repeat(20), tree: 'cc'.repeat(20), pack: { bytes: new Uint8Array(12), objectCount: 3, packHash: 'h' }, files: ['a.txt'] },
      run: { baseTip, targetRef, commitOid: 'bb'.repeat(20), done: ['verify', 'upload', 'manifest', 'index', 'ref'] },
    })
    act(() => {
      root.render(
        <FileCommitPanel
          home={makeHome('public')}
          addr={addr}
          access={makeAccess({ canDirect: true, defaultMode: 'direct', suggestedBranch: 'main-patch-1' })}
          reader={{ readObject: vi.fn() }}
          defaultSummary="Update a.txt"
          submitLabel="Commit changes"
          estimatedBytes={100}
          draftKey="d-fork"
          buildCommit={vi.fn()}
          onCommitted={vi.fn()}
        />,
      )
    })
    // A fork's edit starts on "propose", which names the parent.
    expect((q('commit-target-propose') as HTMLInputElement).checked).toBe(true)
    expect(host.textContent).toContain('propose it to the original project')

    await act(async () => {
      q('file-commit-submit')?.click()
      await Promise.resolve()
    })

    expect(savePrDraftMock).toHaveBeenCalledWith(forkParentBox.parent, expect.objectContaining({ base: '', head: 'R1:refs/heads/main-patch-1' }))
    expect(pushMock).toHaveBeenCalledWith('/repo/pulls/new/?owner=MAINT&name=project&head=R1%3Amain-patch-1')
  })

  it('suppresses private PR draft writes and navigation if private sessions close while commit is in flight', async () => {
    let resolveRun!: (v: { readonly commit: FileCommit; readonly run: FileCommitRun }) => void
    runKeyedBox.impl = () =>
      new Promise((resolve) => {
        resolveRun = resolve
      })
    const onCommitted = vi.fn()

    act(() => {
      root.render(
        <FileCommitPanel
          home={makeHome('private')}
          addr={addr}
          access={makeAccess({ suggestedBranch: 'secret-patch-1' })}
          reader={{ readObject: vi.fn() }}
          defaultSummary="Secret update"
          submitLabel="Commit changes"
          proposeLabel="Propose changes"
          estimatedBytes={100}
          draftKey="d2"
          buildCommit={vi.fn()}
          onCommitted={onCommitted}
        />,
      )
    })
    await act(async () => {
      q('file-commit-submit')?.click()
      await new Promise((r) => setTimeout(r, 0))
    })

    // Vault locks while remote confirmation is in flight
    act(() => {
      for (const l of privateCloseListeners) l()
    })

    // Confirmation resolves afterwards — must NOT write draft, call onCommitted, or navigate
    await act(async () => {
      resolveRun({
        commit: { commit: 'bb'.repeat(20), tree: 'cc'.repeat(20), pack: { bytes: new Uint8Array(12), objectCount: 3, packHash: 'h' }, files: ['secret.txt'] },
        run: { baseTip: BASE_TIP, targetRef: 'refs/heads/secret-patch-1', commitOid: 'bb'.repeat(20), done: ['verify', 'upload', 'manifest', 'index', 'ref'] },
      })
      await Promise.resolve()
    })

    expect(forgetPrivateHomeMock).toHaveBeenCalledTimes(1)
    expect(savePrDraftMock).not.toHaveBeenCalled()
    expect(onCommitted).not.toHaveBeenCalled()
    expect(pushMock).not.toHaveBeenCalled()
  })

  it('clears savedRuns if a private commit fails after private sessions close', async () => {
    let rejectRun!: (err: unknown) => void
    let capturedRuns: FileCommitRuns | null = null
    runKeyedBox.impl = (runs, key, baseTip, targetRef) => {
      capturedRuns = runs
      return new Promise((_resolve, reject) => {
        rejectRun = (err) => {
          const built: FileCommit = {
            commit: 'bb'.repeat(20),
            tree: 'cc'.repeat(20),
            pack: { bytes: new Uint8Array([1, 2, 3]), objectCount: 1, packHash: 'h' },
            files: ['secret.txt'],
          }
          const partial: FileCommitRun = { baseTip, targetRef, commitOid: built.commit, done: ['verify'] }
          runs.set(key, { runKey: commitRunKey(baseTip, targetRef, built.commit), run: partial, built })
          reject(err)
        }
      })
    }

    act(() => {
      root.render(
        <FileCommitPanel
          home={makeHome('private')}
          addr={addr}
          access={makeAccess({ suggestedBranch: 'secret-patch-1' })}
          reader={{ readObject: vi.fn() }}
          defaultSummary="Secret update"
          submitLabel="Commit changes"
          proposeLabel="Propose changes"
          estimatedBytes={100}
          draftKey="d2b"
          buildCommit={vi.fn()}
          onCommitted={vi.fn()}
        />,
      )
    })
    await act(async () => {
      q('file-commit-submit')?.click()
      await new Promise((r) => setTimeout(r, 0))
    })

    // Vault locks while upload is in flight
    act(() => {
      for (const l of privateCloseListeners) l()
    })

    // In-flight step rejects and re-populates savedRuns; panel must wipe savedRuns immediately
    await act(async () => {
      rejectRun(new CommitStepError('upload', 'vault locked', { baseTip: BASE_TIP, targetRef: 'refs/heads/secret-patch-1', commitOid: 'bb'.repeat(20), done: ['verify'] }))
      await Promise.resolve()
    })

    expect(capturedRuns!.size).toBe(0)
    expect(q('file-commit-retry')).toBeNull()
  })

  it.each(['upload', 'ref'] as const)('checks only outstanding writes on a matching retry after a failed %s step', async (failedStep) => {
    const built: FileCommit = {
      commit: 'bb'.repeat(20),
      tree: 'cc'.repeat(20),
      pack: { bytes: new Uint8Array(12), objectCount: 3, packHash: 'h' },
      files: ['a.txt'],
    }
    let attempt = 0
    runKeyedBox.impl = async (runs, key, baseTip, targetRef) => {
      attempt += 1
      if (attempt === 1) {
        const partial: FileCommitRun = {
          baseTip,
          targetRef,
          commitOid: built.commit,
          done: failedStep === 'upload' ? ['verify'] : ['verify', 'upload', 'manifest', 'index'],
        }
        runs.set(key, { runKey: commitRunKey(baseTip, targetRef, built.commit), run: partial, built })
        throw new CommitStepError(failedStep, 'timeout', partial)
      }
      runs.delete(key)
      return {
        commit: built,
        run: { baseTip, targetRef, commitOid: built.commit, done: ['verify', 'upload', 'manifest', 'index', 'ref'] },
      }
    }

    act(() => {
      root.render(
        <FileCommitPanel
          home={makeHome('public')}
          addr={addr}
          access={makeAccess({ role: 'maintainer', canDirect: true, defaultMode: 'direct', suggestedBranch: 'main-patch-1' })}
          reader={{ readObject: vi.fn() }}
          defaultSummary="Update a.txt"
          submitLabel="Commit changes"
          estimatedBytes={100}
          draftKey="d3"
          buildCommit={vi.fn()}
          onCommitted={vi.fn()}
        />,
      )
    })

    await act(async () => {
      q('file-commit-submit')?.click()
      await Promise.resolve()
    })

    expect(q('file-commit-retry')).not.toBeNull()
    const firstCost = (guardCheckMock.mock.calls[0] as unknown as [{ credits: number }])[0].credits

    // Changing summary hides Retry so a changed submission isn't labeled as Retry
    act(() => {
      setNativeValue(q('commit-summary') as HTMLInputElement, 'Different summary')
    })
    expect(q('file-commit-retry')).toBeNull()

    // Restoring the exact summary restores Retry.
    act(() => {
      setNativeValue(q('commit-summary') as HTMLInputElement, 'Update a.txt')
    })
    expect(q('file-commit-retry')).not.toBeNull()

    await act(async () => {
      q('file-commit-retry')?.click()
      await Promise.resolve()
    })
    const retryCost = (guardCheckMock.mock.calls[1] as unknown as [{ credits: number }])[0].credits
    const ref = previewCreate('protectedRefUpdate', {}, EXISTING)
    const outstanding = failedStep === 'upload' ? sumPreviews([previewCreate('packManifest', {}, EXISTING), ref]) : ref
    expect(retryCost).toBe(outstanding.credits)
    expect(retryCost).toBeLessThan(firstCost)
  })

  it('shows one cost by the button that includes the allowed storage', async () => {
    act(() => {
      root.render(
        <FileCommitPanel
          home={makeHome('public')}
          addr={addr}
          access={makeAccess({ role: 'maintainer', canDirect: true, defaultMode: 'direct' })}
          reader={{ readObject: vi.fn() }}
          defaultSummary="Update a.txt"
          submitLabel="Commit changes"
          estimatedBytes={100}
          draftKey="d4"
          buildCommit={vi.fn()}
          onCommitted={vi.fn()}
        />,
      )
    })
    expect(host.querySelectorAll('[data-testid="cost-preview"]')).toHaveLength(1)
    await act(async () => {
      q('file-commit-submit')?.click()
      await Promise.resolve()
    })
    const writes = sumPreviews([previewCreate('packManifest', {}, EXISTING), previewCreate('protectedRefUpdate', {}, EXISTING)])
    expect(guardCheckMock).toHaveBeenCalledWith(sumPreviews([previewCredits(1000), writes]), 'core', 'commit file changes')
    const expected = document.createElement('div')
    const expectedRoot = createRoot(expected)
    act(() => expectedRoot.render(<CostPreview cost={sumPreviews([writes, previewCredits(1000)])} />))
    expect(q('cost-preview')?.textContent).toBe(expected.textContent)
    act(() => expectedRoot.unmount())
  })

  describe('a first commit with no name and email saved (w22)', () => {
    const renderFirst = (buildCommit = vi.fn()): void => {
      prefsBox.mergeName = ''
      prefsBox.mergeEmail = ''
      act(() => {
        root.render(
          <FileCommitPanel
            home={makeHome('public')}
            addr={addr}
            access={makeAccess({ role: 'maintainer', canDirect: true, defaultMode: 'direct' })}
            reader={{ readObject: vi.fn() }}
            defaultSummary="Update a.txt"
            submitLabel="Commit changes"
            estimatedBytes={100}
            draftKey="d5"
            buildCommit={buildCommit}
            onCommitted={vi.fn()}
          />,
        )
      })
    }
    const field = (which: 'name' | 'email'): HTMLInputElement => q(`commit-identity-${which}`) as HTMLInputElement
    const click = async (): Promise<void> => {
      await act(async () => {
        q('file-commit-submit')?.click()
        await Promise.resolve()
      })
    }

    it('asks for them in the panel with Commit enabled and no separate Save', () => {
      runKeyedBox.impl = vi.fn()
      renderFirst()
      expect((q('file-commit-submit') as HTMLButtonElement).disabled).toBe(false)
      expect(q('file-commit-disabled-reason')).toBeNull()
      expect(q('commit-identity-fields')).not.toBeNull()
      expect(q('commit-identity-fields')?.textContent).not.toMatch(/Set them once/)
      expect(q('commit-identity-prompt')).toBeNull()
      expect(document.getElementById(field('name').getAttribute('aria-describedby') ?? '')?.textContent).toMatch(/authored with your name and email/)
      expect(field('name')).not.toBe(document.activeElement)
      expect([...q('commit-identity-fields')!.querySelectorAll('button')]).toHaveLength(0)
      expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Save')).toBe(false)
    })

    it('Commit with an empty name says so at the name field and focuses it, without committing or saving', async () => {
      runKeyedBox.impl = vi.fn()
      renderFirst()
      await click()
      expect(q('commit-identity-name-problem')?.textContent).toBe('Enter your commit name.')
      expect(field('name').getAttribute('aria-invalid')).toBe('true')
      expect(field('name')).toBe(document.activeElement)
      expect(q('commit-identity-email-problem')?.textContent).toBe('Enter your commit email.')
      expect(runKeyedBox.impl).not.toHaveBeenCalled()
      expect(guardCheckMock).not.toHaveBeenCalled()
      expect(prefsUpdate).not.toHaveBeenCalled()
      act(() => setNativeValue(field('name'), 'Alice Example'))
      expect(q('commit-identity-name-problem')).toBeNull()
    })

    it('Commit with an invalid email says so at the email field and focuses it', async () => {
      runKeyedBox.impl = vi.fn()
      renderFirst()
      act(() => setNativeValue(field('name'), 'Alice Example'))
      act(() => setNativeValue(field('email'), 'alice'))
      await click()
      expect(q('commit-identity-name-problem')).toBeNull()
      expect(q('commit-identity-email-problem')?.textContent).toBe('Enter an email like alice@example.com.')
      expect(field('email')).toBe(document.activeElement)
      expect(runKeyedBox.impl).not.toHaveBeenCalled()
      expect(prefsUpdate).not.toHaveBeenCalled()
    })

    it('Commit with < or > in the name says so at the name field', async () => {
      runKeyedBox.impl = vi.fn()
      renderFirst()
      act(() => setNativeValue(field('name'), 'Alice <a>'))
      act(() => setNativeValue(field('email'), 'alice@example.com'))
      await click()
      expect(q('commit-identity-name-problem')?.textContent).toBe("A commit name can't contain < or >.")
      expect(field('name')).toBe(document.activeElement)
      expect(runKeyedBox.impl).not.toHaveBeenCalled()
    })

    it('keeps nothing when the write guard stops the commit (an unlock or top-up first)', async () => {
      runKeyedBox.impl = vi.fn()
      guardCheckMock.mockReturnValue(false)
      renderFirst()
      act(() => setNativeValue(field('name'), 'Alice Example'))
      act(() => setNativeValue(field('email'), 'alice@example.com'))
      await click()
      expect(guardCheckMock).toHaveBeenCalled()
      expect(prefsUpdate).not.toHaveBeenCalled()
      expect(q('commit-identity-fields')).not.toBeNull()
    })

    it('Commit with both set keeps them as Settings → Commit identity does and authors the commit with them', async () => {
      const buildCommit = vi.fn(async () => ({ commit: 'bb'.repeat(20) }) as unknown as FileCommit)
      runKeyedBox.impl = async (_runs, _key, baseTip, targetRef, build) => {
        await build?.()
        return {
          commit: { commit: 'bb'.repeat(20), tree: 'cc'.repeat(20), pack: { bytes: new Uint8Array(12), objectCount: 3, packHash: 'h' }, files: ['a.txt'] },
          run: { baseTip, targetRef, commitOid: 'bb'.repeat(20), done: ['verify', 'upload', 'manifest', 'index', 'ref'] },
        }
      }
      prefsUpdate.mockImplementation((patch: Partial<typeof prefsBox>) => Object.assign(prefsBox, patch))
      renderFirst(buildCommit)
      act(() => setNativeValue(field('name'), '  Alice Example '))
      act(() => setNativeValue(field('email'), ' alice@example.com'))
      await click()
      expect(prefsUpdate).toHaveBeenCalledWith({ mergeName: 'Alice Example', mergeEmail: 'alice@example.com' })
      expect(buildCommit).toHaveBeenCalledWith({ name: 'Alice Example', email: 'alice@example.com' }, 'Update a.txt')
      // Saved: the fields give way, as after Save.
      expect(q('commit-identity-fields')).toBeNull()
    })
  })

  it('with a name and email saved, shows no identity fields and commits with the saved ones', async () => {
    const buildCommit = vi.fn(async () => ({ commit: 'bb'.repeat(20) }) as unknown as FileCommit)
    runKeyedBox.impl = async (_runs, _key, baseTip, targetRef, build) => {
      await build?.()
      return {
        commit: { commit: 'bb'.repeat(20), tree: 'cc'.repeat(20), pack: { bytes: new Uint8Array(12), objectCount: 3, packHash: 'h' }, files: ['a.txt'] },
        run: { baseTip, targetRef, commitOid: 'bb'.repeat(20), done: ['verify', 'upload', 'manifest', 'index', 'ref'] },
      }
    }
    act(() => {
      root.render(
        <FileCommitPanel
          home={makeHome('public')}
          addr={addr}
          access={makeAccess({ role: 'maintainer', canDirect: true, defaultMode: 'direct' })}
          reader={{ readObject: vi.fn() }}
          defaultSummary="Update a.txt"
          submitLabel="Commit changes"
          estimatedBytes={100}
          draftKey="d8"
          buildCommit={buildCommit}
          onCommitted={vi.fn()}
        />,
      )
    })
    expect(q('commit-identity-fields')).toBeNull()
    await act(async () => {
      q('file-commit-submit')?.click()
      await Promise.resolve()
    })
    expect(prefsUpdate).not.toHaveBeenCalled()
    expect(buildCommit).toHaveBeenCalledWith({ name: 'Alice Example', email: 'alice@example.com' }, 'Update a.txt')
  })

  it('leaves a fallback-only storage cap out of the total, as the merge panel does', () => {
    platformKind.kind = 'fallback'
    act(() => {
      root.render(
        <FileCommitPanel
          home={makeHome('public')}
          addr={addr}
          access={makeAccess({ role: 'maintainer', canDirect: true, defaultMode: 'direct' })}
          reader={{ readObject: vi.fn() }}
          defaultSummary="Update a.txt"
          submitLabel="Commit changes"
          estimatedBytes={100}
          draftKey="d6"
          buildCommit={vi.fn()}
          onCommitted={vi.fn()}
        />,
      )
    })
    const writes = sumPreviews([previewCreate('packManifest', {}, EXISTING), previewCreate('protectedRefUpdate', {}, EXISTING)])
    const expected = document.createElement('div')
    const expectedRoot = createRoot(expected)
    act(() => expectedRoot.render(<CostPreview cost={writes} />))
    expect(q('cost-preview')?.textContent).toBe(expected.textContent)
    act(() => expectedRoot.unmount())
  })

  it('says the branch is loading when the reader is not ready yet', () => {
    act(() => {
      root.render(
        <FileCommitPanel
          home={makeHome('public')}
          addr={addr}
          access={makeAccess({ role: 'maintainer', canDirect: true, defaultMode: 'direct' })}
          reader={null}
          defaultSummary="Update a.txt"
          submitLabel="Commit changes"
          estimatedBytes={100}
          draftKey="d7"
          buildCommit={vi.fn()}
          onCommitted={vi.fn()}
        />,
      )
    })
    expect(q('file-commit-disabled-reason')?.textContent).toBe('Loading the branch…')
  })

  it('prices storage from a trial build, so the rewritten folders are inside the agreed amount (w23)', async () => {
    vi.useFakeTimers()
    try {
      const pack = { bytes: new Uint8Array(5000), objectCount: 6, packHash: 'h' }
      const buildCommit = vi.fn(async () => ({ commit: 'bb'.repeat(20), tree: 'cc'.repeat(20), pack, files: ['a/b/c.txt'] }))
      estimates.length = 0
      act(() => {
        root.render(
          <FileCommitPanel
            home={makeHome('public')}
            addr={addr}
            access={makeAccess({ role: 'maintainer', canDirect: true, defaultMode: 'direct' })}
            reader={{ readObject: vi.fn() }}
            defaultSummary="Update a/b/c.txt"
            submitLabel="Commit changes"
            estimatedBytes={10}
            estimatedObjects={5}
            draftKey="d8"
            buildCommit={buildCommit}
            onCommitted={vi.fn()}
          />,
        )
      })
      expect(estimates.at(-1)?.bytes).toBeLessThan(5000)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400)
      })
      expect(buildCommit).toHaveBeenCalledTimes(1)
      const short = estimates.at(-1)!.bytes
      expect(short).toBeGreaterThan(5000)
      expect(estimates.at(-1)?.objectCount).toBe(6)
      prefsBox.mergeName = 'N'.repeat(200)
      act(() => {
        root.render(
          <FileCommitPanel
            home={makeHome('public')}
            addr={addr}
            access={makeAccess({ role: 'maintainer', canDirect: true, defaultMode: 'direct' })}
            reader={{ readObject: vi.fn() }}
            defaultSummary="Update a/b/c.txt"
            submitLabel="Commit changes"
            estimatedBytes={10}
            estimatedObjects={5}
            draftKey="d8"
            buildCommit={buildCommit}
            onCommitted={vi.fn()}
          />,
        )
      })
      expect(estimates.at(-1)!.bytes - short).toBe(2 * (200 - 'Alice Example'.length))
    } finally {
      vi.useRealTimers()
    }
  })

  it('a Commit clicked before the trial ran prices from a trial of its own (w23)', async () => {
    const pack = { bytes: new Uint8Array(9000), objectCount: 7, packHash: 'h' }
    const buildCommit = vi.fn(async () => ({ commit: 'bb'.repeat(20), tree: 'cc'.repeat(20), pack, files: ['a/b/c.txt'] }))
    runKeyedBox.impl = vi.fn(() => new Promise(() => undefined)) as unknown as RunKeyedHandler
    beginSpy.mockReset()
    estimates.length = 0
    act(() => {
      root.render(
        <FileCommitPanel
          home={makeHome('public')}
          addr={addr}
          access={makeAccess({ role: 'maintainer', canDirect: true, defaultMode: 'direct' })}
          reader={{ readObject: vi.fn() }}
          defaultSummary="Update a/b/c.txt"
          submitLabel="Commit changes"
          estimatedBytes={10}
          draftKey="d9"
          buildCommit={buildCommit}
          onCommitted={vi.fn()}
        />,
      )
    })
    await act(async () => {
      q('file-commit-submit')?.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(beginSpy).toHaveBeenCalledTimes(1)
    expect(estimates.some((e) => (e?.bytes ?? 0) > 9000 && e?.objectCount === 7)).toBe(true)
  })

  it('a Commit clicked before the trial ran, priced over the amount shown, says so and waits for a second click (w23, w25)', async () => {
    priceBox.byBytes = true
    priceBox.perByte = 1000
    const pack = { bytes: new Uint8Array(9000), objectCount: 7, packHash: 'h' }
    const buildCommit = vi.fn(async () => ({ commit: 'bb'.repeat(20), tree: 'cc'.repeat(20), pack, files: ['a/b/c.txt'] }))
    const run = vi.fn(() => new Promise(() => undefined))
    runKeyedBox.impl = run as unknown as RunKeyedHandler
    beginSpy.mockReset()
    act(() => {
      root.render(
        <FileCommitPanel
          home={makeHome('public')}
          addr={addr}
          access={makeAccess({ role: 'maintainer', canDirect: true, defaultMode: 'direct' })}
          reader={{ readObject: vi.fn() }}
          defaultSummary="Update a/b/c.txt"
          submitLabel="Commit changes"
          estimatedBytes={10}
          draftKey="d10"
          buildCommit={buildCommit}
          onCommitted={vi.fn()}
        />,
      )
    })
    await act(async () => {
      q('file-commit-submit')?.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(beginSpy).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
    expect((q('file-commit-submit') as HTMLButtonElement).disabled).toBe(false)
    const shown = q('cost-preview')?.querySelector('.font-mono')?.textContent?.replace(/^~/, '').replace(/ DASH$/, '')
    expect(q('file-commit-price-rose')?.textContent).toBe(`The price went up to ~${shown} DASH. Click Commit changes again to go ahead.`)
    await act(async () => {
      q('file-commit-submit')?.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(beginSpy).toHaveBeenCalledTimes(1)
    expect((beginSpy.mock.calls[0] as unknown[])[0]).toBeGreaterThan(9000 * 1000)
    expect(q('file-commit-price-rose')).toBeNull()
  })

  it('a Commit clicked before the trial ran, priced over the amount but showing the same DASH, carries on at the measured price (w25)', async () => {
    priceBox.byBytes = true
    const pack = { bytes: new Uint8Array(9000), objectCount: 7, packHash: 'h' }
    const buildCommit = vi.fn(async () => ({ commit: 'bb'.repeat(20), tree: 'cc'.repeat(20), pack, files: ['a/b/c.txt'] }))
    const run = vi.fn(() => new Promise(() => undefined))
    runKeyedBox.impl = run as unknown as RunKeyedHandler
    beginSpy.mockReset()
    act(() => {
      root.render(
        <FileCommitPanel
          home={makeHome('public')}
          addr={addr}
          access={makeAccess({ role: 'maintainer', canDirect: true, defaultMode: 'direct' })}
          reader={{ readObject: vi.fn() }}
          defaultSummary="Update a/b/c.txt"
          submitLabel="Commit changes"
          estimatedBytes={10}
          draftKey="d10b"
          buildCommit={buildCommit}
          onCommitted={vi.fn()}
        />,
      )
    })
    await act(async () => {
      q('file-commit-submit')?.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(beginSpy).toHaveBeenCalledTimes(1)
    expect((beginSpy.mock.calls[0] as unknown[])[0]).toBeGreaterThan(9000)
    expect(run).toHaveBeenCalledTimes(1)
    expect(q('file-commit-price-rose')).toBeNull()
  })

  it('a Commit clicked while the SDK still loads waits for it and carries on, saying what it waits for (w25)', async () => {
    sdkBox.sdk = null
    const run = vi.fn(() => new Promise(() => undefined))
    runKeyedBox.impl = run as unknown as RunKeyedHandler
    beginSpy.mockReset()
    const home = makeHome('public')
    const onBusy = vi.fn()
    const panel = (): JSX.Element => (
      <FileCommitPanel
        home={home}
        addr={addr}
        access={makeAccess({ role: 'maintainer', canDirect: true, defaultMode: 'direct' })}
        reader={{ readObject: vi.fn() }}
        defaultSummary="Update a.txt"
        submitLabel="Commit changes"
        estimatedBytes={10}
        draftKey="d12"
        buildCommit={vi.fn()}
        onCommitted={vi.fn()}
        onBusyChange={onBusy}
      />
    )
    act(() => root.render(panel()))
    expect((q('file-commit-submit') as HTMLButtonElement).disabled).toBe(false)
    await act(async () => {
      q('file-commit-submit')?.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(run).not.toHaveBeenCalled()
    expect(q('file-commit-waiting')?.textContent).toBe('Connecting to Dash Platform…')
    expect((q('file-commit-submit') as HTMLButtonElement).disabled).toBe(true)
    expect((q('commit-summary') as HTMLInputElement).disabled).toBe(true)
    expect(onBusy).toHaveBeenLastCalledWith(true)
    sdkBox.sdk = {}
    await act(async () => {
      root.render(panel())
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(beginSpy).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledTimes(1)
    expect(q('file-commit-waiting')).toBeNull()
  })

  it('a private session closed while the click measures the trial starts nothing (w23)', async () => {
    let finish!: () => void
    const pack = { bytes: new Uint8Array(100), objectCount: 3, packHash: 'h' }
    const buildCommit = vi.fn(() => new Promise<FileCommit>((resolve) => (finish = () => resolve({ commit: 'bb'.repeat(20), tree: 'cc'.repeat(20), pack, files: ['a.txt'] }))))
    const run = vi.fn(() => new Promise(() => undefined))
    runKeyedBox.impl = run as unknown as RunKeyedHandler
    beginSpy.mockReset()
    act(() => {
      root.render(
        <FileCommitPanel
          home={makeHome('private')}
          addr={addr}
          access={makeAccess({ role: 'maintainer', canDirect: true, defaultMode: 'direct' })}
          reader={{ readObject: vi.fn() }}
          defaultSummary="Secret"
          submitLabel="Commit changes"
          estimatedBytes={10}
          draftKey="d11"
          buildCommit={buildCommit}
          onCommitted={vi.fn()}
        />,
      )
    })
    await act(async () => {
      q('file-commit-submit')?.click()
      await Promise.resolve()
    })
    act(() => {
      for (const l of privateCloseListeners) l()
    })
    await act(async () => {
      finish()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(beginSpy).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })
})
