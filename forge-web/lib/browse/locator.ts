/**
 * objectLocator reader — the git-MIDX analog (`forge-v2.md` §4, S0.5).
 *
 * Read-side port of `crates/forge-core/src/pack/locator.rs`. Layout:
 *   fanout(256 × u32 BE) || rows
 *   row = oid(20) || packRef(u16 BE) || offset(5 BE) || length(u32 BE)
 *          || deltaChainSpan(u32 BE) || deltaHint(u8)   = 36 B/object, fixed stride
 *
 * A lookup is the fanout header plus one ~1/256 slice: binary-search within the slice.
 * The whole point is size-independent single-object access — either from a fully-fetched
 * locator ({@link ObjectLocator.parse}) or via ranged reads (`object-index.ts` `RangedLocator`).
 */

export const OID_LEN = 20
/** Fixed row width of the locator, in bytes. */
export const LOCATOR_ROW_LEN = OID_LEN + 2 + 5 + 4 + 4 + 1 // 36
/** Byte length of the fanout header (256 cumulative u32 counts). */
export const FANOUT_LEN = 256 * 4
/** Span at or below which a single contiguous ranged read is advised (≈ 64 KiB). */
export const SPAN_SINGLE_READ_THRESHOLD = 64 * 1024
/** Sentinel deltaChainSpan meaning "not a single contiguous range — walk each base". */
export const SPAN_SENTINEL = 0xffffffff

const OFF_PACKREF = OID_LEN
const OFF_OFFSET = OFF_PACKREF + 2
const OFF_LENGTH = OFF_OFFSET + 5
const OFF_SPAN = OFF_LENGTH + 4
const OFF_HINT = OFF_SPAN + 4

/** One decoded locator row. */
export interface LocatorEntry {
  /** Index into the manifest's pack list. */
  readonly packRef: number
  /** Byte offset of the object within its pack. */
  readonly offset: number
  /** On-disk object length. */
  readonly length: number
  /** Contiguous span covering the object and its whole (contiguous) delta chain. */
  readonly deltaChainSpan: number
  /** Delta chain depth hint (0 = non-delta base). */
  readonly deltaDepth: number
}

/**
 * Whether a single contiguous span read is advised: span within threshold and not the
 * non-contiguous sentinel. Blobs almost always qualify; deep-delta trees do not and take
 * the per-base walk keyed off {@link LocatorEntry.deltaDepth}.
 */
export function singleReadAdvised(e: LocatorEntry): boolean {
  return e.deltaChainSpan !== SPAN_SENTINEL && e.deltaChainSpan <= SPAN_SINGLE_READ_THRESHOLD
}

function u32be(buf: Uint8Array, at: number): number {
  return (
    (((buf[at] as number) << 24) |
      ((buf[at + 1] as number) << 16) |
      ((buf[at + 2] as number) << 8) |
      (buf[at + 3] as number)) >>>
    0
  )
}

function u16be(buf: Uint8Array, at: number): number {
  return ((buf[at] as number) << 8) | (buf[at + 1] as number)
}

function u40be(buf: Uint8Array, at: number): number {
  // 5-byte big-endian; safe as a JS number (< 2^53).
  let v = 0
  for (let i = 0; i < 5; i++) v = v * 256 + (buf[at + i] as number)
  return v
}

/** Compare the OID of the row at byte `rowStart` of `row` with `oid` (both 20 bytes). */
export function compareOid(row: Uint8Array, rowStart: number, oid: Uint8Array): number {
  for (let i = 0; i < OID_LEN; i++) {
    const a = row[rowStart + i] as number
    const b = oid[i] as number
    if (a !== b) return a < b ? -1 : 1
  }
  return 0
}

function decodeRow(buf: Uint8Array, rowStart: number): LocatorEntry {
  return {
    packRef: u16be(buf, rowStart + OFF_PACKREF),
    offset: u40be(buf, rowStart + OFF_OFFSET),
    length: u32be(buf, rowStart + OFF_LENGTH),
    deltaChainSpan: u32be(buf, rowStart + OFF_SPAN),
    deltaDepth: buf[rowStart + OFF_HINT] as number,
  }
}

