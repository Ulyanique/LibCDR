/**
 * RIFF tree tests.
 *
 * CDR's `root.dat` is a RIFF tree whose leaves are 16-byte indirection
 * descriptors. These tests pin the structural rules down: container sizing,
 * odd-size padding, tolerant walking of opaque `LIST cmpr` payloads, and the
 * fact that the tree round-trips byte-for-byte through `writeLeafChunk`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RiffFile,
  CHUNK_KIND,
  BinaryError,
  walkRiff,
  writeLeafChunk,
  IndirectionRecord,
  collectIndirections,
  dataFilePath,
} from '../src/index.js';

import { CdrArchive } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.resolve(here, '../../samples');
const read = (name) => new Uint8Array(readFileSync(path.join(samples, name)));

/** Build a tiny RIFF container for parser unit tests.
 *
 * @param {[string, Uint8Array][]} children
 * @returns {Uint8Array}
 */
function buildRiff(children) {
  /** @type {Uint8Array[]} */
  const parts = [Uint8Array.from('RIFF', (c) => c.charCodeAt(0)), new Uint8Array(4), Uint8Array.from('CDRT', (c) => c.charCodeAt(0))];
  let total = 4;
  for (const [id, payload] of children) {
    const header = new Uint8Array(8);
    header.set(Uint8Array.from(id, (c) => c.charCodeAt(0)), 0);
    new DataView(header.buffer).setUint32(4, payload.length, true);
    parts.push(header, payload);
    total += 8 + payload.length;
    if (payload.length % 2 === 1) {
      parts.push(new Uint8Array(1));
      total += 1;
    }
  }
  new DataView(parts[1].buffer).setUint32(0, total, true);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

test('riff: header, form type and leaf payloads', () => {
  const bytes = buildRiff([
    ['vrsn', Uint8Array.from([0xc4, 0x0a, 0x00, 0x00])],
    ['odd ', Uint8Array.from([1, 2, 3])],
  ]);
  const riff = RiffFile.parse(bytes);
  assert.equal(riff.formType, 'CDRT');
  assert.equal(riff.root.isRiff, true);
  assert.equal(riff.root.isList, false);
  assert.equal(riff.declaredSize, riff.size - 8);
  assert.equal(riff.size, bytes.length);
  assert.equal(riff.root.children.length, 2);

  const [version, odd] = riff.root.children;
  assert.equal(version.name, 'vrsn');
  assert.equal(version.kind, CHUNK_KIND.LEAF);
  assert.deepEqual(Array.from(riff.payload(version)), [0xc4, 0x0a, 0, 0]);
  // Odd payloads are followed by a pad byte; the chunk offset must respect it.
  assert.equal(riff.payload(odd).length, 3);
  assert.equal(odd.nextOffset, odd.offset + 8 + 3 + 1);
});

test('riff: truncated containers are rejected in strict mode, kept in tolerant mode', () => {
  const bytes = buildRiff([['vrsn', Uint8Array.from([1, 2, 3, 4])]]);
  const truncated = bytes.subarray(0, bytes.length - 3);
  assert.throws(() => RiffFile.parse(truncated, { strict: true }), BinaryError);
  const tolerant = RiffFile.parse(truncated);
  assert.ok(tolerant.warnings.length > 0);
});

test('riff: bytes after the declared root are reported but are not children', () => {
  const base = buildRiff([['odd ', Uint8Array.of(1)]]);
  const extra = buildRiff([['txsm', Uint8Array.of(42)]]).subarray(12);
  const bytes = new Uint8Array(base.length + extra.length);
  bytes.set(base);
  bytes.set(extra, base.length);
  const riff = RiffFile.parse(bytes);
  assert.equal(riff.root.children.length, 1);
  assert.deepEqual(riff.bytes.subarray(base.length), extra);
  assert.deepEqual(riff.warnings, [`unparsed bytes after RIFF root at ${base.length} (${extra.length} bytes)`]);
  assert.throws(() => RiffFile.parse(bytes, { strict: true }), /unparsed bytes after RIFF root/);

  // The single byte following an odd-sized root is alignment, not a new chunk.
  const oddRoot = new Uint8Array(14);
  oddRoot.set(Uint8Array.from('RIFF', c => c.charCodeAt(0)));
  new DataView(oddRoot.buffer).setUint32(4, 5, true);
  oddRoot.set(Uint8Array.from('CDRT', c => c.charCodeAt(0)), 8);
  oddRoot[12] = 0xaa;
  oddRoot[13] = 0xbb;
  const odd = RiffFile.parse(oddRoot);
  assert.equal(odd.warnings.length, 1);
  assert.match(odd.warnings[0], /short unparsed tail/);
  const beyondPad = new Uint8Array([...oddRoot, 0x33]);
  assert.match(RiffFile.parse(beyondPad).warnings.join('\n'), /after RIFF root at 14 \(1 bytes\)/);
});

test('riff: missing odd-sized chunk alignment is reported at the containing boundary', () => {
  const base = buildRiff([['odd ', Uint8Array.of(0x42)]]);
  base[base.length - 1] = 0xa5;
  assert.deepEqual(RiffFile.parse(base, { strict: true }).warnings, [], 'a present padding byte need not be zero');

  // The root has its own pad, but the inner odd-sized leaf has no pad inside it.
  const missingChildPad = base.slice();
  new DataView(missingChildPad.buffer).setUint32(4, base.length - 9, true);
  const riff = RiffFile.parse(missingChildPad);
  assert.deepEqual([...riff.payload(riff.root.children[0])], [0x42]);
  assert.deepEqual(riff.warnings, ["missing alignment byte after 'odd ' at 12 (end 21)"]);
  assert.throws(() => RiffFile.parse(missingChildPad, { strict: true }), /missing alignment byte after 'odd '/);

  const inner = buildRiff([['odd ', Uint8Array.of(0x42)]]).subarray(12, 21);
  const listPayload = new Uint8Array(4 + inner.length);
  listPayload.set(Uint8Array.from('page', c => c.charCodeAt(0)));
  listPayload.set(inner, 4);
  const nested = RiffFile.parse(buildRiff([['LIST', listPayload]]));
  assert.deepEqual(nested.warnings, ["missing alignment byte after 'odd ' at 24 (end 33)"]);

  const missingRootPad = missingChildPad.subarray(0, missingChildPad.length - 1);
  const rootWarnings = RiffFile.parse(missingRootPad).warnings;
  assert.ok(rootWarnings.some(w => /missing alignment byte after 'RIFF' at 0/.test(w)));
  assert.ok(rootWarnings.some(w => /missing alignment byte after 'odd '/.test(w)));

  // A headerless indexed body has no outer RIFF pad to hide a missing leaf pad.
  const body = Uint8Array.from([0x64, 0x61, 0x74, 0x61, 0, 0, 0, 0, 0x42]);
  const indexed = RiffFile.parseIndexed(body, [1], { rootForm: 'data' });
  assert.deepEqual(indexed.warnings, ["missing alignment byte after 'data' at 0 (end 9)"]);
  assert.throws(() => RiffFile.parseIndexed(body, [1], { rootForm: 'data', strict: true }), /missing alignment byte/);
});

test('riff: short root and nested container tails are visible without interpreting them', () => {
  const base = buildRiff([['odd ', Uint8Array.of(1)]]);
  assert.deepEqual(RiffFile.parse(base, { strict: true }).warnings, [], 'normal odd-leaf padding is consumed');
  for (let n = 1; n <= 7; n++) {
    const root = new Uint8Array(base.length + n);
    root.set(base);
    root.fill(0xa5, base.length);
    new DataView(root.buffer).setUint32(4, root.length - 8, true);
    const parsed = RiffFile.parse(root);
    assert.equal(parsed.root.children.length, 1);
    assert.match(parsed.warnings.join('\n'), new RegExp(`short unparsed tail at ${base.length} inside 'RIFF CDRT' \\(${n} bytes\\)`));
    assert.deepEqual(parsed.bytes.subarray(base.length), root.subarray(base.length));
    assert.throws(() => RiffFile.parse(root, { strict: true }), /short unparsed tail/);

    const listPayload = new Uint8Array(4 + n);
    listPayload.set(Uint8Array.from('page', c => c.charCodeAt(0)));
    listPayload.fill(0xa5, 4);
    const nested = buildRiff([['LIST', listPayload]]);
    const nestedRiff = RiffFile.parse(nested);
    assert.equal(nestedRiff.warnings.length, 1);
    assert.match(nestedRiff.warnings[0], new RegExp(`short unparsed tail at 24 inside 'LIST page' \\(${n} bytes\\)`));
    assert.throws(() => RiffFile.parse(nested, { strict: true }), /short unparsed tail/);
  }
});

test('riff: indexed headerless body reports short tails and keeps complete chunks', () => {
  for (let n = 1; n <= 7; n++) {
    const bytes = new Uint8Array(10 + n);
    bytes.set(Uint8Array.from('data', c => c.charCodeAt(0)));
    bytes[8] = 0x42; // size-table entry 0 is one byte, followed by its pad.
    bytes.fill(0xa5, 10);
    const riff = RiffFile.parseIndexed(bytes, [1], { rootForm: 'data' });
    assert.equal(riff.root.children.length, 1);
    assert.deepEqual([...riff.payload(riff.root.children[0])], [0x42]);
    assert.match(riff.warnings.join('\n'), new RegExp(`short unparsed tail at 10 in headerless body \\(${n} bytes\\)`));
    assert.throws(() => RiffFile.parseIndexed(bytes, [1], { strict: true, rootForm: 'data' }), /short unparsed tail/);
  }
});

test('riff: LIST children are nested and `tree()` renders the hierarchy', () => {
  const inner = buildRiff([['vrsn', Uint8Array.from([0, 0, 0, 0])]]).subarray(12);
  const listPayload = new Uint8Array(4 + inner.length);
  listPayload.set(Uint8Array.from('page', (c) => c.charCodeAt(0)), 0);
  listPayload.set(inner, 4);
  const bytes = buildRiff([['LIST', listPayload]]);
  const riff = RiffFile.parse(bytes);
  const [list] = riff.root.children;
  assert.equal(list.isList, true);
  assert.equal(list.formType, 'page');
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0].name, 'vrsn');
  assert.match(riff.tree(), /LIST 'page'/);
  assert.match(riff.tree(), /vrsn 4/);
  assert.equal([...riff.root.walk()].length, 3);
});

