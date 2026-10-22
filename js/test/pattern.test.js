/**
 * Pattern fills (`fild` types 7 / 9 / 10 / 11).
 *
 * No file in the corpus uses one, so the decoder is pinned two ways:
 *
 * - synthetic payloads laid out the way `CDRParser::readFild` walks them
 *   upstream (independent reimplementation, same facts);
 * - an end-to-end file built from a real Corel save (`re02_rect.cdr`):
 *   its empty fill style is replaced by a two-colour pattern record and a
 *   `bmpf` tile is appended to the same data stream, using only the
 *   library's own RIFF/ZIP writers. The document must reopen with the
 *   pattern on the rectangle and paint it into the SVG.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CdrArchive,
  CdrDocument,
  IndirectionRecord,
  collectIndirections,
  decodeBmpf,
  decodeFild,
  leafNode,
  serializeRiff,
  toRiffNode,
  writeArchive,
} from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.resolve(here, '../../samples');
const read = (name) => new Uint8Array(readFileSync(path.join(samples, `${name}.cdr`)));

/** One colour block behind its `01 0C` prefix; RGB stores blue first. */
function colorBlock(r, g, b) {
  const out = new Uint8Array(17);
  out.set([0x01, 0x0c, 0, 0, 0], 0);
  const view = new DataView(out.buffer);
  view.setUint16(5, 5, true); // COLOR_MODEL.RGB
  view.setUint32(13, (r << 16) | (g << 8) | b, true);
  return out;
}

/**
 * An X5+ two-colour pattern record: fill id, 1300 header, then the upstream
 * field order (8 skipped, tile id, width, height, 4 skipped, row offset,
 * flags, 6 skipped, ink 1, 10 skipped, ink 2).
 */
function modernPatternFild({ fillId = 9, patternId = 77 } = {}) {
  const body = 14; // after [u32 id][u32 1300][u32 length][u16 type]
  const bytes = new Uint8Array(body + 33 + 17 + 10 + 17);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, fillId, true);
  view.setUint32(4, 1300, true);
  view.setUint32(8, bytes.length - 12, true);
  view.setUint16(12, 7, true);
  view.setUint32(body + 8, patternId, true);
  view.setInt32(body + 12, 50000, true); // 5 mm
  view.setInt32(body + 16, 25000, true); // 2.5 mm
  view.setUint16(body + 24, 50, true); // 50 % row offset
  bytes.set(colorBlock(255, 0, 0), body + 33);
  bytes.set(colorBlock(255, 255, 0), body + 33 + 17 + 10);
  return bytes;
}

/** A `bmpf` chunk: 1-bit tile, rows stored bottom-up as BMP keeps them. */
function bmpfChunk(id = 77, width = 8, height = 8) {
  const rowBytes = Math.ceil(width / 8);
  const bytes = new Uint8Array(4 + 40 + rowBytes * height);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, id, true);
  view.setUint32(4, 40, true); // BITMAPINFOHEADER
  view.setUint32(8, width, true);
  view.setUint32(12, height, true);
  view.setUint16(16, 1, true); // planes
  view.setUint16(18, 1, true); // bpp
  view.setUint32(24, rowBytes * height, true);
  for (let stored = 0; stored < height; stored += 1) {
    bytes[44 + stored] = stored % 2 ? 0xaa : 0x55;
  }
  return bytes;
}

test('pattern: a modern two-colour fild decodes its geometry and inks', () => {
  const decoded = decodeFild(modernPatternFild());
  assert.equal(decoded.fillType, 7);
  assert.equal(decoded.isEmpty, false);
  assert.deepEqual(decoded.pattern, {
    id: 77,
    kind: 'two-color',
    widthMm: 5,
    heightMm: 2.5,
    rowOffsetPct: 0.5,
    flags: 0,
    color1: { space: 'rgb', r: 255, g: 0, b: 0 },
    color2: { space: 'rgb', r: 255, g: 255, b: 0 },
  });
  // The background ink is the flat fallback colour.
  assert.deepEqual(decoded.color, { space: 'rgb', r: 255, g: 255, b: 0 });
});

test('pattern: a bitmap fild names its tile twice and the second id wins', () => {
  const body = 14;
  const bytes = new Uint8Array(body + 8 + 37 + 8);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 4, true);
  view.setUint32(4, 1300, true);
  view.setUint32(8, bytes.length - 12, true);
  view.setUint16(12, 9, true);
  // One `0x514` optional sub-record before the geometry.
  view.setUint32(body, 0x514, true);
  const at = body + 8;
  view.setUint32(at, 41, true); // first (stale) id
  view.setUint32(at + 4, 30000, true);
  view.setUint32(at + 8, 30000, true);
  view.setUint16(at + 16, 25, true);
  view.setUint32(at + 36, 42, true); // the id that counts
  const decoded = decodeFild(bytes);
  assert.equal(decoded.fillType, 9);
  assert.equal(decoded.pattern.kind, 'bitmap');
  assert.equal(decoded.pattern.id, 42);
  assert.equal(decoded.pattern.widthMm, 3);
});

