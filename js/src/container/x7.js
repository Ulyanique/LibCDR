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
 * Inflating every frame and concatenating the results yields the stored payload
 * (`LIST \0\0\0\0 'doc ' mcfg …`, 30 910 bytes from 5 280 stored bytes).
 *
 * The X5 writer (Verified, `certificate.cdr`) parks more in the container:
 * a `LIST bmpt` bitmap-table frame and a small bookkeeping frame ride
 * beside the body, so the body is searched among contiguous frame runs
 * rather than assumed to be "everything but the table", and the spare
 * frames are reported as `extraFrames` for the model to mine.
 *
 * ## Chunk sizes live in a side table (Verified)
 *
 * The last frame is **not** document data: it is a `u32[]` table of chunk sizes
 * (167 entries on the sample) that the writer moved out of the chunk headers.
 * Inside the body the word after every fourcc is an **index** into that table,
 * not a byte count — `LIST 0 'doc '` therefore means "chunk #0, whose size is
 * `table[0]` = 24 410". Chunks keep the usual even-byte padding and the walk
 * ends exactly at the end of the body, so the tree reconstructs losslessly:
 *
 * ```text
 * LIST 'doc ' #0  size 24410
 *   mcfg #1
 *   pref #2
 *   ptrt #3
 *   LIST 'filt' #4 …  LIST 'page' #16 …  LIST 'page' #125
 * ```
 *
 * {@link buildX7Riff} turns the body + table into a regular
 * {@link import('../riff.js').RiffFile}, which is what makes X7 documents
 * readable by the same object-model code as modern ones.
 *
 * @module container/x7
 */

import { inflateZlib } from '../zip/inflate.js';
import { fourccAt, u32 } from '../binary/reader.js';
import { RiffFile } from '../riff.js';
import { BinaryError, ResourceLimitError } from '../errors.js';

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
 * @property {Uint8Array} inflated concatenated decompressed frames
 * @property {Uint8Array} body document bytes (the size-table frame removed)
 * @property {number[]|null} sizeTable chunk sizes, indexed by the word that follows each fourcc
 * @property {number|null} tableOffset offset of the size-table frame inside `riffData.cdr`
 * @property {X7RiffBlock[]} blocks
 * @property {number} storedSize bytes of the original `riffData.cdr`
 * @property {string[]} warnings
 * @property {Uint8Array[]} extraFrames inflated frames that are neither body nor size table
 */

/**
 * Decompress an X7 `riffData.cdr` buffer.
 *
 * @param {Uint8Array} bytes
 * @param {{maxCpngFrameBytes?: number, maxCpngTotalBytes?: number}} [options]
 * @returns {X7RiffPayload}
 */
export function decodeX7Riff(bytes, options = {}) {
  for (const name of ['maxCpngFrameBytes', 'maxCpngTotalBytes']) {
    const value = options[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new RangeError(`${name} must be a non-negative safe integer`);
    }
  }
  const budget = { frame: options.maxCpngFrameBytes ?? Infinity, total: options.maxCpngTotalBytes ?? Infinity, used: 0 };
  /** @type {string[]} */
  const warnings = [];
  /** @type {(X7RiffBlock & {data: Uint8Array})[]} */
  const blocks = [];
  /** @type {Uint8Array[]} */
  const parts = [];

  for (const group of findCmprGroups(bytes)) {
    for (const block of decodeGroup(bytes, group, warnings, budget)) {
      blocks.push(block);
      parts.push(block.data);
    }
  }

  if (blocks.length === 0) {
    warnings.push('no CPng frames found in riffData.cdr');
  }

  const inflated = concat(parts);
  const layout = inferLayout(blocks);
  // A successfully located size table is not a warning: it is how every X7 file
  // is built. Only the failure to find one is worth reporting.
  if (!layout && blocks.length > 0) {
    warnings.push('could not locate an X7 chunk-size table; container sizes are unusable');
  }

  // Frames that are neither body nor size table (the X5 writer's bitmap
  // table rides in one) stay available to the model instead of being
  // dropped on the floor.
  /** @type {Uint8Array[]} */
  const extraFrames = [];
  if (layout) {
    const used = new Set(layout.bodyBlocks);
    blocks
      .filter((block) => block.data.length > 0)
      .forEach((block, index) => {
        if (block !== layout.block && !used.has(index)) extraFrames.push(block.data);
      });
  }

  return {
    inflated,
    body: layout ? layout.body : inflated,
    sizeTable: layout ? layout.sizes : null,
    tableOffset: layout ? layout.block.offset : null,
    blocks: blocks.map(({ data, ...rest }) => rest),
    storedSize: bytes.length,
    warnings,
    extraFrames,
  };
}

/**
 * Rebuild the RIFF tree of a decompressed X7 payload.
 *
 * @param {X7RiffPayload} payload result of {@link decodeX7Riff}
 * @param {{source?: string, formType?: string, strict?: boolean}} [options]
 *   `formType` overrides the reported document form letter (the stored
 *   container is `RIFF CDRF`, the body root is `LIST 'doc '`).
 * @returns {RiffFile}
 */
export function buildX7Riff(payload, options = {}) {
  if (!payload.sizeTable || payload.sizeTable.length === 0) {
    throw new BinaryError('X7 payload has no chunk-size table');
  }
  const riff = RiffFile.parseIndexed(payload.body, payload.sizeTable, {
    source: options.source,
    formType: options.formType,
    strict: options.strict ?? false,
    rootForm: 'LIST',
  });
  riff.extraFrames = payload.extraFrames ?? [];
  return riff;
}

