import { describe, expect, it } from 'vitest'

import { BrowseReader, gitOidHex, MODE_GITLINK, MODE_TREE, ObjectLocator, type GitObject } from '../browse'
import { indexPacks, memoryPackSource, serializeLocator } from '../browse/indexer'
import { commitBytes } from '../merge/branch-commit'
import { missingFromClosure } from '../merge/verify'
import { MAX_TREE_DEPTH, MAX_TREE_ENTRY_NAME, parseCommit, parseTree, serializeTree, type TreeEntry } from '../view/git-objects'
import type { ObjectReader } from '../view/tree-nav'
import {
  applyTreeEdits,
  buildFileCommit,
  checkEditableBlob,
  decodeEditableText,
  EMPTY_TREE_OID,
  encodeEditableText,
  FileEditError,
  isNoOpEdit,
  MAX_EDIT_BYTES,
  pathConflictAtCommit,
  survivingParentDirAfterDelete,
  validateEditPath,
} from './file-commit'

const enc = (s: string): Uint8Array => new TextEncoder().encode(s)
const dec = (b: Uint8Array): string => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b)

const WHO = { name: 'Alice Example', email: 'alice@example.com', timestamp: 1_700_000_000, timezoneOffset: 0 }

/** In-memory Git object store for testing tree edits and pack round-trips. */
class MemoryRepo implements ObjectReader {
  readonly objects = new Map<string, GitObject>()

  put(type: GitObject['type'], bytes: Uint8Array): string {
    const oid = gitOidHex(type, bytes)
    this.objects.set(oid, { type, bytes })
    return oid
  }

  putBlob(content: string | Uint8Array): string {
    return this.put('blob', typeof content === 'string' ? enc(content) : content)
  }

  putTree(entries: readonly TreeEntry[]): string {
    return this.put('tree', serializeTree(entries))
  }

  putCommit(tree: string, parents: readonly string[], message: string): string {
    return this.put('commit', commitBytes(tree, parents, WHO, message))
  }

  async readObject(oidHex: string): Promise<GitObject> {
    const obj = this.objects.get(oidHex)
    if (!obj) throw new Error(`missing object ${oidHex}`)
    return obj
  }
}

/** Combine a base store with objects unpacked from a real serialized Git pack. */
async function readerWithPack(base: ObjectReader | null, packBytes: Uint8Array): Promise<{ reader: ObjectReader; packOids: Set<string> }> {
  const rows = await indexPacks([packBytes])
  const packReader = new BrowseReader(ObjectLocator.parse(serializeLocator(rows)), memoryPackSource([packBytes]))
  const packOids = new Set(rows.map((r) => r.oidHex))
  const reader: ObjectReader = {
    readObject: async (oid) => {
      if (packOids.has(oid)) return packReader.readObject(oid)
      if (base !== null) return base.readObject(oid)
      throw new Error(`missing object ${oid}`)
    },
  }
  return { reader, packOids }
}

/** Walk a tree to a flat map of `path -> { mode, oid, bytes }`. */
async function flattenTree(reader: ObjectReader, treeOid: string, prefix = ''): Promise<Map<string, { mode: number; oid: string; bytes: Uint8Array }>> {
  const out = new Map<string, { mode: number; oid: string; bytes: Uint8Array }>()
  const obj = await reader.readObject(treeOid)
  for (const e of parseTree(obj.bytes)) {
    const full = prefix ? `${prefix}/${e.name}` : e.name
    if (e.mode === MODE_TREE) {
      for (const [k, v] of await flattenTree(reader, e.oid, full)) out.set(k, v)
    } else {
      const blob = e.mode === MODE_GITLINK ? new Uint8Array(0) : (await reader.readObject(e.oid)).bytes
      out.set(full, { mode: e.mode, oid: e.oid, bytes: blob })
    }
  }
  return out
}

