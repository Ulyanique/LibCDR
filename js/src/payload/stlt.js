/**
 * `stlt` — style table record.
 *
 * Font size lives at offset 124 as a little-endian `u32` in the same raw units
 * as outline width (`1 pt = 254000 / 72`):
 * `42333 → 12 pt` (`re19`), `127000 → 36 pt` (`re20`).
 *
 * Confidence: **Likely** (two-point differential calibration + corpus check).
 *
 * @module payload/stlt
 */

import { BinaryError } from '../errors.js';
import { u32 } from '../binary/reader.js';
import { unitsToPt } from './common.js';

/** Offset of the font-size field. */
export const STLT_FONT_SIZE_OFFSET = 124;

/**
 * @param {Uint8Array} bytes
 * @returns {{fontSizeRaw: number|null, fontSizePt: number|null, objectId: number|null}}
 */
export function decodeStlt(bytes) {
  if (bytes.length < 128) throw new BinaryError(`stlt payload too small: ${bytes.length} bytes`);
  const raw = u32(bytes, STLT_FONT_SIZE_OFFSET);
  // Plausible text sizes: ~1 pt .. ~300 pt expressed in page units.
  const valid = raw >= 3_000 && raw <= 1_200_000;
  return {
    fontSizeRaw: valid ? raw : null,
    fontSizePt: valid ? unitsToPt(raw) : null,
    objectId: u32(bytes, 0),
  };
}

/**
 * Decode the **text-style records** at the head of a document `stlt`
 * table (the layout req06's ladder calibrates).
 *
 * ```text
 * [u32 'stlt']?            // present when the body comes from a LIST
 * u32 count
 * … header words …
 * count × 60-byte records at offset 124 (+4 behind the magic):
 *   +0  u32 sizeRaw        // 42333 = 12 pt, same units as outline width
 *   +4  u32 sizeRaw        // repeated on the corpus
 *   +8  u32 sizeRaw        // repeated on the corpus
 *   +12 u32 attributeFlags // 64 regular, 128 italic, 4096 bold
 *   +24 u32 recordId
 * ```
 *
 * The records are stored rotated by one: the object whose `spnd` index
 * is `count` uses record 0, so an object maps as `records[spnd % count]`
 * (req06: spnd 1…5 → 14/18/48/24/12 pt, with the italic and bold flags
 * landing on the right objects). One ladder is thin evidence for the
 * rotation, so callers should only use this when the object's own
 * `txsm` character style is unavailable.
 *
 * @param {Uint8Array} bytes document `stlt` payload or `LIST stlt` body
 * @returns {{fontSizePt: number, bold: boolean, italic: boolean}[]}
 */
export function decodeStltTextStyles(bytes) {
  const magic =
    bytes.length >= 4 && bytes[0] === 0x73 && bytes[1] === 0x74 && bytes[2] === 0x6c && bytes[3] === 0x74 ? 4 : 0;
  if (bytes.length < magic + 128) return [];
  const count = u32(bytes, magic);
  if (count < 1 || count > 64) return [];
  /** @type {{fontSizePt: number, bold: boolean, italic: boolean}[]} */
  const records = [];
  for (let i = 0; i < count; i += 1) {
    const at = magic + 124 + i * 60;
    if (at + 16 > bytes.length) break;
    const raw = u32(bytes, at);
    if (raw < 3_000 || raw > 1_200_000) break;
    const flags = u32(bytes, at + 12);
    records.push({
      fontSizePt: unitsToPt(raw),
      bold: (flags & 0x1000) !== 0,
      italic: (flags & 0x80) !== 0,
    });
  }
  return records;
}

/**
 * Patch the font size in place.
 *
 * @param {Uint8Array} bytes
 * @param {number} raw
 */
export function patchStltFontSize(bytes, raw) {
  if (bytes.length < STLT_FONT_SIZE_OFFSET + 4) throw new BinaryError('stlt blob too short');
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(STLT_FONT_SIZE_OFFSET, raw, true);
}

