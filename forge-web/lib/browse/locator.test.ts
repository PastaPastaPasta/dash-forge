/**
 * objectLocator merge semantics — the reader half of fragmented index publication.
 *
 * A push publishes a locator over just the pack it stored (36 bytes per object ADDED, not a
 * whole-index republish per push — forge-core `RepoService::publish_push_locator`), so a repo
 * between repacks has several live fragments and the reader folds them. These pin the two
 * properties the fold has to have: total coverage, and rows that never move.
 *
 * Parity: forge-core `pack::ObjectLocator::merge` (same earliest-wins rule).
 */

import { describe, expect, it } from 'vitest'

import { serializeLocator, type IndexedObject } from './indexer'
import { FANOUT_LEN, ObjectLocator, offsetKey } from './locator'
import { RangedLocator } from './object-index'

const oid = (n: number): string => n.toString(16).padStart(40, '0')

function fragment(packRef: number, objects: readonly (readonly [number, number])[]): ObjectLocator {
  const rows: IndexedObject[] = objects.map(([n, offset]) => ({
    oidHex: oid(n),
    packRef,
    offset,
    length: 10 + n,
    deltaDepth: 0,
  }))
  return ObjectLocator.parse(serializeLocator(rows))
}

const bytes = (oidHex: string): Uint8Array =>
  Uint8Array.from((oidHex.match(/../g) ?? []).map((b) => parseInt(b, 16)))

describe('ObjectLocator.merge', () => {
  it('covers every fragment and keeps each row with its own pack', () => {
    const a = fragment(0, [
      [0x10, 100],
      [0x30, 300],
    ])
    const b = fragment(1, [
      [0x20, 200],
      [0x40, 400],
    ])
    const merged = ObjectLocator.merge([a, b])

    expect(merged.count).toBe(4)
    expect(merged.lookup(bytes(oid(0x10)))).toMatchObject({ packRef: 0, offset: 100 })
    expect(merged.lookup(bytes(oid(0x20)))).toMatchObject({ packRef: 1, offset: 200 })
    expect(merged.lookup(bytes(oid(0x30)))).toMatchObject({ packRef: 0, offset: 300 })
    expect(merged.lookup(bytes(oid(0x40)))).toMatchObject({ packRef: 1, offset: 400 })
    expect([...merged.packRefsCovered()].sort()).toEqual([0, 1])
  })

  it('keeps EVERY pack\'s row for a duplicated OID, and resolves to the lowest packRef', () => {
    // The same object is routinely stored in two packs (a push whose `have` set was
    // incomplete re-sends history an earlier pack already holds). Each copy's row is the
    // only record of THAT pack's address for it, and the OFS-base walk needs both — so the
    // fold must not collapse them. Lookup still answers with the lowest packRef, so which
    // pack an OID resolves to does not drift as fragments accumulate.
    const a = fragment(0, [[0x10, 100]])
    const b = fragment(1, [
      [0x10, 999],
      [0x20, 200],
    ])
    const merged = ObjectLocator.merge([a, b])

    expect(merged.count).toBe(3)
    expect(merged.lookup(bytes(oid(0x10)))).toMatchObject({ packRef: 0, offset: 100 })
    expect(merged.lookup(bytes(oid(0x20)))).toMatchObject({ packRef: 1, offset: 200 })
    // Pack 1's address for the duplicated object survives — this is the record the reader's
    // OFS-delta base walk resolves against, and an OID-keyed fold destroys it.
    const byOffset = merged.buildOffsetIndex()
    expect(byOffset.get(offsetKey(1, 999))).toMatchObject({ packRef: 1, offset: 999 })
    expect(byOffset.get(offsetKey(0, 100))).toMatchObject({ packRef: 0, offset: 100 })
  })

  it('is idempotent: folding in a fragment already covered changes nothing', () => {
    const a = fragment(0, [
      [0x10, 100],
      [0x30, 300],
    ])
    const b = fragment(1, [[0x20, 200]])
    const once = ObjectLocator.merge([a, b])
    const twice = ObjectLocator.merge([once, a, b])
    expect(twice.count).toBe(once.count)
    expect(twice.asBytes()).toEqual(once.asBytes())
    for (const n of [0x10, 0x20, 0x30]) {
      expect(twice.lookup(bytes(oid(n)))).toEqual(once.lookup(bytes(oid(n))))
    }
  })

  it('keeps rows sorted so the fanout binary search still finds every OID', () => {
    // Interleaved OIDs across fragments: a merge that simply concatenated would leave the
    // rows unsorted, and `lookup` — a binary search inside a fanout slice — would miss.
    const a = fragment(0, [
      [0x0102, 1],
      [0x0104, 2],
      [0x0106, 3],
    ])
    const b = fragment(1, [
      [0x0101, 4],
      [0x0103, 5],
      [0x0105, 6],
    ])
    const merged = ObjectLocator.merge([a, b])
    for (const n of [0x0101, 0x0102, 0x0103, 0x0104, 0x0105, 0x0106]) {
      expect(merged.lookup(bytes(oid(n))), `oid ${n.toString(16)}`).not.toBeNull()
    }
    // A reparse of the serialized bytes must agree — the fanout has to match the rows.
    const reparsed = ObjectLocator.parse(merged.asBytes())
    expect(reparsed.count).toBe(merged.count)
    expect(reparsed.lookup(bytes(oid(0x0105)))).toMatchObject({ packRef: 1 })
  })

  it('does not depend on the order the fragments are folded in', () => {
    // Keying rows by (oid, packRef) makes the fold order-independent — worth pinning,
    // because the reader and the writer arrive at their fragment lists by different routes
    // (a `$createdAt desc` query reversed, vs. a manifest scan) and must agree byte-for-byte.
    const a = fragment(0, [
      [0x10, 100],
      [0x30, 300],
    ])
    const b = fragment(1, [
      [0x10, 999],
      [0x20, 200],
    ])
    expect(ObjectLocator.merge([a, b]).asBytes()).toEqual(ObjectLocator.merge([b, a]).asBytes())
  })

  it('gives every row once, in order, whatever the sizes of the fragments', () => {
    let seed = 7
    const random = (n: number): number => (seed = (seed * 48_271) % 2_147_483_647) % n
    for (const sizes of [[400, 3, 1, 0, 12], [1, 300], [50, 50, 50], [0, 0], [2, 90, 1, 1, 1, 1, 200]]) {
      const packed = sizes.map((size, packRef) => {
        const held = new Set(Array.from({ length: size }, () => random(300)))
        return [...held].map((n) => [n, packRef * 1_000 + n] as const)
      })
      const parts = packed.map((objects, packRef) => fragment(packRef, objects))
      const all = packed.flatMap((objects, packRef) => objects.map(([n, offset]) => ({ oidHex: oid(n), packRef, offset, length: 10 + n, deltaDepth: 0 })))
      // The first fragment is there twice, as a pack indexed twice is.
      expect(ObjectLocator.merge([...parts, parts[0]!]).asBytes()).toEqual(serializeLocator(all))
    }
  })

  it('returns a single fragment unchanged', () => {
    const a = fragment(2, [[0x10, 100]])
    expect(ObjectLocator.merge([a])).toBe(a)
    expect([...a.packRefsCovered()]).toEqual([2])
  })
})

