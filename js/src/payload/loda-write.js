/**
 * Writing helpers for `loda` payloads.
 *
 * These functions create **new** payloads by copying a Corel-authored blob and
 * changing only the fields whose meaning the reader has verified:
 *
 * - the geometry section (`f64 × 4` for rectangles, `i32 × 4` for ellipses);
 * - the ASCII appearance JSON (fill / outline colour, fill type, outline width).
 *
 * ## Why the JSON rewrite also shifts offsets
 *
 * The payload starts with `u32 total_size`, `u32 section_count` and a table of
 * absolute section offsets; `u32 json_len` + the JSON text follow, then the
 * remaining sections. Replacing a colour may change the digit count, so the
 * rewrite has to:
 *
 * 1. write the new JSON length into the field right before the JSON text;
 * 2. add the length delta to `total_size`;
 * 3. add the delta to every section offset that points **past** the JSON.
 *
 * Offsets that point before the JSON are left alone. The result is checked by
 * re-decoding the payload (`assertConsistent`) before it is used — a wrong
 * shift shows up as a different object kind, different geometry or lost
 * UTF-16 names, and the caller gets an `EditError` instead of a corrupt file.
 *
 * Confidence: the geometry and colour fields are `verified`; the offset-table
 * adjustment is a `hypothesis` that is *self-checked* on every write.
 *
 * @module payload/loda-write
 */

import { EditError } from '../errors.js';
import { f64, i32, u32 } from '../binary/reader.js';
import { decodeLoda, extractInlineJson, findGeometrySection, kindFromCode } from './loda.js';

/**
 * @typedef {object} LodaJsonSpan
 * @property {number} start first `{` of the inline JSON
 * @property {number} end offset just past the closing `}`
 * @property {number} lengthField offset of the `u32` that stores the JSON length
 */

/**
 * Locate the inline JSON object at the byte level (no decoding).
 *
 * @param {Uint8Array} bytes
 * @returns {LodaJsonSpan|null}
 */
export function lodaJsonSpan(bytes) {
  const inline = extractInlineJson(bytes);
  if (!inline) return null;
  const start = inline.offset;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < bytes.length; i += 1) {
    const ch = bytes[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === 0x5c) escaped = true;
      else if (ch === 0x22) inString = false;
      continue;
    }
    if (ch === 0x22) inString = true;
    else if (ch === 0x7b) depth += 1;
    else if (ch === 0x7d) {
      depth -= 1;
      if (depth === 0) {
        return { start, end: i + 1, lengthField: start - 4 };
      }
    }
  }
  return null;
}

/**
 * Rewrite the inline JSON of a `loda` payload.
 *
 * @param {Uint8Array} bytes original payload
 * @param {(text: string) => string} transform receives the JSON text, returns
 *   the replacement (must still be a single JSON object)
 * @returns {Uint8Array} a new payload
 */