/**
 * Decode the X7 **object-style table** (`LIST stlt` body).
 *
 * The body is not chunk-structured. Reverse-engineered from `tests3.cdr`
 * (and cross-checked on `tests.cdr` / `colorBarR5.cdr`, whose tables have the
 * same layout with different counts):
 *
 * ```
 * 'stlt'  u32 ?  u32 countA
 * countA × 60-byte records:  [recordId, 0, fillId, 0, f64 1.0, zeros…, f64 1.0, 0, 0]
 * u32 countB
 * countB × 12-byte records:  [recordId, 0, outlineId]
 * … other tables (colours, fonts) …
 * named style records:       [styleId, 0, 1, flag, u32 nameLen, UTF-16LE name,
 *                             fillRecordId, outlineRecordId, …]
 * child style records:       [1, styleId, parentId, 0, 0, 0,
 *                             fillRecordId, outlineRecordId]
 * ```
 *
 * A style therefore names a `fild` record and an `outl` record *indirectly*,
 * through the two record tables. A child style inherits from its parent and
 * overrides through its own records (a zero record id inherits that side).
 * In `tests3.cdr` every style-only rectangle resolves this way to
 * “no fill” (the empty `fild`) plus a 0.216 pt black outline — exactly what
 * CorelDRAW draws for them.
 *
 * A second style class follows in 52-byte records marked `2` (the only
 * styles in `tests.cdr`, whose objects are all text). Every object using
 * one also carries direct fill/outline references, so nothing is left
 * unpainted by skipping them; they are accounted for by `styleIds`
 * membership in `diagnostics()` but not decoded here.
 *
 * The Corel 12 writer (`lion.CDR`) stores the head tables compactly: the
 * fill records are the same `[recordId, 0, fillId]` triplets at 12 bytes
 * instead of 60 (its two records map onto the file's empty and black
 * `fild`s, and its child styles then validate). The header does not say
 * which stride a file uses, so both are parsed and the parse that
 * validates into more styles wins. Its tail records are byte-packed
 * rather than word-aligned, so a decoded style also counts as defined
 * for `diagnostics()` even when the brute-force id word set misses it.
 *
 * Confidence: **Likely** (layout verified on three files; every record id
 * referenced by a style was found in its table, and every object style id
 * used by the corpus resolves).
 *
 * @param {Uint8Array} bytes `LIST stlt` body (starting with the `stlt` magic)
 * @returns {Map<number, {name: string|null, fillId: number|null, outlineId: number|null}>}
 */
export function decodeObjectStyleTable(bytes) {
  /** @type {Map<number, {name: string|null, fillId: number|null, outlineId: number|null}>} */
  const empty = new Map();
  if (bytes.length < 12) return empty;
  if (bytes[0] !== 0x73 || bytes[1] !== 0x74 || bytes[2] !== 0x6c || bytes[3] !== 0x74) return empty;
  const countA = u32(bytes, 8);
  // Two writers lay the record tables out differently: X7-era files pad
  // every fill record to 60 bytes, while the Corel 12 writer (`lion.CDR`)
  // stores the same `[recordId, 0, fillId]` triplets packed at 12 bytes.
  // Neither header says which, so parse both and keep whichever validates
  // into more styles — the named/child scans below only accept records
  // whose ids exist in the tables, which makes a wrong stride nearly
  // sterile rather than wrong.
  const wide = parseStyleTables(bytes, countA, 60);
  const compact = parseStyleTables(bytes, countA, 12);
  const wideStyles = wide ? scanStyleTail(bytes, wide) : empty;
  const compactStyles = compact ? scanStyleTail(bytes, compact) : empty;
  return compactStyles.size > wideStyles.size ? compactStyles : wideStyles;
}

/**
 * The two record tables at the head of the style table.
 *
 * @param {Uint8Array} bytes
 * @param {number} countA
 * @param {number} strideA byte size of one fill record (60 or 12)
 * @returns {{fillByRecord: Map<number, number>, outlineByRecord: Map<number, number>, bEnd: number}|null}
 */
function parseStyleTables(bytes, countA, strideA) {
  const aEnd = 12 + countA * strideA;
  if (countA > 100000 || aEnd + 4 > bytes.length) return null;
  /** @type {Map<number, number>} */
  const fillByRecord = new Map();
  for (let r = 0; r < countA; r += 1) {
    const at = 12 + r * strideA;
    fillByRecord.set(u32(bytes, at), u32(bytes, at + 8));
  }
  const countB = u32(bytes, aEnd);
  const bEnd = aEnd + 4 + countB * 12;
  if (countB > 100000 || bEnd > bytes.length) return null;
  /** @type {Map<number, number>} */
  const outlineByRecord = new Map();
  for (let r = 0; r < countB; r += 1) {
    const at = aEnd + 4 + r * 12;
    outlineByRecord.set(u32(bytes, at), u32(bytes, at + 8));
  }
  return { fillByRecord, outlineByRecord, bEnd };
}

