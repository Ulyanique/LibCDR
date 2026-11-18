/**
 * Minimal ICC profile reader: CMYK → sRGB through a profile's `A2B0` table.
 *
 * X7 documents embed their press profile (`color/profiles/cmyk/*.icc`,
 * usually Coated FOGRA39) and CorelDRAW renders previews through it, so the
 * same ink numbers land on different pixels than any fixed ink simulation.
 * This reads just enough of ICC v2/v4 to evaluate the perceptual table:
 * `mft2`/`mft1` LUTs (input curves, CLUT, output curves) with the PCS in
 * Lab or XYZ, Bradford-adapted D50 → D65 into sRGB.
 *
 * Verified against `tests3.cdr`'s embedded FOGRA39 profile: full cyan +
 * yellow evaluates to sRGB (0, 150, 65); Corel's stored thumbnail shows
 * (0, 152, 71) for the same patch.
 *
 * @module color/icc
 */

/** @param {Uint8Array} bytes @param {number} at */
function u32be(bytes, at) {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}
/** @param {Uint8Array} bytes @param {number} at */
function u16be(bytes, at) {
  return (bytes[at] << 8) | bytes[at + 1];
}
/** @param {Uint8Array} bytes @param {number} at @param {number} length */
function fourcc(bytes, at, length = 4) {
  let out = '';
  for (let i = 0; i < length && at + i < bytes.length; i += 1) out += String.fromCharCode(bytes[at + i]);
  return out;
}

/**
 * Interpolate a tone curve stored as normalized samples.
 *
 * @param {Float64Array} curve samples in 0..1
 * @param {number} x 0..1
 */
function applyCurve(curve, x) {
  if (curve.length === 0) return x;
  if (curve.length === 1) return curve[0];
  const t = Math.max(0, Math.min(1, x)) * (curve.length - 1);
  const i = Math.min(curve.length - 2, Math.floor(t));
  const f = t - i;
  return curve[i] * (1 - f) + curve[i + 1] * f;
}

/**
 * Parse a LUT tag (`mft1`/`mft2`) into normalized tables.
 *
 * @param {Uint8Array} bytes whole profile
 * @param {number} at tag offset
 * @returns {{inputChannels: number, outputChannels: number, grid: number,
 *   inputCurves: Float64Array[], outputCurves: Float64Array[], clut: Float64Array}|null}
 */
function parseLut(bytes, at) {
  const type = fourcc(bytes, at);
  if (type !== 'mft1' && type !== 'mft2') return null;
  const inputChannels = bytes[at + 8];
  const outputChannels = bytes[at + 9];
  const grid = bytes[at + 10];
  if (!inputChannels || !outputChannels || grid < 2 || grid > 64) return null;
  const wide = type === 'mft2';
  const inputCount = wide ? u16be(bytes, at + 48) : 256;
  const outputCount = wide ? u16be(bytes, at + 50) : 256;
  if (!inputCount || !outputCount) return null;
  let pos = at + 52;
  if (!wide) pos = at + 48;
  const readTable = (/** @type {number} */ count) => {
    const table = new Float64Array(count);
    for (let i = 0; i < count; i += 1) {
      table[i] = wide ? u16be(bytes, pos) / 65535 : bytes[pos] / 255;
      pos += wide ? 2 : 1;
    }
    return table;
  };
  /** @type {Float64Array[]} */
  const inputCurves = [];
  for (let c = 0; c < inputChannels; c += 1) inputCurves.push(readTable(inputCount));
  const clutPoints = grid ** inputChannels;
  const clut = new Float64Array(clutPoints * outputChannels);
  for (let i = 0; i < clut.length; i += 1) {
    clut[i] = wide ? u16be(bytes, pos) / 65535 : bytes[pos] / 255;
    pos += wide ? 2 : 1;
  }
  if (pos > bytes.length) return null;
  /** @type {Float64Array[]} */
  const outputCurves = [];
  for (let c = 0; c < outputChannels; c += 1) outputCurves.push(readTable(outputCount));
  if (pos > bytes.length) return null;
  return { inputChannels, outputChannels, grid, inputCurves, outputCurves, clut };
}

/**
 * Evaluate the CLUT by multilinear interpolation (first channel slowest,
 * which is the ICC storage order).
 *
 * @param {NonNullable<ReturnType<typeof parseLut>>} lut
 * @param {number[]} input normalized input channels
 * @returns {number[]} PCS values, still curve-encoded 0..1
 */