test('riff: opaque payloads inside LIST cmpr stop the walk with a warning', () => {
  const archive = CdrArchive.open(
    read('Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла 15.cdr'),
  );
  // The *stored* stream is still opaque: two `LIST cmpr` containers whose
  // payloads are zlib frames, so a plain walk cannot descend into them.
  const stored = RiffFile.parse(archive.read(archive.rootPath));
  assert.equal(stored.formType, 'CDRF');
  const lists = stored.root.children.filter((c) => c.isList);
  assert.equal(lists.length, 2);
  for (const list of lists) assert.equal(list.children.length, 0);
  assert.equal(stored.warnings.length, 2);
  assert.match(stored.warnings[0], /LIST cmpr/);
});

test('riff: X7 chunk sizes come from the trailing CPng size table', () => {
  const archive = CdrArchive.open(
    read('Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла 15.cdr'),
  );
  const riff = archive.riff();
  // `riff()` hands back the decompressed body, not `riffData.cdr`.
  assert.equal(riff.bytes.length, 30_242);
  assert.ok(riff.bytes.length !== archive.read(archive.rootPath).length);
  assert.equal(riff.formType, 'CDRF', 'the container form survives the reconstruction');
  assert.equal(riff.root.id, 'RIFF', 'a synthetic root wraps the headerless body');
  assert.equal(riff.root.formType, null);
  assert.deepEqual(
    riff.root.children.map((chunk) => chunk.form),
    ['doc', 'page', 'page'],
    'the body is LIST doc followed by the master page and page 1',
  );
  assert.equal(riff.sizeTable.length, 167, 'one u32 per chunk');
  assert.equal(riff.root.children[0].size, 24_410, 'table[0] ≠ the zeroed header word');
  assert.equal(riff.root.children[0].children[0].name, 'mcfg');
  assert.equal(riff.root.children[0].children[0].sizeIndex, 1);

  // Every chunk header word is an index, so all of them must be in range, and
  // the walk must consume the body exactly.
  let last = 0;
  for (const chunk of riff.root.walk()) {
    if (chunk === riff.root) continue;
    assert.ok(chunk.sizeIndex !== null, 'sizes always come from the table');
    assert.ok(chunk.sizeIndex < riff.sizeTable.length);
    assert.equal(chunk.size, riff.sizeTable[chunk.sizeIndex]);
    last = Math.max(last, chunk.offset + 8 + chunk.size);
  }
  assert.equal(last, riff.bytes.length, 'the last chunk ends at the end of the body');
  assert.deepEqual(riff.warnings, ["short unparsed tail at 23700 inside 'LIST stlt' (4 bytes)"]);
});

