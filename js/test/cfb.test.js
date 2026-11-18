/**
 * OLE2 compound files (`ole2` chunks) and the presentation carve.
 *
 * The builder below makes the smallest spec-shaped CFB v3 file: three
 * directory entries (root, one `Embedding 1` storage, one presentation
 * stream) and regular FAT sectors, which is the layout Corel X4 writes
 * for an embedded Photoshop image.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';
import { CdrDocument, ResourceLimitError, parseCompoundFile, extractOlePresentationBitmap } from '../src/index.js';

const SECTOR = 512;
const END = 0xfffffffe;
const FREE = 0xffffffff;

/** A 4×2 24-bpp bottom-up DIB with a couple of recognisable pixels. */
function buildDib() {
  const width = 4;
  const height = 2;
  const stride = 12;
  const bytes = new Uint8Array(40 + stride * height);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, 40, true);
  dv.setInt32(4, width, true);
  dv.setInt32(8, height, true);
  dv.setUint16(12, 1, true);
  dv.setUint16(14, 24, true);
  // bottom row first: BGR triples
  bytes.set([0, 0, 255, 0, 255, 0, 255, 0, 0, 9, 9, 9], 40);
  bytes.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 40 + stride);
  return bytes;
}

/** Wrap a DIB in the kind of envelope an OlePres stream carries. */
function buildPresentation() {
  const dib = buildDib();
  const bytes = new Uint8Array(114 + dib.length);
  bytes.fill(0xaa, 0, 114);
  bytes.set(dib, 114);
  return bytes;
}

function dirEntry(name, type, child, start, size) {
  const entry = new Uint8Array(128);
  const encoded = new TextEncoder().encode(name);
  // UTF-16LE without terminator handling: names here are ASCII/control chars.
  for (let i = 0; i < name.length; i += 1) entry[i * 2] = name.charCodeAt(i);
  entry[name.length * 2] = 0;
  const dv = new DataView(entry.buffer);
  dv.setUint16(64, (name.length + 1) * 2, true);
  entry[66] = type;
  dv.setUint32(68, FREE, true); // left
  dv.setUint32(72, FREE, true); // right
  dv.setUint32(76, child, true);
  dv.setUint32(116, start, true);
  dv.setUint32(120, size, true);
  void encoded;
  return entry;
}

/** Build a minimal CFB holding `Embedding 1/\x02OlePres000`. */
function buildCompoundFile(streamBytes) {
  const dataSectors = Math.ceil(streamBytes.length / SECTOR);
  // sector 0: FAT, sector 1: directory, sectors 2..: stream data
  const total = 2 + dataSectors;
  const bytes = new Uint8Array(SECTOR * (1 + total));
  const dv = new DataView(bytes.buffer);
  bytes.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
  dv.setUint16(24, 0x003e, true);
  dv.setUint16(28, 3, true); // major version
  dv.setUint16(30, 9, true); // sector shift
  dv.setUint16(32, 6, true); // mini sector shift
  dv.setUint32(44, 1, true); // FAT sectors
  dv.setUint32(48, 1, true); // first directory sector
  dv.setUint32(56, 4096, true); // mini cutoff
  dv.setUint32(60, END, true); // first miniFAT sector
  dv.setUint32(64, 0, true);
  dv.setUint32(68, END, true); // first DIFAT sector
  dv.setUint32(72, 0, true);
  dv.setUint32(76, 0, true); // DIFAT[0] = FAT sector 0
  for (let i = 1; i < 109; i += 1) dv.setUint32(76 + i * 4, FREE, true);
  bytes.set(streamBytes, SECTOR * (1 + 2));
  // FAT (file sector 0 = bytes at SECTOR*1)
  const fatAt = SECTOR;
  dv.setUint32(fatAt, 0xfffffffd, true); // FAT itself
  dv.setUint32(fatAt + 4, END, true); // directory chain end
  for (let s = 0; s < dataSectors; s += 1) {
    dv.setUint32(fatAt + (2 + s) * 4, s === dataSectors - 1 ? END : 3 + s, true);
  }
  // Directory (file sector 1)
  const dirAt = SECTOR * 2;
  const entries = [
    dirEntry('Root Entry', 5, 1, END, 0),
    dirEntry('Embedding 1', 1, 2, END, 0),
    dirEntry('\x02OlePres000', 2, FREE, 2, streamBytes.length),
  ];
  entries.forEach((entry, i) => bytes.set(entry, dirAt + i * 128));
  return bytes;
}

