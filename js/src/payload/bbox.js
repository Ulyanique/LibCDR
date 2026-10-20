/**
 * Bounding-box payloads: `bbox` (4 × i32) and `obbx` (two boxes).
 *
 * Units are page units (0.1 µm, 10 000 per mm). Verified on `re02`:
 * object box 500 000 × 300 000 = 50 × 30 mm.
 *
 * @module payload/bbox
 */

import { BinaryError } from '../errors.js';
import { i32 } from '../binary/reader.js';
import { UNITS_PER_MM } from './common.js';

/**
 * @typedef {object} BboxQuad
 * @property {number} x1
 * @property {number} y1
 * @property {number} x2
 * @property {number} y2
 */

/**
 * Read four `i32` coordinates from 16 bytes.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @returns {BboxQuad}
 */
export function readQuad(bytes, offset = 0) {
  if (offset + 16 > bytes.length) {
    throw new BinaryError(`bbox requires 16 bytes, got ${bytes.length - offset}`);
  }
  return {
    x1: i32(bytes, offset),
    y1: i32(bytes, offset + 4),
    x2: i32(bytes, offset + 8),
    y2: i32(bytes, offset + 12),
  };
}

/**
 * Reject GUID / ASCII blobs mistaken for coordinates.
 * @param {BboxQuad} quad
 * @param {Uint8Array} bytes
 */
function looksLikeCoordinates(quad, bytes) {
  const MAX_ABS = 50_000_000;
  const values = [quad.x1, quad.y1, quad.x2, quad.y2];
  if (values.some((v) => Math.abs(v) > MAX_ABS)) return false;
  let printable = 0;
  for (const b of bytes) if (b >= 0x20 && b <= 0x7e) printable += 1;
  return printable < 12;
}

/**
 * Decode a `bbox` payload.
 *
 * @param {Uint8Array} bytes
 * @returns {{quad: BboxQuad, widthUnits: number, heightUnits: number, x: number, y: number, width: number, height: number}}
 *   `x`/`y`/`width`/`height` are millimetres.
 */
export function decodeBbox(bytes) {
  const quad = readQuad(bytes);
  if (!looksLikeCoordinates(quad, bytes.subarray(0, 16))) {
    throw new BinaryError('bbox bytes do not look like a coordinate i32 quadruple');
  }
  const widthUnits = Math.abs(quad.x2 - quad.x1);
  const heightUnits = Math.abs(quad.y2 - quad.y1);
  return {
    quad,
    widthUnits,
    heightUnits,
    x: Math.min(quad.x1, quad.x2) / UNITS_PER_MM,
    y: Math.min(quad.y1, quad.y2) / UNITS_PER_MM,
    width: widthUnits / UNITS_PER_MM,
    height: heightUnits / UNITS_PER_MM,
  };
}

/**
 * Encode a `bbox` payload.
 *
 * @param {BboxQuad} quad
 * @returns {Uint8Array}
 */
export function encodeBbox(quad) {
  const out = new Uint8Array(16);
  const view = new DataView(out.buffer);
  view.setInt32(0, quad.x1, true);
  view.setInt32(4, quad.y1, true);
  view.setInt32(8, quad.x2, true);
  view.setInt32(12, quad.y2, true);
  return out;
}

/**
 * Translate all four corners of a `bbox` blob **in place**.
 *
 * @param {Uint8Array} bytes mutable 16-byte slice
 * @param {number} dxUnits
 * @param {number} dyUnits
 */
export function patchBboxTranslate(bytes, dxUnits, dyUnits) {
  const quad = readQuad(bytes);
  const next = {
    x1: quad.x1 + dxUnits,
    y1: quad.y1 + dyUnits,
    x2: quad.x2 + dxUnits,
    y2: quad.y2 + dyUnits,
  };
  bytes.set(encodeBbox(next), 0);
}

/**
 * `obbx` — two consecutive boxes: the tight object box (equal to `bbox`) and a
 * second, slightly inset / control-point box. 32 bytes.
 *
 * @param {Uint8Array} bytes
 * @returns {{tight: BboxQuad, loose: BboxQuad, tightMm: object, looseMm: object}}
 */
export function decodeObbx(bytes) {
  if (bytes.length < 32) {
    throw new BinaryError(`obbx requires 32 bytes, got ${bytes.length}`);
  }
  const tight = readQuad(bytes, 0);
  const loose = readQuad(bytes, 16);
  const toMm = (quad) => ({
    x: Math.min(quad.x1, quad.x2) / UNITS_PER_MM,
    y: Math.min(quad.y1, quad.y2) / UNITS_PER_MM,
    width: Math.abs(quad.x2 - quad.x1) / UNITS_PER_MM,
    height: Math.abs(quad.y2 - quad.y1) / UNITS_PER_MM,
  });
  return { tight, loose, tightMm: toMm(tight), looseMm: toMm(loose) };
}
