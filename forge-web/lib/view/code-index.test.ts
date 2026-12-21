import 'fake-indexeddb/auto'

import { describe, expect, it } from 'vitest'

import { ObjectTooLargeError } from '../browse'
import type { RepoRef } from '../repo/contract'
import { Store } from './diff-fixtures'
import { buildCodeIndex, codeSearchTarget, LARGE_FILES, MAX_FILE_BYTES, planAllowed, planAutoBuilds, planCodeIndex, readSpans, SPAN_MAX_BYTES, type CodeIndexPort, type CodeSearchTarget, type PlanFile } from './code-index'
import { CodeIndexHost, type CodeIndexRequest, type OpenResult } from './code-index-host'
import { IdbCodeIndexStore, MemoryCodeIndexStore, type CodeIndexRecord } from './code-index-store'
import type { SearchResult } from './code-match'
import type { PackSpan } from '../browse'
import { gitOidHex } from '../browse/pack'
import type { ObjectReader } from './tree-nav'

let dbs = 0
/** A host over a fresh IndexedDB (fake) and memory store, and a port that counts its requests. */
function setup(budget?: number) {
  const persistent = new IdbCodeIndexStore(`code-search-test-${dbs++}`, budget)
  const host = new CodeIndexHost({ persistent, memory: new MemoryCodeIndexStore() })
  const ops: string[] = []
  const port: CodeIndexPort = { request: <T,>(req: CodeIndexRequest) => (ops.push(req.op), host.handle(req) as Promise<T>) }
  return { host, port, ops, persistent }
}

let repos = 0
const repo = (visibility: 'public' | 'private' = 'public'): RepoRef => ({ repoId: `repo-${repos++}`, ownerId: 'owner', name: 'r', visibility }) as unknown as RepoRef

/** The store's reader, refusing a blob over `maxBytes` as the browse reader does. */
function capped(s: Store): ObjectReader & { reads: string[] } {
  const inner = s.reader()
  const reads: string[] = []
  return {
    reads,
    readObject: async (oid, options) => {
      reads.push(oid)
      const obj = await inner.readObject(oid)
      if (options?.maxBytes !== undefined && obj.bytes.length > options.maxBytes) throw new ObjectTooLargeError(obj.bytes.length, options.maxBytes)
      return obj
    },
  }
}

const search = (port: CodeIndexPort, target: CodeSearchTarget, query: string) => port.request<SearchResult>({ op: 'search', scope: target.scope, tip: target.tip, query, offset: 0, limit: 20 })