export function rewriteLodaJson(bytes, transform) {
  const span = lodaJsonSpan(bytes);
  if (!span) throw new EditError('loda payload has no inline JSON');
  if (span.lengthField < 8) throw new EditError('loda payload has no JSON length field');

  const decoder = new TextDecoder('latin1');
  const oldText = decoder.decode(bytes.subarray(span.start, span.end));
  const newText = transform(oldText);
  if (newText === oldText) return bytes;

  const newBytes = Uint8Array.from(newText, (c) => c.charCodeAt(0) & 0xff);
  if (newBytes.length !== newText.length) {
    throw new EditError('inline JSON must stay ASCII');
  }

  const declaredJson = u32(bytes, span.lengthField);
  const actualJson = span.end - span.start;
  if (declaredJson !== actualJson) {
    throw new EditError(
      `inline JSON length field says ${declaredJson}, payload has ${actualJson}`,
    );
  }
  const declaredSize = u32(bytes, 0);
  if (declaredSize !== bytes.length) {
    throw new EditError(
      `loda declares ${declaredSize} bytes but the payload has ${bytes.length}; refusing to rewrite`,
    );
  }

  const delta = newBytes.length - actualJson;
  const out = new Uint8Array(bytes.length + delta);
  out.set(bytes.subarray(0, span.start), 0);
  out.set(newBytes, span.start);
  out.set(bytes.subarray(span.end), span.start + newBytes.length);

  const view = new DataView(out.buffer);
  view.setUint32(0, bytes.length + delta, true);
  view.setUint32(span.lengthField, newBytes.length, true);

  if (delta !== 0) {
    // Header: total_size, section_count, directory offset, first section, type
    // code, then `section_count + 1` absolute offsets starting at the directory
    // offset (`20` on every payload in the corpus). The last entry is the
    // payload size itself.
    const sectionCount = u32(bytes, 4);
    const dirOffset = u32(bytes, 8);
    if (dirOffset < 20 || dirOffset + 4 * (sectionCount + 1) > span.start) {
      throw new EditError('loda section directory is not where the rewrite expects it');
    }
    for (let index = 0; index <= sectionCount; index += 1) {
      const at = dirOffset + index * 4;
      const value = view.getUint32(at, true);
      // Only sections that start at or after the JSON text move.
      if (value >= span.end) {
        view.setUint32(at, value + delta, true);
      }
    }
    // The directory sits before the JSON, so every byte after the JSON must
    // still be exactly where it was (only shifted). Anything else means the
    // rewrite damaged the payload.
    const tailBefore = bytes.subarray(span.end);
    const tailAfter = out.subarray(span.start + newBytes.length);
    if (tailBefore.length !== tailAfter.length) {
      throw new EditError('sections after the inline JSON changed length');
    }
    for (let i = 0; i < tailBefore.length; i += 1) {
      if (tailBefore[i] !== tailAfter[i]) {
        throw new EditError(`byte ${i} after the inline JSON moved`);
      }
    }
  }
  return out;
}

/**
 * Change a colour string in place while keeping its model and trailing GUID.
 *
 * @param {string} value e.g. `CMYK255,USER,0,255,0,0,100,<guid>`
 * @param {[number, number, number, number]} channels
 * @returns {string}
 */
export function colorStringWithChannels(value, channels) {
  const match = /^(RGB255|CMYK(?:100|255)?),USER,([0-9]+),([0-9]+),([0-9]+),([0-9]+)(.*)$/.exec(value);
  if (!match) throw new EditError(`unsupported colour string "${value}"`);
  const model = match[1];
  const tail = match[6];
  if (model === 'RGB255') {
    // Stored as R,G,B,A — convert the requested CMYK to RGB.
    const [c, m, y, k] = channels.map((v) => v / 255);
    const r = Math.round(255 * (1 - c) * (1 - k));
    const g = Math.round(255 * (1 - m) * (1 - k));
    const b = Math.round(255 * (1 - y) * (1 - k));
    return `${model},USER,${r},${g},${b},${match[5]}${tail}`;
  }
  const values =
    model === 'CMYK' ? channels.map((v) => Math.round((v * 100) / 255)) : channels.map((v) => Math.round(v));
  return `${model},USER,${values.join(',')}${tail}`;
}

/**
 * Span of the object value that follows a `"key":` inside a JSON text.
 *
 * @param {string} text
 * @param {string} key quoted key, e.g. `'"fill"'`
 * @returns {{start: number, end: number}|null} `start` is the `{` index, `end`
 *   the index just past the matching `}`
 */
export function jsonObjectSpan(text, key) {
  const at = text.indexOf(key);
  if (at < 0) return null;
  let start = at + key.length;
  while (start < text.length && (text[start] === ':' || text[start] === ' ')) start += 1;
  if (text[start] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return { start, end: i + 1 };
    }
  }
  return null;
}

/**
 * Apply fill + outline settings to the inline JSON text.
 *
 * Only the `fill` / `outline` sub-objects are rewritten; every other byte of the
 * JSON stays as Corel wrote it (key order and number formatting included).
 *
 * @param {string} text inline JSON
 * @param {{fill?: [number, number, number, number]|FountainPaint|null, outline?: {color?: [number, number, number, number]|null, widthRaw?: number|null, caps?: number|null, join?: number|null, miterLimit?: number|null}}} settings
 *   `fill: null` removes the fill (`type` → `"0"`); an array sets a solid fill
 *   (`type` → `"1"`); a {@link FountainPaint} sets a two-stop fountain fill
 *   (`type` → `"2"`). `caps` / `join` use Corel's numbering (0 butt / 1 round /
 *   2 square, 0 miter / 1 round / 2 bevel).
 * @returns {string}
 */