/**
 * Named and child styles behind the record tables.
 *
 * @param {Uint8Array} bytes
 * @param {{fillByRecord: Map<number, number>, outlineByRecord: Map<number, number>, bEnd: number}} tables
 * @returns {Map<number, {name: string|null, fillId: number|null, outlineId: number|null}>}
 */
function scanStyleTail(bytes, tables) {
  const { fillByRecord, outlineByRecord, bEnd } = tables;
  /** @type {Map<number, {name: string|null, fillId: number|null, outlineId: number|null}>} */
  const styles = new Map();
  const fillOf = (/** @type {number} */ record) =>
    record && fillByRecord.has(record) ? fillByRecord.get(record) ?? null : null;
  const outlineOf = (/** @type {number} */ record) =>
    record && outlineByRecord.has(record) ? outlineByRecord.get(record) ?? null : null;

  // Named styles: a printable UTF-16 name preceded by its length and followed
  // by the two record ids is a strong enough signature to scan for. Records
  // are not word-aligned throughout the table (a name of odd length shifts
  // everything after it), so the scan steps by one byte.
  for (let at = bEnd; at + 20 <= bytes.length; at += 1) {
    const id = u32(bytes, at);
    if (!id || u32(bytes, at + 4) !== 0 || u32(bytes, at + 8) !== 1) continue;
    const flag = u32(bytes, at + 12);
    if (flag !== 0 && flag !== 1) continue;
    const len = u32(bytes, at + 16);
    if (len < 1 || len > 64) continue;
    const nameAt = at + 20;
    const tailAt = nameAt + len * 2;
    if (tailAt + 8 > bytes.length) continue;
    let name = '';
    let printable = true;
    for (let k = 0; k < len; k += 1) {
      const code = bytes[nameAt + k * 2] | (bytes[nameAt + k * 2 + 1] << 8);
      if (code < 0x20 || code === 0x7f) {
        printable = false;
        break;
      }
      name += String.fromCharCode(code);
    }
    if (!printable) continue;
    const fillRecord = u32(bytes, tailAt);
    const outlineRecord = u32(bytes, tailAt + 4);
    if ((fillRecord && !fillByRecord.has(fillRecord)) || (outlineRecord && !outlineByRecord.has(outlineRecord))) {
      continue;
    }
    styles.set(id, { name, fillId: fillOf(fillRecord), outlineId: outlineOf(outlineRecord) });
  }

  // Child styles sit at the end of the table in 32-byte records; validate
  // each against the record tables and a known parent before trusting it.
  /** @type {{id: number, parent: number, fillRecord: number, outlineRecord: number}[]} */
  const children = [];
  for (let at = bEnd; at + 32 <= bytes.length; at += 1) {
    if (u32(bytes, at) !== 1) continue;
    if (u32(bytes, at + 12) !== 0 || u32(bytes, at + 16) !== 0 || u32(bytes, at + 20) !== 0) continue;
    const fillRecord = u32(bytes, at + 24);
    const outlineRecord = u32(bytes, at + 28);
    if ((fillRecord && !fillByRecord.has(fillRecord)) || (outlineRecord && !outlineByRecord.has(outlineRecord))) {
      continue;
    }
    children.push({ id: u32(bytes, at + 4), parent: u32(bytes, at + 8), fillRecord, outlineRecord });
  }
  // Parents may themselves be children, so resolve in passes.
  for (let pass = 0; pass < children.length + 1; pass += 1) {
    let progressed = false;
    for (const child of children) {
      if (styles.has(child.id)) continue;
      const parent = styles.get(child.parent);
      if (!parent && child.parent !== 0) continue;
      styles.set(child.id, {
        name: parent?.name ?? null,
        fillId: child.fillRecord ? fillOf(child.fillRecord) : (parent?.fillId ?? null),
        outlineId: child.outlineRecord ? outlineOf(child.outlineRecord) : (parent?.outlineId ?? null),
      });
      progressed = true;
    }
    if (!progressed) break;
  }
  return styles;
}