describe('code search index', () => {
  it('builds from the reader, searches with no read, and reopens from IndexedDB', async () => {
    const { port, ops, persistent } = setup()
    const s = new Store()
    const tip = s.commit(
      s.files({
        'README.md': '# Demo\nsearch me\n',
        'src/main.rs': 'fn main() {\n    println!("hello");\n}\n',
        'logo.png': 'not read',
      }),
    )
    const reader = capped(s)
    const r = repo()
    const target = codeSearchTarget(r, tip, 'main', true)
    const plan = await planCodeIndex(reader, r, target, { oid: tip, type: 'commit' }, { indexPort: port })
    expect(plan.files.map((f) => f.path)).toEqual(['README.md', 'src/main.rs'])
    expect(plan.skipped).toEqual({ binary: 1, large: 0, symlink: 0 })
    expect(plan.toRead).toHaveLength(2)
    expect(planAutoBuilds(plan)).toBe(true)
    const progress: number[] = []
    const summary = await buildCodeIndex(reader, plan, { indexPort: port, onProgress: (p) => progress.push(p.files) })
    expect(summary.files).toBe(2)
    expect(progress.at(-1)).toBe(2)

    const reads = reader.reads.length
    const hit = await search(port, target, 'println')
    expect(hit.files.map((f) => f.path)).toEqual(['src/main.rs'])
    expect(hit.files[0]?.lines.find((l) => l.ranges.length > 0)?.n).toBe(2)
    expect(reader.reads.length).toBe(reads)

    // Another tab (a fresh worker) opens the kept index with no read at all.
    const fresh = new CodeIndexHost({ persistent, memory: new MemoryCodeIndexStore() })
    const opened = (await fresh.handle({ op: 'open', scope: target.scope, persist: true, tip })) as OpenResult
    expect(opened.state).toBe('ready')
    expect(reader.reads.length).toBe(reads)
    expect(ops).toEqual(['stored', 'add', 'commit', 'search'])
  })

  it('reads only the blobs a new tip changed', async () => {
    const { port } = setup()
    const s = new Store()
    const files: Record<string, string> = {}
    for (let i = 0; i < 10; i++) files[`src/f${i}.c`] = `int f${i}(void) { return ${i}; }\n`
    const tip1 = s.commit(s.files(files))
    const tip2 = s.commit(s.files({ ...files, 'src/f3.c': 'int f3(void) { return 33; }\n', 'src/new.c': 'int fresh;\n' }))
    const r = repo()
    const reader = capped(s)
    const t1 = codeSearchTarget(r, tip1, 'main', true)
    await buildCodeIndex(reader, await planCodeIndex(reader, r, t1, { oid: tip1, type: 'commit' }, { indexPort: port }), { indexPort: port })
    const t2 = codeSearchTarget(r, tip2, 'main', true)
    const plan2 = await planCodeIndex(reader, r, t2, { oid: tip2, type: 'commit' }, { indexPort: port })
    expect(plan2.cached).toBe(9)
    expect(plan2.toRead.map((f) => f.path).sort()).toEqual(['src/f3.c', 'src/new.c'])
    await buildCodeIndex(reader, plan2, { indexPort: port })
    expect((await search(port, t2, 'return 33')).fileCount).toBe(1)
    expect((await search(port, t2, 'fresh')).files.map((f) => f.path)).toEqual(['src/new.c'])
    // The older tip's index is kept too (a small repo keeps a few).
    expect(((await port.request({ op: 'open', scope: t1.scope, persist: true, tip: tip1 })) as OpenResult).state).toBe('ready')
    expect((await port.request<{ tip: string } | null>({ op: 'latest', scope: t1.scope, persist: true, ref: 'main' }))?.tip).toBe(tip2)
  })

  it('leaves out binary and too-large files, and remembers them unread', async () => {
    const { port } = setup()
    const s = new Store()
    const big = 'x'.repeat(MAX_FILE_BYTES + 1)
    const tip = s.commit(s.files({ 'a.txt': 'alpha\n', 'blob.dat2': 'bin\0ary', 'huge.txt': big }))
    const r = repo()
    const reader = capped(s)
    const target = codeSearchTarget(r, tip, 'main', true)
    const plan = await planCodeIndex(reader, r, target, { oid: tip, type: 'commit' }, { indexPort: port })
    const summary = await buildCodeIndex(reader, plan, { indexPort: port })
    expect(summary.files).toBe(1)
    expect(summary.skipped).toEqual({ binary: 1, large: 1, symlink: 0 })
    const again = await planCodeIndex(reader, r, target, { oid: tip, type: 'commit' }, { indexPort: port })
    expect(again.toRead).toEqual([])
    expect(again.skipped).toEqual({ binary: 1, large: 1, symlink: 0 })
  })

  it('stops reading at the text cap and says so', async () => {
    const { port } = setup()
    const s = new Store()
    const tip = s.commit(s.files({ 'a.txt': 'a'.repeat(600), 'b.txt': 'b'.repeat(600) }))
    const r = repo()
    const reader = capped(s)
    const target = codeSearchTarget(r, tip, 'main', true)
    const plan = await planCodeIndex(reader, r, target, { oid: tip, type: 'commit' }, { indexPort: port })
    const summary = await buildCodeIndex(reader, plan, { indexPort: port, maxTextBytes: 1000 })
    expect(summary.capped).toBe(true)
    expect(summary.files).toBe(1)
  })

  it('reads again a kept file that fails its check', async () => {
    const { port, persistent } = setup()
    const s = new Store()
    const tip = s.commit(s.files({ 'a.txt': 'alpha\n', 'b.txt': 'beta\n' }))
    const r = repo()
    const reader = capped(s)
    const target = codeSearchTarget(r, tip, 'main', true)
    await buildCodeIndex(reader, await planCodeIndex(reader, r, target, { oid: tip, type: 'commit' }, { indexPort: port }), { indexPort: port })
    const record = (await persistent.getIndex(target.scope, tip)) as CodeIndexRecord
    const aOid = record.files.find((f) => f[0] === 'a.txt')?.[1] as string
    // Tamper with the kept bytes, as a hostile local process or a torn write might.
    await persistent.putBlobs(target.scope, [[aOid, { bytes: new TextEncoder().encode('tampered\n') }]])
    const fresh = new CodeIndexHost({ persistent, memory: new MemoryCodeIndexStore() })
    const opened = (await fresh.handle({ op: 'open', scope: target.scope, persist: true, tip })) as OpenResult
    expect(opened).toEqual({ state: 'incomplete', missing: 1 })
    // The bad bytes were dropped: planning again reads that file alone.
    const freshPort: CodeIndexPort = { request: <T,>(req: CodeIndexRequest) => fresh.handle(req) as Promise<T> }
    const plan = await planCodeIndex(reader, r, target, { oid: tip, type: 'commit' }, { indexPort: freshPort })
    expect(plan.toRead.map((f) => f.oid)).toEqual([aOid])
    const before = reader.reads.length
    await buildCodeIndex(reader, plan, { indexPort: freshPort })
    expect(reader.reads.slice(before)).toEqual([aOid])
    expect((await search(freshPort, target, 'alpha')).fileCount).toBe(1)
    expect((await search(freshPort, target, 'tampered')).fileCount).toBe(0)
  })

  it('keeps a private repo in memory only', async () => {
    const { port, persistent } = setup()
    const s = new Store()
    const tip = s.commit(s.files({ 'secret.txt': 'plans\n' }))
    const r = repo('private')
    const reader = capped(s)
    const target = codeSearchTarget(r, tip, 'main', true)
    expect(target.persist).toBe(false)
    await buildCodeIndex(reader, await planCodeIndex(reader, r, target, { oid: tip, type: 'commit' }, { indexPort: port }), { indexPort: port })
    expect((await search(port, target, 'plans')).fileCount).toBe(1)
    expect(await persistent.getIndex(target.scope, tip)).toBeUndefined()
    await port.request({ op: 'drop', scope: target.scope })
    expect(((await port.request({ op: 'open', scope: target.scope, persist: false, tip })) as OpenResult).state).toBe('none')
  })

  it('refuses a large repo off its default branch', () => {
    const target = (defaultBranch: boolean): CodeSearchTarget => ({ scope: 's', persist: true, tip: 't', ref: 'x', defaultBranch })
    expect(planAllowed({ large: true, tooLarge: false, target: target(true) })).toBe(true)
    expect(planAllowed({ large: true, tooLarge: false, target: target(false) })).toBe(false)
    expect(planAllowed({ large: false, tooLarge: false, target: target(false) })).toBe(true)
    expect(planAllowed({ large: true, tooLarge: true, target: target(true) })).toBe(false)
    expect(LARGE_FILES).toBeGreaterThan(0)
  })
})

