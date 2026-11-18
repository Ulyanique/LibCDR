/**
 * `loda` — object / layer data blob.
 *
 * This is the richest chunk in the format: it carries the object's geometry, its
 * inline fill / outline description (ASCII JSON), font references and a
 * variable-length table of sections.
 *
 * ## Header (Likely)
 *
 * ```text
 * 0x00  u32 total_size      // equals payload length on the corpus
 * 0x04  u32 section_count   // 8..9 on the corpus (see open questions)
 * 0x08  u32[] offset table  // ascending section offsets
 * 0x10  u32 type_code       // 1 = rect primitive, 2 = ellipse, 3 = path, 4 = text
 * ```
 *
 * > The offset table does not always contain exactly `section_count` entries on
 * > real files (observed 11-12 entries for `section_count == 9`). Treat
 * > `section_count` as a hint and `offsets` as raw observations, not as a
 * > validated TOC. This is recorded as an open question in
 * > `docs/CDR-FORMAT-SPEC.md`.
 *
 * ## Geometry section (Hypothesis, calibration-validated)
 *
 * Located by the **last** `09 00 00 00` tag (the first often aliases the TOC);
 * grouped objects may instead use `0A` / `0B` tags in the trailing half.
 *
 * - **path** (`type_code == 3`): `u32 count`, `count × (i32 x, i32 y)`,
 *   `count` flag bytes. Flag high bits (`flag & 0xC0`) follow Camelot:
 *   `0x00` move, `0x40` line, `0x80` curve knot, `0xC0` control point.
 *   Bit `0x08` marks a closed contour.
 * - **ellipse** (`type_code == 2`): radii and micro-degree start/end angles.
 * - **rect** (`type_code == 1`): two `f64` extents, a scale pair, then
 *   `0x0202` corner records with an `f64` radius (`re18` → 0.1).
 *
 * ## Inline appearance (Likely)
 *
 * ```json
 * {"fill":{"primaryColor":"CMYK,USER,0,0,0,100,100,<guid>"},
 *  "outline":{"color":"CMYK255,USER,0,255,255,0,…","width":"1764"}}
 * ```
 *
 * `CMYK,USER` channels are 0..100, `CMYK255,USER` are 0..255.
 * `"width":"0"` means **no stroke**.
 *
 * @module payload/loda
 */

import { BinaryError, EditError } from '../errors.js';
import { f64, i32, u16, u32, lastIndexOfBytes, indexOfBytes } from '../binary/reader.js';
import {
  UNITS_PER_MM,
  cmyk,
  extractAsciiRuns,
  extractUtf16Strings,
  hexPreview,
  parseColorString,
  unitsToPt,
} from './common.js';

/**
 * Raw `loda` chunk type codes (`CDRParser::readLoda` reads the fifth word).
 *
 * Only the kinds the library decodes are listed: a bitmap object carries code
 * 5, whose pixels come from `Bitmaps.dat` rather than from the blob, a polygon
 * 20 (`0x14`), whose vertices are expanded from one side by
 * {@link parsePolygon}, and a guideline 22 (`0x16`). Everything else arrives as
 * `unknown` geometry.
 *
 * A guide is a *drawing object* on Corel's part, not page furniture: `tests2.cdr`
 * (X7) keeps forty vertical hairlines — one per page spread of four, at
 * x = -105, -8, 91 and 191 mm, 45.72 mm tall, stroked `rgb(0,0,255)` — on a
 * layer literally called `Guides`, each with the usual `outl` style reference
 * and no geometry section. They are non-printing, so they are reported and not
 * drawn.
 */
export const LODA_TYPE = Object.freeze({
  RECTANGLE: 1,
  ELLIPSE: 2,
  PATH: 3,
  TEXT: 4,
  BITMAP: 5,
  PARAGRAPH: 6,
  POLYGON: 20,
  GUIDE: 22,
  PATH_ALT: 37,
  SPLINE: 38,
});

/** Object kinds inferred from `loda` type code. */
export const LODA_KIND = Object.freeze({
  RECTANGLE: 'rectangle',
  ELLIPSE: 'ellipse',
  PATH: 'path',
  TEXT: 'text',
  POLYGON: 'polygon',
  GUIDE: 'guide',
  UNKNOWN: 'unknown',
});

/**
 * Map a raw type code to an object kind.
 * @param {number} code
 * @returns {string}
 */
export function kindFromCode(code) {
  switch (code) {
    case 1:
      return LODA_KIND.RECTANGLE;
    case 2:
      return LODA_KIND.ELLIPSE;
    case 3:
    // 37 is a path and 38 is a spline. All are path-like kinds, but type 38
    // can take its geometry from ppdt rather than the type 3 node list. The
    // kind alone does not guarantee that geometry was successfully decoded.
    case 37:
    case 38:
      return LODA_KIND.PATH;
    case 4:
    case 6: // paragraph text (artistic text is 4)
      return LODA_KIND.TEXT;
    case 20:
      return LODA_KIND.POLYGON;
    case 22:
      return LODA_KIND.GUIDE;
    default:
      return LODA_KIND.UNKNOWN;
  }
}

/** Path coordinate role from the high two flag bits. */
export const PATH_ROLE = Object.freeze({
  MOVE: 'move',
  LINE: 'line',
  CURVE: 'curve',
  CONTROL: 'control',
});

/** Close-contour attribute bit. */
export const PATH_ATTR_CLOSE = 0x08;

/**
 * Role of a path point.
 * @param {number} flag
 * @returns {string}
 */
export function pathRole(flag) {
  switch (flag & 0xc0) {
    case 0x40:
      return PATH_ROLE.LINE;
    case 0x80:
      return PATH_ROLE.CURVE;
    case 0xc0:
      return PATH_ROLE.CONTROL;
    default:
      return PATH_ROLE.MOVE;
  }
}

/**
 * Convert Corel point + flag lists to move / line / cubic commands (Camelot).
 *
 * @param {{x: number, y: number, flag: number}[]} points
 * @returns {LodaPathCommand[]}
 */
