/**
 * Embedded raster tests (`content/data/Bitmaps.dat`).
 *
 * The corpus ships five raster documents with known contents — `10×10` red,
 * `64×64` red, `256×256` red, `2000×1500` red and a `64×64` black/white checker
 * — which makes the record layout fully checkable: dimensions, stride padding,
 * colour order (BGR) and the PNG encoder round-trip.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CdrDocument,
  CdrArchive,
  parseBitmaps,
  parseBitmapsHeader,
  bitmapToRgb,
  bitmapToPng,
  bitmapToPpm,
  encodePng,
  zlibStore,
} from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.resolve(here, '../../samples');
const open = (name) => CdrDocument.open(new Uint8Array(readFileSync(path.join(samples, `${name}.cdr`))));
const bitmapsOf = (name) => open(name).bitmaps();

/** Minimal PNG reader: signature + IHDR + inflated IDAT (filter 0 expected). */
function decodePng(bytes) {
  assert.deepEqual(Array.from(bytes.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let at = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat = [];
  while (at < bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const length = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      assert.equal(bytes[at + 16], 8, 'bit depth');
      channels = bytes[at + 17] === 6 ? 4 : 3;
    }
    if (type === 'IDAT') idat.push(Buffer.from(bytes.subarray(at + 8, at + 8 + length)));
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const rowBytes = width * channels;
  assert.equal(raw.length, (rowBytes + 1) * height);
  const pixels = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    assert.equal(raw[y * (rowBytes + 1)], 0, `filter byte of row ${y}`);
    pixels.set(raw.subarray(y * (rowBytes + 1) + 1, (y + 1) * (rowBytes + 1)), y * rowBytes);
  }
  return { width, height, channels, pixels };
}

/** @param {{width: number, height: number}} bitmap expected dimensions */
function assertSolid(bitmap, rgb, expected) {
  assert.equal(bitmap.width, expected.width, 'width');
  assert.equal(bitmap.height, expected.height, 'height');
  for (let i = 0; i < rgb.length; i += 3) {
    if (rgb[i] !== expected.r || rgb[i + 1] !== expected.g || rgb[i + 2] !== expected.b) {
      assert.fail(`pixel ${i / 3} is ${rgb[i]},${rgb[i + 1]},${rgb[i + 2]}`);
    }
  }
}

test('bitmap: file header and record metadata', () => {
  const archive = CdrArchive.open(new Uint8Array(readFileSync(path.join(samples, 'btm01_10x10_red24.cdr'))));
  const bytes = archive.streamByBasename('Bitmaps.dat');
  const header = parseBitmapsHeader(bytes);
  assert.equal(header.signature, 0x4955);
  assert.equal(header.bitmapCount, 1);
  assert.equal(header.records, 1);
  assert.equal(header.totalBytes, bytes.length - 8);

  const parsed = parseBitmaps(bytes);
  assert.deepEqual(parsed.warnings, []);
  const [bitmap] = parsed.bitmaps;
  assert.equal(bitmap.width, 10);
  assert.equal(bitmap.height, 10);
  assert.equal(bitmap.bitsPerPixel, 24);
  // 10 × 3 = 30 bytes per row, padded to 32.
  assert.equal(bitmap.stride, 32);
  assert.equal(bitmap.pixelBytes, 320);
  assert.equal(bitmap.hasRowPadding, true);
  assert.equal(bitmap.pixels.length, 320);
  assert.equal(bitmap.compression, 1);
});

test('bitmap: row stride is padded to 4 bytes and padding is preserved', () => {
  const [small] = bitmapsOf('btm01_10x10_red24');
  assert.equal(small.stride % 4, 0);
  // The 2 padding bytes per row are not zeroed in the corpus.
  const rowPadding = Array.from(small.pixels.subarray(30, 32));
  assert.deepEqual(rowPadding, [0x59, 0x00], 'corpus padding bytes are arbitrary');
  // Row 0 = 10 BGR pixels (00 00 ff) + 2 padding bytes.
  assert.deepEqual(Array.from(small.pixels.subarray(0, 3)), [0x00, 0x00, 0xff]);
  assert.deepEqual(Array.from(small.pixels.subarray(27, 30)), [0x00, 0x00, 0xff]);

  const [aligned] = bitmapsOf('btm03_64x64_red24');
  assert.equal(aligned.stride, 192);
  assert.equal(aligned.hasRowPadding, false);
});

test('bitmap: pixels are BGR24 with red decoded from the corpus', () => {
  assertSolid(bitmapsOf('btm01_10x10_red24')[0], bitmapToRgb(bitmapsOf('btm01_10x10_red24')[0]), {
    width: 10,
    height: 10,
    r: 255,
    g: 0,
    b: 0,
  });
  const red64 = bitmapsOf('btm03_64x64_red24')[0];
  assertSolid(red64, bitmapToRgb(red64), { width: 64, height: 64, r: 255, g: 0, b: 0 });

  const big = bitmapsOf('btm05_2000x1500_red24')[0];
  assert.equal(big.width, 2000);
  assert.equal(big.height, 1500);
  assert.equal(big.pixelBytes, 2000 * 3 * 1500);
});

test('bitmap: checker sample decodes to a 1-pixel checkerboard', () => {
  const [checker] = bitmapsOf('btm06_64x64_checker');

  // Rows are stored bottom-up: the stored first row starts black, the last one
  // white, and Corel's own `previews/page1.png` has a white top-left pixel.
  const storedFirst = Array.from(checker.pixels.subarray(0, 3));
  const storedLastRow = checker.height - 1;
  const storedLast = Array.from(
    checker.pixels.subarray(storedLastRow * checker.stride, storedLastRow * checker.stride + 3),
  );
  assert.deepEqual(storedFirst, [0x00, 0x00, 0x00]);
  assert.deepEqual(storedLast, [0xff, 0xff, 0xff]);

  const flipped = bitmapToRgb(checker);
  assert.deepEqual(Array.from(flipped.subarray(0, 3)), [255, 255, 255], 'top-left is white');
  const rgb = bitmapToRgb(checker, { flipY: false });
  const pixel = (x, y) => {
    const at = (y * checker.width + x) * 3;
    return [rgb[at], rgb[at + 1], rgb[at + 2]];
  };
  assert.deepEqual(pixel(0, 0), [0, 0, 0], 'stored row 0 starts black');
  assert.deepEqual(pixel(1, 0), [255, 255, 255]);
  assert.deepEqual(pixel(0, 1), [255, 255, 255]);
  assert.deepEqual(pixel(1, 1), [0, 0, 0]);
  // Exactly half the pixels are white.
  let white = 0;
  for (let i = 0; i < rgb.length; i += 3) if (rgb[i] === 255) white += 1;
  assert.equal(white, (checker.width * checker.height) / 2);
});

test('bitmap: PNG export is a valid PNG that round-trips pixels', () => {
  const [bitmap] = bitmapsOf('btm03_64x64_red24');
  const png = bitmapToPng(bitmap);
  const decoded = decodePng(png);
  assert.equal(decoded.width, 64);
  assert.equal(decoded.height, 64);
  assert.equal(decoded.channels, 3);
  assert.deepEqual(Array.from(decoded.pixels.subarray(0, 6)), [255, 0, 0, 255, 0, 0]);
  assert.deepEqual(Array.from(decoded.pixels), Array.from(bitmapToRgb(bitmap)));
});

test('bitmap: PPM export matches PNG pixels', () => {
  const [bitmap] = bitmapsOf('btm06_64x64_checker');
  const ppm = bitmapToPpm(bitmap);
  const header = 'P6\n64 64\n255\n';
  assert.equal(String.fromCharCode(...ppm.subarray(0, header.length)), header);
  assert.deepEqual(
    Array.from(ppm.subarray(header.length)),
    Array.from(bitmapToRgb(bitmap)),
  );
});

test('bitmap: stored-DEFLATE helper produces a zlib stream', () => {
  const payload = Uint8Array.from([1, 2, 3, 4, 5]);
  const zlib = zlibStore(payload);
  assert.deepEqual(Array.from(inflateSync(zlib)), Array.from(payload));

  // Multi-block path: 100 000 bytes need two stored blocks.
  const large = new Uint8Array(100_000).fill(7);
  assert.deepEqual(Array.from(inflateSync(zlibStore(large))), Array.from(large));

  assert.throws(() => encodePng({ width: 0, height: 1, pixels: new Uint8Array() }), RangeError);
  assert.throws(
    () => encodePng({ width: 2, height: 2, pixels: new Uint8Array(4) }),
    /pixel buffer too small/,
  );
});

test('bitmap: document accessor and JSON expose rasters lazily', () => {
  const doc = open('btm04_256x256_red24');
  assert.deepEqual(doc.summary().pageSizeMm, { width: 210, height: 297 });
  const bitmaps = doc.bitmaps();
  assert.equal(bitmaps.length, 1);
  assert.equal(bitmaps[0].width, 256);
  assert.equal(doc.bitmaps(), bitmaps, 'parsed once and cached');
  assert.equal(bitmaps[0] instanceof Object, true);
  assert.equal(typeof bitmaps[0].pixels.length, 'number');

  const json = doc.toJSON();
  assert.equal(json.resources.bitmapImages.length, 1);
  assert.equal(json.resources.bitmapImages[0].width, 256);
  assert.equal(json.resources.bitmaps.records, 1);
});

test('bitmap: documents without rasters report an empty list', () => {
  const doc = open('re02_rect');
  assert.deepEqual(doc.bitmaps(), []);
  assert.deepEqual(doc.toJSON().resources.bitmapImages, []);
});
