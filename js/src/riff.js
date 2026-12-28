/**
 * RIFF walker for CorelDRAW `.dat` streams.
 *
 * Verified layout (standard RIFF, little-endian):
 *
 * ```text
 * char id[4]
 * u32  size            // payload size, form type included for RIFF/LIST
 * u8   payload[size]
 * pad to even
 * ```
 *
 * `RIFF` and `LIST` payloads start with a four-character form/list type.
 *
 * Two Corel specifics matter here:
 *
 * - The root form type is `CDR?` where the fourth letter encodes the
 *   file-format generation (`CDRF` = X7 … `CDRT` = 2026). See
 *   {@link import('./format-version.js')}.
 * - Chunks whose payload is exactly 16 bytes are **stream indirection records**
 *   (`stream_id`, `size`, `offset`, `reserved`), not inline data. See
 *   {@link import('./indirection.js')}.
 *
 * The walker is deliberately *tolerant*: several real files declare a root size
 * a few bytes larger than the buffer (observed on CorelDRAW X7 samples), so
 * out-of-range child sizes are clamped and reported instead of aborting.
 *
 * @module riff
 */

import { BinaryError } from './errors.js';
import { fourccAt, u32 } from './binary/reader.js';

/** Chunk kinds produced by the walker. */
export const CHUNK_KIND = Object.freeze({
  RIFF: 'riff',
  LIST: 'list',
  LEAF: 'leaf',
});

/** One RIFF chunk. */
export class RiffChunk {
  /**
   * @param {object} init
   */
  constructor(init) {
    /** @type {string} raw fourcc, spaces preserved */
    this.id = init.id;
    /** @type {string} trimmed fourcc (`'obj '` → `'obj'`) */
    this.name = init.id.trim();
    /** @type {string|null} */
    this.formType = init.formType ?? null;
    /** @type {string|null} trimmed form type */
    this.form = init.formType ? init.formType.trim() : null;
    /** @type {number} declared payload size */
    this.size = init.size;
    /**
     * Index into the external size table (X7 only), or `null` when the header
     * carried a literal size. For X7 chunks the header word is **not** a size.
     * @type {number|null}
     */
    this.sizeIndex = init.sizeIndex ?? null;
    /** @type {number} absolute offset of the chunk header */
    this.offset = init.offset;
    /** @type {number} header length (8 for leaves, 12 for RIFF/LIST) */
    this.headerSize = init.headerSize;
    /** @type {number} absolute offset of the payload */
    this.dataOffset = init.dataOffset;
    /** @type {number} actual payload length available in the buffer */
    this.dataLength = init.dataLength;
    /** @type {string} `riff` | `list` | `leaf` */
    this.kind = init.kind;
    /** @type {RiffChunk[]} */
    this.children = init.children ?? [];
    /** @type {RiffChunk|null} */
    this.parent = null;
    /** @type {boolean} declared size exceeded the buffer and was clamped */
    this.truncated = Boolean(init.truncated);
    for (const child of this.children) child.parent = this;
  }

  /** `true` for `RIFF` containers. */
  get isRiff() {
    return this.kind === CHUNK_KIND.RIFF;
  }

  /** `true` for `LIST` containers. */
  get isList() {
    return this.kind === CHUNK_KIND.LIST;
  }

  /** Offset of the chunk that follows this one (padding included). */
  get nextOffset() {
    return this.offset + 8 + this.size + (this.size % 2 === 1 ? 1 : 0);
  }

  /** `true` when the payload is exactly 16 bytes (indirection candidate). */
  get isIndirectionCandidate() {
    return this.kind === CHUNK_KIND.LEAF && this.size === 16;
  }

  /**
   * Depth-first iterator over this chunk and its descendants.
   * @returns {Generator<RiffChunk>}
   */
  *walk() {
    yield this;
    for (const child of this.children) yield* child.walk();
  }

  /**
   * Children only (one level), optionally filtered.
   * @param {(chunk: RiffChunk) => boolean} [predicate]
   * @returns {RiffChunk[]}
   */
  kids(predicate) {
    return predicate ? this.children.filter(predicate) : this.children;
  }