test('riff: X7 tree exposes the document styles and the drawing page', () => {
  const archive = CdrArchive.open(
    read('Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла 15.cdr'),
  );
  const riff = archive.riff();
  const forms = [...riff.root.walk()].filter((c) => c.isList).map((c) => c.form);
  for (const expected of ['doc', 'filt', 'filc', 'otlt', 'page', 'gobj', 'layr', 'obj', 'lgob', 'trfl']) {
    assert.ok(forms.includes(expected), `expected LIST '${expected}'`);
  }
  const filds = [...riff.root.walk()].filter((c) => c.name === 'fild');
  assert.equal(filds.length, 2);
  const outls = [...riff.root.walk()].filter((c) => c.name === 'outl');
  assert.equal(outls.length, 3);
});

test('riff: parseIndexed reads sizes from a table and skips the header word', () => {
  const leaf = Uint8Array.from([1, 2, 3, 4]);
  const listBody = (() => {
    const form = Uint8Array.from('page', (c) => c.charCodeAt(0));
    const id = Uint8Array.from('vrsn', (c) => c.charCodeAt(0));
    const child = new Uint8Array(8 + leaf.length);
    child.set(id, 0);
    new DataView(child.buffer).setUint32(4, 1, true); // index 1 → size 4
    child.set(leaf, 8);
    const payload = new Uint8Array(4 + child.length);
    payload.set(form, 0);
    payload.set(child, 4);
    const outer = new Uint8Array(12 + payload.length);
    outer.set(Uint8Array.from('LIST', (c) => c.charCodeAt(0)), 0);
    new DataView(outer.buffer).setUint32(4, 0, true); // index 0 → size payload
    outer.set(payload, 8);
    return outer;
  })();
  const sizes = [listBody.length - 8, leaf.length];
  const riff = RiffFile.parseIndexed(listBody, sizes, { formType: 'CDRF' });
  assert.equal(riff.formType, 'CDRF');
  assert.equal(riff.root.children.length, 1);
  const [list] = riff.root.children;
  assert.equal(list.form, 'page');
  assert.equal(list.size, sizes[0]);
  assert.equal(list.sizeIndex, 0);
  assert.equal(list.children[0].name, 'vrsn');
  assert.equal(list.children[0].size, 4);
  assert.deepEqual([...riff.bytes.subarray(list.children[0].dataOffset, list.children[0].dataOffset + 4)], [1, 2, 3, 4]);
  // The child's header word is index 1 — a table with a single entry must fail.
  assert.throws(() => RiffFile.parseIndexed(listBody, [16], {}), /out of range/);
});

