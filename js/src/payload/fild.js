/**
 * `fild` — document-level **fill style** descriptor (shared resource).
 *
 * Layout (Verified on `re03` / `re04` / `re22` by differential analysis):
 *
 * ```text
 * u32   fill_id
 * u32   type_tag        // 0x0960 on the corpus
 * u32   guid_size       // 0x10
 * [16]  guid
 * u32   marker          // 0x0514
 * …
 * 01 0C 00 00 | 00 11 00 05 00 00 00 00 00 | C M Y K | 07 10
 * ```
 *
 * `fild` records under `/doc/filt/filc/` are **style resources**, not the
 * appearance of an individual object. Per-object fills live inline in the
 * object's `loda` (see {@link import('./loda.js')}).
 *
 * Pre-X5 (`CDRB`) files use the compact positional record instead: `u32 id`,
 * `u16 fill_type`, `u16 0`, then — for a solid fill — the colour block
 * `u16 model, u16 palette, u32 0, u32 value`. An 8-byte record is simply
 * `id + type 0` (no fill), which `targetMark.cdr` writes for all four marks.
 *
 * @module payload/fild
 */

import { BinaryError } from '../errors.js';
import { u16, u32 } from '../binary/reader.js';
import { cmyk } from './common.js';

/**
 * @typedef {object} FildPayload
 * @property {number} fillId
 * @property {number} typeTag
 * @property {Uint8Array|null} guid
 * @property {import('./common.js').CmykColor|null} color `null` = no fill
 * @property {boolean} isEmpty short record (`<= 48` bytes) = explicit none
 */

/**
 * Locate the solid CMYK block.
 *
 * @param {Uint8Array} bytes
 * @returns {number} offset of the four channel bytes, or -1
 */
function findSolidCmykOffset(bytes) {
  const NEEDLE = [0x01, 0x0c, 0x00, 0x00];
  for (let i = 0; i + NEEDLE.length + 9 + 4 <= bytes.length; i += 1) {
    if (
      bytes[i] === NEEDLE[0] &&
      bytes[i + 1] === NEEDLE[1] &&
      bytes[i + 2] === NEEDLE[2] &&
      bytes[i + 3] === NEEDLE[3]
    ) {
      const colorAt = i + 4 + 9; // skip 00 11 00 05 00 00 00 00 00
      if (colorAt + 6 <= bytes.length && bytes[colorAt + 4] === 0x07 && bytes[colorAt + 5] === 0x10) {
        return colorAt;
      }
    }
  }
  return -1;
}

/**
 * Positional solid fill of the pre-X5 layout.
 *
 * @param {Uint8Array} bytes
 * @returns {{fillType: number, color: import('./common.js').CmykColor}|null}
 */
function decodeLegacySolid(bytes) {
  if (bytes.length < 20) return null;
  const fillType = u16(bytes, 4);
  if (fillType !== 1) return null;
  if (u16(bytes, 6) !== 0) return null;
  if (u32(bytes, 12) !== 0) return null;
  const at = 16;
  const channels = [bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]];
  if (!channels.every((c) => c === 0 || c === 255)) return null;
  return {
    fillType,
    color: cmyk(.../** @type {[number,number,number,number]} */ (channels)),
  };
}

/**
 * Decode a `fild` payload.
 *
 * @param {Uint8Array} bytes
 * @returns {FildPayload}
 */
export function decodeFild(bytes) {
  if (bytes.length < 8) throw new BinaryError(`fild payload too small: ${bytes.length} bytes`);
  const fillId = u32(bytes, 0);
  if (bytes.length < 12) {
    // `id + u16 type + u16 pad`: an explicit "no fill" style.
    return { fillId, typeTag: 0, guid: null, color: null, isEmpty: true };
  }
  const typeTag = u32(bytes, 4);
  const guidSize = u32(bytes, 8);
  const guid = guidSize === 16 && bytes.length >= 28 ? bytes.slice(12, 28) : null;

  const legacy = decodeLegacySolid(bytes);
  if (legacy) return { fillId, typeTag: legacy.fillType, guid: null, color: legacy.color, isEmpty: false };
  if (bytes.length <= 48) {
    return { fillId, typeTag, guid, color: null, isEmpty: true };
  }
  const at = findSolidCmykOffset(bytes);
  return {
    fillId,
    typeTag,
    guid,
    color: at >= 0 ? cmyk(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]) : null,
    isEmpty: false,
  };
}

/**
 * Patch the solid CMYK channel bytes of a `fild` blob in place.
 *
 * Only the four channel bytes change; GUID, header and tail are preserved, so
 * the record round-trips byte-identically apart from the colour.
 *
 * @param {Uint8Array} bytes
 * @param {[number, number, number, number]} channels
 */
export function patchFildCmyk(bytes, channels) {
  const at = findSolidCmykOffset(bytes);
  if (at < 0) throw new BinaryError('no solid CMYK block found in fild payload');
  bytes.set(channels, at);
}