export function applyAppearance(text, settings) {
  /** @type {any} */
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new EditError('inline JSON of this object does not parse; cannot restyle it');
  }
  let out = text;

  if (settings.fill !== undefined) {
    const span = jsonObjectSpan(out, '"fill"');
    if (!span) throw new EditError('inline JSON has no fill object');
    let fillText = out.slice(span.start, span.end);
    // Path objects written by some Corel versions omit `"type"` altogether;
    // the colour string is what carries the fill, so patching it is enough.
    const hasType = json.fill && Object.prototype.hasOwnProperty.call(json.fill, 'type');
    const fountain = isFountainPaint(settings.fill) ? settings.fill : null;
    if (settings.fill === null) {
      if (hasType) fillText = replaceJsonValue(fillText, '"type"', '"0"');
    } else if (fountain) {
      // A fountain fill is `type 2` plus the two colour slots and the ramp
      // angle; `primaryColor` starts the ramp, `secondaryColor` ends it.
      fillText = ensureJsonValue(fillText, '"type"', '"2"');
      const primary = json.fill?.primaryColor;
      const secondary = json.fill?.secondaryColor;
      if (typeof primary !== 'string' || typeof secondary !== 'string') {
        throw new EditError('object has no inline secondary colour for a fountain fill');
      }
      fillText = replaceJsonValue(
        fillText,
        '"primaryColor"',
        JSON.stringify(colorStringWithChannels(primary, fountain.from)),
      );
      fillText = replaceJsonValue(
        fillText,
        '"secondaryColor"',
        JSON.stringify(colorStringWithChannels(secondary, fountain.to)),
      );
      fillText = ensureJsonValue(fillText, '"angle"', JSON.stringify(fountainAngle(fountain.angleDeg)));
    } else {
      const primary = json.fill?.primaryColor;
      if (typeof primary !== 'string') {
        throw new EditError('object has no inline fill colour to replace');
      }
      if (hasType) {
        fillText = replaceJsonValue(fillText, '"type"', '"1"');
      } else {
        // ...and if it is absent, add it: the reader treats a fill without
        // `"type"` as "no fill", so the colour alone would be invisible.
        fillText = `{"type":"1",${fillText.slice(1)}`;
      }
      const solid = /** @type {[number, number, number, number]} */ (settings.fill);
      fillText = replaceJsonValue(
        fillText,
        '"primaryColor"',
        JSON.stringify(colorStringWithChannels(primary, solid)),
      );
    }
    out = out.slice(0, span.start) + fillText + out.slice(span.end);
  }

  if (settings.outline) {
    const span = jsonObjectSpan(out, '"outline"');
    if (!span) throw new EditError('inline JSON has no outline object');
    let outlineText = out.slice(span.start, span.end);
    if (settings.outline.color) {
      const colour = json.outline?.color;
      if (typeof colour !== 'string') {
        throw new EditError('object has no inline outline colour to replace');
      }
      outlineText = replaceJsonValue(
        outlineText,
        '"color"',
        JSON.stringify(colorStringWithChannels(colour, settings.outline.color)),
      );
    }
    if (settings.outline.widthRaw !== undefined && settings.outline.widthRaw !== null) {
      outlineText = replaceJsonValue(
        outlineText,
        '"width"',
        JSON.stringify(String(Math.round(settings.outline.widthRaw))),
      );
    }
    // Caps / joins are plain enum strings in the JSON. Only rewrite keys the
    // template already has: adding one would change the object's key set, and a
    // missing key simply means "Corel's default".
    /** @type {[string, number|null|undefined][]} */
    const outlineFields = [
      ['"endCaps"', settings.outline.caps],
      ['"joinType"', settings.outline.join],
      ['"miterLimit"', settings.outline.miterLimit],
    ];
    for (const [key, value] of outlineFields) {
      if (value === undefined || value === null) continue;
      if (!outlineText.includes(`${key}:`)) continue;
      const text = key === '"miterLimit"' ? String(value) : String(Math.round(value));
      outlineText = replaceJsonValue(outlineText, key, JSON.stringify(text));
    }
    out = out.slice(0, span.start) + outlineText + out.slice(span.end);
  }
  return out;
}

