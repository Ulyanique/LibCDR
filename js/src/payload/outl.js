/**
 * `outl` — document-level **outline style** descriptor (shared resource).
 *
 * ## X5 and later (`CoreVersion >= 1300`)
 *
 * `CDRParser::readOutl` walks forward through tag/length pairs until it reaches
 * the tag `1`, and everything the record has to say lives behind it:
 *
 * ```text
 * 0x00 u32 line_id
 *      repeat: u32 tag, u32 length — skip `length` bytes while tag != 1
 *      (tag 1)  u16 line_type   u16 caps   u16 join
 *               i32 width       // 1/254000 mm
 *               u16 stretch %   [2]
 *               i32 angle       // π/180000000
 *               [46]
 *               colour block    // 12 bytes: model, palette, 4 reserved, value
 *               [16]
 *               u16 dash_count, dash_count × u16
 * ```
 *
 * The width is a little-endian `i32` in raw page units, `1 pt = 254000 / 72`:
 *
 * | raw     | points | sample                 |
 * |---------|--------|------------------------|
 * | 762     | 0.216  | hairline (`re16`, print marks) |
 * | 1764    | 0.5    | `re02_rect`            |
 * | 10000   | 2.83   | `re21_outline_red`     |
 * | 14111   | 4.0    | `re15_outline_thick`   |
 *
 * The record used to be found by scanning for a byte pattern, which works when
 * the pattern happens to be intact and silently reports "no width" when it is
 * not — `leftMark.cdr`'s outline (762 = 0.216 pt) has a zero byte in the middle
 * of the old needle. Walking the tag chain cannot drift: every field lands
 * where the writer put it, and the walk is rejected unless all of them look
 * like a line style.
 *
 * ## Pre-X5 layout (`CDRB`, CoreVersion 1100)
 *
 * Bare-RIFF documents write `outl` in the older positional form
 * (`CDRParser::readOutl`, version < 1300) with no tag chain and no GUID:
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
import { COLOR_BLOCK_SIZE, cmyk, colorModelName, decodeColorBlock, unitsToPt } from './common.js';

/**
 * @typedef {import('./common.js').CmykColor|{space: 'rgb', r: number, g: number, b: number}} Color
 */

/**
 * @typedef {object} OutlPayload
 * @property {number} outlineId
 * @property {number} typeTag
 * @property {Uint8Array|null} guid
 * @property {number|null} widthRaw
 * @property {number|null} widthPt
 * @property {number|null} widthScale
 * @property {Color|null} color
 * @property {number|null} [caps]
 * @property {number|null} [join]
 * @property {number|null} [lineType]
 * @property {number|null} [stretch]
 * @property {number|null} [angle] degrees
 * @property {number[]} [dashArray]
 * @property {string|null} [model] colour model name of `color`
 * @property {'modern'|'legacy'|null} [layout] which record shape was read
 */

/** Longest tag/length chain accepted before the record is treated as legacy. */
const MAX_TAG_STEPS = 64;

/** Offset of the colour block behind the `tag 1` marker in the X5+ layout. */
const MODERN_COLOR_DELTA = 64;

/** Offset of the width field behind the `tag 1` marker. */
const MODERN_WIDTH_DELTA = 6;

/**
 * Walk the X5+ tag chain to the `tag 1` marker.
 *
 * @param {Uint8Array} bytes
 * @returns {number|null} offset of the first field behind the marker
 */
function findModernBody(bytes) {
  let pos = 4;
  for (let step = 0; step < MAX_TAG_STEPS; step += 1) {
    if (pos + 8 > bytes.length) return null;
    const tag = u32(bytes, pos);
    const length = u32(bytes, pos + 4);
    pos += 8;
    if (tag === 1) return pos;
    if (length > bytes.length - pos) return null;
    pos += length;
  }
  return null;
}

/**
 * Read the X5+ outline record, accepting it only when every field lands on a
 * plausible line style.
 *
 * @param {Uint8Array} bytes
 * @returns {Partial<OutlPayload>|null}
 */
