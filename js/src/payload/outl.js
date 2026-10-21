/**
 * `outl` — document-level **outline style** descriptor (shared resource).
 *
 * Width is a little-endian `u32` in raw page units, `1 pt = 254000 / 72`:
 *
 * | raw     | points | sample                 |
 * |---------|--------|------------------------|
 * | 1764    | 0.5    | `re02_rect`            |
 * | 762     | 0.216  | hairline (`re16`)      |
 * | 10000   | 2.83   | `re21_outline_red`     |
 * | 14111   | 4.0    | `re15_outline_thick`   |
 *
 * Width record: after `01 00 00 00 82 00 00 00`, `u32`, `u16`, then the width
 * `u32` and a scale `u32` (100 on the corpus).
 *
 * Stroke colour: after the `01 0C 00 00 … 00 05` colour header, four CMYK bytes
 * (`re21` red = `00 FF FF 00`).
 *
 * ## Pre-X5 layout (`CDRB`, CoreVersion 1100)
 *
 * Bare-RIFF documents write `outl` in the older positional form
 * (`CDRParser::readOutl`, version < 1300) with no needle and no GUID:
 *
 * ```text
 * 0x00 u32 line_id      0x04 u16 line_type  0x06 u16 caps   0x08 u16 join
 * 0x0C i32 width (1/254000 mm)   0x10 u16 stretch (×1/100)
 * 0x14 i32 angle (π/180000000)   0x4C colour: u16 model, u16 palette, u32 0, u32 value
 * ```
 *
 * Verified on `targetMark.cdr`: id 2, width 762 (= 0.216 pt hairline),
 * colour `03 00 05 00 … FF FF 00 00` = CMYK 255/255/0/0, the blue target mark.
 *
 * @module payload/outl
 */

import { BinaryError } from '../errors.js';
import { i32, u16, u32 } from '../binary/reader.js';
import { cmyk, unitsToPt } from './common.js';

/**
 * @typedef {object} OutlPayload
 * @property {number} outlineId
 * @property {number} typeTag
 * @property {Uint8Array|null} guid
 * @property {number|null} widthRaw
 * @property {number|null} widthPt
 * @property {number|null} widthScale
 * @property {import('./common.js').CmykColor|null} color
 */

const WIDTH_NEEDLE = [0x01, 0x00, 0x00, 0x00, 0x82, 0x00, 0x00, 0x00];

/**
 * @param {Uint8Array} bytes
 * @returns {{widthRaw: number, widthScale: number, offset: number}|null}
 */
function findWidth(bytes) {
  for (let i = 0; i + WIDTH_NEEDLE.length + 14 <= bytes.length; i += 1) {
    let match = true;
    for (let j = 0; j < WIDTH_NEEDLE.length; j += 1) {
      if (bytes[i + j] !== WIDTH_NEEDLE[j]) {
        match = false;
        break;
      }
    }
    if (!match) continue;
    const widthAt = i + 8 + 4 + 2;
    if (widthAt + 8 > bytes.length) continue;
    const widthRaw = u32(bytes, widthAt);
    const widthScale = u32(bytes, widthAt + 4);
    if (widthScale === 100 && widthRaw >= 100 && widthRaw < 500_000) {
      return { widthRaw, widthScale, offset: widthAt };
    }
  }
  return null;
}

/**
 * @param {Uint8Array} bytes
 * @returns {{color: import('./common.js').CmykColor, offset: number}|null}
 */
function findStrokeColor(bytes) {
  for (let i = 0; i + 4 + 2 + 2 + 5 + 4 <= bytes.length; i += 1) {
    if (bytes[i] === 0x01 && bytes[i + 1] === 0x0c && bytes[i + 2] === 0x00 && bytes[i + 3] === 0x00) {
      if (bytes[i + 6] === 0x00 && bytes[i + 7] === 0x05) {
        const colorAt = i + 4 + 2 + 2 + 5;
        const channels = [
          bytes[colorAt],
          bytes[colorAt + 1],
          bytes[colorAt + 2],
          bytes[colorAt + 3],
        ];
        if (channels.every((c) => c === 0) || channels.includes(255)) {
          return { color: cmyk(channels[0], channels[1], channels[2], channels[3]), offset: colorAt };
        }
      }
    }
  }
  return null;
}

