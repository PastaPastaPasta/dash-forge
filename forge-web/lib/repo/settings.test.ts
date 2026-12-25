/**
 * Repo settings rules (D-503): what a config change writes, what it refuses before signing, and
 * which policy is in force. Parity: forge-core `repo.rs` `ConfigChange` / `check_patterns` /
 * `RepoEdit` (the same limits and cases in `repo::tests::settings`).
 */

import { CONTRACT_FIRST_CREDITS } from '../sdk/cost'
import { describe, expect, it, vi } from 'vitest'

// The topic-document writes, observed (every other SDK export is the real one).
const sdkWrites = vi.hoisted(() => ({ create: vi.fn(), del: vi.fn() }))
// sakura's contracts: `vis` declared where it was (`mainnet-fields.ts` drops it only where it is not)
vi.mock('./contract-shape', async (orig) => ({ ...(await orig<typeof import('./contract-shape')>()), contractHasProperty: async () => true }))
vi.mock('../sdk', async (orig) => ({
  ...(await orig<typeof import('../sdk')>()),
  createDocumentIdempotent: (...a: unknown[]) => sdkWrites.create(...a),
  deleteDocumentIdempotent: (...a: unknown[]) => sdkWrites.del(...a),
}))

import type { RepoConfig } from './config'
import type { RepoRef } from './contract'
import { onRepoContentWritten } from './push'
import {
  CONFIG_LAG_MS,
  DEFAULT_CONFIG,
  suggestionConfig,
  applyConfigChange,
  changeHolds,
  branchProblem,
  configData,
  descriptionProblem,
  fullPattern,
  newestPolicy,
  parseTopics,
  matchList,
  mayOverlap,
  patternLabel,
  patternMatches,
  patternSubject,
  previewRepoEdit,
  patternsProblem,
  repoEditChanges,
  sameConfig,
  shortBranch,
  staleProblem,
  syncTopicDocs,
  topicChanges,
  topicsProblem,
  previewConfig,
  updateConfig,
} from './settings'

const NOW: RepoConfig = {
  defaultBranch: 'main',
  protectedPatterns: ['refs/heads/main'],
  archived: false,
  backendUris: ['https://b.example/'],
  backendMode: 2,
}

