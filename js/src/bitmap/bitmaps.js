/**
 * `content/data/Bitmaps.dat` — embedded raster container.
 *
 * Layout (Verified on `btm01` … `btm06`, CoreVersion 2400/2600):
 *
 * ```text
 * 0x00  u32   serial            // per-file counter (328, 330 … 333 in the corpus)
 * 0x04  u32   bitmapCount       // 1 on every sample
 * 0x08  u32   signature         // 0x4955 = 'UI' little-endian
 * 0x0C  u32   totalBytes        // stream length - 8
 * 0x10  u32   0
 * 0x14  u32   32
 * 0x18  u32   0
 * 0x1C  u32   0
 * 0x20  u32   2
 * 0x24  u32   255               // alpha slot?
 * 0x28  begin of bitmap records
 * ```
 *
 * Each record (**Verified**):
 *
 * ```text
 * 0x00  [2]  'RI'
 * 0x02  u32  bodySize            // bytes from the record start to EOF
 * 0x06  u32  0
 * 0x0A  u32  headerSize          // 78: pixel data begins at record + headerSize
 * 0x0E  u32  imageCount          // 1
 * 0x12  u32  planes              // 1
 * 0x16  u32  width
 * 0x1A  u32  height
 * 0x1E  u32  compression         // 1 = none
 * 0x22  u32  bitsPerPixel        // 24
 * 0x26  u32  stride              // bytes per row, padded to a 4-byte boundary
 * 0x2A  u32  pixelBytes          // stride × height
 * 0x2E  u32  0
 * 0x32  u32  resolutionX         // 0x002B40D5 on every sample
 * 0x36  u32  resolutionY         // same value
 * 0x3A  u32  0
 * 0x3E  u32  64
 * 0x42  … zeros up to headerSize
 * 0x4E  pixels: BGR24, rows padded with **arbitrary** bytes
 * ```
 *
 * Verification: `btm01` (10×10) has a 32-byte stride for 30 bytes of row data and
 * 320 pixel bytes; `btm03`/`btm06` (64×64) 192 × 64 = 12 288; `btm04` 768 × 256;
 * `btm05` (2000×1500) 6000 × 1500 = 9 000 000. A row's padding bytes are *not*
 * zeroed (`btm01` contains the ASCII run `YOrwea06c2`), so a future writer must
 * preserve them instead of regenerating the container.
 *
 * @module bitmap/bitmaps
 */

import { BinaryError } from '../errors.js';
import { u32 } from '../binary/reader.js';
import { encodePng } from './png.js';

/** Signature stored at `Bitmaps.dat + 0x08` (`'UI'` little-endian). */
export const BITMAPS_SIGNATURE = 0x4955;

/** Record header size on the corpus (pixel data offset). */
export const BITMAP_RECORD_HEADER = 78;

/** `'RI'` marker that starts every bitmap record. */
const RECORD_MAGIC = 'RI';

/**
 * @typedef {object} CdrBitmap
 * @property {number} index 0-based position in the stream
 * @property {number} offset record start in `Bitmaps.dat`
 * @property {number} headerSize bytes between `offset` and the first pixel byte
 * @property {number} width
 * @property {number} height
 * @property {number} bitsPerPixel
 * @property {number} stride bytes per row (padded)
 * @property {number} pixelBytes stride × height
 * @property {number} compression 1 = uncompressed
 * @property {number} planes
 * @property {number} imageCount
 * @property {number} resolutionX
 * @property {number} resolutionY
 * @property {Uint8Array} pixels raw BGR24 rows (padding included)
 * @property {boolean} hasRowPadding true when `stride !== width × 3`
 */

/**
 * @typedef {object} BitmapsFile
 * @property {number} serial
 * @property {number} bitmapCount declared count
 * @property {number} signature
 * @property {number} totalBytes declared stream length
 * @property {CdrBitmap[]} bitmaps
 * @property {string[]} warnings
 */

/**
 * Parse a `Bitmaps.dat` stream.
 *
 * @param {Uint8Array} bytes
 * @returns {BitmapsFile}
 */
