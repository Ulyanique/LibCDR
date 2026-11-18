/**
 * Little-endian binary reader over a `Uint8Array`.
 *
 * Works in Node.js and browsers: no `Buffer`-only APIs are used.
 *
 * @module binary/reader
 */

import { BinaryError } from '../errors.js';

/**
 * Decode raw bytes as UTF-16LE, stopping at the first NUL when `zeroTerminated`.
 *
 * @param {Uint8Array} bytes
 * @param {boolean} [zeroTerminated]
 * @returns {string}
 */
export function decodeUtf16le(bytes, zeroTerminated = true) {
  let end = bytes.length & ~1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (zeroTerminated) {
    for (let i = 0; i + 1 < end; i += 2) {
      if (view.getUint16(i, true) === 0) {
        end = i;
        break;
      }
    }
  }
  if (end === 0) return '';
  const slice = bytes.subarray(0, end);
  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder('utf-16le', { fatal: false }).decode(slice);
  }
  let out = '';
  for (let i = 0; i + 1 < slice.length; i += 2) {
    out += String.fromCharCode(slice[i] | (slice[i + 1] << 8));
  }
  return out;
}

/**
 * Decode printable ASCII / Latin-1 bytes without throwing.
 *
 * @param {Uint8Array} bytes
 * @param {boolean} [zeroTerminated]
 * @returns {string}
 */
export function decodeLatin1(bytes, zeroTerminated = false) {
  let end = bytes.length;
  if (zeroTerminated) {
    const at = bytes.indexOf(0);
    if (at >= 0) end = at;
  }
  let out = '';
  for (let i = 0; i < end; i += 1) out += String.fromCharCode(bytes[i]);
  return out;
}

/** Growable, bounds-checked cursor over immutable bytes. */
export class ByteReader {
  /**
   * @param {Uint8Array} bytes
   * @param {number} [offset] absolute start
   * @param {number} [end] absolute end (exclusive)
   */
  constructor(bytes, offset = 0, end = bytes.length) {
    /** @type {Uint8Array} */
    this.bytes = bytes;
    /** @type {DataView} */
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    /** @type {number} */
    this.start = offset;
    /** @type {number} */
    this.pos = offset;
    /** @type {number} */
    this.end = Math.min(end, bytes.length);
  }

  /** Current absolute position. */
  get position() {
    return this.pos;
  }

  /** Bytes left before `end`. */
  get remaining() {
    return this.end - this.pos;
  }

  /** Underlying raw bytes (whole buffer, not a window). */
  get data() {
    return this.bytes;
  }

  /** @param {number} position absolute */
  seek(position) {
    if (position < this.start || position > this.end) {
      throw new BinaryError(`seek out of range: ${position} not in [${this.start}, ${this.end}]`, {
        offset: position,
      });
    }
    this.pos = position;
    return this;
  }

  /** @param {number} count */
  skip(count) {
    return this.seek(this.pos + count);
  }

  /**
   * @param {number} count
   * @returns {number}
   */
  #need(count) {
    if (count < 0 || this.pos + count > this.end) {
      throw new BinaryError(
        `truncated read: need ${count} bytes at ${this.pos}, only ${this.end - this.pos} left`,
        { offset: this.pos },
      );
    }
    return this.pos;
  }

  /** @returns {number} unsigned byte */
  u8() {
    const at = this.#need(1);
    this.pos = at + 1;
    return this.bytes[at];
  }

  /** @returns {number} */
  u16() {
    const at = this.#need(2);
    this.pos = at + 2;
    return this.view.getUint16(at, true);
  }

  /** @returns {number} */
  i16() {
    const at = this.#need(2);
    this.pos = at + 2;
    return this.view.getInt16(at, true);
  }

  /** @returns {number} */
  u32() {
    const at = this.#need(4);
    this.pos = at + 4;
    return this.view.getUint32(at, true);
  }

  /** @returns {number} */
  i32() {
    const at = this.#need(4);
    this.pos = at + 4;
    return this.view.getInt32(at, true);
  }

  /** @returns {number} */
  f32() {
    const at = this.#need(4);
    this.pos = at + 4;
    return this.view.getFloat32(at, true);
  }

  /** @returns {number} */
  f64() {
    const at = this.#need(8);
    this.pos = at + 8;
    return this.view.getFloat64(at, true);
  }

  /** @returns {string} four-character code, spaces preserved */
  fourcc() {
    const at = this.#need(4);
    this.pos = at + 4;
    return String.fromCharCode(
      this.bytes[at],
      this.bytes[at + 1],
      this.bytes[at + 2],
      this.bytes[at + 3],
    );
  }

  /**
   * Copy `count` bytes.
   * @param {number} count
   * @returns {Uint8Array}
   */
  bytes_(count) {
    const at = this.#need(count);
    this.pos = at + count;
    return this.bytes.subarray(at, at + count);
  }

  /**
   * Zero-copy view of `count` bytes at the cursor.
   * @param {number} count
   * @returns {Uint8Array}
   */
  peek(count) {
    const at = this.#need(count);
    return this.bytes.subarray(at, at + count);
  }

  /**
   * Zero-copy view at an absolute offset.
   * @param {number} offset
   * @param {number} count
   * @returns {Uint8Array}
   */
  slice(offset, count) {
    if (offset < 0 || count < 0 || offset + count > this.bytes.length) {
      throw new BinaryError(`slice out of range: [${offset}, ${offset + count})`, { offset });
    }
    return this.bytes.subarray(offset, offset + count);
  }
}

/**
 * Read a little-endian `u32` at `offset`.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {number}
 */
export function u32(bytes, offset = 0) {
  return (
    (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>>
    0
  );
}

/**
 * Read a little-endian `i32` at `offset`.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {number}
 */
export function i32(bytes, offset = 0) {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24);
}

/**
 * Read a little-endian `u16` at `offset`.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {number}
 */
export function u16(bytes, offset = 0) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

/**
 * Read a little-endian `f64` at `offset`.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {number}
 */
export function f64(bytes, offset = 0) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getFloat64(offset, true);
}

/**
 * ASCII fourcc at `offset`.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {string}
 */
export function fourccAt(bytes, offset = 0) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

/** Compare two byte ranges. */
export function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/** Find the first occurrence of `needle` in `haystack` (byte-wise). */
export function indexOfBytes(haystack, needle, from = 0) {
  const n = needle.length;
  if (n === 0) return from;
  outer: for (let i = from; i + n <= haystack.length; i += 1) {
    for (let j = 0; j < n; j += 1) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** Find the last occurrence of `needle`. */
export function lastIndexOfBytes(haystack, needle, until = haystack.length) {
  const n = needle.length;
  if (n === 0) return until;
  outer: for (let i = until - n; i >= 0; i -= 1) {
    for (let j = 0; j < n; j += 1) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}
