/**
 * Pure Git tree-edit and commit builder for browser file editing (create, edit, rename, delete,
 * and initial commits on empty repositories).
 *
 * Operates purely over an {@link ObjectReader} (or `null` for an empty repo) and emits standard,
 * non-thin Git packs via {@link newCommits}, {@link objectsToPack}, and {@link writePack},
 * checking every written tree and commit with {@link checkTree} and {@link checkCommit}.
 */

import { gitOidHex, MODE_GITLINK, MODE_TREE, type GitObject } from '../browse'
import { commitBytes, type BranchCommit } from '../merge/branch-commit'
import type { MergeIdentity } from '../merge/engine'
import { newCommits, objectsToPack } from '../merge/objects'
import { writePack } from '../merge/pack-writer'
import { RENDER_CONFIRM_BYTES } from '../view/blob-view'
import {
  checkCommit,
  checkTree,
  isDotGitLike,
  MAX_TREE_DEPTH,
  MAX_TREE_ENTRY_NAME,
  parseCommit,
  parseTree,
  serializeTree,
  specialFileName,
  type TreeEntry,
} from '../view/git-objects'
import type { ObjectReader } from '../view/tree-nav'

/** Canonical SHA-1 of the empty Git tree (`git hash-object -t tree /dev/null`). */
export const EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** Regular file modes supported by web file editing. */
export type RegularFileMode = 0o100644 | 0o100755

/** Maximum file size editable in the browser text editor (1 MiB). */
export const MAX_EDIT_BYTES = RENDER_CONFIRM_BYTES

/** Line ending convention preserved across textarea edits. */
export type LineEnding = 'lf' | 'crlf'

/** Decoded editable UTF-8 file with original BOM and line-ending metadata. */
export interface DecodedEditableFile {
  /** UTF-8 text normalized to LF without a leading BOM, ready for `<textarea>`. */
  readonly text: string
  /** Whether the original bytes began with a UTF-8 BOM (`0xEF 0xBB 0xBF`). */
  readonly bom: boolean
  /** Original line-ending style (`'crlf'` restored on save so edits do not rewrite line endings). */
  readonly lineEnding: LineEnding
  /** Whether the original file mixed CRLF and LF endings (saving normalizes them to `lineEnding`). */
  readonly mixedLineEndings?: boolean
  /** Whether the original file used only legacy CR (`\r`) line endings (saving normalizes them to LF). */
  readonly crOnlyLineEndings?: boolean
}

/** A tree mutation applied by {@link applyTreeEdits}. */
export type TreeEditOp =
  | { readonly kind: 'put'; readonly path: string; readonly bytes: Uint8Array; readonly mode?: RegularFileMode; readonly createOnly?: boolean }
  | { readonly kind: 'delete'; readonly path: string }
  | { readonly kind: 'move'; readonly oldPath: string; readonly newPath: string; readonly bytes?: Uint8Array; readonly mode?: RegularFileMode }

/** A built file-edit commit and its self-contained pack. */
export interface FileCommit extends BranchCommit {
  readonly tree: string
}

/** Deterministic validation or tree-collision error raised while preparing a file edit. */
export class FileEditError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FileEditError'
  }
}

const UTF8_ENCODER = new TextEncoder()
const UTF8_STRICT_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const UTF8_BOM = new Uint8Array([0xef, 0xbb, 0xbf])

/** Whether `mode` is a regular Git file (`100644` or `100755`). */
export function isRegularFileMode(mode: number): mode is RegularFileMode {
  return mode === 0o100644 || mode === 0o100755
}

/** Whether two byte slices hold identical bytes. */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Validate a repository-relative path for creating, editing, or renaming a file in the browser.
 * Returns a user-facing error sentence, or `null` when valid.
 */