export function pathCommands(points) {
  /** @type {LodaPathCommand[]} */
  const out = [];
  let control1 = null;
  let control2 = null;
  let needMove = true;

  points.forEach((point, index) => {
    const role = pathRole(point.flag);
    // Every subpath must start with a move (Camelot `NeedMoveTo`).
    if (needMove && role !== PATH_ROLE.MOVE) {
      out.push({ op: 'move', x: point.x, y: point.y });
    }
    needMove = false;

    if (role === PATH_ROLE.MOVE) {
      out.push({ op: 'move', x: point.x, y: point.y });
      control1 = null;
      control2 = null;
    } else if (role === PATH_ROLE.LINE) {
      out.push({ op: 'line', x: point.x, y: point.y });
    } else if (role === PATH_ROLE.CURVE) {
      if (control1 !== null && control2 !== null) {
        const c1 = points[control1];
        const c2 = points[control2];
        out.push({
          op: 'cubic',
          c1x: c1.x,
          c1y: c1.y,
          c2x: c2.x,
          c2y: c2.y,
          x: point.x,
          y: point.y,
        });
      } else {
        out.push({ op: 'line', x: point.x, y: point.y });
      }
      control1 = null;
      control2 = null;
    } else {
      control1 = control2;
      control2 = index;
    }
  });

  return out;
}

/**
 * One path command in SVG order: absolute coordinates in local document units.
 * A `cubic` carries its two control points.
 *
 * @typedef {{op: 'move'|'line', x: number, y: number}
 *   | {op: 'cubic', c1x: number, c1y: number, c2x: number, c2y: number, x: number, y: number}} LodaPathCommand
 */

/**
 * Object geometry decoded from a `loda` payload. Only the fields that belong to
 * `kind` are present; `confidence` records how sure the layout is.
 *
 * @typedef {object} LodaGeometry
 * @property {'path'|'ellipse'|'rectangle'|'unknown'} kind
 * @property {number} [a] ellipse local width
 * @property {number} [b] ellipse local height (negative)
 * @property {number} [angle0]
 * @property {number} [angle1]
 * @property {number} [v0] rectangle local origin
 * @property {number} [v1]
 * @property {number} [scaleX]
 * @property {number} [scaleY]
 * @property {number|null} [cornerRadius] rounded-corner radius in local units
 * @property {number} [pointTags]
 * @property {LodaPathCommand[]} [commands]
 * @property {{x: number, y: number, flag: number}[]} [points] raw path nodes
 * @property {boolean} [closed]
 * @property {boolean} [hasBezier]
 * @property {string} [hexPreview] undecoded body preview
 */

/**
 * Extract the balanced JSON object that starts at `offset`.
 *
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {{text: string, end: number}|null}
 */
function readJsonObject(bytes, offset) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = offset; i < bytes.length; i += 1) {
    const ch = bytes[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === 0x5c) escaped = true;
      else if (ch === 0x22) inString = false;
      continue;
    }
    if (ch === 0x22) {
      inString = true;
    } else if (ch === 0x7b) {
      depth += 1;
    } else if (ch === 0x7d) {
      depth -= 1;
      if (depth === 0) {
        const text = new TextDecoder('utf-8', { fatal: false }).decode(
          bytes.subarray(offset, i + 1),
        );
        return { text, end: i + 1 };
      }
    }
    if (depth === 0 && i > offset) break;
  }
  return null;
}

/**
 * Locate the inline appearance JSON inside a `loda` blob and parse it.
 *
 * @param {Uint8Array} bytes
 * @returns {{json: object, offset: number, text: string}|null}
 */
export function extractInlineJson(bytes) {
  let searchFrom = 0;
  while (searchFrom < bytes.length) {
    const at = indexOfBytes(bytes, [0x7b, 0x22], searchFrom); // `{"`
    if (at < 0) return null;
    const parsed = readJsonObject(bytes, at);
    if (parsed && parsed.text.includes('"fill"')) {
      try {
        return { json: JSON.parse(parsed.text), offset: at, text: parsed.text };
      } catch {
        // Fall through: try the next candidate.
      }
    }
    searchFrom = at + 2;
  }
  return null;
}

/**
 * Solid fill from the inline JSON.
 *
 * Verified rule (corpus): a fill is *applied* only when `fill.type` is present.
 * Objects without a `type` key (`re02`, `re21`, `re22`) are unfilled even
 * though `primaryColor`/`secondaryColor` still carry the default colour
 * slots. When a fill is applied, the colour model may be `CMYK,USER`
 * (channels 0..100), `CMYK100,USER` / `CMYK255,USER` (0..255) or
 * `RGB255,USER`; CMYK and RGB channels are normalised to 0..255 in their
 * respective colour spaces.
 *
 * Two writer generations number the fill types differently. The current
 * writer (Corel 2019+, also when saving older formats) writes
 * `1` = solid, `0` = none, `2` = fountain. The genuine pre-2019 writer
 * (e.g. a real CorelDRAW 2017 file) writes `0` = solid *with* a
 * `primaryColor` in the legacy `CMYK,USER` model, and its colour slots use
 * the all-zero GUID. The legacy form is recognised by that model string:
 * `"type":"0"` counts as solid only when `primaryColor` starts with
 * `CMYK,USER,`. Verified against `Mahal.cdr` (2017, 146 shapes filled
 * K100) versus `re15_outline_thick.cdr` (2026, `type:"0"` with a
 * `CMYK255,USER` slot colour, rendered unfilled by Corel).
 *
 * @param {Uint8Array} bytes
 * @returns {import('./common.js').CmykColor|{space:'rgb',r:number,g:number,b:number}|null}
 */
export function extractFill(bytes) {
  const inline = extractInlineJson(bytes);
  const fill = inline?.json?.fill;
  if (!fill || typeof fill !== 'object') return null;
  const type = fill.type === undefined ? null : Number.parseInt(fill.type, 10);
  const primary = fill.primaryColor;
  if (typeof primary !== 'string') return null;
  const legacySolid =
    type === 0 &&
    primary.startsWith('CMYK,USER,') &&
    primary.endsWith('00000000-0000-0000-0000-000000000000');
  const solid = type === 1 || legacySolid;
  if (!solid) return null;
  return parseColorString(primary);
}

