/**
 * The code search worker's state (P1-3): the stores, and the one index loaded for searching.
 *
 * The page reads the repo's files through its browse reader (every blob hash-checked, as on any
 * page) and hands them here; this keeps them ({@link CodeIndexStore}), loads an index's files into
 * memory as text, and runs searches over them ({@link searchCorpus}) with no request of any kind.
 * One index is held at a time: a 100 MiB repo's text is the most a tab should carry. While a first
 * build runs, that one is the files it has added so far ({@link CodeIndexHost} `begin`), searched
 * meanwhile and, once stored, loaded as it is.
 *
 * A loaded file is checked against its blob id first (the store is this browser's disk, not the
 * repo): one that fails is dropped, and an index missing any file is reported `incomplete`, so
 * the page plans it again and reads what is missing (a plan reads only what is not kept).
 *
 * Plain logic, no `self`: `code-search.worker.ts` wires it to messages, the tests call it.
 */

import { gitOidHex } from '../browse/pack'
import { searchCorpus, type CorpusFile, type SearchResult } from './code-match'
import { parseCodeQuery } from './code-query'
import { IdbCodeIndexStore, MemoryCodeIndexStore, type CodeIndexRecord, type CodeIndexStore, type StoredBlob, type StoredKind } from './code-index-store'
import { headerLanguage, searchLanguageOf } from './languages'

/** An index as the page shows it. */
export interface CodeIndexSummary {
  readonly tip: string
  readonly commit: string | null
  readonly tree: string
  readonly ref: string
  readonly files: number
  /** Text bytes searched. */
  readonly bytes: number
  readonly skipped: CodeIndexRecord['skipped']
  readonly truncated: boolean
  readonly capped: boolean
  readonly large: boolean
  readonly builtAt: number
}

export type OpenResult =
  | { readonly state: 'ready'; readonly summary: CodeIndexSummary }
  /** An index is stored, but some of its files are not (evicted, or dropped failing their check). */
  | { readonly state: 'incomplete'; readonly missing: number }
  | { readonly state: 'none' }

/** One file handed over by the page: its bytes, or why it is not searched. */
export interface AddedBlob {
  readonly oid: string
  readonly bytes?: Uint8Array
  readonly skip?: 'binary' | 'large'
}

/** Requests the worker takes (`id` pairs a reply with its request). */
export type CodeIndexRequest =
  | { readonly op: 'open'; readonly scope: string; readonly persist: boolean; readonly tip: string }
  | { readonly op: 'latest'; readonly scope: string; readonly persist: boolean; readonly ref: string }
  | { readonly op: 'stored'; readonly scope: string; readonly persist: boolean; readonly oids: readonly string[] }
  /** A build of `tip` starts: its files are searchable as they are added, before the index is stored. */
  | { readonly op: 'begin'; readonly scope: string; readonly persist: boolean; readonly tip: string; readonly files: CodeIndexRecord['files'] }
  | { readonly op: 'add'; readonly scope: string; readonly persist: boolean; readonly blobs: readonly AddedBlob[] }
  | { readonly op: 'commit'; readonly scope: string; readonly persist: boolean; readonly record: CodeIndexRecord; readonly keep: number }
  | { readonly op: 'search'; readonly scope: string; readonly tip: string; readonly query: string; readonly offset: number; readonly limit: number }
  | { readonly op: 'drop'; readonly scope: string }

/** The error a search of an index that is not loaded (another was opened since, or the worker restarted) fails with. */
export const NOT_LOADED = 'code-index-not-loaded'

/** Whether a file is binary: a NUL in its first 8,000 bytes, git's own test (`buffer_is_binary`). */
export function isBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, 8000).includes(0)
}

/** The summary of a record whose files are loaded. */
function summaryOf(record: CodeIndexRecord, bytes: number): CodeIndexSummary {
  const { tip, commit, tree, ref, skipped, truncated, capped, large, builtAt } = record
  return { tip, commit, tree, ref, files: record.files.length, bytes, skipped, truncated, capped, large, builtAt }
}

export class CodeIndexHost {
  private readonly persistent: CodeIndexStore
  private readonly memory: CodeIndexStore
  /** The index searched now. */
  private loaded: { readonly scope: string; readonly tip: string; readonly files: readonly CorpusFile[]; readonly summary: CodeIndexSummary } | null = null
  /** The index being built: the text of each file added so far (checked by the page's reader), searched meanwhile. */
  private building: {
    readonly scope: string
    readonly tip: string
    readonly header: ReturnType<typeof headerLanguage>
    /** Paths of each blob not added yet. */
    readonly waiting: Map<string, string[]>
    readonly texts: Map<string, string>
    readonly files: CorpusFile[]
  } | null = null

  constructor(stores?: { readonly persistent: CodeIndexStore; readonly memory: CodeIndexStore }) {
    this.persistent = stores?.persistent ?? (typeof indexedDB === 'undefined' ? new MemoryCodeIndexStore() : new IdbCodeIndexStore())
    this.memory = stores?.memory ?? new MemoryCodeIndexStore()
  }

  private store(persist: boolean): CodeIndexStore {
    return persist ? this.persistent : this.memory
  }

  async handle(req: CodeIndexRequest): Promise<unknown> {
    switch (req.op) {
      case 'open':
        return this.open(req.scope, req.persist, req.tip)
      case 'latest': {
        const rec = await this.store(req.persist).latestIndex(req.scope, req.ref)
        return rec === undefined ? null : summaryOf(rec, 0)
      }
      case 'stored':
        return [...(await this.store(req.persist).stored(req.scope, req.oids))] satisfies [string, StoredKind][]
      case 'begin':
        return this.begin(req.scope, req.persist, req.tip, req.files)
      case 'add':
        return this.add(req.scope, req.persist, req.blobs)
      case 'commit':
        await this.store(req.persist).putIndex(req.scope, req.record, req.keep)
        return this.built(req.scope, req.record) ?? this.open(req.scope, req.persist, req.record.tip, true)
      case 'search':
        return this.search(req.scope, req.tip, req.query, req.offset, req.limit)
      case 'drop':
        if (this.loaded?.scope === req.scope) this.loaded = null
        if (this.building?.scope === req.scope) this.building = null
        await this.memory.dropScope(req.scope)
        return null
    }
  }