describe('config changes', () => {
  it('carry every unset field over', () => {
    const next = applyConfigChange(NOW, { defaultBranch: 'refs/heads/trunk' })
    expect(next.defaultBranch).toBe('trunk')
    expect(next.protectedPatterns).toEqual(NOW.protectedPatterns)
    expect([next.backendMode, next.backendUris]).toEqual([2, NOW.backendUris])
    expect(applyConfigChange(NOW, { archived: true })).toMatchObject({ archived: true, defaultBranch: 'main' })
  })

  it('that change nothing are recognised (nothing is signed)', () => {
    expect(sameConfig(NOW, applyConfigChange(NOW, {}))).toBe(true)
    expect(sameConfig(NOW, applyConfigChange(NOW, { defaultBranch: 'main' }))).toBe(true)
    expect(sameConfig(NOW, applyConfigChange(NOW, { removePattern: 'refs/heads/main' }))).toBe(false)
  })

  it('write the config shape forge-core writes (no empty pattern list, backend kept)', () => {
    expect(configData(applyConfigChange(NOW, { removePattern: 'refs/heads/main' }))).toEqual({
      defaultBranch: 'main',
      backend: { mode: 2, uris: ['https://b.example/'] },
      archived: false,
    })
    expect(configData(NOW)['protectedPatterns']).toEqual(['refs/heads/main'])
    expect(configData(DEFAULT_CONFIG)).toEqual({ defaultBranch: 'main', backend: { mode: 0 }, archived: false })
    // a move is carried by every later config write
    const moved = { ...NOW, movedTo: '4EfA9Jrvv3nnCFdSf7fad59851iiTRZ6Wcu6YVJ4iSeF' }
    expect(configData(applyConfigChange(moved, { archived: true }))['movedTo']).toBeInstanceOf(Uint8Array)
    expect(sameConfig(moved, NOW)).toBe(false)
  })

  it('price a sealed config by its enc, a rotated epoch\'s chain link included', () => {
    const plain = previewConfig(NOW).credits
    const sealed0 = previewConfig(NOW, {}, 0).credits
    const sealed1 = previewConfig(NOW, {}, 1).credits
    expect(sealed0).toBeGreaterThan(plain)
    expect(sealed1).toBeGreaterThan(sealed0)
  })

  it('apply to the config read at write time, keeping what changed elsewhere since the page loaded (H1)', async () => {
    // The page loaded NOW; meanwhile another maintainer protected release/* and changed storage.
    const fresh: RepoConfig = { ...NOW, protectedPatterns: ['refs/heads/main', 'refs/heads/release/*'], backendMode: 4 }
    let written: Record<string, unknown> | null = null
    const write = vi.fn(async (_s: unknown, _a: unknown, p: { data: Record<string, unknown> }) => {
      written = p.data
      return { documentId: 'x' }
    })
    await updateConfig({} as never, {} as never, { visibility: 'public', repoId: '11111111111111111111111111111111', forge: { core: 'c' } } as never, NOW, { archived: true }, undefined, async () => fresh, write as never)
    expect(written).toMatchObject({ archived: true, protectedPatterns: ['refs/heads/main', 'refs/heads/release/*'], backend: { mode: 4 } })
  })

  it('a config write, landed or not, tells the repo\'s caches it wrote (the chrome store reads again)', async () => {
    const told: string[] = []
    const off = onRepoContentWritten((r) => told.push(r.repoId))
    const repo = { visibility: 'public', repoId: '11111111111111111111111111111111', forge: { core: 'c' } } as never
    await updateConfig({} as never, {} as never, repo, NOW, { archived: true }, undefined, async () => NOW, (async () => ({ documentId: 'x' })) as never)
    await expect(
      updateConfig({} as never, {} as never, repo, NOW, { archived: true }, undefined, async () => NOW, (async () => {
        throw new Error('unconfirmed')
      }) as never),
    ).rejects.toThrow('unconfirmed')
    off()
    expect(told).toEqual(['11111111111111111111111111111111', '11111111111111111111111111111111'])
  })

  it('refuse when the field being edited changed since the page loaded (H1)', async () => {
    const fresh: RepoConfig = { ...NOW, protectedPatterns: ['refs/heads/main', 'refs/heads/release/*'] }
    const write = vi.fn()
    await expect(
      updateConfig({} as never, {} as never, { visibility: 'public' } as never, NOW, { removePattern: 'refs/heads/main' }, undefined, async () => fresh, write as never),
    ).rejects.toThrow(/changed since you opened this page/)
    expect(write).not.toHaveBeenCalled()
    expect(staleProblem(NOW, { ...NOW, defaultBranch: 'trunk' }, { defaultBranch: 'dev' })).not.toBeNull()
    expect(staleProblem(NOW, { ...NOW, defaultBranch: 'trunk' }, { archived: true })).toBeNull()
  })

  it('confirm a landed change by its edited field only, whatever else changed elsewhere', () => {
    const elsewhere: RepoConfig = { ...NOW, archived: true, backendMode: 4, protectedPatterns: ['refs/heads/main', 'refs/heads/x'] }
    expect(changeHolds(elsewhere, { defaultBranch: 'refs/heads/main' })).toBe(true)
    expect(changeHolds(elsewhere, { addPatterns: ['refs/heads/x'] })).toBe(true)
    expect(changeHolds(elsewhere, { removePattern: 'refs/heads/main' })).toBe(false)
    expect(changeHolds(elsewhere, { archived: false })).toBe(false)
    expect(sameConfig(elsewhere, applyConfigChange(NOW, { addPatterns: ['refs/heads/x'] }))).toBe(false)
  })

  it('add and remove one pattern as a delta', () => {
    expect(applyConfigChange(NOW, { addPatterns: ['refs/heads/dev'] }).protectedPatterns).toEqual(['refs/heads/main', 'refs/heads/dev'])
    expect(applyConfigChange(NOW, { addPatterns: ['refs/heads/main'] }).protectedPatterns).toEqual(['refs/heads/main'])
    expect(applyConfigChange(NOW, { removePattern: 'refs/heads/main' }).protectedPatterns).toEqual([])
  })

  it('add several patterns in one config', () => {
    expect(applyConfigChange(NOW, { addPatterns: ['refs/heads/main', 'refs/tags/**'] }).protectedPatterns).toEqual(['refs/heads/main', 'refs/tags/**'])
    expect(changeHolds({ ...NOW, protectedPatterns: ['refs/heads/main'] }, { addPatterns: ['refs/heads/main', 'refs/tags/**'] })).toBe(false)
  })

  it('return null without signing when nothing changes', async () => {
    const repo = { visibility: 'public' } as RepoRef
    await expect(updateConfig({} as never, {} as never, repo, NOW, { defaultBranch: 'main' }, undefined, async () => NOW)).resolves.toBeNull()
  })
})

