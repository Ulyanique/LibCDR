/**
 * Shared payload helpers: unit systems, colours, confidence, raw previews.
 *
 * @module payload/common
 */

import { decodeLatin1, decodeUtf16le } from '../binary/reader.js';

/**
 * Page units per millimetre. One page unit = 0.1 µm.
 * Verified: `re02` object box 500 000 × 300 000 units = 50 × 30 mm.
 */
export const UNITS_PER_MM = 10_000;

/** Page units per inch (same family as outline width units). */
export const UNITS_PER_INCH = 254_000;

/**
 * Units per typographic point for stroke widths and font sizes.
 * Verified: `1764 → 0.5 pt`, `14111 → 4.0 pt`, `42333 → 12 pt`, `127000 → 36 pt`.
 */
export const UNITS_PER_POINT = 254_000 / 72;

/** Convert page units to millimetres. */
export const unitsToMm = (units) => units / UNITS_PER_MM;

/** Convert millimetres to page units. */
export const mmToUnits = (mm) => mm * UNITS_PER_MM;

/** Convert raw outline/style units to points. */
export const unitsToPt = (units) => units / UNITS_PER_POINT;

/** Convert points to raw outline/style units. */
export const ptToUnits = (pt) => pt * UNITS_PER_POINT;

/**
 * CMYK colour with 0..255 channels (Corel `CMYK100` / `fild` representation).
 *
 * @typedef {object} CmykColor
 * @property {'cmyk'} space
 * @property {number} c
 * @property {number} m
 * @property {number} y
 * @property {number} k
 */

/**
 * @param {number} c
 * @param {number} m
 * @param {number} y
 * @param {number} k
 * @returns {CmykColor}
 */
export function cmyk(c, m, y, k) {
  return { space: 'cmyk', c: clampByte(c), m: clampByte(m), y: clampByte(y), k: clampByte(k) };
}

/**
 * @param {number} value
 * @returns {number}
 */
function clampByte(value) {
  return Math.max(0, Math.min(255, Math.round(value)));
}

/**
 * sRGB a solid 100 % ink patch turns into, measured on Corel's own
 * `previews/page1.png` thumbnails (the corpus carries no ICC profile, so the
 * previews are the only ground truth for the press conversion).
 *
 * | patch | measured preview | sample |
 * |-------|------------------|--------|
 * | cyan | `0,160,227` | `re03_rect_fill_c100.cdr` |
 * | magenta | `236,38,143` | `re04_rect_fill_m100.cdr` |
 * | yellow | `255,242,0` | CorelDRAW's CMYK yellow |
 * | cyan + yellow | `0,168,89` | plate of `samples/test.cdr` |
 * | magenta + yellow | `237,50,55` | plate of `samples/test.cdr` |
 * | black | `55,52,53` | `re05_ellipse.cdr` |
 *
 * Cyan + magenta and cyan + magenta + yellow are not measured directly; they
 * were fitted to the radial plate of `samples/test.cdr` (4 320 sampled pixels),
 * which is why the whole table reproduces that plate to ≈6 levels of 255.
 */
export const INK_TARGETS = Object.freeze({
  /** three inks, every channel darkened — the finest primaries */
  cmy: Object.freeze([26, 26, 38]),
  /** magenta + yellow */
  my: Object.freeze([237, 50, 55]),
  /** cyan + yellow */
  cy: Object.freeze([0, 168, 89]),
  /** cyan + magenta (fitted) */
  cm: Object.freeze([75, 93, 136]),
  /** single inks */
  c: Object.freeze([0, 160, 227]),
  m: Object.freeze([236, 38, 143]),
  y: Object.freeze([255, 242, 0]),
  k: Object.freeze([55, 52, 53]),
  /** bare paper */
  white: Object.freeze([255, 255, 255]),
});

/**
 * Ink coverage → effective absorbance.
 *
 * A press ramp is not linear: the black → white gradient in `samples/test.cdr`
 * measures 233 / 153 / 75 for 20 / 50 / 80 % ink, while the smoothstep curve
 * `t²(3-2t)` gives 233 / 153 / 74. A naive multiplicative model would put the
 * midpoint at 119 instead. The same dot gain applies to the other inks.
 *
 * @param {number} amount 0..1
 * @returns {number}
 */
