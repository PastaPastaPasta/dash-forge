/**
 * Splits the Platform SDK's wasm by function: the ones reading a page runs go in a first module the
 * page waits for, the rest in further modules it loads afterwards (scripts/split-wasm.mjs,
 * lib/sdk/wasm-rest.ts). A first visit used to download and compile all 31 MB before its first read.
 *
 * The code itself is not changed. The first module is the published one with the body of each moved
 * function replaced by a stub, so every function keeps its index and every kept body, data segment
 * and export is byte for byte the SDK's own. A stub calls its function through a table the first
 * module exports; the further modules import that module's memory, tables, globals and functions, and
 * fill the table. A moved body only has the indexes it names renumbered for its new module.
 *
 * A stub reached before its module is in calls that module's slot at the start of the table, where
 * lib/sdk/wasm-rest.ts puts a function that loads the module on the spot, so a function missing from the
 * profile costs time and never a wrong answer.
 *
 * Deterministic: the same module and profile give the same files on any machine.
 */

const SECTION = { custom: 0, type: 1, import: 2, function: 3, table: 4, memory: 5, global: 6, export: 7, element: 9, code: 10, data: 11 };
const KIND = { function: 0, table: 1, memory: 2, global: 3 };
const HEADER = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const PAGE = 65536;

/**
 * Most bytes of code in one further module. A page that misses a function holds while the module it is in
 * downloads and compiles, so they are small (Chrome compiles at most 8 MiB on the spot in any case).
 */
const REST_MODULE_BYTES = 3 * 1024 * 1024;

function uleb(value) {
  const out = [];
  let v = value;
  do {
    const byte = v & 0x7f;
    v = Math.floor(v / 128);
    out.push(v > 0 ? byte | 0x80 : byte);
  } while (v > 0);
  return out;
}

function sleb(value) {
  const out = [];
  let v = value;
  for (;;) {
    const byte = v & 0x7f;
    v >>= 7;
    const last = (v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0);
    out.push(last ? byte : byte | 0x80);
    if (last) return out;
  }
}

class Reader {
  constructor(bytes, at = 0) {
    this.bytes = bytes;
    this.at = at;
  }
  byte() {
    if (this.at >= this.bytes.length) throw new Error('wasm-split: read past the end of the module');
    return this.bytes[this.at++];
  }
  u32() {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      if (shift > 28) throw new Error(`wasm-split: an integer over 32 bits at ${this.at}`);
      const b = this.byte();
      value += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) return value;
    }
  }
  /** Skip one LEB128 integer of any width. */
  skipLeb() {
    while (this.byte() >= 0x80);
  }
  skip(n) {
    this.at += n;
  }
  name() {
    const n = this.u32();
    this.skip(n);
    return this.bytes.toString('utf8', this.at - n, this.at);
  }
}

/** The parts of `bytes` the split needs: its sections, and its functions' types and bodies. */
function parse(bytes) {
  if (!bytes.subarray(0, 8).equals(HEADER)) throw new Error('wasm-split: not a wasm module');
  const sections = [];
  const r = new Reader(bytes, 8);
  while (r.at < bytes.length) {
    const id = r.byte();
    const size = r.u32();
    sections.push({ id, start: r.at, end: r.at + size });
    r.skip(size);
  }
  if (r.at !== bytes.length) throw new Error('wasm-split: a section runs past the end of the module');
  const section = (id) => {
    const s = sections.find((x) => x.id === id);
    if (s === undefined) throw new Error(`wasm-split: the module has no section ${id}`);
    return new Reader(bytes, s.start);
  };

  const types = [];
  let t = section(SECTION.type);
  for (let n = t.u32(); n > 0; n--) {
    if (t.byte() !== 0x60) throw new Error('wasm-split: a type that is not a function');
    const params = t.u32();
    t.skip(params);
    const results = t.u32();
    t.skip(results);
    types.push({ params, results });
  }

  const functionTypes = [];
  t = section(SECTION.import);
  for (let n = t.u32(); n > 0; n--) {
    t.name();
    t.name();
    if (t.byte() !== KIND.function) throw new Error('wasm-split: only function imports are supported');
    functionTypes.push(t.u32());
  }
  const imported = functionTypes.length;
  t = section(SECTION.function);
  for (let n = t.u32(); n > 0; n--) functionTypes.push(t.u32());

  const tables = [];
  t = section(SECTION.table);
  for (let n = t.u32(); n > 0; n--) {
    const start = t.at;
    t.skip(1);
    const max = t.byte();
    t.u32();
    if (max & 1) t.u32();
    tables.push(bytes.subarray(start, t.at));
  }

  t = section(SECTION.memory);
  if (t.u32() !== 1) throw new Error('wasm-split: expected one memory');
  const memoryStart = t.at;
  const memoryFlags = t.byte();
  const memory = { flags: memoryFlags, min: t.u32(), max: memoryFlags & 1 ? t.u32() : null };
  memory.bytes = bytes.subarray(memoryStart, t.at);
  if (memoryFlags > 1) throw new Error('wasm-split: a shared or 64-bit memory');

  const globals = [];
  t = section(SECTION.global);
  for (let n = t.u32(); n > 0; n--) {
    globals.push(Buffer.from([t.byte(), t.byte()]));
    while (t.bytes[t.at] !== 0x0b) {
      if (t.byte() !== 0x41) throw new Error('wasm-split: a global that is not a constant i32');
      t.skipLeb();
    }
    t.skip(1);
  }

  const bodies = [];
  t = section(SECTION.code);
  for (let n = t.u32(); n > 0; n--) {
    const size = t.u32();
    bodies.push(bytes.subarray(t.at, t.at + size));
    t.skip(size);
  }
  if (bodies.length !== functionTypes.length - imported) throw new Error('wasm-split: functions and bodies differ in number');
  return { bytes, sections, types, functionTypes, imported, tables, memory, globals, bodies };
}

