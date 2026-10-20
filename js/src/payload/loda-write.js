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
    const sectionCount = u32(bytes, 4);
    for (let index = 0; index < sectionCount; index += 1) {
      const at = 8 + index * 4;
      if (at + 4 > span.lengthField) break;
      const value = view.getUint32(at, true);
      // Only sections that live after the JSON text move.
      if (value > span.end) {
        view.setUint32(at, value + delta, true);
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
 * @param {{fill?: [number, number, number, number]|null, outline?: {color?: [number, number, number, number]|null, widthRaw?: number|null}}} settings
 *   `fill: null` removes the solid fill (`type` → `"0"`)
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
    if (settings.fill === null) {
      fillText = replaceJsonValue(fillText, '"type"', '"0"');
    } else {
      const primary = json.fill?.primaryColor;
      if (typeof primary !== 'string') {
        throw new EditError('object has no inline fill colour to replace');
      }
      fillText = replaceJsonValue(fillText, '"type"', '"1"');
      fillText = replaceJsonValue(
        fillText,
        '"primaryColor"',
        JSON.stringify(colorStringWithChannels(primary, settings.fill)),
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
    out = out.slice(0, span.start) + outlineText + out.slice(span.end);
  }
  return out;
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
 * Patch the geometry section of a cloned payload.
 *
 * @param {Uint8Array} bytes
 * @param {{kind: 'rectangle'|'ellipse', width: number, height: number}} shape
 *   local extents in 1/10 000 mm (no matrix applied)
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
  const namesBefore = extractUtf16Names(before);
  const namesAfter = extractUtf16Names(after);
  if (namesBefore.join('\u0000') !== namesAfter.join('\u0000')) {
    throw new EditError('UTF-16 names moved during the JSON rewrite');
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
