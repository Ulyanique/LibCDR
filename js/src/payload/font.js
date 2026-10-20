/**
 * `font` — font table record inside `data1.dat`.
 *
 * ```text
 * 0x00  u32    font_id / flags
 * 0x04  u32    name slot size in bytes (usually 64)
 * 0x08  [10]   style bytes
 * 0x12  UTF-16LE family name (slot bytes)
 *       [6]    unknown gap
 *       UTF-16LE script / charset (`Western`, `Japanese`, …)
 *       u32 × 3 unknown triad
 *       UTF-16LE PostScript / full name (`ArialMT`, `MS-Gothic`, …)
 * ```
 *
 * Confidence: **Likely** (multi-sample, structural). The record is preserved
 * verbatim, so untypified fields are never lost.
 *
 * @module payload/font
 */

import { BinaryError } from '../errors.js';
import { u32 } from '../binary/reader.js';
import { readUtf16Slot } from './common.js';

/**
 * @typedef {object} FontPayload
 * @property {number} fontId
 * @property {number} nameSlotBytes
 * @property {number[]} styleBytes
 * @property {string|null} family
 * @property {string|null} script
 * @property {string|null} postscriptName
 * @property {[number, number, number]} unknownTriad
 */

/**
 * @param {Uint8Array} bytes
 * @returns {FontPayload}
 */
export function decodeFont(bytes) {
  if (bytes.length < 32) throw new BinaryError(`font payload too small: ${bytes.length} bytes`);
  const fontId = u32(bytes, 0);
  const nameSlotBytes = u32(bytes, 4);
  if (nameSlotBytes === 0 || nameSlotBytes > 512 || nameSlotBytes % 2 !== 0) {
    throw new BinaryError(`implausible font name slot size ${nameSlotBytes}`);
  }
  if (bytes.length < 18 + nameSlotBytes) {
    throw new BinaryError('font payload truncated before name slot');
  }
  const slot = nameSlotBytes;
  const styleBytes = Array.from(bytes.subarray(8, 18));
  const family = readUtf16Slot(bytes, 18, slot);

  const gap = 6;
  const scriptOffset = 18 + slot + gap;
  const script = bytes.length >= scriptOffset + slot ? readUtf16Slot(bytes, scriptOffset, slot) : null;

  const triadOffset = scriptOffset + slot;
  const unknownTriad = /** @type {[number, number, number]} */ ([0, 0, 0]);
  if (bytes.length >= triadOffset + 12) {
    unknownTriad[0] = u32(bytes, triadOffset);
    unknownTriad[1] = u32(bytes, triadOffset + 4);
    unknownTriad[2] = u32(bytes, triadOffset + 8);
  }

  const psOffset = triadOffset + 12;
  const postscriptName = psOffset < bytes.length ? readUtf16Slot(bytes, psOffset, bytes.length - psOffset) : null;

  return { fontId, nameSlotBytes, styleBytes, family, script, postscriptName, unknownTriad };
}