/**
 * Split the frames into "document body" + "chunk-size table".
 *
 * The table is the frame that makes the rest of the payload parse as RIFF: it
 * is tried from the last frame backwards and the first candidate that yields a
 * complete `LIST 'doc '` walk wins. A wrong candidate leaves gaps (a size index
 * out of range or a fourcc in the middle of a payload), so the check is
 * self-validating rather than positional.
 *
 * @param {(X7RiffBlock & {data: Uint8Array})[]} blocks
 * @returns {{body: Uint8Array, sizes: number[], block: X7RiffBlock, bodyBlocks: number[]}|null}
 */
function inferLayout(blocks) {
  const usable = blocks.filter((block) => block.data.length > 0);
  if (usable.length < 2) return null;
  for (let index = usable.length - 1; index >= 0; index -= 1) {
    const candidate = usable[index];
    if (candidate.data.length < 32 || candidate.data.length % 4 !== 0) continue;
    const sizes = readSizeTable(candidate.data);
    const others = usable.filter((_, at) => at !== index);
    // Writer generations disagree on what shares the container with the
    // document body: X7 stores body + table and nothing else, while the
    // X5 writer adds a whole `LIST bmpt` frame of bitmaps (and a small
    // bookkeeping frame) beside them. The body is therefore searched
    // among the contiguous runs of the remaining frames, longest first —
    // the historical "everything but the table" run is tried before any
    // shorter one, so X7 files resolve exactly as they used to.
    /** @type {{bytes: Uint8Array, indices: number[]}[]} */
    const bodies = [];
    for (let start = 0; start < others.length; start += 1) {
      for (let end = others.length; end > start; end -= 1) {
        bodies.push({
          bytes: concat(others.slice(start, end).map((block) => block.data)),
          indices: others.slice(start, end).map((block) => usable.indexOf(block)),
        });
      }
    }
    bodies.sort((a, b) => b.bytes.length - a.bytes.length);
    for (const body of bodies) {
      if (!bodyIsWellFormed(body.bytes, sizes)) continue;
      return { body: body.bytes, sizes, block: candidate, bodyBlocks: body.indices };
    }
  }
  return null;
}

/**
 * @param {Uint8Array} bytes
 * @returns {number[]}
 */
function readSizeTable(bytes) {
  const out = [];
  for (let at = 0; at + 4 <= bytes.length; at += 4) out.push(u32(bytes, at));
  return out;
}

/**
 * Dry-run parse used to validate a candidate size table.
 *
 * The walk is deliberately tolerant: a real X7 document can contain a
 * container whose body is not chunk-structured at all (`LIST stlt` in
 * `colorBarR7.cdr` holds style records, not chunks), and a strict charge
 * would reject the *correct* size table and leave the file unread. A wrong
 * candidate desynchronises immediately, so the structure itself is the test:
 * `LIST 'doc '` first, page lists present, and hundreds of chunks behind them.
 *
 * @param {Uint8Array} body
 * @param {number[]} sizes
 * @returns {boolean}
 */
function bodyIsWellFormed(body, sizes) {
  try {
    const riff = RiffFile.parseIndexed(body, sizes, { strict: false, rootForm: 'LIST' });
    const first = riff.root.children[0];
    if (!first?.isList || first.form !== 'doc') return false;
    const chunks = [...riff.root.walk()];
    if (chunks.length < 8) return false;
    const pages = chunks.filter((chunk) => chunk.isList && chunk.form === 'page').length;
    const drawables = chunks.filter(
      (chunk) => chunk.isList && (chunk.form === 'obj' || chunk.form === 'grp'),
    ).length;
    // Every document has pages; a drawing has objects. Requiring both keeps a
    // mis-aligned table from validating on the first four bytes that happen to
    // read as `LIST 'doc '`.
    return pages > 0 && drawables > 0;
  } catch {
    return false;
  }
}

/**
 * @param {Uint8Array[]} parts
 * @returns {Uint8Array}
 */
function concat(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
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
 * @param {{frame: number, total: number, used: number}} budget
 * @returns {(X7RiffBlock & {data: Uint8Array})[]}
 */
function decodeGroup(bytes, group, warnings, budget) {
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
      const maxSize = Math.min(budget.frame, budget.total - budget.used);
      const data = inflateFrame(bytes, frameStart, pair?.uncompressedSize ?? 0, warnings, maxSize);
      if (data) budget.used += data.length;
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
 * @param {number} maxSize
 * @returns {Uint8Array|null}
 */
function inflateFrame(bytes, start, expectedLength, warnings, maxSize) {
  try {
    const data = inflateZlib(bytes.subarray(start), {
      verify: false,
      // The table is untrusted, and can claim gigabytes for a tiny frame.
      sizeHint: Math.min(expectedLength > 0 ? expectedLength : 1 << 16, 1 << 16),
      maxSize,
    });
    if (expectedLength > 0 && data.length !== expectedLength) {
      warnings.push(
        `X7 frame at ${start} inflated to ${data.length} bytes, table says ${expectedLength}`,
      );
    }
    return data;
  } catch (error) {
    if (error instanceof ResourceLimitError) {
      throw new ResourceLimitError(`CPng frame at ${start} exceeds maxCpngFrameBytes or maxCpngTotalBytes`, { cause: error });
    }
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