/** Skip a body's local declarations. */
function skipLocals(r) {
  for (let n = r.u32(); n > 0; n--) {
    r.u32();
    r.skip(1);
  }
}

/**
 * Walk `body`'s instructions, calling `onFunction(index, start, end)` for each function index it names
 * (`start`, `end`: where the index is written). Throws on an instruction it does not know, or one the
 * further modules could not run.
 */
function walk(body, onFunction) {
  const r = new Reader(body);
  skipLocals(r);
  const memarg = () => {
    if (r.u32() & 0x40) throw new Error('wasm-split: an access to another memory');
    r.skipLeb();
  };
  const fn = () => {
    const start = r.at;
    onFunction(r.u32(), start, r.at);
  };
  let depth = 1;
  while (depth > 0) {
    const op = r.byte();
    if (op >= 0x45 && op <= 0xc4) continue;
    if (op >= 0x28 && op <= 0x3e) {
      memarg();
      continue;
    }
    switch (op) {
      case 0x00: case 0x01: case 0x05: case 0x0f: case 0x1a: case 0x1b: case 0xd1:
        break;
      case 0x0b:
        depth--;
        break;
      case 0x02: case 0x03: case 0x04:
        depth++;
        r.skipLeb();
        break;
      case 0x0c: case 0x0d: case 0x20: case 0x21: case 0x22: case 0x23: case 0x24: case 0x25: case 0x26:
      case 0x3f: case 0x40: case 0x41: case 0x42: case 0xd0:
        r.skipLeb();
        break;
      case 0x0e:
        for (let n = r.u32() + 1; n > 0; n--) r.skipLeb();
        break;
      case 0x10: case 0x12: case 0xd2:
        fn();
        break;
      case 0x11: case 0x13:
        r.skipLeb();
        r.skipLeb();
        break;
      case 0x1c:
        r.skip(r.u32());
        break;
      case 0x43:
        r.skip(4);
        break;
      case 0x44:
        r.skip(8);
        break;
      case 0xfc: {
        const sub = r.u32();
        if (sub <= 7) break;
        // Copy and fill, and a table's grow, size and fill; not memory.init or table.init, whose segments stay behind.
        if (sub === 10 || sub === 14) {
          r.skipLeb();
          r.skipLeb();
        } else if (sub === 11 || (sub >= 15 && sub <= 17)) r.skipLeb();
        else throw new Error(`wasm-split: unsupported instruction 0xfc ${sub}`);
        break;
      }
      case 0xfd: {
        const sub = r.u32();
        if (sub <= 11 || sub === 92 || sub === 93) memarg();
        else if (sub === 12 || sub === 13) r.skip(16);
        else if (sub >= 21 && sub <= 34) r.skip(1);
        else if (sub >= 84 && sub <= 91) {
          memarg();
          r.skip(1);
        }
        break;
      }
      default:
        throw new Error(`wasm-split: unsupported instruction 0x${op.toString(16)}`);
    }
  }
  if (r.at !== body.length) throw new Error('wasm-split: a function body did not end where it should');
}

