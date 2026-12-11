import { describe, expect, it } from 'vitest'
import { ActionRunRateLimited, latestActionRun, refreshActionRun } from './action-run'

const HOME = { owner: 'bob', name: 'mirrors' }
const json = (status: number, body: unknown, headers: Record<string, string> = {}): typeof fetch =>
  (async () => new Response(JSON.stringify(body), { status, headers })) as typeof fetch
const RUN = { id: 7, status: 'in_progress', conclusion: null, html_url: 'https://github.com/bob/mirrors/actions/runs/7', created_at: '2026-12-11T00:00:10Z' }

describe('latestActionRun', () => {
  it('reads the newest run made since the wizard opened', async () => {
    const run = await latestActionRun(HOME, Date.parse('2026-12-11T00:00:00Z'), json(200, { workflow_runs: [RUN] }))
    expect(run).toEqual({ id: 7, status: 'in_progress', conclusion: null, htmlUrl: RUN.html_url, createdAt: Date.parse(RUN.created_at) })
  })

  it('ignores an older run, and reads a missing workflow (or a private repository) as none yet', async () => {
    expect(await latestActionRun(HOME, Date.parse('2026-12-11T01:00:00Z'), json(200, { workflow_runs: [RUN] }))).toBeNull()
    expect(await latestActionRun(HOME, 0, json(404, { message: 'Not Found' }))).toBeNull()
    expect(await latestActionRun(HOME, 0, json(200, { workflow_runs: [] }))).toBeNull()
  })

  it('stops on a spent anonymous allowance', async () => {
    await expect(latestActionRun(HOME, 0, json(403, {}, { 'x-ratelimit-remaining': '0' }))).rejects.toBeInstanceOf(ActionRunRateLimited)
  })
})

describe('refreshActionRun', () => {
  it('brings the run up to date, and keeps it when GitHub no longer shows it', async () => {
    const before = (await latestActionRun(HOME, 0, json(200, { workflow_runs: [RUN] })))!
    expect(await refreshActionRun(HOME, before, json(200, { ...RUN, status: 'completed', conclusion: 'failure' }))).toMatchObject({ status: 'completed', conclusion: 'failure' })
    expect(await refreshActionRun(HOME, before, json(404, {}))).toBe(before)
  })
})
