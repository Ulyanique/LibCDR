/**
 * `stlt` — style table record.
 *
 * Font size lives at offset 124 as a little-endian `u32` in the same raw units
 * as outline width (`1 pt = 254000 / 72`):
 * `42333 → 12 pt` (`re19`), `127000 → 36 pt` (`re20`).
 *
 * Confidence: **Likely** (two-point differential calibration + corpus check).
 *
 * @module payload/stlt
 */

import { BinaryError } from '../errors.js';
import { u32 } from '../binary/reader.js';
import { unitsToPt } from './common.js';

/** Offset of the font-size field. */
export const STLT_FONT_SIZE_OFFSET = 124;

/**
 * @param {Uint8Array} bytes
 * @returns {{fontSizeRaw: number|null, fontSizePt: number|null, objectId: number|null}}
 */
export function decodeStlt(bytes) {
  if (bytes.length < 128) throw new BinaryError(`stlt payload too small: ${bytes.length} bytes`);
  const raw = u32(bytes, STLT_FONT_SIZE_OFFSET);
  // Plausible text sizes: ~1 pt .. ~300 pt expressed in page units.
  const valid = raw >= 3_000 && raw <= 1_200_000;
  return {
    fontSizeRaw: valid ? raw : null,
    fontSizePt: valid ? unitsToPt(raw) : null,
    objectId: u32(bytes, 0),
  };
}

/**
 * Patch the font size in place.
 *
 * @param {Uint8Array} bytes
 * @param {number} raw
 */
export function patchStltFontSize(bytes, raw) {
  if (bytes.length < STLT_FONT_SIZE_OFFSET + 4) throw new BinaryError('stlt blob too short');
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(STLT_FONT_SIZE_OFFSET, raw, true);
}