/** Key of {@link ObjectLocator.buildOffsetIndex}: an object's `(packRef, offset)` address. */
export function offsetKey(packRef: number, offset: number): string {
  return `${packRef}:${offset}`
}

/** A fully-fetched, parsed objectLocator held in memory for repeated lookups. */
export class ObjectLocator {
  private constructor(
    private readonly bytes: Uint8Array,
    /** Number of rows. */
    readonly count: number,
  ) {}

  /** Parse a serialized locator (`fanout || rows`) for reading. */
  static parse(bytes: Uint8Array): ObjectLocator {
    if (bytes.length < FANOUT_LEN) throw new Error('locator shorter than fanout')
    const count = u32be(bytes, 255 * 4)
    if (bytes.length !== FANOUT_LEN + count * LOCATOR_ROW_LEN) {
      throw new Error('locator length inconsistent with fanout')
    }
    return new ObjectLocator(bytes, count)
  }

  /**
   * Merge published index fragments into one locator — the reader half of fragmented index
   * publication.
   *
   * A push publishes a locator over just the pack it stored (36 bytes per object ADDED,
   * rather than republishing the whole index on every push — forge-core
   * `RepoService::publish_push_locator`), so a repo between repacks has several live
   * fragments and a reader must fold them. Parity: forge-core `pack::ObjectLocator::merge`.
   *
   * **Rows are keyed by `(oid, packRef)`, not by `oid`.** An object routinely sits in more
   * than one live pack — a push whose `have` set was incomplete re-sends history an earlier
   * pack already holds — and each copy's row is the only record of that pack's address for
   * it. This locator is not just an OID map: {@link buildOffsetIndex} is built from these
   * rows and {@link BrowseReader} resolves an `OFS_DELTA` base by `(packRef, offset)`, where
   * the base of an object in pack N is always in pack N. Dropping the pack-N row because
   * pack 0 also carried the object leaves every delta in pack N that uses it unreadable —
   * and coverage checks cannot see it, because the surviving rows still name both packs.
   * So every copy is kept and only exact `(oid, packRef)` duplicates collapse, which keeps
   * the fold idempotent. {@link lookup} returns the lowest-`packRef` copy, so which pack an
   * OID resolves to does not change as fragments accumulate.
   *
   * Sound only when the fragments share a `packRef` space (or index prefixes of one).
   * `locatorPackSpace` defines that space and `loadBrowseContext` checks the fragments
   * cover it before trusting the result.
   */
  static merge(parts: readonly ObjectLocator[]): ObjectLocator {
    if (parts.length === 1) return parts[0] as ObjectLocator
    const all = (from: number, to: number): Uint8Array => {
      if (to - from === 0) return new Uint8Array(0)
      if (to - from === 1) return (parts[from] as ObjectLocator).bytes.subarray(FANOUT_LEN)
      const mid = (from + to) >>> 1
      return mergeRuns(all(from, mid), all(mid, to))
    }
    return ObjectLocator.fromSortedRows(all(0, parts.length))
  }

  /**
   * Assemble `fanout || rows` from rows already in `(oid, packRef)` order, one after the other; of
   * rows with the same `(oid, packRef)` (the same pack indexed twice) the first is kept.
   */
  private static fromSortedRows(rows: Uint8Array): ObjectLocator {
    const bytes = new Uint8Array(FANOUT_LEN + rows.length)
    const counts = new Uint32Array(256)
    let end = FANOUT_LEN
    // Copied a run at a time: a repeat ends the run before it.
    let run = 0
    for (let at = 0; at < rows.length; at += LOCATOR_ROW_LEN) {
      if (at > 0 && compareKeys(rows, at - LOCATOR_ROW_LEN, rows, at) === 0) {
        bytes.set(rows.subarray(run, at), end)
        end += at - run
        run = at + LOCATOR_ROW_LEN
        continue
      }
      counts[rows[at] as number] = (counts[rows[at] as number] as number) + 1
    }
    bytes.set(rows.subarray(run), end)
    end += rows.length - run
    const view = new DataView(bytes.buffer)
    let cum = 0
    for (let b = 0; b < 256; b++) {
      cum += counts[b] as number
      view.setUint32(b * 4, cum, false)
    }
    return new ObjectLocator(end === bytes.length ? bytes : bytes.slice(0, end), cum)
  }

