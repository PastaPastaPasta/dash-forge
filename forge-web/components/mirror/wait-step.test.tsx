// @vitest-environment jsdom
/**
 * The first copy's GitHub run, as the wait step shows it: queued, running, ended (with its log),
 * and followed through a re-run until one succeeds. A hidden tab and a spent allowance ask nothing.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ForgeIds } from '@/lib/deployments'
import { EMPTY_PROGRESS } from '@/lib/mirror/progress'
import type { GithubRepo } from '@/lib/mirror/wizard'

vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ unlockScope: null }) }))

const { WaitStep } = await import('./mirror-steps')
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SOURCE: GithubRepo = { owner: 'alice', name: 'project', description: '', defaultBranch: 'main', sizeKib: 1, archived: false, fork: false, htmlUrl: '' }
const HOME = { owner: 'bob', name: 'project-mirror', defaultBranch: 'main' }
const STARTED = Date.parse('2026-12-11T00:00:00Z')

let host: HTMLDivElement
let root: Root
let answer: { status: number; body: unknown; headers?: Record<string, string> }
let asked: string[]

beforeEach(() => {
  vi.useFakeTimers()
  asked = []
  answer = { status: 404, body: {} }
  vi.stubGlobal('fetch', async (url: string) => {
    asked.push(url)
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: answer.headers })
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
})

const run = (over: Record<string, unknown>): void => {
  answer = { status: 200, body: { workflow_runs: [{ id: 9, status: 'queued', conclusion: null, html_url: 'https://github.com/bob/project-mirror/actions/runs/9', created_at: '2026-12-11T00:01:00Z', ...over }] } }
}
async function render(github: GithubRepo = SOURCE): Promise<void> {
  await act(async () => {
    root.render(<WaitStep sdk={null} forge={{} as ForgeIds} identity="Owner111" github={github} home={HOME} repo={{ repoId: 'R1', name: 'project' }} progress={{ ...EMPTY_PROGRESS, startedAt: STARTED }} onBaseline={() => undefined} onMirrored={() => undefined} onRestart={() => undefined} />)
  })
  for (let i = 0; i < 3; i++) await act(async () => Promise.resolve())
}
async function tick(): Promise<void> {
  await act(async () => vi.advanceTimersByTime(75_000))
  for (let i = 0; i < 3; i++) await act(async () => Promise.resolve())
}

describe('WaitStep: the GitHub run', () => {
  it('says there is no run yet, then follows a failed run through its re-run to success', async () => {
    await render()
    expect(asked[0]).toBe('https://api.github.com/repos/bob/project-mirror/actions/workflows/forge-mirror.yml/runs?per_page=1')
    expect(host.textContent).toContain('On GitHub: no run yet.')
    run({ status: 'in_progress' })
    await tick()
    expect(host.textContent).toMatch(/On GitHub: running for \d+ (min|h|days)/)
    run({ status: 'completed', conclusion: 'failure' })
    await tick()
    expect(host.querySelector('[data-testid="mirror-run-failed"]')?.textContent).toContain('The run on GitHub stopped')
    expect(host.textContent).not.toContain('Waiting for the first copy')
    const log = host.querySelector<HTMLAnchorElement>('a[href="https://github.com/bob/project-mirror/actions/runs/9"]')
    expect(log?.textContent?.trim()).toBe('Open the run on GitHub')
    expect(host.querySelector('details')?.open).toBe(true)
    run({ status: 'queued' })
    await tick()
    expect(host.querySelector('[data-testid="mirror-run-failed"]')).toBeNull()
    expect(host.querySelector('details')?.open).toBe(false)
    expect(host.textContent).toContain('On GitHub: queued.')
    run({ status: 'completed', conclusion: 'success' })
    await tick()
    expect(host.textContent).toContain('the run finished')
    const count = asked.length
    await tick()
    expect(asked.length).toBe(count)
    expect(host.querySelector('[data-testid="mirror-runs-link"]')?.getAttribute('href')).toBe('https://github.com/bob/project-mirror/actions/workflows/forge-mirror.yml')
  })

  it('ignores a run from before the page was opened', async () => {
    run({ status: 'completed', conclusion: 'failure', created_at: '2026-12-10T00:00:00Z' })
    await render()
    expect(host.textContent).toContain('On GitHub: no run yet.')
  })

  it('asks nothing from a hidden tab', async () => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    await render()
    await tick()
    expect(asked).toEqual([])
  })

  it('stops, and says to look on GitHub, once GitHub’s anonymous allowance is spent', async () => {
    answer = { status: 403, body: {}, headers: { 'x-ratelimit-remaining': '0' } }
    await render()
    expect(host.textContent).not.toContain('On GitHub:')
    expect(host.textContent).toContain("GitHub isn't telling this browser how the run is going")
    await tick()
    expect(asked).toHaveLength(1)
  })

  it('never asks about the runs of a repository GitHub would not show', async () => {
    await act(async () => {
      root.render(<WaitStep sdk={null} forge={{} as ForgeIds} identity="Owner111" github={SOURCE} home={{ ...HOME, hidden: true }} repo={{ repoId: 'R1', name: 'project' }} progress={{ ...EMPTY_PROGRESS, startedAt: STARTED }} onBaseline={() => undefined} onMirrored={() => undefined} onRestart={() => undefined} />)
    })
    expect(asked).toEqual([])
    expect(host.textContent).not.toContain('On GitHub:')
  })

  it('a mirror seen live before is live at once on a return visit, with its workflow to edit', async () => {
    await act(async () => {
      root.render(<WaitStep sdk={null} forge={{} as ForgeIds} identity="Owner111" github={SOURCE} home={HOME} repo={{ repoId: 'R1', name: 'project' }} progress={{ ...EMPTY_PROGRESS, startedAt: STARTED, mirroredAt: STARTED + 300_000 }} onBaseline={() => undefined} onMirrored={() => undefined} onRestart={() => undefined} />)
    })
    expect(host.querySelector('[data-testid="mirror-waiting"]')).toBeNull()
    expect(host.querySelector('[data-testid="mirror-live"]')?.textContent).toContain('Your mirror is live')
    expect(host.textContent).not.toContain('Set up in')
    expect(host.querySelector('[data-testid="mirror-edit-workflow"]')?.getAttribute('href')).toBe('https://github.com/bob/project-mirror/edit/main/.github/workflows/forge-mirror.yml')
    expect(asked).toEqual([])
  })

  it('never asks about a private source’s runs', async () => {
    await render({ ...SOURCE, private: true })
    expect(asked).toEqual([])
    expect(host.textContent).not.toContain('On GitHub:')
  })
})