export function validateEditPath(path: string, { allowSpecial = false }: { readonly allowSpecial?: boolean } = {}): string | null {
  if (path.length === 0) return 'Enter a file path.'
  if (path.startsWith('/') || path.endsWith('/')) return 'File path cannot start or end with a slash.'
  if (path.includes('\\')) return 'File path cannot contain backslashes.'
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return 'File path cannot contain control characters.'
  }
  const segments = path.split('/')
  if (segments.some((s) => s === '')) return 'File path cannot contain empty path segments.'
  if (segments.length > MAX_TREE_DEPTH) return 'File path is nested too deeply.'
  for (const seg of segments) {
    const raw = UTF8_ENCODER.encode(seg)
    if (raw.length > MAX_TREE_ENTRY_NAME) return 'A path segment is too long.'
    if (seg === '.' || seg === '..') return 'File path cannot contain . or .. segments.'
    if (isDotGitLike(seg, raw)) return 'File path cannot use a .git name.'
    if (!allowSpecial && specialFileName(seg, raw) !== null) {
      return 'Edit .gitmodules or .gitattributes with git instead.'
    }
  }
  return null
}

/** Detect whether `text` predominantly uses CRLF line endings, and whether endings are mixed or CR-only. */
function detectLineEnding(text: string): {
  readonly lineEnding: LineEnding
  readonly mixedLineEndings: boolean
  readonly crOnlyLineEndings: boolean
} {
  let crlf = 0
  let lfOnly = 0
  let loneCr = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 0x0a) {
      if (i > 0 && text.charCodeAt(i - 1) === 0x0d) crlf += 1
      else lfOnly += 1
    } else if (c === 0x0d && text.charCodeAt(i + 1) !== 0x0a) {
      loneCr += 1
    }
  }
  const lineEnding: LineEnding = crlf > 0 && crlf >= lfOnly ? 'crlf' : 'lf'
  const crOnlyLineEndings = loneCr > 0 && crlf === 0 && lfOnly === 0
  const mixedLineEndings = !crOnlyLineEndings && ((crlf > 0 && lfOnly > 0) || loneCr > 0)
  return { lineEnding, mixedLineEndings, crOnlyLineEndings }
}

/**
 * Decode raw blob bytes as strict UTF-8 for the browser editor, preserving UTF-8 BOM and CRLF
 * metadata so `<textarea>` edits do not silently rewrite line endings or drop a BOM.
 * Returns `null` when the bytes contain NUL or are not valid UTF-8.
 */
export function decodeEditableText(bytes: Uint8Array): DecodedEditableFile | null {
  if (bytes.includes(0x00)) return null
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const body = bom ? bytes.subarray(3) : bytes
  let raw: string
  try {
    raw = UTF8_STRICT_DECODER.decode(body)
  } catch {
    return null
  }
  const { lineEnding, mixedLineEndings, crOnlyLineEndings } = detectLineEnding(raw)
  // Always normalize CRLF/CR to LF for `<textarea>` so jsdom and real browsers agree.
  const text = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (crOnlyLineEndings) return { text, bom, lineEnding, crOnlyLineEndings: true }
  return mixedLineEndings ? { text, bom, lineEnding, mixedLineEndings: true } : { text, bom, lineEnding }
}

/**
 * Encode edited `<textarea>` text back to bytes, restoring the file's original CRLF line endings
 * and UTF-8 BOM when present.
 */
export function encodeEditableText(
  text: string,
  meta: { readonly bom?: boolean; readonly lineEnding?: LineEnding } = {},
): Uint8Array {
  const normalized = meta.lineEnding === 'crlf' ? text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n') : text
  const body = UTF8_ENCODER.encode(normalized)
  if (!meta.bom) return body
  const out = new Uint8Array(UTF8_BOM.length + body.length)
  out.set(UTF8_BOM, 0)
  out.set(body, UTF8_BOM.length)
  return out
}

/** Check whether a blob with `mode` and `bytes` can be edited in the browser text editor. */
export function checkEditableBlob(
  mode: number,
  bytes: Uint8Array,
): { readonly ok: true; readonly file: DecodedEditableFile } | { readonly ok: false; readonly reason: string } {
  if (mode === 0o120000) return { ok: false, reason: 'Symbolic links cannot be edited in the browser.' }
  if (mode === MODE_GITLINK) return { ok: false, reason: 'Submodules cannot be edited in the browser.' }
  if (!isRegularFileMode(mode)) return { ok: false, reason: 'This file type cannot be edited in the browser.' }
  if (bytes.length > MAX_EDIT_BYTES) return { ok: false, reason: 'Files over 1 MiB cannot be edited in the browser.' }
  const file = decodeEditableText(bytes)
  if (file === null) return { ok: false, reason: 'Binary or non-UTF-8 files cannot be edited in the browser.' }
  return { ok: true, file }
}

