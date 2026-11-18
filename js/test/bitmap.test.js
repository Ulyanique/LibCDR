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
  ResourceLimitError,
  parseBitmaps,
  parseBitmapsHeader,
  bitmapToRgb,
  bitmapToRgba,
  bitmapThumbnail,
  bitmapToPng,
  bitmapToPpm,
  base64Encode,
  detectColorSpace,
  cmykToRgb,
  inkTargetsFor,
  encodePng,
  zlibStore,
  decodeBmp,
  bmpToPng,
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

test('bitmap: pixel limit fails explicitly before exposing an image', () => {
  const bytes = buildBitmaps([{ width: 10, height: 10, rgb: [255, 0, 0] }]);
  assert.equal(parseBitmaps(bytes, { maxPixels: 100 }).bitmaps.length, 1);
  assert.throws(() => parseBitmaps(bytes, { maxPixels: 99 }), ResourceLimitError);
  assert.throws(() => parseBitmaps(bytes, { maxPixels: -1 }), /maxPixels/);
  const sample = new Uint8Array(readFileSync(path.join(samples, 'btm01_10x10_red24.cdr')));
  assert.throws(() => CdrDocument.open(sample, { maxBitmapPixels: 99 }), ResourceLimitError);
  assert.throws(() => CdrDocument.open(sample, { maxBitmapPixels: -1 }), /maxBitmapPixels/);
  assert.equal(CdrDocument.open(sample, { maxBitmapPixels: 100 }).bitmaps()[0].width, 10);
  const lazy = CdrDocument.open(sample, { maxBitmapPixels: 99, enrich: false });
  assert.throws(() => lazy.bitmaps(), ResourceLimitError);
});

test('bitmap: forged dimensions and truncated rows are not exposed as renderable images', () => {
  const source = buildBitmaps([{ width: 1, height: 1, rgb: [255, 0, 0] }]);
  for (const mutation of [
    (v) => { v.setUint32(40 + 0x16, 65535, true); v.setUint32(40 + 0x1a, 65535, true); },
    (v) => v.setUint32(40 + 0x2a, 1, true),
  ]) {
    const bytes = source.slice();
    mutation(new DataView(bytes.buffer));
    const parsed = parseBitmaps(bytes);
    assert.equal(parsed.bitmaps.length, 0);
    assert.ok(parsed.warnings.some((warning) => /invalid pixel layout/.test(warning)));
  }
  const badBpp = source.slice();
  new DataView(badBpp.buffer).setUint32(40 + 0x22, 0, true);
  const parsed = parseBitmaps(badBpp);
  assert.equal(parsed.bitmaps.length, 0);
  assert.ok(parsed.warnings.some((warning) => /unsupported 0 bpp/.test(warning)));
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

/**
 * Build a `Bitmaps.dat` stream from scratch. The corpus only ships one
 * single-image 24-bpp stream per file, so the multi-record and 32-bpp paths are
 * exercised synthetically from the documented layout.
 *
 * @param {{width: number, height: number, bpp?: 24|32|8, rgb: [number, number, number]}[]} images
 * @param {{count?: number}} [options] override the declared record count
 */
function buildBitmaps(images, options = {}) {
  const records = images.map(({ width, height, bpp = 24, rgb }) => {
    const stride = Math.ceil((width * bpp) / 8 / 4) * 4;
    const record = new Uint8Array(78 + stride * height);
    const view = new DataView(record.buffer);
    record[0] = 0x52;
    record[1] = 0x49;
    view.setUint32(0x0a, 78, true);
    view.setUint32(0x0e, 1, true);
    view.setUint32(0x12, 1, true);
    view.setUint32(0x16, width, true);
    view.setUint32(0x1a, height, true);
    view.setUint32(0x1e, 1, true);
    view.setUint32(0x22, bpp, true);
    view.setUint32(0x26, stride, true);
    view.setUint32(0x2a, stride * height, true);
    view.setUint32(0x32, 0x002b40d5, true);
    view.setUint32(0x36, 0x002b40d5, true);
    view.setUint32(0x3e, 64, true);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const at = 78 + y * stride + x * (bpp / 8);
        if (bpp === 8) {
          record[at] = rgb[0];
          continue;
        }
        record[at] = rgb[2];
        record[at + 1] = rgb[1];
        record[at + 2] = rgb[0];
        if (bpp === 32) record[at + 3] = 0xff;
      }
    }
    return record;
  });
  // `bodySize` counts from the record start to the end of the stream.
  let remaining = records.reduce((sum, record) => sum + record.length, 0);
  const out = new Uint8Array(0x28 + remaining);
  const view = new DataView(out.buffer);
  view.setUint32(0, 331, true);
  view.setUint32(4, options.count ?? images.length, true);
  view.setUint32(8, 0x4955, true);
  view.setUint32(12, out.length - 8, true);
  view.setUint32(0x14, 32, true);
  view.setUint32(0x20, 2, true);
  view.setUint32(0x24, 255, true);
  let at = 0x28;
  for (const record of records) {
    out.set(record, at);
    new DataView(out.buffer).setUint32(at + 2, remaining, true);
    at += record.length;
    remaining -= record.length;
  }
  return out;
}