/**
 * Fountain (gradient) fill from the inline JSON.
 *
 * Corel stores a two-stop fill as `fill.type = "2"` plus `angle` (degrees,
 * counter-clockwise from +X in page space) and the two colour strings. Verified
 * against `samples/test.cdr`: the stored 306.41° matches the direction the
 * Corel-rendered `previews/page1.png` shows (≈ 52° down-right on screen, i.e.
 * −53.6° in Y-up page coordinates) to within a degree.
 *
 * @param {Uint8Array} bytes
 * @returns {{angle: number, from: import('./common.js').CmykColor|{space:'rgb',r:number,g:number,b:number}, to: import('./common.js').CmykColor|{space:'rgb',r:number,g:number,b:number}}|null}
 */
export function extractFountain(bytes) {
  const inline = extractInlineJson(bytes);
  const fill = inline?.json?.fill;
  if (!fill || typeof fill !== 'object') return null;
  const type = fill.type === undefined ? null : Number.parseInt(fill.type, 10);
  if (type !== 2) return null;
  const angle = typeof fill.angle === 'number' ? fill.angle : Number.parseFloat(fill.angle);
  if (!Number.isFinite(angle)) return null;
  const from = typeof fill.primaryColor === 'string' ? parseColorString(fill.primaryColor) : null;
  const to = typeof fill.secondaryColor === 'string' ? parseColorString(fill.secondaryColor) : null;
  if (!from || !to) return null;
  return { angle, from, to };
}

/**
 * Fill opacity from the `0x1f40` argument (`readOpacity` upstream).
 *
 * Versions ≥ 1300 keep the value behind 14 bytes, older records behind 10;
 * either way it is a `u16` in per-mille (1000 = opaque). The decoder does
 * not know the document version, so both positions are tried and the first
 * plausible value wins — opacity above 1000 ‰ cannot exist, which keeps a
 * wrong offset from being believed.
 *
 * @param {Uint8Array} bytes
 * @param {Map<number, number>} offsets `loda` argument offsets by type
 * @returns {number|null} 0..1, or `null` when the argument is absent
 */
function extractOpacity(bytes, offsets) {
  const at = offsets.get(0x1f40);
  if (at === undefined) return null;
  // Modern writers wrap this argument in a sub-record (`0x514` / `0x640`
  // tag + length, the same framing `fild` uses). The fixed offsets below
  // land in that record's zero padding and would read a fully transparent
  // object where Corel shows an opaque one. The req05 ladder (Corel
  // 15–27, uniform transparency 0/50/80 %) identifies the wrapped layout:
  // an `f64` **percent** sits at record offset 69 (50.0 and 80.0 on all
  // fifteen versions; the opaque square carries no `0x1f40` argument at
  // all). From 2017 on, the inline JSON additionally repeats non-default
  // values as `transparency.uniformTransparency` (a 0..1 fraction); the
  // binary field is the one that is always present, so it wins when the
  // two disagree.
  if (at + 4 <= bytes.length) {
    const tag = u32(bytes, at);
    if (tag === 0x514 || tag === 0x640) {
      if (at + 77 <= bytes.length) {
        const percent = f64(bytes, at + 69);
        if (Number.isFinite(percent) && percent > 0 && percent <= 100) return 1 - percent / 100;
      }
      return null;
    }
  }
  for (const skip of [14, 10]) {
    if (at + skip + 2 > bytes.length) continue;
    const value = u16(bytes, at + skip);
    if (value <= 1000) return value / 1000;
  }
  return null;
}

/**
 * Raw inline fill descriptor (type + colour strings), for research output.
 *
 * @param {Uint8Array} bytes
 * @returns {{type: number|null, primaryColor: string|null, secondaryColor: string|null}|null}
 */
export function extractFillDescriptor(bytes) {
  const inline = extractInlineJson(bytes);
  const fill = inline?.json?.fill;
  if (!fill || typeof fill !== 'object') return null;
  return {
    type: fill.type === undefined ? null : Number.parseInt(fill.type, 10),
    primaryColor: typeof fill.primaryColor === 'string' ? fill.primaryColor : null,
    secondaryColor: typeof fill.secondaryColor === 'string' ? fill.secondaryColor : null,
  };
}

/**
 * @typedef {object} LodaOutline
 * @property {import('./common.js').CmykColor|{space:'rgb',r:number,g:number,b:number}|null} color
 * @property {number|null} widthRaw
 * @property {number|null} widthPt
 * @property {number|null} caps 0 butt, 1 round, 2 square
 * @property {number|null} join 0 miter, 1 round, 2 bevel
 * @property {number|null} miterLimit
 * @property {boolean|null} behindFill
 */

/**
 * Outline (stroke) from the inline JSON.
 *
 * @param {Uint8Array} bytes
 * @returns {LodaOutline|null}
 */
export function extractOutline(bytes) {
  const inline = extractInlineJson(bytes);
  const outline = inline?.json?.outline;
  if (!outline || typeof outline !== 'object') return null;
  const widthRaw =
    typeof outline.width === 'number'
      ? outline.width
      : typeof outline.width === 'string'
        ? Number.parseInt(outline.width, 10)
        : null;
  if (widthRaw === 0) return null; // explicit "no stroke"
  const color = typeof outline.color === 'string' ? parseColorString(outline.color) : null;
  return {
    color,
    widthRaw: Number.isFinite(widthRaw) ? widthRaw : null,
    widthPt: Number.isFinite(widthRaw) ? unitsToPt(widthRaw) : null,
    // Outline enums, as Corel numbers them: caps 0 butt / 1 round / 2 square,
    // joins 0 miter / 1 round / 2 bevel. The same numbering drives the binary
    // `outl` chunk (`libcdr` maps 1→round, 2→square|bevel), so a value read
    // here can be written back unchanged.
    caps: readOutlineEnum(outline.endCaps),
    join: readOutlineEnum(outline.joinType),
    miterLimit: readOutlineNumber(outline.miterLimit),
    behindFill: outline.behindFill === '1' || outline.behindFill === 1 || outline.behindFill === true
      ? true
      : outline.behindFill === '0' || outline.behindFill === 0 || outline.behindFill === false
        ? false : null,
  };
}

/**
 * Integer field of the inline outline JSON (Corel stores numbers as strings).
 *
 * @param {unknown} value
 * @returns {number|null}
 */