/** Whether an edit leaves both the file path and exact file bytes unchanged. */
export function isNoOpEdit(
  originalPath: string,
  originalBytes: Uint8Array,
  nextPath: string,
  nextBytes: Uint8Array,
): boolean {
  return originalPath === nextPath && sameBytes(originalBytes, nextBytes)
}

interface MutableTree {
  oid: string | null
  loaded: boolean
  dirty: boolean
  entries: Map<string, TreeEntry>
  children: Map<string, MutableTree>
}

function makeTree(oid: string | null): MutableTree {
  return {
    oid,
    loaded: oid === null || oid === EMPTY_TREE_OID,
    dirty: false,
    entries: new Map(),
    children: new Map(),
  }
}

async function ensureLoaded(reader: ObjectReader | null, node: MutableTree): Promise<void> {
  if (node.loaded) return
  if (node.oid === null || node.oid === EMPTY_TREE_OID) {
    node.loaded = true
    return
  }
  if (reader === null) throw new FileEditError('Cannot read repository tree objects.')
  const obj = await reader.readObject(node.oid)
  if (obj.type !== 'tree') throw new FileEditError('Expected a tree object while reading path.')
  try {
    checkTree(node.oid, obj.bytes)
  } catch (e) {
    throw new FileEditError(
      `Cannot edit this directory in the browser (${e instanceof Error ? e.message : String(e)}). Use git instead.`,
    )
  }
  for (const e of parseTree(obj.bytes)) {
    node.entries.set(e.name, e)
  }
  node.loaded = true
}

function emptyReader(): ObjectReader {
  return {
    readObject: async (oid: string): Promise<GitObject> => {
      throw new FileEditError(`Missing object ${oid.slice(0, 9)}.`)
    },
  }
}

function withObjects(reader: ObjectReader | null, objects: readonly GitObject[]): ObjectReader {
  const extra = new Map(objects.map((o) => [gitOidHex(o.type, o.bytes), o]))
  const base = reader ?? emptyReader()
  return {
    readObject: async (oid: string): Promise<GitObject> => extra.get(oid) ?? base.readObject(oid),
  }
}

/**
 * Apply a sequence of `put`, `delete`, and `move` operations to `rootTreeOid` (or `null` for an
 * empty repo). Auto-creates intermediate directories, prunes empty parent trees on delete/move,
 * rejects file-vs-directory collisions, validates every newly serialized tree with
 * {@link checkTree}, and returns the new root tree OID along with all newly created objects.
 */