  /**
   * Child containers with a given `LIST` form type.
   * @param {string} form e.g. `'gobj'`, `'layr'`
   * @returns {RiffChunk[]}
   */
  lists(form) {
    return this.children.filter((c) => c.isList && c.form === form);
  }

  /**
   * First descendant-ish child leaf with a given fourcc (depth-first).
   * @param {string} name trimmed fourcc
   * @returns {RiffChunk|undefined}
   */
  find(name) {
    const target = name.trim();
    for (const chunk of this.walk()) {
      if (chunk !== this && chunk.name === target) return chunk;
    }
    return undefined;
  }

  /**
   * All matching leaves (depth-first).
   * @param {string} name trimmed fourcc
   * @returns {RiffChunk[]}
   */
  findAll(name) {
    const target = name.trim();
    const out = [];
    for (const chunk of this.walk()) {
      if (chunk !== this && chunk.name === target) out.push(chunk);
    }
    return out;
  }

  /**
   * ASCII tree rendering (research / CLI).
   * @param {{bytes?: Uint8Array, showData?: boolean, maxDepth?: number}} [options]
   * @returns {string}
   */
  tree(options = {}) {
    /** @type {string[]} */
    const lines = [];
    const bytes = options.bytes;
    const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
    /** @param {RiffChunk} chunk @param {number} depth */
    const visit = (chunk, depth) => {
      if (depth > maxDepth) return;
      const pad = '  '.repeat(depth);
      const form = chunk.formType ? ` '${chunk.formType}'` : '';
      const size = chunk.isList || chunk.isRiff ? chunk.size - 4 : chunk.size;
      let extra = '';
      if (chunk.truncated) extra += ' [truncated]';
      if (options.showData && bytes && chunk.kind === CHUNK_KIND.LEAF) {
        const shown = bytes.subarray(chunk.dataOffset, chunk.dataOffset + Math.min(16, chunk.size));
        extra += `  ${toHex(shown)}`;
      }
      lines.push(`${pad}${chunk.id}${form} ${size}${extra}`);
      for (const child of chunk.children) visit(child, depth + 1);
    };
    visit(this, 0);
    return lines.join('\n');
  }

  /** Serializable summary (no payload bytes). */
  toJSON() {
    return {
      id: this.id,
      formType: this.formType,
      size: this.size,
      offset: this.offset,
      kind: this.kind,
      ...(this.truncated ? { truncated: true } : {}),
      ...(this.children.length ? { children: this.children.map((c) => c.toJSON()) } : {}),
    };
  }
}

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
}

/** A parsed RIFF stream. */
export class RiffFile {
  /**
   * @param {Uint8Array} bytes
   * @param {RiffChunk} root
   * @param {{source?: string, warnings: string[], formType?: string, sizeTable?: number[]|null, extraFrames?: Uint8Array[]}} meta
   */
  constructor(bytes, root, meta = { warnings: [] }) {
    /** @type {Uint8Array} */
    this.bytes = bytes;
    /** @type {RiffChunk} */
    this.root = root;
    /** @type {string|undefined} */
    this.source = meta.source;
    /** @type {string[]} */
    this.warnings = meta.warnings;
    /**
     * Document form letter (`CDRF`, `CDRT`, …) when it is not the root form —
     * X7 bodies are `LIST 'doc '` inside a `RIFF CDRF` container.
     * @type {string|null}
     */
    this.containerForm = meta.formType ?? null;
    /** @type {number[]|null} external chunk-size table (X7) */
    this.sizeTable = meta.sizeTable ?? null;
    /**
     * Inflated container frames that are neither the document body nor
     * the size table (the X5 writer parks its bitmap table in one).
     * @type {Uint8Array[]}
     */
    this.extraFrames = meta.extraFrames ?? [];
  }

