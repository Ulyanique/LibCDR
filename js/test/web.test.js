/**
 * Tests for the browser-side helpers in `web/`.
 *
 * `web/convert.js` and `web/svg-to-cdr.js` are DOM-free on purpose: the demo
 * page only adds canvas and drag & drop on top, so the conversion logic is
 * covered here by the same suite as the library itself.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CdrDocument, bitmapToRgb, parseBitmaps } from '../src/index.js';
import {
  openDocument,
  describe,
  pageSvg,
  chunkTree,
  bitmapPreview,
  splitName,
  formatBytes,
} from '../../web/convert.js';
import {
  RASTER_TEMPLATES,
  buildRasterCdr,
  fitBox,
  paintBitmaps,
} from '../../web/svg-to-cdr.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.resolve(here, '../../samples');
const file = (name) => new Uint8Array(readFileSync(path.join(samples, name)));
const open = (name) => openDocument(file(name));

test('web: describe() summarises a document for the UI', () => {
  const doc = open('re02_rect.cdr');
  const info = describe(doc);
  assert.equal(info.product, '2026');
  assert.equal(info.coreVersion, 2600);
  assert.equal(info.form, 'CDRT');
  assert.equal(info.pages, 1);
  assert.equal(info.objects, 1);
  assert.deepEqual(info.pageSizeMm, { width: 210, height: 297 });
  assert.deepEqual(info.bitmaps, []);
  assert.deepEqual(info.warnings, []);
  assert.deepEqual(info.pageList, [{ index: 1, objects: 1, layers: 5 }]);
});

test('web: pageSvg() exports a single page', () => {
  const doc = open('re25_page2.cdr');
  const first = pageSvg(doc, 1);
  const second = pageSvg(doc, 2);
  assert.match(first, /<svg[^>]+viewBox="0 0 210 297"/);
  assert.match(first, /data-page="1"/);
  assert.doesNotMatch(first, /data-page="2"/);
  assert.match(second, /data-page="2"/);
  assert.notEqual(first, second);
});

test('web: describe() lists embedded rasters', () => {
  const info = describe(open('btm04_256x256_red24.cdr'));
  assert.equal(info.bitmaps.length, 1);
  assert.equal(info.bitmaps[0].width, 256);
  assert.equal(info.bitmaps[0].bitsPerPixel, 24);
  assert.equal(info.bitmaps[0].bytes, 256 * 768);
});

test('web: bitmapPreview() downsamples and encodes a PNG', () => {
  const doc = open('btm04_256x256_red24.cdr');
  const [bitmap] = doc.bitmaps();
  const preview = bitmapPreview(bitmap, 64);
  assert.equal(preview.width, 64);
  assert.equal(preview.height, 64);
  assert.equal(preview.scale, 0.25);
  assert.deepEqual(Array.from(preview.png.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(preview.png.length < bitmap.pixelBytes, 'preview must be smaller than the raw raster');

  const untouched = bitmapPreview(bitmap, 1024);
  assert.equal(untouched.width, 256);
  assert.equal(untouched.scale, 1);
});

test('web: splitName() and formatBytes()', () => {
  assert.deepEqual(splitName('drawing.cdr'), { base: 'drawing', ext: '.cdr' });
  assert.deepEqual(splitName('plan.v2.SVG'), { base: 'plan.v2', ext: '.svg' });
  assert.deepEqual(splitName('noext'), { base: 'noext', ext: '' });
  assert.equal(formatBytes(999), '999 B');
  assert.equal(formatBytes(2048), '2 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5 MB');
});

test('web: fitBox() centres an aspect-preserving box', () => {
  assert.deepEqual(fitBox({ width: 210, height: 297 }, 15, 1), {
    x: -90,
    y: -90,
    width: 180,
    height: 180,
  });
  const portrait = fitBox({ width: 210, height: 297 }, 15, 0.5);
  assert.equal(portrait.height, 267);
  assert.equal(portrait.width, 133.5);
  assert.equal(portrait.x, -66.75);
  assert.equal(portrait.y, -133.5);
});

test('web: paintBitmaps() writes bottom-up BGR pixels into a Bitmaps.dat', () => {
  const doc = open('btm04_256x256_red24.cdr');
  const stream = doc.archive.streamByBasename('Bitmaps.dat');
  const width = 256;
  const height = 256;
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 3;
      rgb[at] = 10;
      rgb[at + 1] = 20;
      rgb[at + 2] = 30;
    }
  }
  const painted = paintBitmaps(stream, rgb);
  assert.equal(painted.length, stream.length, 'pixel area size is preserved');
  const bitmap = parseBitmaps(painted).bitmaps[0];
  const out = bitmapToRgb(bitmap);
  assert.deepEqual(Array.from(out.subarray(0, 3)), [10, 20, 30]);
  assert.deepEqual(Array.from(out.subarray(out.length - 3)), [10, 20, 30]);
  assert.equal(painted[bitmap.offset + bitmap.headerSize], 30, 'BGR: blue first');
  assert.throws(() => paintBitmaps(stream, new Uint8Array(3)), /pixel buffer/);
});

test('web: buildRasterCdr() produces a re-readable document with the new raster', () => {
  const template = file('btm04_256x256_red24.cdr');
  const width = RASTER_TEMPLATES.draft.width;
  const height = RASTER_TEMPLATES.draft.height;
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 3;
      rgb[at] = x % 256;
      rgb[at + 1] = y % 256;
      rgb[at + 2] = 128;
    }
  }
  const result = buildRasterCdr(template, { rgb, width, height, marginMm: 15 });
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.boxMm, { x: -90, y: -90, width: 180, height: 180 });
  assert.deepEqual(result.pageMm, { width: 210, height: 297 });

  const doc = CdrDocument.open(result.bytes);
  const object = [...doc.objects()][0];
  assert.ok(object.bbox);
  assert.equal(object.bbox.x, -90);
  assert.equal(object.bbox.y, -90);
  assert.equal(object.bbox.width, 180);
  assert.equal(object.bbox.height, 180);

  const bitmap = doc.bitmaps()[0];
  assert.equal(bitmap.width, 256);
  assert.equal(bitmap.height, 256);
  const pixels = bitmapToRgb(bitmap);
  assert.deepEqual(Array.from(pixels.subarray(0, 3)), [0, 0, 128], 'top-left');
  assert.deepEqual(Array.from(pixels.subarray(pixels.length - 3)), [255, 255, 128], 'bottom-right');

  // Everything else in the container is carried over untouched.
  assert.equal(doc.write().length, result.bytes.length);
  assert.deepEqual([...CdrDocument.open(doc.write()).pages].map((p) => p.index), [1]);
});

test('web: buildRasterCdr() refuses mismatched raster sizes', () => {
  const template = file('btm04_256x256_red24.cdr');
  assert.throws(
    () => buildRasterCdr(template, { rgb: new Uint8Array(16), width: 4, height: 4 }),
    /template raster is 256×256/,
  );
});

test('web: the template list stays in sync with the corpus', () => {
  for (const [key, template] of Object.entries(RASTER_TEMPLATES)) {
    const name = path.basename(template.path);
    const doc = open(name);
    const [bitmap] = doc.bitmaps();
    assert.equal(bitmap.width, template.width, `${key} width`);
    assert.equal(bitmap.height, template.height, `${key} height`);
  }
});

test('web: chunkTree() renders the root RIFF for the details panel', () => {
  const doc = open('re02_rect.cdr');
  const tree = chunkTree(doc);
  assert.ok(tree);
  assert.match(tree, /^RIFF 'CDRT'/);
  assert.match(tree, /LIST 'page'/);
  assert.match(tree, /loda/);
  const shallow = chunkTree(doc, { maxDepth: 0 });
  assert.equal(shallow.trim().split('\n').length, 1);
});

test('web: pageSvg() paints the page white by default and can stay transparent', () => {
  const doc = open('re02_rect.cdr');
  const white = pageSvg(doc, 1);
  assert.match(white, /<rect[^>]+fill="#ffffff"/);
  const transparent = pageSvg(doc, 1, { background: null });
  assert.doesNotMatch(transparent, /fill="#ffffff"/);
});
