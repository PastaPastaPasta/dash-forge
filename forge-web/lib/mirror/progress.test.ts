/**
 * The `/mirror` wizard's progress: what a changed answer invalidates, what a signed-in identity
 * resumes, and the ref fingerprint the wait step compares.
 */

import { describe, expect, it } from 'vitest'

import { idbPut } from '../idb'
import type { ResolvedRef } from '../repo/refs'
import { EMPTY_PROGRESS, loadMirrorProgress, saveMirrorProgress, clearMirrorProgress, refsFingerprint, resumed, withAnswer, type MirrorProgress } from './progress'
import type { GithubRepo } from './wizard'

const gh = (name: string): GithubRepo => ({ owner: 'alice', name, description: '', defaultBranch: 'main', sizeKib: 1, archived: false, fork: false, htmlUrl: '' })
const DONE: MirrorProgress = {
  way: 'action',
  actionLater: false,
  github: gh('project'),
  rightsAcknowledged: true,
  runner: null,
  repo: { repoId: 'R1', name: 'project' },
  storage: 'r2-main',
  runnerKey: { keyId: 6, budgetCredits: '1', expiresAt: 1, saved: true },
  refsBefore: '',
  workflowAdded: true,
  startedAt: 100,
  mirroredAt: 200,
}
/** Its value is in the old repository's secrets only. */
const UNSAVED = { ...DONE.runnerKey!, saved: false }
const DOWNSTREAM = { refsBefore: null, workflowAdded: false, mirroredAt: null }

describe('withAnswer', () => {
  it('keeps everything when an answer is given again unchanged', () => {
    expect(withAnswer(DONE, { github: gh('project') })).toEqual(DONE)
    expect(withAnswer(DONE, { storage: 'r2-main', repo: { repoId: 'R1', name: 'project' } })).toEqual(DONE)
  })

  it('clears the Forge repository, workflow and wait for another GitHub repository', () => {
    expect(withAnswer(DONE, { github: gh('other') })).toEqual({ ...DONE, github: gh('other'), rightsAcknowledged: false, actionLater: null, repo: null, ...DOWNSTREAM, runnerKey: UNSAVED })
  })

  it('asks for the rights acknowledgement again for another GitHub repository, unless the answer comes with it', () => {
    expect(withAnswer(DONE, { github: gh('other') }).rightsAcknowledged).toBe(false)
    expect(withAnswer(DONE, { github: gh('other'), rightsAcknowledged: true }).rightsAcknowledged).toBe(true)
    expect(withAnswer(DONE, { github: gh('project') }).rightsAcknowledged).toBe(true)
  })

  it('clears the workflow and the wait when the repository, storage or runner key changes', () => {
    expect(withAnswer(DONE, { repo: { repoId: 'R2', name: 'p2' } })).toEqual({ ...DONE, repo: { repoId: 'R2', name: 'p2' }, ...DOWNSTREAM })
    expect(withAnswer(DONE, { storage: 'platform' })).toEqual({ ...DONE, storage: 'platform', ...DOWNSTREAM })
    const key = { keyId: 7, budgetCredits: '1', expiresAt: 1, saved: true }
    expect(withAnswer(DONE, { runnerKey: key })).toEqual({ ...DONE, runnerKey: key, ...DOWNSTREAM })
  })

  it('clears the workflow and the wait when the Action moves to another repository, and drops it for another source', () => {
    const runner = { owner: 'alice', name: 'runner', defaultBranch: 'main' }
    // The key was saved in the old repository's secrets: the key step asks again.
    expect(withAnswer(DONE, { runner })).toEqual({ ...DONE, runner, ...DOWNSTREAM, runnerKey: { ...DONE.runnerKey!, saved: false } })
    expect(withAnswer({ ...DONE, runnerKey: null }, { runner }).runnerKey).toBeNull()
    const moved = { ...DONE, runner }
    // An older page's Later belonged to the old source.
    expect(withAnswer({ ...DONE, actionLater: true }, { github: gh('other') }).actionLater).toBeNull()
    expect(withAnswer(moved, { runner: { ...runner } })).toEqual(moved)
    expect(withAnswer(moved, { github: gh('other') }).runner).toBeNull()
    expect(withAnswer(moved, { github: gh('project') }).runner).toEqual(runner)
  })

  it('keeps a baseline the patch states itself (a repository just created has no refs)', () => {
    expect(withAnswer(DONE, { repo: { repoId: 'R2', name: 'p2' }, refsBefore: '' })).toEqual({ ...DONE, repo: { repoId: 'R2', name: 'p2' }, ...DOWNSTREAM, refsBefore: '' })
  })

  it('does not clear anything for the later answers themselves', () => {
    const p = { ...DONE, workflowAdded: false, mirroredAt: null }
    expect(withAnswer(p, { workflowAdded: true })).toEqual({ ...p, workflowAdded: true })
    expect(withAnswer(DONE, { runnerKey: { ...DONE.runnerKey!, saved: true } })).toEqual(DONE)
  })
})