function readOutlineEnum(value) {
  const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(number) ? number : null;
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function readOutlineNumber(value) {
  const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(number) ? number : null;
}

/**
 * Font family from the inline JSON (`"font":"Arial"`), if present.
 *
 * @param {Uint8Array} bytes
 * @returns {string|null}
 */
export function extractFontFamily(bytes) {
  const inline = extractInlineJson(bytes);
  if (inline && typeof inline.json.font === 'string' && inline.json.font.length > 0) {
    return inline.json.font;
  }
  // Text payloads may embed the JSON without a `fill` key — scan textually.
  const text = new TextDecoder('latin1').decode(bytes);
  const match = /"font"\s*:\s*"([^"]{2,64})"/.exec(text);
  if (!match) return null;
  const value = match[1].trim();
  return /^[\p{L}\p{N} ._-]+$/u.test(value) ? value : null;
}

/**
 * Find the geometry section start (`09 00 00 00`, else `0A`/`0B` in the trailing
 * half).
 *
 * @param {Uint8Array} bytes
 * @returns {number} offset or -1
 */

/**
 * Locate the geometry section through the payload directory.
 *
 * @param {Uint8Array} bytes
 * @returns {number} offset of the `09 00 00 00` tag, or -1
 */
export function geometrySectionFromDirectory(bytes) {
  if (bytes.length < 24) return -1;
  if (u32(bytes, 0) !== bytes.length) return -1;
  const sectionCount = u32(bytes, 4);
  const dirOffset = u32(bytes, 8);
  if (sectionCount < 1 || sectionCount > 64) return -1;
  if (dirOffset < 20 || dirOffset + 4 * (sectionCount + 1) > bytes.length) return -1;
  /** @type {number[]} */
  const starts = [];
  for (let index = 0; index <= sectionCount; index += 1) starts.push(u32(bytes, dirOffset + index * 4));
  if (starts[sectionCount] !== bytes.length) return -1;
  for (let index = 1; index <= sectionCount; index += 1) {
    if (starts[index] < starts[index - 1]) return -1;
  }
  for (let index = 0; index < sectionCount; index += 1) {
    const at = starts[index];
    if (at + 4 > bytes.length) return -1;
    const tag = u32(bytes, at);
    if (tag === 0x09) return at;
  }
  // Grouped objects may use `0A` / `0B` for the same section.
  for (let index = 0; index < sectionCount; index += 1) {
    const at = starts[index];
    if (at + 4 > bytes.length) return -1;
    const tag = u32(bytes, at);
    if (tag === 0x0a || tag === 0x0b) return at;
  }
  return -1;
}

export function findGeometrySection(bytes) {
  // The directory is authoritative: section `i` starts at
  // `directory_offset + i * 4` and its first word is the section tag. Scanning
  // for the `09 00 00 00` marker instead picks up false positives inside path
  // point data (a coordinate pair of 9, 0 looks exactly like the tag), which is
  // why the marker is only the fallback.
  const fromDirectory = geometrySectionFromDirectory(bytes);
  if (fromDirectory >= 0) return fromDirectory;
  const tag9 = lastIndexOfBytes(bytes, [0x09, 0x00, 0x00, 0x00]);
  if (tag9 >= 0) return tag9;
  const half = Math.floor(bytes.length / 2);
  for (const tag of [0x0a, 0x0b]) {
    const at = lastIndexOfBytes(bytes, [tag, 0x00, 0x00, 0x00]);
    if (at >= half) return at;
  }
  return -1;
}

/**
 * Read the `loda` argument table (§8.3 of the format spec).
 *
 * The header is five words — length, argument count, offset table offset, type
 * table offset, chunk type — followed by `numArgs` offsets and just as many
 * type tags, the latter stored **back to front** (`CDRParser::readLoda`).
 *
 * @param {Uint8Array} bytes
 * @returns {{chunkType: number|null, offsets: Map<number, number>}} type → offset
 */
export function readLodaArguments(bytes) {
  /** @type {Map<number, number>} */
  const offsets = new Map();
  if (bytes.length < 20) return { chunkType: null, offsets };
  const numArgs = u32(bytes, 4);
  const startOfArgs = u32(bytes, 8);
  const startOfArgTypes = u32(bytes, 12);
  const chunkType = u32(bytes, 16);
  if (numArgs === 0 || numArgs > 64) return { chunkType, offsets };
  if (startOfArgs + numArgs * 4 > bytes.length) return { chunkType, offsets };
  if (startOfArgTypes + numArgs * 4 > bytes.length) return { chunkType, offsets };
  for (let i = 0; i < numArgs; i += 1) {
    const offset = u32(bytes, startOfArgs + i * 4);
    const type = u32(bytes, startOfArgTypes + (numArgs - 1 - i) * 4);
    if (offset >= bytes.length) continue;
    if (!offsets.has(type)) offsets.set(type, offset);
  }
  return { chunkType, offsets };
}

/**
 * Style ids referenced by the `loda` argument table.
 *
 * `CDRParser::readLoda` dispatches on the argument type tags:
 *
 * | tag      | meaning                                    |
 * |----------|--------------------------------------------|
 * | `0x1e`   | geometry (`loda coords`)                   |
 * | `0x14`   | `u32` **fill style id** → `fild` record     |
 * | `0x0a`   | `u32` **outline style id** → `outl` record  |
 * | `0xc8`   | `u32` object style id → `stlt` record       |
 * | `0x64`   | transform (legacy, ignored for version ≥ 4) |
 *
 * Modern files point the `0x14`/`0x0a` arguments at an inline JSON block that
 * already carries the colour, but **X7 stores appearance only in the document
 * style tables**: an X7 `loda` has no JSON at all, and the fill/outline ids are
 * the only link to it. Verified on the A4 circle sample — `fillId = 2` resolves
 * to `fild` #2 (`CMYK 0,0,0,255`) and `outlineId = 1` to `outl` #1.
 *
 * @param {Uint8Array} bytes
 * @returns {{fillId: number|null, outlineId: number|null, styleId: number|null}}
 */
export function readLodaStyleIds(bytes) {
  const { offsets } = readLodaArguments(bytes);
  /**
   * @param {number} type
   * @returns {number|null}
   */
  const idAt = (type) => {
    const at = offsets.get(type);
    if (at === undefined || at + 4 > bytes.length) return null;
    const id = u32(bytes, at);
    return id > 0 ? id : null;
  };
  return { fillId: idAt(0x14), outlineId: idAt(0x0a), styleId: idAt(0xc8) };
}