describe('code search store', () => {
  const rec = (tip: string, files: [string, string][], ref = 'main'): CodeIndexRecord => ({
    tip,
    commit: tip,
    tree: 'tree',
    ref,
    files,
    skipped: { binary: 0, large: 0, symlink: 0 },
    truncated: false,
    capped: false,
    large: false,
    builtAt: 0,
  })
  const bytes = (n: number) => ({ bytes: new Uint8Array(n).fill(97) })

  for (const [name, make] of [
    ['IndexedDB', (budget: number) => new IdbCodeIndexStore(`code-search-store-${dbs++}`, budget)],
    ['memory', (budget: number) => new MemoryCodeIndexStore(budget)],
  ] as const) {
    it(`${name}: keeps the newest indexes, drops unnamed blobs, and evicts the oldest repo past the budget`, async () => {
      const store = make(1000)
      await store.putBlobs('A', [
        ['o1', bytes(100)],
        ['stray', bytes(100)],
        ['bin', { skip: 'binary' }],
      ])
      await store.putIndex('A', rec('t1', [['a', 'o1']]), 2)
      await store.putBlobs('A', [['o2', bytes(100)]])
      await store.putIndex('A', rec('t2', [['b', 'o2']]), 2)
      await store.putBlobs('A', [['o3', bytes(100)]])
      await store.putIndex('A', rec('t3', [['c', 'o3']]), 2)
      expect(await store.getIndex('A', 't1')).toBeUndefined()
      expect((await store.getIndex('A', 't3'))?.files).toEqual([['c', 'o3']])
      // o1 went with t1's index; the stray (read by a build not finished, maybe another tab's) stays.
      expect([...(await store.stored('A', ['o1', 'o2', 'o3', 'bin', 'stray']))].sort()).toEqual([
        ['bin', 'binary'],
        ['o2', 'text'],
        ['o3', 'text'],
        ['stray', 'text'],
      ])
      // Re-adding a stored blob does not count its bytes twice.
      await store.putBlobs('A', [['o3', bytes(100)]])
      // Scope prefixes do not leak: `A` is not `AB`.
      await store.putBlobs('AB', [['o9', bytes(10)]])
      expect((await store.stored('A', ['o9'])).size).toBe(0)
      await store.putIndex('AB', rec('x', [['z', 'o9']]), 2)
      // Past the budget, the least recently used repo goes whole (never the one just stored).
      await new Promise((r) => setTimeout(r, 5))
      await store.putBlobs('B', [['p1', bytes(900)]])
      await store.putIndex('B', rec('u1', [['q', 'p1']]), 2)
      expect(await store.getIndex('A', 't3')).toBeUndefined()
      expect(await store.getIndex('B', 'u1')).toBeDefined()
      expect((await store.getBlobs('B', ['p1'])).get('p1')?.length).toBe(900)
    })
  }
})

