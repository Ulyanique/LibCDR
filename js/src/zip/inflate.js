/**
 * Raw DEFLATE (RFC 1951) decoder and zlib (RFC 1950) wrapper.
 *
 * Pure JavaScript, no dependencies, synchronous — works in Node.js and in
 * browsers. Written from the specification (puff-style canonical Huffman
 * decode) so that the library never needs a native codec.
 *
 * Verified against `zlib` output for every entry of the sample corpus in
 * `test/zip.test.js`.
 *
 * @module zip/inflate
 */

import { BinaryError, ResourceLimitError } from '../errors.js';

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
  2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** LSB-first bit reader. */
class BitReader {
  /** @param {Uint8Array} data */
  constructor(data) {
    this.data = data;
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }

  /** @returns {number} next bit (0/1) */
  bit() {
    if (this.bitCnt === 0) {
      if (this.pos >= this.data.length) throw new BinaryError('deflate: unexpected end of stream');
      this.bitBuf = this.data[this.pos++];
      this.bitCnt = 8;
    }
    const value = this.bitBuf & 1;
    this.bitBuf >>= 1;
    this.bitCnt -= 1;
    return value;
  }

  /**
   * Read `count` bits LSB-first.
   * @param {number} count
   * @returns {number}
   */
  bits(count) {
    let value = 0;
    for (let i = 0; i < count; i += 1) value |= this.bit() << i;
    return value;
  }

  /** Discard bits to the next byte boundary. */
  align() {
    this.bitCnt = 0;
    this.bitBuf = 0;
  }

  /** Current byte position (after alignment). */
  get bytePos() {
    return this.pos;
  }
}

/**
 * Canonical Huffman table (counts + symbols ordered by code length).
 *
 * @param {Uint8Array|number[]} lengths
 */
function buildHuffman(lengths) {
  let maxBits = 0;
  for (const l of lengths) if (l > maxBits) maxBits = l;
  const counts = new Uint16Array(maxBits + 1);
  for (const l of lengths) {
    if (l < 0 || l > 15) throw new BinaryError(`deflate: bad code length ${l}`);
    if (l !== 0) counts[l] += 1;
  }
  const offsets = new Uint16Array(maxBits + 1);
  for (let i = 1; i < maxBits; i += 1) offsets[i + 1] = offsets[i] + counts[i];
  const total = offsets[maxBits] + counts[maxBits];
  const symbols = new Uint16Array(total);
  const cursor = offsets.slice();
  for (let symbol = 0; symbol < lengths.length; symbol += 1) {
    const len = lengths[symbol];
    if (len) symbols[cursor[len]++] = symbol;
  }
  return { counts, symbols, maxBits };
}

/**
 * Decode one symbol from a canonical Huffman table.
 *
 * @param {BitReader} reader
 * @param {{counts: Uint16Array, symbols: Uint16Array, maxBits: number}} table
 * @returns {number}
 */
function decodeSymbol(reader, table) {
  let code = 0;
  let first = 0;
  let index = 0;
  for (let len = 1; len <= table.maxBits; len += 1) {
    code |= reader.bit();
    const count = table.counts[len];
    if (code - first < count) return table.symbols[index + (code - first)];
    index += count;
    first = (first + count) << 1;
    code <<= 1;
  }
  throw new BinaryError('deflate: invalid Huffman code');
}

let fixedTables = null;

function getFixedTables() {
  if (fixedTables) return fixedTables;
  const lit = new Uint8Array(288);
  for (let i = 0; i < 144; i += 1) lit[i] = 8;
  for (let i = 144; i < 256; i += 1) lit[i] = 9;
  for (let i = 256; i < 280; i += 1) lit[i] = 7;
  for (let i = 280; i < 288; i += 1) lit[i] = 8;
  const dist = new Uint8Array(30).fill(5);
  fixedTables = { lit: buildHuffman(lit), dist: buildHuffman(dist) };
  return fixedTables;
}

/** Dynamic output buffer that grows geometrically. */
class OutputBuffer {
  /** @param {number} [capacity] @param {number} [maxSize] */
  constructor(capacity = 1 << 16, maxSize = Infinity) {
    if (maxSize !== Infinity && (!Number.isSafeInteger(maxSize) || maxSize < 0)) {
      throw new RangeError('deflate: maxSize must be a non-negative safe integer');
    }
    this.maxSize = maxSize;
    this.data = new Uint8Array(Math.max(64, Math.min(capacity, maxSize)));
    this.length = 0;
  }

  /** @param {number} count */
  ensure(count) {
    const needed = this.length + count;
    if (needed > this.maxSize) throw new ResourceLimitError('deflate: output exceeds maxSize');
    if (needed <= this.data.length) return;
    let capacity = this.data.length * 2;
    while (capacity < needed) capacity *= 2;
    capacity = Math.min(capacity, this.maxSize);
    const next = new Uint8Array(capacity);
    next.set(this.data.subarray(0, this.length));
    this.data = next;
  }

  /** @param {number} byte */
  push(byte) {
    this.ensure(1);
    this.data[this.length++] = byte;
  }

