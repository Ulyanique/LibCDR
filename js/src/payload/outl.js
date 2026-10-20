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
 * @module payload/outl
 */

import { BinaryError } from '../errors.js';
import { u32 } from '../binary/reader.js';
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