test('riff: real root.dat parses into the page/gobj/layr/lgob skeleton', () => {
  const archive = CdrArchive.open(read('re02_rect.cdr'));
  const riff = archive.riff();
  assert.equal(riff.formType, 'CDRT');
  const forms = [...riff.root.walk()]
    .filter((chunk) => chunk.isList)
    .map((chunk) => chunk.form);
  assert.ok(forms.includes('page'));
  assert.ok(forms.includes('gobj'));
  assert.ok(forms.includes('layr'));
  assert.ok(forms.includes('lgob'));
  assert.ok(forms.includes('trfl'));
  assert.ok(forms.includes('obj'));

  // `bbox` / `obbx` sit next to `lgob`, not inside it (verified on the corpus).
  const object = [...riff.root.walk()].find((c) => c.isList && c.form === 'obj');
  assert.ok(object);
  assert.deepEqual(
    object.children.map((c) => c.form ?? c.name),
    ['flgs', 'spid', 'bbox', 'obbx', 'usdn', 'lgob'],
  );
});

test('riff: every leaf descriptor in a modern file points inside its stream', () => {
  const archive = CdrArchive.open(read('test.cdr'));
  const riff = archive.riff();
  const streams = archive.dataStreams();
  const indirections = collectIndirections(riff.root, riff.bytes, archive.dataFileList);
  assert.ok(indirections.length > 50, `descriptors: ${indirections.length}`);

  let indirect = 0;
  for (const entry of indirections) {
    if (entry.record.isImmediate) continue;
    indirect += 1;
    assert.ok(entry.target.path, `unresolved stream id ${entry.record.streamId}`);
    const stream = streams.get(entry.target.path);
    assert.ok(stream, `missing stream ${entry.target.path}`);
    assert.ok(
      entry.record.offset + entry.record.size <= stream.length,
      `${entry.chunkId} @${entry.record.offset}+${entry.record.size} exceeds ${entry.target.path} (${stream.length})`,
    );
    assert.ok(entry.record.reserved === 0, `${entry.chunkId} reserved=${entry.record.reserved}`);
  }
  assert.ok(indirect > 40);
});