/**
 * Polygon geometry (`loda` chunk type `0x14`).
 *
 * Corel stores **one side** of the polygon and builds the rest by rotation: the
 * point list is a polyline, rotated by `2π / numAngles` for every further side
 * (`CDRPolygon::create` in libcdr). The result is then scaled and shifted by the
 * polygon transform `(rx, ry, cx, cy)` into local object units.
 *
 * Verified on `samples/test.cdr` object 12 (the orange triangle): the geometry
 * argument holds three collinear points `(0, 10⁷)`, `(4330127, 2500000)`,
 * `(8660254, -5000000)` — one side of an equilateral triangle — and the
 * transform `rx = ry = 0.01514935`, `cx = 26330`, `cy = 779404`. Three rotated
 * copies land on a triangle whose local width is `√3 · 10⁷ · rx = 262 394`
 * units; the object matrix scales it by 1.3706 into the 35.96 × 31.15 mm box of
 * Corel's preview.
 *
 * @param {Uint8Array} bytes
 * @param {Map<number, number>} args type → offset
 * @returns {{kind: 'path', points: {x: number, y: number, flag: number}[], commands: object[], closed: boolean, hasBezier: boolean, pointCount: number}|null}
 */
export function parsePolygon(bytes, args) {
  const geometryAt = args.get(0x1e);
  const transformAt = args.get(0x2af8);
  if (geometryAt === undefined || transformAt === undefined) return null;
  if (geometryAt + 4 > bytes.length) return null;

  const count = bytes[geometryAt] | (bytes[geometryAt + 1] << 8);
  if (count < 2 || count > 4096) return null;
  const pointsAt = geometryAt + 4;
  if (pointsAt + count * 8 > bytes.length) return null;
  /** @type {{x: number, y: number}[]} */
  const base = [];
  for (let i = 0; i < count; i += 1) {
    base.push({ x: i32(bytes, pointsAt + i * 8), y: i32(bytes, pointsAt + i * 8 + 4) });
  }

  // Polygon transform, laid out as `CDRParser::readPolygonTransform` reads it.
  let at = transformAt;
  if (at + 16 > bytes.length) return null;
  const numAngles = u32(bytes, at);
  at += 4;
  const nextPoint = u32(bytes, at);
  at += 4;
  at += nextPoint <= 1 ? 4 : 0; // a second word when the first one says "1"
  at += 4; // reserved
  if (at + 24 > bytes.length) return null;
  const rx = f64(bytes, at);
  const ry = f64(bytes, at + 8);
  const cx = i32(bytes, at + 16);
  const cy = i32(bytes, at + 20);
  if (!(numAngles >= 3 && numAngles <= 1024)) return null;
  if (![rx, ry].every(Number.isFinite)) return null;

  const step = (2 * Math.PI) / numAngles;
  /** @type {{x: number, y: number, flag: number}[]} */
  const points = [];
  for (let corner = 0; corner < numAngles; corner += 1) {
    const angle = step * corner;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    for (const point of base) {
      points.push({
        x: cx + rx * (point.x * cos - point.y * sin),
        y: cy + ry * (point.x * sin + point.y * cos),
        flag: 0,
      });
    }
  }
  const outline = simplifyContour(points);
  // One closed contour: the first vertex is a move, every other one a line.
  /** @type {object[]} */
  const commands = outline.map((point, index) =>
    index === 0
      ? { op: 'move', x: Math.round(point.x), y: Math.round(point.y) }
      : { op: 'line', x: Math.round(point.x), y: Math.round(point.y) },
  );
  return {
    kind: 'path',
    points: outline.map((point) => ({
      x: Math.round(point.x),
      y: Math.round(point.y),
      flag: 0,
    })),
    commands,
    closed: true,
    hasBezier: false,
    pointCount: outline.length,
  };
}

/**
 * Drop repeated and collinear vertices of a closed contour.
 *
 * The rotation in {@link parsePolygon} lays whole copies of the side next to
 * each other, so a triangle built from a three-point side arrives with nine
 * vertices: three corners and six points sitting on the edges.
 *
 * @param {{x: number, y: number}[]} points
 * @returns {{x: number, y: number}[]}
 */
function simplifyContour(points) {
  if (points.length < 3) return points;
  let span = 0;
  for (const point of points) {
    span = Math.max(span, Math.abs(point.x), Math.abs(point.y));
  }
  const tolerance = Math.max(1, span * 1e-4);

  /** @type {{x: number, y: number}[]} */
  let current = [];
  for (const point of points) {
    if (current.some((kept) => Math.hypot(point.x - kept.x, point.y - kept.y) <= tolerance)) continue;
    current.push(point);
  }
  if (current.length < 3) return current;

  // The rotated copies arrive out of order (side AB, then CA, then BC) and carry
  // the sub-points of the side, so the outline is their convex hull: a Corel
  // polygon is a regular convex one (`numAngles` corners).
  const sorted = [...current].sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));
  /** @type {{x: number, y: number}[]} */
  const hull = [];
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  for (const point of sorted) {
    while (hull.length >= 2 && cross(hull[hull.length - 2], hull[hull.length - 1], point) <= tolerance * tolerance) {
      hull.pop();
    }
    hull.push(point);
  }
  const lower = hull.length + 1;
  for (let i = sorted.length - 2; i >= 0; i -= 1) {
    const point = sorted[i];
    while (hull.length >= lower && cross(hull[hull.length - 2], hull[hull.length - 1], point) <= tolerance * tolerance) {
      hull.pop();
    }
    hull.push(point);
  }
  hull.pop();
  return hull.length >= 3 ? hull : current;
}

/**
 * Parse a path section body (`u32 count` + points + flags).
 *
 * @param {Uint8Array} body
 * @returns {{kind: 'path', points: any[], commands: any[], closed: boolean, hasBezier: boolean}|null}
 */
