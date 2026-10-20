/**
 * CorelDRAW X7 (`CDRF`, CoreVersion 1500) RIFF compression layer.
 *
 * X7 stores its RIFF stream in `content/riffData.cdr`, but the payload is a
 * **block-compressed container**, not a plain RIFF file:
 *
 * ```text
 * RIFF <size> CDRF
 *   vrsn <2> 1500
 *   LIST cmpr                       // size table, then frames
 *     u32 compressedSize_1, u32 inflatedSize_1
 *     u32 compressedSize_2, u32 inflatedSize_2
 *     'CPng' u32 0x00040001 78 9c …  // zlib frame 1
 *     'CPng' u32 0x00040001 78 9c …  // zlib frame 2
 *   LIST cmpr                       // a second group (may hold an empty frame)
 *     …
 * ```
 *
 * Evidence (Verified, A4 circle sample, CoreVersion 1500):
 *
 * | Frame | Table entry | zlib start | Stored | Inflated |
 * |-------|-------------|-----------|--------|----------|
 * | 1 | `4995 / 30242` | `0x76` | 4 995 (header included) | 30 242 |
 * | 2 | `174 / 668` | `0x13F9` | 167 | 668 |
 *
 * The table has no count word: it is a run of `u32` pairs that ends where the
 * first `CPng` header starts. `compressedSize` counts the 8-byte `CPng` header
 * plus the zlib frame.
 *
 * Inflating every frame and concatenating the results yields the document body
 * (`LIST \0\0\0\0 'doc ' mcfg …`, 30 910 bytes from 5 280 stored bytes).
 *
 * **Open question:** the inflated body has zeroed container sizes
 * (`LIST 00 00 00 00 'doc '`), so block boundaries — not RIFF sizes — drive
 * reconstruction. The object model therefore exposes X7 metadata and raw chunk
 * access only; see `docs/CDR-FORMAT-SPEC.md`.
 *
 * @module container/x7
 */

import { inflateZlib } from '../zip/inflate.js';
import { fourccAt, u32 } from '../binary/reader.js';

/** FourCC of a compressed frame chunk. */
const CPNG = 'CPng';

/** zlib header bytes (`0x78 0x9c` = default compression). */
const ZLIB_HEADER = [0x78, 0x9c];

/**
 * @typedef {object} X7RiffBlock
 * @property {number} offset zlib stream start inside `riffData.cdr`
 * @property {number} compressedSize bytes consumed by the frame (from the table)
 * @property {number} uncompressedSize inflated length
 * @property {boolean} tableSized whether `compressedSize` came from the table
 */

/**
 * @typedef {object} X7RiffPayload
 * @property {Uint8Array} inflated concatenated decompressed body
 * @property {X7RiffBlock[]} blocks
 * @property {number} storedSize bytes of the original `riffData.cdr`
 * @property {string[]} warnings
 */

/**
 * Decompress an X7 `riffData.cdr` buffer.
 *
 * @param {Uint8Array} bytes
 * @returns {X7RiffPayload}
 */
export function decodeX7Riff(bytes) {
  /** @type {string[]} */
  const warnings = [];
  /** @type {(X7RiffBlock & {data: Uint8Array})[]} */
  const blocks = [];
  /** @type {Uint8Array[]} */
  const parts = [];

  for (const group of findCmprGroups(bytes)) {
    for (const block of decodeGroup(bytes, group, warnings)) {
      blocks.push(block);
      parts.push(block.data);
    }
  }

  if (blocks.length === 0) {
    warnings.push('no CPng frames found in riffData.cdr');
  }

  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const inflated = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    inflated.set(part, cursor);
    cursor += part.length;
  }

  if (total >= 12 && fourccAt(inflated, 0) === 'LIST' && u32(inflated, 4) === 0) {
    warnings.push(
      'inflated X7 body has zeroed container sizes; block boundaries drive reconstruction',
    );
  }

  return {
    inflated,
    blocks: blocks.map(({ data, ...rest }) => rest),
    storedSize: bytes.length,
    warnings,
  };
}