describe('resumed', () => {
  it("starts over for an identity with nothing saved, never carrying another identity's answers", () => {
    expect(resumed(DONE, null, 999)).toEqual({ ...EMPTY_PROGRESS, way: 'action', github: gh('project'), rightsAcknowledged: true, startedAt: 100 })
    expect(resumed(EMPTY_PROGRESS, null, 999)).toEqual({ ...EMPTY_PROGRESS, startedAt: 999 })
  })

  it('resumes the saved record, and a repository checked before signing in wins over it', () => {
    expect(resumed(EMPTY_PROGRESS, DONE, 999)).toBe(DONE)
    expect(resumed({ ...EMPTY_PROGRESS, github: gh('project') }, DONE, 999)).toEqual(DONE)
    expect(resumed({ ...EMPTY_PROGRESS, github: gh('other') }, DONE, 999)).toEqual({ ...DONE, github: gh('other'), rightsAcknowledged: false, actionLater: null, repo: null, ...DOWNSTREAM, runnerKey: UNSAVED })
  })

  it('carries the acknowledgement of a repository checked before signing in, and asks again for another', () => {
    const acked = { ...EMPTY_PROGRESS, github: gh('other'), rightsAcknowledged: true }
    expect(resumed(acked, DONE, 999)).toEqual({ ...DONE, github: gh('other'), rightsAcknowledged: true, actionLater: null, repo: null, ...DOWNSTREAM, runnerKey: UNSAVED })
    expect(resumed({ ...EMPTY_PROGRESS, github: gh('project') }, { ...DONE, rightsAcknowledged: false }, 999).rightsAcknowledged).toBe(false)
  })
})

describe('refsFingerprint', () => {
  const ref = (refName: string, oid: string): ResolvedRef => ({ refName, refNameHash: '', state: { state: 'resolved', oid, author: 'a', createdAt: 0 } }) as ResolvedRef
  it('leaves out refs that are not resolved', () => {
    const unborn = { refName: 'refs/heads/x', refNameHash: '', state: { state: 'unborn' } } as ResolvedRef
    expect(refsFingerprint([unborn, ref('refs/heads/main', 'aa')])).toBe(refsFingerprint([ref('refs/heads/main', 'aa')]))
  })

  it('is the same whatever the order, and changes with any tip', () => {
    const a = refsFingerprint([ref('refs/heads/main', 'aa'), ref('refs/tags/v1', 'bb')])
    expect(refsFingerprint([ref('refs/tags/v1', 'bb'), ref('refs/heads/main', 'aa')])).toBe(a)
    expect(refsFingerprint([ref('refs/heads/main', 'ac'), ref('refs/tags/v1', 'bb')])).not.toBe(a)
    expect(refsFingerprint([])).toBe('')
  })
})

describe('path answers and resume', () => {
  it('changes paths and Action timing without clearing any existing answers', () => {
    expect(withAnswer(DONE, { way: 'cli' })).toEqual({ ...DONE, way: 'cli' })
    expect(withAnswer(DONE, { actionLater: true })).toEqual({ ...DONE, actionLater: true })
  })

  it('keeps the way chosen before sign-in ahead of a saved way', () => {
    expect(resumed({ ...EMPTY_PROGRESS, way: 'cli' }, DONE, 999)).toEqual({ ...DONE, way: 'cli' })
    expect(resumed({ ...EMPTY_PROGRESS, way: 'cli' }, null, 999)).toEqual({ ...EMPTY_PROGRESS, way: 'cli', startedAt: 999 })
  })

  it('migrates old acknowledged progress and keeps a running Action at its current step', async () => {
    const { way: _way, actionLater: _later, ...old } = DONE
    await idbPut('journal', 'mirror-wizard:test:old', old)
    expect(await loadMirrorProgress('test', 'old')).toEqual(DONE)
    await idbPut('journal', 'mirror-wizard:test:old', { ...old, storage: null, runnerKey: null, workflowAdded: false })
    expect(await loadMirrorProgress('test', 'old')).toMatchObject({ way: 'action', actionLater: null })
    await idbPut('journal', 'mirror-wizard:test:old', { ...old, rightsAcknowledged: false })
    expect(await loadMirrorProgress('test', 'old')).toMatchObject({ way: null, actionLater: null })
  })

  it('reads a record saved before the Action could run elsewhere as running in the source', async () => {
    const { runner: _runner, ...old } = DONE
    await idbPut('journal', 'mirror-wizard:test:norunner', old)
    expect(await loadMirrorProgress('test', 'norunner')).toEqual(DONE)
  })

  it('round-trips new progress without migrating explicit null answers, and clears it', async () => {
    const p = { ...DONE, way: null, actionLater: null }
    await saveMirrorProgress('test', 'new', p)
    expect(await loadMirrorProgress('test', 'new')).toEqual(p)
    await clearMirrorProgress('test', 'new')
    expect(await loadMirrorProgress('test', 'new')).toBeNull()
  })
})
