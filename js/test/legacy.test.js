/**
 * Pre-ZIP (`CDRB`) documents: the bare RIFF container and its payloads.
 *
 * CorelDRAW switched to a ZIP container in X7, but the compression inside had
 * been there all along: a bare `RIFF … CDRB` file holds the same `LIST cmpr`
 * of `CPng` zlib frames plus a trailing size table. Reusing that decoder means
 * the whole object model works unchanged — what differs is where the payloads
 * live (inline), what the style records look like (positional, no GUID), and
 * that there is no `metadata.xml` to take the page size from.
 *
 * The fixture is built here rather than checked in: the `LIST cmpr` chunks of
 * the X7 sample are copied verbatim into a `CDRB` wrapper, which is exactly how
 * X3–X6 files store them.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CdrArchive, CdrDocument, RiffFile, decodeOutl, decodeFild, decodeTrfd, decodeLoda } from '../src/index.js';
import { previewPng } from '../../web/fidelity.js';
import { inspectPreviewDimensions } from '../../tools/inspect-page-loda.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.resolve(here, '../../samples');
const x7Name = 'Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла 15.cdr';
const read = (name) => new Uint8Array(readFileSync(path.join(samples, name)));

/**
 * FourCC + a `u32` length, little endian.
 *
 * @param {string} id
 * @param {Uint8Array} payload
 * @returns {Uint8Array}
 */
function chunk(id, payload) {
  const header = new Uint8Array(8);
  header.set(new TextEncoder().encode(id), 0);
  new DataView(header.buffer).setUint32(4, payload.length, true);
  const out = new Uint8Array(8 + payload.length + (payload.length % 2));
  out.set(header, 0);
  out.set(payload, 8);
  return out;
}

/**
 * Wrap a ZCF X7 document as a bare `CDRB` file.
 *
 * @param {Uint8Array[]} [extra] additional top-level chunks (e.g. `DISP`)
 * @returns {Uint8Array}
 */
function rawFixture(extra = []) {
  const archive = CdrArchive.open(read(x7Name));
  const stored = archive.read('content/riffData.cdr');
  const tree = RiffFile.parse(stored, { source: 'riffData.cdr' });
  const chunks = tree.root.children.filter((node) => node.isList && node.form === 'cmpr');
  assert.ok(chunks.length > 0, 'the X7 sample carries LIST cmpr blocks');

  const version = new Uint8Array(2);
  new DataView(version.buffer).setUint16(0, 1500, true);
  /** @type {Uint8Array[]} */
  const parts = [
    chunk('vrsn', version),
    ...extra,
    // Last, the way Corel writes them: a `cmpr` payload is not chunk-structured,
    // so a walk that reaches it cannot continue past it.
    ...chunks.map((node) => stored.slice(node.offset, node.offset + node.size + 8)),
  ];
  const bodyLength = parts.reduce((sum, part) => sum + part.length, 0);
  const header = new Uint8Array(12);
  header.set(new TextEncoder().encode('RIFF'), 0);
  new DataView(header.buffer).setUint32(4, bodyLength + 4, true);
  header.set(new TextEncoder().encode('CDRB'), 8);
  const out = new Uint8Array(12 + bodyLength);
  out.set(header, 0);
  let at = 12;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A 4 × 4, 8-bit-per-pixel DIB with a three-colour palette, as `DISP` holds. */
function dibFixture() {
  const header = new Uint8Array(4 + 40);
  header.set(new Uint8Array([8, 0, 0, 0]), 0); // DISP's own word before the header
  const view = new DataView(header.buffer);
  view.setUint32(4, 40, true);
  view.setInt32(8, 4, true);
  view.setInt32(12, 4, true);
  view.setUint16(16, 1, true);
  view.setUint16(18, 8, true);
  view.setUint32(24, 16, true);
  view.setUint32(36, 3, true); // palette entries
  const palette = new Uint8Array(256 * 4);
  palette.set([0, 0, 255, 0], 0); // red (BGR)
  palette.set([0, 255, 0, 0], 4); // green
  palette.set([255, 0, 0, 0], 8); // blue
  const pixels = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) pixels[i] = i % 3;
  return chunk('DISP', new Uint8Array([...header, ...palette, ...pixels]));
}