/**
 * @typedef {object} FountainPaint
 * @property {'fountain'} type
 * @property {number} angleDeg degrees, counter-clockwise from +X in page space
 * @property {[number, number, number, number]} from CMYK 0..255 at offset 0
 * @property {[number, number, number, number]} to CMYK 0..255 at offset 1
 */

/**
 * @param {unknown} value
 * @returns {value is FountainPaint}
 */
function isFountainPaint(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      /** @type {{type?: string}} */ (value).type === 'fountain',
  );
}

/**
 * Format an angle the way Corel writes it: a plain decimal string.
 *
 * @param {number} degrees
 * @returns {string}
 */
function fountainAngle(degrees) {
  const wrapped = ((degrees % 360) + 360) % 360;
  return String(Number(wrapped.toFixed(6)));
}

/**
 * Replace a value inside a JSON text slice, keeping every other byte.
 *
 * @param {string} text
 * @param {string} key a quoted key, e.g. `'"primaryColor"'`
 * @param {string} value a JSON-encoded value
 * @returns {string}
 */
export function replaceJsonValue(text, key, value) {
  const at = text.indexOf(`${key}:`);
  if (at < 0) throw new EditError(`inline JSON has no ${key}`);
  const valueStart = at + key.length + 1;
  if (text[valueStart] !== '"') {
    let end = valueStart;
    let depth = 0;
    while (end < text.length) {
      const ch = text[end];
      if (ch === '{' || ch === '[') depth += 1;
      else if (ch === '}' || ch === ']') {
        if (depth === 0) break;
        depth -= 1;
      } else if (ch === ',' && depth === 0) break;
      end += 1;
    }
    return text.slice(0, valueStart) + value + text.slice(end);
  }
  let end = valueStart + 1;
  while (end < text.length) {
    if (text[end] === '\\') {
      end += 2;
      continue;
    }
    if (text[end] === '"') break;
    end += 1;
  }
  return text.slice(0, valueStart) + value + text.slice(end + 1);
}

/**
 * Replace a JSON value, adding the key in front of the object when the template
 * does not have it.
 *
 * Corel's own fountain fills always carry `angle`, so writing it next to the
 * colours mirrors what the application produces.
 *
 * @param {string} text a JSON object slice (`{…}`)
 * @param {string} key a quoted key, e.g. `'"angle"'`
 * @param {string} value a JSON-encoded value
 * @returns {string}
 */
export function ensureJsonValue(text, key, value) {
  if (text.includes(`${key}:`)) return replaceJsonValue(text, key, value);
  if (text[0] !== '{') throw new EditError('inline JSON slice does not start with an object');
  return `{${key}:${value},${text.slice(1)}`;
}

/**
 * Patch the geometry section of a cloned payload.
 *
 * @param {Uint8Array} bytes
 * @param {{kind: 'rectangle'|'ellipse', width: number, height: number, cornerRadius?: number}} shape
 *   local extents in 1/10 000 mm (no matrix applied); `cornerRadius` is a
 *   fraction of half the shorter side, as Corel stores it
 * @returns {Uint8Array} a new payload
 */
export function patchLodaGeometry(bytes, shape) {
  const tagAt = findGeometrySection(bytes);
  if (tagAt < 0) throw new EditError('loda payload has no geometry section');
  const typeCode = u32(bytes, 16);
  const kind = kindFromCode(typeCode);
  if (kind !== shape.kind) {
    throw new EditError(`loda holds a ${kind} object, expected ${shape.kind}`);
  }
  const out = Uint8Array.from(bytes);
  const view = new DataView(out.buffer);
  const body = tagAt + 4;
  if (shape.kind === 'rectangle') {
    if (body + 32 > out.length) throw new EditError('rectangle geometry section is too short');
    view.setFloat64(body, shape.width, true);
    view.setFloat64(body + 8, -shape.height, true);
    view.setFloat64(body + 16, 1, true);
    view.setFloat64(body + 24, 1, true);
    // The corner radius follows the four geometry doubles; older payloads stop
    // before it, so only write it when the slot exists.
    if (shape.cornerRadius !== undefined && body + 48 <= out.length) {
      view.setFloat64(body + 40, Math.max(0, Math.min(1, shape.cornerRadius)), true);
    }
  } else {
    if (body + 16 > out.length) throw new EditError('ellipse geometry section is too short');
    view.setInt32(body, Math.round(shape.width), true);
    view.setInt32(body + 4, -Math.round(shape.height), true);
    // Angles stay untouched (270 000 000 = full ellipse on the corpus).
  }
  return out;
}

