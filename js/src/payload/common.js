/**
 * Shared payload helpers: unit systems, colours, confidence, raw previews.
 *
 * @module payload/common
 */

import { decodeLatin1, decodeUtf16le, u16, u32 } from '../binary/reader.js';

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
 * @property {SpotColorInfo} [spot] original spot identity, with an approximate alternate colour
 */

/**
 * @typedef {object} SpotColorInfo
 * @property {string} palette
 * @property {number} index
 * @property {number} tint percentage as stored; source alternate channels remain unchanged
 * @property {string} paletteId
 * @property {string} name
 */

/**
 * Approximate a tinted spot by scaling its stored CMYK process alternate.
 * This is a preview approximation, not a spot-ink or paper simulation. Never
 * mutate the source colour, and do not guess RGB alternates or invalid tints.
 * @param {CmykColor} color
 * @returns {CmykColor}
 */
export function approximateSpotCmyk(color) {
  const tint = color.spot?.tint;
  if (!Number.isFinite(tint) || tint < 0 || tint >= 100) return color;
  const amount = tint / 100;
  return { ...color, c: color.c * amount, m: color.m * amount,
    y: color.y * amount, k: color.k * amount };
}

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
 * Colour models Corel writes as the `u16` in front of a binary colour block.
 *
 * The numbers are shared by every binary context (`fild`, `outl`, filled
 * `loda` sections, palette entries) and are the ones `CDRCollector.cpp` in
 * libcdr switches on — that file is the reference for both the byte order
 * inside `m_colorValue` and for what each model means:
 *
 * | model  | meaning            | stored value                            |
 * |--------|--------------------|-----------------------------------------|
 * | `0x00` | Pantone (CDR 1)    | index into a fixed table                |
 * | `0x01` | CMYK 100           | `c, m, y, k` as **0..100**              |
 * | `0x02` | CMYK 100           | same (the common one in `fild`)         |
 * | `0x03` | CMYK 255           | `c, m, y, k` as 0..255                  |
 * | `0x04` | CMY                | `c, m, y` (no black)                    |
 * | `0x05` | RGB                | `b, g, r` — **reversed**, and RGBA-free |
 * | `0x06` | HSB                | `h(lo), h(hi), s, b`                    |
 * | `0x07` | HLS                | `h(lo), h(hi), l, s`                    |
 * | `0x08` | black & white      | 0 = white, anything else = black        |
 * | `0x09` | greyscale          | one channel, also used as r = g = b     |
 * | `0x0b` | YIQ 255            | `y, i, q`                               |
 * | `0x0c` | CIELab             | `L*100/255`, `a`, `b` (signed bytes)    |
 * | `0x11` | CMYK 255           | same as `0x03`                          |
 * | `0x12` | CIELab             | `a`/`b` stored biased by `0x80`         |
 * | `0x14` | registration       | one grey channel, 0..100                |
 * | `0x15` | CMYK 100           | same as `0x01`                          |
 * | `0x19` | spot / palette     | `index | tint << 16`                    |
 *
 * Treating every model as CMYK is what made the colour bars render wrong:
 * `0x05` paints `102, 0, 154` as the **RGB** `#9a0066`, not as 40 % cyan +
 * 60 % yellow, and the 0..100 models are twice as dark as they should be.
 */
export const COLOR_MODEL = Object.freeze({
  PANTONE: 0x00,
  CMYK100: 0x01,
  CMYK100_X2: 0x02,
  CMYK255: 0x03,
  CMY: 0x04,
  RGB: 0x05,
  HSB: 0x06,
  HLS: 0x07,
  BW: 0x08,
  GRAY: 0x09,
  YIQ255: 0x0b,
  LAB: 0x0c,
  CMYK255_X11: 0x11,
  LAB_X12: 0x12,
  REGISTRATION: 0x14,
  CMYK100_X15: 0x15,
  SPOT: 0x19,
});

/**
 * Size of a binary colour block: `u16 model`, `u16 palette`, 4 reserved
 * bytes, `u32 value`.
 */
export const COLOR_BLOCK_SIZE = 12;

