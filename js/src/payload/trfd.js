/**
 * `trfd` — object transform descriptor.
 *
 * ```text
 * 0x00  u32     size (96 on the corpus)
 * 0x28  f64 × 6 xx, xy, tx, yx, yy, ty
 * ```
 *
 * The six doubles form the affine matrix Corel stores in page units:
 *
 * ```text
 * x' = xx·x + xy·y + tx
 * y' = yx·x + yy·y + ty
 * ```
 *
 * ## Pre-X5 layout (`CDRB`, CoreVersion 1100)
 *
 * Bare-RIFF documents wrap the matrix in the argument table
 * (`CDRParser::readTrfd`):
 *
 * ```text
 * 0x00 u32 size   0x04 u32 num_args   0x08 u32 args_offset
 * 0x10 u32[num_args] arg_offsets      (the word at 0x0C is 0xFFFF filler)
 * arg: u16 type, 6 filler bytes, then 6 × f64 xx, xy, tx, yx, yy, ty
 * ```
 *
 * Verified on `targetMark.cdr`: the identity argument starts at 0x18 (`08 00`),
 * the matrix at 0x20 reads `1, 0, 0, 0, 1, 0`; a line object carries
 * `0.35307, 0, -25000, 0, 1, 75000` — a 0.353 scale on `xx`, i.e. the local
 * horizontal axis mapped onto the page's vertical one.
 *
 * X3 (`CDRD`, CoreVersion 1300) prefixes each record with
 * `[u32 version][u32 size]` before the same `0x08` type word, and writes
 * the transform as a **chain**: a polygon in `29 - 06- 2022.cdr` carries
 * a placement record and a flip record that only compose into the matrix
 * its box confirms. Records apply in table order.
 *
 * Evidence (Verified on the differential corpus):
 * - `re02 → re11` (move +10 mm): only `tx` changes, by `+100 000` units.
 * - `re12` (rotate 45°): `atan2(yx, xx) ≈ 45°`, scales match the unrotated case.
 * - `re23` (scale 200 %): `xx = yy = 2`.
 *
 * @module payload/trfd
 */

import { BinaryError } from '../errors.js';
import { f64 } from '../binary/reader.js';
import { UNITS_PER_MM } from './common.js';

/** Offset of the 6 × f64 matrix inside a `trfd` blob. */
export const TRFD_MATRIX_OFFSET = 0x28;

/**
 * @typedef {object} AffineMatrix
 * @property {number} xx
 * @property {number} xy
 * @property {number} tx
 * @property {number} yx
 * @property {number} yy
 * @property {number} ty
 */

/** Identity matrix. */
export const IDENTITY_MATRIX = Object.freeze({ xx: 1, xy: 0, tx: 0, yx: 0, yy: 1, ty: 0 });

/**
 * Matrix from the pre-X5 argument table.
 *
 * @param {Uint8Array} bytes
 * @returns {AffineMatrix|null}
 */
function decodeLegacyTrfd(bytes) {
  if (bytes.length < 16) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numArgs = view.getUint32(4, true);
  const argsAt = view.getUint32(8, true);
  if (numArgs === 0 || numArgs > 64) return null;
  if (argsAt < 12 || argsAt + 4 * numArgs > bytes.length) return null;
  /** @type {AffineMatrix|null} */
  let composed = null;
  for (let i = 0; i < numArgs; i += 1) {
    const at = view.getUint32(argsAt + i * 4, true);
    if (at + 2 > bytes.length) continue;
    // Two arg framings carry a matrix: the bare one (`u16` type 0x08,
    // 6 reserved bytes, matrix) and the X3 one, whose record starts
    // with `[u32 version][u32 size]` before the same type word.
    let start = -1;
    if (view.getUint16(at, true) === 0x08) start = at + 8;
    else if (
      at + 16 <= bytes.length &&
      view.getUint32(at, true) >= 600 &&
      view.getUint32(at, true) <= 3000 &&
      view.getUint16(at + 8, true) === 0x08
    ) {
      start = at + 16;
    }
    if (start < 0 || start + 48 > bytes.length) continue;
    /** @type {AffineMatrix} */
    const matrix = {
      xx: f64(bytes, start),
      xy: f64(bytes, start + 8),
      tx: f64(bytes, start + 16),
      yx: f64(bytes, start + 24),
      yy: f64(bytes, start + 32),
      ty: f64(bytes, start + 40),
    };
    if (!Object.values(matrix).every((v) => Number.isFinite(v))) continue;
    if (Math.abs(matrix.xx) > 1e9 || Math.abs(matrix.yy) > 1e9) continue;
    if (Math.abs(matrix.tx) > 1e12 || Math.abs(matrix.ty) > 1e12) continue;
    // Several transform records form a chain (an X3 polygon carries a
    // placement record and a flip record); they apply in table order.
    composed = composed ? multiplyMatrices(matrix, composed) : matrix;
  }
  return composed;
}