function inkResponse(amount) {
  const t = Math.max(0, Math.min(1, amount));
  return t * t * (3 - 2 * t);
}

/**
 * CMYK → sRGB through a Neugebauer mix of the eight ink combinations.
 *
 * Trilinear weights over the measured primaries reproduce every measured patch
 * exactly and interpolate between them the way a halftone does, which is what
 * Corel's preview shows: cyan + yellow prints as a green, not as navy. The
 * previous implementation was the textbook `255(1-c)(1-k)` device conversion,
 * which renders cyan as `#00ffff` and loses the whole plate's colour.
 *
 * Black is applied last as a darkening towards {@link INK_TARGETS}.`k`, so a
 * 50 % K ramp lands on the measured mid-grey whatever the other inks are.
 *
 * @param {CmykColor} color
 * @returns {{r: number, g: number, b: number}}
 */
export function cmykToRgb(color) {
  const c = inkResponse(color.c / 255);
  const m = inkResponse(color.m / 255);
  const y = inkResponse(color.y / 255);
  const k = inkResponse(color.k / 255);

  /** @type {[readonly number[], number][]} */
  const mix = [
    [INK_TARGETS.white, (1 - c) * (1 - m) * (1 - y)],
    [INK_TARGETS.c, c * (1 - m) * (1 - y)],
    [INK_TARGETS.m, (1 - c) * m * (1 - y)],
    [INK_TARGETS.y, (1 - c) * (1 - m) * y],
    [INK_TARGETS.cm, c * m * (1 - y)],
    [INK_TARGETS.cy, c * (1 - m) * y],
    [INK_TARGETS.my, (1 - c) * m * y],
    [INK_TARGETS.cmy, c * m * y],
  ];
  /** @type {number[]} */
  const channels = [0, 0, 0];
  for (const [target, weight] of mix) {
    if (weight === 0) continue;
    for (let channel = 0; channel < 3; channel += 1) {
      channels[channel] += (target[channel] ?? 0) * weight;
    }
  }
  // Black ink darkens towards its own measured patch.
  for (let channel = 0; channel < 3; channel += 1) {
    const target = (INK_TARGETS.k[channel] ?? 0) / 255;
    channels[channel] *= 1 + (target - 1) * k;
  }
  return {
    r: clampByte(channels[0]),
    g: clampByte(channels[1]),
    b: clampByte(channels[2]),
  };
}

/**
 * CSS hex string for a colour (`#RRGGBB`).
 * @param {CmykColor} color
 * @returns {string}
 */
