/** Bounded reader for the single-frame, single-paragraph modern text subset.
 * Unknown layouts fall back to the legacy decoder; style associations remain
 * partial, and link semantics are not inferred. See docs/CORPUS-RESEARCH.md.
 * @module payload/modern-story
 */

import { cmyk, unitsToPt } from './common.js';

/** @typedef {import('./common.js').CmykColor | {space: 'rgb', r: number, g: number, b: number, spot?: import('./common.js').SpotColorInfo}} TextRunColor */

/** Decode only opaque process colours and full-tint spot alternates.
 * @param {unknown} value
 * @returns {TextRunColor|null}
 */
export function solidTextColor(value) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  const process = raw => {
    const rgb = /^RGB255,USER,(\d{1,3}),(\d{1,3}),(\d{1,3}),100(?:,|$)/i.exec(raw);
    if (rgb) {
      const [r, g, b] = rgb.slice(1).map(Number);
      return r <= 255 && g <= 255 && b <= 255 ? { space: /** @type {const} */ ('rgb'), r, g, b } : null;
    }
    const match = /^(CMYK255|CMYK100|CMYK),USER,(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3}),100(?:,|$)/i.exec(raw);
    if (!match) return null;
    const max = match[1].toUpperCase() === 'CMYK' ? 100 : 255;
    const channels = match.slice(2).map(Number);
    if (channels.some(n => n > max)) return null;
    const scaled = channels.map(n => max === 100 ? Math.round(n * 255 / 100) : n);
    return cmyk(scaled[0], scaled[1], scaled[2], scaled[3]);
  };
  if (!/^SPOT,/i.test(value)) return process(value);
  const match = /^SPOT,([^,]+),(\d+),(\d+),([^,]+),~,([^,]+),(\d+),(.+)$/i.exec(value);
  if (!match || Number(match[3]) !== 100) return null;
  const index = Number(match[2]), count = Number(match[6]);
  if (!Number.isSafeInteger(index) || count < 1 || count > 16) return null;
  const records = match[7].split(',~,');
  if (records.length < count) return null;
  for (const raw of records.slice(0, count)) {
    const alternate = process(raw);
    if (alternate) return { ...alternate, spot: { palette: match[1], index, tint: 100, paletteId: match[4], name: match[5] } };
  }
  return null;
}

/** @typedef {{widthMm: number, color: TextRunColor|null, caps: number, join: number, miterLimit: number, behindFill: boolean}} TextRunStroke */

/** Decode a deliberately narrow solid outline; null means unresolved, not no stroke.
 * @param {any} value
 * @returns {TextRunStroke|null}
 */
export function solidTextStroke(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !/^\d+$/.test(String(value.width ?? ''))) return null;
  const width = Number(value.width);
  if (!Number.isSafeInteger(width) || width > 10000000) return null;
  if (width === 0) return { widthMm: 0, color: null, caps: 0, join: 0, miterLimit: 4, behindFill: false };
  const number = (v, allowed) => /^(0|1|2)$/.test(String(v)) && allowed.includes(Number(v)) ? Number(v) : null;
  const caps = number(value.endCaps, [0, 1, 2]), join = number(value.joinType, [0, 1, 2]);
  const behindFill = value.behindFill === '1' || value.behindFill === 1 ? true : value.behindFill === '0' || value.behindFill === 0 ? false : null;
  const miter = typeof value.miterLimit === 'string' || typeof value.miterLimit === 'number' ? Number(value.miterLimit) : NaN;
  const color = solidTextColor(value.color);
  if (!color || color.spot || caps === null || join === null || behindFill === null || !Number.isFinite(miter) || miter < 1 || miter > 1000) return null;
  // Don't silently render unhandled dash, arrowhead or non-identity outline geometry.
  if (String(value.dashDotSpec ?? '') !== '0' || String(value.dotLength ?? '') !== '0' ||
      !['|0', undefined].includes(value.leftArrow) || !['|0', undefined].includes(value.rightArrow) ||
      String(value.type ?? '0') !== '0' || String(value.scaleWithObject ?? '') !== '1' ||
      String(value.angle ?? '') !== '0' || String(value.justification ?? '') !== '0' ||
      String(value.aspect ?? '') !== '100' || String(value.matrix ?? '') !== '1,0,0,0,1,0') return null;
  return { widthMm: width / 10000, color, caps, join, miterLimit: miter, behindFill };
}