  /** Keep the page's files: text as bytes, anything else as why it is not searched. */
  private async add(scope: string, persist: boolean, blobs: readonly AddedBlob[]): Promise<null> {
    const rows = blobs.map((b): readonly [string, StoredBlob] => {
      if (b.bytes !== undefined && !isBinary(b.bytes)) return [b.oid, { bytes: b.bytes }]
      return [b.oid, { skip: b.skip ?? 'binary' }]
    })
    await this.store(persist).putBlobs(scope, rows)
    if (this.building?.scope === scope) for (const b of blobs) if (b.bytes !== undefined && !isBinary(b.bytes)) this.take(b.oid, b.bytes)
    return null
  }

  /**
   * Start a build of `tip`'s index: one index in memory at a time, so the one searched before goes.
   * The files an earlier build kept are searchable at once (each checked against its id).
   */
  private async begin(scope: string, persist: boolean, tip: string, files: CodeIndexRecord['files']): Promise<null> {
    this.loaded = null
    const waiting = new Map<string, string[]>()
    for (const [path, oid] of files) waiting.set(oid, [...(waiting.get(oid) ?? []), path])
    this.building = { scope, tip, header: headerLanguage(files.map((f) => f[0])), waiting, texts: new Map(), files: [] }
    const kept = await this.store(persist).getBlobs(scope, [...waiting.keys()])
    for (const [oid, bytes] of kept) if (gitOidHex('blob', bytes) === oid) this.take(oid, bytes)
    return null
  }

  /** A file of the index being built arrived: searchable from now on. */
  private take(oid: string, bytes: Uint8Array): void {
    const b = this.building
    const paths = b?.waiting.get(oid)
    if (b == null || paths === undefined) return
    b.waiting.delete(oid)
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
    b.texts.set(oid, text)
    for (const path of paths) b.files.push({ path, text, language: searchLanguageOf(path, b.header) })
  }

  /** The index just stored, loaded from the build's own files when it holds every one (no second read of the store). */
  private built(scope: string, record: CodeIndexRecord): OpenResult | null {
    const b = this.building
    if (b === null || b.scope !== scope) return null
    this.building = null
    if (b.tip !== record.tip || !record.files.every((f) => b.texts.has(f[1]))) return null
    const header = headerLanguage(record.files.map((f) => f[0]))
    let bytes = 0
    const files = record.files.map(([path, oid]): CorpusFile => {
      const text = b.texts.get(oid) as string
      bytes += text.length
      return { path, text, language: searchLanguageOf(path, header) }
    })
    const summary = summaryOf(record, bytes)
    this.loaded = { scope, tip: record.tip, files, summary }
    return { state: 'ready', summary }
  }

  /**
   * Load the index of `tip` for searching: every file it names, each checked against its id. An
   * index loaded already is not loaded again.
   */
  private async open(scope: string, persist: boolean, tip: string, reload = false): Promise<OpenResult> {
    const loaded = this.loaded
    if (!reload && loaded !== null && loaded.scope === scope && loaded.tip === tip) return { state: 'ready', summary: loaded.summary }
    const store = this.store(persist)
    const record = await store.getIndex(scope, tip)
    if (record === undefined) return { state: 'none' }
    // One index in memory at a time: let the one searched before (or being built) go before this one loads.
    this.loaded = null
    if (this.building !== null && (this.building.scope !== scope || this.building.tip !== tip)) this.building = null
    const oids = [...new Set(record.files.map((f) => f[1]))]
    const blobs = await store.getBlobs(scope, oids)
    const missing: string[] = []
    const bad: string[] = []
    const decoder = new TextDecoder('utf-8', { fatal: false })
    const texts = new Map<string, string>()
    for (const oid of oids) {
      const bytes = blobs.get(oid)
      // Gone (evicted, cleared), or bytes that are not the blob: read it again.
      if (bytes === undefined) missing.push(oid)
      else if (gitOidHex('blob', bytes) !== oid) bad.push(oid)
      else texts.set(oid, decoder.decode(bytes))
    }
    // Bytes that are not their blob are dropped: the next plan reads them again.
    if (bad.length > 0) await store.deleteBlobs(scope, bad)
    if (missing.length + bad.length > 0) return { state: 'incomplete', missing: missing.length + bad.length }
    // A `.h` takes the language of the sources around it, as the language bar decides.
    const header = headerLanguage(record.files.map((f) => f[0]))
    let bytes = 0
    const files = record.files.map(([path, oid]): CorpusFile => {
      const text = texts.get(oid) as string
      bytes += text.length
      return { path, text, language: searchLanguageOf(path, header) }
    })
    const summary = summaryOf(record, bytes)
    this.loaded = { scope, tip, files, summary }
    await store.touch(scope)
    return { state: 'ready', summary }
  }

  private search(scope: string, tip: string, query: string, offset: number, limit: number): SearchResult {
    const loaded = this.loaded
    if (loaded !== null && loaded.scope === scope && loaded.tip === tip) return searchCorpus(loaded.files, parseCodeQuery(query), { offset, limit })
    const b = this.building
    if (b !== null && b.scope === scope && b.tip === tip) return searchCorpus(b.files, parseCodeQuery(query), { offset, limit })
    throw new Error(NOT_LOADED)
  }
}