describe('branch names and patterns', () => {
  it('normalise branches and patterns to what consensus routing matches', () => {
    expect(shortBranch('refs/heads/main')).toBe('main')
    expect(shortBranch('release/1.x')).toBe('release/1.x')
    expect(fullPattern('main')).toBe('refs/heads/main')
    expect(fullPattern(' release/* ')).toBe('refs/heads/release/*')
    expect(fullPattern('refs/tags/v*')).toBe('refs/tags/v*')
  })

  it('refuse what the schema refuses', () => {
    expect(branchProblem('main')).toBeNull()
    expect(branchProblem('refs/heads/release/1.x')).toBeNull()
    expect(branchProblem('')).not.toBeNull()
    expect(branchProblem('a b')).not.toBeNull()
    expect(branchProblem('x'.repeat(250))).not.toBeNull()
    expect(branchProblem('x'.repeat(244))).toBeNull()
    // RC1 `$defs.branch`: git's grammar, no leading `-`, not `@` alone; and a branch a push can create.
    for (const bad of ['-main', '.main', 'main/', 'a..b', 'a@{1}', 'x.', 'a~1', 'a:b', 'x.lock', '@']) expect(branchProblem(bad)).not.toBeNull()
    for (const ok of ['release/1.x', 'a@b', '@x', 'ünï', 'v1./x']) expect(branchProblem(ok)).toBeNull()
    expect(patternsProblem(['refs/heads/main', 'refs/heads/release/*'])).toBeNull()
    expect(patternsProblem([])).toBeNull()
    expect(patternsProblem(['refs/heads/a', 'refs/heads/a'])).toMatch(/already/)
    expect(patternsProblem([''])).not.toBeNull()
    expect(patternsProblem(['refs/heads/a b'])).not.toBeNull()
    expect(patternsProblem(['x'.repeat(101)])).not.toBeNull()
    expect(patternsProblem(['x'.repeat(100)])).toBeNull()
    expect(patternsProblem(['1', '2', '3', '4', '5', '6', '7', '8', '9'])).toMatch(/at most 8/)
  })

  it('preview the branches a pattern protects with the FORGE_RULES wildmatch', () => {
    const branches = ['main', 'release/1.x', 'release/2.x/rc', 'feature'].map((b) => `refs/heads/${b}`)
    expect(patternMatches('refs/heads/main', branches)).toEqual(['main'])
    // `*` stays within one segment; `**` crosses them.
    expect(patternMatches('refs/heads/release/*', branches)).toEqual(['release/1.x'])
    expect(patternMatches('refs/heads/release/**', branches)).toEqual(['release/1.x', 'release/2.x/rc'])
    expect(patternMatches('refs/heads/*', branches)).toEqual(['main', 'feature'])
    // Tags too: `refs/tags/**` matches every tag and no branch.
    const refs = [...branches, 'refs/tags/v1.0', 'refs/tags/tools/v2']
    expect(patternMatches('refs/tags/**', refs)).toEqual(['v1.0', 'tools/v2'])
    expect(matchList(['a', 'b', 'c', 'd', 'e'])).toBe('a, b, c and 2 more')
    expect(matchList(['a', 'b'])).toBe('a, b')
  })
})