/** @typedef {{coordinateWords: [number, number, number, number], style: {status: 'parsed'|'empty'|'invalid'|'too-large', json: string|null, verticalJustifyRaw: number|null}}} SourceTextFrame */

/** Inspect source data without assigning layout semantics to the coordinate words. */
function inspectSourceTextFrame(bytes, start, styleStart, styleLength, version) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  /** @type {[number, number, number, number]} */
  const coordinateWords = [view.getInt32(start, true), view.getInt32(start + 4, true),
    view.getInt32(start + 8, true), view.getInt32(start + 12, true)];
  /** @type {SourceTextFrame['style']} */
  const style = { status: 'empty', json: null, verticalJustifyRaw: null };
  if (styleLength > 65536) style.status = 'too-large';
  else if (styleLength) {
    try {
      const json = new TextDecoder(version < 1700 ? 'utf-16le' : 'utf-8', { fatal: true })
        .decode(bytes.subarray(styleStart, styleStart + styleLength)).replace(/\0+$/u, '');
      style.json = json;
      const object = JSON.parse(json);
      if (!object || typeof object !== 'object' || Array.isArray(object)) throw new Error('invalid frame style');
      style.status = 'parsed';
      const frame = object.frame;
      if (frame && typeof frame === 'object' && !Array.isArray(frame) && Object.hasOwn(frame, 'v_justify')) {
        const value = frame.v_justify;
        if ((typeof value === 'string' && /^(0|[1-9]\d{0,9})$/u.test(value)) ||
            (typeof value === 'number' && Number.isInteger(value))) {
          const n = Number(value);
          if (n >= 0 && n <= 0xffffffff) style.verticalJustifyRaw = n;
        }
      }
    } catch { style.status = 'invalid'; }
  }
  return { coordinateWords, style };
}

/**
 * @param {Uint8Array} bytes
 * @param {number|null|undefined} version CoreVersion, not the internal text version
 * @returns {{offset: number, length: number, text: string, encoding: 'ascii'|'utf16le'|'mixed', sizeRuns: {text: string, fontSizePt: number}[]|null, styleRuns: {text: string, fontSizePt: number, bold: boolean, italic: boolean}[]|null, familyRuns: {text: string, fontFamily: string}[]|null, colorRuns: {text: string, color: TextRunColor}[]|null, strokeRuns: {text: string, stroke: TextRunStroke}[]|null, underlineRuns: {text: string, underline: boolean}[]|null, sourceFrame: SourceTextFrame|null, sourceParagraphAlignment: 'left'|'center'|'right'|'justify'|'force-justify'|null, artisticAlignment: 'center'|'right'|null, artisticLineSpacingMm: number|null}|null}
 */