test('legacy: a bare RIFF CDRB file opens as a document', () => {
  const bytes = rawFixture();
  const doc = CdrDocument.open(bytes);
  assert.equal(doc.archive.layout, 'raw-riff');
  assert.equal(doc.archive.zip, null);
  assert.equal(doc.archive.inlinePayloads, true);
  assert.equal(doc.rootRiff?.formType, 'CDRB');
  assert.equal(doc.pages.length, 1);
  assert.ok(doc.objectCount > 0, 'the wrapped document still has its objects');

  // The same drawing as the X7 original, minus the sidecar metadata.
  const original = CdrDocument.open(read(x7Name));
  assert.equal(doc.objectCount, original.objectCount);
  const fill = [...doc.objects()].find((object) => object.fill)?.fill;
  const originalFill = [...original.objects()].find((object) => object.fill)?.fill;
  assert.deepEqual(fill, originalFill, 'style lookups survive the container change');
});

test('legacy: a page without a paper size is framed around its drawing', () => {
  const doc = CdrDocument.open(rawFixture());
  const size = doc.pageSizeMm();
  assert.notDeepEqual(size, { width: 210, height: 297 }, 'A4 is not assumed');
  const drawing = [...doc.objects()].reduce((box, object) => {
    if (!object.bbox) return box;
    if (!box) return { ...object.bbox };
    const x = Math.min(box.x, object.bbox.x);
    const y = Math.min(box.y, object.bbox.y);
    return {
      x,
      y,
      width: Math.max(box.x + box.width, object.bbox.x + object.bbox.width) - x,
      height: Math.max(box.y + box.height, object.bbox.y + object.bbox.height) - y,
    };
  }, null);
  assert.ok(drawing, 'the drawing has a bounding box');
  assert.ok(size.width >= drawing.width && size.width < drawing.width * 2, 'a margin, not A4');
  assert.ok(size.height >= drawing.height && size.height < drawing.height * 2, 'a margin, not A4');
});

test('legacy: bare RIFF documents expose Corel’s DISP thumbnail', () => {
  const doc = CdrDocument.open(rawFixture([dibFixture()]));
  assert.ok(doc.archive.outerRiff, 'the container tree is kept beside the body');
  const preview = previewPng(doc, 1);
  assert.ok(preview, 'a preview is found');
  assert.equal(preview.name, 'DISP');
  assert.deepEqual(inspectPreviewDimensions(doc, 1), { status: 'available', name: 'DISP', widthPx: 4, heightPx: 4, scope: 'drawing-crop-or-unknown' });
  assert.deepEqual(inspectPreviewDimensions(doc, 2), { status: 'missing-or-unreadable' });
  const png = Buffer.from(preview.bytes);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(previewPng(doc, 2), null, 'DISP only holds the first page');
});

test('legacy: a bare RIFF document refuses edits instead of dropping them', () => {
  const doc = CdrDocument.open(rawFixture());
  assert.throws(() => doc.archive.mutableStream('content/data/page1.dat'), /raw RIFF/i);
  assert.deepEqual([...doc.write()], [...doc.archive.bytes], 'unmodified write is byte-identical');
});

test('legacy: outl uses the positional pre-X5 layout', () => {
  const bytes = new Uint8Array(140);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 2, true); // line id
  view.setUint16(4, 2, true); // solid line
  view.setUint32(12, 762, true); // width: 0.216 pt hairline
  view.setUint16(16, 100, true); // stretch 100 %
  view.setUint16(76, 3, true); // CMYK
  view.setUint16(78, 5, true);
  bytes.set([255, 255, 0, 0], 84); // cyan + magenta = blue
  const decoded = decodeOutl(bytes);
  assert.equal(decoded.outlineId, 2);
  assert.equal(decoded.widthRaw, 762);
  assert.equal(decoded.widthPt?.toFixed(3), '0.216');
  assert.deepEqual(decoded.color, { space: 'cmyk', c: 255, m: 255, y: 0, k: 0 });
});