const vec = (items) => Buffer.concat([Buffer.from(uleb(items.length)), ...items]);
const sectionOf = (id, content) => Buffer.concat([Buffer.from([id, ...uleb(content.length)]), content]);
const text = (s) => Buffer.from([...uleb(Buffer.byteLength(s)), ...Buffer.from(s)]);
const sized = (body) => Buffer.concat([Buffer.from(uleb(body.length)), body]);

/** `section` of `m` with `extra` entries after its own. */
function appended(m, id, extra) {
  const s = m.sections.find((x) => x.id === id);
  const r = new Reader(m.bytes, s.start);
  const count = r.u32();
  return sectionOf(id, Buffer.concat([Buffer.from(uleb(count + extra.length)), m.bytes.subarray(r.at, s.end), ...extra]));
}

/** `m` with the sections in `replaced` (by id) in place of its own. */
function rebuilt(m, replaced) {
  const out = [HEADER];
  for (const s of m.sections) {
    const body = replaced.get(s.id);
    out.push(body ?? sectionOf(s.id, m.bytes.subarray(s.start, s.end)));
  }
  return Buffer.concat(out);
}

const isolate = (i) => i.toString(36);

/**
 * The functions of `m` outside `kept`, each followed by those it calls: the ones a page misses are
 * mostly called by ones it has, and come with what they need in the same module.
 */
function inCallOrder(m, kept) {
  const callees = (index) => {
    const found = [];
    walk(m.bodies[index - m.imported], (target) => target >= m.imported && found.push(target));
    return found;
  };
  const order = [];
  const seen = new Set(kept);
  const visit = (root) => {
    const stack = [root];
    while (stack.length > 0) {
      const index = stack.pop();
      if (seen.has(index)) continue;
      seen.add(index);
      order.push(index);
      stack.push(...callees(index).reverse());
    }
  };
  for (const index of [...kept].sort((a, b) => a - b)) callees(index).forEach(visit);
  m.bodies.forEach((_, i) => visit(m.imported + i));
  return order;
}

/**
 * `bytes` split by `kept`, the functions (by index) the first module keeps: `{ first, rest }`.
 * `id` names this split: the further modules import the table under it, so they link only with the
 * first module of the same split.
 */
