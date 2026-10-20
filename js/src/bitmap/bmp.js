/**
 * Standalone Windows BMP decoder (`42 4d`, `BITMAPINFOHEADER` family).
 *
 * ZCF documents from the **modern** layout carry PNG previews
 * (`previews/pageN.png`), but X7 writes `metadata/thumbnails/pageN.bmp` and
 * `metadata/thumbnails/thumbnail.bmp` instead. The preview comparison in the web
 * app needs both to behave identically, so this decoder turns the BMP thumbnail
 * into RGBA and {@link bmpToPng} wraps it in the PNG encoder the library already
 * has (no canvas, no DOM, no dependencies).
 *
 * Verified on the X7 sample: `page1.bmp` is 24-bit, bottom-up, 181 × 256.
 *
 * ## Layout
 *
 * ```text
 * 0x00  'BM'  u16 file size  u16 0  u32 pixel offset
 * 0x0e  u32 header size (40 = BITMAPINFOHEADER, 108/124 = V4/V5, 12 = CORE)
 *       i32 width, i32 height (negative = top-down rows)
 *       u16 planes, u16 bpp, u32 compression (0 = BI_RGB, 3 = BI_BITFIELDS)
 *       …
 * ```
 *
 * Supported bit depths: 1, 4, 8 (palette), 24 and 32. RLE compression is
 * rejected — CorelDRAW never writes it for thumbnails.
 *
 * @module bitmap/bmp
 */

import { BinaryError } from '../errors.js';
import { encodePng } from './png.js';

/**
 * @typedef {object} BmpImage
 * @property {number} width
 * @property {number} height
 * @property {number} bitsPerPixel
 * @property {Uint8Array} pixels RGBA, top-down
 */

/**
 * Decode a BMP file to RGBA pixels.
 *
 * @param {Uint8Array} bytes
 * @returns {BmpImage}
 */
export function decodeBmp(bytes) {
  if (bytes.length < 26) throw new BinaryError('BMP too small for a file header');
  if (bytes[0] !== 0x42 || bytes[1] !== 0x4d) throw new BinaryError('missing BMP magic');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pixelOffset = view.getUint32(10, true);
  const headerSize = view.getUint32(14, true);
  if (headerSize < 12) throw new BinaryError(`unsupported BMP header size ${headerSize}`);

  let width;
  let height;
  let bitsPerPixel;
  let compression = 0;
  let paletteOffset;
  let paletteCount = 0;
  let entrySize = 4;

  if (headerSize === 12) {
    // BITMAPCOREHEADER: 16-bit width/height.
    if (bytes.length < 26) throw new BinaryError('BMP core header truncated');
    width = view.getUint16(18, true);
    height = view.getInt16(20, true);
    bitsPerPixel = view.getUint16(24, true);
    paletteOffset = 26;
    entrySize = 3;
  } else {
    if (bytes.length < 30) throw new BinaryError('BMP info header truncated');
    width = view.getInt32(18, true);
    height = view.getInt32(22, true);
    bitsPerPixel = view.getUint16(28, true);
    compression = view.getUint32(30, true);
    paletteCount = view.getUint32(46, true) || 0;
    paletteOffset = 14 + headerSize;
  }

  if (compression !== 0 && compression !== 3 && compression !== 6) {
    throw new BinaryError(`unsupported BMP compression ${compression} (RLE is not used for thumbnails)`);
  }
  if (width <= 0 || width > 20000 || height === 0 || Math.abs(height) > 20000) {
    throw new BinaryError(`implausible BMP size ${width}×${height}`);
  }
  if (![1, 4, 8, 24, 32].includes(bitsPerPixel)) {
    throw new BinaryError(`unsupported BMP bit depth ${bitsPerPixel}`);
  }

  const topDown = height < 0;
  const rows = Math.abs(height);
  /** @type {[number, number, number][]} */
  let palette = [];
  if (bitsPerPixel <= 8) {
    const max = paletteCount || 1 << bitsPerPixel;
    if (paletteOffset + max * entrySize > bytes.length) {
      throw new BinaryError('BMP palette runs past the end of the file');
    }
    palette = [];
    for (let i = 0; i < max; i += 1) {
      const at = paletteOffset + i * entrySize;
      // Palette entries are B, G, R (and a reserved byte for 4-byte entries).
      palette.push([bytes[at + 2], bytes[at + 1], bytes[at]]);
    }
  }

  const stride = Math.floor((bitsPerPixel * width + 31) / 32) * 4;
  const needed = pixelOffset + stride * rows;
  if (needed > bytes.length) {
    throw new BinaryError(`BMP pixel data truncated (${bytes.length} < ${needed})`);
  }

  const out = new Uint8Array(width * rows * 4);
  for (let y = 0; y < rows; y += 1) {
    const sourceRow = topDown ? y : rows - 1 - y;
    const at = pixelOffset + sourceRow * stride;
    const target = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const o = target + x * 4;
      let r;
      let g;
      let b;
      if (bitsPerPixel === 24) {
        b = bytes[at + x * 3];
        g = bytes[at + x * 3 + 1];
        r = bytes[at + x * 3 + 2];
      } else if (bitsPerPixel === 32) {
        b = bytes[at + x * 4];
        g = bytes[at + x * 4 + 1];
        r = bytes[at + x * 4 + 2];
      } else {
        const bit = x * bitsPerPixel;
        const byte = bytes[at + (bit >> 3)];
        const shift = 8 - bitsPerPixel - (bit & 7);
        const index = (byte >> shift) & ((1 << bitsPerPixel) - 1);
        const colour = palette[index] ?? [0, 0, 0];
        [r, g, b] = colour;
      }
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = b;
      out[o + 3] = 255;
    }
  }

  return { width, height: rows, bitsPerPixel, pixels: out };
}

/**
 * Decode a BMP file and re-encode it as PNG.
 *
 * @param {Uint8Array} bytes
 * @returns {Uint8Array} PNG bytes
 */
export function bmpToPng(bytes) {
  const image = decodeBmp(bytes);
  return encodePng({
    width: image.width,
    height: image.height,
    pixels: image.pixels,
    channels: 4,
  });
}