test('riff: stream ids resolve through dataFileList (never hard-coded)', () => {
  const archive = CdrArchive.open(read('test.cdr'));
  assert.ok(archive.dataFileList.length >= 3);
  // Order is file-specific (`test.cdr` lists Bitmaps.dat first) — resolve, never assume.
  assert.ok(archive.dataFileList.includes('page1.dat'));
  const riff = archive.riff();
  const entries = collectIndirections(riff.root, riff.bytes, archive.dataFileList);
  const page1 = entries.filter((e) => e.target.basename === 'page1.dat');
  assert.ok(page1.length > 10);
  assert.equal(dataFilePath('page1.dat'), 'content/data/page1.dat');
});

test('riff: descriptor records round-trip through toBytes()', () => {
  const record = new IndirectionRecord(2, 525, 0x1234, 0);
  const bytes = record.toBytes();
  assert.equal(bytes.length, 16);
  const parsed = IndirectionRecord.parse(bytes);
  assert.deepEqual(parsed.toJSON(), record.toJSON());
  assert.equal(parsed.end, 0x1234 + 525);
  assert.equal(new IndirectionRecord(0xffffffff, 4, 2600, 0).isImmediate, true);
});

test('riff: writeLeafChunk overwrites a payload in place', () => {
  const archive = CdrArchive.open(read('re02_rect.cdr'));
  const riff = archive.riff();
  const leaf = [...riff.root.walk()].find((c) => c.name === 'vrsn');
  const target = Uint8Array.from(riff.bytes);
  writeLeafChunk(target, leaf.offset, 'vrsn', Uint8Array.from([0x2c, 0x0a, 0, 0]));
  assert.deepEqual(Array.from(target.subarray(leaf.dataOffset, leaf.dataOffset + 4)), [0x2c, 0x0a, 0, 0]);
  // Root bytes stay the same length: the RIFF tree is never resized.
  assert.equal(target.length, riff.bytes.length);
});

test('riff: walkRiff convenience wrapper matches RiffFile.parse', async () => {
  const bytes = read('re02_rect.cdr');
  const archive = CdrArchive.open(bytes);
  const root = archive.riff().root;
  const walked = walkRiff(archive.riff().bytes);
  assert.equal(walked.formType, root.formType);
  assert.equal(walked.id, 'RIFF');
  await assert.rejects(async () => walkRiff(archive.riff().bytes.subarray(4)), BinaryError);
});