test('parseCompoundFile extracts streams by path', () => {
  const presentation = buildPresentation();
  const streams = parseCompoundFile(buildCompoundFile(presentation));
  assert.ok(streams);
  assert.deepEqual([...streams.keys()], ['Embedding 1/\x02OlePres000']);
  assert.deepEqual(streams.get('Embedding 1/\x02OlePres000'), presentation);
});

test('parseCompoundFile rejects non-compound bytes', () => {
  assert.equal(parseCompoundFile(new Uint8Array(1024)), null);
  assert.equal(parseCompoundFile(new Uint8Array(0)), null);
});

test('extractOlePresentationBitmap carves the DIB out of the envelope', () => {
  const bitmap = extractOlePresentationBitmap(buildPresentation());
  assert.ok(bitmap);
  assert.equal(bitmap.width, 4);
  assert.equal(bitmap.height, 2);
  assert.equal(bitmap.bitsPerPixel, 24);
  assert.equal(bitmap.stride, 12);
  assert.equal(bitmap.topDown, false);
  assert.equal(bitmap.pixels[0], 0); // bottom-left pixel, blue channel (BGR)
  assert.equal(bitmap.pixels[2], 255); // …its red channel
});

test('OLE presentation respects the document bitmap pixel limit', () => {
  const bytes = new Uint8Array(readFileSync(new URL('../../samples/re02_rect.cdr', import.meta.url)));
  const payload = buildCompoundFile(buildPresentation());
  const chunk = { name: 'ole2', kind: 'leaf', isList: false };
  const riff = { root: { *walk() { yield chunk; } } };
  const lower = (limit) => {
    const doc = CdrDocument.open(bytes, { enrich: false, maxBitmapPixels: limit });
    /** @type {any} */ (doc)._collectResources(riff, () => payload);
    return doc.resources.oleEmbeddings.get(1);
  };
  assert.equal(lower(8).bitmap.width, 4);
  assert.throws(() => lower(7), ResourceLimitError);
});

test('extractOlePresentationBitmap returns null without a plausible DIB', () => {
  assert.equal(extractOlePresentationBitmap(new Uint8Array(256)), null);
  assert.equal(extractOlePresentationBitmap(new Uint8Array(0)), null);
});

test('embeddedFontNames keeps families and drops style furniture', async () => {
  const { embeddedFontNames } = await import('../src/index.js');
  const strings = ['Vladimir Script', 'Western', 'Regular', 'ArialMT', 'Version 7.00', 'ArialMT', 'Exotc350 Bd BT'];
  const bytes = new Uint8Array(strings.reduce((n, s) => n + (s.length + 1) * 2 + 4, 0));
  let at = 0;
  const dv = new DataView(bytes.buffer);
  for (const s of strings) {
    dv.setUint32(at, s.length + 1, true);
    at += 4;
    for (const ch of s) { dv.setUint16(at, ch.codePointAt(0), true); at += 2; }
    at += 2; // NUL
  }
  assert.deepEqual(embeddedFontNames(bytes), ['Vladimir Script', 'ArialMT', 'Exotc350 Bd BT']);
  assert.deepEqual(embeddedFontNames(new Uint8Array(0)), []);
});

