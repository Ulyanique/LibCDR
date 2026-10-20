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
  const riff = archive.riff();
  assert.equal(riff.formType, 'CDRF');
  const lists = riff.root.children.filter((c) => c.isList);
  assert.equal(lists.length, 2);
  for (const list of lists) assert.equal(list.children.length, 0);
  assert.equal(riff.warnings.length, 2);
  assert.match(riff.warnings[0], /LIST cmpr/);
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
