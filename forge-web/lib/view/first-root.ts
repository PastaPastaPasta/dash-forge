/**
 * A branch's file list from its last push alone, for the repo home's first paint.
 *
 * Browsing needs every pack record and the whole index: for a repo with hundreds of pushes, seconds
 * of reads on a phone. The list itself is two objects, the tip commit and its root tree, and the
 * push that moved the branch stored both. So the newest few records, that push's own small index and
 * a slice of its pack are enough. Each object is checked against the proved tip like any other read;
 * anything unexpected answers null, and the page waits for the full index as before.
 */

import type { EvoSDK } from '@dashevo/evo-sdk'

import { BrowseReader, type ObjectLocator, type PackSource } from '../browse'
import { PACK_KIND } from '../constants'
import { packsOfKind, readNewestManifests, type PackManifest } from '../repo/packs'
import type { RepoRef } from '../repo/contract'
import { preconnectNodes } from '../sdk/node-set'
import { artifactRangeFetch, convertedReads, wholeFragment } from './browse-source'
import type { CommitObject, TreeEntry } from './git-objects'
import { readGateways } from './storage-status'
import { commitRootTree, readTree } from './tree-nav'

/** Newest records read: a push adds a pack and its index, and a merge or release one more. */
const NEWEST_RECORDS = 12
/** Indexes looked in for the tip (the newest push may have moved another branch). */
const INDEXES_TRIED = 3
/** A larger index is a whole repo's: reading it is what this list goes ahead of. */
const INDEX_MAX_BYTES = 128 * 1024
/** How long the records read for a page answer it. */
const FRESH_MS = 20_000

export interface FirstRoot {
  readonly tip: string
  readonly commit: CommitObject
  readonly entries: TreeEntry[]
  /** Reads the last push's objects only. */
  readonly reader: BrowseReader
}

interface PushIndex {
  readonly locator: ObjectLocator
  readonly packs: PackSource
}

/**
 * The pack `packRef` of `fragment` names, from the newest packs alone. A fragment numbers every pack
 * stored before it and indexes the last of them, so its highest `packRef` is the newest such pack.
 * A list missing some packs could only name a wrong one, whose bytes then fail their hash check.
 */
function packsOf(sdk: EvoSDK, repo: RepoRef, manifests: readonly PackManifest[], fragment: PackManifest, locator: ObjectLocator): PackSource | null {
  const packs = packsOfKind(manifests, PACK_KIND.GIT_PACK, { createdAt: fragment.createdAt, id: fragment.documentId })
  const newest = packs.findLastIndex((p) => p.objectCount > 0)
  const top = Math.max(-1, ...locator.packRefsCovered())
  if (newest < 0 || top < 0) return null
  const packAt = (packRef: number): PackManifest | undefined => packs[newest - (top - packRef)]
  return {
    fetchRange: async (packRef, start, end, copy) => {
      const pack = packAt(packRef)
      if (pack === undefined || end > pack.sizeBytes) throw new Error('not among the newest packs')
      return artifactRangeFetch(sdk, repo, pack)(start, end, copy)
    },
    copyCount: (packRef) => packAt(packRef)?.copies?.length ?? 1,
    sizeOf: (packRef) => packAt(packRef)?.sizeBytes,
  }
}

async function readPushIndexes(sdk: EvoSDK, repo: RepoRef): Promise<readonly Promise<PushIndex | null>[]> {
  const manifests = await readNewestManifests(sdk, repo, NEWEST_RECORDS)
  const fragments = packsOfKind(manifests, PACK_KIND.OBJECT_LOCATOR).filter((f) => !f.superseded)
  // A repo with one index reads it at once anyway.
  if (manifests.length < NEWEST_RECORDS && fragments.length < 2) return []
  return fragments
    .slice(-INDEXES_TRIED)
    .reverse()
    .filter((f) => f.sizeBytes <= INDEX_MAX_BYTES)
    .map(async (f) => {
      const locator = await wholeFragment(sdk, repo, f, `first:${repo.repoId}`)
      const packs = packsOf(sdk, repo, manifests, f, locator)
      return packs === null ? null : { locator, packs }
    })
    .map((p) => p.catch(() => null))
}

const reads = new Map<string, { readonly at: number; readonly indexes: Promise<readonly Promise<PushIndex | null>[]> }>()

function pushIndexes(sdk: EvoSDK, repo: RepoRef): Promise<readonly Promise<PushIndex | null>[]> {
  const held = reads.get(repo.repoId)
  if (held !== undefined && Date.now() - held.at < FRESH_MS) return held.indexes
  const indexes = readPushIndexes(sdk, repo).catch(() => [])
  reads.clear()
  reads.set(repo.repoId, { at: Date.now(), indexes })
  return indexes
}

/** Whether `repo`'s list can be read this way: a public repo's whose packs were never sealed. */
function plain(repo: RepoRef): boolean {
  return repo.visibility === 'public' && repo.session === undefined && convertedReads(repo) === null
}

/** Start the reads {@link loadFirstRoot} needs before the branch's tip is known. */
export function prepareFirstRoot(sdk: EvoSDK, repo: RepoRef): void {
  if (!plain(repo)) return
  preconnectNodes(readGateways().slice(0, 1).map((g) => new URL(g).origin))
  void pushIndexes(sdk, repo)
}

/** The root of commit `tip` from the last push that stored it, or null when the full index is needed. */
export async function loadFirstRoot(sdk: EvoSDK, repo: RepoRef, tip: string): Promise<FirstRoot | null> {
  if (!plain(repo)) return null
  for (const reading of await pushIndexes(sdk, repo)) {
    const index = await reading
    if (index === null) continue
    const reader = new BrowseReader(index.locator, index.packs)
    if ((await reader.locate(tip)) === null) continue
    try {
      const { commit, tree } = await commitRootTree(reader, tip)
      return { tip, commit, entries: await readTree(reader, tree), reader }
    } catch {
      return null
    }
  }
  return null
}

/** Test hook: forget what was read. */
export function resetFirstRoot(): void {
  reads.clear()
}
