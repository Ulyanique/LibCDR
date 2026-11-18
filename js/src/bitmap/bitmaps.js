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

import { BinaryError, ResourceLimitError } from '../errors.js';
import { cmykToRgb } from '../payload/common.js';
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
 * @property {'bgr'|'bgra'|'cmyk'} colorSpace channel order of `pixels`;
 *   32 bpp is CMYK when the document is CMYK (the fourth byte is K) and BGRA
 *   otherwise — decided by {@link detectColorSpace}
 * @property {number} stride bytes per row (padded)
 * @property {number} pixelBytes stride × height
 * @property {number} compression 1 = uncompressed
 * @property {number} planes
 * @property {number} imageCount
 * @property {number} resolutionX
 * @property {number} resolutionY
 * @property {Uint8Array} pixels raw rows in `colorSpace` order (padding included)
 * @property {boolean} hasRowPadding true when `stride !== width × 3`
 * @property {CdrBitmap|null} mask an 8-bpp record of the same size written
 *   directly after this one is its transparency mask (255 = opaque); Corel
 *   stores masked photos this way, with the colour record pure black where
 *   the mask is 0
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
/**
 * Locate a Bitmaps stream inside a larger buffer.
 *
 * The X5-era writer parks its bitmap table in a compressed container
 * frame wrapped in a `LIST bmpt` header, so the section signature sits
 * a few bytes in rather than at offset 0. Returns the subarray starting
 * at the first plausible section header, or `null`.
 *
 * @param {Uint8Array} bytes
 * @returns {Uint8Array|null}
 */
export function findBitmapsStream(bytes) {
  if (!bytes || bytes.length < 40) return null;
  const limit = Math.min(bytes.length - 40, 8192);
  for (let at = 0; at <= limit; at += 2) {
    if (u32(bytes, at + 8) !== BITMAPS_SIGNATURE) continue;
    const total = u32(bytes, at + 12);
    if (total < 40 || at + 8 + total > bytes.length + 4096) continue;
    return bytes.subarray(at);
  }
  return null;
}

/**
 * @param {Uint8Array} bytes
 * @param {{maxPixels?: number}} [options]
 * @returns {BitmapsFile}
 */