describe('repo document edits', () => {
  it('check topics and the description against the schema', () => {
    expect(topicsProblem(['rust', 'dash-platform', 'v2'])).toBeNull()
    expect(topicsProblem(['Rust'])).not.toBeNull()
    expect(topicsProblem(['-x'])).not.toBeNull()
    expect(topicsProblem(['a_b'])).not.toBeNull()
    expect(topicsProblem(['a', 'a'])).toMatch(/twice/)
    expect(topicsProblem(['a'.repeat(31)])).not.toBeNull()
    expect(topicsProblem(['a'.repeat(30)])).toBeNull()
    // RC1 R-20: words joined by single dashes, at most 20.
    expect(topicsProblem(['web-dev', 'a1-b2', 'c'])).toBeNull()
    expect(topicsProblem(['rust-'])).not.toBeNull()
    expect(topicsProblem(['a--b'])).not.toBeNull()
    expect(topicsProblem(Array.from({ length: 20 }, (_, i) => `t${i}`))).toBeNull()
    expect(topicsProblem(Array.from({ length: 21 }, (_, i) => `t${i}`))).toMatch(/at most 20/)
    expect(parseTopics('a, b,c')).toEqual(['a', 'b', 'c'])
    expect(parseTopics(' , ')).toEqual([])
    expect(descriptionProblem('x'.repeat(500))).toBeNull()
    expect(descriptionProblem('x'.repeat(501))).not.toBeNull()
    expect(descriptionProblem('é'.repeat(500))).toBeNull()
    expect(descriptionProblem('€'.repeat(400))).not.toBeNull()
  })

  it('clear a field by removing the property', () => {
    expect(repoEditChanges({ description: '', topics: [] })).toEqual({ description: undefined, topics: undefined })
    expect(repoEditChanges({ description: 'hi' })).toEqual({ description: 'hi' })
    expect(repoEditChanges({})).toEqual({})
  })

  it('prices the topic documents a topics edit adds and removes (C-1 `topic`)', () => {
    expect(topicChanges(['rust', 'cli'], ['rust', 'git'])).toEqual({ added: ['git'], removed: ['cli'] })
    // Same replace, plus one topic document created: costs more than the replace alone.
    const replace = previewRepoEdit({ topics: ['rust'] }, ['rust']).credits
    expect(previewRepoEdit({ topics: ['rust', 'git'] }, ['rust']).credits).toBeGreaterThan(replace)
    // A removal refunds part of the replace.
    expect(previewRepoEdit({ topics: [] }, ['rust']).credits).toBeLessThan(replace)
    // Priced against the topic documents held, not the list: a pre-C-1 repo holds none, so all
    // three are created; unknown (null) prices that worst case too, each as possibly the repo's
    // first topic (QW3-037: only the first builds the repo's topic subtree).
    const three = previewRepoEdit({ topics: ['rust', 'cli', 'git'] }, []).credits
    expect(three).toBeGreaterThan(previewRepoEdit({ topics: ['rust', 'cli', 'git'] }, ['rust', 'cli']).credits)
    expect(previewRepoEdit({ topics: ['rust', 'cli', 'git'] }, null).credits).toBeGreaterThan(three)
    expect(three).toBeGreaterThan(previewRepoEdit({ topics: ['rust', 'cli', 'git'] }, ['x']).credits)
    expect(previewRepoEdit({}, ['rust']).credits).toBe(0)
    // A private repo has no topic documents (RC1 `topic.vis` is public-only): the replace alone.
    expect(previewRepoEdit({ topics: ['rust', 'git'] }, [], 'private').credits).toBe(previewRepoEdit({ topics: ['rust', 'git'] }, ['rust', 'git']).credits)
  })

  it("on a four-contract set (D44) prices forge-meta's contract nonce once, only before the repo holds a topic", () => {
    const four = { meta: 'META' }
    const nonce = CONTRACT_FIRST_CREDITS
    // One nonce (with the preview's margin), not one per topic.
    const extra = previewRepoEdit({ topics: ['rust', 'git'] }, [], 'public', four).credits - previewRepoEdit({ topics: ['rust', 'git'] }, []).credits
    expect(extra).toBeGreaterThanOrEqual(nonce)
    expect(extra).toBeLessThan(2 * nonce)
    expect(previewRepoEdit({ topics: ['rust', 'git'] }, ['rust'], 'public', four).credits).toBe(previewRepoEdit({ topics: ['rust', 'git'] }, ['rust']).credits)
  })
})