function evaluateClut(lut, input) {
  const { grid, inputChannels, outputChannels, clut } = lut;
  /** @type {number[]} */
  const base = [];
  /** @type {number[]} */
  const frac = [];
  for (let d = 0; d < inputChannels; d += 1) {
    const scaled = Math.max(0, Math.min(1, input[d])) * (grid - 1);
    const i = Math.min(grid - 2, Math.floor(scaled));
    base.push(i);
    frac.push(scaled - i);
  }
  const out = new Array(outputChannels).fill(0);
  const corners = 1 << inputChannels;
  for (let corner = 0; corner < corners; corner += 1) {
    let weight = 1;
    let linear = 0;
    for (let d = 0; d < inputChannels; d += 1) {
      const bit = (corner >> d) & 1;
      weight *= bit ? frac[d] : 1 - frac[d];
      linear = linear * grid + (base[d] + bit);
    }
    if (weight === 0) continue;
    for (let o = 0; o < outputChannels; o += 1) out[o] += weight * clut[linear * outputChannels + o];
  }
  return out;
}

/** D50 white (ICC PCS illuminant). */
const D50 = [0.9642, 1.0, 0.8249];

/** @param {number} t */
function labInverse(t) {
  const cube = t ** 3;
  return cube > 0.008856 ? cube : (116 * t - 16) / 903.3;
}

/**
 * PCS (Lab or XYZ, D50) → sRGB bytes, Bradford-adapted to D65.
 *
 * @param {number[]} pcs decoded PCS triple (Lab: L 0..100, a/b −128..127;
 *   XYZ: Y of the white = 1)
 * @param {'Lab '|'XYZ '} pcsType
 * @returns {{r: number, g: number, b: number}}
 */
function pcsToSrgb(pcs, pcsType) {
  let [x, y, z] = pcs;
  if (pcsType === 'Lab ') {
    const fy = (x + 16) / 116;
    x = D50[0] * labInverse(fy + y / 500);
    y = D50[1] * labInverse(fy);
    z = D50[2] * labInverse(fy - z / 200);
  }
  // Bradford D50 → D65.
  const xd = 0.9555766 * x - 0.0230393 * y + 0.0631636 * z;
  const yd = -0.0282895 * x + 1.0099416 * y + 0.0210077 * z;
  const zd = 0.0122982 * x - 0.020483 * y + 1.3299098 * z;
  const linear = [
    3.2406 * xd - 1.5372 * yd - 0.4986 * zd,
    -0.9689 * xd + 1.8758 * yd + 0.0415 * zd,
    0.0557 * xd - 0.204 * yd + 1.057 * zd,
  ];
  const [r, g, b] = linear.map((v) => {
    const clamped = Math.max(0, Math.min(1, v));
    const gamma = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
    return Math.round(255 * gamma);
  });
  return { r, g, b };
}

/**
 * Build a CMYK → sRGB transform from an ICC profile's bytes.
 *
 * @param {Uint8Array} bytes the `.icc` profile
 * @returns {((color: {c: number, m: number, y: number, k: number}) => {r: number, g: number, b: number})|null}
 *   null when the profile is not a CMYK profile with a readable `A2B0`
 */
export function iccCmykTransform(bytes) {
  if (!bytes || bytes.length < 132) return null;
  if (fourcc(bytes, 16) !== 'CMYK') return null;
  const pcsType = fourcc(bytes, 20);
  if (pcsType !== 'Lab ' && pcsType !== 'XYZ ') return null;
  const tagCount = u32be(bytes, 128);
  let lut = null;
  for (let i = 0; i < tagCount; i += 1) {
    const at = 132 + i * 12;
    if (fourcc(bytes, at) !== 'A2B0') continue;
    lut = parseLut(bytes, u32be(bytes, at + 4));
    break;
  }
  if (!lut || lut.inputChannels !== 4 || lut.outputChannels !== 3) return null;
  const parsed = lut;
  return (color) => {
    const input = [color.c / 255, color.m / 255, color.y / 255, color.k / 255].map((v, i) =>
      applyCurve(parsed.inputCurves[i], v),
    );
    const encoded = evaluateClut(parsed, input).map((v, i) => applyCurve(parsed.outputCurves[i], v));
    const pcs =
      pcsType === 'Lab '
        ? [encoded[0] * 100, encoded[1] * 255 - 128, encoded[2] * 255 - 128]
        : // PCS XYZ in a LUT is stored as u1.15: 0..1 of the table is 0..~2.
          [encoded[0] * 2, encoded[1] * 2, encoded[2] * 2];
    return pcsToSrgb(pcs, pcsType);
  };
}