export function parseBitmaps(bytes) {
  if (bytes.length < 40) throw new BinaryError(`Bitmaps.dat too small: ${bytes.length} bytes`);
  /** @type {string[]} */
  const warnings = [];
  const serial = u32(bytes, 0);
  const bitmapCount = u32(bytes, 4);
  const signature = u32(bytes, 8);
  const totalBytes = u32(bytes, 12);
  if (signature !== BITMAPS_SIGNATURE) {
    warnings.push(`unexpected Bitmaps.dat signature 0x${signature.toString(16)}`);
  }
  if (totalBytes !== bytes.length - 8) {
    warnings.push(`declared body size ${totalBytes} != stream length ${bytes.length} - 8`);
  }

  /** @type {CdrBitmap[]} */
  const bitmaps = [];
  let at = 0x28;
  while (at + BITMAP_RECORD_HEADER <= bytes.length) {
    const magic = String.fromCharCode(bytes[at], bytes[at + 1]);
    if (magic !== RECORD_MAGIC) break;

    const headerSize = u32(bytes, at + 0x0a);
    const imageCount = u32(bytes, at + 0x0e);
    const planes = u32(bytes, at + 0x12);
    const width = u32(bytes, at + 0x16);
    const height = u32(bytes, at + 0x1a);
    const compression = u32(bytes, at + 0x1e);
    const bitsPerPixel = u32(bytes, at + 0x22);
    const stride = u32(bytes, at + 0x26);
    const pixelBytes = u32(bytes, at + 0x2a);
    const resolutionX = u32(bytes, at + 0x32);
    const resolutionY = u32(bytes, at + 0x36);

    if (width === 0 || height === 0 || width > 65_535 || height > 65_535) {
      warnings.push(`implausible bitmap size ${width}×${height} at ${at}`);
      break;
    }
    if (headerSize < 16 || headerSize > 4096) {
      warnings.push(`implausible bitmap header size ${headerSize} at ${at}`);
      break;
    }
    if (bitsPerPixel !== 24 && bitsPerPixel !== 32) {
      warnings.push(`bitmap at ${at} uses ${bitsPerPixel} bpp (only 24/32 supported)`);
    }
    const expectedStride = Math.ceil((width * (bitsPerPixel || 24)) / 8 / 4) * 4;
    if (stride !== expectedStride) {
      warnings.push(`bitmap at ${at}: stride ${stride} != padded row size ${expectedStride}`);
    }
    const pixelStart = at + headerSize;
    if (pixelStart + pixelBytes > bytes.length) {
      warnings.push(
        `bitmap at ${at}: pixels [${pixelStart}, ${pixelStart + pixelBytes}) exceed stream length`,
      );
      break;
    }

    bitmaps.push({
      index: bitmaps.length,
      offset: at,
      headerSize,
      width,
      height,
      bitsPerPixel,
      stride,
      pixelBytes,
      compression,
      planes,
      imageCount,
      resolutionX,
      resolutionY,
      pixels: bytes.subarray(pixelStart, pixelStart + pixelBytes),
      hasRowPadding: stride !== Math.ceil((width * bitsPerPixel) / 8),
    });

    // Records are contiguous; the corpus stores exactly one per stream, but the
    // walk continues while another `'RI'` marker follows.
    const next = at + headerSize + pixelBytes;
    if (next <= at || next + 2 > bytes.length) break;
    if (String.fromCharCode(bytes[next], bytes[next + 1]) !== RECORD_MAGIC) break;
    at = next;
  }

  if (bitmapCount !== bitmaps.length) {
    warnings.push(`declared bitmap count ${bitmapCount} != ${bitmaps.length} record(s) found`);
  }

  return { serial, bitmapCount, signature, totalBytes, bitmaps, warnings };
}

/**
 * Unpack a bitmap into tightly packed RGB (BGR input → RGB output).
 *
 * @param {CdrBitmap} bitmap
 * @param {{flipY?: boolean}} [options] CDR rows are bottom-up; SVG/PNG are top-down
 * @returns {Uint8Array}
 */
export function bitmapToRgb(bitmap, options = {}) {
  const flipY = options.flipY ?? true;
  const bytesPerPixel = bitmap.bitsPerPixel / 8;
  const out = new Uint8Array(bitmap.width * bitmap.height * 3);
  for (let y = 0; y < bitmap.height; y += 1) {
    const sourceRow = flipY ? bitmap.height - 1 - y : y;
    const source = sourceRow * bitmap.stride;
    let target = y * bitmap.width * 3;
    for (let x = 0; x < bitmap.width; x += 1) {
      const at = source + x * bytesPerPixel;
      // CDR stores BGR; PNG/SVG expect RGB.
      out[target] = bitmap.pixels[at + 2];
      out[target + 1] = bitmap.pixels[at + 1];
      out[target + 2] = bitmap.pixels[at];
      target += 3;
    }
  }
  return out;
}

/**
 * Encode a bitmap as PNG (8-bit RGB, stored-DEFLATE IDAT).
 *
 * @param {CdrBitmap} bitmap
 * @param {{flipY?: boolean}} [options]
 * @returns {Uint8Array}
 */
export function bitmapToPng(bitmap, options = {}) {
  return encodePng({
    width: bitmap.width,
    height: bitmap.height,
    pixels: bitmapToRgb(bitmap, options),
    channels: 3,
  });
}

/**
 * Encode a bitmap as binary PPM (P6) — the simplest lossless raster dump.
 *
 * @param {CdrBitmap} bitmap
 * @param {{flipY?: boolean}} [options]
 * @returns {Uint8Array}
 */
export function bitmapToPpm(bitmap, options = {}) {
  const rgb = bitmapToRgb(bitmap, options);
  const header = `P6\n${bitmap.width} ${bitmap.height}\n255\n`;
  const out = new Uint8Array(header.length + rgb.length);
  for (let i = 0; i < header.length; i += 1) out[i] = header.charCodeAt(i);
  out.set(rgb, header.length);
  return out;
}