  /**
   * Copy `length` bytes from `distance` back (may overlap).
   * @param {number} distance
   * @param {number} length
   */
  copyBack(distance, length) {
    if (distance <= 0 || distance > this.length) {
      throw new BinaryError('deflate: invalid back-reference distance');
    }
    this.ensure(length);
    let from = this.length - distance;
    for (let i = 0; i < length; i += 1) {
      this.data[this.length++] = this.data[from++];
    }
  }

  finish() {
    return this.data.slice(0, this.length);
  }
}

/**
 * Inflate a raw DEFLATE stream.
 *
 * @param {Uint8Array} input
 * @param {{sizeHint?: number, maxSize?: number}} [options]
 * @returns {Uint8Array}
 */
export function inflateRaw(input, options = {}) {
  const reader = new BitReader(input);
  const out = new OutputBuffer(options.sizeHint ?? 1 << 16, options.maxSize);

  for (;;) {
    const final = reader.bit();
    const type = reader.bits(2);

    if (type === 0) {
      reader.align();
      const p = reader.bytePos;
      if (p + 4 > input.length) throw new BinaryError('deflate: truncated stored block header');
      const len = input[p] | (input[p + 1] << 8);
      const nlen = input[p + 2] | (input[p + 3] << 8);
      if ((len ^ 0xffff) !== nlen) throw new BinaryError('deflate: stored block length mismatch');
      if (p + 4 + len > input.length) throw new BinaryError('deflate: truncated stored block');
      out.ensure(len);
      out.data.set(input.subarray(p + 4, p + 4 + len), out.length);
      out.length += len;
      reader.pos = p + 4 + len;
      reader.bitCnt = 0;
    } else if (type === 1 || type === 2) {
      let litTable;
      let distTable;
      if (type === 1) {
        ({ lit: litTable, dist: distTable } = getFixedTables());
      } else {
        const hlit = reader.bits(5) + 257;
        const hdist = reader.bits(5) + 1;
        const hclen = reader.bits(4) + 4;
        const codeLengths = new Uint8Array(19);
        for (let i = 0; i < hclen; i += 1) codeLengths[CODE_LENGTH_ORDER[i]] = reader.bits(3);
        const codeTable = buildHuffman(codeLengths);
        const lengths = new Uint8Array(hlit + hdist);
        let i = 0;
        while (i < lengths.length) {
          const symbol = decodeSymbol(reader, codeTable);
          if (symbol < 16) {
            lengths[i++] = symbol;
          } else if (symbol === 16) {
            if (i === 0) throw new BinaryError('deflate: repeat with no previous length');
            const repeat = 3 + reader.bits(2);
            const prev = lengths[i - 1];
            for (let r = 0; r < repeat; r += 1) lengths[i++] = prev;
          } else if (symbol === 17) {
            const repeat = 3 + reader.bits(3);
            for (let r = 0; r < repeat; r += 1) lengths[i++] = 0;
          } else {
            const repeat = 11 + reader.bits(7);
            for (let r = 0; r < repeat; r += 1) lengths[i++] = 0;
          }
          if (i > lengths.length) throw new BinaryError('deflate: code length overrun');
        }
        litTable = buildHuffman(lengths.subarray(0, hlit));
        distTable = buildHuffman(lengths.subarray(hlit));
      }

      for (;;) {
        const symbol = decodeSymbol(reader, litTable);
        if (symbol < 256) {
          out.push(symbol);
        } else if (symbol === 256) {
          break;
        } else {
          const lengthIndex = symbol - 257;
          if (lengthIndex >= LENGTH_BASE.length) throw new BinaryError('deflate: bad length symbol');
          const length = LENGTH_BASE[lengthIndex] + reader.bits(LENGTH_EXTRA[lengthIndex]);
          const distSymbol = decodeSymbol(reader, distTable);
          if (distSymbol >= DIST_BASE.length) throw new BinaryError('deflate: bad distance symbol');
          const distance = DIST_BASE[distSymbol] + reader.bits(DIST_EXTRA[distSymbol]);
          out.copyBack(distance, length);
        }
      }
    } else {
      throw new BinaryError('deflate: reserved block type 3');
    }

    if (final) break;
  }

  return out.finish();
}

/** Adler-32 checksum (RFC 1950). */
export function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * Inflate a zlib-wrapped stream (2-byte header + deflate + Adler-32).
 *
 * @param {Uint8Array} input
 * @param {{verify?: boolean, sizeHint?: number, maxSize?: number}} [options]
 * @returns {Uint8Array}
 */
export function inflateZlib(input, options = {}) {
  if (input.length < 6) throw new BinaryError('zlib: stream too short');
  const cmf = input[0];
  const flg = input[1];
  if ((cmf & 0x0f) !== 8) throw new BinaryError('zlib: unsupported compression method');
  if ((cmf * 256 + flg) % 31 !== 0) throw new BinaryError('zlib: bad header checksum');
  const output = inflateRaw(input.subarray(2, input.length - 4), options);
  if (options.verify !== false) {
    const expected =
      ((input[input.length - 4] << 24) |
        (input[input.length - 3] << 16) |
        (input[input.length - 2] << 8) |
        input[input.length - 1]) >>>
      0;
    if (adler32(output) !== expected) throw new BinaryError('zlib: Adler-32 mismatch');
  }
  return output;
}
