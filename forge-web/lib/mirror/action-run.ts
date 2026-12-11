/**
 * The mirror workflow's newest run, read anonymously from GitHub's REST API (which allows CORS)
 * so the wizard can show the first copy's progress. A private repository answers 404 to an
 * anonymous caller, the same as a workflow not committed yet: both read as "no run yet".
 */

import { GITHUB_API, type GithubName } from './wizard'

export interface ActionRun {
  readonly id: number
  /** `queued`, `in_progress`, `completed`, … as GitHub names it. */
  readonly status: string
  /** Once completed: `success`, `failure`, `cancelled`, … */
  readonly conclusion: string | null
  readonly htmlUrl: string
  readonly createdAt: number
}

/** GitHub's anonymous allowance is spent: stop asking until it resets. */
export class ActionRunRateLimited extends Error {
  constructor() {
    super('GitHub rate limit reached')
    this.name = 'ActionRunRateLimited'
  }
}

const repoPath = (home: GithubName): string => `${GITHUB_API}/repos/${encodeURIComponent(home.owner)}/${encodeURIComponent(home.name)}`

async function getJson(url: string, fetchImpl: typeof fetch): Promise<Record<string, unknown> | null> {
  const res = await fetchImpl(url, { headers: { Accept: 'application/vnd.github+json' }, credentials: 'omit' })
  if (res.status === 404) return null
  if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') throw new ActionRunRateLimited()
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`)
  return (await res.json()) as Record<string, unknown>
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

function runOf(home: GithubName, run: Record<string, unknown> | undefined): ActionRun | null {
  if (run === undefined || typeof run['id'] !== 'number') return null
  const createdAt = Date.parse(String(run['created_at']))
  if (!Number.isFinite(createdAt)) return null
  return {
    id: run['id'],
    status: str(run['status']) ?? 'queued',
    conclusion: str(run['conclusion']),
    htmlUrl: str(run['html_url']) ?? `https://github.com/${home.owner}/${home.name}/actions/runs/${run['id']}`,
    createdAt,
  }
}

/** The newest run of `forge-mirror.yml` in `home` created at or after `since` (ms), or null. */
export async function latestActionRun(home: GithubName, since: number, fetchImpl: typeof fetch = fetch): Promise<ActionRun | null> {
  const body = await getJson(`${repoPath(home)}/actions/workflows/forge-mirror.yml/runs?per_page=1`, fetchImpl)
  const runs = Array.isArray(body?.['workflow_runs']) ? (body['workflow_runs'] as Record<string, unknown>[]) : []
  const run = runOf(home, runs[0])
  return run !== null && run.createdAt >= since ? run : null
}

/** `run` as GitHub has it now (one request). */
export async function refreshActionRun(home: GithubName, run: ActionRun, fetchImpl: typeof fetch = fetch): Promise<ActionRun> {
  return runOf(home, (await getJson(`${repoPath(home)}/actions/runs/${run.id}`, fetchImpl)) ?? undefined) ?? run
}