/**
 * @typedef {object} DecodedColor
 * @property {number} model raw colour model
 * @property {number} palette raw palette id
 * @property {number} value raw `u32`
 * @property {CmykColor|{space: 'rgb', r: number, g: number, b: number}|null} color
 *   resolved colour, or `null` when the model needs data the file does not
 *   carry in the block itself (spot colours, CDR 1 Pantone)
 * @property {{index: number, tint: number}|null} spot palette entry for `0x19`
 */

/**
 * Decode one binary colour block.
 *
 * @param {Uint8Array} bytes
 * @param {number} at offset of the `u16` model
 * @returns {DecodedColor|null} `null` when the block does not fit
 */
export function decodeColorBlock(bytes, at) {
  if (at < 0 || at + COLOR_BLOCK_SIZE > bytes.length) return null;
  const model = u16(bytes, at);
  const palette = u16(bytes, at + 2);
  const value = u32(bytes, at + 8);
  const col0 = value & 0xff;
  const col1 = (value >>> 8) & 0xff;
  const col2 = (value >>> 16) & 0xff;
  const col3 = (value >>> 24) & 0xff;
  /** @type {DecodedColor['color']} */
  let color = null;
  /** @type {DecodedColor['spot']} */
  let spot = null;
  switch (model) {
    case COLOR_MODEL.CMYK100:
    case COLOR_MODEL.CMYK100_X2:
    case COLOR_MODEL.CMYK100_X15:
      color = cmyk((col0 * 255) / 100, (col1 * 255) / 100, (col2 * 255) / 100, (col3 * 255) / 100);
      break;
    case COLOR_MODEL.CMYK255:
    case COLOR_MODEL.CMYK255_X11:
      color = cmyk(col0, col1, col2, col3);
      break;
    case COLOR_MODEL.CMY:
      color = cmyk(col0, col1, col2, 0);
      break;
    case COLOR_MODEL.RGB:
      // Corel stores blue first.
      color = { space: 'rgb', r: col2, g: col1, b: col0 };
      break;
    case COLOR_MODEL.HSB: {
      const hue = (col0 | (col1 << 8)) % 360;
      color = hsvToRgb(hue, col2 / 255, col3 / 255);
      break;
    }
    case COLOR_MODEL.HLS: {
      const hue = (col0 | (col1 << 8)) % 360;
      color = hslToRgb(hue, col3 / 255, col2 / 255);
      break;
    }
    case COLOR_MODEL.BW:
      color = { space: 'rgb', r: col0 ? 0 : 255, g: col0 ? 0 : 255, b: col0 ? 0 : 255 };
      break;
    case COLOR_MODEL.GRAY:
      color = { space: 'rgb', r: col0, g: col0, b: col0 };
      break;
    case COLOR_MODEL.LAB:
      color = labToRgb((col0 * 100) / 255, (col1 << 24) >> 24, (col2 << 24) >> 24);
      break;
    case COLOR_MODEL.LAB_X12:
      color = labToRgb((col0 * 100) / 255, ((col1 - 0x80) << 24) >> 24, ((col2 - 0x80) << 24) >> 24);
      break;
    case COLOR_MODEL.REGISTRATION: {
      // The registration colour: one grey channel in percent. It is what the
      // printer's marks are drawn in, so it must not fall through to "no fill".
      const grey = Math.round((col0 * 255) / 100);
      color = { space: 'rgb', r: grey, g: grey, b: grey };
      break;
    }
    case COLOR_MODEL.SPOT:
      // `index | tint << 16`; the document palette holds the actual ink.
      spot = { index: value & 0xffff, tint: (value >>> 16) & 0xffff };
      break;
    default:
      break;
  }
  return { model, palette, value, color, spot };
}

/**
 * HSV → sRGB. `hue` in degrees, `s`/`v` in 0..1.
 *
 * @param {number} hue
 * @param {number} s
 * @param {number} v
 * @returns {{space: 'rgb', r: number, g: number, b: number}}
 */