describe('validateEditPath', () => {
  it('accepts normal nested paths and regular dotfiles like .gitignore', () => {
    expect(validateEditPath('README.md')).toBeNull()
    expect(validateEditPath('src/lib/hello world.ts')).toBeNull()
    expect(validateEditPath('.gitignore')).toBeNull()
    expect(validateEditPath('docs/notes/.keep')).toBeNull()
  })

  it('rejects empty, leading/trailing slashes, empty segments, traversal, backslashes, and control chars', () => {
    expect(validateEditPath('')).not.toBeNull()
    expect(validateEditPath('/README.md')).not.toBeNull()
    expect(validateEditPath('src/')).not.toBeNull()
    expect(validateEditPath('src//a.ts')).not.toBeNull()
    expect(validateEditPath('.')).not.toBeNull()
    expect(validateEditPath('..')).not.toBeNull()
    expect(validateEditPath('a/../b')).not.toBeNull()
    expect(validateEditPath('a/./b')).not.toBeNull()
    expect(validateEditPath('a\\b.txt')).not.toBeNull()
    expect(validateEditPath('a\0b.txt')).not.toBeNull()
    expect(validateEditPath('a\nb.txt')).not.toBeNull()
    expect(validateEditPath('a\x7fb.txt')).not.toBeNull()
  })

  it('rejects .git lookalikes and special Git files (.gitmodules, .gitattributes)', () => {
    expect(validateEditPath('.git')).not.toBeNull()
    expect(validateEditPath('.GIT')).not.toBeNull()
    expect(validateEditPath('sub/.git/config')).not.toBeNull()
    expect(validateEditPath('git~1')).not.toBeNull()
    expect(validateEditPath('.git.')).not.toBeNull()
    expect(validateEditPath('.git\u200c')).not.toBeNull()
    expect(validateEditPath('.gitmodules')).not.toBeNull()
    expect(validateEditPath('nested/.GITMODULES')).not.toBeNull()
    expect(validateEditPath('.gitattributes')).not.toBeNull()
    expect(validateEditPath('sub/.gitattributes')).not.toBeNull()
  })

  it('rejects segments over MAX_TREE_ENTRY_NAME bytes and paths deeper than MAX_TREE_DEPTH', () => {
    expect(validateEditPath('a'.repeat(MAX_TREE_ENTRY_NAME))).toBeNull()
    expect(validateEditPath('a'.repeat(MAX_TREE_ENTRY_NAME + 1))).not.toBeNull()
    const deepOk = Array.from({ length: MAX_TREE_DEPTH }, () => 'a').join('/')
    const tooDeep = Array.from({ length: MAX_TREE_DEPTH + 1 }, () => 'a').join('/')
    expect(validateEditPath(deepOk)).toBeNull()
    expect(validateEditPath(tooDeep)).not.toBeNull()
  })
})