test('pattern: bmpf flips its rows to top-down and rejects colour tiles', () => {
  const tile = decodeBmpf(bmpfChunk(5, 8, 2));
  assert.equal(tile.id, 5);
  assert.deepEqual([...tile.bits], [0xaa, 0x55]); // stored bottom row last
  const colour = bmpfChunk(5, 8, 2);
  new DataView(colour.buffer).setUint16(18, 24, true);
  assert.equal(decodeBmpf(colour), null);
});

test('pattern: a real Corel file reopens with the pattern on its circle', () => {
  // The Corel 16 save of the black-circle document: its circle takes its
  // fill from `fild` style 2 (not from an inline `loda` colour), so swapping
  // that record for a pattern record must repaint the circle.
  const name =
    'Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла 16';
  const bytes = new Uint8Array(readFileSync(path.join(samples, `${name}.cdr`)));
  const archive = CdrArchive.open(bytes);
  const riff = archive.riff();
  const streams = archive.dataStreams();
  const indirections = collectIndirections(riff.root, riff.bytes, archive.dataFileList);
  const fild = indirections.find((entry) => (entry.chunk.id || '').trim() === 'fild' && entry.record.size > 60);
  assert.ok(fild, 'the document carries a solid fill style to replace');

  const patternFild = modernPatternFild({ fillId: 2 });
  const tile = bmpfChunk(77);
  const stream = streams.get(fild.target.path);
  const grown = new Uint8Array(stream.length + patternFild.length + tile.length);
  grown.set(stream, 0);
  grown.set(patternFild, stream.length);
  grown.set(tile, stream.length + patternFild.length);

  const root = toRiffNode(riff.root, riff.bytes);
  // Each fill style lives in its own `filc` list; the one to replace holds
  // the 121-byte solid record, not the 46-byte "no fill" of style 1. Match
  // the node by the size in its indirection record.
  /** @type {any[]} */
  const filcs = [];
  /** @type {(node: any) => void} */
  const collectFilcs = (node) => {
    if ((node.formType ?? '').trim() === 'filc') filcs.push(node);
    for (const child of node.children ?? []) collectFilcs(child);
  };
  collectFilcs(root);
  const recordSize = (/** @type {any} */ node) =>
    new DataView(node.payload.buffer, node.payload.byteOffset).getUint32(4, true);
  const filc = filcs.find((list) =>
    list.children.some((child) => child.id.trim() === 'fild' && recordSize(child) > 60),
  );
  assert.ok(filc, 'the solid fill style has its own filc list');
  const fildNode = filc.children.find((child) => child.id.trim() === 'fild');
  fildNode.payload = new IndirectionRecord(
    fild.record.streamId,
    patternFild.length,
    stream.length,
    0,
  ).toBytes();
  filc.children.splice(
    filc.children.indexOf(fildNode) + 1,
    0,
    leafNode('bmpf', new IndirectionRecord(fild.record.streamId, tile.length, stream.length + patternFild.length, 0).toBytes()),
  );

  archive.entries.find((entry) => entry.name === 'content/root.dat').setData(serializeRiff(root));
  archive.entries.find((entry) => entry.name === fild.target.path).setData(grown);

  const doc = CdrDocument.open(writeArchive(archive.zip));
  const object = [...doc.objects()].find((entry) => entry.bbox);
  assert.ok(object.fillPattern, 'the circle picked the pattern up');
  assert.equal(object.fillPattern.kind, 'two-color');
  assert.equal(object.fillPattern.widthMm, 5);
  assert.equal(object.fillPattern.tile.width, 8);
  assert.deepEqual(object.fill, { space: 'rgb', r: 255, g: 255, b: 0 });

  const svg = doc.toSVG({ pageIndex: 1 });
  assert.match(svg, /<pattern id="pat-\d+" patternUnits="userSpaceOnUse" width="5" height="2\.5">/);
  assert.match(svg, /fill="url\(#pat-\d+\)"/);
});

test('pattern: a document without pattern fills has no pattern on its objects', () => {
  const doc = CdrDocument.open(read('re03_rect_fill_c100'));
  for (const object of doc.objects()) assert.equal(object.fillPattern, null);
});