function parsePath(body) {
  if (body.length < 4) return null;
  const count = u32(body, 0);
  if (count < 1 || count > 10_000) return null;
  const pointsEnd = 4 + count * 8;
  if (pointsEnd > body.length) return null;
  const points = [];
  for (let i = 0; i < count; i += 1) {
    const at = 4 + i * 8;
    points.push({ x: i32(body, at), y: i32(body, at + 4), flag: 0 });
  }
  if (pointsEnd + count <= body.length) {
    for (let i = 0; i < count; i += 1) points[i].flag = body[pointsEnd + i];
  }
  const closed =
    points.length >= 2 &&
    (points.some((p) => (p.flag & PATH_ATTR_CLOSE) !== 0) ||
      (points[0].x === points[points.length - 1].x &&
        points[0].y === points[points.length - 1].y));
  const hasBezier = points.some((p) => (p.flag & 0xc0) === 0xc0 || (p.flag & 0xc0) === 0x80);
  return {
    kind: 'path',
    points,
    commands: pathCommands(points),
    closed,
    hasBezier,
  };
}

/**
 * Every way a geometry section can be read, best first.
 *
 * Two layouts exist: corpus (X8+) sections open with a one-word tag — the `09`
 * that {@link findGeometrySection} looks for — while X7-era payloads
 * (`colorBarR7.cdr`) start with the body itself. Which one a file uses is not
 * recorded anywhere, so both are decoded and the object model keeps the first
 * one whose outline lands on the object's own `bbox` (see
 * `CdrDocument#_geometryFitsBox`). Reading the wrong layout yields a plausible
 * but wrong outline, which is why the choice cannot be made here.
 *
 * @param {Uint8Array} section
 * @param {string} kind
 * @returns {LodaGeometry[]} at most three candidates, tagged first
 */
function geometryCandidates(section, kind) {
  /** @type {LodaGeometry[]} */
  const out = [];
  const add = (/** @type {LodaGeometry|null} */ geometry) => {
    if (!geometry) return;
    const first = out[0];
    if (first && first.kind === geometry.kind && first.points?.length === geometry.points?.length) return;
    out.push(geometry);
  };
  add(parseGeometryBody(section.subarray(Math.min(4, section.length)), kind));
  if (kind === LODA_KIND.PATH || kind === LODA_KIND.ELLIPSE || kind === LODA_KIND.RECTANGLE) {
    add(parseGeometryBody(section, kind));
  }
  return out;
}

/**
 * One pass over a geometry body with the section tag already removed.
 *
 * @param {Uint8Array} body
 * @param {string} kind
 * @returns {LodaGeometry|null}
 */
function parseGeometryBody(body, kind) {
  if (kind === LODA_KIND.PATH) {
    const path = parsePath(body);
    if (path) return path;
  }
  if (kind === LODA_KIND.ELLIPSE && body.length >= 16) {
    const a = i32(body, 0);
    const b = i32(body, 4);
    const angle0 = i32(body, 8);
    const angle1 = i32(body, 12);
    if (
      plausibleExtent(a) &&
      plausibleExtent(b) &&
      (Math.abs(angle0) >= 1_000_000 || Math.abs(angle1) >= 1_000_000)
    ) {
      // Verified on `re05` (48.42 mm local × trfd scale 0.826 = 40 mm object
      // box) and `re10` (95.38 mm local, scale 1): `a` / `b` are the **local
      // bounding-box extents** of the ellipse (corner at the local origin,
      // `b` negative), not radii.
      return { kind: 'ellipse', a, b, angle0, angle1 };
    }
  }
  if (kind === LODA_KIND.RECTANGLE && body.length >= 32) {
    const v0 = f64(body, 0);
    const v1 = f64(body, 8);
    const scaleX = f64(body, 16);
    const scaleY = f64(body, 24);
    if (
      plausibility(v0, v1) &&
      plausibleScale(scaleX) &&
      plausibleScale(scaleY)
    ) {
      return {
        kind: 'rectangle',
        v0,
        v1,
        scaleX,
        scaleY,
        cornerRadius: findCornerRadius(body),
        pointTags: countBytePairs(body, 0x02, 0x02),
      };
    }
  }
  const path = parsePath(body);
  if (path) return path;
  if (body.length >= 16) {
    return { kind: 'unknown', hexPreview: hexPreview(body.subarray(0, 32), 32) };
  }
  return null;
}

/** Largest plausible local extent: 2 m in page units (`1/10 000 mm`). */
const MAX_LOCAL_EXTENT = 20_000_000;

/**
 * A local extent is a length in page units: finite, non-zero and shorter than
 * two metres. A rectangle section read a few bytes off the true offset decodes
 * into numbers like `-3.7e205` (`colorBarR5`), which pass a plain
 * `Number.isFinite` check and then drag the whole object off the page.
 *
 * @param {number} value
 * @returns {boolean}
 */
function plausibleExtent(value) {
  return Number.isFinite(value) && Math.abs(value) >= 1 && Math.abs(value) <= MAX_LOCAL_EXTENT;
}

/**
 * @param {number} v0
 * @param {number} v1
 * @returns {boolean}
 */
function plausibility(v0, v1) {
  return plausibleExtent(v0) && plausibleExtent(v1);
}

/**
 * @param {number} value
 * @returns {boolean}
 */
function plausibleScale(value) {
  return Number.isFinite(value) && Math.abs(value) >= 1e-3 && Math.abs(value) <= 1e3;
}

/**
 * @param {Uint8Array} body
 * @returns {number|null}
 */
function findCornerRadius(body) {
  for (let i = 32; i + 14 <= body.length; i += 1) {
    if (body[i] === 0x02 && body[i + 1] === 0x02) {
      const at = i + 4;
      if (at + 8 <= body.length) {
        const radius = f64(body, at);
        if (Number.isFinite(radius) && radius >= 0 && radius < 1.5) return radius;
      }
    }
  }
  return null;
}

/**
 * @param {Uint8Array} body
 * @param {number} a
 * @param {number} b
 * @returns {number}
 */
function countBytePairs(body, a, b) {
  let count = 0;
  for (let i = 0; i + 1 < body.length; i += 1) if (body[i] === a && body[i + 1] === b) count += 1;
  return count;
}

/**
 * Rectangle primitive size in **local** millimetres (`|v0|`, `|v1|`).
 *
 * The object's `trfd` matrix supplies the scale, so this is the size before the
 * matrix is applied (verified on `re18`: 87.19 mm local × 1.1469 = 100 mm).
 *
 * @param {LodaGeometry} geometry
 * @returns {{width: number, height: number}|null}
 */
export function rectSizeMm(geometry) {
  if (!geometry || geometry.kind !== 'rectangle') return null;
  return {
    width: Math.abs(geometry.v0) / UNITS_PER_MM,
    height: Math.abs(geometry.v1) / UNITS_PER_MM,
  };
}