describe('text, encoding, and editability helpers', () => {
  it('round-trips LF, CRLF, and UTF-8 BOM without silently rewriting endings or dropping BOM', () => {
    const crlfBom = new Uint8Array([0xef, 0xbb, 0xbf, ...enc('line 1\r\nline 2\r\n')])
    const decoded = decodeEditableText(crlfBom)
    expect(decoded).toEqual({ text: 'line 1\nline 2\n', bom: true, lineEnding: 'crlf' })
    const reEncoded = encodeEditableText('line 1\nline 2 edited\n', decoded!)
    expect(reEncoded).toEqual(new Uint8Array([0xef, 0xbb, 0xbf, ...enc('line 1\r\nline 2 edited\r\n')]))
    expect(isNoOpEdit('a.txt', crlfBom, 'a.txt', encodeEditableText(decoded!.text, decoded!))).toBe(true)
    expect(isNoOpEdit('a.txt', crlfBom, 'b.txt', encodeEditableText(decoded!.text, decoded!))).toBe(false)
  })

  it('flags mixed line endings and normalizes textarea text to LF', () => {
    const mostlyCrlf = decodeEditableText(enc('a\r\nb\nc\r\n'))
    expect(mostlyCrlf).toEqual({ text: 'a\nb\nc\n', bom: false, lineEnding: 'crlf', mixedLineEndings: true })

    const mostlyLf = decodeEditableText(enc('a\nb\nc\r\n'))
    expect(mostlyLf).toEqual({ text: 'a\nb\nc\n', bom: false, lineEnding: 'lf', mixedLineEndings: true })

    const loneCr = decodeEditableText(enc('a\rb\n'))
    expect(loneCr).toEqual({ text: 'a\nb\n', bom: false, lineEnding: 'lf', mixedLineEndings: true })

    const crOnly = decodeEditableText(enc('a\rb\r'))
    expect(crOnly).toEqual({ text: 'a\nb\n', bom: false, lineEnding: 'lf', crOnlyLineEndings: true })
  })

  it('refuses binary (NUL), invalid UTF-8, > 1 MiB, symlinks, and submodules for text edit', () => {
    expect(checkEditableBlob(0o100644, new Uint8Array([0x61, 0x00, 0x62])).ok).toBe(false)
    expect(checkEditableBlob(0o100644, new Uint8Array([0xff, 0xfe])).ok).toBe(false)
    expect(checkEditableBlob(0o100644, new Uint8Array(MAX_EDIT_BYTES + 1).fill(0x61)).ok).toBe(false)
    expect(checkEditableBlob(0o120000, enc('target.txt')).ok).toBe(false)
    expect(checkEditableBlob(MODE_GITLINK, enc('sub')).ok).toBe(false)
    expect(checkEditableBlob(0o100755, enc('#!/bin/sh\necho hi\n')).ok).toBe(true)
    expect(checkEditableBlob(0o100644, new Uint8Array(0)).ok).toBe(true)
  })
})