  /** The serialized `fanout || rows` bytes. Parity: forge-core `ObjectLocator::as_bytes`. */
  asBytes(): Uint8Array {
    return this.bytes
  }

  /**
   * This locator in another `packRef` space: each row's `packRef` replaced by `map`'s, and the
   * rows of a pack `map` leaves out dropped. Sound because a row addresses bytes WITHIN a pack
   * (`offset`, `length`, the delta span all stay the same), and a pack is the same bytes wherever
   * it is listed: a fork reads its parent's index this way (QW-023), each parent `packRef`
   * mapped to the fork's position of the same `packHash`. `map` must be one-to-one.
   */
  remapPacks(map: ReadonlyMap<number, number>): ObjectLocator {
    const rows: Uint8Array[] = []
    // An order-preserving map keeps the (oid, packRef) order, so no sort is needed.
    let sorted = true
    let identity = true
    for (let i = 0; i < this.count; i++) {
      const row = this.row(i)
      const from = u16be(row, OFF_PACKREF)
      const to = map.get(from)
      if (to === undefined) {
        identity = false
        continue
      }
      if (to !== from) identity = false
      const out = row.slice()
      out[OFF_PACKREF] = (to >> 8) & 0xff
      out[OFF_PACKREF + 1] = to & 0xff
      const prev = rows[rows.length - 1]
      if (prev !== undefined && compareBytes(prev, out, OID_LEN + 2) > 0) sorted = false
      rows.push(out)
    }
    if (identity) return this
    if (!sorted) rows.sort((a, b) => compareBytes(a, b, OID_LEN + 2))
    const joined = new Uint8Array(rows.length * LOCATOR_ROW_LEN)
    rows.forEach((r, i) => joined.set(r, i * LOCATOR_ROW_LEN))
    return ObjectLocator.fromSortedRows(joined)
  }

  /** {@link packRefsCovered}, scanned once (the rows never change). */
  private covered: ReadonlySet<number> | undefined

  /** The distinct `packRef`s this locator indexes — what a coverage check compares. */
  packRefsCovered(): ReadonlySet<number> {
    if (this.covered !== undefined) return this.covered
    const refs = new Set<number>()
    for (let i = 0; i < this.count; i++) {
      refs.add(u16be(this.bytes, this.rowStart(i) + OID_LEN))
    }
    this.covered = refs
    return refs
  }

  /** One row's raw bytes (a view into the backing buffer — never mutated). */
  private row(i: number): Uint8Array {
    const start = this.rowStart(i)
    return this.bytes.subarray(start, start + LOCATOR_ROW_LEN)
  }

  /**
   * Build a `"packRef:offset" → entry` index over every row — the reverse map the
   * per-base delta walk needs to resolve an OFS base (referenced by pack offset, not
   * OID). Keyed by pack AND offset: different packs routinely store objects at the same
   * offset (every pack's first object sits at 12), so a bare-offset key collides the
   * moment a locator spans more than one pack. O(rows); used only on the deep-delta
   * fallback, and only when the full locator is in memory.
   */
  buildOffsetIndex(): Map<string, LocatorEntry> {
    const map = new Map<string, LocatorEntry>()
    for (let i = 0; i < this.count; i++) {
      const start = this.rowStart(i)
      const e = decodeRow(this.bytes, start)
      map.set(offsetKey(e.packRef, e.offset), e)
    }
    return map
  }

  private fanout(byte: number): number {
    return u32be(this.bytes, byte * 4)
  }

  private rowStart(i: number): number {
    return FANOUT_LEN + i * LOCATOR_ROW_LEN
  }