export function parseBitmaps(bytes, options = {}) {
  if (options.maxPixels !== undefined && (!Number.isSafeInteger(options.maxPixels) || options.maxPixels < 0)) {
    throw new RangeError('maxPixels must be a non-negative safe integer');
  }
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

  /** @type {CdrBitmap[]} */
  const bitmaps = [];
  /** @type {{at: number, bitsPerPixel: number}[]} */
  const unsupported = [];
  let sections = 0;
  // A stream can hold several sections back to back, each with its own
  // 40-byte header and its own record list: `fruit_poster.cdr` (2026)
  // keeps the icon strip in section one and the 612×408 photo in section
  // two, 750 KB later. `totalBytes` measures one section's body, not the
  // stream, so the walk restarts at every section boundary.
  let sectionAt = 0;
  while (sectionAt + 40 <= bytes.length) {
    if (u32(bytes, sectionAt + 8) !== BITMAPS_SIGNATURE) {
      // Sections are not always back to back: the X5-era table parks a
      // few bookkeeping bytes between them. Resynchronise on the next
      // plausible header instead of abandoning the rest of the stream.
      let next = -1;
      for (let at = sectionAt + 2; at + 40 <= bytes.length && at <= sectionAt + 4096; at += 2) {
        if (u32(bytes, at + 8) === BITMAPS_SIGNATURE) { next = at; break; }
      }
      if (next < 0) break;
      sectionAt = next;
    }
    sections += 1;
    const sectionEnd = Math.min(bytes.length, sectionAt + 8 + u32(bytes, sectionAt + 12));
    let at = sectionAt + 0x28;
    while (at + BITMAP_RECORD_HEADER <= sectionEnd) {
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
      if (options.maxPixels !== undefined && width * height > options.maxPixels) {
        throw new ResourceLimitError(`bitmap at ${at}: ${width}×${height} exceeds maxBitmapPixels ${options.maxPixels}`);
      }
      if (headerSize < 16 || headerSize > 4096) {
        warnings.push(`implausible bitmap header size ${headerSize} at ${at}`);
        break;
      }
      if (![8, 24, 32].includes(bitsPerPixel)) {
        warnings.push(`bitmap at ${at} uses unsupported ${bitsPerPixel} bpp; remaining records not scanned`);
        break;
      }
      if (bitsPerPixel === 8) {
        // Deferred: an 8-bpp record directly behind a same-size colour
        // record is its transparency mask, not an unsupported image.
        unsupported.push({ at, bitsPerPixel });
      }
      const expectedStride = Math.ceil((width * bitsPerPixel) / 8 / 4) * 4;
      if (stride !== expectedStride) {
        warnings.push(`bitmap at ${at}: stride ${stride} != padded row size ${expectedStride}`);
      }
      // An undersized stride or pixel buffer can otherwise expose a huge
      // declared image backed by a tiny payload: rendering then allocates or
      // loops over dimensions that were never present in the file. Keep the
      // raw stream intact, but do not expose a partially backed record.
      const minRowBytes = Math.ceil(width * bitsPerPixel / 8);
      if (bitsPerPixel > 0 && (stride < minRowBytes || stride * height > pixelBytes)) {
        warnings.push(`bitmap at ${at}: invalid pixel layout (${width}×${height}, stride ${stride}, ${pixelBytes} bytes); remaining records not scanned`);
        break;
      }
      const pixelStart = at + headerSize;
      if (pixelStart + pixelBytes > sectionEnd) {
        warnings.push(
          `bitmap at ${at}: pixels [${pixelStart}, ${pixelStart + pixelBytes}) exceed its section`,
        );
        break;
      }

      const pixels = bytes.subarray(pixelStart, pixelStart + pixelBytes);
      bitmaps.push({
        index: bitmaps.length,
        offset: at,
        headerSize,
        width,
        height,
        bitsPerPixel,
        colorSpace: detectColorSpace(bitsPerPixel, stride, width, height, pixels),
        stride,
        pixelBytes,
        compression,
        planes,
        imageCount,
        resolutionX,
        resolutionY,
        pixels,
        hasRowPadding: stride !== Math.ceil((width * bitsPerPixel) / 8),
        mask: null,
      });

      // Records are contiguous within their section.
      const next = at + headerSize + pixelBytes;
      if (next <= at || next + 2 > sectionEnd) break;
      if (String.fromCharCode(bytes[next], bytes[next + 1]) !== RECORD_MAGIC) break;
      at = next;
    }
    if (sectionEnd <= sectionAt + 40) break;
    sectionAt = sectionEnd;
  }

  // Pair masks: an 8-bpp record of the same size directly after a colour
  // record is that record's transparency mask (a masked photo is stored as
  // colour + mask; the colour pixels under a 0 mask are black).
  const masks = new Set();
  for (let i = 0; i + 1 < bitmaps.length; i += 1) {
    const colour = bitmaps[i];
    const candidate = bitmaps[i + 1];
    if (
      (colour.bitsPerPixel === 24 || colour.bitsPerPixel === 32) &&
      candidate.bitsPerPixel === 8 &&
      candidate.width === colour.width &&
      candidate.height === colour.height
    ) {
      colour.mask = candidate;
      masks.add(candidate);
    }
  }
  for (const { at, bitsPerPixel } of unsupported) {
    const record = bitmaps.find((bitmap) => bitmap.offset === at);
    if (record && masks.has(record)) continue;
    warnings.push(`bitmap at ${at} uses ${bitsPerPixel} bpp (only 24/32 supported)`);
  }

  // The declared count describes one section's records; with several
  // sections it cannot be compared against the stream total.
  if (sections <= 1 && bitmapCount !== bitmaps.length) {
    warnings.push(`declared bitmap count ${bitmapCount} != ${bitmaps.length} record(s) found`);
  }

  return { serial, bitmapCount, signature, totalBytes, bitmaps, warnings };
}

/**
 * Decide what the four bytes of a 32-bpp pixel mean.
 *
 * Corel keeps a raster in the document's colour space, and a 32-bpp CMYK image
 * spends the fourth byte on K, while a BGRA image spends it on alpha (usually
 * 255). The corpus has both: `test.cdr`'s plate is CMYK (K = 0 everywhere) and
 * the 24-bpp samples are plain BGR. Sampling the fourth byte is enough to tell
 * the two apart, and 24-bpp records need no guess at all.
 *
 * @param {number} bitsPerPixel
 * @param {number} stride
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} pixels
 * @returns {'bgr'|'bgra'|'cmyk'}
 */