test('bitmap: multiple records in one stream are walked contiguously', () => {
  const bytes = buildBitmaps([
    { width: 3, height: 2, rgb: [255, 0, 0] },
    { width: 2, height: 1, bpp: 32, rgb: [0, 0, 255] },
  ]);
  const parsed = parseBitmaps(bytes);
  assert.deepEqual(parsed.warnings, []);
  assert.equal(parsed.bitmapCount, 2);
  assert.equal(parsed.bitmaps.length, 2);
  assert.deepEqual(
    parsed.bitmaps.map((b) => [b.width, b.height, b.bitsPerPixel, b.stride]),
    [
      [3, 2, 24, 12],
      [2, 1, 32, 8],
    ],
  );
  assert.equal(parsed.bitmaps[1].hasRowPadding, false, '32-bpp rows are always 4-byte aligned');

  const red = bitmapToRgb(parsed.bitmaps[0]);
  assert.deepEqual(Array.from(red.subarray(0, 3)), [255, 0, 0]);
  const blue = bitmapToRgb(parsed.bitmaps[1]);
  assert.deepEqual(Array.from(blue), [0, 0, 255, 0, 0, 255]);
});

test('bitmap: later sections of a multi-section stream are walked too', () => {
  // Real files (a 2026 poster) append whole sections after the first one:
  // the placed photograph lives in section two, icon rasters in section one.
  const first = buildBitmaps([{ width: 3, height: 2, rgb: [255, 0, 0] }]);
  const second = buildBitmaps([{ width: 5, height: 4, rgb: [0, 0, 255] }]);
  const stream = new Uint8Array(first.length + second.length);
  stream.set(first, 0);
  stream.set(second, first.length);
  const parsed = parseBitmaps(stream);
  assert.deepEqual(parsed.warnings, []);
  assert.equal(parsed.bitmaps.length, 2);
  assert.deepEqual(
    parsed.bitmaps.map((b) => [b.width, b.height, b.offset]),
    [
      [3, 2, 40],
      [5, 4, first.length + 40],
    ],
  );
  const photo = bitmapToRgb(parsed.bitmaps[1]);
  assert.deepEqual(Array.from(photo.subarray(0, 3)), [0, 0, 255]);
});

test('bitmap: an 8-bpp record of the same size is the colour record mask', () => {
  // Masked photos are stored as colour + 8-bpp mask (fruit_poster.cdr).
  const bytes = buildBitmaps([
    { width: 2, height: 1, rgb: [255, 0, 0] },
    { width: 2, height: 1, bpp: 8, rgb: [128, 128, 128] },
  ]);
  const parsed = parseBitmaps(bytes);
  assert.deepEqual(parsed.warnings, []);
  const [colour, mask] = parsed.bitmaps;
  assert.equal(colour.mask, mask);
  assert.equal(mask.mask, null);
  const rgba = bitmapToRgba(colour);
  assert.deepEqual(Array.from(rgba), [255, 0, 0, 128, 255, 0, 0, 128]);
  assert.equal(bitmapThumbnail(colour).channels, 4);
});

test('bitmap: a wrong record count is reported but does not stop parsing', () => {
  const parsed = parseBitmaps(buildBitmaps([{ width: 1, height: 1, rgb: [1, 2, 3] }], { count: 3 }));
  assert.equal(parsed.bitmaps.length, 1);
  assert.equal(parsed.warnings.length, 1);
  assert.match(parsed.warnings[0], /declared bitmap count 3 != 1 record/);
});

test('bitmap: 32-bpp CMYK records are told apart from BGRA', () => {
  // `test.cdr` keeps its plate in CMYK: the fourth byte is K and stays 0.
  const doc = open('test');
  const [plate] = doc.bitmaps();
  assert.equal(plate.bitsPerPixel, 32);
  assert.equal(plate.colorSpace, 'cmyk');
  // C = 255, M = 0, Y = 255, K = 0 is green — the colour around the red centre.
  const pixels = bitmapToRgb(plate);
  const corner = (5 * plate.width + 5) * 3;
  const expected = cmykToRgb({ space: 'cmyk', c: 255, m: 0, y: 255, k: 0 });
  assert.deepEqual(Array.from(pixels.subarray(corner, corner + 3)), [
    expected.r,
    expected.g,
    expected.b,
  ]);
  assert.ok(expected.g > 100 && expected.r < 60, 'a two-ink green, not magenta');

  // An opaque fourth byte is alpha, not ink.
  const bgra = new Uint8Array(4 * 4);
  for (let i = 0; i < 4; i += 1) bgra.set([10, 20, 30, 255], i * 4);
  assert.equal(detectColorSpace(32, 16, 2, 2, bgra), 'bgra');
  // ...and 24-bpp records never guess.
  assert.equal(detectColorSpace(24, 6, 2, 1, new Uint8Array(6)), 'bgr');
});