  /**
   * The distinct OIDs (hex) that start with `prefix` (hex digits, any length ≥ 2, odd allowed),
   * in OID order, at most `limit` of them — git's short-id lookup over a pack index. The
   * fanout narrows it to the first byte's slice; the rows are sorted, so the matches are one
   * contiguous run found by binary search.
   */
  findByPrefix(prefix: string, limit = 2): string[] {
    const low = prefixLow(prefix)
    return low === null ? [] : rowsWithPrefix(this.bucketRows(low[0] as number), prefix, limit)
  }

  /**
   * Look up an object: read the fanout, take the one 1/256 slice for the OID's first
   * byte, and binary-search it. Returns `null` if absent.
   */
  lookup(oid: Uint8Array): LocatorEntry | null {
    if (oid.length !== OID_LEN) return null
    return searchRows(this.bucketRows(oid[0] as number), oid)
  }

  /** The rows whose OID starts with byte `b`: one contiguous run, the fanout's slice for it. */
  bucketRows(b: number): Uint8Array {
    const lo = b === 0 ? 0 : this.fanout(b - 1)
    return this.bytes.subarray(this.rowStart(lo), this.rowStart(this.fanout(b)))
  }
}

/** The bytes a row is ordered by: its oid, then its `packRef` (big-endian). */
const ROW_KEY_LEN = OID_LEN + 2

/** Compare the `(oid, packRef)` of the row at byte `i` of `x` with that of the row at byte `j` of `y`. */
function compareKeys(x: Uint8Array, i: number, y: Uint8Array, j: number): number {
  for (let k = 0; k < ROW_KEY_LEN; k++) {
    const d = (x[i + k] as number) - (y[j + k] as number)
    if (d !== 0) return d
  }
  return 0
}

/**
 * Two runs of rows, each in `(oid, packRef)` order, as one; a row of `a` comes before its equal in
 * `b`. One index usually holds nearly every row and the others a push each, so the longer run is
 * copied in stretches between the shorter one's rows, each found by binary search: merging row by
 * row held a phone's page for most of a second.
 */
function mergeRuns(a: Uint8Array, b: Uint8Array): Uint8Array {
  const [long, short] = a.length >= b.length ? [a, b] : [b, a]
  const longFirst = long === a
  const out = new Uint8Array(a.length + b.length)
  let from = 0
  let end = 0
  for (let s = 0; s < short.length; s += LOCATOR_ROW_LEN) {
    const before = (row: number): boolean => {
      const d = compareKeys(long, row * LOCATOR_ROW_LEN, short, s)
      return d < 0 || (d === 0 && longFirst)
    }
    let lo = from / LOCATOR_ROW_LEN
    let hi = long.length / LOCATOR_ROW_LEN
    // Double the step first: runs of like size have their next row close by.
    for (let step = 1; lo + step < hi; step *= 2) {
      if (!before(lo + step)) {
        hi = lo + step
        break
      }
      lo += step
    }
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (before(mid)) lo = mid + 1
      else hi = mid
    }
    const to = lo * LOCATOR_ROW_LEN
    out.set(long.subarray(from, to), end)
    end += to - from
    from = to
    out.set(short.subarray(s, s + LOCATOR_ROW_LEN), end)
    end += LOCATOR_ROW_LEN
  }
  out.set(long.subarray(from), end)
  return out
}

/** Compare the first `n` bytes of two rows. */
function compareBytes(x: Uint8Array, y: Uint8Array, n: number): number {
  for (let k = 0; k < n; k++) {
    const d = (x[k] as number) - (y[k] as number)
    if (d !== 0) return d
  }
  return 0
}

/** A ranged byte fetcher: returns `bytes[start, end)` of a resource. */
export type RangeFetch = (start: number, end: number) => Promise<Uint8Array>

/**
 * Binary-search `rows` (whole locator rows in `(oid, packRef)` order, such as one fanout slice)
 * for `oid`. A merged locator can hold one row per pack storing an OID ({@link ObjectLocator.merge}):
 * they are adjacent and ordered by packRef, and all inside the OID's fanout slice, so walking back
 * to the first makes the answer the lowest-packRef copy wherever the search landed. Null if absent.
 */