export function readModernStory(bytes, version) {
  if (!Number.isInteger(version) || version < 1600 || version > 2600) return null;
  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 0;
    const skip = n => {
      if (!Number.isSafeInteger(n) || n < 0 || n > bytes.length - pos) throw new Error('truncated');
      pos += n;
    };
    const u8 = () => { skip(1); return view.getUint8(pos - 1); };
    const u16 = () => { skip(2); return view.getUint16(pos - 2, true); };
    const u32 = () => { skip(4); return view.getUint32(pos - 4, true); };
    const frame = u32();
    if (frame !== 0 && frame !== 1 && frame !== 0xffffffff) return null;
    skip(37);
    if (u32() !== 1) return null;
    skip(4 + 48);
    if (u32() !== 0) return null;
    skip(8);
    /** @type {SourceTextFrame|null} */
    let sourceFrame = null;
    if (frame === 0) {
      const start = pos; skip(16);
      const length = u32() * (version < 1700 ? 2 : 1);
      const styleStart = pos; skip(length);
      sourceFrame = inspectSourceTextFrame(bytes, start, styleStart, length, version);
    }
    if (u32() !== 1) return null;
    skip(4 + (frame ? 2 : 1));
    const readStyle = () => {
      const length = u32() * (version < 1700 ? 2 : 1);
      if (length > 1024 * 1024) throw new Error('style limit');
      const start = pos; skip(length);
      if (!length) return null;
      const text = new TextDecoder(version < 1700 ? 'utf-16le' : 'utf-8', { fatal: true }).decode(bytes.subarray(start, pos)).replace(/\0+$/u, '');
      const style = JSON.parse(text);
      if (!style || typeof style !== 'object' || Array.isArray(style)) throw new Error('invalid style');
      return style;
    };
    const sizeOf = style => {
      const value = style?.character?.latin?.size;
      if ((typeof value !== 'string' && typeof value !== 'number') || !/^\d+$/.test(String(value))) return null;
      const size = unitsToPt(Number(value));
      return Number.isFinite(size) && size > 0 && size <= 10000 ? size : null;
    };
    const boolOf = (value, field) => {
      if (field === 'italic') return value === '1' || value === 1 ? true : value === '0' || value === 0 ? false : null;
      if ((typeof value !== 'string' && typeof value !== 'number') || !/^\d+$/.test(String(value))) return null;
      const n = Number(value);
      return Number.isSafeInteger(n) && n <= 65535 ? n >= 1024 : null;
    };
    const baseStyle = readStyle();
    // Artistic text only: the transformed origin is an alignment point in the
    // observed simple LTR subset. Frames, indentation and complex paragraph
    // overrides remain unaligned until their layout is independently resolved.
    const paragraph = baseStyle?.paragraph;
    // Explicit source property only. Defaults, style inheritance and paragraph
    // overrides are not resolved; this must not be used as frame layout.
    /** @type {'left'|'center'|'right'|'justify'|'force-justify'|null} */
    let sourceParagraphAlignment = null;
    if (paragraph && typeof paragraph === 'object' && !Array.isArray(paragraph)) {
      const value = paragraph.justify;
      if (value === 1 || value === '1') sourceParagraphAlignment = 'left';
      else if (value === 2 || value === '2') sourceParagraphAlignment = 'center';
      else if (value === 3 || value === '3') sourceParagraphAlignment = 'right';
      else if (value === 4 || value === '4') sourceParagraphAlignment = 'justify';
      else if (value === 5 || value === '5') sourceParagraphAlignment = 'force-justify';
    }
    const zeroOrMissing = value => value == null || value === '0' || value === 0;
    /** @type {'center'|'right'|null} */
    let artisticAlignment = frame === 0xffffffff && paragraph && typeof paragraph === 'object' && !Array.isArray(paragraph) &&
      ['RTL', 'firstLineIndent', 'restOfLinesIndent', 'leftMargin', 'rightMargin', 'hangingIndent'].every(key => zeroOrMissing(paragraph[key]))
      ? (paragraph.justify === '2' || paragraph.justify === 2 ? 'center' : paragraph.justify === '3' || paragraph.justify === 3 ? 'right' : null)
      : null;
    const lineRaw = paragraph?.interLineSpacing;
    /** @type {number|null} */
    let artisticLineSpacingMm = frame === 0xffffffff && (paragraph?.spacingMethod === '1' || paragraph?.spacingMethod === 1) &&
      (typeof lineRaw === 'string' || typeof lineRaw === 'number') && /^\d+$/.test(String(lineRaw)) &&
      Number.isSafeInteger(Number(lineRaw)) && Number(lineRaw) > 0 && Number(lineRaw) <= 10000000
      ? Number(lineRaw) / 10000 : null;
    const baseSize = sizeOf(baseStyle);
    const baseBold = boolOf(baseStyle?.character?.latin?.weight, 'weight');
    const baseItalic = boolOf(baseStyle?.character?.latin?.italic, 'italic');
    // Only the no-underline and simple underline values are corroborated.
    const underlineOf = value => value === '1' || value === 1 ? true : value === '0' || value === 0 ? false : null;
    const baseUnderline = underlineOf(baseStyle?.character?.latin?.underline);
    const familyOf = value => typeof value === 'string' && value.length <= 256 && value.trim() &&
      !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value) ? value.trim() : null;
    const baseFamily = familyOf(baseStyle?.character?.latin?.font);
    // Only opaque solid fills are resolved. A spot uses an explicitly tagged
    // process alternate at full tint; other tints remain unresolved.
    const solidFill = fill => {
      if (!fill || typeof fill !== 'object' || (fill.type !== '1' && fill.type !== 1)) return null;
      return solidTextColor(fill.primaryColor);
    };
    const baseColor = solidFill(baseStyle?.character?.fill);
    const baseStroke = solidTextStroke(baseStyle?.character?.outline);
    const runs = u32();
    /** @type {(number|null)[]} */
    const runSizes = [];
    /** @type {{bold: boolean|null, italic: boolean|null}[]} */
    const runFaces = [];
    /** @type {(boolean|null)[]} */
    const runUnderlines = [];
    /** @type {(string|null)[]} */
    const runFamilies = [];
    /** @type {(TextRunColor|null)[]} */
    const runColors = [];
    /** @type {(TextRunStroke|null)[]} */
    const runStrokes = [];
    if (runs > 4096 || runs > Math.floor((bytes.length - pos) / 6)) return null;
    for (let i = 0; i < runs; i++) {
      u16(); const flags1 = u16(), flags2 = u16();
      // A narrow Corel X7 case contains a length-prefixed UTF-8 field before
      // the language field. Static analysis associates it with HotLink; we
      // do not export links or infer its meaning. Other versions/layouts stay
      // on the fallback path until the version mapping is independently known.
      if (flags2 & ~0xbef5) return null;
      if (flags2 & 1) {
        if (version !== 1700 || bytes.length < 24 || view.getUint32(20, true) !== 13 || !(flags2 & 4)) return null;
        const length = u32();
        if (length > 4096) return null;
        const start = pos; skip(length);
        const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(start, pos));
        if (value.includes('\0')) return null;
      }
      if (flags2 & 4) { const length = u32(); if (length > 524288) return null; skip(length * 2); }
      const override = flags1 || (flags2 & 4) ? readStyle() : null;
      if (override && Object.hasOwn(override, 'paragraph')) { sourceParagraphAlignment = null; artisticAlignment = null; artisticLineSpacingMm = null; }
      const latin = override?.character?.latin;
      const overrideSize = latin?.size;
      runSizes.push(overrideSize == null ? baseSize : sizeOf(override));
      runFaces.push({ bold: latin?.weight == null ? baseBold : boolOf(latin.weight, 'weight'),
        italic: latin?.italic == null ? baseItalic : boolOf(latin.italic, 'italic') });
      runFamilies.push(latin?.font == null ? baseFamily : familyOf(latin.font));
      runUnderlines.push(latin?.underline == null ? baseUnderline : underlineOf(latin.underline));
      const character = override?.character;
      runColors.push(character && Object.hasOwn(character, 'fill') ? solidFill(character.fill) : baseColor);
      runStrokes.push(character && Object.hasOwn(character, 'outline') ? solidTextStroke(character.outline) : baseStroke);
    }
    const count = u32();
    if (count > 100000 || count > Math.floor((bytes.length - pos) / 8)) return null;
    const descriptors = pos;
    skip(count * 8);
    const offset = pos, length = u32();
    const textStart = pos;
    skip(length);
    if (u8() !== 0) return null;
    // Do not interpret an unknown suffix as padding.
    for (let i = pos; i < bytes.length; i++) if (bytes[i] !== 0) return null;
    const utf16 = new Uint8Array(count * 2);
    let p = textStart, single = false, wide = false;
    for (let i = 0; i < count; i++) {
      const width = (view.getUint32(descriptors + i * 8, true) & 1) ? 2 : 1;
      if (p + width > textStart + length || (width === 1 && bytes[p] > 0x7f)) return null;
      utf16[i * 2] = bytes[p++];
      if (width === 2) { utf16[i * 2 + 1] = bytes[p++]; wide = true; } else single = true;
    }
    if (p !== textStart + length) return null;
    const text = new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true }).decode(utf16);
    if (!text || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u.test(text)) return null;
    // Avoid inferring text direction for scripts or bidi controls we do not
    // lay out. Tabs likewise require tab-stop layout, not an SVG anchor.
    if (/[^\x20-\x7e\u00a0-\u024f\u2010-\u2027\u2030-\u205e\r\n]/u.test(text)) artisticAlignment = null;
    // Only ordinary nonempty single-break lines are corroborated. Blank lines,
    // CRLF and tabs need separate paragraph/tab-stop semantics.
    if (!/[\r\n]/u.test(text) || /^[\r\n]/u.test(text) || /[\r\n]$/u.test(text) || /[\r\n]{2}|\t/u.test(text)) artisticLineSpacingMm = null;
    // Descriptor keys index run records; preserve non-monotonic and repeated
    // runs. Reject unknown sizes and boundaries that split a surrogate pair.
    /** @type {{text: string, fontSizePt: number}[]|null} */
    let sizeRuns = [];
    let start = 0, previous = -1;
    for (let i = 0; i < count; i++) {
      const key = (view.getUint32(descriptors + i * 8, true) >>> 16) & 0xfe;
      const size = runSizes[key / 2];
      if (size == null) { sizeRuns = null; artisticLineSpacingMm = null; break; }
      if (size !== previous) {
        if (i && text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff &&
            text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff) { sizeRuns = null; break; }
        if (i) sizeRuns.push({ text: text.slice(start, i), fontSizePt: previous });
        start = i; previous = size;
        if (sizeRuns.length >= 4096) { sizeRuns = null; break; }
      }
    }
    if (sizeRuns) {
      sizeRuns.push({ text: text.slice(start), fontSizePt: previous });
      if (sizeRuns.length < 2) sizeRuns = null;
    }
    /** @type {{text: string, fontSizePt: number, bold: boolean, italic: boolean}[]|null} */
    let styleRuns = [];
    let styleStart = 0;
    /** @type {{fontSizePt: number, bold: boolean, italic: boolean}|null} */
    let previousStyle = null;
    for (let i = 0; i < count; i++) {
      const key = (view.getUint32(descriptors + i * 8, true) >>> 16) & 0xfe;
      const fontSizePt = runSizes[key / 2], face = runFaces[key / 2];
      if (fontSizePt == null || face?.bold == null || face?.italic == null) { styleRuns = null; break; }
      if (!previousStyle || previousStyle.fontSizePt !== fontSizePt || previousStyle.bold !== face.bold || previousStyle.italic !== face.italic) {
        if (i && text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff &&
            text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff) { styleRuns = null; break; }
        if (previousStyle) styleRuns.push({ text: text.slice(styleStart, i), ...previousStyle });
        styleStart = i;
        previousStyle = { fontSizePt, bold: face.bold, italic: face.italic };
        if (styleRuns.length >= 4096) { styleRuns = null; break; }
      }
    }
    if (styleRuns && previousStyle) {
      styleRuns.push({ text: text.slice(styleStart), ...previousStyle });
      if (styleRuns.length < 2) styleRuns = null;
    }
    /** @type {{text: string, fontFamily: string}[]|null} */
    let familyRuns = [];
    let familyStart = 0, previousFamily = null;
    for (let i = 0; i < count; i++) {
      const key = (view.getUint32(descriptors + i * 8, true) >>> 16) & 0xfe;
      const family = runFamilies[key / 2];
      if (family == null) { familyRuns = null; break; }
      if (family !== previousFamily) {
        if (i && text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff &&
            text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff) { familyRuns = null; break; }
        if (previousFamily !== null) familyRuns.push({ text: text.slice(familyStart, i), fontFamily: previousFamily });
        familyStart = i; previousFamily = family;
        if (familyRuns.length >= 4096) { familyRuns = null; break; }
      }
    }
    if (familyRuns && previousFamily !== null) {
      familyRuns.push({ text: text.slice(familyStart), fontFamily: previousFamily });
      if (familyRuns.length === 1 && previousFamily === baseFamily) familyRuns = null;
    }
    const runColorKeys = runColors.map(color => color ? JSON.stringify(color) : null);
    /** @type {{text: string, color: TextRunColor}[]|null} */
    let colorRuns = [];
    let colorStart = 0, previousColorKey = null;
    /** @type {TextRunColor|null} */
    let previousColor = null;
    for (let i = 0; i < count; i++) {
      const key = (view.getUint32(descriptors + i * 8, true) >>> 16) & 0xfe;
      const color = runColors[key / 2];
      if (!color) { colorRuns = null; break; }
      const colorKey = runColorKeys[key / 2];
      if (colorKey !== previousColorKey) {
        if (i && text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff &&
            text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff) { colorRuns = null; break; }
        if (previousColor) colorRuns.push({ text: text.slice(colorStart, i), color: previousColor });
        colorStart = i; previousColor = color; previousColorKey = colorKey;
        if (colorRuns.length >= 4096) { colorRuns = null; break; }
      }
    }
    if (colorRuns && previousColor) {
      colorRuns.push({ text: text.slice(colorStart), color: previousColor });
      // Even a uniform story colour may differ from the object's loda fill.
      // In particular, every descriptor can select an override of the base.
      // Keep it so rendering does not silently substitute an unrelated fill.
    }
    const strokeKeys = runStrokes.map(stroke => stroke ? JSON.stringify(stroke) : null);
    /** @type {{text: string, stroke: TextRunStroke}[]|null} */
    let strokeRuns = [];
    let strokeStart = 0, previousStrokeKey = null;
    /** @type {TextRunStroke|null} */
    let previousStroke = null;
    for (let i = 0; i < count; i++) {
      const key = (view.getUint32(descriptors + i * 8, true) >>> 16) & 0xfe;
      const stroke = runStrokes[key / 2], strokeKey = strokeKeys[key / 2];
      if (!stroke) { strokeRuns = null; break; }
      if (strokeKey !== previousStrokeKey) {
        if (i && text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff &&
            text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff) { strokeRuns = null; break; }
        if (previousStroke) strokeRuns.push({ text: text.slice(strokeStart, i), stroke: previousStroke });
        strokeStart = i; previousStroke = stroke; previousStrokeKey = strokeKey;
        if (strokeRuns.length >= 4096) { strokeRuns = null; break; }
      }
    }
    if (strokeRuns && previousStroke) strokeRuns.push({ text: text.slice(strokeStart), stroke: previousStroke });
    /** @type {{text: string, underline: boolean}[]|null} */
    let underlineRuns = [];
    let underlineStart = 0;
    /** @type {boolean|null} */
    let previousUnderline = null;
    for (let i = 0; i < count; i++) {
      const key = (view.getUint32(descriptors + i * 8, true) >>> 16) & 0xfe;
      const underline = runUnderlines[key / 2];
      if (underline == null) { underlineRuns = null; break; }
      if (underline !== previousUnderline) {
        if (i && text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff &&
            text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff) { underlineRuns = null; break; }
        if (previousUnderline !== null) underlineRuns.push({ text: text.slice(underlineStart, i), underline: previousUnderline });
        underlineStart = i; previousUnderline = underline;
        if (underlineRuns.length >= 4096) { underlineRuns = null; break; }
      }
    }
    if (underlineRuns && previousUnderline !== null) {
      underlineRuns.push({ text: text.slice(underlineStart), underline: previousUnderline });
      if (underlineRuns.length === 1 && !previousUnderline) underlineRuns = null;
    }
    return { offset, length, text, encoding: single && wide ? 'mixed' : wide ? 'utf16le' : 'ascii', sizeRuns, styleRuns, familyRuns, colorRuns, strokeRuns, underlineRuns, sourceFrame, sourceParagraphAlignment, artisticAlignment, artisticLineSpacingMm };
  } catch {
    return null;
  }
}