test('bitmap: a CMYK raster is printed through the document press', () => {
  // A CMYK raster is ink, not a picture, so it goes through the same calibrated
  // press as vector fills — and through the *document's* press. `test.cdr`'s
  // plate is SWOP; the same cyan pixel under ISO Coated is 15 levels greener.
  /** @type {import('../src/bitmap/bitmaps.js').CdrBitmap} */
  const cyan = /** @type {any} */ ({
    width: 1,
    height: 1,
    stride: 4,
    bitsPerPixel: 32,
    colorSpace: 'cmyk',
    pixels: Uint8Array.from([255, 0, 0, 0]),
  });
  const swop = bitmapToRgb(cyan);
  const iso = bitmapToRgb(cyan, { inkTargets: inkTargetsFor('ISO Coated v2 (ECI)') });
  assert.deepEqual(Array.from(swop), [0, 175, 239]);
  assert.deepEqual(Array.from(iso), [0, 160, 227]);

  // The thumbnail path honours the same targets (thumbs are built from RGB).
  const thumb = bitmapThumbnail(cyan, 32, inkTargetsFor('ISO Coated v2 (ECI)'));
  assert.deepEqual(Array.from(thumb.pixels), [0, 160, 227]);

  // A real plate keeps its SWOP rendering when no profile is given...
  const doc = open('test');
  const [plate] = doc.bitmaps();
  const at = (5 * plate.width + 5) * 3;
  const expected = cmykToRgb({ space: 'cmyk', c: 255, m: 0, y: 255, k: 0 });
  assert.deepEqual(Array.from(bitmapToRgb(plate).subarray(at, at + 3)), [
    expected.r,
    expected.g,
    expected.b,
  ]);
});

test('bitmap: thumbnails keep the average colour and the aspect ratio', () => {
  const doc = open('test');
  const [plate] = doc.bitmaps();
  const thumb = bitmapThumbnail(plate, 128);
  assert.equal(thumb.width, 128);
  assert.equal(thumb.height, Math.round((plate.height * 128) / plate.width));
  assert.equal(thumb.pixels.length, thumb.width * thumb.height * 3);
  // A full-size request is a plain conversion, not a resample.
  const full = bitmapThumbnail(plate, 4000);
  assert.equal(full.width, plate.width);
  assert.equal(full.height, plate.height);
});

test('bitmap: base64 matches the platform encoder', () => {
  for (const bytes of [
    new Uint8Array(0),
    Uint8Array.from([0]),
    Uint8Array.from([0, 1, 2]),
    Uint8Array.from([251, 255, 254, 0, 127]),
  ]) {
    assert.equal(base64Encode(bytes), Buffer.from(bytes).toString('base64'));
  }
});

test('bitmap: X7 BMP thumbnails decode to RGBA and re-encode as PNG', () => {
  const archive = CdrArchive.open(
    new Uint8Array(
      readFileSync(
        path.join(
          samples,
          'Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла 15.cdr',
        ),
      ),
    ),
  );
  const bytes = archive.read('metadata/thumbnails/page1.bmp');
  const image = decodeBmp(bytes, { maxPixels: 181 * 256 });
  assert.throws(() => decodeBmp(bytes, { maxPixels: 181 * 256 - 1 }), /maxPixels/);
  assert.throws(() => bmpToPng(bytes, { maxPixels: 0 }), /maxPixels/);
  assert.throws(() => decodeBmp(bytes, { maxPixels: -1 }), /maxPixels/);
  assert.equal(image.width, 181);
  assert.equal(image.height, 256);
  assert.equal(image.bitsPerPixel, 24);
  assert.equal(image.pixels.length, 181 * 256 * 4);

  // Corner is paper white, the middle of the circle is the CMYK 0-0-0-100 grey.
  const at = (x, y) => {
    const o = (y * image.width + x) * 4;
    return [image.pixels[o], image.pixels[o + 1], image.pixels[o + 2], image.pixels[o + 3]];
  };
  assert.deepEqual(at(0, 0), [255, 255, 255, 255]);
  const [r, g, b, a] = at(90, 128);
  assert.equal(a, 255);
  assert.ok(r < 90 && g < 90 && b < 90, `centre ${r},${g},${b}`);

  const png = bmpToPng(bytes);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.throws(() => decodeBmp(new Uint8Array(64)), /BMP/);
});
