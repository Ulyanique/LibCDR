/**
 * `font` — font table record inside `data1.dat`.
 *
 * ```text
 * 0x00  u32    font_id / flags
 * 0x04  u32    name slot size in bytes (usually 64)
 * 0x08  [10]   style bytes
 * 0x12  UTF-16LE family name (slot bytes)
 *       [6]    unknown gap
 *       UTF-16LE script / charset (`Western`, `Japanese`, …)
 *       u32 × 3 unknown triad
 *       UTF-16LE PostScript / full name (`ArialMT`, `MS-Gothic`, …)
 * ```
 *
 * Confidence: **Likely** (multi-sample, structural). The record is preserved
 * verbatim, so untypified fields are never lost.
 *
 * @module payload/font
 */

import { BinaryError } from '../errors.js';
import { u32 } from '../binary/reader.js';
import { readUtf16Slot } from './common.js';

/**
 * @typedef {object} FontPayload
 * @property {number} fontId
 * @property {number} nameSlotBytes
 * @property {number[]} styleBytes
 * @property {string|null} family
 * @property {string|null} script
 * @property {string|null} postscriptName
 * @property {[number, number, number]} unknownTriad
 */

/**
 * @param {Uint8Array} bytes
 * @returns {FontPayload}
 */
export function decodeFont(bytes) {
  if (bytes.length < 32) throw new BinaryError(`font payload too small: ${bytes.length} bytes`);
  const fontId = u32(bytes, 0);
  const nameSlotBytes = u32(bytes, 4);
  if (nameSlotBytes === 0 || nameSlotBytes > 512 || nameSlotBytes % 2 !== 0) {
    throw new BinaryError(`implausible font name slot size ${nameSlotBytes}`);
  }
  if (bytes.length < 18 + nameSlotBytes) {
    throw new BinaryError('font payload truncated before name slot');
  }
  const slot = nameSlotBytes;
  const styleBytes = Array.from(bytes.subarray(8, 18));
  const family = readUtf16Slot(bytes, 18, slot);

  const gap = 6;
  const scriptOffset = 18 + slot + gap;
  const script = bytes.length >= scriptOffset + slot ? readUtf16Slot(bytes, scriptOffset, slot) : null;

  const triadOffset = scriptOffset + slot;
  const unknownTriad = /** @type {[number, number, number]} */ ([0, 0, 0]);
  if (bytes.length >= triadOffset + 12) {
    unknownTriad[0] = u32(bytes, triadOffset);
    unknownTriad[1] = u32(bytes, triadOffset + 4);
    unknownTriad[2] = u32(bytes, triadOffset + 8);
  }

  const psOffset = triadOffset + 12;
  const postscriptName = psOffset < bytes.length ? readUtf16Slot(bytes, psOffset, bytes.length - psOffset) : null;

  return { fontId, nameSlotBytes, styleBytes, family, script, postscriptName, unknownTriad };
}

/**
 * Font family names named by a modern `font/fontTable.dat`.
 *
 * The table is a counted set of records built from length-prefixed
 * UTF-16LE strings (family, style, script, version, PostScript name).
 * The record framing is only partly understood, so this reads the
 * strings tolerantly and keeps the ones that look like families —
 * style words (`Regular`), script names (`Western`) and version
 * strings are furniture, not fonts. Pairing a name with one of the
 * `embed/embeddingN` payloads is deliberately not claimed: the payload
 * framing (and its obfuscation) is still undecoded.
 *
 * @param {Uint8Array} bytes raw `font/fontTable.dat`
 * @returns {string[]} candidate family names, in table order
 */
export function embeddedFontNames(bytes) {
  if (!bytes || bytes.length < 16) return [];
  // The table is a sequence of fields; strings are `u32` unit counts
  // (including the NUL) followed by that many UTF-16LE units, with plain
  // `u32` fields in between. Walk the chain, sliding two bytes at a time
  // whenever a field does not parse as a string, so a record whose
  // framing is not understood yet cannot derail the rest of the table.
  /** @type {string[]} */
  const strings = [];
  let at = 0;
  while (at + 4 <= bytes.length) {
    const count = u32(bytes, at);
    if (count >= 2 && count <= 80 && at + 4 + count * 2 <= bytes.length) {
      let printable = 0;
      let text = '';
      for (let i = 0; i < count; i += 1) {
        const unit = bytes[at + 4 + i * 2] | (bytes[at + 5 + i * 2] << 8);
        if (unit >= 0x20 && unit !== 0x7f) printable += 1;
        text += String.fromCharCode(unit);
      }
      if (text.endsWith('\0') && printable >= count - 1) {
        strings.push(text.slice(0, -1));
        at += 4 + count * 2;
        continue;
      }
    }
    at += 2;
  }
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const names = [];
  for (const raw of strings) {
    const name = raw.trim();
    if (name.length < 2 || name.length > 64) continue;
    if (!/\p{L}/u.test(name)) continue;
    if (/^(regular|bold|italic|oblique|western|eastern|arabic|hebrew|japanese|korean|version\b.*|updated\b.*)$/i.test(name)) continue;
    // The same family appears spaced, hyphenated and as a PostScript
    // name (`Arial Black` / `Arial-Black`) — keep the first spelling.
    const key = name.toLowerCase().replace(/[\s-]+/g, '');
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names;
}
