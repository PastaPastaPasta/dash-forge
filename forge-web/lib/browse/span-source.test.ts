/** spanSource: one fetch per span, ranges outside it exact, release, and the fallbacks. */

import { zlibSync } from 'fflate'
import { describe, expect, it } from 'vitest'

import { indexPacks, serializeLocator } from './indexer'
import { ObjectLocator } from './locator'
import { gitOidHex } from './pack'
import { T_BLOB, concat, objHeader, packFrame } from './pack-fixtures'
import { BrowseReader, spanSource, type PackSource } from './reader'

function source(size: number, copies = 1): PackSource & { calls: [number, number, number | undefined][]; fail: Error | null } {
  const pack = Uint8Array.from({ length: size }, (_, i) => i % 251)
  const s = {
    calls: [] as [number, number, number | undefined][],
    fail: null as Error | null,
    fetchRange: async (_ref: number, start: number, end: number, copy?: number) => {
      s.calls.push([start, end, copy])
      if (s.fail !== null && end - start > 20) throw s.fail
      return pack.subarray(start, end)
    },
    copyCount: () => copies,
    sizeOf: () => size,
  }
  return s
}

const expected = (start: number, end: number): number[] => Array.from({ length: end - start }, (_, i) => (start + i) % 251)

describe('spanSource', () => {
  it('serves every range inside a span from one fetch, and others exactly', async () => {
    const inner = source(1000)
    const ss = spanSource(inner, [
      { packRef: 0, start: 100, end: 300 },
      { packRef: 0, start: 500, end: 600 },
    ])
    for (const [a, b] of [[100, 120], [150, 300], [120, 150]] as const) expect([...(await ss.fetchRange(0, a, b))]).toEqual(expected(a, b))
    expect([...(await ss.fetchRange(0, 290, 310))]).toEqual(expected(290, 310))
    expect([...(await ss.fetchRange(0, 520, 530))]).toEqual(expected(520, 530))
    expect(inner.calls).toEqual([
      [100, 300, undefined],
      [290, 310, undefined],
      [500, 600, undefined],
    ])
  })

  it('fetches a span once: after it is released, a range in it is read exactly', async () => {
    const inner = source(1000)
    const ss = spanSource(inner, [{ packRef: 0, start: 0, end: 100 }])
    await ss.fetchRange(0, 0, 10)
    await ss.fetchRange(0, 0, 10, 0)
    expect(inner.calls).toHaveLength(1)
    ss.release(0)
    expect([...(await ss.fetchRange(0, 10, 20))]).toEqual(expected(10, 20))
    expect(inner.calls).toEqual([
      [0, 100, undefined],
      [10, 20, undefined],
    ])
  })

  it('reads a span per copy of a pack with several', async () => {
    const inner = source(1000, 2)
    const ss = spanSource(inner, [{ packRef: 0, start: 0, end: 100 }])
    await ss.fetchRange(0, 0, 10, 0)
    await ss.fetchRange(0, 10, 20, 1)
    await ss.fetchRange(0, 20, 30, 1)
    expect(inner.calls).toEqual([
      [0, 100, 0],
      [0, 100, 1],
    ])
  })

  it('falls back to the exact range when a span fails, but not during an outage', async () => {
    const inner = source(1000)
    inner.fail = new Error('span refused')
    const ss = spanSource(inner, [{ packRef: 0, start: 0, end: 100 }])
    expect([...(await ss.fetchRange(0, 5, 9))]).toEqual(expected(5, 9))
    // A span that failed is not asked for again.
    expect([...(await ss.fetchRange(0, 50, 60))]).toEqual(expected(50, 60))
    expect(inner.calls).toEqual([
      [0, 100, undefined],
      [5, 9, undefined],
      [50, 60, undefined],
    ])
    const down = source(1000)
    down.fail = Object.assign(new TypeError('Failed to fetch'), { transport: true })
    const offline = spanSource(down, [{ packRef: 0, start: 0, end: 100 }])
    await expect(offline.fetchRange(0, 5, 9)).rejects.toThrow()
    expect(down.calls).toEqual([[0, 100, undefined]])
  })

  it('lets a reader read many blobs of a pack in one fetch, each hash-checked', async () => {
    const texts = Array.from({ length: 12 }, (_, i) => new TextEncoder().encode(`file ${i}\n`.repeat(i + 1)))
    const pack = packFrame(...texts.map((t) => concat(objHeader(T_BLOB, t.length), zlibSync(t))))
    const objects = await indexPacks([pack])
    const calls: [number, number][] = []
    const packs: PackSource = {
      fetchRange: async (_ref, start, end) => (calls.push([start, end]), pack.subarray(start, end)),
      sizeOf: () => pack.length,
    }
    const reader = new BrowseReader(ObjectLocator.parse(serializeLocator(objects)), packs)
    const oids = texts.map((t) => gitOidHex('blob', t))
    const entries = await Promise.all(oids.map((o) => reader.locate(o)))
    const start = Math.min(...entries.map((e) => e?.offset ?? 0))
    const end = Math.max(...entries.map((e) => (e?.offset ?? 0) + (e?.length ?? 0)))
    const walker = reader.forSpans([{ packRef: 0, start, end }])
    const read = await Promise.all(oids.map((o) => walker.readObject(o)))
    expect(read.map((o) => o.type)).toEqual(texts.map(() => 'blob'))
    expect(read.map((o) => new TextDecoder().decode(o.bytes))).toEqual(texts.map((t) => new TextDecoder().decode(t)))
    expect(calls).toEqual([[start, end]])
  })
})