test('embedded fonts: an XOR-obfuscated sfnt names itself', async () => {
  const { decodeEmbeddedFont, extractEmbeddedFontData, EMBEDDED_FONT_XOR } = await import('../src/index.js');
  // A one-table sfnt whose name table holds family 'Test Sans' (platform 3).
  const family = 'Test Sans';
  const nameTable = new Uint8Array(6 + 12 + family.length * 2);
  const nv = new DataView(nameTable.buffer);
  nv.setUint16(2, 1, true); // count (big-endian fields!)
  // name table fields are big-endian; rewrite properly below
  const be = (at, v) => { nameTable[at] = (v >> 8) & 0xff; nameTable[at + 1] = v & 0xff; };
  be(0, 0); be(2, 1); be(4, 18);
  be(6, 3); be(8, 1); be(10, 0x409); be(12, 1); be(14, family.length * 2); be(16, 0);
  family.split('').forEach((ch, i) => be(18 + i * 2, ch.charCodeAt(0)));
  const sfnt = new Uint8Array(12 + 16 + nameTable.length);
  const sv = new DataView(sfnt.buffer);
  sv.setUint32(0, 0x00010000);
  sv.setUint16(4, 1);
  sfnt.set([0x6e, 0x61, 0x6d, 0x65], 12); // 'name'
  sv.setUint32(12 + 8, 28);
  sv.setUint32(12 + 12, nameTable.length);
  sfnt.set(nameTable, 28);
  const payload = new Uint8Array(37 + sfnt.length);
  payload.fill(0xaa, 0, 37);
  sfnt.forEach((b, i) => { payload[37 + i] = b ^ EMBEDDED_FONT_XOR; });
  const decoded = decodeEmbeddedFont(payload);
  assert.ok(decoded);
  assert.equal(decoded.format, 'truetype');
  assert.equal(decoded.family, family);
  assert.equal(decoded.headerLength, 37);
  const data = extractEmbeddedFontData(payload);
  assert.deepEqual([...data.subarray(0, 4)], [0, 1, 0, 0]);
  assert.equal(decodeEmbeddedFont(new Uint8Array(64)), null);
});

test('embedded fonts: unreadable and undecodable entries are reported on the first diagnostic pass', () => {
  const bytes = new Uint8Array(readFileSync(new URL('../../samples/re07_text_arial12.cdr', import.meta.url)));
  const doc = CdrDocument.open(bytes);
  const entry = doc.archive.entries.find((item) => /^embed\/embedding\d+$/i.test(item.name)).name;
  doc.archive.replaceEntry(entry, new Uint8Array(64));
  const report = doc.diagnostics();
  assert.equal(report.embeddedFonts.embeddings, 1);
  assert.ok(report.warnings.some((warning) => warning.includes(entry) && warning.includes('could not be decoded')));
  assert.equal(doc.embeddedFontBytes(entry), null);
  assert.equal(doc.diagnostics().warnings.filter((warning) => warning.includes(entry)).length, 1);

  const broken = CdrDocument.open(bytes);
  const original = broken.archive.read.bind(broken.archive);
  broken.archive.read = (name) => {
    if (name === 'font/fontTable.dat') throw new Error('damaged font table');
    return original(name);
  };
  assert.ok(broken.archive.has('font/fontTable.dat'));
  assert.ok(broken.diagnostics().warnings.some((warning) => warning.includes('damaged font table')));
  assert.equal(broken.diagnostics().warnings.filter((warning) => warning.includes('damaged font table')).length, 1);

  const limited = CdrDocument.open(bytes);
  const limitedRead = limited.archive.read.bind(limited.archive);
  limited.archive.read = (name) => {
    if (name === 'font/fontTable.dat') throw new ResourceLimitError('font budget exceeded');
    return limitedRead(name);
  };
  assert.throws(() => limited.embeddedFonts(), ResourceLimitError);
});

test('embedded fonts: the sample documents carry a real Arial', async () => {
  const { CdrDocument } = await import('../src/index.js');
  const { readFileSync } = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const doc = CdrDocument.open(new Uint8Array(readFileSync(path.join(here, '../../samples/re07_text_arial12.cdr'))));
  const fonts = doc.embeddedFonts();
  assert.equal(fonts.embeddings.length, 1);
  assert.equal(fonts.embeddings[0].family, 'Arial');
  const bytes = doc.embeddedFontBytes(fonts.embeddings[0].entry);
  assert.ok(bytes);
  assert.deepEqual([...bytes.subarray(0, 4)], [0, 1, 0, 0]);
});