/**
 * Offset of the colour block in the pre-X5 positional layout.
 */
const LEGACY_COLOR_OFFSET = 0x4c;

/**
 * Decode the positional (CoreVersion < 1300) outline record.
 *
 * Accepted only when every field lands where `CDRParser::readOutl` says it
 * should: a small line type, a plausible width, a zero-filled reserved word and
 * a colour whose channels are 0 or 255. A modern record fails at least one of
 * those, which keeps the fallback from stealing them.
 *
 * @param {Uint8Array} bytes
 * @returns {{widthRaw: number, widthScale: number, color: object}|null}
 */
function decodeLegacyOutl(bytes) {
  if (bytes.length < LEGACY_COLOR_OFFSET + 12) return null;
  if (u16(bytes, 4) > 0x20) return null;
  if (u16(bytes, 6) > 4 || u16(bytes, 8) > 4) return null;
  const widthRaw = i32(bytes, 0x0c);
  if (widthRaw < 0 || widthRaw > 5_000_000) return null;
  if (u32(bytes, LEGACY_COLOR_OFFSET + 4) !== 0) return null;
  const model = u16(bytes, LEGACY_COLOR_OFFSET);
  if (model > 0x19) return null;
  const at = LEGACY_COLOR_OFFSET + 8;
  const channels = [bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]];
  if (!channels.every((c) => c === 0 || c === 255)) return null;
  return {
    widthRaw,
    widthScale: 100,
    color: model === 0 ? null : cmyk(.../** @type {[number,number,number,number]} */ (channels)),
  };
}

/**
 * Decode an `outl` payload.
 *
 * @param {Uint8Array} bytes
 * @returns {OutlPayload}
 */
export function decodeOutl(bytes) {
  if (bytes.length < 12) throw new BinaryError(`outl payload too small: ${bytes.length} bytes`);
  const outlineId = u32(bytes, 0);
  const typeTag = u32(bytes, 4);
  const guidSize = u32(bytes, 8);
  const guid = guidSize === 16 && bytes.length >= 28 ? bytes.slice(12, 28) : null;
  const width = findWidth(bytes);
  const stroke = findStrokeColor(bytes);
  if (!width && !stroke) {
    const legacy = decodeLegacyOutl(bytes);
    if (legacy) {
      return {
        outlineId,
        typeTag,
        guid,
        widthRaw: legacy.widthRaw,
        widthPt: unitsToPt(legacy.widthRaw),
        widthScale: legacy.widthScale,
        color: legacy.color,
      };
    }
  }
  return {
    outlineId,
    typeTag,
    guid,
    widthRaw: width?.widthRaw ?? null,
    widthPt: width ? unitsToPt(width.widthRaw) : null,
    widthScale: width?.widthScale ?? null,
    color: stroke?.color ?? null,
  };
}

/**
 * Patch the raw outline width in place (same units as `outl`).
 *
 * @param {Uint8Array} bytes
 * @param {number} widthRaw
 */
export function patchOutlWidth(bytes, widthRaw) {
  const width = findWidth(bytes);
  if (!width) throw new BinaryError('no outline width field found in outl payload');
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(width.offset, widthRaw, true);
}

/**
 * Patch the stroke CMYK bytes in place.
 *
 * @param {Uint8Array} bytes
 * @param {[number, number, number, number]} channels
 */
export function patchOutlColor(bytes, channels) {
  const stroke = findStrokeColor(bytes);
  if (!stroke) throw new BinaryError('no outline color block found in outl payload');
  bytes.set(channels, stroke.offset);
}
