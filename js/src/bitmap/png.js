/**
 * Minimal PNG encoder (8-bit RGB / RGBA, no interlacing).
 *
 * CDR keeps embedded rasters as raw BGR24 rows, so exporting a preview needs a
 * raster encoder. Writing PNG requires DEFLATE *compression*; instead of
 * implementing a compressor, this encoder emits **stored** DEFLATE blocks
 * (BTYPE 00), which are valid, fast and dependency-free — the file is larger
 * than a compressed one but pixel-identical.
 *
 * It is used by the CLI (`cdr-js bitmap`) and is deliberately not part of the
 * document graph: the library never re-encodes a CDR bitmap container.
 *
 * @module bitmap/png
 */

import { adler32 } from '../zip/inflate.js';
import { crc32 } from '../zip/crc32.js';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Maximum payload of one stored DEFLATE block. */
const STORED_BLOCK_MAX = 0xffff;

/**
 * zlib stream with stored deflate blocks.
 *
 * @param {Uint8Array} raw
 * @returns {Uint8Array}
 */
export function zlibStore(raw) {
  const blocks = Math.max(1, Math.ceil(raw.length / STORED_BLOCK_MAX));
  const out = new Uint8Array(2 + blocks * 5 + raw.length + 4);
  let at = 0;
  out[at++] = 0x78; // CMF: deflate, 32K window
  out[at++] = 0x01; // FLG: no dict, fastest
  let cursor = 0;
  for (let i = 0; i < blocks; i += 1) {
    const length = Math.min(STORED_BLOCK_MAX, raw.length - cursor);
    const final = i === blocks - 1 ? 1 : 0;
    out[at++] = final; // BFINAL + BTYPE 00, byte-aligned
    out[at++] = length & 0xff;
    out[at++] = (length >> 8) & 0xff;
    out[at++] = ~length & 0xff;
    out[at++] = (~length >> 8) & 0xff;
    out.set(raw.subarray(cursor, cursor + length), at);
    at += length;
    cursor += length;
  }
  const checksum = adler32(raw);
  out[at++] = (checksum >>> 24) & 0xff;
  out[at++] = (checksum >>> 16) & 0xff;
  out[at++] = (checksum >>> 8) & 0xff;
  out[at++] = checksum & 0xff;
  return out.subarray(0, at);
}

/**
 * CRC-protected PNG chunk.
 *
 * @param {string} type four ASCII letters
 * @param {Uint8Array} data
 * @returns {Uint8Array}
 */
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

/**
 * Encode 8-bit pixels into a PNG.
 *
 * @param {object} image
 * @param {number} image.width
 * @param {number} image.height
 * @param {Uint8Array} image.pixels packed rows, `3` bytes per pixel (RGB)
 * @param {number} [image.channels] 3 (RGB) or 4 (RGBA)
 * @returns {Uint8Array}
 */
export function encodePng({ width, height, pixels, channels = 3 }) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`invalid PNG size ${width}×${height}`);
  }
  if (channels !== 3 && channels !== 4) {
    throw new RangeError(`unsupported channel count ${channels} (expected 3 or 4)`);
  }
  const rowBytes = width * channels;
  if (pixels.length < rowBytes * height) {
    throw new RangeError(
      `pixel buffer too small: ${pixels.length} < ${rowBytes * height}`,
    );
  }

  // Raw scanlines: filter byte 0 (None) + row.
  const raw = new Uint8Array((rowBytes + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const target = y * (rowBytes + 1);
    raw[target] = 0;
    raw.set(pixels.subarray(y * rowBytes, (y + 1) * rowBytes), target + 1);
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = channels === 4 ? 6 : 2; // colour type: truecolour (with alpha)
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const parts = [
    Uint8Array.from(PNG_SIGNATURE),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlibStore(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