test('legacy: fild raw-RIFF record (v12) carries a positional colour', () => {
  // Layout measured on `lion.CDR`: u32 id, u32 fill type (1 = solid),
  // u16 colour model, u16 reserved, 4×u16 channels. CMYK percent channels
  // may be fixed-point (%×256): K = 25600 is the black every mane shape
  // points at.
  const bytes = new Uint8Array(36);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 149340456, true);
  view.setUint32(4, 1, true);
  view.setUint16(8, 2, true); // CMYK100 (0..100 family)
  view.setUint16(10, 5, true);
  view.setUint16(18, 25600, true); // K = 100 %
  const decoded = decodeFild(bytes);
  assert.equal(decoded.fillId, 149340456);
  assert.equal(decoded.isEmpty, false);
  assert.deepEqual(decoded.color, { space: 'cmyk', c: 0, m: 0, y: 0, k: 255 });

  // Plain percent scale stays plain, and an out-of-scale channel refuses.
  view.setUint16(18, 50, true);
  assert.deepEqual(decodeFild(bytes).color, { space: 'cmyk', c: 0, m: 0, y: 0, k: 128 });
  view.setUint16(18, 30000, true);
  assert.equal(decodeFild(bytes).color, null);
});

test('legacy: fild short record means “no fill”', () => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setUint32(0, 1, true);
  assert.deepEqual(decodeFild(bytes), {
    fillId: 1,
    typeTag: 0,
    guid: null,
    color: null,
    isEmpty: true,
  });
});

test('legacy: trfd reads the argument table and its matrix offset', () => {
  const bytes = new Uint8Array(184);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 184, true);
  view.setUint32(4, 1, true); // one argument
  view.setUint32(8, 0x10, true); // table at 0x10
  view.setUint32(12, 0xffff, true); // filler
  view.setUint32(16, 0x18, true); // the argument lives at 0x18
  view.setUint16(24, 0x08, true); // transform
  const matrix = [0.35307, 0, -25000, 0, 1, 75000];
  for (const [index, value] of matrix.entries()) view.setFloat64(32 + index * 8, value, true);
  assert.deepEqual(decodeTrfd(bytes).matrix, {
    xx: 0.35307,
    xy: 0,
    tx: -25000,
    yx: 0,
    yy: 1,
    ty: 75000,
  });
});

test('legacy: X3 trfd records carry a version header and compose in order', () => {
  // CDRD (CoreVersion 1300) arg records start with [u32 version][u32 size]
  // before the 0x08 type word; a polygon's transform is a chain of them
  // (a placement record, then a flip record). Verified on `29 - 06- 2022.cdr`.
  const record = (matrix) => {
    const bytes = new Uint8Array(8 + 8 + 48);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 1300, true);
    view.setUint32(4, bytes.length, true);
    view.setUint16(8, 0x08, true);
    matrix.forEach((value, i) => view.setFloat64(16 + i * 8, value, true));
    return bytes;
  };
  const concat = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const part of parts) { out.set(part, at); at += part.length; }
    return out;
  };
  const first = record([1, 0, 100, 0, 1, -50]);
  const second = record([-1, 0, -1000, 0, -1, 2000]);
  const header = new Uint8Array(16 + 8);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, header.length + first.length + second.length, true);
  hv.setUint32(4, 2, true); // numArgs
  hv.setUint32(8, 16, true); // argsOffset
  hv.setUint32(12, 0xffff, true); // filler
  hv.setUint32(16, header.length, true);
  hv.setUint32(20, header.length + first.length, true);
  const { matrix } = decodeTrfd(concat(header, first, second));
  assert.ok(matrix);
  // flip ∘ placement: x' = -(x + 100) - 1000, y' = -(y - 50) + 2000
  assert.deepEqual(matrix, { xx: -1, xy: 0, tx: -1100, yx: 0, yy: -1, ty: 2050 });
});

test('legacy: loda type codes 37/38 are path objects, not unknown', () => {
  for (const code of [37, 38]) {
    const bytes = new Uint8Array(64);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, bytes.length, true);
    view.setUint32(16, code, true);
    const decoded = decodeLoda(bytes);
    assert.equal(decoded.typeCode, code);
    assert.equal(decoded.objectKind, 'path');
  }
});