describe('code search reads in spans', () => {
  const file = (oid: string, packRef: number, start: number, end: number): PlanFile => ({ path: oid, oid, size: end - start, delta: false, read: end - start, at: { packRef, start, end } })

  it('gathers neighbours of a pack into spans, and reads files not located alone', () => {
    const { spans, groups } = readSpans([
      file('a', 0, 0, 100),
      file('b', 0, 150, 400),
      // A delta whose chain starts before its neighbour's entry.
      file('c', 0, 50, 500),
      file('far', 0, 500 + 65 * 1024, 600 + 65 * 1024),
      file('next-pack', 1, 0, 10),
      file('big', 1, 20, 20 + SPAN_MAX_BYTES),
      { path: 'x', oid: 'x', size: 1, delta: false, read: 1 },
    ])
    expect(spans).toEqual([
      { packRef: 0, start: 0, end: 500 },
      { packRef: 0, start: 500 + 65 * 1024, end: 600 + 65 * 1024 },
      { packRef: 1, start: 0, end: 10 },
      { packRef: 1, start: 20, end: 20 + SPAN_MAX_BYTES },
    ])
    expect(groups.map((g) => [g.span, g.files.map((f) => f.oid)])).toEqual([
      [0, ['a', 'b', 'c']],
      [1, ['far']],
      [2, ['next-pack']],
      [3, ['big']],
      [-1, ['x']],
    ])
  })

  it('builds through a span reader, releasing every span it read', async () => {
    const { port } = setup()
    const s = new Store()
    const names: Record<string, string> = {}
    for (let i = 0; i < 6; i++) names[`src/f${i}.c`] = `int f${i};\n`
    const tip = s.commit(s.files(names))
    const inner = capped(s)
    const order = new Map<string, number>()
    const opened: PackSpan[][] = []
    const released: number[] = []
    const reader: ObjectReader = {
      readObject: inner.readObject,
      locate: async (oid) => {
        if (!order.has(oid)) order.set(oid, order.size)
        const at = (order.get(oid) as number) * 100
        // The last one's entry is too long to hold a file under the limit: read alone, not spanned.
        const length = at === 500 ? 2 * MAX_FILE_BYTES : 50
        return { packRef: 0, offset: at, length, deltaChainSpan: length, deltaDepth: 0 }
      },
      forSpans: (spans) => {
        opened.push([...spans])
        return { readObject: inner.readObject, flush: () => undefined, release: (i) => released.push(i) }
      },
    }
    const r = repo()
    const target = codeSearchTarget(r, tip, 'main', true)
    const plan = await planCodeIndex(reader, r, target, { oid: tip, type: 'commit' }, { indexPort: port })
    expect(plan.toRead.filter((f) => f.at === undefined)).toHaveLength(1)
    const summary = await buildCodeIndex(reader, plan, { indexPort: port })
    expect(summary.files).toBe(6)
    expect(opened).toEqual([[{ packRef: 0, start: 0, end: 450 }]])
    expect(released).toEqual([0])
  })

  it('searches a first build as its files arrive, and loads it from them once stored', async () => {
    const persistent = new IdbCodeIndexStore(`code-search-test-${dbs++}`)
    let blobReads = 0
    const counted = Object.assign(Object.create(persistent) as IdbCodeIndexStore, {
      getBlobs: (scope: string, oids: readonly string[]) => (blobReads++, persistent.getBlobs(scope, oids)),
    })
    const host = new CodeIndexHost({ persistent: counted, memory: new MemoryCodeIndexStore() })
    const ops: string[] = []
    const s = new Store()
    const tip = s.commit(s.files({ 'a.txt': 'needle one\n', 'b.txt': 'needle two\n', 'c.txt': 'hay\n' }))
    const inner = capped(s)
    let seen: SearchResult | null = null
    const r = repo()
    const target = codeSearchTarget(r, tip, 'main', true)
    const port: CodeIndexPort = {
      request: async <T,>(req: CodeIndexRequest) => {
        ops.push(req.op)
        const out = (await host.handle(req)) as T
        // After the first file is handed over, a search finds it before the index is stored.
        if (req.op === 'add' && seen === null) seen = await search(port, target, 'needle')
        return out
      },
    }
    const plan = await planCodeIndex(inner, r, target, { oid: tip, type: 'commit' }, { indexPort: port })
    const reads = blobReads
    const before = await buildCodeIndex(inner, plan, { indexPort: port, searchable: true })
    expect(before.files).toBe(3)
    expect(seen).not.toBeNull()
    expect((seen as unknown as SearchResult).files.map((f) => f.path).sort()).toEqual(['a.txt', 'b.txt'])
    expect((await search(port, target, 'needle')).fileCount).toBe(2)
    // The index was loaded from the build's own files: the store's blobs were read once, at begin.
    expect(blobReads - reads).toBe(1)
    expect(ops.slice(0, 3)).toEqual(['stored', 'begin', 'add'])
  })

  it('searches a stopped build, checks kept files at its start, and loads what it lacks from the store', async () => {
    const memory = new MemoryCodeIndexStore()
    const host = new CodeIndexHost({ persistent: new MemoryCodeIndexStore(), memory })
    const enc = (t: string) => new TextEncoder().encode(t)
    const a = enc('kept needle\n')
    const b = enc('fresh needle\n')
    const c = enc('tampered needle\n')
    const [oa, ob, oc] = [a, b, c].map((x) => gitOidHex('blob', x)) as [string, string, string]
    // Kept by an earlier build: `a` as it is, `c` with bytes that are not its blob.
    await memory.putBlobs('S', [
      [oa, { bytes: a }],
      [oc, { bytes: enc('not c') }],
    ])
    const files = [['a.txt', oa], ['b.txt', ob], ['c.txt', oc]] as const
    const find = async (tip: string) => ((await host.handle({ op: 'search', scope: 'S', tip, query: 'needle', offset: 0, limit: 20 })) as SearchResult).files.map((f) => f.path).sort()
    await host.handle({ op: 'begin', scope: 'S', persist: false, tip: 't1', files })
    expect(await find('t1')).toEqual(['a.txt'])
    await host.handle({ op: 'add', scope: 'S', persist: false, blobs: [{ oid: ob, bytes: b }] })
    // Stopped here: what was added stays searchable.
    expect(await find('t1')).toEqual(['a.txt', 'b.txt'])
    await expect(host.handle({ op: 'search', scope: 'S', tip: 't2', query: 'needle', offset: 0, limit: 20 })).rejects.toThrow()
    // An index of another tip is not loaded from this build: it is opened from the store, which lacks c.
    const rec: CodeIndexRecord = { tip: 't2', commit: null, tree: 'x', ref: 'main', files: files.map(([p, o]) => [p, o] as const), skipped: { binary: 0, large: 0, symlink: 0 }, truncated: false, capped: false, large: false, builtAt: 1 }
    const opened = (await host.handle({ op: 'commit', scope: 'S', persist: false, record: rec, keep: 4 })) as OpenResult
    expect(opened.state).toBe('incomplete')
    await expect(host.handle({ op: 'search', scope: 'S', tip: 't1', query: 'needle', offset: 0, limit: 20 })).rejects.toThrow()
  })
})

