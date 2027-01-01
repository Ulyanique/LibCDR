/**
 * ZIP layer tests: byte-exact round-trip of every sample plus inflate checks
 * against Node's zlib.
 *
 * Run: `node --test test/`
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { deflateRawSync, deflateSync, inflateRawSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ZipArchive } from '../src/zip/reader.js';
import { isZipRoundTripExact, writeArchive } from '../src/zip/writer.js';
import { inflateRaw, inflateZlib, adler32 } from '../src/zip/inflate.js';
import { crc32 } from '../src/zip/crc32.js';
import { CdrDocument } from '../src/model/document.js';
import { patchLodaOutlineColor } from '../src/payload/loda.js';
import { openDocument } from '../../web/convert.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const samplesDir = path.resolve(here, '../../samples');

const samples = readdirSync(samplesDir)
  .filter((name) => name.toLowerCase().endsWith('.cdr'))
  .map((name) => path.join(samplesDir, name));

/** @param {Uint8Array} a @param {Uint8Array} b */
function assertBytesEqual(a, b, message) {
  assert.equal(a.length, b.length, `${message}: length ${a.length} != ${b.length}`);
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) assert.fail(`${message}: byte ${i} differs (${a[i]} != ${b[i]})`);
  }
}

/**
 * Add a standard descriptor to one real sample entry, fixing ZIP offsets.
 * @param {Uint8Array} original
 * @param {string} entryPath
 * @param {boolean} signed
 * @param {boolean} localValues
 */
function withDataDescriptor(original, entryPath, signed, localValues) {
  const zip = ZipArchive.parse(original);
  const entry = zip.entry(entryPath);
  assert.ok(entry);
  const at = entry.dataOffset + entry.compressedSize;
  const length = signed ? 16 : 12;
  const bytes = new Uint8Array(original.length + length);
  bytes.set(original.subarray(0, at));
  bytes.set(original.subarray(at), at + length);
  const view = new DataView(bytes.buffer);
  let descriptor = at;
  if (signed) { view.setUint32(descriptor, 0x08074b50, true); descriptor += 4; }
  view.setUint32(descriptor, entry.crc, true);
  view.setUint32(descriptor + 4, entry.compressedSize, true);
  view.setUint32(descriptor + 8, entry.uncompressedSize, true);
  view.setUint16(entry.localHeaderOffset + 6, entry.flags | 8, true);
  if (!localValues) {
    view.setUint32(entry.localHeaderOffset + 14, 0, true);
    view.setUint32(entry.localHeaderOffset + 18, 0, true);
    view.setUint32(entry.localHeaderOffset + 22, 0, true);
  }
  let central = zip.centralDirectoryOffset + length;
  for (const candidate of zip.entries) {
    if (candidate === entry) view.setUint16(central + 8, candidate.flags | 8, true);
    const local = view.getUint32(central + 42, true);
    if (local >= at) view.setUint32(central + 42, local + length, true);
    central += 46 + view.getUint16(central + 28, true) + view.getUint16(central + 30, true) + view.getUint16(central + 32, true);
  }
  view.setUint32(zip.eocdOffset + length + 16, zip.centralDirectoryOffset + length, true);
  return bytes;
}

test('crc32 matches known values', () => {
  assert.equal(crc32(new TextEncoder().encode('')), 0);
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  assert.equal(crc32(new TextEncoder().encode('The quick brown fox jumps over the lazy dog')), 0x414fa339);
});

test('adler32 matches zlib', () => {
  const payload = new TextEncoder().encode('coreldraw zcf and riff');
  // Reference value from zlib.adler32(b'coreldraw zcf and riff').
  assert.equal(adler32(payload), 1637025857);
});

test('inflateRaw decodes Node zlib deflate output', () => {
  const cases = [
    '',
    'a',
    'hello world',
    'CorelDRAW '.repeat(500),
    // Highly compressible + incompressible mix
    Array.from({ length: 4000 }, (_, i) => String.fromCharCode((i * 31) % 256)).join(''),
  ];
  for (const text of cases) {
    const input = Buffer.from(text, 'latin1');
    const compressed = deflateRawSync(input);
    const out = inflateRaw(new Uint8Array(compressed));
    assert.equal(Buffer.from(out).toString('latin1'), text, `round-trip failed for ${text.length} bytes`);
  }
});

test('inflate limits output while decoding rather than after allocating it', () => {
  const bytes = Buffer.from('a'.repeat(8192));
  const raw = new Uint8Array(deflateRawSync(bytes));
  const wrapped = new Uint8Array(deflateSync(bytes));
  assert.throws(() => inflateRaw(raw, { maxSize: 128 }), /exceeds maxSize/);
  assert.throws(() => inflateZlib(wrapped, { maxSize: 128 }), /exceeds maxSize/);
  assert.equal(inflateRaw(raw, { maxSize: 8192 }).length, 8192);
  assert.throws(() => inflateRaw(raw, { maxSize: -1 }), /maxSize/);
  assert.throws(() => inflateRaw(new Uint8Array(deflateRawSync(Buffer.from('a'))), { maxSize: 0 }), /exceeds maxSize/);
});