/**
 * Rectangle **local** box in millimetres, keeping the signs.
 *
 * Corel writes the local corner **opposite** the object origin, and either sign
 * is possible: the corpus rectangle is `v0 = +87.19`, `v1 = -87.19` (box
 * `[0, w] × [-h, 0]`), while the colour bars in `colorBarR5.cdr` are
 * `v0 = v1 = -3.9` (box `[-w, 0] × [-h, 0]`, the next patch to the left of the
 * transform origin). Dropping the sign — `Math.abs` — puts every other patch on
 * top of its neighbour, which is exactly how that file rendered at 52 %.
 *
 * @param {LodaGeometry} geometry
 * @returns {{x0: number, y0: number, x1: number, y1: number}|null} local mm
 */
export function rectExtentsMm(geometry) {
  if (!geometry || geometry.kind !== 'rectangle') return null;
  const x = geometry.v0 / UNITS_PER_MM;
  const y = geometry.v1 / UNITS_PER_MM;
  return {
    x0: Math.min(0, x),
    x1: Math.max(0, x),
    y0: Math.min(0, y),
    y1: Math.max(0, y),
  };
}

/**
 * Ellipse local box in millimetres (`[0, a] × [b, 0]` up to the signs), for the
 * same reason as {@link rectExtentsMm}.
 *
 * @param {LodaGeometry} geometry
 * @returns {{x0: number, y0: number, x1: number, y1: number}|null} local mm
 */
export function ellipseExtentsMm(geometry) {
  if (!geometry || geometry.kind !== 'ellipse') return null;
  const x = geometry.a / UNITS_PER_MM;
  const y = geometry.b / UNITS_PER_MM;
  return {
    x0: Math.min(0, x),
    x1: Math.max(0, x),
    y0: Math.min(0, y),
    y1: Math.max(0, y),
  };
}

/**
 * Ellipse **local** radii in millimetres (half of the local bounding box).
 *
 * Verified on `re05`: local extent 48.42 mm, `trfd` scale 0.826, rendered
 * diameter 40 mm.
 *
 * @param {LodaGeometry} geometry
 * @returns {{rx: number, ry: number}|null}
 */
export function ellipseRadiiMm(geometry) {
  if (!geometry || geometry.kind !== 'ellipse') return null;
  return {
    rx: Math.abs(geometry.a) / 2 / UNITS_PER_MM,
    ry: Math.abs(geometry.b) / 2 / UNITS_PER_MM,
  };
}

/**
 * Decode a `loda` payload.
 *
 * @param {Uint8Array} bytes
 * @returns {object}
 */
export function decodeLoda(bytes) {
  if (bytes.length < 8) throw new BinaryError(`loda payload too small: ${bytes.length} bytes`);
  const first = u32(bytes, 0);
  const second = u32(bytes, 4);
  const declaredSize = first === bytes.length ? first : null;

  /** @type {number[]} */
  const offsets = [];
  let sectionCount = null;
  if (declaredSize !== null && second > 0 && second < 64) {
    sectionCount = second;
    let i = 8;
    while (i + 4 <= bytes.length && offsets.length < sectionCount + 8) {
      const value = u32(bytes, i);
      if (value > bytes.length) break;
      offsets.push(value);
      i += 4;
    }
  }

  let typeCode = null;
  if (bytes.length >= 20) {
    const code = u32(bytes, 16);
    // 37/38 are real path codes (see kindFromCode); the bound only
    // guards against reading a random word as a type.
    if (code > 0 && code < 64) typeCode = code;
  }
  const objectKind = kindFromCode(typeCode ?? -1);

  const args = readLodaArguments(bytes);
  const sectionAt = findGeometrySection(bytes);
  /** @type {LodaGeometry[]} */
  const geometries = [];
  /** @param {number} at */
  const addAt = (at) => {
    if (at < 0 || at >= bytes.length) return;
    for (const candidate of geometryCandidates(bytes.subarray(at), objectKind)) {
      const seen = geometries.some(
        (existing) =>
          existing.kind === candidate.kind &&
          JSON.stringify(existing).length === JSON.stringify(candidate).length &&
          (existing.kind !== 'path' || existing.points.length === candidate.points.length),
      );
      if (!seen) geometries.push(candidate);
    }
  };
  if (typeCode === LODA_TYPE.POLYGON) {
    const polygon = parsePolygon(bytes, args.offsets);
    if (polygon) geometries.push(polygon);
  }
  // Corpus layout: the section offset found by the tag/directory heuristics.
  addAt(sectionAt);
  if (objectKind !== LODA_KIND.UNKNOWN || typeCode === LODA_TYPE.POLYGON) {
    // X7-era payloads name the geometry offset in the typed argument table
    // (`type 0x1e`), and their body carries no tag. Verified on `colorBarR7.cdr`:
    // without this, every one of its 443 paths came out as `unknown`.
    const typed = args.offsets.get(0x1e);
    if (typed !== undefined) addAt(typed);
  }
  const geometry = geometries[0] ?? null;
  const inline = extractInlineJson(bytes);

  return {
    declaredSize,
    sectionCount,
    offsets,
    typeCode,
    objectKind,
    geometrySectionOffset: sectionAt >= 0 ? sectionAt : null,
    geometry,
    geometryAlternates: geometries.slice(1),
    styleIds: readLodaStyleIds(bytes),
    fill: extractFill(bytes),
    fountain: extractFountain(bytes),
    opacity: extractOpacity(bytes, args.offsets),
    fillDescriptor: extractFillDescriptor(bytes),
    outline: extractOutline(bytes),
    fontFamily: extractFontFamily(bytes),
    inlineJson: inline ? inline.json : null,
    strings: extractUtf16Strings(bytes, 2).filter((s) => s.length <= 80).slice(0, 16),
    asciiRuns: extractAsciiRuns(bytes, 8).slice(0, 8),
    raw: bytes,
  };
}

