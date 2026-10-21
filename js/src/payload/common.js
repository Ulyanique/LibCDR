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
 * | cyan | `0,175,239` | `re10_two_shapes.cdr` |
 * | magenta | `236,38,143` | `re04_rect_fill_m100.cdr` |
 * | yellow | `255,242,0` | CorelDRAW's CMYK yellow |
 * | cyan + yellow | `0,168,89` | plate of `samples/test.cdr` |
 * | magenta + yellow | `237,50,55` | plate of `samples/test.cdr` |
 * | black | `55,52,53` | `re05_ellipse.cdr` |
 *
 * Cyan + magenta and cyan + magenta + yellow are not measured directly; they
 * were fitted to the radial plate of `samples/test.cdr` (4 320 sampled pixels),
 * which is why the whole table reproduces that plate to ≈6 levels of 255.
 *
 * The corners stay tied to what a **solid** patch measures, because the same
 * numbers are what {@link import('../model/build.js').rgbToCmyk255} inverts when
 * it picks inks for an SVG colour: a fit that hugs the plate's mid-tones better
 * (least squares over its 11 480 pixels prefers magenta + yellow `225,66,71`)
 * buys 0.3 % of that one plate at the price of turning a designer's pure red
 * into a three-ink mix. The plate's remaining ≈10-level offset is Corel's ICC
 * conversion of the embedded CMYK raster, which the file does not carry.
 *
 * The table is the **U.S. Web Coated (SWOP) v2** press, which is what every
 * document in the corpus without its own profile asks for. Documents that name
 * another profile are served by {@link inkTargetsFor}.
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
  c: Object.freeze([0, 175, 239]),
  m: Object.freeze([236, 38, 143]),
  y: Object.freeze([255, 242, 0]),
  k: Object.freeze([55, 52, 53]),
  /** bare paper */
  white: Object.freeze([255, 255, 255]),
});

/**
 * Ink patches measured for a press other than SWOP v2.
 *
 * Corel writes the active CMYK profile into `metadata.xml`
 * (`inClr:CmykProfileName`) but never embeds the ICC profile itself, so the
 * previews in the corpus are again the only ground truth. `ISO Coated v2 (ECI)`
 * — used by ten samples — prints magenta and black noticeably deeper than SWOP:
 *
 * | patch | ISO Coated v2 (ECI) | SWOP v2 | sample |
 * |-------|---------------------|---------|--------|
 * | cyan | `0,160,227` | `0,175,239` | `re03` / `re10` |
 * | magenta | `229,9,127` | `236,38,143` | `re04` / `re13` |
 * | black | `43,42,41` | `55,52,53` | `re14` / `re05` |
 *
 * Only the inks a document actually uses can be measured, so the remaining
 * vertices of the mix fall back to the SWOP table: they are the two- and
 * three-ink corners, which the ISO samples never paint.
 *
 * @type {Record<string, {c?: readonly number[], m?: readonly number[], y?: readonly number[],
 *   k?: readonly number[], cm?: readonly number[], cy?: readonly number[],
 *   my?: readonly number[], cmy?: readonly number[]}>}
 */
const PROFILE_INK_TARGETS = Object.freeze({
  'iso coated v2': {
    c: Object.freeze([0, 160, 227]),
    m: Object.freeze([229, 9, 127]),
    k: Object.freeze([43, 42, 41]),
  },
});

/** @type {Map<string, typeof INK_TARGETS>} */
const TARGET_CACHE = new Map();

/**
 * Ink targets for the CMYK profile a document names.
 *
 * Matching is by lower-cased prefix, so `ISO Coated v2 (ECI)` and a bare
 * `ISO Coated v2` share one entry. Unknown (or missing) profile names get
 * {@link INK_TARGETS}, the press the corpus calibration was done on.
 *
 * @param {string|null|undefined} profileName value of `inClr:CmykProfileName`
 * @returns {typeof INK_TARGETS}
 */
export function inkTargetsFor(profileName) {
  const key = String(profileName ?? '').trim().toLowerCase();
  if (key === '') return INK_TARGETS;
  // Cache per *matched* profile, so every spelling that selects the same press
  // hands back the very same frozen table.
  let name = key;
  for (const candidate of Object.keys(PROFILE_INK_TARGETS)) {
    if (key.startsWith(candidate)) {
      name = candidate;
      break;
    }
  }
  const cached = TARGET_CACHE.get(name);
  if (cached) return cached;
  const overrides = PROFILE_INK_TARGETS[name];
  const targets = overrides ? Object.freeze({ ...INK_TARGETS, ...overrides }) : INK_TARGETS;
  TARGET_CACHE.set(name, targets);
  return targets;
}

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
export function cmykToRgb(color, targets = INK_TARGETS) {
  const c = inkResponse(color.c / 255);
  const m = inkResponse(color.m / 255);
  const y = inkResponse(color.y / 255);
  const k = inkResponse(color.k / 255);

  /** @type {[readonly number[], number][]} */
  const mix = [
    [targets.white, (1 - c) * (1 - m) * (1 - y)],
    [targets.c, c * (1 - m) * (1 - y)],
    [targets.m, (1 - c) * m * (1 - y)],
    [targets.y, (1 - c) * (1 - m) * y],
    [targets.cm, c * m * (1 - y)],
    [targets.cy, c * (1 - m) * y],
    [targets.my, (1 - c) * m * y],
    [targets.cmy, c * m * y],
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
    const target = (targets.k[channel] ?? 0) / 255;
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
 * @param {typeof INK_TARGETS} [targets] press to render through
 * @returns {string}
 */
export function cmykToCss(color, targets = INK_TARGETS) {
  const { r, g, b } = cmykToRgb(color, targets);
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
