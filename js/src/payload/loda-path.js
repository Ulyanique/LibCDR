/**
 * Building `loda` path payloads from a Corel-authored template.
 *
 * Unlike rectangles and ellipses, a path carries a **variable-length** geometry
 * section, so the payload cannot be patched in place: its size, the directory
 * that follows the header and every offset after the geometry change. This
 * module rebuilds the payload around a fresh geometry section.
 *
 * ## Verified layout
 *
 * ```text
 * u32 total_size
 * u32 section_count              N
 * u32 directory_offset           20
 * u32 first_section_offset
 * u32 type_code                  3 = path
 * u32 directory[N + 1]           section starts + total_size
 * <unlisted block>               style ids; copied verbatim
 * section 0 .. section N-1
 * ```
 *
 * The geometry section is `u32 count` + `count × (i32 x, i32 y)` + `count × u8
 * flag`; point coordinates are page units (1/10 000 mm) and are absolute, the
 * object matrix is identity. Everything else in the payload (style ids, the
 * inline appearance JSON, the trailing directory) is copied byte for byte.
 *
 * Point flags, as observed in the corpus:
 *
 * | flag   | meaning                                              |
 * |--------|------------------------------------------------------|
 * | `0x04` | start of an open contour                             |
 * | `0x0C` | start of a closed contour (`0x04 | 0x08`)            |
 * | `0x44` | straight segment endpoint (`0x40 | 0x04`)            |
 * | `0x48` | closing point, duplicate of the first (`0x40 | 0x08`)|
 * | `0xC0` | cubic control point                                  |
 * | `0x94` | cubic segment endpoint                               |
 * | `0x84` | cubic end point of an open path                      |
 *
 * @module payload/loda-path
 */

import { EditError } from '../errors.js';
import { u32 } from '../binary/reader.js';
import { decodeLoda } from './loda.js';
import { applyAppearance } from './loda-write.js';

/** Start of an open contour. */
export const PATH_FLAG_MOVE = 0x04;
/** Start of a closed contour. */
export const PATH_FLAG_MOVE_CLOSED = 0x0c;
/** Straight segment endpoint. */
export const PATH_FLAG_LINE = 0x44;
/** Closing point (a copy of the first point). */
export const PATH_FLAG_CLOSE = 0x48;
/** Cubic control point. */
export const PATH_FLAG_CONTROL = 0xc0;
/** Cubic segment endpoint. */
export const PATH_FLAG_CURVE = 0x94;
/** Cubic endpoint that ends an open path. */
export const PATH_FLAG_CURVE_END = 0x84;

/**
 * @typedef {object} PathPoint
 * @property {number} x page units (1/10 000 mm)
 * @property {number} y page units
 * @property {number} flag
 */

/**
 * Split a path `loda` payload into its directory, unlisted block and sections.
 *
 * @param {Uint8Array} bytes
 * @returns {{sectionCount: number, typeCode: number, leading: Uint8Array, sections: Uint8Array[]}}
 */
export function splitLoda(bytes) {
  if (bytes.length < 24) throw new EditError(`path loda is too small (${bytes.length} bytes)`);
  const total = u32(bytes, 0);
  const sectionCount = u32(bytes, 4);
  const dirOffset = u32(bytes, 8);
  const firstSection = u32(bytes, 12);
  if (total !== bytes.length) {
    throw new EditError(`path loda declares ${total} bytes but holds ${bytes.length}`);
  }
  if (sectionCount < 1 || sectionCount > 16 || dirOffset + 4 * (sectionCount + 1) > firstSection) {
    throw new EditError('path loda has an implausible directory');
  }
  const typeCode = u32(bytes, 16);
  /** @type {number[]} */
  const offsets = [];
  for (let i = 0; i <= sectionCount; i += 1) offsets.push(u32(bytes, dirOffset + i * 4));
  if (offsets[sectionCount] !== total) {
    throw new EditError('path loda directory does not end at the payload size');
  }
  for (let i = 1; i <= sectionCount; i += 1) {
    if (offsets[i] < offsets[i - 1]) throw new EditError('path loda directory is not ordered');
  }
  if (offsets[0] < firstSection) throw new EditError('path loda first section overlaps the directory');

  const leading = bytes.slice(firstSection, offsets[0]);
  /** @type {Uint8Array[]} */
  const sections = [];
  for (let i = 0; i < sectionCount; i += 1) {
    sections.push(bytes.slice(offsets[i], offsets[i + 1]));
  }
  return { sectionCount, typeCode, leading, sections };
}

/**
 * Assemble a `loda` payload from its parts, recomputing the header and every
 * directory offset.
 *
 * @param {{sectionCount: number, typeCode: number, leading: Uint8Array, sections: Uint8Array[]}} parts
 * @returns {Uint8Array}
 */
export function joinLoda(parts) {
  const { sectionCount, typeCode, leading, sections } = parts;
  if (sections.length !== sectionCount) {
    throw new EditError(`expected ${sectionCount} sections, got ${sections.length}`);
  }
  const firstSection = 16 + 4 + 4 * (sectionCount + 1);
  /** @type {number[]} */
  const offsets = [];
  let cursor = firstSection + leading.length;
  for (const section of sections) {
    offsets.push(cursor);
    cursor += section.length;
  }
  const total = cursor;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total, true);
  view.setUint32(4, sectionCount, true);
  view.setUint32(8, 20, true);
  view.setUint32(12, firstSection, true);
  view.setUint32(16, typeCode, true);
  offsets.forEach((offset, index) => view.setUint32(20 + index * 4, offset, true));
  view.setUint32(20 + sectionCount * 4, total, true);
  out.set(leading, firstSection);
  let at = firstSection + leading.length;
  for (const section of sections) {
    out.set(section, at);
    at += section.length;
  }
  return out;
}