  /**
   * Parse a RIFF stream.
   *
   * @param {Uint8Array} bytes
   * @param {{source?: string, strict?: boolean}} [options]
   * @returns {RiffFile}
   */
  static parse(bytes, options = {}) {
    if (bytes.length < 12) throw new BinaryError('buffer too small for RIFF header');
    if (fourccAt(bytes, 0) !== 'RIFF') throw new BinaryError('missing RIFF magic');

    /** @type {string[]} */
    const warnings = [];
    const strict = options.strict ?? false;
    const root = parseChunk(bytes, 0, bytes.length, warnings, strict, true);
    if (root.id !== 'RIFF') throw new BinaryError(`expected RIFF root, got '${root.id}'`);
    // A RIFF chunk may have one alignment byte outside its declared size.
    // Everything beyond that is outside the parsed root, not another child.
    checkChunkPadding(root, bytes.length, warnings, strict);
    const rootEnd = 8 + root.size + (root.size % 2);
    if (rootEnd < bytes.length) {
      const message = `unparsed bytes after RIFF root at ${rootEnd} (${bytes.length - rootEnd} bytes)`;
      if (strict) throw new BinaryError(message);
      warnings.push(message);
    }
    return new RiffFile(bytes, root, { source: options.source, warnings });
  }

  /**
   * Parse a RIFF body whose chunk **sizes live in a side table**.
   *
   * CorelDRAW X7 compresses `content/riffData.cdr` into `CPng` frames and moves
   * every chunk size into a trailing `u32[]` table: the word after each fourcc
   * is an index into that table, not a byte count. The inflated body then is a
   * bare `LIST 'doc '` (no `RIFF` header), so `rootForm` defaults to `'LIST'`.
   *
   * Verified on the corpus (A4 circle, CoreVersion 1500): 154 chunks, every
   * chunk boundary lands on a printable fourcc and the walk ends exactly at the
   * end of the body.
   *
   * @param {Uint8Array} bytes inflated body
   * @param {number[]} sizes chunk-size table
   * @param {{source?: string, strict?: boolean, rootForm?: string, formType?: string}} [options]
   *   `formType` is the outer container form letter (`CDRF`), reported by
   *   {@link RiffFile#formType}.
   * @returns {RiffFile}
   */
  static parseIndexed(bytes, sizes, options = {}) {
    if (bytes.length < 8) throw new BinaryError('buffer too small for a RIFF body header');
    const expected = options.rootForm ?? 'LIST';
    if (fourccAt(bytes, 0) !== expected) {
      throw new BinaryError(`expected ${expected} root, got '${fourccAt(bytes, 0)}'`);
    }
    /** @type {string[]} */
    const warnings = [];
    const strict = options.strict ?? false;
    const root = parseBody(bytes, sizes, warnings, strict);
    return new RiffFile(bytes, root, {
      source: options.source,
      warnings,
      formType: options.formType,
      sizeTable: sizes,
    });
  }

  /**
   * Document form type, e.g. `CDRT`.
   *
   * For X7 this is the outer container form (`CDRF`) even though the parsed
   * body root is `LIST 'doc '`.
   */
  get formType() {
    return this.containerForm ?? this.root.formType;
  }

  /** Buffer length in bytes. */
  get size() {
    return this.bytes.length;
  }

  /** Payload size declared by the `RIFF` header (excludes the 8-byte header). */
  get declaredSize() {
    return this.root.size;
  }

  /** Flat iterator over every chunk. */
  chunks() {
    return this.root.walk();
  }