function hsvToRgb(hue, s, v) {
  const channel = (n) => {
    const k = (n + hue / 60) % 6;
    return Math.round(255 * v * (1 - s * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return { space: 'rgb', r: channel(5), g: channel(3), b: channel(1) };
}

/**
 * HSL → sRGB. `hue` in degrees, `s`/`l` in 0..1.
 *
 * @param {number} hue
 * @param {number} s
 * @param {number} l
 * @returns {{space: 'rgb', r: number, g: number, b: number}}
 */
function hslToRgb(hue, s, l) {
  const channel = (n) => {
    const k = (n + hue / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return { space: 'rgb', r: channel(0), g: channel(8), b: channel(4) };
}

/**
 * CIE L\*a\*b\* (D50, the reference Corel and littleCMS use) → sRGB.
 *
 * @param {number} L 0..100
 * @param {number} a
 * @param {number} b
 * @returns {{space: 'rgb', r: number, g: number, b: number}}
 */
function labToRgb(L, a, b) {
  // Lab → XYZ (D50), then Bradford-adapt to D65 before the sRGB matrix.
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const finv = (t) => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);
  const X = 0.96422 * finv(fx);
  const Y = 1.0 * finv(fy);
  const Z = 0.82521 * finv(fz);
  const xd = 0.9555766 * X + -0.0230393 * Y + 0.0631636 * Z;
  const yd = -0.0282895 * X + 1.0099416 * Y + 0.0210077 * Z;
  const zd = 0.0122982 * X + -0.020483 * Y + 1.3299098 * Z;
  const linear = [
    3.2404542 * xd + -1.5371385 * yd + -0.4985314 * zd,
    -0.969266 * xd + 1.8760108 * yd + 0.041556 * zd,
    0.0556434 * xd + -0.2040259 * yd + 1.0572252 * zd,
  ];
  const gamma = linear.map((channel) => {
    const v = Math.max(0, Math.min(1, channel));
    return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
  });
  return { space: 'rgb', r: gamma[0], g: gamma[1], b: gamma[2] };
}

/** Name of a colour model, for diagnostics. */
export function colorModelName(model) {
  switch (model) {
    case COLOR_MODEL.PANTONE:
      return 'pantone';
    case COLOR_MODEL.CMYK100:
    case COLOR_MODEL.CMYK100_X2:
    case COLOR_MODEL.CMYK100_X15:
      return 'cmyk100';
    case COLOR_MODEL.CMYK255:
    case COLOR_MODEL.CMYK255_X11:
      return 'cmyk255';
    case COLOR_MODEL.CMY:
      return 'cmy';
    case COLOR_MODEL.RGB:
      return 'rgb';
    case COLOR_MODEL.HSB:
      return 'hsb';
    case COLOR_MODEL.HLS:
      return 'hls';
    case COLOR_MODEL.BW:
      return 'bw';
    case COLOR_MODEL.GRAY:
      return 'gray';
    case COLOR_MODEL.YIQ255:
      return 'yiq';
    case COLOR_MODEL.LAB:
    case COLOR_MODEL.LAB_X12:
      return 'lab';
    case COLOR_MODEL.REGISTRATION:
      return 'registration';
    case COLOR_MODEL.SPOT:
      return 'spot';
    default:
      return `model-${model}`;
  }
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
 * @returns {CmykColor|{space: 'rgb', r: number, g: number, b: number, spot?: SpotColorInfo}|null}
 */
export function parseColorString(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  // The first embedded process colour is an alternate, not the identity of
  // the spot ink. Keep both without changing the stored alternate channels;
  // renderers may apply a separately identified preview approximation.
  // Do not search for a random nested process colour if the spot header is
  // malformed: it could give an unrelated or misleading colour.
  if (/^SPOT,/i.test(trimmed)) {
    const match = /^SPOT,([^,]+),(\d+),(\d+),([^,]+),~,([^,]+),(\d+),(.+)$/i.exec(trimmed);
    if (!match || Number(match[3]) > 100) return null;
    const count = Number(match[6]);
    if (count < 1 || count > 16) return null;
    // Only the stated alternate records count; trailing palette metadata is
    // not another colour. Prefer the first alternate we can actually decode.
    const alternatives = match[7].split(',~,').slice(0, count);
    for (const value of alternatives) {
      if (!/^(?:CMYK(?:100|255)?|RGB(?:255)?),USER,/i.test(value)) continue;
      const alternate = parseColorString(value);
      if (alternate) return { ...alternate, spot: { palette: match[1], index: Number(match[2]), tint: Number(match[3]), paletteId: match[4], name: match[5] } };
    }
    return null;
  }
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