export function detectColorSpace(bitsPerPixel, stride, width, height, pixels) {
  if (bitsPerPixel <= 24) return 'bgr';
  if (bitsPerPixel !== 32) return 'bgr';
  const total = width * height;
  if (total === 0) return 'bgra';
  const step = Math.max(1, Math.floor(total / 4096));
  let samples = 0;
  let lowK = 0;
  let opaque = 0;
  for (let pixel = 0; pixel < total; pixel += step) {
    const row = Math.floor(pixel / width);
    const column = pixel % width;
    const at = row * stride + column * 4;
    if (at + 3 >= pixels.length) break;
    const fourth = pixels[at + 3];
    samples += 1;
    if (fourth < 32) lowK += 1;
    if (fourth > 240) opaque += 1;
  }
  if (samples === 0) return 'bgra';
  // Alpha is opaque or wildly varying; K is small for the vast majority of
  // artwork. Requiring nine out of ten samples keeps a dark alpha channel from
  // being mistaken for ink.
  if (lowK / samples >= 0.9) return 'cmyk';
  if (opaque / samples >= 0.9) return 'bgra';
  return 'bgra';
}

/**
 * Unpack a bitmap into tightly packed RGB.
 *
 * A CMYK raster is a printing plate, not a picture: its pixels are ink, so they
 * go through the same press model as vector fills ({@link cmykToRgb}) — and
 * through the *document's* press, because `test.cdr`'s plate and an ISO Coated
 * document's plate would otherwise render identically.
 *
 * @param {CdrBitmap} bitmap
 * @param {{flipY?: boolean, inkTargets?: typeof import('../payload/common.js').INK_TARGETS}} [options]
 *   CDR rows are bottom-up (SVG/PNG are top-down); `inkTargets` defaults to SWOP
 * @returns {Uint8Array}
 */
export function bitmapToRgb(bitmap, options = {}) {
  const flipY = options.flipY ?? true;
  const bytesPerPixel = bitmap.bitsPerPixel / 8;
  const colorSpace = bitmap.colorSpace ?? 'bgr';
  const out = new Uint8Array(bitmap.width * bitmap.height * 3);
  for (let y = 0; y < bitmap.height; y += 1) {
    const sourceRow = flipY ? bitmap.height - 1 - y : y;
    const source = sourceRow * bitmap.stride;
    let target = y * bitmap.width * 3;
    for (let x = 0; x < bitmap.width; x += 1) {
      const at = source + x * bytesPerPixel;
      if (colorSpace === 'cmyk') {
        // Pixels come for free as C, M, Y, K — the order Corel writes.
        const rgb = cmykToRgb(
          {
            space: 'cmyk',
            c: bitmap.pixels[at],
            m: bitmap.pixels[at + 1],
            y: bitmap.pixels[at + 2],
            k: bitmap.pixels[at + 3],
          },
          options.inkTargets,
        );
        out[target] = rgb.r;
        out[target + 1] = rgb.g;
        out[target + 2] = rgb.b;
      } else {
        // CDR stores BGR (and BGRA when 32 bpp); PNG/SVG expect RGB.
        out[target] = bitmap.pixels[at + 2];
        out[target + 1] = bitmap.pixels[at + 1];
        out[target + 2] = bitmap.pixels[at];
      }
      target += 3;
    }
  }
  return out;
}

/**
 * Top-down RGBA for a bitmap: the colour channels of {@link bitmapToRgb}
 * plus, when the record carries a transparency mask, the mask as alpha
 * (without a mask the raster is fully opaque).
 *
 * @param {CdrBitmap} bitmap
 * @param {{flipY?: boolean, inkTargets?: typeof import('../payload/common.js').INK_TARGETS}} [options]
 * @returns {Uint8Array}
 */
export function bitmapToRgba(bitmap, options = {}) {
  const rgb = bitmapToRgb(bitmap, options);
  const out = new Uint8Array(bitmap.width * bitmap.height * 4);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
    out[j] = rgb[i];
    out[j + 1] = rgb[i + 1];
    out[j + 2] = rgb[i + 2];
    out[j + 3] = 255;
  }
  const mask = bitmap.mask;
  if (mask) {
    const flipY = options.flipY ?? true;
    for (let y = 0; y < bitmap.height; y += 1) {
      const sourceRow = flipY ? bitmap.height - 1 - y : y;
      for (let x = 0; x < bitmap.width; x += 1) {
        out[(y * bitmap.width + x) * 4 + 3] = mask.pixels[sourceRow * mask.stride + x];
      }
    }
  }
  return out;
}

/**
 * Downsample a bitmap to at most `maxSize` pixels on its long edge and convert
 * it to top-down RGB.
 *
 * A preview SVG carries the raster inline as a `data:` URI, and the PNG encoder
 * has no compressor (stored DEFLATE), so a full-resolution 2097 × 1107 plate
 * would cost ~9 MB of text. A box filter is enough for a thumbnail and keeps
 * the average colour of every pixel exact.
 *
 * @param {CdrBitmap} bitmap
 * @param {number} [maxSize]
 * @param {typeof import('../payload/common.js').INK_TARGETS} [inkTargets] press for a CMYK raster
 * @returns {{width: number, height: number, pixels: Uint8Array, channels: number}}
 */