test('zip: rejected compressors preserve pending streams and allow a correct retry', () => {
  /** @type {[string, (data: Uint8Array) => Uint8Array][]} */
  const compressors = [
    ['invalid bytes', () => Uint8Array.of(1, 2, 3)],
    ['wrong content', () => new Uint8Array(deflateRawSync(Buffer.from('wrong content')))],
    ['mutated input', data => { data.fill(0); return new Uint8Array(deflateRawSync(data)); }],
    ['wrong return type', /** @type {any} */ (() => [1, 2, 3])],
    ['throws', () => { throw new Error('compressor failed'); }],
  ];
  const original = new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr')));
  for (const [label, compressor] of compressors) {
    const doc = CdrDocument.open(original);
    const archive = doc.archive;
    const path = 'content/data/page1.dat';
    const held = archive.mutableStream(path);
    held[held.length - 1] ^= 1;
    const pending = Uint8Array.from(held);
    const entry = archive.zip.entry(path);
    assert.equal(entry.isModified, false);
    assert.throws(() => doc.write({ compression: 'deflate', deflateRaw: compressor }), /deflateRaw|compressor failed/, label);
    assert.equal(archive.isModified, true);
    assert.equal(entry.isModified, false, `${label}: ZIP metadata was not changed`);
    assert.equal(archive.mutableStream(path), held, `${label}: held buffer remains current`);
    assert.deepEqual(archive.read(path), pending);
    held[held.length - 1] ^= 1;
    const expected = Uint8Array.from(held);
    const written = doc.write({ compression: 'deflate', deflateRaw: data => new Uint8Array(deflateRawSync(data)) });
    const reopened = ZipArchive.parse(written);
    reopened.verifyCrc();
    assert.deepEqual(reopened.read(path), expected, `${label}: subsequent changes survive retry`);
  }
});