/**
 * Decode a `trfd` blob.
 *
 * @param {Uint8Array} bytes
 * @returns {{declaredSize: number|null, matrix: AffineMatrix|null}}
 */
export function decodeTrfd(bytes) {
  if (bytes.length < 16) throw new BinaryError(`trfd payload too small: ${bytes.length} bytes`);
  const declaredSize = bytes.length >= 4 ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true) : null;
  const legacy = decodeLegacyTrfd(bytes);
  if (legacy) return { declaredSize, matrix: legacy };
  if (bytes.length < TRFD_MATRIX_OFFSET + 48) {
    return { declaredSize, matrix: null };
  }
  const matrix = {
    xx: f64(bytes, TRFD_MATRIX_OFFSET),
    xy: f64(bytes, TRFD_MATRIX_OFFSET + 8),
    tx: f64(bytes, TRFD_MATRIX_OFFSET + 16),
    yx: f64(bytes, TRFD_MATRIX_OFFSET + 24),
    yy: f64(bytes, TRFD_MATRIX_OFFSET + 32),
    ty: f64(bytes, TRFD_MATRIX_OFFSET + 40),
  };
  if (!Object.values(matrix).every((v) => Number.isFinite(v))) {
    return { declaredSize, matrix: null };
  }
  return { declaredSize, matrix };
}

/**
 * Derived transform properties (rotation / scale in Corel's convention).
 *
 * `rotationDeg` / `scaleX` / `scaleY` follow the Rust `AffineMatrix` helpers and
 * are only meaningful for matrices without shear (uniform or axis-aligned
 * scale). Corel re-expresses geometry when it rotates a shape, so a rotated
 * object may legitimately carry a non-unit, sheared matrix (e.g. `re12`:
 * 45° rotation combined with scale `0.567 × 0.358`). Use
 * {@link matrixDecomposition} when you need shear-aware values.
 *
 * @param {AffineMatrix} matrix
 * @returns {{rotationDeg: number, scaleX: number, scaleY: number, txMm: number, tyMm: number, tx: number, ty: number}}
 */
export function transformProperties(matrix) {
  const rotationDeg = (Math.atan2(matrix.yx, matrix.xx) * 180) / Math.PI;
  const scaleX = Math.hypot(matrix.xx, matrix.yx);
  const scaleY = Math.hypot(matrix.xy, matrix.yy);
  return {
    rotationDeg,
    scaleX,
    scaleY,
    txMm: matrix.tx / UNITS_PER_MM,
    tyMm: matrix.ty / UNITS_PER_MM,
    tx: matrix.tx,
    ty: matrix.ty,
  };
}

/**
 * Shear-aware decomposition (QR style) of the linear part.
 *
 * @param {AffineMatrix} matrix
 * @returns {{rotationDeg: number, scaleX: number, scaleY: number, shear: number, determinant: number}}
 */
export function matrixDecomposition(matrix) {
  const scaleX = Math.hypot(matrix.xx, matrix.yx);
  const rotationDeg = (Math.atan2(matrix.yx, matrix.xx) * 180) / Math.PI;
  const cos = Math.cos((rotationDeg * Math.PI) / 180);
  const sin = Math.sin((rotationDeg * Math.PI) / 180);
  const shear = cos * matrix.xy + sin * matrix.yy;
  const scaleY = -sin * matrix.xy + cos * matrix.yy;
  return {
    rotationDeg,
    scaleX,
    scaleY,
    shear,
    determinant: matrix.xx * matrix.yy - matrix.xy * matrix.yx,
  };
}

