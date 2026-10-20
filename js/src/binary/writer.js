/**
 * Growable little-endian binary writer.
 *
 * @module binary/writer
 */

import { BinaryError } from '../errors.js';

/** Encode a string as UTF-16LE bytes (no BOM). */
export function encodeUtf16le(text) {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    out[i * 2] = code & 0xff;
    out[i * 2 + 1] = code >> 8;
  }
  return out;
}

/** Encode a string as Latin-1/ASCII bytes (chars > 0xff are masked). */
export function encodeLatin1(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

/** Growable byte buffer. */
export class ByteWriter {
  /** @param {number} [capacity] */
  constructor(capacity = 256) {
    /** @type {Uint8Array} */
    this.buffer = new Uint8Array(Math.max(16, capacity));
    /** @type {number} */
    this.length = 0;
    this.view = new DataView(this.buffer.buffer);
  }

  /** @param {number} extra */
  #ensure(extra) {
    const needed = this.length + extra;
    if (needed <= this.buffer.length) return;
    let capacity = this.buffer.length * 2;
    while (capacity < needed) capacity *= 2;
    const next = new Uint8Array(capacity);
    next.set(this.buffer.subarray(0, this.length));
    this.buffer = next;
    this.view = new DataView(next.buffer);
  }

  /** @param {number} value */
  u8(value) {
    this.#ensure(1);
    this.buffer[this.length++] = value & 0xff;
    return this;
  }

  /** @param {number} value */
  u16(value) {
    this.#ensure(2);
    this.view.setUint16(this.length, value & 0xffff, true);
    this.length += 2;
    return this;
  }

  /** @param {number} value */
  u32(value) {
    this.#ensure(4);
    this.view.setUint32(this.length, value >>> 0, true);
    this.length += 4;
    return this;
  }

  /** @param {number} value */
  i32(value) {
    this.#ensure(4);
    this.view.setInt32(this.length, value | 0, true);
    this.length += 4;
    return this;
  }

  /** @param {number} value */
  f64(value) {
    this.#ensure(8);
    this.view.setFloat64(this.length, value, true);
    this.length += 8;
    return this;
  }

  /** @param {string} fourcc exactly four characters */
  fourcc(fourcc) {
    if (fourcc.length !== 4) throw new BinaryError(`fourcc must be 4 chars, got ${fourcc.length}`);
    return this.bytes(encodeLatin1(fourcc));
  }

  /**
   * @param {Uint8Array|number[]} bytes
   */
  bytes(bytes) {
    const src = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
    this.#ensure(src.length);
    this.buffer.set(src, this.length);
    this.length += src.length;
    return this;
  }

  /** @param {string} text Latin-1 */
  ascii(text) {
    return this.bytes(encodeLatin1(text));
  }

  /** @param {string} text UTF-16LE */
  utf16le(text) {
    return this.bytes(encodeUtf16le(text));
  }

  /** Pad with `count` zero bytes. */
  zeros(count) {
    this.#ensure(count);
    this.buffer.fill(0, this.length, this.length + count);
    this.length += count;
    return this;
  }

  /**
   * Overwrite bytes already written (for back-patching sizes / CRCs).
   * @param {number} offset
   * @param {Uint8Array|number[]} bytes
   */
  patch(offset, bytes) {
    const src = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
    if (offset + src.length > this.length) {
      throw new BinaryError('patch beyond written region');
    }
    this.buffer.set(src, offset);
    return this;
  }

  /** Overwrite a `u32` already written. */
  patchU32(offset, value) {
    this.view.setUint32(offset, value >>> 0, true);
    return this;
  }

  /** @returns {Uint8Array} copy of the written bytes */
  toBytes() {
    return this.buffer.slice(0, this.length);
  }

  /** @returns {Uint8Array} view over the written bytes (no copy) */
  toView() {
    return this.buffer.subarray(0, this.length);
  }
}