function decodeModernOutl(bytes) {
  const body = findModernBody(bytes);
  if (body === null) return null;
  if (body + MODERN_COLOR_DELTA + COLOR_BLOCK_SIZE > bytes.length) return null;
  const lineType = u16(bytes, body);
  const caps = u16(bytes, body + 2);
  const join = u16(bytes, body + 4);
  if (lineType > 0x20 || caps > 4 || join > 4) return null;
  const widthRaw = i32(bytes, body + MODERN_WIDTH_DELTA);
  if (widthRaw < 0 || widthRaw > 5_000_000) return null;
  const stretch = u16(bytes, body + 10);
  if (stretch === 0 || stretch > 1000) return null;
  const angle = i32(bytes, body + 14) / 1_000_000;
  const decoded = decodeColorBlock(bytes, body + MODERN_COLOR_DELTA);
  if (!decoded) return null;
  if (colorModelName(decoded.model).startsWith('model-')) return null;
  let dashCount = 0;
  const dashAt = body + MODERN_COLOR_DELTA + COLOR_BLOCK_SIZE + 16;
  if (dashAt + 2 <= bytes.length) dashCount = u16(bytes, dashAt);
  /** @type {number[]} */
  const dashArray = [];
  for (let i = 0; i < dashCount && dashAt + 4 + i * 2 <= bytes.length; i += 1) {
    dashArray.push(u16(bytes, dashAt + 2 + i * 2));
  }
  return {
    widthRaw,
    widthPt: unitsToPt(widthRaw),
    widthScale: 100,
    color: decoded.color,
    caps,
    join,
    lineType,
    stretch,
    angle,
    dashArray,
    model: colorModelName(decoded.model),
    layout: 'modern',
  };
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
 * a colour model the format knows. A modern record fails at least one of those,
 * which keeps the fallback from stealing them.
 *
 * @param {Uint8Array} bytes
 * @returns {Partial<OutlPayload>|null}
 */
function decodeLegacyOutl(bytes) {
  if (bytes.length < LEGACY_COLOR_OFFSET + COLOR_BLOCK_SIZE) return null;
  const lineType = u16(bytes, 4);
  if (lineType > 0x20) return null;
  const caps = u16(bytes, 6);
  const join = u16(bytes, 8);
  if (caps > 4 || join > 4) return null;
  const widthRaw = i32(bytes, 0x0c);
  if (widthRaw < 0 || widthRaw > 5_000_000) return null;
  if (u32(bytes, LEGACY_COLOR_OFFSET + 4) !== 0) return null;
  const decoded = decodeColorBlock(bytes, LEGACY_COLOR_OFFSET);
  if (!decoded) return null;
  if (colorModelName(decoded.model).startsWith('model-')) return null;
  return {
    widthRaw,
    widthPt: unitsToPt(widthRaw),
    widthScale: 100,
    color: decoded.color,
    caps,
    join,
    lineType,
    stretch: u16(bytes, 0x10),
    angle: i32(bytes, 0x14) / 1_000_000,
    dashArray: [],
    model: colorModelName(decoded.model),
    layout: 'legacy',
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
  const decoded = decodeModernOutl(bytes) ?? decodeLegacyOutl(bytes);
  return {
    outlineId,
    typeTag,
    guid,
    widthRaw: decoded?.widthRaw ?? null,
    widthPt: decoded?.widthPt ?? null,
    widthScale: decoded?.widthScale ?? null,
    color: decoded?.color ?? null,
    caps: decoded?.caps ?? null,
    join: decoded?.join ?? null,
    lineType: decoded?.lineType ?? null,
    stretch: decoded?.stretch ?? null,
    angle: decoded?.angle ?? null,
    dashArray: decoded?.dashArray ?? [],
    model: decoded?.model ?? null,
    layout: decoded?.layout ?? null,
  };
}

/**
 * Byte offset of the width field, for in-place patching.
 *
 * @param {Uint8Array} bytes
 * @returns {number} -1 when the record has no readable width
 */
function widthOffsetOf(bytes) {
  if (decodeModernOutl(bytes)) {
    const body = findModernBody(bytes);
    if (body !== null) return body + MODERN_WIDTH_DELTA;
  }
  if (decodeLegacyOutl(bytes)) return 0x0c;
  return -1;
}

/**
 * Patch the raw outline width in place (same units as `outl`).
 *
 * @param {Uint8Array} bytes
 * @param {number} widthRaw
 */
export function patchOutlWidth(bytes, widthRaw) {
  const at = widthOffsetOf(bytes);
  if (at < 0) throw new BinaryError('no outline width field found in outl payload');
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setInt32(at, widthRaw, true);
}

/**
 * Byte offset of the colour block, for in-place patching.
 *
 * @param {Uint8Array} bytes
 * @returns {number} -1 when the record has no readable colour
 */
function colorOffsetOf(bytes) {
  if (decodeModernOutl(bytes)) {
    const body = findModernBody(bytes);
    if (body !== null) return body + MODERN_COLOR_DELTA;
  }
  if (decodeLegacyOutl(bytes)) return LEGACY_COLOR_OFFSET;
  return -1;
}

/**
 * Patch the stroke colour in place.
 *
 * `channels` are 0..255 and are written back in the scale the record uses —
 * a `CMYK100` record keeps its 0..100 channels.
 *
 * @param {Uint8Array} bytes
 * @param {[number, number, number, number]} channels
 */
export function patchOutlColor(bytes, channels) {
  const at = colorOffsetOf(bytes);
  if (at < 0) throw new BinaryError('no outline color block found in outl payload');
  const decoded = decodeColorBlock(bytes, at);
  const model = decoded ? decoded.model : 3;
  const scale = model === 1 || model === 2 || model === 0x15 ? 100 / 255 : 1;
  const packed =
    Math.round(channels[0] * scale) |
    (Math.round(channels[1] * scale) << 8) |
    (Math.round(channels[2] * scale) << 16) |
    (Math.round(channels[3] * scale) << 24);
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(at + 8, packed >>> 0, true);
}
