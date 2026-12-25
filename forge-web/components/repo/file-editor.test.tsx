// @vitest-environment jsdom
/**
 * FileEditorBody tests: path validation, CRLF/BOM preservation, no-op commit disabling,
 * Edit/Preview changes tabs (diff + Markdown), dirty beforeunload & Cancel confirmation,
 * and private-repo in-memory isolation (never persists to storage, clears on session close).
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { EditableAccess } from '@/components/repo/file-edit-access'
import { gitOidHex, MODE_TREE, type GitObject } from '@/lib/browse'
import { decodeEditableText } from '@/lib/git/file-commit'
import { commitBytes } from '@/lib/merge/branch-commit'
import type { ObjectReader, RepoHome } from '@/lib/view'
import { serializeTree } from '@/lib/view/git-objects'

const pushMock = vi.fn()
const runBox: { hang: boolean } = { hang: false }
const replaceMock = vi.fn()
const privateCloseListeners = new Set<() => void>()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: replaceMock }),
  useSearchParams: () => new URLSearchParams(),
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
  useSdk: () => ({ sdk: {}, ready: true, network: 'testnet' }),
}))

vi.mock('@/hooks/use-write-guard', () => ({
  useWriteGuard: () => ({ check: () => true, failed: (e: unknown) => String(e), disabledReason: null }),
}))

vi.mock('@/hooks/use-prefs', () => ({
  usePrefs: () => [{ mergeName: 'Alice Example', mergeEmail: 'alice@example.com', palette: 'standard' }, vi.fn()],
}))

vi.mock('@/components/repo/merge-upload', () => ({
  useMergeUpload: () => ({
    upload: vi.fn(async () => ({ storage: 1 as const, chunkCount: 0, uris: ['https://example.test/p'] })),
    choiceFor: () => ({
      label: 'Dash Platform',
      platform: { kind: 'only' as const, reason: 'Default' },
      platformCredits: 1000,
      allowByDefault: true,
    }),
    question: null,
    questionStep: 'upload' as const,
    begin: vi.fn(),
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

vi.mock('@/components/markdown-view', () => ({
  MarkdownView: ({ source }: { source: string }) => <div data-testid="rendered-markdown">{source}</div>,
}))

vi.mock('@/lib/spend-toast', () => ({
  spendAction: async <T,>(_labels: unknown, fn: (tag: <S>(s: S) => S) => Promise<T>) => fn((s) => s),
}))

vi.mock('@/lib/git/commit-runner', async (orig) => {
  const actual = await orig<typeof import('@/lib/git/commit-runner')>()
  return {
    ...actual,
    runKeyedFileCommit: (...args: Parameters<typeof actual.runKeyedFileCommit>) =>
      runBox.hang ? new Promise(() => undefined) : actual.runKeyedFileCommit(...args),
  }
})

const { FileEditorBody } = await import('./file-editor')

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
    role: 'maintainer',
    refName: 'refs/heads/main',
    shortBranch: 'main',
    baseTip: BASE_TIP,
    isInitial: false,
    isProtected: true,
    canDirect: true,
    canPropose: true,
    defaultMode: 'direct',
    policyRequiresReview: false,
    protectedPatterns: ['refs/heads/main'],
    existingBranchRefs: ['refs/heads/main'],
    suggestedBranch: 'main-patch-1',
    ...overrides,
  }
}

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  pushMock.mockReset()
  replaceMock.mockReset()
  runBox.hang = false
  window.history.replaceState(null, '', window.location.href)
  privateCloseListeners.clear()
  window.localStorage.clear()
  window.sessionStorage.clear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const q = (testId: string): HTMLElement | null => host.querySelector(`[data-testid="${testId}"]`)

describe('FileEditorBody', () => {
  it('shows the commit form with the first edit, keeps it once the edit is undone, and shows CRLF/BOM metadata', () => {
    const crlfBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('hello\r\nworld\r\n')])
    const decoded = decodeEditableText(crlfBom)!

    act(() => {
      root.render(
        <FileEditorBody
          mode="edit"
          home={makeHome('public')}
          addr={addr}
          refParam=""
          access={makeAccess()}
          reader={{ readObject: vi.fn() }}
          initialPath="notes.txt"
          originalBytes={crlfBom}
          originalMode={0o100755}
          decoded={decoded}
          cancelHref="/repo/blob/?owner=alice&name=project&path=notes.txt"
        />,
      )
    })

    expect(q('editor-meta')?.textContent).toContain('CRLF')
    expect(q('editor-meta')?.textContent).toContain('UTF-8 BOM')
    expect(q('editor-meta')?.textContent).toContain('executable')
    expect(q('file-commit-panel')).toBeNull()
    expect(q('file-editor-untouched')?.textContent).toContain('Edit the file to commit a change.')
    expect(q('file-commit-cancel')).not.toBeNull()

    const textarea = q('file-content-textarea') as HTMLTextAreaElement
    act(() => {
      setNativeValue(textarea, 'hello\nupdated\n')
    })
    expect((q('file-commit-submit') as HTMLButtonElement).disabled).toBe(false)
    act(() => {
      setNativeValue(q('commit-summary') as HTMLInputElement, 'My message')
    })

    // Reverting to original text makes it a no-op again (CRLF + BOM preserved identically)
    act(() => {
      setNativeValue(textarea, 'hello\nworld\n')
    })
    expect((q('file-commit-submit') as HTMLButtonElement).disabled).toBe(true)
    expect(q('file-commit-disabled-reason')?.textContent).toContain('No changes to commit.')
    expect((q('commit-summary') as HTMLInputElement).value).toBe('My message')
  })

  it('validates paths inline and renders unified diff + Markdown preview in Preview changes tab', async () => {
    const orig = new TextEncoder().encode('# Old Title\n')
    const decoded = decodeEditableText(orig)!

    act(() => {
      root.render(
        <FileEditorBody
          mode="edit"
          home={makeHome('public')}
          addr={addr}
          refParam=""
          access={makeAccess()}
          reader={{ readObject: vi.fn() }}
          initialPath="README.md"
          originalBytes={orig}
          originalMode={0o100644}
          decoded={decoded}
          cancelHref="/repo/blob/?owner=alice&name=project&path=README.md"
        />,
      )
    })

    const pathInput = q('file-path-input') as HTMLInputElement
    act(() => {
      setNativeValue(pathInput, '.git/config')
    })
    expect(q('file-path-error')?.textContent).toContain('.git')
    expect((q('file-commit-submit') as HTMLButtonElement).disabled).toBe(true)

    await act(async () => {
      setNativeValue(pathInput, 'docs/README.md')
      setNativeValue(q('file-content-textarea') as HTMLTextAreaElement, '# New Title\n')
      await Promise.resolve()
    })
    expect(q('file-path-error')).toBeNull()
    expect((q('commit-summary') as HTMLInputElement).value).toBe('Rename README.md to docs/README.md')

    act(() => {
      q('editor-tab-preview')?.click()
    })
    expect(q('editor-rename-banner')?.textContent).toContain('Renamed from README.md to docs/README.md')
    expect(q('editor-diff-preview')?.textContent).toContain('# Old Title')
    expect(q('editor-diff-preview')?.textContent).toContain('# New Title')

    act(() => {
      q('preview-mode-markdown')?.click()
    })
    expect(q('rendered-markdown')?.textContent).toContain('# New Title')
  })

  it('guards unsaved changes on Cancel and beforeunload', () => {
    const orig = new TextEncoder().encode('alpha\n')
    const decoded = decodeEditableText(orig)!

    act(() => {
      root.render(
        <FileEditorBody
          mode="edit"
          home={makeHome('public')}
          addr={addr}
          refParam=""
          access={makeAccess()}
          reader={{ readObject: vi.fn() }}
          initialPath="a.txt"
          originalBytes={orig}
          originalMode={0o100644}
          decoded={decoded}
          cancelHref="/repo/blob/?owner=alice&name=project&path=a.txt"
        />,
      )
    })

    // Clean cancel navigates directly without confirmation dialog
    act(() => {
      q('file-commit-cancel')?.click()
    })
    expect(pushMock).toHaveBeenCalledWith('/repo/blob/?owner=alice&name=project&path=a.txt')
    pushMock.mockReset()

    // Dirty edit triggers beforeunload and Cancel confirmation dialog
    act(() => {
      setNativeValue(q('file-content-textarea') as HTMLTextAreaElement, 'beta\n')
    })
    const ev = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)

    act(() => {
      q('file-commit-cancel')?.click()
    })
    expect(pushMock).not.toHaveBeenCalled()
    expect(q('confirm-discard-changes')).not.toBeNull()

    act(() => {
      q('confirm-discard-changes')?.click()
    })
    // The Back guard's duplicate history entry is replaced, so Back from the file takes one press.
    expect(replaceMock).toHaveBeenCalledWith('/repo/blob/?owner=alice&name=project&path=a.txt')
    expect(pushMock).not.toHaveBeenCalled()
  })

  it('intercepts internal link clicks while dirty and navigates only after discard confirmation', () => {
    const orig = new TextEncoder().encode('alpha\n')
    const decoded = decodeEditableText(orig)!

    act(() => {
      root.render(
        <div>
          <a href="/repo/?owner=alice&name=project" data-testid="nav-code-tab">
            Code
          </a>
          <FileEditorBody
            mode="edit"
            home={makeHome('public')}
            addr={addr}
            refParam=""
            access={makeAccess()}
            reader={{ readObject: vi.fn() }}
            initialPath="a.txt"
            originalBytes={orig}
            originalMode={0o100644}
            decoded={decoded}
            cancelHref="/repo/blob/?owner=alice&name=project&path=a.txt"
          />
        </div>,
      )
    })

    act(() => {
      setNativeValue(q('file-content-textarea') as HTMLTextAreaElement, 'changed\n')
    })

    const clickEv = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
    act(() => {
      q('nav-code-tab')?.dispatchEvent(clickEv)
    })
    expect(clickEv.defaultPrevented).toBe(true)
    expect(q('confirm-discard-changes')).not.toBeNull()
    expect(pushMock).not.toHaveBeenCalled()

    act(() => {
      q('confirm-discard-changes')?.click()
    })
    expect(replaceMock).toHaveBeenCalledWith('/repo/?owner=alice&name=project')
  })

  it('never persists private repo drafts to Web Storage and wipes in-memory state on onPrivateSessionsClosed', () => {
    act(() => {
      root.render(
        <FileEditorBody
          mode="new"
          home={makeHome('private')}
          addr={addr}
          refParam=""
          access={makeAccess({ isInitial: true, baseTip: '', canPropose: false })}
          reader={null}
          initialPath=""
          originalBytes={null}
          originalMode={0o100644}
          decoded={{ text: '', bom: false, lineEnding: 'lf' }}
          cancelHref="/repo/?owner=alice&name=project"
        />,
      )
    })

    act(() => {
      setNativeValue(q('file-path-input') as HTMLInputElement, 'secret/notes.txt')
      setNativeValue(q('file-content-textarea') as HTMLTextAreaElement, 'top secret content')
    })
    expect(window.localStorage.length).toBe(0)
    expect(window.sessionStorage.length).toBe(0)

    act(() => {
      for (const l of privateCloseListeners) l()
    })
    expect((q('file-path-input') as HTMLInputElement).value).toBe('')
    expect((q('file-content-textarea') as HTMLTextAreaElement).value).toBe('')
  })

  it('forces propose mode for writers on protected branches and defaults to propose for maintainers under branch policy', () => {
    act(() => {
      root.render(
        <FileEditorBody
          mode="new"
          home={makeHome('public')}
          addr={addr}
          refParam=""
          access={makeAccess({ role: 'writer', canDirect: false, defaultMode: 'propose' })}
          reader={{ readObject: vi.fn() }}
          initialPath="src"
          originalBytes={null}
          originalMode={0o100644}
          decoded={{ text: '', bom: false, lineEnding: 'lf' }}
          cancelHref="/repo/tree/?owner=alice&name=project&path=src"
        />,
      )
    })

    act(() => {
      setNativeValue(q('file-content-textarea') as HTMLTextAreaElement, 'x')
    })
    expect(q('commit-target-direct')).toBeNull()
    expect(q('protected-branch-note')?.textContent).toContain('protected')
    expect((q('commit-new-branch') as HTMLInputElement).value).toBe('main-patch-1')
    expect((q('file-path-input') as HTMLInputElement).value).toBe('src/')
    expect(q('file-commit-submit')?.textContent).toBe('Propose changes')

    act(() => {
      root.render(
        <FileEditorBody
          mode="new"
          home={makeHome('public')}
          addr={addr}
          refParam=""
          access={makeAccess({ role: 'maintainer', canDirect: true, defaultMode: 'propose', policyRequiresReview: true })}
          reader={{ readObject: vi.fn() }}
          initialPath=""
          originalBytes={null}
          originalMode={0o100644}
          decoded={{ text: '', bom: false, lineEnding: 'lf' }}
          cancelHref="/repo/?owner=alice&name=project"
        />,
      )
    })

    expect(q('commit-target-direct')).not.toBeNull()
    expect((q('commit-target-propose') as HTMLInputElement).checked).toBe(true)
    expect(q('policy-review-hint')?.textContent).toContain('Branch rules require review')
  })

  it('hides path error on arrival from a folder, reports inline existing-path conflicts, and clears on a fresh path', async () => {
    const objects = new Map<string, GitObject>()
    const put = (type: GitObject['type'], bytes: Uint8Array): string => {
      const oid = gitOidHex(type, bytes)
      objects.set(oid, { type, bytes })
      return oid
    }
    const appOid = put('blob', new TextEncoder().encode('export const n = 1\n'))
    const srcTree = put('tree', serializeTree([{ mode: 0o100644, name: 'app.ts', oid: appOid }]))
    const rootTree = put('tree', serializeTree([{ mode: MODE_TREE, name: 'src', oid: srcTree }]))
    const tipOid = put(
      'commit',
      commitBytes(rootTree, [], { name: 'Alice', email: 'alice@example.com', timestamp: 1_700_000_000, timezoneOffset: 0 }, 'Init'),
    )
    const reader: ObjectReader = {
      readObject: async (oid) => {
        const obj = objects.get(oid)
        if (!obj) throw new Error(`missing ${oid}`)
        return obj
      },
    }

    act(() => {
      root.render(
        <FileEditorBody
          mode="new"
          home={makeHome('public')}
          addr={addr}
          refParam=""
          access={makeAccess({ baseTip: tipOid })}
          reader={reader}
          initialPath="src"
          originalBytes={null}
          originalMode={0o100644}
          decoded={{ text: '', bom: false, lineEnding: 'lf' }}
          cancelHref="/repo/tree/?owner=alice&name=project&path=src"
        />,
      )
    })

    // Arrival from folder `src`: path is prefilled `src/`, no red path error flashes, no commit form yet
    expect((q('file-path-input') as HTMLInputElement).value).toBe('src/')
    expect(q('file-path-error')).toBeNull()
    expect(q('file-commit-panel')).toBeNull()
    act(() => {
      setNativeValue(q('file-content-textarea') as HTMLTextAreaElement, 'x')
    })
    expect((q('file-commit-submit') as HTMLButtonElement).disabled).toBe(true)
    expect(q('file-commit-disabled-reason')?.textContent).toBe('Enter a file name.')
    expect((q('commit-summary') as HTMLInputElement).value).toBe('Create file')

    // Typing an existing path triggers inline conflict error and disables submit
    await act(async () => {
      setNativeValue(q('file-path-input') as HTMLInputElement, 'src/app.ts')
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(q('file-path-error')?.textContent).toBe('A file named src/app.ts already exists.')
    expect((q('file-commit-submit') as HTMLButtonElement).disabled).toBe(true)

    // Typing a fresh path clears the conflict and enables submit
    await act(async () => {
      setNativeValue(q('file-path-input') as HTMLInputElement, 'src/fresh.ts')
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(q('file-path-error')).toBeNull()
    expect((q('file-commit-submit') as HTMLButtonElement).disabled).toBe(false)
    expect((q('commit-summary') as HTMLInputElement).value).toBe('Create src/fresh.ts')
  })

  it('preserves edge-space paths in edit mode and discloses mixed line-ending normalization', () => {
    const mixed = new TextEncoder().encode('a\r\nb\nc\r\n')
    const decoded = decodeEditableText(mixed)!

    act(() => {
      root.render(
        <FileEditorBody
          mode="edit"
          home={makeHome('public')}
          addr={addr}
          refParam=""
          access={makeAccess()}
          reader={{ readObject: vi.fn() }}
          initialPath=" notes.txt "
          originalBytes={mixed}
          originalMode={0o100644}
          decoded={decoded}
          cancelHref="/repo/blob/?owner=alice&name=project"
        />,
      )
    })

    expect(q('editor-meta')?.textContent).toContain('mixed line endings (saves as CRLF)')
    expect(q('file-path-error')).toBeNull()
    expect(q('file-commit-panel')).toBeNull()

    const crOnly = new TextEncoder().encode('a\rb\r')
    act(() => {
      root.render(
        <FileEditorBody
          mode="edit"
          home={makeHome('public')}
          addr={addr}
          refParam=""
          access={makeAccess()}
          reader={{ readObject: vi.fn() }}
          initialPath="legacy.txt"
          originalBytes={crOnly}
          originalMode={0o100644}
          decoded={decodeEditableText(crOnly)!}
          cancelHref="/repo/blob/?owner=alice&name=project"
        />,
      )
    })
    expect(q('editor-meta')?.textContent).toContain('CR line endings (saves as LF)')
  })

  it('guards browser Back while dirty with the discard dialog, and reports the hold that keeps the editor mounted', () => {
    const orig = new TextEncoder().encode('alpha\n')
    const decoded = decodeEditableText(orig)!
    const pushState = vi.spyOn(window.history, 'pushState')
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => undefined)
    const holds: boolean[] = []
    try {
      act(() => {
        root.render(
          <FileEditorBody
            mode="edit"
            home={makeHome('public')}
            addr={addr}
            refParam=""
            access={makeAccess()}
            reader={{ readObject: vi.fn() }}
            initialPath="a.txt"
            originalBytes={orig}
            originalMode={0o100644}
            decoded={decoded}
            cancelHref="/repo/blob/?owner=alice&name=project&path=a.txt"
            onHoldChange={(h) => holds.push(h)}
          />,
        )
      })
      expect(pushState).not.toHaveBeenCalled()
      expect(holds.at(-1)).toBe(false)

      act(() => {
        setNativeValue(q('file-content-textarea') as HTMLTextAreaElement, 'beta\n')
      })
      expect(holds.at(-1)).toBe(true)
      expect(pushState).toHaveBeenCalledTimes(1)

      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      expect(q('confirm-discard-changes')).not.toBeNull()
      expect(back).not.toHaveBeenCalled()

      window.history.replaceState(null, '', window.location.href)
      const keep = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Keep editing')
      act(() => keep?.click())
      expect(q('confirm-discard-changes')).toBeNull()
      expect(pushState).toHaveBeenCalledTimes(2)
      expect((q('file-content-textarea') as HTMLTextAreaElement).value).toBe('beta\n')

      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate', { state: { forgeEditBackGuard: true } }))
      })
      expect(q('confirm-discard-changes')).toBeNull()

      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      act(() => q('confirm-discard-changes')?.click())
      expect(back).toHaveBeenCalledTimes(1)
      expect(pushMock).not.toHaveBeenCalled()
    } finally {
      pushState.mockRestore()
      back.mockRestore()
    }
  })

  it('says a rename-only preview has no content changes, without "yet"', () => {
    const orig = new TextEncoder().encode('alpha\n')
    const decoded = decodeEditableText(orig)!
    act(() => {
      root.render(
        <FileEditorBody
          mode="edit"
          home={makeHome('public')}
          addr={addr}
          refParam=""
          access={makeAccess()}
          reader={null}
          initialPath="a.txt"
          originalBytes={orig}
          originalMode={0o100644}
          decoded={decoded}
          cancelHref="/repo/blob/?owner=alice&name=project&path=a.txt"
        />,
      )
    })
    act(() => q('editor-tab-preview')?.click())
    expect(q('editor-no-content-changes')?.textContent).toBe('No content changes yet.')
    act(() => q('editor-tab-edit')?.click())
    act(() => {
      setNativeValue(q('file-path-input') as HTMLInputElement, 'b.txt')
    })
    act(() => q('editor-tab-preview')?.click())
    expect(q('editor-rename-banner')).not.toBeNull()
    expect(q('editor-no-content-changes')?.textContent).toBe('No content changes.')
  })
  function renderEdit(): void {
    const orig = new TextEncoder().encode('alpha\n')
    act(() => {
      root.render(
        <FileEditorBody
          mode="edit"
          home={makeHome('public')}
          addr={addr}
          refParam=""
          access={makeAccess()}
          reader={{ readObject: vi.fn() }}
          initialPath="a.txt"
          originalBytes={orig}
          originalMode={0o100644}
          decoded={decodeEditableText(orig)!}
          cancelHref="/repo/blob/?owner=alice&name=project&path=a.txt"
        />,
      )
    })
  }

  it('keeps the page on Back while a commit runs, with no Discard', async () => {
    runBox.hang = true
    const pushState = vi.spyOn(window.history, 'pushState')
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => undefined)
    try {
      renderEdit()
      act(() => {
        setNativeValue(q('file-content-textarea') as HTMLTextAreaElement, 'beta\n')
      })
      await act(async () => {
        q('file-commit-submit')?.click()
        await Promise.resolve()
      })
      expect((q('file-content-textarea') as HTMLTextAreaElement).disabled).toBe(true)
      const pushes = pushState.mock.calls.length
      window.history.replaceState(null, '', window.location.href)
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      expect(q('commit-running-notice')?.textContent).toContain('Stay on this page until it finishes.')
      expect(q('confirm-discard-changes')).toBeNull()
      expect(pushState.mock.calls.length).toBe(pushes + 1)
      expect(back).not.toHaveBeenCalled()
    } finally {
      pushState.mockRestore()
      back.mockRestore()
    }
  })

  it('does not stack a second guard entry when the current one already is the guard', () => {
    window.history.replaceState({ forgeEditBackGuard: true }, '', window.location.href)
    const pushState = vi.spyOn(window.history, 'pushState')
    try {
      renderEdit()
      act(() => {
        setNativeValue(q('file-content-textarea') as HTMLTextAreaElement, 'beta\n')
      })
      expect(pushState).not.toHaveBeenCalled()
    } finally {
      pushState.mockRestore()
    }
  })

  it('leaves to the file when Discard after Back has no earlier page to go to', () => {
    vi.useFakeTimers()
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => undefined)
    try {
      renderEdit()
      act(() => {
        setNativeValue(q('file-content-textarea') as HTMLTextAreaElement, 'beta\n')
      })
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      act(() => q('confirm-discard-changes')?.click())
      expect(back).toHaveBeenCalledTimes(1)
      expect(replaceMock).not.toHaveBeenCalled()
      act(() => {
        vi.advanceTimersByTime(600)
      })
      expect(replaceMock).toHaveBeenCalledWith('/repo/blob/?owner=alice&name=project&path=a.txt')
    } finally {
      back.mockRestore()
      vi.useRealTimers()
    }
  })
})