function splitModule(bytes, kept, id) {
  const m = parse(bytes);
  const voidType = m.types.findIndex((t) => t.params === 0 && t.results === 0);
  if (voidType < 0) throw new Error('wasm-split: no () -> () type for the loader');
  const splitTable = m.tables.length;

  // A stub is only worth its own bytes (about 16, and a slot) past a small body.
  const moved = inCallOrder(m, kept).filter((index) => m.bodies[index - m.imported].length > 64);
  const modules = [];
  let size = Infinity;
  for (const index of moved) {
    const bytesOf = m.bodies[index - m.imported].length;
    if (size + bytesOf > REST_MODULE_BYTES) {
      modules.push([]);
      size = 0;
    }
    modules[modules.length - 1].push(index);
    size += bytesOf;
  }
  // The first slots are the loaders', one for each further module.
  const slots = modules.length + moved.length;
  const slot = new Map(moved.map((index, i) => [index, modules.length + i]));
  const readyGlobal = new Map(modules.flatMap((indexes, k) => indexes.map((index) => [index, m.globals.length + k])));
  const loaderSlot = new Map(modules.flatMap((indexes, k) => indexes.map((index) => [index, k])));

  const named = new Set();
  const rest = modules.map((indexes) => {
    const own = new Set(indexes);
    const external = new Set();
    const calls = indexes.map((index) => {
      const found = [];
      walk(m.bodies[index - m.imported], (target, start, end) => {
        found.push({ target, start, end });
        if (!own.has(target)) external.add(target);
      });
      return found;
    });
    const imports = [...external].sort((a, b) => a - b);
    for (const target of imports) named.add(target);
    const renumbered = new Map(imports.map((target, i) => [target, i]));
    indexes.forEach((index, i) => renumbered.set(index, imports.length + i));
    const bodies = indexes.map((index, i) => {
      const body = m.bodies[index - m.imported];
      const pieces = [];
      let at = 0;
      for (const { target, start, end } of calls[i]) {
        pieces.push(body.subarray(at, start), Buffer.from(uleb(renumbered.get(target))));
        at = end;
      }
      pieces.push(body.subarray(at));
      return sized(Buffer.concat(pieces));
    });
    const from = (name, kind, type) => Buffer.concat([text('sdk'), text(name), Buffer.from([kind]), type]);
    return Buffer.concat([
      HEADER,
      appended(m, SECTION.type, []),
      sectionOf(
        SECTION.import,
        vec([
          ...imports.map((target) => from(`forge:f${isolate(target)}`, KIND.function, Buffer.from(uleb(m.functionTypes[target])))),
          ...m.tables.map((table, i) => from(`forge:t${i}`, KIND.table, table)),
          from(`forge:split:${id}`, KIND.table, splitTableType(slots)),
          from('forge:memory', KIND.memory, m.memory.bytes),
          ...m.globals.map((global, i) => from(`forge:g${i}`, KIND.global, global)),
        ]),
      ),
      sectionOf(SECTION.function, vec(indexes.map((index) => Buffer.from(uleb(m.functionTypes[index]))))),
      sectionOf(
        SECTION.element,
        // Active, in the split table: this module's functions in their slots, which follow each other.
        Buffer.concat([
          Buffer.from([1, 2, ...uleb(splitTable), 0x41, ...sleb(slot.get(indexes[0])), 0x0b, 0x00]),
          vec(indexes.map((_, i) => Buffer.from(uleb(imports.length + i)))),
        ]),
      ),
      sectionOf(SECTION.code, vec(bodies)),
    ]);
  });

  const stub = (index) => {
    const params = m.types[m.functionTypes[index]].params;
    const out = [0x00, 0x23, ...uleb(readyGlobal.get(index)), 0x45, 0x04, 0x40, 0x41, ...sleb(loaderSlot.get(index)), 0x11, ...uleb(voidType), ...uleb(splitTable), 0x0b];
    for (let p = 0; p < params; p++) out.push(0x20, ...uleb(p));
    out.push(0x41, ...sleb(slot.get(index)), 0x11, ...uleb(m.functionTypes[index]), ...uleb(splitTable), 0x0b);
    return sized(Buffer.from(out));
  };
  const exported = (name, kind, index) => Buffer.concat([text(name), Buffer.from([kind, ...uleb(index)])]);
  const first = rebuilt(
    m,
    new Map([
      [SECTION.table, appended(m, SECTION.table, [splitTableType(slots)])],
      [SECTION.global, appended(m, SECTION.global, modules.map(() => Buffer.from([0x7f, 0x01, 0x41, 0x00, 0x0b])))],
      [
        SECTION.export,
        appended(m, SECTION.export, [
          ...[...named].sort((a, b) => a - b).map((target) => exported(`forge:f${isolate(target)}`, KIND.function, target)),
          ...m.tables.map((_, i) => exported(`forge:t${i}`, KIND.table, i)),
          exported(`forge:split:${id}`, KIND.table, splitTable),
          exported('forge:split', KIND.table, splitTable),
          exported('forge:memory', KIND.memory, 0),
          ...m.globals.map((_, i) => exported(`forge:g${i}`, KIND.global, i)),
          ...modules.map((_, k) => exported(`forge:ready${k}`, KIND.global, m.globals.length + k)),
        ]),
      ],
      [SECTION.code, sectionOf(SECTION.code, vec(m.bodies.map((body, i) => (slot.has(m.imported + i) ? stub(m.imported + i) : sized(body)))))],
    ]),
  );
  return { first, rest, moved: moved.length, functions: m.bodies.length };
}

function splitTableType(slots) {
  return Buffer.from([0x70, 0x01, ...uleb(slots), ...uleb(slots)]);
}

/**
 * `bytes` with every function noting that it ran: a byte per function in pages added to the end of the
 * starting memory, which the SDK's allocator never hands out (it only uses memory it grew itself). For
 * recording a profile (scripts/sdk-profile.mjs), never shipped. `base` is where the bytes start.
 */
function instrument(bytes) {
  const m = parse(bytes);
  if (m.memory.max !== null) throw new Error('wasm-split: cannot instrument a module whose memory has a maximum');
  const base = m.memory.min * PAGE;
  const pages = Math.ceil(m.bodies.length / PAGE);
  const bodies = m.bodies.map((body, i) => {
    const r = new Reader(body);
    skipLocals(r);
    return sized(Buffer.concat([body.subarray(0, r.at), Buffer.from([0x41, 0x00, 0x41, 0x01, 0x3a, 0x00, ...uleb(base + i)]), body.subarray(r.at)]));
  });
  const module = rebuilt(
    m,
    new Map([
      [SECTION.memory, sectionOf(SECTION.memory, Buffer.from([1, 0, ...uleb(m.memory.min + pages)]))],
      [SECTION.code, sectionOf(SECTION.code, vec(bodies))],
    ]),
  );
  return { module, base, imported: m.imported, functions: m.bodies.length };
}

module.exports = { REST_MODULE_BYTES, instrument, parse, splitModule, walk };