describe('topic documents (RC1 R-20)', () => {
  const REPO_ID = '11111111111111111111111111111111'
  const repoOf = (visibility: 'public' | 'private'): RepoRef =>
    ({ visibility, repoId: REPO_ID, ownerId: 'o', name: 'r', forge: { core: 'CORE', collab: 'COLLAB', community: 'COMM', group: 'G' } }) as RepoRef

  /** An SDK holding `held` topic documents. */
  function topicSdk(held: readonly string[]) {
    const docs = held.map((name, i) => ({ $id: `t${i}`, name }))
    return { documents: { query: vi.fn(async () => new Map(docs.map((d) => [d.$id, d]))) } }
  }

  it('delete before they create, so a swap on a full repo stays within the 20 cap, and carry vis public', async () => {
    const calls: string[] = []
    const created: Record<string, unknown>[] = []
    sdkWrites.create.mockImplementation(async (_s: unknown, _a: unknown, p: { data: Record<string, unknown> }) => {
      calls.push(`create:${String(p.data['name'])}`)
      created.push(p.data)
      return { documentId: 'n', confirmed: true }
    })
    sdkWrites.del.mockImplementation(async (_s: unknown, _a: unknown, p: { documentId: string }) => {
      calls.push(`delete:${p.documentId}`)
      return { documentId: p.documentId, confirmed: true }
    })
    await syncTopicDocs(topicSdk(['old', 'keep']) as never, {} as never, repoOf('public'), ['keep', 'new'])
    expect(calls).toEqual(['delete:t0', 'create:new'])
    expect(created[0]).toMatchObject({ name: 'new', vis: 'public' })
    // `repoId` as the identifier's 32 bytes, like every other write.
    expect(created[0]?.['repoId']).toBeInstanceOf(Uint8Array)
    expect((created[0]?.['repoId'] as Uint8Array).length).toBe(32)
  })

  it('are never written for a private repo (its repo.topics stay)', async () => {
    sdkWrites.create.mockReset()
    const sdk = topicSdk(['x'])
    await syncTopicDocs(sdk as never, {} as never, repoOf('private'), ['a', 'b'])
    expect(sdk.documents.query).not.toHaveBeenCalled()
    expect(sdkWrites.create).not.toHaveBeenCalled()
  })

  it('a config write carries the repo\'s vis stamp', async () => {
    let written: Record<string, unknown> | null = null
    const write = vi.fn(async (_s: unknown, _a: unknown, p: { data: Record<string, unknown> }) => {
      written = p.data
      return { documentId: 'x' }
    })
    await updateConfig({} as never, {} as never, repoOf('public'), NOW, { archived: true }, undefined, async () => NOW, write as never)
    expect(written).toMatchObject({ vis: 'public', archived: true })
  })
})

