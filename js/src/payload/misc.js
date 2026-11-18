/**
 * Small metadata payloads: `flgs`, `spid`, `usdn`, `ftil`, `spnd`, `txtj`,
 * `lnkt`, `bmp`, Bitmaps.dat header, plus `vrsn`.
 *
 * These chunks are structurally identified (**Likely**); their semantic meaning
 * is only partially understood. Everything is exposed verbatim as well, so no
 * information is lost on a round-trip.
 *
 * @module payload/misc
 */

import { BinaryError } from '../errors.js';
import { decodeLatin1, u32 } from '../binary/reader.js';
import { hexPreview } from './common.js';
import { parseBitmaps } from '../bitmap/bitmaps.js';

/**
 * `flgs` — immediate `u32` bit flags, stored at page / layer / object level.
 *
 * Known bits (see `docs/CDR-FORMAT-SPEC.md`):
 * - `0x00010000` — master/desktop scope (Verified across the corpus)
 * - object level constant `0x08000200` on the differential corpus
 * - layer low bits (`0x0a`, `0x08`, `0x011a`, `0x015a`) — TBD
 *
 * @param {number} value
 * @returns {{value: number, bits: Record<string, boolean>, hex: string}}
 */
export function decodeFlags(value) {
  const FLAG_BITS = {
    masterScope: 0x0001_0000,
    hidden: 0x0000_0001,
    locked: 0x0000_0002,
    printable: 0x0000_0004,
    visible: 0x0000_0008,
    selected: 0x0000_0010,
    objectConstant: 0x0800_0000,
  };
  /** @type {Record<string, boolean>} */
  const bits = {};
  for (const [name, mask] of Object.entries(FLAG_BITS)) bits[name] = (value & mask) !== 0;
  return { value: value >>> 0, bits, hex: `0x${(value >>> 0).toString(16).padStart(8, '0')}` };
}

/**
 * `spid` — 16-byte object id (GUID-like, not RFC-4122 formatted).
 *
 * @param {Uint8Array} bytes
 * @returns {{bytes: Uint8Array, hex: string, guid: string}}
 */
export function decodeSpriteId(bytes) {
  if (bytes.length < 16) throw new BinaryError(`spid requires 16 bytes, got ${bytes.length}`);
  const raw = bytes.subarray(0, 16);
  const hex = Array.from(raw, (b) => b.toString(16).padStart(2, '0')).join('');
  const guid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return { bytes: raw, hex, guid };
}

/**
 * `usdn` — immediate sequential id (document order counter).
 *
 * @param {number} value
 * @returns {{value: number}}
 */
export function decodeUsdn(value) {
  return { value: value >>> 0 };
}

/**
 * `ftil` — fill transform, 6 × f64 (identity on the corpus).
 *
 * @param {Uint8Array} bytes
 * @returns {{xx: number, xy: number, tx: number, yx: number, yy: number, ty: number}}
 */
export function decodeFillTransform(bytes) {
  if (bytes.length < 48) throw new BinaryError(`ftil requires 48 bytes, got ${bytes.length}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    xx: view.getFloat64(0, true),
    xy: view.getFloat64(8, true),
    tx: view.getFloat64(16, true),
    yx: view.getFloat64(24, true),
    yy: view.getFloat64(32, true),
    ty: view.getFloat64(40, true),
  };
}

/**
 * `spnd` — immediate text/style index (Hypothesis).
 *
 * @param {{size: number, offset: number}} record
 * @returns {{value: number, declaredSize: number}}
 */
export function decodeSpnd(record) {
  return { value: record.offset >>> 0, declaredSize: record.size >>> 0 };
}

/**
 * `txtj` — text-adjacent UTF-16 code-unit table (Hypothesis).
 *
 * Not the story string (`txsm` holds that); looks like a punctuation / class
 * inventory (`field == 81` on artistic-text samples).
 *
 * @param {Uint8Array} bytes
 * @returns {{header: number, field: number, codeUnits: number[], uniqueCodeUnits: number[], text: string}}
 */
export function decodeTxtj(bytes) {
  if (bytes.length < 8) throw new BinaryError(`txtj payload too small: ${bytes.length} bytes`);
  const header = u32(bytes, 0);
  const field = u32(bytes, 4);
  const codeUnits = [];
  for (let i = 8; i + 2 <= bytes.length; i += 2) codeUnits.push(bytes[i] | (bytes[i + 1] << 8));
  const uniqueCodeUnits = [...new Set(codeUnits)].sort((a, b) => a - b);
  const text = String.fromCharCode(...codeUnits.slice(0, 512));
  return { header, field, codeUnits, uniqueCodeUnits, text };
}

/**
 * `lnkt` — linked-resource record in `data1.dat` (semantics TBD).
 *
 * @param {Uint8Array} bytes
 * @returns {{totalSize: number, header: number[], rawPreview: string}}
 */
export function decodeLinkRecord(bytes) {
  if (bytes.length < 4) throw new BinaryError('lnkt record too small');
  const totalSize = u32(bytes, 0);
  const header = [];
  for (let i = 4; i + 4 <= bytes.length && header.length < 8; i += 4) header.push(u32(bytes, i));
  return { totalSize, header, rawPreview: hexPreview(bytes, 32) };
}

/**
 * Header of `content/data/Bitmaps.dat`.
 *
 * The full record layout (BGR24 rows, stride padding) lives in
 * {@link import('../bitmap/bitmaps.js')}; this helper only exposes the file
 * header for callers that do not need pixels.
 *
 * @param {Uint8Array} bytes
 * @returns {{serial: number, bitmapCount: number, signature: number, totalBytes: number, records: number}}
 */
export function parseBitmapsHeader(bytes) {
  if (bytes.length < 40) throw new BinaryError('Bitmaps.dat header too small');
  const parsed = parseBitmaps(bytes);
  return {
    serial: parsed.serial,
    bitmapCount: parsed.bitmapCount,
    signature: parsed.signature,
    totalBytes: parsed.totalBytes,
    records: parsed.bitmaps.length,
  };
}

/**
 * `vrsn` — file version.
 *
 * - Modern (X8+): immediate indirection record, `size == 2`,
 *   `offset == CoreVersion`.
 * - X7: a real 2-byte leaf (`dc 05` = 1500).
 *
 * @param {Uint8Array} bytes
 * @param {import('../indirection.js').IndirectionRecord|null} [record]
 * @returns {{coreVersion: number|null, form: 'immediate'|'inline'|'unknown'}}
 */
export function decodeVersion(bytes, record = null) {
  if (record && record.isImmediate && record.size === 2 && record.offset > 0) {
    return { coreVersion: record.offset, form: 'immediate' };
  }
  if (bytes.length >= 2) {
    const value = bytes[0] | (bytes[1] << 8);
    if (value >= 1000 && value <= 4000) return { coreVersion: value, form: 'inline' };
  }
  return { coreVersion: null, form: 'unknown' };
}

/**
 * `mcfg` / `pref` / `ptrt` — document config blocks (partially understood).
 *
 * @param {Uint8Array} bytes
 * @returns {{words: number[], preview: string}}
 */
export function decodeConfigBlock(bytes) {
  const words = [];
  for (let i = 0; i + 4 <= Math.min(bytes.length, 64); i += 4) words.push(u32(bytes, i));
  return { words, preview: hexPreview(bytes, 32) };
}

/** UTF-16LE decode helper re-exported for CLI display. */
export { decodeLatin1 };