export async function applyTreeEdits(
  reader: ObjectReader | null,
  rootTreeOid: string | null,
  ops: readonly TreeEditOp[],
): Promise<{ readonly rootTree: string; readonly written: readonly GitObject[]; readonly files: readonly string[] }> {
  if (ops.length === 0) throw new FileEditError('No file changes to apply.')

  const root = makeTree(rootTreeOid)
  const writtenByOid = new Map<string, GitObject>()
  const touched = new Set<string>()

  const recordObject = (obj: GitObject): string => {
    const oid = gitOidHex(obj.type, obj.bytes)
    if (!writtenByOid.has(oid)) writtenByOid.set(oid, obj)
    return oid
  }

  const getChildTree = async (parent: MutableTree, seg: string, createIfMissing: boolean, fullPrefix: string): Promise<MutableTree | null> => {
    await ensureLoaded(reader, parent)
    const existingChild = parent.children.get(seg)
    if (existingChild !== undefined) return existingChild
    const entry = parent.entries.get(seg)
    if (entry === undefined) {
      if (!createIfMissing) return null
      const child = makeTree(null)
      child.dirty = true
      parent.children.set(seg, child)
      parent.entries.set(seg, { mode: MODE_TREE, name: seg, oid: EMPTY_TREE_OID })
      parent.dirty = true
      return child
    }
    if (entry.mode !== MODE_TREE) {
      throw new FileEditError(`Cannot use ${fullPrefix} as a folder because a file already exists there.`)
    }
    const child = makeTree(entry.oid)
    parent.children.set(seg, child)
    return child
  }

  const findEntryAt = async (path: string): Promise<{ readonly entry: TreeEntry; readonly parents: readonly { node: MutableTree; seg: string }[] } | null> => {
    const segments = path.split('/')
    const parents: { node: MutableTree; seg: string }[] = []
    let current = root
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i] as string
      await ensureLoaded(reader, current)
      const entry = current.entries.get(seg)
      if (entry === undefined || entry.mode !== MODE_TREE) return null
      let child = current.children.get(seg)
      if (child === undefined) {
        child = makeTree(entry.oid)
        current.children.set(seg, child)
      }
      parents.push({ node: current, seg })
      current = child
    }
    await ensureLoaded(reader, current)
    const leafName = segments[segments.length - 1] as string
    const entry = current.entries.get(leafName)
    if (entry === undefined) return null
    parents.push({ node: current, seg: leafName })
    return { entry, parents }
  }

  const applyPut = async (
    path: string,
    bytes: Uint8Array,
    explicitMode?: RegularFileMode,
    createOnly = false,
  ): Promise<void> => {
    const pathProblem = validateEditPath(path)
    if (pathProblem !== null) throw new FileEditError(pathProblem)
    const segments = path.split('/')
    const chain: MutableTree[] = [root]
    let current = root
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i] as string
      const prefix = segments.slice(0, i + 1).join('/')
      const next = await getChildTree(current, seg, true, prefix)
      if (next === null) throw new FileEditError(`Could not create folder ${prefix}.`)
      chain.push(next)
      current = next
    }
    await ensureLoaded(reader, current)
    const name = segments[segments.length - 1] as string
    const existing = current.entries.get(name)
    if (existing !== undefined) {
      if (existing.mode === MODE_TREE) {
        throw new FileEditError(`Cannot write ${path} because a folder exists at that path.`)
      }
      if (createOnly) {
        throw new FileEditError(`A file named ${path} already exists.`)
      }
      if (!isRegularFileMode(existing.mode)) {
        throw new FileEditError(`Cannot overwrite ${path} because it is not a regular file.`)
      }
    }
    const mode: RegularFileMode = explicitMode ?? (existing !== undefined && isRegularFileMode(existing.mode) ? existing.mode : 0o100644)
    const blobOid = recordObject({ type: 'blob', bytes: bytes.slice() })
    current.entries.set(name, { mode, name, oid: blobOid })
    for (const node of chain) node.dirty = true
    touched.add(path)
  }

  const applyDelete = async (path: string): Promise<TreeEntry> => {
    const pathProblem = validateEditPath(path, { allowSpecial: true })
    if (pathProblem !== null) throw new FileEditError(pathProblem)
    const found = await findEntryAt(path)
    if (found === null) throw new FileEditError(`File not found: ${path}.`)
    if (found.entry.mode === MODE_TREE) throw new FileEditError(`Cannot delete folder ${path}.`)
    // Remove leaf and prune any parent directory that becomes empty.
    for (let i = found.parents.length - 1; i >= 0; i--) {
      const { node, seg } = found.parents[i] as { node: MutableTree; seg: string }
      node.entries.delete(seg)
      node.children.delete(seg)
      node.dirty = true
      if (node.entries.size > 0) {
        // Still non-empty: mark remaining ancestors dirty and stop pruning.
        for (let j = i - 1; j >= 0; j--) {
          ;(found.parents[j] as { node: MutableTree }).node.dirty = true
        }
        break
      }
    }
    touched.add(path)
    return found.entry
  }

  for (const op of ops) {
    if (op.kind === 'put') {
      await applyPut(op.path, op.bytes, op.mode, op.createOnly === true)
    } else if (op.kind === 'delete') {
      await applyDelete(op.path)
    } else {
      const newProblem = validateEditPath(op.newPath)
      if (newProblem !== null) throw new FileEditError(newProblem)
      const oldProblem = validateEditPath(op.oldPath, { allowSpecial: true })
      if (oldProblem !== null) throw new FileEditError(oldProblem)
      const found = await findEntryAt(op.oldPath)
      if (found === null) throw new FileEditError(`File not found: ${op.oldPath}.`)
      if (found.entry.mode === MODE_TREE) throw new FileEditError(`Cannot rename folder ${op.oldPath}.`)
      if (!isRegularFileMode(found.entry.mode)) {
        throw new FileEditError(`Cannot rename ${op.oldPath} because it is not a regular file.`)
      }
      if (op.newPath !== op.oldPath) {
        const target = await findEntryAt(op.newPath)
        if (target !== null) {
          throw new FileEditError(
            target.entry.mode === MODE_TREE
              ? `Cannot write ${op.newPath} because a folder exists at that path.`
              : `A file named ${op.newPath} already exists.`,
          )
        }
      }
      let nextBytes = op.bytes
      if (nextBytes === undefined) {
        const stored = writtenByOid.get(found.entry.oid)
        if (stored !== undefined) {
          nextBytes = stored.bytes
        } else if (reader !== null) {
          const obj = await reader.readObject(found.entry.oid)
          if (obj.type !== 'blob') throw new FileEditError(`Expected a file blob at ${op.oldPath}.`)
          nextBytes = obj.bytes
        } else {
          throw new FileEditError(`Cannot read bytes for ${op.oldPath}.`)
        }
      }
      const nextMode: RegularFileMode = op.mode ?? found.entry.mode
      await applyDelete(op.oldPath)
      await applyPut(op.newPath, nextBytes, nextMode, op.newPath !== op.oldPath)
    }
  }

  const serializeNode = (node: MutableTree, isRoot: boolean): string | null => {
    if (!node.dirty && node.oid !== null) return node.oid
    for (const [seg, child] of node.children) {
      if (!child.dirty && child.oid !== null) continue
      const childOid = serializeNode(child, false)
      if (childOid === null) {
        node.entries.delete(seg)
      } else {
        node.entries.set(seg, { mode: MODE_TREE, name: seg, oid: childOid })
      }
    }
    if (node.entries.size === 0 && !isRoot) return null
    const bytes = serializeTree([...node.entries.values()])
    const oid = gitOidHex('tree', bytes)
    checkTree(oid, bytes)
    recordObject({ type: 'tree', bytes })
    node.oid = oid
    node.dirty = false
    return oid
  }

  // Ensure root is always serialized when dirty (or when starting from an empty repo).
  if (rootTreeOid === null) root.dirty = true
  const rootTree = serializeNode(root, true) ?? EMPTY_TREE_OID
  if (rootTree === EMPTY_TREE_OID && !writtenByOid.has(EMPTY_TREE_OID)) {
    const emptyBytes = new Uint8Array(0)
    checkTree(EMPTY_TREE_OID, emptyBytes)
    recordObject({ type: 'tree', bytes: emptyBytes })
  }

  return {
    rootTree,
    written: [...writtenByOid.values()],
    files: [...touched],
  }
}