/**
 * Patch the matrix into an existing `trfd` blob in place (header/tail preserved).
 *
 * @param {Uint8Array} bytes
 * @param {Partial<AffineMatrix>} patch
 */
export function patchTrfdMatrix(bytes, patch) {
  if (bytes.length < TRFD_MATRIX_OFFSET + 48) {
    throw new BinaryError('trfd blob too short to contain a matrix');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const order = ['xx', 'xy', 'tx', 'yx', 'yy', 'ty'];
  order.forEach((key, index) => {
    if (patch[key] === undefined) return;
    view.setFloat64(TRFD_MATRIX_OFFSET + index * 8, patch[key], true);
  });
}

/**
 * Build a `trfd` blob from a matrix, reusing `template` bytes when available.
 *
 * @param {AffineMatrix} matrix
 * @param {Uint8Array} [template]
 * @returns {Uint8Array}
 */
export function encodeTrfd(matrix, template) {
  const size = Math.max(96, template?.length ?? 0);
  const out = new Uint8Array(size);
  if (template) out.set(template.subarray(0, Math.min(template.length, size)));
  new DataView(out.buffer).setUint32(0, size, true);
  patchTrfdMatrix(out, matrix);
  return out;
}

/**
 * Translate an object by millimetres (matrix `tx`/`ty`).
 *
 * @param {Uint8Array} bytes
 * @param {number} dxMm
 * @param {number} dyMm
 * @returns {{tx: number, ty: number}}
 */
export function patchTrfdTranslateMm(bytes, dxMm, dyMm) {
  const { matrix } = decodeTrfd(bytes);
  if (!matrix) throw new BinaryError('trfd has no matrix to translate');
  const next = { tx: matrix.tx + dxMm * UNITS_PER_MM, ty: matrix.ty + dyMm * UNITS_PER_MM };
  patchTrfdMatrix(bytes, next);
  return next;
}

/**
 * Multiply two affine matrices (`inner` applied first).
 *
 * @param {AffineMatrix} outer
 * @param {AffineMatrix} inner
 * @returns {AffineMatrix}
 */
export function multiplyMatrices(outer, inner) {
  return {
    xx: outer.xx * inner.xx + outer.xy * inner.yx,
    xy: outer.xx * inner.xy + outer.xy * inner.yy,
    tx: outer.xx * inner.tx + outer.xy * inner.ty + outer.tx,
    yx: outer.yx * inner.xx + outer.yy * inner.yx,
    yy: outer.yx * inner.xy + outer.yy * inner.yy,
    ty: outer.yx * inner.tx + outer.yy * inner.ty + outer.ty,
  };
}

/**
 * Rotate a matrix by degrees around a point (page units).
 *
 * @param {AffineMatrix} matrix
 * @param {number} degrees
 * @param {{x: number, y: number}} [center]
 * @returns {AffineMatrix}
 */
export function rotateMatrix(matrix, degrees, center = { x: 0, y: 0 }) {
  const radians = (degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const rotation = {
    xx: cos,
    xy: -sin,
    tx: center.x - cos * center.x + sin * center.y,
    yx: sin,
    yy: cos,
    ty: center.y - sin * center.x - cos * center.y,
  };
  return multiplyMatrices(rotation, matrix);
}

/**
 * Scale a matrix about a point.
 *
 * @param {AffineMatrix} matrix
 * @param {number} sx
 * @param {number} sy
 * @param {{x: number, y: number}} [center]
 * @returns {AffineMatrix}
 */
export function scaleMatrix(matrix, sx, sy, center = { x: 0, y: 0 }) {
  const scaling = {
    xx: sx,
    xy: 0,
    tx: center.x * (1 - sx),
    yx: 0,
    yy: sy,
    ty: center.y * (1 - sy),
  };
  return multiplyMatrices(scaling, matrix);
}