/**
 * Locations of `LIST cmpr` payloads.
 *
 * @param {Uint8Array} bytes
 * @returns {{start: number, end: number}[]}
 */
function findCmprGroups(bytes) {
  /** @type {{start: number, end: number}[]} */
  const groups = [];
  for (let i = 0; i + 12 <= bytes.length; i += 1) {
    if (fourccAt(bytes, i) !== 'LIST') continue;
    if (fourccAt(bytes, i + 8) !== 'cmpr') continue;
    const size = u32(bytes, i + 4);
    const end = Math.min(i + 8 + size, bytes.length);
    groups.push({ start: i + 12, end });
  }
  return groups;
}

/**
 * Decode one `LIST cmpr` group.
 *
 * @param {Uint8Array} bytes
 * @param {{start: number, end: number}} group
 * @param {string[]} warnings
 * @returns {(X7RiffBlock & {data: Uint8Array})[]}
 */
function decodeGroup(bytes, group, warnings) {
  const firstFrame = findCpng(bytes, group.start, group.end);
  if (firstFrame < 0) return [];

  // Size table: u32 pairs from the payload start up to the first frame.
  const pairs = [];
  for (let at = group.start; at + 8 <= firstFrame; at += 8) {
    pairs.push({ compressedSize: u32(bytes, at), uncompressedSize: u32(bytes, at + 4) });
  }

  /** @type {(X7RiffBlock & {data: Uint8Array})[]} */
  const out = [];
  let cursor = firstFrame;
  for (let index = 0; cursor >= 0 && index < Math.max(pairs.length, 1); index += 1) {
    const pair = pairs[index];
    const frameStart = cursor + 8;
    if (frameStart + 2 > group.end) break;
    if (bytes[frameStart] !== ZLIB_HEADER[0] || bytes[frameStart + 1] !== ZLIB_HEADER[1]) {
      warnings.push(`CPng frame at ${cursor} does not start with a zlib header; skipped`);
    } else {
      const data = inflateFrame(bytes, frameStart, pair?.uncompressedSize ?? 0, warnings);
      if (data && data.length > 0) {
        out.push({
          offset: frameStart,
          compressedSize: pair?.compressedSize ?? 0,
          uncompressedSize: data.length,
          tableSized: Boolean(pair),
          data,
        });
      }
    }
    cursor = findCpng(bytes, frameStart + 2, group.end);
  }
  return out;
}

/**
 * First `CPng` FourCC at or after `from`.
 *
 * @param {Uint8Array} bytes
 * @param {number} from
 * @param {number} end
 * @returns {number} offset or -1
 */
function findCpng(bytes, from, end) {
  for (let at = from; at + 4 <= end; at += 1) {
    if (
      bytes[at] === 0x43 && // C
      bytes[at + 1] === 0x50 && // P
      bytes[at + 2] === 0x6e && // n
      bytes[at + 3] === 0x67 // g
    ) {
      return at;
    }
  }
  return -1;
}

/**
 * Inflate one zlib frame, reporting mismatches against the table.
 *
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} expectedLength
 * @param {string[]} warnings
 * @returns {Uint8Array|null}
 */
function inflateFrame(bytes, start, expectedLength, warnings) {
  try {
    const data = inflateZlib(bytes.subarray(start), {
      verify: false,
      sizeHint: expectedLength > 0 ? expectedLength : 1 << 16,
    });
    if (expectedLength > 0 && data.length !== expectedLength) {
      warnings.push(
        `X7 frame at ${start} inflated to ${data.length} bytes, table says ${expectedLength}`,
      );
    }
    return data;
  } catch (error) {
    warnings.push(`X7 frame at ${start} could not be inflated: ${error.message}`);
    return null;
  }
}

/**
 * Whether a buffer looks like an X7 compressed RIFF block container.
 *
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function isX7CompressedRiff(bytes) {
  if (bytes.length < 16) return false;
  if (fourccAt(bytes, 0) !== 'RIFF') return false;
  return findCmprGroups(bytes).length > 0;
}