/**
 * Build an unsigned file-edit commit and its self-contained non-thin Git pack.
 * When `baseTip` is `null` or `''`, creates a root commit (`parents = []`) for an empty repo.
 */
export async function buildFileCommit(
  reader: ObjectReader | null,
  input: {
    readonly baseTip: string | null
    readonly ops: readonly TreeEditOp[]
    readonly who: MergeIdentity
    readonly message: string
  },
): Promise<FileCommit> {
  const message = input.message.trim()
  if (message === '') throw new FileEditError('Enter a commit summary.')

  const baseTip = input.baseTip && input.baseTip !== '' ? input.baseTip.toLowerCase() : null
  let baseTree: string | null = null
  if (baseTip !== null) {
    if (reader === null) throw new FileEditError('Repository objects are still loading.')
    const obj = await reader.readObject(baseTip)
    if (obj.type !== 'commit') throw new FileEditError('Base reference is not a commit.')
    baseTree = parseCommit(obj.bytes).tree
  }

  const { rootTree, written, files } = await applyTreeEdits(reader, baseTree, input.ops)
  const parents = baseTip === null ? [] : [baseTip]
  const bytes = commitBytes(rootTree, parents, input.who, message)
  const commit = gitOidHex('commit', bytes)
  checkCommit(commit, bytes)

  const combined = withObjects(reader, [...written, { type: 'commit', bytes }])
  const commits = await newCommits(combined, commit, parents)
  const objects = await objectsToPack(combined, commits)
  const pack = writePack(objects)

  return { commit, tree: rootTree, pack, files }
}

