/** Bounded reader for the single-frame, single-paragraph modern text subset.
 * Unknown layouts fall back to the legacy decoder; style associations remain
 * partial, and link semantics are not inferred. See docs/CORPUS-RESEARCH.md.
 * @module payload/modern-story
 */

import { unitsToPt } from './common.js';

/**
 * @param {Uint8Array} bytes
 * @param {number|null|undefined} version CoreVersion, not the internal text version
 * @returns {{offset: number, length: number, text: string, encoding: 'ascii'|'utf16le'|'mixed', sizeRuns: {text: string, fontSizePt: number}[]|null, styleRuns: {text: string, fontSizePt: number, bold: boolean, italic: boolean}[]|null, familyRuns: {text: string, fontFamily: string}[]|null, colorRuns: {text: string, color: {space: 'rgb', r: number, g: number, b: number}}[]|null}|null}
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
    if (frame === 0) { skip(16); const length = u32(); skip(length * (version < 1700 ? 2 : 1)); }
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
    const baseSize = sizeOf(baseStyle);
    const baseBold = boolOf(baseStyle?.character?.latin?.weight, 'weight');
    const baseItalic = boolOf(baseStyle?.character?.latin?.italic, 'italic');
    const familyOf = value => typeof value === 'string' && value.length <= 256 && value.trim() &&
      !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value) ? value.trim() : null;
    const baseFamily = familyOf(baseStyle?.character?.latin?.font);
    // Only opaque, solid RGB255 is currently resolved. Spot, CMYK, gradient,
    // absent and malformed fills remain distinct from an inherited fill.
    const rgbFill = fill => {
      if (!fill || typeof fill !== 'object' || (fill.type !== '1' && fill.type !== 1) || typeof fill.primaryColor !== 'string') return null;
      const match = /^RGB255,USER,(\d{1,3}),(\d{1,3}),(\d{1,3}),100(?:,|$)/i.exec(fill.primaryColor);
      if (!match) return null;
      const [r, g, b] = match.slice(1).map(Number);
      return r <= 255 && g <= 255 && b <= 255 ? { space: /** @type {const} */ ('rgb'), r, g, b } : null;
    };
    const baseColor = rgbFill(baseStyle?.character?.fill);
    const runs = u32();
    /** @type {(number|null)[]} */
    const runSizes = [];
    /** @type {{bold: boolean|null, italic: boolean|null}[]} */
    const runFaces = [];
    /** @type {(string|null)[]} */
    const runFamilies = [];
    /** @type {({space: 'rgb', r: number, g: number, b: number}|null)[]} */
    const runColors = [];
    if (runs > 4096 || runs > Math.floor((bytes.length - pos) / 6)) return null;
    for (let i = 0; i < runs; i++) {
      u16(); const flags1 = u16(), flags2 = u16();
      // Only flags observed in structurally parsed corpus records are accepted;
      // bits 0/1 and other unknown bits may introduce additional fields.
      if (flags2 & ~0xbef4) return null;
      if (flags2 & 4) { const length = u32(); if (length > 524288) return null; skip(length * 2); }
      const override = flags1 || (flags2 & 4) ? readStyle() : null;
      const latin = override?.character?.latin;
      const overrideSize = latin?.size;
      runSizes.push(overrideSize == null ? baseSize : sizeOf(override));
      runFaces.push({ bold: latin?.weight == null ? baseBold : boolOf(latin.weight, 'weight'),
        italic: latin?.italic == null ? baseItalic : boolOf(latin.italic, 'italic') });
      runFamilies.push(latin?.font == null ? baseFamily : familyOf(latin.font));
      const character = override?.character;
      runColors.push(character && Object.hasOwn(character, 'fill') ? rgbFill(character.fill) : baseColor);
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
    // Descriptor keys index run records; preserve non-monotonic and repeated
    // runs. Reject unknown sizes and boundaries that split a surrogate pair.
    /** @type {{text: string, fontSizePt: number}[]|null} */
    let sizeRuns = [];
    let start = 0, previous = -1;
    for (let i = 0; i < count; i++) {
      const key = (view.getUint32(descriptors + i * 8, true) >>> 16) & 0xfe;
      const size = runSizes[key / 2];
      if (size == null) { sizeRuns = null; break; }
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
    /** @type {{text: string, color: {space: 'rgb', r: number, g: number, b: number}}[]|null} */
    let colorRuns = [];
    let colorStart = 0;
    /** @type {{space: 'rgb', r: number, g: number, b: number}|null} */
    let previousColor = null;
    for (let i = 0; i < count; i++) {
      const key = (view.getUint32(descriptors + i * 8, true) >>> 16) & 0xfe;
      const color = runColors[key / 2];
      if (!color) { colorRuns = null; break; }
      if (!previousColor || color.r !== previousColor.r || color.g !== previousColor.g || color.b !== previousColor.b) {
        if (i && text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff &&
            text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff) { colorRuns = null; break; }
        if (previousColor) colorRuns.push({ text: text.slice(colorStart, i), color: previousColor });
        colorStart = i; previousColor = color;
        if (colorRuns.length >= 4096) { colorRuns = null; break; }
      }
    }
    if (colorRuns && previousColor) {
      colorRuns.push({ text: text.slice(colorStart), color: previousColor });
      if (colorRuns.length < 2) colorRuns = null;
    }
    return { offset, length, text, encoding: single && wide ? 'mixed' : wide ? 'utf16le' : 'ascii', sizeRuns, styleRuns, familyRuns, colorRuns };
  } catch {
    return null;
  }
}
