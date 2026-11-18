/**
 * Size-16 stream indirection records.
 *
 * Almost every leaf chunk in a modern `root.dat` has a 16-byte payload:
 *
 * ```text
 * u32 stream_id   // index into content/dataFileList.dat, or 0xFFFFFFFF
 * u32 size        // payload length in the target stream
 * u32 offset      // byte offset inside the target stream
 * u32 reserved    // usually 0
 * ```
 *
 * `stream_id === 0xFFFFFFFF` marks an **immediate** record: `size` is the value
 * width and `offset` carries the value itself (`vrsn`, `flgs`, `usdn`, `spnd`).
 *
 * The mapping `stream_id → basename` comes from `content/dataFileList.dat` and is
 * verified across the corpus — never hardcode `2 → page1.dat`.
 *
 * @module indirection
 */

import { BinaryError } from './errors.js';
import { CONFIDENCE } from './errors.js';
import { u32 } from './binary/reader.js';

/** Sentinel for immediate / non-stream records. */
export const STREAM_IMMEDIATE = 0xffffffff;

/** A parsed 16-byte descriptor. */
export class IndirectionRecord {
  /**
   * @param {number} streamId
   * @param {number} size
   * @param {number} offset
   * @param {number} reserved
   */
  constructor(streamId, size, offset, reserved = 0) {
    this.streamId = streamId;
    this.size = size;
    this.offset = offset;
    this.reserved = reserved;
  }

  /**
   * @param {Uint8Array} bytes exactly 16 bytes
   * @returns {IndirectionRecord}
   */
  static parse(bytes) {
    if (bytes.length !== 16) {
      throw new BinaryError(`indirection record must be 16 bytes, got ${bytes.length}`);
    }
    return new IndirectionRecord(
      u32(bytes, 0),
      u32(bytes, 4),
      u32(bytes, 8),
      u32(bytes, 12),
    );
  }

  /** @returns {Uint8Array} */
  toBytes() {
    const out = new Uint8Array(16);
    const view = new DataView(out.buffer);
    view.setUint32(0, this.streamId, true);
    view.setUint32(4, this.size, true);
    view.setUint32(8, this.offset, true);
    view.setUint32(12, this.reserved, true);
    return out;
  }

  /** `true` for immediate records (`stream_id == 0xFFFFFFFF`). */
  get isImmediate() {
    return this.streamId === STREAM_IMMEDIATE;
  }

  /** Immediate value (the `offset` field). */
  get immediateValue() {
    return this.offset;
  }

  /** Inclusive end offset in the target stream. */
  get end() {
    return this.offset + this.size;
  }

  /** Human summary. */
  summary() {
    return this.isImmediate
      ? `immediate size=${this.size} value=${this.offset} reserved=${this.reserved}`
      : `stream=${this.streamId} size=${this.size} offset=0x${this.offset.toString(16).toUpperCase()} reserved=${this.reserved}`;
  }

  toJSON() {
    return {
      streamId: this.streamId,
      size: this.size,
      offset: this.offset,
      reserved: this.reserved,
      immediate: this.isImmediate,
    };
  }
}

/**
 * Parse `content/dataFileList.dat` (newline-separated basenames).
 *
 * @param {string} text
 * @returns {string[]}
 */
export function parseDataFileList(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Archive path for a `dataFileList` basename.
 * @param {string} basename
 * @returns {string}
 */
export function dataFilePath(basename) {
  return `content/data/${basename}`;
}

/**
 * Resolved target of a stream id.
 *
 * @typedef {object} StreamTarget
 * @property {'immediate'|'external'|'stream'|'unknown'} kind
 * @property {string|null} path archive path when resolvable
 * @property {string|null} basename basename inside `content/data/`
 * @property {number} id raw stream id
 * @property {import('./errors.js').Confidence} confidence
 */

/**
 * Resolve a stream id via `dataFileList`.
 *
 * @param {number} streamId
 * @param {string[]|null} dataFileList
 * @param {string} [chunkId]
 * @returns {StreamTarget}
 */
export function resolveStreamTarget(streamId, dataFileList, chunkId = '') {
  if (streamId === STREAM_IMMEDIATE) {
    return { kind: 'immediate', path: null, basename: null, id: streamId, confidence: CONFIDENCE.VERIFIED };
  }
  if (dataFileList && streamId < dataFileList.length) {
    const basename = dataFileList[streamId];
    const path = dataFilePath(basename);
    if (basename.toLowerCase() === 'bitmaps.dat' || chunkId.trim() === 'bmp') {
      return { kind: 'external', path, basename, id: streamId, confidence: CONFIDENCE.VERIFIED };
    }
    return { kind: 'stream', path, basename, id: streamId, confidence: CONFIDENCE.VERIFIED };
  }
  return { kind: 'unknown', path: null, basename: null, id: streamId, confidence: CONFIDENCE.UNKNOWN };
}

/**
 * A leaf chunk paired with its parsed descriptor.
 *
 * @typedef {object} IndirectedChunk
 * @property {import('./riff.js').RiffChunk} chunk
 * @property {string} chunkId trimmed fourcc
 * @property {IndirectionRecord} record
 * @property {StreamTarget} target
 */

/**
 * Collect every size-16 leaf descriptor in a RIFF tree.
 *
 * @param {import('./riff.js').RiffChunk} root
 * @param {Uint8Array} bytes buffer the tree was parsed from
 * @param {string[]|null} [dataFileList]
 * @returns {IndirectedChunk[]}
 */
export function collectIndirections(root, bytes, dataFileList = null) {
  /** @type {IndirectedChunk[]} */
  const out = [];
  for (const chunk of root.walk()) {
    if (chunk.kind !== 'leaf' || chunk.size !== 16) continue;
    if (chunk.dataOffset + 16 > bytes.length) {
      throw new BinaryError(`indirection payload out of bounds at ${chunk.dataOffset}`);
    }
    const record = IndirectionRecord.parse(
      bytes.subarray(chunk.dataOffset, chunk.dataOffset + 16),
    );
    out.push({
      chunk,
      chunkId: chunk.name,
      record,
      target: resolveStreamTarget(record.streamId, dataFileList, chunk.name),
    });
  }
  return out;
}

/**
 * Slice the referenced payload out of a stream buffer.
 *
 * @param {IndirectionRecord} record
 * @param {Uint8Array} stream
 * @returns {Uint8Array}
 */
export function sliceStream(record, stream) {
  if (record.offset + record.size > stream.length) {
    throw new BinaryError(
      `region [${record.offset}, ${record.end}) exceeds stream length ${stream.length}`,
    );
  }
  return stream.subarray(record.offset, record.end);
}

/**
 * Slice the payload of an indirected chunk using a stream lookup function.
 *
 * @param {IndirectedChunk} entry
 * @param {(path: string) => Uint8Array|undefined} readStream
 * @returns {Uint8Array|undefined}
 */
export function payloadOf(entry, readStream) {
  if (!entry.target.path) return undefined;
  const stream = readStream(entry.target.path);
  if (!stream) return undefined;
  if (entry.record.offset + entry.record.size > stream.length) return undefined;
  return stream.subarray(entry.record.offset, entry.record.end);
}