/**
 * Check whether creating or renaming a file to `path` on `baseTip` collides with an existing file,
 * folder, or file blocking a parent directory segment. Pass `ignorePath` (the source file being
 * renamed) so moving `a.txt` to `a.txt/b.txt` is not rejected by its own intermediate segment.
 * Returns a user-facing sentence or `null`.
 */
export async function pathConflictAtCommit(
  reader: ObjectReader | null,
  baseTip: string | null,
  path: string,
  ignorePath?: string,
): Promise<string | null> {
  if (reader === null || !baseTip || baseTip === '') return null
  if (validateEditPath(path) !== null) return null
  const commitObj = await reader.readObject(baseTip.toLowerCase())
  if (commitObj === undefined || commitObj.type !== 'commit') return null
  let treeOid = parseCommit(commitObj.bytes).tree
  const segments = path.split('/')
  for (let i = 0; i < segments.length; i++) {
    if (treeOid === EMPTY_TREE_OID) return null
    const treeObj = await reader.readObject(treeOid)
    if (treeObj === undefined || treeObj.type !== 'tree') return null
    const seg = segments[i] as string
    const entry = parseTree(treeObj.bytes).find((e) => e.name === seg)
    if (entry === undefined) return null
    if (i < segments.length - 1) {
      if (entry.mode !== MODE_TREE) {
        const prefix = segments.slice(0, i + 1).join('/')
        if (ignorePath !== undefined && prefix === ignorePath) return null
        return `Cannot use ${prefix} as a folder because a file already exists there.`
      }
      treeOid = entry.oid
    } else {
      return entry.mode === MODE_TREE
        ? `Cannot write ${path} because a folder exists at that path.`
        : `A file named ${path} already exists.`
    }
  }
  return null
}

/**
 * Determine the deepest ancestor directory of `deletedPath` that will still exist after deleting
 * `deletedPath` from `baseTip` (since {@link applyTreeEdits} prunes directories that become empty).
 * Returns `''` when the repository root is the nearest surviving location.
 */
export async function survivingParentDirAfterDelete(
  reader: ObjectReader | null,
  baseTip: string | null,
  deletedPath: string,
): Promise<string> {
  const segments = deletedPath.split('/').filter(Boolean)
  if (segments.length <= 1 || reader === null || !baseTip) return ''
  try {
    const commitObj = await reader.readObject(baseTip.toLowerCase())
    if (commitObj === undefined || commitObj.type !== 'commit') return ''
    const rootTreeOid = parseCommit(commitObj.bytes).tree
    if (rootTreeOid === EMPTY_TREE_OID) return ''
    const rootTreeObj = await reader.readObject(rootTreeOid)
    if (rootTreeObj === undefined || rootTreeObj.type !== 'tree') return ''
    let entries = parseTree(rootTreeObj.bytes)
    const dirCounts: { readonly dir: string; readonly count: number }[] = []
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i] as string
      const next = entries.find((e) => e.name === seg && e.mode === MODE_TREE)
      if (next === undefined || next.oid === EMPTY_TREE_OID) return ''
      const childTreeObj = await reader.readObject(next.oid)
      if (childTreeObj === undefined || childTreeObj.type !== 'tree') return ''
      entries = parseTree(childTreeObj.bytes)
      dirCounts.push({ dir: segments.slice(0, i + 1).join('/'), count: entries.length })
    }
    for (let i = dirCounts.length - 1; i >= 0; i--) {
      const item = dirCounts[i] as { readonly dir: string; readonly count: number }
      if (item.count > 1) return item.dir
    }
    return ''
  } catch {
    return ''
  }
}
