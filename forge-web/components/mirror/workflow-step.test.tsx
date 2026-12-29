// @vitest-environment jsdom
/**
 * The /mirror wizard's workflow step (QW4-045): issues and PRs are off by default, as in the
 * Action and as the step's own hint advises; the cost cap says why it is above the Action's
 * 0.05; and the Copy button sits above the YAML, not over it.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PLATFORM_STORAGE, type GithubRepo, type UsableMirrorStorage } from '@/lib/mirror/wizard'

const COMMIT = 'a'.repeat(40)
vi.mock('@/lib/mirror/wizard', async (orig) => ({
  ...(await orig<typeof import('@/lib/mirror/wizard')>()),
  latestCommit: async () => COMMIT,
}))

const { WorkflowStep } = await import('./mirror-steps')
const { staticMirrorCost } = await import('./mirror-cost')
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const GITHUB: GithubRepo = {
  owner: 'alice',
  name: 'project',
  description: '',
  defaultBranch: 'main',
  sizeKib: 120,
  archived: false,
  fork: false,
  htmlUrl: 'https://github.com/alice/project',
}
const S3: UsableMirrorStorage = { ok: true, kind: 's3', inputs: [['storage-kind', 's3']], secrets: [] }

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
})

async function render(storage: UsableMirrorStorage = S3): Promise<void> {
  await act(async () => {
    root.render(<WorkflowStep identity="IdentityAAA" github={GITHUB} mirrorCost={staticMirrorCost(GITHUB.sizeKib)} repoName="project" storage={storage} profile={null} secret={null} runnerKey={{ keyId: 1, budgetCredits: '50000000000', expiresAt: 1, saved: true }} onDone={() => undefined} />)
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}
const yaml = (): string => host.querySelector('[data-testid="mirror-yaml"] pre')?.textContent ?? ''
const collabBox = (): HTMLInputElement =>
  [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((c) => /Mirror issues and pull requests too/.test(c.closest('label')?.textContent ?? ''))!

describe('WorkflowStep defaults (QW4-045)', () => {
  it('syncs code and releases unless issues and PRs are ticked, and says why its cap is above the Action default', async () => {
    await render()
    expect(collabBox().checked).toBe(false)
    expect(yaml()).toContain("sync: 'code,releases'")
    expect(yaml()).not.toContain('pull_request_target')
    expect(yaml()).toContain("cost-cap: '0.1'")
    expect(host.textContent).toMatch(/Sized for this repository's first run, with room for the run's own estimate/)
    expect(host.textContent).toMatch(/Lower it to the Action's default of 0\.05 DASH once the mirror is up/)
    await act(async () => collabBox().click())
    expect(yaml()).toContain("sync: 'code,releases,labels,issues,prs'")
    // picked up by the daily run: no trigger a stranger can fire
    expect(yaml()).not.toContain('pull_request_target')
  })

  it('shows one next step: the file’s link, with the options and the file folded', async () => {
    await render()
    const options = host.querySelector<HTMLDetailsElement>('[data-testid="mirror-options"]')!
    expect(options.open).toBe(false)
    expect(options.querySelector('summary')?.textContent).toBe('Options: code and releases, at most 0.1 DASH a run')
    expect(host.querySelector<HTMLDetailsElement>('[data-testid="mirror-file"]')?.open).toBe(false)
    expect(host.querySelector('[data-testid="mirror-create-workflow"]')?.closest('details')).toBeNull()
  })

  it('asks only for the secrets still missing: the runner key was saved in the step before', async () => {
    await render()
    expect(host.querySelector('[data-testid="mirror-secrets"]')).toBeNull()
    expect(host.querySelector('[data-testid="mirror-new-secret"]')).toBeNull()
    await render({ ok: true, kind: 'ipfs', inputs: [['storage-kind', 'ipfs-pinata']], secrets: [{ name: 'PINATA_JWT', what: 'the Pinata JWT' }] })
    expect(host.querySelector('[data-testid="mirror-secrets"]')?.textContent).toContain('PINATA_JWT')
    expect(host.querySelector('[data-testid="mirror-secrets"]')?.textContent).not.toContain('DASH_FORGE_KEY')
  })

  it('opens the options when one of them needs fixing', async () => {
    await render()
    const cap = host.querySelector<HTMLInputElement>('#mirror-cost-cap')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(cap, 'no')
      cap.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(host.querySelector<HTMLDetailsElement>('[data-testid="mirror-options"]')?.open).toBe(true)
  })

  it('keeps a Pinata mirror on this commit: no release knows ipfs-pinata yet', async () => {
    await render({ ok: true, kind: 'ipfs', inputs: [['storage-kind', 'ipfs-pinata']], secrets: [{ name: 'PINATA_JWT', what: 'the Pinata JWT' }] })
    expect(yaml()).toContain("storage-kind: 'ipfs-pinata'")
    expect(host.textContent).toContain('Pinata storage needs a release newer than v0.3.2')
    expect(host.textContent).not.toContain('prebuilt binaries')
  })

  it('puts the Copy button in a bar above the YAML, not over it', async () => {
    await render()
    const block = host.querySelector('[data-testid="mirror-yaml"]')!
    const copy = block.querySelector('button[aria-label="Copy the workflow file"]')!
    const pre = block.querySelector('pre')!
    expect(copy.compareDocumentPosition(pre) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(copy.className).not.toMatch(/\babsolute\b/)
    expect(pre.contains(copy)).toBe(false)
  })

  it('includes DASH_FORGE_REPO_KEY secret and env for a private destination', async () => {
    const dfrk1 = `dfrk1:EH24rjjpbREJ1y69DZwcGtDeSJq23BugwhWsXVZ6EFQk:0:${'ab'.repeat(32)}`
    await act(async () => {
      root.render(
        <WorkflowStep
          identity="IdentityAAA"
          github={{ ...GITHUB, private: true }}
          mirrorCost={staticMirrorCost(0)}
          repoName="project"
          privateRepo
          repoKeyResult={{ status: 'ok', value: dfrk1, epoch: 0 }}
          storage={S3}
          profile={null}
          secret={null}
          runnerKey={{ keyId: 1, budgetCredits: '1', expiresAt: 1, saved: true }}
          onDone={() => undefined}
        />,
      )
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(host.textContent).toContain('DASH_FORGE_REPO_KEY')
    expect(host.textContent).toContain('Scoped to this repository only')
    expect(yaml()).toContain('DASH_FORGE_REPO_KEY: ${{ secrets.DASH_FORGE_REPO_KEY }}')
    expect(host.textContent).toContain('private mirrors need a release newer than v0.3.2')
    expect(host.textContent).not.toContain('prebuilt binaries')
    expect(host.textContent).toContain('A starting guess: GitHub won’t tell this browser a private repo’s size')
    expect(host.textContent).toContain('cap_exceeded')
  })

  it('leaves releases out of a private mirror on Platform storage, and says why quietly', async () => {
    await act(async () => {
      root.render(
        <WorkflowStep identity="IdentityAAA" github={{ ...GITHUB, private: true }} mirrorCost={staticMirrorCost(0)} repoName="project" privateRepo repoKeyResult={{ status: 'none' }} storage={PLATFORM_STORAGE} profile={null} secret={null} runnerKey={null} onDone={() => undefined} />,
      )
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(yaml()).toContain("sync: 'code'")
    expect(host.textContent).toContain('Releases are left out')
    expect(host.querySelector('[role="alert"]')).toBeNull()
  })

  it('puts the dg export behind a disclosure, with the gh secret and cleanup lines', async () => {
    await act(async () => {
      root.render(
        <WorkflowStep identity="IdentityAAA" github={{ ...GITHUB, private: true }} mirrorCost={staticMirrorCost(0)} repoName="project" privateRepo repoKeyResult={{ status: 'none' }} storage={S3} profile={null} secret={null} runnerKey={null} onDone={() => undefined} />,
      )
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    const details = host.querySelector<HTMLDetailsElement>('details[data-testid="mirror-repokey-dg"]')!
    expect(details).not.toBeNull()
    expect(details.open).toBe(false)
    expect(details.textContent).toContain('dg built from source')
    expect(details.textContent).not.toContain('newer than v0.3.2')
    expect(details.textContent).toContain(`cargo install --locked --git https://github.com/PastaPastaPasta/dash-forge --rev ${COMMIT} dg`)
    expect(details.textContent).toContain('Rust 1.98+ and protoc 25+')
    expect(details.querySelector('a[href*="/docs/building"]')).not.toBeNull()
    expect(details.textContent).toContain('~/.cargo/bin/dg repo keys export IdentityAAA/project --reveal-secrets -o repo.dfrk1')
    expect(host.textContent).toContain('reload this page and unlock it')
    expect(details.textContent).toContain('gh secret set DASH_FORGE_REPO_KEY --repo alice/project < repo.dfrk1')
    expect(details.textContent).toContain('rm repo.dfrk1')
    expect([...host.querySelectorAll('a')].some((a) => a.getAttribute('href')?.includes('#private-repos'))).toBe(true)
  })

  it('shows a key export failure with the collapsed dg fallback', async () => {
    await act(async () => {
      root.render(
        <WorkflowStep identity="IdentityAAA" github={{ ...GITHUB, private: true }} mirrorCost={staticMirrorCost(0)} repoName="project" privateRepo repoKeyResult={{ status: 'error', reason: 'Could not load this repository' }} storage={S3} profile={null} secret={null} runnerKey={null} onDone={() => undefined} />,
      )
    })
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Could not load this repository')
    expect(host.querySelector<HTMLDetailsElement>('details[data-testid="mirror-repokey-dg"]')?.open).toBe(false)
  })

  it('keeps the prebuilt-binaries hint for a public mirror', async () => {
    await render()
    expect(host.textContent).toContain('action@v0.3.2')
    expect(host.textContent).not.toContain('A starting guess')
  })
})