export function searchRows(rows: Uint8Array, oid: Uint8Array): LocatorEntry | null {
  if (oid.length !== OID_LEN) return null
  let a = 0
  let c = Math.floor(rows.length / LOCATOR_ROW_LEN)
  while (a < c) {
    const mid = (a + c) >>> 1
    const cmp = compareOid(rows, mid * LOCATOR_ROW_LEN, oid)
    if (cmp < 0) a = mid + 1
    else if (cmp > 0) c = mid
    else {
      let at = mid
      while (at > 0 && compareOid(rows, (at - 1) * LOCATOR_ROW_LEN, oid) === 0) at--
      return decodeRow(rows, at * LOCATOR_ROW_LEN)
    }
  }
  return null
}

/** The lowest OID a hex prefix (2 to 40 digits, odd lengths too) allows; null for one that is not hex. */
export function prefixLow(prefix: string): Uint8Array | null {
  const hex = prefix.toLowerCase()
  if (!/^[0-9a-f]{2,40}$/.test(hex)) return null
  const low = new Uint8Array(OID_LEN)
  for (let i = 0; i < hex.length; i++) {
    const nibble = parseInt(hex[i] as string, 16)
    low[i >> 1] = (low[i >> 1] as number) | (i % 2 === 0 ? nibble << 4 : nibble)
  }
  return low
}

/**
 * The distinct OIDs (hex) of `rows` (sorted locator rows) that start with the hex `prefix`, in OID
 * order, at most `limit` of them. Every match shares the prefix's first byte, so the caller passes
 * that byte's fanout slice; the matches are one contiguous run found by binary search.
 */
export function rowsWithPrefix(rows: Uint8Array, prefix: string, limit: number): string[] {
  const hex = prefix.toLowerCase()
  const low = prefixLow(hex)
  if (low === null) return []
  const n = Math.floor(rows.length / LOCATOR_ROW_LEN)
  let lo = 0
  let hi = n
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (compareOid(rows, mid * LOCATOR_ROW_LEN, low) < 0) lo = mid + 1
    else hi = mid
  }
  const out: string[] = []
  for (let i = lo; i < n && out.length < limit; i++) {
    const start = i * LOCATOR_ROW_LEN
    let oid = ''
    for (let k = 0; k < OID_LEN; k++) oid += (rows[start + k] as number).toString(16).padStart(2, '0')
    if (!oid.startsWith(hex)) break
    // Rows repeat an OID once per pack that stores it.
    if (out[out.length - 1] !== oid) out.push(oid)
  }
  return out
}

/** The `[lo, hi)` rows of first byte `b`, from a serialized fanout (256 cumulative u32 BE counts). */
export function fanoutBounds(fanout: Uint8Array, b: number): readonly [number, number] {
  return [b === 0 ? 0 : u32be(fanout, (b - 1) * 4), u32be(fanout, b * 4)]
}

/** The row count a serialized fanout declares; null when it is not one (wrong length, counts that fall). */
export function fanoutCount(fanout: Uint8Array): number | null {
  if (fanout.length !== FANOUT_LEN) return null
  let prev = 0
  for (let b = 0; b < 256; b++) {
    const v = u32be(fanout, b * 4)
    if (v < prev) return null
    prev = v
  }
  return prev
}

/**
 * Whether `rows` is a well-formed fanout slice for first byte `b`: whole rows, each starting with
 * `b`, in `(oid, packRef)` order. A slice read as a range of the index cannot be hashed on its
 * own, so it is checked against this before a lookup trusts it.
 */
export function wellFormedSlice(rows: Uint8Array, b: number): boolean {
  if (rows.length % LOCATOR_ROW_LEN !== 0) return false
  for (let at = 0; at < rows.length; at += LOCATOR_ROW_LEN) {
    if (rows[at] !== b) return false
    if (at > 0 && compareBytes(rows.subarray(at - LOCATOR_ROW_LEN), rows.subarray(at), OID_LEN + 2) > 0) return false
  }
  return true
}