  /**
   * Histogram of chunk ids.
   * @returns {{id: string, count: number}[]}
   */
  histogram() {
    /** @type {Map<string, number>} */
    const map = new Map();
    for (const chunk of this.root.walk()) {
      const key = chunk.formType ? `${chunk.id}:${chunk.formType.trim()}` : chunk.id.trim();
      map.set(key, (map.get(key) ?? 0) + 1);
    }
    return [...map.entries()]
      .map(([id, count]) => ({ id, count }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Payload bytes of a leaf chunk.
   * @param {RiffChunk} chunk
   * @returns {Uint8Array}
   */
  payload(chunk) {
    return this.bytes.subarray(chunk.dataOffset, chunk.dataOffset + chunk.dataLength);
  }

  /** Tree rendering. */
  tree(options) {
    return this.root.tree({ bytes: this.bytes, ...options });
  }
}

/**
 * A complete odd-sized chunk needs an alignment byte outside its payload.
 * Truncated payloads are already reported separately by parseChunk.
 * @param {RiffChunk} chunk
 * @param {number} hardEnd
 * @param {string[]} warnings
 * @param {boolean} strict
 */
function checkChunkPadding(chunk, hardEnd, warnings, strict) {
  if (chunk.size % 2 === 0 || chunk.offset + 8 + chunk.size !== hardEnd) return;
  const message = `missing alignment byte after '${chunk.id}' at ${chunk.offset} (end ${hardEnd})`;
  if (strict) throw new BinaryError(message);
  warnings.push(message);
}

/**
 * Parse a headerless RIFF body: a flat sequence of top-level chunks.
 *
 * X7 bodies have no `RIFF` wrapper — the stored stream is
 * `LIST 'doc '`, `LIST 'page'`, `LIST 'page'` back to back — so a synthetic
 * `RIFF` root is created to keep the rest of the library (which always starts
 * from `riff.root`) unchanged.
 *
 * @param {Uint8Array} bytes
 * @param {number[]} sizes
 * @param {string[]} warnings
 * @param {boolean} strict
 * @returns {RiffChunk}
 */
function parseBody(bytes, sizes, warnings, strict) {
  /** @type {RiffChunk[]} */
  const children = [];
  let cursor = 0;
  while (cursor + 8 <= bytes.length) {
    const candidate = fourccAt(bytes, cursor);
    if (!/^[\x20-\x7e]{4}$/.test(candidate)) {
      const message = `non-RIFF bytes at ${cursor} in headerless body (fourcc ${JSON.stringify(candidate)})`;
      if (strict) throw new BinaryError(message);
      warnings.push(`${message}; stopped walking the body`);
      break;
    }
    const child = parseChunk(bytes, cursor, bytes.length, warnings, strict, false, sizes);
    children.push(child);
    checkChunkPadding(child, bytes.length, warnings, strict);
    let next = cursor + 8 + child.size;
    if (child.size % 2 === 1) next += 1;
    if (next <= cursor) break;
    cursor = next;
  }
  if (cursor < bytes.length && bytes.length - cursor < 8) {
    const message = `short unparsed tail at ${cursor} in headerless body (${bytes.length - cursor} bytes)`;
    if (strict) throw new BinaryError(message);
    warnings.push(message);
  }
  return new RiffChunk({
    id: 'RIFF',
    formType: null,
    size: bytes.length,
    offset: 0,
    headerSize: 0,
    dataOffset: 0,
    dataLength: bytes.length,
    kind: CHUNK_KIND.RIFF,
    children,
  });
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} hardEnd
 * @param {string[]} warnings
 * @param {boolean} strict
 * @param {boolean} isRoot
 * @param {number[]|null} [sizes] external size table (X7)
 * @returns {RiffChunk}
 */
function parseChunk(bytes, offset, hardEnd, warnings, strict, isRoot = false, sizes = null) {
  if (offset + 8 > hardEnd) throw new BinaryError(`truncated chunk header at ${offset}`);
  const id = fourccAt(bytes, offset);
  const declared = u32(bytes, offset + 4);
  if (!/^[\x20-\x7e]{4}$/.test(id)) {
    throw new BinaryError(`invalid fourcc at ${offset}: 0x${toHex(bytes.subarray(offset, offset + 4))}`);
  }
  // X7: the header word indexes an external size table instead of holding a
  // byte count (see {@link RiffFile.parseIndexed}).
  const sizeIndex = sizes ? declared : null;
  let size = declared;
  if (sizes) {
    const fromTable = sizes[declared];
    if (fromTable === undefined) {
      throw new BinaryError(`size-table index ${declared} at ${offset} is out of range (${sizes.length})`);
    }
    size = fromTable;
  }

  const headerSize = id === 'RIFF' || id === 'LIST' ? 12 : 8;
  let payloadEnd = offset + 8 + size;
  let truncated = false;
  if (payloadEnd > hardEnd) {
    truncated = true;
    const message = `chunk '${id}' at ${offset} declares size ${size} (end ${payloadEnd}) beyond ${hardEnd}`;
    if (strict) throw new BinaryError(message);
    warnings.push(`${message}; clamped`);
    payloadEnd = hardEnd;
  }

  const isContainer = id === 'RIFF' || id === 'LIST';
  if (isContainer) {
    if (payloadEnd - (offset + 8) < 4) {
      throw new BinaryError(`container '${id}' at ${offset} missing form type`);
    }
    const formType = fourccAt(bytes, offset + 8);
    const childrenStart = offset + 12;
    /** @type {RiffChunk[]} */
    const children = [];
    let cursor = childrenStart;
    while (cursor + 8 <= payloadEnd) {
      // Tolerant mode: some real files (notably CorelDRAW X7 `riffData.cdr`)
      // embed opaque compressed payloads inside `LIST cmpr`, so a child header
      // may not be a printable fourcc. Record it and stop walking this level.
      const candidate = fourccAt(bytes, cursor);
      if (!/^[\x20-\x7e]{4}$/.test(candidate)) {
        const message = `non-RIFF payload inside '${id} ${formType.trim()}' at ${cursor} (fourcc ${JSON.stringify(candidate)})`;
        if (strict) throw new BinaryError(message);
        warnings.push(`${message}; stopped walking this container`);
        break;
      }
      const child = parseChunk(bytes, cursor, payloadEnd, warnings, strict, false, sizes);
      children.push(child);
      checkChunkPadding(child, payloadEnd, warnings, strict);
      let next = cursor + 8 + child.size;
      if (child.size % 2 === 1) next += 1;
      if (next <= cursor) break; // defensive: zero-progress guard
      cursor = next;
    }
    // Fewer than eight bytes cannot hold another chunk header. Preserve the
    // bytes in the source and report them rather than treating the walk as
    // complete; they may be padding, opaque data or a partial header.
    if (cursor < payloadEnd && payloadEnd - cursor < 8) {
      const message = `short unparsed tail at ${cursor} inside '${id} ${formType.trim()}' (${payloadEnd - cursor} bytes)`;
      if (strict) throw new BinaryError(message);
      warnings.push(message);
    }
    const available = Math.max(0, payloadEnd - (offset + 8) - 4);
    /** @type {RiffChunk} */
    const chunk = new RiffChunk({
      id,
      formType,
      size,
      offset,
      headerSize,
      dataOffset: offset + 8,
      dataLength: available,
      kind: id === 'RIFF' ? CHUNK_KIND.RIFF : CHUNK_KIND.LIST,
      children,
      truncated,
      sizeIndex,
    });
    if (isRoot && cursor < payloadEnd && payloadEnd - cursor >= 8) {
      warnings.push(`unparsed bytes at ${cursor} (${payloadEnd - cursor} bytes)`);
    }
    return chunk;
  }

  const dataLength = Math.max(0, payloadEnd - (offset + 8));
  return new RiffChunk({
    id,
    formType: null,
    size,
    offset,
    headerSize,
    dataOffset: offset + 8,
    dataLength,
    kind: CHUNK_KIND.LEAF,
    truncated,
    sizeIndex,
  });
}

/**
 * Convenience: parse a RIFF buffer without wrapping in a class.
 * @param {Uint8Array} bytes
 * @param {{source?: string, strict?: boolean}} [options]
 * @returns {RiffChunk}
 */
export function walkRiff(bytes, options = {}) {
  return RiffFile.parse(bytes, options).root;
}

/**
 * Encode an indirection record / leaf chunk in place — used by the writer when a
 * chunk must be rewritten (rare; most edits patch stream payloads instead).
 *
 * @param {Uint8Array} target
 * @param {number} offset
 * @param {string} id
 * @param {Uint8Array} payload
 */
export function writeLeafChunk(target, offset, id, payload) {
  for (let i = 0; i < 4; i += 1) target[offset + i] = id.charCodeAt(i);
  const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
  view.setUint32(offset + 4, payload.length, true);
  target.set(payload, offset + 8);
}