export function cmykToCss(color) {
  const { r, g, b } = cmykToRgb(color);
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Scale a `CMYK,USER` channel (0..100) to 0..255; pass through values already
 * stored as 0..255.
 *
 * @param {number} value
 * @returns {number}
 */
export function scaleCmyk100(value) {
  return value > 100 ? value : Math.round((value * 255) / 100);
}

/**
 * Parse a Corel colour string. Observed models (all on the corpus):
 *
 * - `CMYK,USER,…` — channels 0..100
 * - `CMYK100,USER,…` — channels 0..255 (`re03`)
 * - `CMYK255,USER,…` — channels 0..255 (`re05`, `re21`)
 * - `RGB255,USER,…` / `RGB,USER,…`
 *
 * The trailing fields are an opacity percentage and a colour GUID, e.g.
 * `CMYK,USER,0,0,0,100,100,00000000-0000-0000-0000-000000000000`.
 *
 * @param {string} text
 * @returns {CmykColor|{space: 'rgb', r: number, g: number, b: number}|null}
 */
export function parseColorString(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  // `CMYK100,USER` and `CMYK255,USER` both store 0..255 channels.
  const cmyk255 = /CMYK(?:100|255),USER,(\d+),(\d+),(\d+),(\d+)/.exec(trimmed);
  if (cmyk255) {
    return cmyk(+cmyk255[1], +cmyk255[2], +cmyk255[3], +cmyk255[4]);
  }
  const cmyk100 = /CMYK,USER,(\d+),(\d+),(\d+),(\d+)/.exec(trimmed);
  if (cmyk100) {
    return cmyk(
      scaleCmyk100(+cmyk100[1]),
      scaleCmyk100(+cmyk100[2]),
      scaleCmyk100(+cmyk100[3]),
      scaleCmyk100(+cmyk100[4]),
    );
  }
  const rgb = /RGB255,USER,(\d+),(\d+),(\d+)/.exec(trimmed);
  if (rgb) return { space: 'rgb', r: +rgb[1], g: +rgb[2], b: +rgb[3] };
  const rgb100 = /RGB,USER,(\d+(?:\.\d+)?),(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)/.exec(trimmed);
  if (rgb100) {
    return {
      space: 'rgb',
      r: Math.round((+rgb100[1] * 255) / 100),
      g: Math.round((+rgb100[2] * 255) / 100),
      b: Math.round((+rgb100[3] * 255) / 100),
    };
  }
  return null;
}

/**
 * Hex preview of the first `max` bytes and the UTF-16LE strings found in a blob.
 *
 * @param {Uint8Array} bytes
 * @param {number} [max]
 * @returns {string}
 */
export function hexPreview(bytes, max = 32) {
  return Array.from(bytes.subarray(0, max), (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
}

/**
 * Extract printable UTF-16LE runs.
 *
 * @param {Uint8Array} bytes
 * @param {number} [minLength]
 * @returns {string[]}
 */
export function extractUtf16Strings(bytes, minLength = 3) {
  const out = [];
  let start = -1;
  let run = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const code = bytes[i] | (bytes[i + 1] << 8);
    const printable = code >= 0x20 && code !== 0x7f && !(code >= 0xd800 && code <= 0xdfff);
    if (printable) {
      if (start < 0) start = i;
      run += String.fromCharCode(code);
    } else {
      if (start >= 0 && run.length >= minLength) out.push(run);
      start = -1;
      run = '';
    }
  }
  if (start >= 0 && run.length >= minLength) out.push(run);
  return out;
}

/**
 * Extract printable UTF-16LE runs at **both** byte parities.
 *
 * Corel stores some strings (layer names, for instance) at odd offsets inside
 * their payload, so a naive even-stride scan misses them.
 *
 * @param {Uint8Array} bytes
 * @param {number} [minLength]
 * @returns {{offset: number, text: string}[]}
 */
export function extractUtf16StringsAnyParity(bytes, minLength = 2) {
  /** @type {{offset: number, text: string}[]} */
  const out = [];
  for (const parity of [0, 1]) {
    let start = -1;
    let run = '';
    for (let i = parity; i + 1 < bytes.length; i += 2) {
      const code = bytes[i] | (bytes[i + 1] << 8);
      const printable = code >= 0x20 && code !== 0x7f && !(code >= 0xd800 && code <= 0xdfff);
      if (printable) {
        if (start < 0) start = i;
        run += String.fromCharCode(code);
      } else {
        if (start >= 0 && run.length >= minLength) out.push({ offset: start, text: run });
        start = -1;
        run = '';
      }
    }
    if (start >= 0 && run.length >= minLength) out.push({ offset: start, text: run });
  }
  return out.sort((a, b) => a.offset - b.offset);
}

/**
 * Extract printable ASCII runs (used for `loda` inline JSON / colour strings).
 *
 * @param {Uint8Array} bytes
 * @param {number} [minLength]
 * @returns {{offset: number, text: string}[]}
 */
export function extractAsciiRuns(bytes, minLength = 4) {
  const out = [];
  let start = -1;
  for (let i = 0; i < bytes.length; i += 1) {
    const printable = bytes[i] >= 0x20 && bytes[i] <= 0x7e;
    if (printable) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      if (i - start >= minLength) {
        out.push({ offset: start, text: decodeLatin1(bytes.subarray(start, i)) });
      }
      start = -1;
    }
  }
  if (start >= 0 && bytes.length - start >= minLength) {
    out.push({ offset: start, text: decodeLatin1(bytes.subarray(start)) });
  }
  return out;
}

/**
 * Decode a zero-terminated UTF-16LE string inside a fixed-size slot.
 *
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} slotLength
 * @returns {string|null}
 */
export function readUtf16Slot(bytes, offset, slotLength) {
  if (offset >= bytes.length) return null;
  const end = Math.min(bytes.length, offset + slotLength);
  const text = decodeUtf16le(bytes.subarray(offset, end), true).trim();
  return text.length ? text : null;
}