describe('the policy in force', () => {
  it('is the newest by ($createdAt, $id)', () => {
    const p = (requiredApprovals: number) => ({ requiredApprovals })
    expect(newestPolicy([])).toBeNull()
    expect(
      newestPolicy([
        { createdAt: 2, id: 'a', policy: p(2) },
        { createdAt: 1, id: 'z', policy: p(1) },
      ]),
    ).toEqual(p(2))
    // A tie on $createdAt goes to the greater id.
    expect(
      newestPolicy([
        { createdAt: 5, id: 'b', policy: p(1) },
        { createdAt: 5, id: 'c', policy: p(3) },
      ]),
    ).toEqual(p(3))
  })
})

describe('the config the protection suggestion judges', () => {
  const AT = 1_000_000_000
  const base = {
    config: { ...DEFAULT_CONFIG, protectedPatterns: ['refs/tags/**'] },
    sealed: false,
    unlocked: false,
    repoDefaultBranch: 'trunk',
    repoCreatedAt: AT - 60_000,
    now: AT,
  }
  it('is the repo\'s config when one is readable', () => {
    expect(suggestionConfig(base)).toEqual(base.config)
  })
  it('is unknown on a private repo this viewer hasn\'t unlocked, and known once unlocked', () => {
    expect(suggestionConfig({ ...base, sealed: true })).toBeNull()
    expect(suggestionConfig({ ...base, sealed: true, unlocked: true })).toEqual(base.config)
  })
  it('is unknown for a new repo with no config yet, and protects nothing on an old one, on its own default branch', () => {
    const old = { ...base, config: null, repoCreatedAt: AT - CONFIG_LAG_MS - 1 }
    expect(suggestionConfig({ ...base, config: null })).toBeNull()
    expect(suggestionConfig(old)).toEqual({ ...DEFAULT_CONFIG, defaultBranch: 'trunk' })
    // A private repo's config is sealed: with none, only finishing its create can write one.
    expect(suggestionConfig({ ...old, sealed: true, unlocked: true })).toBeNull()
  })
})

describe('patternLabel', () => {
  it('names patterns as people do, and keeps an unusual one whole', () => {
    expect(patternLabel('refs/heads/main')).toEqual({ name: 'main', kind: 'branch', exact: true })
    expect(patternLabel('refs/heads/release/*')).toEqual({ name: 'release/*', kind: 'branch', exact: false })
    expect(patternLabel('refs/tags/v1')).toEqual({ name: 'v1', kind: 'tag', exact: true })
    expect(patternLabel('refs/tags/**').name).toBe('All tags')
    expect(patternLabel('refs/heads/**').name).toBe('All branches')
    expect(patternLabel('refs/**')).toEqual({ name: 'refs/**', kind: 'raw', exact: false })
    expect(patternLabel('refs/heads/')).toEqual({ name: 'refs/heads/', kind: 'raw', exact: true })
  })
  it('says the kind in a sentence, so a branch and a tag of one name read apart', () => {
    expect(['refs/heads/v1', 'refs/tags/v1', 'refs/heads/release/*', 'refs/tags/v*', 'refs/tags/**', 'refs/**'].map(patternSubject)).toEqual([
      'branch v1',
      'tag v1',
      'branches release/*',
      'tags v*',
      'all tags',
      'refs/**',
    ])
  })
  it('knows when another rule may cover the same refs', () => {
    expect(mayOverlap('refs/heads/main', ['refs/heads/main', 'refs/heads/dev', 'refs/tags/**'])).toBe(false)
    expect(mayOverlap('refs/heads/main', ['refs/heads/main', 'refs/heads/**'])).toBe(true)
    expect(mayOverlap('refs/heads/main', ['refs/heads/main', 'refs/**'])).toBe(true)
    expect(mayOverlap('refs/heads/release/*', ['refs/heads/release/*', 'refs/heads/main'])).toBe(true)
    expect(mayOverlap('refs/heads/release/*', ['refs/heads/release/*', 'refs/tags/**'])).toBe(false)
  })
})