test('zip: late compression failure does not partially flush multiple pending entries', () => {
  const doc = CdrDocument.open(new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr'))));
  const archive = doc.archive;
  const paths = ['content/data/page1.dat', 'previews/thumbnail.png'];
  const held = paths.map(path => archive.mutableStream(path));
  held.forEach(bytes => { bytes[bytes.length - 1] ^= 1; });
  const before = held.map(bytes => Uint8Array.from(bytes));
  const entries = paths.map(path => archive.zip.entry(path));
  let calls = 0;
  assert.throws(() => doc.write({ compression: 'deflate', deflateRaw: data => {
    calls++;
    if (calls === 2) throw new Error('second compression failed');
    return new Uint8Array(deflateRawSync(data));
  } }), /second compression failed/);
  assert.equal(calls, 2);
  paths.forEach((path, index) => {
    assert.equal(archive.mutableStream(path), held[index]);
    assert.deepEqual(archive.read(path), before[index]);
    assert.equal(entries[index].isModified, false);
  });
  const written = ZipArchive.parse(doc.write());
  written.verifyCrc();
  paths.forEach((path, index) => assert.deepEqual(written.read(path), before[index]));
});

test('zip: compressor can safely reuse the same output buffer across entries', () => {
  const doc = CdrDocument.open(new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr'))));
  const paths = ['previews/thumbnail.png', 'previews/page1.png'];
  const expected = [new TextEncoder().encode('first payload '.repeat(40)), new TextEncoder().encode('second payload '.repeat(40))];
  paths.forEach((entryPath, index) => doc.archive.replaceEntry(entryPath, expected[index]));
  const scratch = new Uint8Array(4096);
  const result = doc.write({ compression: 'deflate', deflateRaw: data => {
    const compressed = deflateRawSync(data);
    scratch.fill(0);
    scratch.set(compressed);
    return scratch.subarray(0, compressed.length);
  } });
  const zip = ZipArchive.parse(result);
  zip.verifyCrc();
  paths.forEach((entryPath, index) => assert.deepEqual(zip.read(entryPath), expected[index]));
});

test('zip: empty entry can be written with verified raw DEFLATE', () => {
  const doc = CdrDocument.open(new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr'))));
  const entryPath = 'previews/thumbnail.png';
  doc.archive.replaceEntry(entryPath, new Uint8Array(0));
  const written = doc.write({ compression: 'deflate', deflateRaw: data => new Uint8Array(deflateRawSync(data)) });
  const zip = ZipArchive.parse(written);
  zip.verifyCrc();
  assert.deepEqual(zip.read(entryPath), new Uint8Array(0));
  assert.equal(zip.entry(entryPath).method, 8);
});

test('zip: an unknown replacement path does not flush other pending streams', () => {
  const doc = CdrDocument.open(new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr'))));
  const entryPath = 'content/data/page1.dat';
  const held = doc.archive.mutableStream(entryPath);
  held[0] ^= 1;
  doc.archive.replaceEntry('not-in-the-archive', Uint8Array.of(1));
  const before = Uint8Array.from(held);
  assert.throws(() => doc.write(), /cannot write unknown entry/);
  assert.equal(doc.archive.mutableStream(entryPath), held);
  assert.deepEqual(doc.archive.read(entryPath), before);
  assert.equal(doc.archive.zip.entry(entryPath).isModified, false);
});

test('zip: forged entry sizes do not drive an upfront allocation or unlimited output', () => {
  const archive = ZipArchive.parse(new Uint8Array(readFileSync(path.join(samplesDir, 'test.cdr'))));
  const entry = archive.entries.find((e) => e.method === 8 && e.uncompressedSize > 1);
  assert.ok(entry);
  entry.uncompressedSize = 1;
  assert.throws(() => entry.data(), /exceeds maxSize/);
  entry.uncompressedSize = 0xffffffff;
  assert.throws(() => entry.data(), /size mismatch/);
});

test('zip: configurable limits reject oversized archives before any entry is read', () => {
  const bytes = new Uint8Array(readFileSync(path.join(samplesDir, 'test.cdr')));
  const zip = ZipArchive.parse(bytes);
  const largest = Math.max(...zip.entries.map((e) => Math.max(e.uncompressedSize, e.method === 0 ? e.compressedSize : 0)));
  const total = zip.entries.reduce((sum, e) => sum + Math.max(e.uncompressedSize, e.method === 0 ? e.compressedSize : 0), 0);
  assert.equal(ZipArchive.parse(bytes, { maxZipEntryBytes: largest, maxZipTotalBytes: total, maxZipEntries: zip.entries.length }).entries.length, zip.entries.length);
  assert.throws(() => ZipArchive.parse(bytes, { maxZipEntryBytes: largest - 1 }), /maxZipEntryBytes/);
  assert.throws(() => ZipArchive.parse(bytes, { maxZipTotalBytes: total - 1 }), /maxZipTotalBytes/);
  assert.throws(() => ZipArchive.parse(bytes, { maxZipEntries: zip.entries.length - 1 }), /maxZipEntries/);
  assert.throws(() => ZipArchive.parse(bytes, { maxZipEntries: -1 }), /maxZipEntries/);
  assert.throws(() => ZipArchive.parse(bytes, { maxZipTotalBytes: Infinity }), /maxZipTotalBytes/);
  assert.throws(() => CdrDocument.open(bytes, { maxZipTotalBytes: 0 }), /maxZipTotalBytes/);

  // Forged central directory declaration is rejected even for a lazily read entry.
  const forged = bytes.slice();
  new DataView(forged.buffer, forged.byteOffset, forged.byteLength).setUint32(zip.centralDirectoryOffset + 24, 0xfffffffe, true);
  assert.throws(() => openDocument(forged), /maxZipEntryBytes/);
});

test('zip: optional CRC verification checks stored and deflated entries, including unused entries', () => {
  const bytes = new Uint8Array(readFileSync(path.join(samplesDir, 'test.cdr')));
  const zip = ZipArchive.parse(bytes);
  const stored = zip.entries.find((entry) => entry.method === 0 && entry.uncompressedSize > 0);
  const deflated = zip.entries.find((entry) => entry.method === 8 && entry.uncompressedSize > 0);
  assert.ok(stored && deflated, 'fixture exercises both compression methods');
  stored.verifyCrc();
  deflated.verifyCrc();
  zip.verifyCrc();
  stored.crc ^= 1;
  assert.throws(() => stored.verifyCrc(), /CRC-32 mismatch/);
  stored.crc ^= 1;
  stored.rawData[0] ^= 1;
  assert.throws(() => stored.verifyCrc(), /CRC-32 mismatch/);
  stored.rawData[0] ^= 1;
  deflated.crc ^= 1;
  assert.throws(() => zip.verifyCrc(), /CRC-32 mismatch/);
  deflated.crc ^= 1;
  stored.uncompressedSize++;
  assert.throws(() => stored.verifyCrc(), /ZIP size mismatch/);
  stored.setData('replacement');
  stored.verifyCrc();
  const originalMethod = deflated.method;
  deflated.method = 99;
  assert.throws(() => deflated.verifyCrc(), /unsupported ZIP compression method/);
  deflated.method = originalMethod;

  const damaged = bytes.slice();
  const view = new DataView(damaged.buffer, damaged.byteOffset, damaged.byteLength);
  let pos = zip.centralDirectoryOffset;
  for (let i = 1; i < zip.entries.length; i++) {
    pos += 46 + view.getUint16(pos + 28, true) + view.getUint16(pos + 30, true) + view.getUint16(pos + 32, true);
  }
  view.setUint32(pos + 16, view.getUint32(pos + 16, true) ^ 1, true);
  const lastLocal = zip.entries[zip.entries.length - 1].localHeaderOffset;
  view.setUint32(lastLocal + 14, view.getUint32(lastLocal + 14, true) ^ 1, true);
  assert.doesNotThrow(() => CdrDocument.open(damaged));
  assert.throws(() => CdrDocument.open(damaged, { verifyZipCrc: true }), /CRC-32 mismatch/);
  assert.doesNotThrow(() => CdrDocument.open(bytes, { verifyZipCrc: true }));
  assert.throws(() => CdrDocument.open(damaged, { verifyZipCrc: true, maxZipEntries: 0 }), /maxZipEntries/);
});

test('zip: duplicate stream names are diagnosed and object or archive edits are refused', () => {
  const original = new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr')));
  const source = CdrDocument.open(original);
  const object = [...source.objects()].find(item => item.refs.loda);
  const ref = object.refs.loda;
  const zip = ZipArchive.parse(original);
  const first = zip.entry(ref.stream);
  const changed = Uint8Array.from(first.data());
  patchLodaOutlineColor(changed.subarray(ref.offset, ref.offset + ref.size), [255, 0, 0, 0]);
  const duplicate = /** @type {import('../src/zip/reader.js').ZipEntry} */ (Object.assign(Object.create(Object.getPrototypeOf(first)), first));
  duplicate.setData(changed);
  zip.entries.push(duplicate);
  const bytes = writeArchive(zip);
  const parsed = ZipArchive.parse(bytes);
  parsed.verifyCrc();
  assert.equal(isZipRoundTripExact(parsed, bytes), true, 'duplicate names are distinct from byte-preservation checks');
  assert.equal(parsed.hasDuplicateNames(), true);
  assert.deepEqual(parsed.duplicateNameSummary(), { groups: 1, extraEntries: 1,
    examples: [{ name: ref.stream, count: 2, nameTruncated: false }], truncated: false });
  assert.equal(parsed.entries.filter(entry => entry.name === ref.stream).length, 2);
  assert.deepEqual(parsed.read(ref.stream), changed, 'this reader explicitly selects the last decoded name');
  const doc = CdrDocument.open(bytes, { verifyZipCrc: true });
  const current = [...doc.objects()].find(item => item.refs.loda);
  assert.deepEqual(current.stroke.color, { space: 'cmyk', c: 255, m: 0, y: 0, k: 0 });
  assert.ok(doc.diagnostics().warnings.some(warning => /ZIP contains 1 duplicate entry/.test(warning)));
  assert.deepEqual(doc.diagnostics().zipDuplicateEntries, { available: true, groups: 1, extraEntries: 1,
    examples: [{ name: ref.stream, count: 2, nameTruncated: false }], truncated: false });
  assert.deepEqual(doc.write(), bytes, 'unmodified original is still byte-exact');
  const before = Uint8Array.from(doc.archive.read(ref.stream));
  const model = JSON.stringify(current.toJSON());
  for (const operation of [
    () => doc.translateObjectMm(current, 1, 0),
    () => doc.rotateObjectDeg(current, 45),
    () => doc.scaleObject(current, 2, 2),
    () => doc.setObjectOutlineWidth(current, 1.13),
    () => doc.setObjectOutlineColor(current, { c: 0, m: 0, y: 0, k: 255 }),
  ]) assert.throws(operation, /duplicate entry names/);
  assert.equal(doc.archive.isModified, false);
  assert.deepEqual(doc.archive.read(ref.stream), before);
  assert.equal(JSON.stringify(current.toJSON()), model);
  for (const mode of ['replacement', 'mutable', 'zip']) {
    const fresh = CdrDocument.open(bytes, { verifyZipCrc: true });
    const path = 'previews/thumbnail.png';
    if (mode === 'replacement') fresh.archive.replaceEntry(path, Uint8Array.of(1));
    if (mode === 'mutable') fresh.archive.mutableStream(path)[0] ^= 1;
    if (mode === 'zip') fresh.archive.zip.entry(path).setData(Uint8Array.of(1));
    const pending = Uint8Array.from(fresh.archive.read(path));
    assert.throws(() => fresh.write(), /cannot rewrite ZIP with duplicate entry names/, mode);
    assert.equal(fresh.archive.isModified, true);
    assert.deepEqual(fresh.archive.read(path), pending);
  }
});

test('zip: duplicate unrelated entries also block supported fill edits', () => {
  const original = new Uint8Array(readFileSync(path.join(samplesDir, 're03_rect_fill_c100.cdr')));
  const zip = ZipArchive.parse(original);
  const entry = zip.entry('previews/thumbnail.png');
  const duplicate = /** @type {import('../src/zip/reader.js').ZipEntry} */ (Object.assign(Object.create(Object.getPrototypeOf(entry)), entry));
  duplicate.setData(Uint8Array.from(entry.data()));
  zip.entries.push(duplicate);
  const doc = CdrDocument.open(writeArchive(zip), { verifyZipCrc: true });
  const object = [...doc.objects()].find(item => item.refs.loda);
  assert.ok(object.fill);
  const before = Uint8Array.from(doc.archive.streamByPath(object.refs.loda.stream));
  assert.throws(() => doc.setObjectFill(object, { c: 0, m: 255, y: 0, k: 0 }), /duplicate entry names/);
  assert.equal(doc.archive.isModified, false);
  assert.deepEqual(doc.archive.streamByPath(object.refs.loda.stream), before);
});

test('zip: duplicate-name summaries bound examples and preserve exact totals', () => {
  const zip = ZipArchive.parse(new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr'))));
  const entry = zip.entries[0];
  for (let index = 0; index < 21; index++) {
    const name = index === 0 ? 'a'.repeat(300) : `duplicate-${index}`;
    for (let repeat = 0; repeat < 2; repeat++) {
      const clone = /** @type {import('../src/zip/reader.js').ZipEntry} */ (Object.assign(Object.create(Object.getPrototypeOf(entry)), entry, { name }));
      zip.entries.push(clone);
    }
  }
  const summary = zip.duplicateNameSummary();
  assert.equal(summary.groups, 21);
  assert.equal(summary.extraEntries, 21);
  assert.equal(summary.examples.length, 20);
  assert.equal(summary.truncated, true);
  assert.equal(summary.examples[0].name.length, 256);
  assert.equal(summary.examples[0].nameTruncated, true);
  assert.equal(summary.examples[1].nameTruncated, false);
});

test('zip: encryption-related flags in either header prevent decoded access and rewriting', () => {
  const original = new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr')));
  const source = ZipArchive.parse(original);
  const target = source.entry('previews/thumbnail.png');
  let central = source.centralDirectoryOffset;
  const originalView = new DataView(original.buffer, original.byteOffset, original.byteLength);
  for (const entry of source.entries) {
    if (entry === target) break;
    central += 46 + originalView.getUint16(central + 28, true) + originalView.getUint16(central + 30, true) + originalView.getUint16(central + 32, true);
  }
  // The synthetic bytes are not encrypted: only header bits are set, so the
  // tests exercise refusal without making claims about actual encrypted files.
  for (const bit of [0x0001, 0x0040, 0x2000]) for (const header of ['local', 'central', 'both']) {
    const bytes = Uint8Array.from(original);
    const view = new DataView(bytes.buffer);
    if (header !== 'central') view.setUint16(target.localHeaderOffset + 6, target.flags | bit, true);
    if (header !== 'local') view.setUint16(central + 8, target.flags | bit, true);
    const zip = ZipArchive.parse(bytes);
    const entry = zip.entry(target.name);
    assert.equal(entry.hasEncryptionFlag, true);
    assert.equal(entry.flags, target.flags | (header === 'local' ? 0 : bit));
    assert.equal(entry.localFlags, target.flags | (header === 'central' ? 0 : bit));
    assert.throws(() => entry.data(), /unsupported encryption-related flags/);
    assert.throws(() => entry.verifyCrc(), /unsupported encryption-related flags/);
    assert.throws(() => entry.setData(Uint8Array.of(1)), /unsupported encryption-related flags/);
    assert.equal(entry.isModified, false);
    assert.throws(() => zip.verifyCrc(), /unsupported encryption-related flags/);
    const doc = CdrDocument.open(bytes);
    const report = doc.diagnostics();
    assert.equal(report.zipEncryptionFlags.available, true);
    assert.equal(report.zipEncryptionFlags.entries, 1);
    assert.deepEqual(report.zipEncryptionFlags.examples[0], { name: target.name, flags: entry.flags, localFlags: entry.localFlags, nameTruncated: false });
    assert.ok(report.warnings.some(warning => warning.includes('encryption-flagged')));
    assert.deepEqual(doc.write(), bytes, 'an unmodified archive is retained exactly');
    assert.throws(() => doc.archive.read(target.name), /unsupported encryption-related flags/);
    assert.throws(() => doc.archive.streamByPath(target.name), /unsupported encryption-related flags/);
    assert.throws(() => doc.archive.replaceEntry(target.name, Uint8Array.of(1)), /unsupported encryption-related flags/);
    assert.throws(() => doc.archive.mutableStream(target.name), /unsupported encryption-related flags/);
    const object = [...doc.objects()].find(item => item.refs.loda);
    const before = Uint8Array.from(doc.archive.streamByPath(object.refs.loda.stream));
    assert.throws(() => doc.setObjectOutlineColor(object, { c: 255, m: 0, y: 0, k: 0 }), /ZIP with encryption-related flags/);
    assert.equal(doc.archive.isModified, false);
    assert.deepEqual(doc.archive.streamByPath(object.refs.loda.stream), before);
    doc.archive.replaceEntry('previews/page1.png', Uint8Array.of(4, 5));
    assert.throws(() => doc.write(), /cannot rewrite ZIP with encryption-related flags/);
    assert.deepEqual(doc.archive.read('previews/page1.png'), Uint8Array.of(4, 5));
    entry.replacement = Uint8Array.of(9);
    assert.throws(() => writeArchive(zip), /unsupported encryption-related flags/);
  }
});

test('zip: an encryption-flagged required root fails opening explicitly', () => {
  const original = new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr')));
  const zip = ZipArchive.parse(original);
  zip.entry('content/root.dat').flags |= 1; // synthetic flag only
  const bytes = writeArchive(zip);
  assert.throws(() => CdrDocument.open(bytes), /content\/root\.dat.*unsupported encryption-related flags/);
  assert.throws(() => CdrDocument.open(bytes, { verifyZipCrc: true }), /unsupported encryption-related flags/);
});

test('zip: encryption-flag summaries bound examples and retain both header values', () => {
  const zip = ZipArchive.parse(new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr'))));
  const template = zip.entries[0];
  for (let index = 0; index < 21; index++) {
    const entry = /** @type {import('../src/zip/reader.js').ZipEntry} */ (Object.assign(Object.create(Object.getPrototypeOf(template)), template));
    entry.name = index === 0 ? 'x'.repeat(300) : `entry-${index}`;
    entry.localFlags |= 1;
    zip.entries.push(entry);
  }
  const summary = zip.encryptionFlagSummary();
  assert.equal(summary.entries, 21);
  assert.equal(summary.examples.length, 20);
  assert.equal(summary.truncated, true);
  assert.equal(summary.examples[0].name.length, 256);
  assert.equal(summary.examples[0].nameTruncated, true);
  assert.ok(summary.examples[0].localFlags & 1);
});

test('zip: valid ZIP64 end record remains readable', () => {
  const original = new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr')));
  const archive = ZipArchive.parse(original);
  const end = archive.eocdOffset;
  const bytes = new Uint8Array(original.length + 76);
  bytes.set(original.subarray(0, end));
  bytes.set(original.subarray(end), end + 76);
  const view = new DataView(bytes.buffer);
  view.setUint32(end, 0x06064b50, true);
  view.setBigUint64(end + 4, 44n, true);
  view.setUint16(end + 12, 45, true);
  view.setUint16(end + 14, 45, true);
  view.setBigUint64(end + 24, BigInt(archive.entries.length), true);
  view.setBigUint64(end + 32, BigInt(archive.entries.length), true);
  view.setBigUint64(end + 40, BigInt(end - archive.centralDirectoryOffset), true);
  view.setBigUint64(end + 48, BigInt(archive.centralDirectoryOffset), true);
  const locator = end + 56;
  view.setUint32(locator, 0x07064b50, true);
  view.setBigUint64(locator + 8, BigInt(end), true);
  view.setUint32(locator + 16, 1, true);
  const eocd = end + 76;
  view.setUint16(eocd + 8, 0xffff, true);
  view.setUint16(eocd + 10, 0xffff, true);
  view.setUint32(eocd + 12, 0xffffffff, true);
  view.setUint32(eocd + 16, 0xffffffff, true);
  assert.equal(ZipArchive.parse(bytes).entries.length, archive.entries.length);
  view.setBigUint64(end + 4, 43n, true);
  assert.throws(() => ZipArchive.parse(bytes), /ZIP64: invalid end-of-central-directory record size/);

  // ZIP64 entry extra contains only the fields whose central values are sentinels.
  const entryBytes = original.slice();
  const entryView = new DataView(entryBytes.buffer);
  const cd = archive.centralDirectoryOffset;
  const extra = cd + 46 + entryView.getUint16(cd + 28, true);
  assert.ok(archive.entries[0].centralExtra.length >= 12);
  entryView.setUint16(extra, 1, true);
  entryView.setUint16(extra + 2, 8, true);
  entryView.setBigUint64(extra + 4, BigInt(archive.entries[0].uncompressedSize), true);
  entryView.setUint32(cd + 24, 0xffffffff, true);
  assert.equal(ZipArchive.parse(entryBytes).entries[0].uncompressedSize, archive.entries[0].uncompressedSize);
});

test('zip: verified signed and unsigned 32-bit descriptors survive object edits', () => {
  const original = new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr')));
  const entryPath = 'content/data/page1.dat';
  /** @type {('store'|'deflate')[]} */
  const compressions = ['store', 'deflate'];
  for (const signed of [false, true]) for (const localValues of [false, true]) for (const compression of compressions) {
    const source = withDataDescriptor(original, entryPath, signed, localValues);
    const parsed = ZipArchive.parse(source);
    parsed.verifyCrc();
    assert.equal(parsed.entry(entryPath).dataDescriptor?.signed, signed);
    assert.equal(isZipRoundTripExact(parsed, source), true);
    assert.deepEqual(writeArchive(parsed), source);
    const doc = CdrDocument.open(source, { verifyZipCrc: true });
    assert.equal(doc.diagnostics().warnings.some(warning => warning.includes('ZIP container cannot be rewritten')), false);
    const object = [...doc.objects()].find(item => item.refs.loda);
    assert.equal(object.refs.loda.stream, entryPath);
    doc.setObjectOutlineColor(object, { c: 255, m: 0, y: 0, k: 0 });
    const output = doc.write({ compression, deflateRaw: data => new Uint8Array(deflateRawSync(data)) });
    const written = ZipArchive.parse(output);
    written.verifyCrc();
    const entry = written.entry(entryPath);
    assert.equal(entry.dataDescriptor?.signed, signed);
    assert.equal(entry.method, compression === 'deflate' ? 8 : 0);
    const header = new DataView(output.buffer, output.byteOffset + entry.localHeaderOffset, 30);
    assert.equal(header.getUint32(14, true), localValues ? entry.crc : 0);
    assert.equal(header.getUint32(18, true), localValues ? entry.compressedSize : 0);
    assert.equal(header.getUint32(22, true), localValues ? entry.uncompressedSize : 0);
    if (compression === 'deflate') assert.deepEqual(new Uint8Array(inflateRawSync(entry.rawData)), written.read(entryPath));
    const reopened = CdrDocument.open(output, { verifyZipCrc: true });
    const saved = [...reopened.objects()].find(item => item.refs.loda);
    assert.deepEqual(saved.stroke.color, { space: 'cmyk', c: 255, m: 0, y: 0, k: 0 });
  }
});

test('zip: untouched descriptors stay byte-exact when another entry changes', () => {
  const original = new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr')));
  const entryPath = 'content/data/page1.dat';
  for (const signed of [false, true]) {
    const source = withDataDescriptor(original, entryPath, signed, false);
    const before = ZipArchive.parse(source).entry(entryPath);
    const length = signed ? 16 : 12;
    const descriptorBytes = source.subarray(before.dataOffset + before.compressedSize, before.dataOffset + before.compressedSize + length);
    const doc = CdrDocument.open(source);
    doc.archive.replaceEntry('previews/thumbnail.png', Uint8Array.of(7, 8, 9));
    const output = doc.write();
    const zip = ZipArchive.parse(output);
    zip.verifyCrc();
    const after = zip.entry(entryPath);
    assert.equal(after.dataDescriptor?.signed, signed);
    assert.deepEqual(output.subarray(after.dataOffset + after.compressedSize, after.dataOffset + after.compressedSize + length), descriptorBytes);
    assert.deepEqual(after.rawData, before.rawData);
  }
});

test('zip: mismatched data descriptors remain readable but cannot be rewritten silently', () => {
  const original = new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr')));
  const entryPath = 'content/data/page1.dat';
  for (const failure of ['descriptor-crc', 'local-size']) {
    const bytes = withDataDescriptor(original, entryPath, true, false);
    const entry = ZipArchive.parse(bytes).entry(entryPath);
    const view = new DataView(bytes.buffer);
    if (failure === 'descriptor-crc') view.setUint32(entry.dataOffset + entry.compressedSize + 4, entry.crc ^ 1, true);
    if (failure === 'local-size') view.setUint32(entry.localHeaderOffset + 18, entry.compressedSize + 1, true);
    const zip = ZipArchive.parse(bytes);
    zip.verifyCrc();
    assert.equal(zip.entry(entryPath).dataDescriptor, null);
    assert.equal(isZipRoundTripExact(zip, bytes), false);
    const doc = CdrDocument.open(bytes, { verifyZipCrc: true });
    assert.ok(doc.diagnostics().warnings.some(warning => warning.includes('ZIP container cannot be rewritten')));
    assert.deepEqual(doc.write(), bytes);
    const object = [...doc.objects()].find(item => item.refs.loda);
    doc.setObjectOutlineColor(object, { c: 255, m: 0, y: 0, k: 0 });
    assert.throws(() => doc.write(), /cannot rewrite ZIP without changing original container bytes/);
  }
});

test('zip: document writer refuses to discard ZIP64 or trailing container data', () => {
  const original = new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr')));
  const zip = ZipArchive.parse(original);
  assert.equal(isZipRoundTripExact(zip, original), true);
  const trailing = new Uint8Array(original.length + 5);
  trailing.set(original);
  trailing.set([0x64, 0x61, 0x74, 0x61, 0xff], original.length);
  const end = zip.eocdOffset;
  const zip64 = new Uint8Array(original.length + 76);
  zip64.set(original.subarray(0, end));
  zip64.set(original.subarray(end), end + 76);
  const view = new DataView(zip64.buffer);
  view.setUint32(end, 0x06064b50, true);
  view.setBigUint64(end + 4, 44n, true);
  view.setUint16(end + 12, 45, true);
  view.setUint16(end + 14, 45, true);
  view.setBigUint64(end + 24, BigInt(zip.entries.length), true);
  view.setBigUint64(end + 32, BigInt(zip.entries.length), true);
  view.setBigUint64(end + 40, BigInt(end - zip.centralDirectoryOffset), true);
  view.setBigUint64(end + 48, BigInt(zip.centralDirectoryOffset), true);
  view.setUint32(end + 56, 0x07064b50, true);
  view.setBigUint64(end + 64, BigInt(end), true);
  view.setUint32(end + 72, 1, true);
  view.setUint16(end + 84, 0xffff, true);
  view.setUint16(end + 86, 0xffff, true);
  view.setUint32(end + 88, 0xffffffff, true);
  view.setUint32(end + 92, 0xffffffff, true);
  /** @type {[string, Uint8Array][]} */
  const variants = [['trailing', trailing], ['ZIP64', zip64]];
  for (const [label, bytes] of variants) {
    assert.equal(isZipRoundTripExact(ZipArchive.parse(bytes), bytes), false, label);
    for (const mode of ['object', 'replacement', 'zip']) {
      const doc = CdrDocument.open(bytes, { verifyZipCrc: true });
      assert.ok(doc.diagnostics().warnings.some(warning => warning.includes('ZIP container cannot be rewritten byte-exactly')), `${label}: diagnostics exposes the write limitation`);
      assert.ok(doc.summary().warnings.some(warning => warning.includes('ZIP container cannot be rewritten byte-exactly')), `${label}: summary exposes the write limitation`);
      assert.deepEqual(doc.write(), bytes, `${label}: unmodified original stays readable and byte-exact`);
      const object = [...doc.objects()].find(item => item.refs.loda);
      const path = object.refs.loda.stream;
      if (mode === 'object') doc.setObjectOutlineColor(object, { c: 255, m: 0, y: 0, k: 0 });
      if (mode === 'replacement') doc.archive.replaceEntry('previews/thumbnail.png', Uint8Array.of(7));
      if (mode === 'zip') doc.archive.zip.entry('previews/thumbnail.png').setData(Uint8Array.of(7));
      const pending = Uint8Array.from(doc.archive.read(path));
      const model = JSON.stringify(object.toJSON());
      assert.throws(() => doc.write(), /cannot rewrite ZIP without changing original container bytes/, `${label}/${mode}`);
      assert.equal(doc.archive.isModified, true);
      assert.deepEqual(doc.archive.read(path), pending, `${label}/${mode} keeps pending stream`);
      assert.equal(JSON.stringify(object.toJSON()), model);
      assert.deepEqual(doc.archive.bytes, bytes);
    }
  }
});

test('zip: malformed directory records and ZIP64 metadata are bounded', () => {
  const original = new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr')));
  const archive = ZipArchive.parse(original);
  const cd = archive.centralDirectoryOffset;
  const eocd = archive.eocdOffset;
  const corrupt = (change) => {
    const bytes = original.slice();
    change(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), bytes);
    return bytes;
  };
  assert.throws(() => ZipArchive.parse(corrupt((view) => view.setUint32(eocd + 12, 45, true))), /truncated central directory/);
  assert.throws(() => ZipArchive.parse(corrupt((view) => view.setUint16(cd + 28, 0xffff, true))), /central directory entry out of bounds/);
  assert.throws(() => ZipArchive.parse(corrupt((view) => view.setUint32(eocd + 16, 0xfffffffe, true))), /central directory out of bounds/);
  assert.throws(() => ZipArchive.parse(corrupt((view) => view.setUint16(eocd + 10, 0xffff, true))), /ZIP64: missing or truncated locator/);
  assert.throws(() => ZipArchive.parse(corrupt((view) => {
    view.setUint32(cd + 24, 0xffffffff, true);
    const nameLength = view.getUint16(cd + 28, true);
    const extra = cd + 46 + nameLength;
    view.setUint16(extra, 1, true);
    view.setUint16(extra + 2, 0, true);
  })), /ZIP64: truncated entry extra field/);
});

test('inflateZlib verifies the Adler-32 trailer', () => {
  const text = 'zlib framed payload '.repeat(50);
  const compressed = new Uint8Array(deflateSync(Buffer.from(text, 'latin1')));
  assert.equal(Buffer.from(inflateZlib(compressed)).toString('latin1'), text);
  const corrupted = Uint8Array.from(compressed);
  corrupted[corrupted.length - 1] ^= 0xff;
  assert.throws(() => inflateZlib(corrupted), /Adler-32/);
});

for (const file of samples) {
  const name = path.basename(file);

  test(`zip: every entry inflates identically for ${name}`, () => {
    const bytes = new Uint8Array(readFileSync(file));
    const zip = ZipArchive.parse(bytes);
    assert.ok(zip.entries.length > 0, 'archive has entries');
    for (const entry of zip.entries) {
      if (entry.isDirectory) continue;
      const data = entry.data();
      assert.equal(data.length, entry.uncompressedSize, `${entry.name} size`);
      assert.equal(crc32(data), entry.crc >>> 0, `${entry.name} crc`);
    }
  });

  test(`zip: parse → write is byte-identical for ${name}`, () => {
    const bytes = new Uint8Array(readFileSync(file));
    const zip = ZipArchive.parse(bytes);
    const out = writeArchive(zip);
    assertBytesEqual(out, bytes, name);
  });

  test(`zip: edited entry is re-encoded and reopens for ${name}`, () => {
    const bytes = new Uint8Array(readFileSync(file));
    const zip = ZipArchive.parse(bytes);
    const target = zip.entries.find((entry) => !entry.isDirectory && entry.method === 0);
    if (!target) return; // no stored entry to edit; covered elsewhere
    zip.entry(target.name).setData(new TextEncoder().encode('patched-payload'));
    const out = writeArchive(zip);
    const reopened = ZipArchive.parse(out);
    assert.equal(reopened.entry(target.name).text(), 'patched-payload');
    // untouched entries keep their original compressed bytes
    for (const entry of reopened.entries) {
      if (entry.name === target.name) continue;
      const original = zip.entries.find((e) => e.name === entry.name);
      if (!original.isModified) {
        assertBytesEqual(entry.rawData, original.rawData, `${entry.name} raw data`);
      }
    }
  });

  test(`zip: deflate recompression path works for ${name}`, () => {
    const bytes = new Uint8Array(readFileSync(file));
    const zip = ZipArchive.parse(bytes);
    const target = zip.entries.find((entry) => !entry.isDirectory);
    target.setData(new TextEncoder().encode('x'.repeat(1000)));
    const out = writeArchive(zip, {
      compression: 'deflate',
      deflateRaw: (data) => new Uint8Array(deflateRawSync(data)),
    });
    const reopened = ZipArchive.parse(out);
    assert.equal(reopened.entry(target.name).text(), 'x'.repeat(1000));
  });
}

test('zip: conflicting local headers are reported and cannot be silently read or rewritten', () => {
  const original = new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr')));
  const source = ZipArchive.parse(original);
  const target = source.entry('previews/thumbnail.png');
  let central = source.centralDirectoryOffset;
  const originalView = new DataView(original.buffer, original.byteOffset, original.byteLength);
  for (const entry of source.entries) {
    if (entry === target) break;
    central += 46 + originalView.getUint16(central + 28, true) + originalView.getUint16(central + 30, true) + originalView.getUint16(central + 32, true);
  }
  const local = target.localHeaderOffset;
  /** @type {[string, (view: DataView, bytes: Uint8Array) => void][]} */
  const cases = [
    ['name', (v, b) => { b[local + 30] ^= 1; }],
    ['flags', v => v.setUint16(local + 6, target.flags ^ 2, true)],
    ['method', v => v.setUint16(local + 8, target.method ^ 8, true)],
    ['crc', v => v.setUint32(local + 14, target.crc ^ 1, true)],
    ['compressed-size', v => v.setUint32(local + 18, target.compressedSize + 1, true)],
    ['uncompressed-size', v => v.setUint32(local + 22, target.uncompressedSize + 1, true)],
    ['stored-size', v => v.setUint32(central + 24, target.uncompressedSize + 1, true)],
  ];
  for (const [issue, corrupt] of cases) {
    const bytes = Uint8Array.from(original);
    corrupt(new DataView(bytes.buffer), bytes);
    const doc = CdrDocument.open(bytes);
    const entry = doc.archive.zip.entry(target.name);
    assert.ok(entry.headerIssues.includes(issue), issue);
    assert.throws(() => entry.data(), /conflicting headers or sizes/);
    assert.throws(() => entry.setData(Uint8Array.of(1)), /conflicting headers or sizes/);
    const report = doc.diagnostics();
    assert.equal(report.zipHeaderIssues.entries, 1);
    assert.ok(report.zipHeaderIssues.examples[0].issues.includes(issue));
    assert.ok(report.warnings.some(w => w.includes('conflicting headers')));
    assert.deepEqual(doc.write(), bytes);
    const object = [...doc.objects()].find(item => item.refs.loda);
    assert.throws(() => doc.setObjectOutlineColor(object, { c: 255, m: 0, y: 0, k: 0 }), /conflicting entry headers/);
    doc.archive.replaceEntry('previews/page1.png', Uint8Array.of(1));
    assert.throws(() => doc.write(), /conflicting entry headers/);
  }
});

test('zip: local ZIP64 size markers are counted as an unverified comparison', () => {
  const bytes = new Uint8Array(readFileSync(path.join(samplesDir, 're02_rect.cdr')));
  const target = ZipArchive.parse(bytes).entry('previews/thumbnail.png');
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(target.localHeaderOffset + 18, 0xffffffff, true);
  const zip = ZipArchive.parse(bytes);
  assert.equal(zip.headerIssueSummary().localSizeComparisonSkipped, 1);
  assert.equal(zip.headerIssueSummary().entries, 0);
  // A marker alone does not prove the ZIP64 extra field is valid.
});