/**
 * Rewrite the four CMYK channel digits of an inline `CMYK…,USER,` colour.
 *
 * The rewrite is length-preserving **as a block**: individual fields may gain
 * or lose digits as long as the `c,m,y,k` span keeps its width (so `255,0,0,0`
 * may become `0,255,0,0` but not `0,0,0,0`). This keeps every downstream stream
 * offset valid, which is what makes round-trip edits safe without repacking.
 *
 * @param {Uint8Array} bytes
 * @param {Uint8Array} needle prefix bytes such as `CMYK100,USER,`
 * @param {number[]} channels four channel values
 * @param {string} label used in errors
 * @returns {{offset: number, span: number}}
 */
function rewriteChannelSpan(bytes, needle, channels, label) {
  const at = indexOfBytes(bytes, needle);
  if (at < 0) throw new EditError(`no inline ${label} found in loda payload`);
  const start = at + needle.length;
  let field = 0;
  let cursor = start;
  let end = start;
  for (; cursor < bytes.length && field <= 4; cursor += 1) {
    if (bytes[cursor] === 0x2c) {
      field += 1;
      if (field === 4) {
        end = cursor;
        break;
      }
    }
  }
  if (field < 4) throw new EditError(`unterminated inline ${label} value list`);
  const oldText = new TextDecoder('latin1').decode(bytes.subarray(start, end));
  const nextText = channels.join(',');
  if (oldText.length !== nextText.length) {
    throw new EditError(
      `${label} must keep its width: "${oldText}" (${oldText.length}) → "${nextText}" (${nextText.length})`,
    );
  }
  bytes.set(Uint8Array.from(nextText, (c) => c.charCodeAt(0)), start);
  return { offset: at, span: end - start };
}

/**
 * Patch the inline `CMYK…` fill of an object `loda` in place.
 *
 * Channel digits are matched against the colour model actually stored in the
 * payload (`CMYK255,USER` / `CMYK100,USER` use 0..255, `CMYK,USER` uses 0..100).
 *
 * @param {Uint8Array} bytes
 * @param {[number, number, number, number]} channels 0..255
 * @param {{model?: 'cmyk100'|'cmyk255'}} [options]
 * @returns {{replaced: string, offset: number}}
 */
export function patchLodaFill(bytes, channels, options = {}) {
  const inline = extractInlineJson(bytes);
  const primary = inline?.json?.fill?.primaryColor;
  if (typeof primary === 'string') {
    const match = /^(CMYK(?:100|255)?),USER,/.exec(primary);
    if (!match) {
      throw new EditError(`unsupported inline fill colour model: "${primary}"`);
    }
    const values =
      match[1] === 'CMYK'
        ? channels.map((v) => Math.round((v * 100) / 255))
        : channels;
    const prefix = `${match[1]},USER,`;
    const needle = Uint8Array.from(prefix, (c) => c.charCodeAt(0));
    const { offset } = rewriteChannelSpan(bytes, needle, values, 'CMYK fill');
    return { replaced: prefix, offset };
  }
  // No fill block at all: only the explicit model option can help.
  const model = options.model ?? 'cmyk100';
  const prefix = model === 'cmyk255' ? 'CMYK255,USER,' : 'CMYK100,USER,';
  const needle = Uint8Array.from(prefix, (c) => c.charCodeAt(0));
  const { offset } = rewriteChannelSpan(bytes, needle, channels, 'CMYK fill');
  return { replaced: prefix, offset };
}

/**
 * Patch the inline outline colour, preserving the stored colour model.
 *
 * @param {Uint8Array} bytes
 * @param {[number, number, number, number]} channels 0..255
 */
export function patchLodaOutlineColor(bytes, channels) {
  const inline = extractInlineJson(bytes);
  const outline = inline?.json?.outline;
  if (!outline || typeof outline.color !== 'string') {
    throw new EditError('no inline outline colour in loda payload');
  }
  const match = /^(CMYK(?:100|255)?),USER,/.exec(outline.color);
  if (!match) throw new EditError(`unsupported outline colour model: "${outline.color}"`);
  const values = match[1] === 'CMYK' ? channels.map((v) => Math.round((v * 100) / 255)) : channels;
  const prefix = `${match[1]},USER,`;
  const needle = Uint8Array.from(prefix, (c) => c.charCodeAt(0));
  rewriteChannelSpan(bytes, needle, values, 'outline colour');
}

/**
 * Patch the inline outline width (`"width":"<raw>"`) in place.
 *
 * Corel stores the width as an ASCII integer of page units inside the JSON
 * string, so the digit count is fixed by the file being edited.
 *
 * @param {Uint8Array} bytes
 * @param {number} widthRaw
 */
export function patchLodaOutlineWidth(bytes, widthRaw) {
  const key = Uint8Array.from('"width":"', (c) => c.charCodeAt(0));
  const at = indexOfBytes(bytes, key);
  if (at < 0) throw new EditError('no inline outline width found in loda payload');
  const start = at + key.length;
  let end = start;
  while (end < bytes.length && bytes[end] !== 0x22) end += 1;
  if (end >= bytes.length) throw new EditError('unterminated outline width in loda');
  const old = new TextDecoder('latin1').decode(bytes.subarray(start, end));
  const next = String(widthRaw);
  if (old.length !== next.length) {
    throw new EditError(
      `outline width must keep its width: "${old}" (${old.length}) → "${next}" (${next.length})`,
    );
  }
  bytes.set(Uint8Array.from(next, (c) => c.charCodeAt(0)), start);
}

/**
 * Human summary of a `loda` payload.
 * @param {ReturnType<typeof decodeLoda>} loda
 * @returns {object}
 */
export function lodaSummary(loda) {
  return {
    objectKind: loda.objectKind,
    typeCode: loda.typeCode,
    declaredSize: loda.declaredSize,
    sectionCount: loda.sectionCount,
    geometry: loda.geometry
      ? loda.geometry.kind === 'path'
        ? { kind: 'path', points: loda.geometry.points.length, closed: loda.geometry.closed }
        : loda.geometry.kind === 'ellipse'
          ? { kind: 'ellipse', a: loda.geometry.a, b: loda.geometry.b }
          : loda.geometry.kind === 'rectangle'
            ? { kind: 'rectangle', size: rectSizeMm(loda.geometry), cornerRadius: loda.geometry.cornerRadius }
            : { kind: loda.geometry.kind }
      : null,
    fill: loda.fill,
    outline: loda.outline,
    fontFamily: loda.fontFamily,
  };
}

/** Re-export for convenience: CMYK constructor used by callers. */
export { cmyk };