describe('a ranged lookup (RangedLocator)', () => {
  // The size-independent path: it never downloads the locator, it reads the fanout and the rows
  // around the OID. It must reach the SAME row as `ObjectLocator.lookup`: a merged locator holds
  // one row per pack for a duplicated OID, and a binary search can land on any of them, so it
  // needs the same walk-back to the lowest packRef.
  const ranged = (loc: ObjectLocator): RangedLocator => {
    const bytes = loc.asBytes()
    return RangedLocator.open(bytes.subarray(0, FANOUT_LEN), {
      sizeBytes: bytes.length,
      readRange: async (start, end) => bytes.slice(start, end),
      loadWhole: async () => bytes,
    }) as RangedLocator
  }

  it('agrees with lookup on a duplicated OID, whichever row the search lands on', async () => {
    // Three packs carry the same object, so the binary search over the group can land in
    // the middle. Only a walk-back gets back to packRef 0.
    const parts = [0, 1, 2].map((r) => fragment(r, [[0x10, 100 + r]]))
    const merged = ObjectLocator.merge(parts)
    expect(merged.count).toBe(3)

    const found = await ranged(merged).lookup(bytes(oid(0x10)))
    expect(found).toEqual(merged.lookup(bytes(oid(0x10))))
    expect(found).toMatchObject({ packRef: 0, offset: 100 })
  })

  it('still returns null for an absent OID', async () => {
    const merged = ObjectLocator.merge([fragment(0, [[0x10, 100]]), fragment(1, [[0x20, 200]])])
    expect(await ranged(merged).lookup(bytes(oid(0x30)))).toBeNull()
  })
})

describe('ObjectLocator.remapPacks', () => {
  // A fork reads its parent's index (QW-023): each parent packRef becomes the fork's position of
  // the same pack, and the rows of a pack the fork does not hold go.
  const parent = ObjectLocator.merge([
    fragment(0, [
      [0x10, 100],
      [0x30, 300],
    ]),
    fragment(1, [
      [0x10, 110],
      [0x20, 200],
    ]),
    fragment(2, [[0x40, 400]]),
  ])

  it('renumbers each row and keeps its address within the pack', () => {
    const fork = parent.remapPacks(
      new Map([
        [0, 1],
        [1, 0],
        [2, 2],
      ]),
    )
    expect(fork.count).toBe(5)
    // 0x10 sat in both packs: the swap changes which copy has the lowest packRef, and the rows
    // stay sorted by (oid, packRef), so lookup still finds it.
    expect(fork.lookup(bytes(oid(0x10)))).toMatchObject({ packRef: 0, offset: 110 })
    expect(fork.lookup(bytes(oid(0x20)))).toMatchObject({ packRef: 0, offset: 200 })
    expect(fork.lookup(bytes(oid(0x30)))).toMatchObject({ packRef: 1, offset: 300 })
    expect(fork.lookup(bytes(oid(0x40)))).toMatchObject({ packRef: 2, offset: 400 })
    expect(fork.buildOffsetIndex().get(offsetKey(1, 100))).toMatchObject({ packRef: 1, offset: 100 })
    // Round-trips as an artifact, so the fanout was rebuilt.
    expect(ObjectLocator.parse(fork.asBytes()).lookup(bytes(oid(0x30)))).toMatchObject({ packRef: 1 })
  })

  it("drops the rows of packs the map leaves out, so nothing outside the fork's packs resolves", () => {
    const fork = parent.remapPacks(new Map([[0, 0]]))
    expect([...fork.packRefsCovered()]).toEqual([0])
    expect(fork.lookup(bytes(oid(0x10)))).toMatchObject({ packRef: 0, offset: 100 })
    expect(fork.lookup(bytes(oid(0x20)))).toBeNull()
    expect(fork.lookup(bytes(oid(0x40)))).toBeNull()
  })

  it('returns the same locator for the identity map', () => {
    const same = parent.remapPacks(
      new Map([
        [0, 0],
        [1, 1],
        [2, 2],
      ]),
    )
    expect(same).toBe(parent)
  })
})