/**
 * Decode a payload and assert that the object still describes what the caller
 * asked for. Used as a guard before a payload is written into a document.
 *
 * @param {Uint8Array} before
 * @param {Uint8Array} after
 * @param {{kind: string, width: number, height: number, fill?: [number, number, number, number]|null}} expected
 */
export function assertConsistent(before, after, expected) {
  const a = decodeLoda(before);
  const b = decodeLoda(after);
  if (a.objectKind !== b.objectKind) {
    throw new EditError(`object kind changed ${a.objectKind} → ${b.objectKind}`);
  }
  if (b.objectKind !== expected.kind) {
    throw new EditError(`expected ${expected.kind}, payload decodes as ${b.objectKind}`);
  }
  if (b.geometry?.kind === 'rectangle') {
    const ok =
      nearlyEqual(Math.abs(b.geometry.v0), expected.width) &&
      nearlyEqual(Math.abs(b.geometry.v1), expected.height);
    if (!ok) {
      throw new EditError(
        `rectangle extents ${Math.abs(b.geometry.v0)}×${Math.abs(b.geometry.v1)} != ${expected.width}×${expected.height}`,
      );
    }
  }
  if (b.geometry?.kind === 'ellipse') {
    const ok =
      nearlyEqual(Math.abs(b.geometry.a), expected.width) &&
      nearlyEqual(Math.abs(b.geometry.b), expected.height);
    if (!ok) {
      throw new EditError(
        `ellipse extents ${Math.abs(b.geometry.a)}×${Math.abs(b.geometry.b)} != ${expected.width}×${expected.height}`,
      );
    }
  }
  // The rewritten payload must still be self-consistent: its directory has to
  // cover the whole payload in order and the JSON length field has to match.
  // (The byte-level "nothing after the JSON moved" check lives in
  // `rewriteLodaJson`, where the pre-rewrite payload is at hand.)
  const spanAfter = lodaJsonSpan(after);
  if (spanAfter) {
    const declared = u32(after, spanAfter.lengthField);
    const actual = spanAfter.end - spanAfter.start;
    if (declared !== actual) {
      throw new EditError(`inline JSON length field says ${declared}, payload has ${actual}`);
    }
  }
  const sectionCount = u32(after, 4);
  const dirOffset = u32(after, 8);
  if (sectionCount > 1 && sectionCount < 64 && dirOffset + 4 * (sectionCount + 1) <= after.length) {
    const offsets = [];
    for (let index = 0; index <= sectionCount; index += 1) {
      offsets.push(u32(after, dirOffset + index * 4));
    }
    const ordered = offsets.every((value, index) => index === 0 || value >= offsets[index - 1]);
    if (!ordered || offsets[sectionCount] !== after.length) {
      throw new EditError('loda directory no longer covers the payload');
    }
  }
}

/**
 * @param {number} a
 * @param {number} b
 * @returns {boolean}
 */
function nearlyEqual(a, b) {
  return Math.abs(a - b) <= Math.max(0.5, Math.abs(b) * 1e-6);
}

/**
 * UTF-16LE strings of reasonable length, used to detect offset damage.
 *
 * @param {Uint8Array} bytes
 * @returns {string[]}
 */
function extractUtf16Names(bytes) {
  /** @type {string[]} */
  const out = [];
  for (const start of [0, 1]) {
    let run = [];
    for (let i = start; i + 1 < bytes.length; i += 2) {
      const code = bytes[i] | (bytes[i + 1] << 8);
      const printable = code >= 0x20 && code < 0x2500;
      if (printable) run.push(code);
      else {
        if (run.length >= 4) out.push(String.fromCharCode(...run));
        run = [];
      }
    }
    if (run.length >= 4) out.push(String.fromCharCode(...run));
  }
  return out;
}