export function bitmapThumbnail(bitmap, maxSize = 512, inkTargets) {
  if (!(maxSize > 0)) throw new RangeError(`invalid thumbnail size ${maxSize}`);
  const scale = Math.min(1, maxSize / Math.max(bitmap.width, bitmap.height));
  if (scale >= 1) {
    return bitmap.mask
      ? { width: bitmap.width, height: bitmap.height, pixels: bitmapToRgba(bitmap, { inkTargets }), channels: 4 }
      : { width: bitmap.width, height: bitmap.height, pixels: bitmapToRgb(bitmap, { inkTargets }), channels: 3 };
  }
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const channels = bitmap.colorSpace !== 'cmyk' && bitmap.mask ? 4 : 3;
  const out = new Uint8Array(width * height * channels);
  const xRatio = bitmap.width / width;
  const yRatio = bitmap.height / height;

  /**
   * Source rows (image order, so top-down) covered by an output row.
   *
   * @param {number} y
   * @returns {[number, number]}
   */
  const rowsFor = (y) => {
    const start = Math.floor(y * yRatio);
    return [start, Math.max(start + 1, Math.min(bitmap.height, Math.round((y + 1) * yRatio)))];
  };
  const columnsFor = (x) => {
    const start = Math.floor(x * xRatio);
    return [start, Math.max(start + 1, Math.min(bitmap.width, Math.round((x + 1) * xRatio)))];
  };

  if (bitmap.colorSpace === 'cmyk') {
    // A plate is ink: average the four channels first and run the press model
    // once per output pixel. Converting every source pixel would cost 2.3 M
    // press look-ups for `test.cdr`'s 2097 × 1107 plate (~1 s in a browser);
    // averaging ink is also the honest reading of "this pixel covers this much
    // of each plate", while averaging RGB first would mix light instead.
    for (let y = 0; y < height; y += 1) {
      const [first, last] = rowsFor(y);
      for (let x = 0; x < width; x += 1) {
        const [left, right] = columnsFor(x);
        let c = 0;
        let m = 0;
        let y2 = 0;
        let k = 0;
        let count = 0;
        for (let imageRow = first; imageRow < last; imageRow += 1) {
          const row = bitmap.height - 1 - imageRow;
          for (let column = left; column < right; column += 1) {
            const at = row * bitmap.stride + column * 4;
            c += bitmap.pixels[at];
            m += bitmap.pixels[at + 1];
            y2 += bitmap.pixels[at + 2];
            k += bitmap.pixels[at + 3];
            count += 1;
          }
        }
        const rgb = cmykToRgb(
          { space: 'cmyk', c: c / count, m: m / count, y: y2 / count, k: k / count },
          inkTargets,
        );
        const target = (y * width + x) * 3;
        out[target] = rgb.r;
        out[target + 1] = rgb.g;
        out[target + 2] = rgb.b;
      }
    }
    return { width, height, pixels: out, channels: 3 };
  }

  const source =
    channels === 4 ? bitmapToRgba(bitmap, { inkTargets }) : bitmapToRgb(bitmap, { inkTargets });
  for (let y = 0; y < height; y += 1) {
    const [first, last] = rowsFor(y);
    for (let x = 0; x < width; x += 1) {
      const [left, right] = columnsFor(x);
      /** @type {number[]} */
      const sums = [0, 0, 0, 0];
      for (let row = first; row < last; row += 1) {
        for (let column = left; column < right; column += 1) {
          const at = (row * bitmap.width + column) * channels;
          for (let c = 0; c < channels; c += 1) sums[c] += source[at + c];
        }
      }
      const count = (last - first) * (right - left);
      const target = (y * width + x) * channels;
      for (let c = 0; c < channels; c += 1) out[target + c] = Math.round(sums[c] / count);
    }
  }
  return { width, height, pixels: out, channels };
}

/**
 * Encode a bitmap as PNG (8-bit RGB, stored-DEFLATE IDAT).
 *
 * @param {CdrBitmap} bitmap
 * @param {{flipY?: boolean}} [options]
 * @returns {Uint8Array}
 */
export function bitmapToPng(bitmap, options = {}) {
  return bitmap.mask
    ? encodePng({
        width: bitmap.width,
        height: bitmap.height,
        pixels: bitmapToRgba(bitmap, options),
        channels: 4,
      })
    : encodePng({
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