/**
 * Index of the geometry section: `u32 count` + points + flags, directly after
 * the `09 00 00 00` section tag.
 *
 * @param {Uint8Array[]} sections
 * @returns {number} -1 when not found
 */
function geometryIndex(sections) {
  for (const [index, section] of sections.entries()) {
    if (section.length < 13) continue;
    const previous = sections[index - 1];
    if (!previous || previous.length !== 4 || u32(previous, 0) !== 9) continue;
    const count = u32(section, 0);
    if (count < 1 || count > 100_000) continue;
    if (section.length !== 4 + count * 8 + count) continue;
    return index;
  }
  return -1;
}

/**
 * Index of the inline-JSON section: `u32 1`, `u32 length`, JSON text.
 *
 * @param {Uint8Array[]} sections
 * @returns {number} -1 when not found
 */
function jsonIndex(sections) {
  for (const [index, section] of sections.entries()) {
    if (section.length < 10) continue;
    if (u32(section, 0) !== 1) continue;
    const length = u32(section, 4);
    if (length === 0 || section.length !== 8 + length) continue;
    if (section[8] !== 0x7b) continue;
    return index;
  }
  return -1;
}

/**
 * Encode point flags for a polyline.
 *
 * The caller may pass explicit flags (used for curves); otherwise straight
 * segments are assumed and the contour markers are added here.
 *
 * @param {{x: number, y: number, flag?: number}[]} points
 * @param {boolean} closed
 * @returns {PathPoint[]}
 */
export function polylinePoints(points, closed) {
  if (points.length < 2) throw new EditError('a path needs at least two points');
  /** @type {PathPoint[]} */
  const out = points.map((point) => ({
    x: Math.round(point.x),
    y: Math.round(point.y),
    flag: point.flag ?? PATH_FLAG_LINE,
  }));
  out[0].flag = closed ? PATH_FLAG_MOVE_CLOSED : PATH_FLAG_MOVE;
  if (closed) {
    const first = out[0];
    const last = out[out.length - 1];
    if (last.x !== first.x || last.y !== first.y) {
      out.push({ x: first.x, y: first.y, flag: PATH_FLAG_CLOSE });
    } else {
      last.flag = PATH_FLAG_CLOSE;
    }
  }
  return out;
}

/**
 * Build a path `loda` from a template payload.
 *
 * @param {Uint8Array} templateLoda a Corel-authored path payload
 * @param {object} options
 * @param {{x: number, y: number, flag?: number}[]} [options.points] page units
 * @param {{points: {x: number, y: number, flag?: number}[], closed?: boolean}[]} [options.contours]
 *   several subpaths of one object; a reversed subpath is a hole
 * @param {boolean} [options.closed]
 * @param {{fill?: [number, number, number, number]|import('./loda-write.js').FountainPaint|null, outline?: {color?: [number, number, number, number]|null, widthRaw?: number|null, caps?: number|null, join?: number|null, miterLimit?: number|null}}} [options.appearance]
 * @returns {Uint8Array}
 */
export function buildPathLoda(templateLoda, options) {
  const parts = splitLoda(templateLoda);
  const geom = geometryIndex(parts.sections);
  if (geom < 0) throw new EditError('template loda has no path geometry section');

  const templateGeometry = parts.sections[geom];
  const templateCount = u32(templateGeometry, 0);

  // Subpaths of one object: the contour flags separate them, and a reversed
  // subpath inside another one is exactly what makes a hole.
  const contours = options.contours?.length
    ? options.contours
    : [{ points: options.points ?? [], closed: Boolean(options.closed) }];
  /** @type {PathPoint[]} */
  const points = contours.flatMap((contour) =>
    polylinePoints(contour.points ?? [], Boolean(contour.closed)),
  );
  if (points.length < 2) throw new EditError('a path needs at least two points');
  const body = new Uint8Array(4 + points.length * 8 + points.length);
  const view = new DataView(body.buffer);
  view.setUint32(0, points.length, true);
  points.forEach((point, index) => {
    view.setInt32(4 + index * 8, point.x, true);
    view.setInt32(8 + index * 8, point.y, true);
    body[4 + points.length * 8 + index] = point.flag & 0xff;
  });
  /** @type {Uint8Array[]} */
  const sections = parts.sections.map((section, index) =>
    index === geom ? body : Uint8Array.from(section),
  );

  const json = jsonIndex(sections);
  if (json >= 0 && options.appearance) {
    const section = sections[json];
    const length = u32(section, 4);
    const text = new TextDecoder('latin1').decode(section.subarray(8, 8 + length));
    const patched = applyAppearance(text, options.appearance);
    if (patched !== text) {
      const bytes = Uint8Array.from(patched, (character) => character.charCodeAt(0) & 0xff);
      const next = new Uint8Array(8 + bytes.length);
      const nextView = new DataView(next.buffer);
      nextView.setUint32(0, 1, true);
      nextView.setUint32(4, bytes.length, true);
      next.set(bytes, 8);
      sections[json] = next;
    }
  }

  const out = joinLoda({ ...parts, sections });

  // Self-check: the payload must decode as a path with exactly these points.
  const decoded = decodeLoda(out);
  if (decoded.objectKind !== 'path' || decoded.geometry?.kind !== 'path') {
    throw new EditError(`rebuilt path payload decodes as ${decoded.objectKind}`);
  }
  const decodedPoints = decoded.geometry.points ?? [];
  if (decodedPoints.length !== points.length) {
    throw new EditError(
      `rebuilt path has ${decodedPoints.length} points, expected ${points.length}` +
        (templateCount ? ` (template had ${templateCount})` : ''),
    );
  }
  return out;
}