describe('applyTreeEdits and buildFileCommit', () => {
  it('creates files inside auto-created nested directories and round-trips through writePack + indexPacks + missingFromClosure', async () => {
    const repo = new MemoryRepo()
    const readmeOid = repo.putBlob('# Hello\n')
    const rootTree = repo.putTree([{ mode: 0o100644, name: 'README.md', oid: readmeOid }])
    const baseTip = repo.putCommit(rootTree, [], 'Initial commit')

    const built = await buildFileCommit(repo, {
      baseTip,
      ops: [{ kind: 'put', path: 'src/nested/deep/file.ts', bytes: enc('export const x = 1\n') }],
      who: WHO,
      message: 'Create nested file',
    })

    expect(built.files).toEqual(['src/nested/deep/file.ts'])
    expect(await missingFromClosure(built.pack.bytes, built.commit, baseTip, repo)).toEqual([])

    const { reader } = await readerWithPack(repo, built.pack.bytes)
    const commit = parseCommit((await reader.readObject(built.commit)).bytes)
    expect(commit.parents).toEqual([baseTip])
    expect(commit.message).toBe('Create nested file\n')

    const files = await flattenTree(reader, commit.tree)
    expect([...files.keys()].sort()).toEqual(['README.md', 'src/nested/deep/file.ts'])
    expect(dec(files.get('src/nested/deep/file.ts')!.bytes)).toBe('export const x = 1\n')
    expect(files.get('src/nested/deep/file.ts')!.mode).toBe(0o100644)
  })

  it('edits an existing file while preserving executable mode 0o100755 and CRLF/BOM bytes', async () => {
    const repo = new MemoryRepo()
    const origBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...enc('#!/bin/sh\r\necho old\r\n')])
    const scriptOid = repo.putBlob(origBytes)
    const binTree = repo.putTree([{ mode: 0o100755, name: 'run.sh', oid: scriptOid }])
    const rootTree = repo.putTree([{ mode: MODE_TREE, name: 'bin', oid: binTree }])
    const baseTip = repo.putCommit(rootTree, [], 'Add script')

    const decoded = decodeEditableText(origBytes)!
    const nextBytes = encodeEditableText(decoded.text.replace('old', 'new'), decoded)

    const built = await buildFileCommit(repo, {
      baseTip,
      ops: [{ kind: 'put', path: 'bin/run.sh', bytes: nextBytes }],
      who: WHO,
      message: 'Update bin/run.sh',
    })

    expect(await missingFromClosure(built.pack.bytes, built.commit, baseTip, repo)).toEqual([])
    const { reader } = await readerWithPack(repo, built.pack.bytes)
    const commit = parseCommit((await reader.readObject(built.commit)).bytes)
    const files = await flattenTree(reader, commit.tree)
    expect(files.get('bin/run.sh')?.mode).toBe(0o100755)
    expect(files.get('bin/run.sh')?.bytes).toEqual(new Uint8Array([0xef, 0xbb, 0xbf, ...enc('#!/bin/sh\r\necho new\r\n')]))
  })

  it('renames a file, preserves executable mode, and prunes newly empty parent directories', async () => {
    const repo = new MemoryRepo()
    const scriptOid = repo.putBlob('#!/bin/sh\necho 1\n')
    const keepOid = repo.putBlob('keep\n')
    const leafTree = repo.putTree([{ mode: 0o100755, name: 'tool.sh', oid: scriptOid }])
    const oldTree = repo.putTree([{ mode: MODE_TREE, name: 'nested', oid: leafTree }])
    const rootTree = repo.putTree([
      { mode: 0o100644, name: 'README.md', oid: keepOid },
      { mode: MODE_TREE, name: 'old', oid: oldTree },
    ])
    const baseTip = repo.putCommit(rootTree, [], 'Base')

    const built = await buildFileCommit(repo, {
      baseTip,
      ops: [{ kind: 'move', oldPath: 'old/nested/tool.sh', newPath: 'scripts/tool.sh', bytes: enc('#!/bin/sh\necho 2\n') }],
      who: WHO,
      message: 'Move script',
    })

    expect(await missingFromClosure(built.pack.bytes, built.commit, baseTip, repo)).toEqual([])
    const { reader } = await readerWithPack(repo, built.pack.bytes)
    const commit = parseCommit((await reader.readObject(built.commit)).bytes)
    const rootEntries = parseTree((await reader.readObject(commit.tree)).bytes)
    expect(rootEntries.map((e) => e.name)).toEqual(['README.md', 'scripts'])
    const files = await flattenTree(reader, commit.tree)
    expect([...files.keys()].sort()).toEqual(['README.md', 'scripts/tool.sh'])
    expect(files.get('scripts/tool.sh')?.mode).toBe(0o100755)
    expect(dec(files.get('scripts/tool.sh')!.bytes)).toBe('#!/bin/sh\necho 2\n')
  })

  it('deletes the last file in nested directories and produces the canonical empty tree', async () => {
    const repo = new MemoryRepo()
    const blobOid = repo.putBlob('only file\n')
    const subTree = repo.putTree([{ mode: 0o100644, name: 'only.txt', oid: blobOid }])
    const rootTree = repo.putTree([{ mode: MODE_TREE, name: 'dir', oid: subTree }])
    const baseTip = repo.putCommit(rootTree, [], 'Add only file')

    const built = await buildFileCommit(repo, {
      baseTip,
      ops: [{ kind: 'delete', path: 'dir/only.txt' }],
      who: WHO,
      message: 'Delete dir/only.txt',
    })

    expect(built.tree).toBe(EMPTY_TREE_OID)
    expect(await missingFromClosure(built.pack.bytes, built.commit, baseTip, repo)).toEqual([])
    const { reader } = await readerWithPack(repo, built.pack.bytes)
    const commit = parseCommit((await reader.readObject(built.commit)).bytes)
    expect(commit.tree).toBe(EMPTY_TREE_OID)
    expect(parseTree((await reader.readObject(commit.tree)).bytes)).toEqual([])
  })

  it('allows deleting binary files and symlinks', async () => {
    const repo = new MemoryRepo()
    const binOid = repo.putBlob(new Uint8Array([0, 1, 2, 3]))
    const linkOid = repo.putBlob('README.md')
    const keepOid = repo.putBlob('hi\n')
    const rootTree = repo.putTree([
      { mode: 0o100644, name: 'README.md', oid: keepOid },
      { mode: 0o100644, name: 'blob.bin', oid: binOid },
      { mode: 0o120000, name: 'link', oid: linkOid },
    ])
    const baseTip = repo.putCommit(rootTree, [], 'Base')

    const built = await buildFileCommit(repo, {
      baseTip,
      ops: [
        { kind: 'delete', path: 'blob.bin' },
        { kind: 'delete', path: 'link' },
      ],
      who: WHO,
      message: 'Delete binary and symlink',
    })
    expect(await missingFromClosure(built.pack.bytes, built.commit, baseTip, repo)).toEqual([])
    const { reader } = await readerWithPack(repo, built.pack.bytes)
    const files = await flattenTree(reader, built.tree)
    expect([...files.keys()]).toEqual(['README.md'])
  })

  it('builds a valid root commit with no parents on an empty repository', async () => {
    const built = await buildFileCommit(null, {
      baseTip: null,
      ops: [{ kind: 'put', path: 'README.md', bytes: enc('# Brand new repo\n') }],
      who: WHO,
      message: 'Initial commit',
    })

    const emptyBase: ObjectReader = {
      readObject: async () => {
        throw new Error('should not read from empty base')
      },
    }
    expect(await missingFromClosure(built.pack.bytes, built.commit, '', emptyBase)).toEqual([])

    const { reader } = await readerWithPack(null, built.pack.bytes)
    const commit = parseCommit((await reader.readObject(built.commit)).bytes)
    expect(commit.parents).toEqual([])
    expect(commit.message).toBe('Initial commit\n')
    const files = await flattenTree(reader, commit.tree)
    expect([...files.keys()]).toEqual(['README.md'])
    expect(dec(files.get('README.md')!.bytes)).toBe('# Brand new repo\n')
  })

  it('rejects file-vs-directory collisions in both directions', async () => {
    const repo = new MemoryRepo()
    const fileOid = repo.putBlob('hi\n')
    const subTree = repo.putTree([{ mode: 0o100644, name: 'inner.txt', oid: fileOid }])
    const rootTree = repo.putTree([
      { mode: 0o100644, name: 'plain', oid: fileOid },
      { mode: MODE_TREE, name: 'folder', oid: subTree },
    ])

    // File exists at intermediate segment `plain`
    await expect(
      applyTreeEdits(repo, rootTree, [{ kind: 'put', path: 'plain/child.txt', bytes: enc('x') }]),
    ).rejects.toThrow(FileEditError)

    // Directory exists at leaf `folder`
    await expect(
      applyTreeEdits(repo, rootTree, [{ kind: 'put', path: 'folder', bytes: enc('x') }]),
    ).rejects.toThrow(FileEditError)
  })

  it('refuses overwriting an existing file on createOnly put and move, and detects conflicts via pathConflictAtCommit', async () => {
    const repo = new MemoryRepo()
    const aOid = repo.putBlob('alpha\n')
    const bOid = repo.putBlob('#!/bin/sh\necho beta\n')
    const nestedOid = repo.putBlob('nested\n')
    const dirTree = repo.putTree([{ mode: 0o100644, name: 'nested.txt', oid: nestedOid }])
    const rootTree = repo.putTree([
      { mode: 0o100644, name: 'a.txt', oid: aOid },
      { mode: 0o100755, name: 'b.sh', oid: bOid },
      { mode: MODE_TREE, name: 'dir', oid: dirTree },
    ])
    const baseTip = repo.putCommit(rootTree, [], 'Base commit')

    // createOnly rejects overwriting an existing regular or executable file
    await expect(
      applyTreeEdits(repo, rootTree, [{ kind: 'put', path: 'b.sh', bytes: enc('clobber'), mode: 0o100644, createOnly: true }]),
    ).rejects.toThrow(/already exists/)

    // move rejects overwriting another existing file or folder
    await expect(
      applyTreeEdits(repo, rootTree, [{ kind: 'move', oldPath: 'a.txt', newPath: 'b.sh', bytes: enc('moved') }]),
    ).rejects.toThrow(/already exists/)
    await expect(
      applyTreeEdits(repo, rootTree, [{ kind: 'move', oldPath: 'a.txt', newPath: 'dir', bytes: enc('moved') }]),
    ).rejects.toThrow(/folder exists/)

    // move to a free path succeeds
    const moved = await applyTreeEdits(repo, rootTree, [{ kind: 'move', oldPath: 'a.txt', newPath: 'c.txt' }])
    const movedRoot = moved.written.find((o) => gitOidHex(o.type, o.bytes) === moved.rootTree)!
    expect(parseTree(movedRoot.bytes).map((e) => e.name).sort()).toEqual(['b.sh', 'c.txt', 'dir'])

    // pathConflictAtCommit mirrors all three conflict classes and clears on free paths
    expect(await pathConflictAtCommit(repo, baseTip, 'a.txt')).toBe('A file named a.txt already exists.')
    expect(await pathConflictAtCommit(repo, baseTip, 'dir')).toBe('Cannot write dir because a folder exists at that path.')
    expect(await pathConflictAtCommit(repo, baseTip, 'a.txt/child.txt')).toBe(
      'Cannot use a.txt as a folder because a file already exists there.',
    )
    expect(await pathConflictAtCommit(repo, baseTip, 'a.txt/child.txt', 'a.txt')).toBeNull()
    expect(await pathConflictAtCommit(repo, baseTip, 'dir/fresh.txt')).toBeNull()
    expect(await pathConflictAtCommit(repo, baseTip, 'src/')).toBeNull()
    expect(await pathConflictAtCommit(repo, null, 'a.txt')).toBeNull()
  })

  it('validates original tree bytes with checkTree before decoding entry names', async () => {
    const repo = new MemoryRepo()
    const okOid = repo.putBlob('ok\n')
    const oidBytes = new Uint8Array(20).fill(0x11)
    const header = enc('100644 ')
    // Non-UTF-8 byte 0xff in sibling entry name
    const badEntry = new Uint8Array([...header, 0x62, 0xff, 0x00, ...oidBytes])
    const goodTree = serializeTree([{ mode: 0o100644, name: 'README.md', oid: okOid }])
    const badTreeBytes = new Uint8Array([...goodTree, ...badEntry])
    const badTreeOid = repo.put('tree', badTreeBytes)

    await expect(
      applyTreeEdits(repo, badTreeOid, [{ kind: 'put', path: 'README.md', bytes: enc('edited\n') }]),
    ).rejects.toThrow(FileEditError)
  })

  it('finds the deepest surviving ancestor directory after deleting a file', async () => {
    const repo = new MemoryRepo()
    const f1 = repo.putBlob('1')
    const f2 = repo.putBlob('2')
    const onlyTree = repo.putTree([{ mode: 0o100644, name: 'only.txt', oid: f1 }])
    const sharedTree = repo.putTree([
      { mode: 0o100644, name: 'a.txt', oid: f1 },
      { mode: 0o100644, name: 'b.txt', oid: f2 },
    ])
    const docsTree = repo.putTree([
      { mode: MODE_TREE, name: 'empty-soon', oid: onlyTree },
      { mode: 0o100644, name: 'keep.md', oid: f2 },
    ])
    const loneNested = repo.putTree([{ mode: MODE_TREE, name: 'inner', oid: onlyTree }])
    const rootTree = repo.putTree([
      { mode: MODE_TREE, name: 'docs', oid: docsTree },
      { mode: MODE_TREE, name: 'lone', oid: loneNested },
      { mode: MODE_TREE, name: 'shared', oid: sharedTree },
    ])
    const tip = repo.putCommit(rootTree, [], 'Base')

    expect(await survivingParentDirAfterDelete(repo, tip, 'shared/a.txt')).toBe('shared')
    expect(await survivingParentDirAfterDelete(repo, tip, 'docs/empty-soon/only.txt')).toBe('docs')
    expect(await survivingParentDirAfterDelete(repo, tip, 'lone/inner/only.txt')).toBe('')
    expect(await survivingParentDirAfterDelete(repo, tip, 'README.md')).toBe('')
  })
})
