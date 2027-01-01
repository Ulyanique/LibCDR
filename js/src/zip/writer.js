/**
 * ZIP writer that preserves raw entry bytes.
 *
 * Two guarantees matter for a lossless CDR round-trip:
 *
 * 1. **Untouched entries are copied verbatim** (their compressed bytes, local
 *    header fields and extra fields), so `parse → write` is byte-identical.
 * 2. **Edited entries** are re-encoded (stored by default, or deflated when a
 *    `deflateRaw` implementation is supplied) while every other field of the
 *    entry is preserved.
 *
 * @module zip/writer
 */

import { BinaryError, NotImplementedError } from '../errors.js';
import { crc32 } from './crc32.js';
import { inflateRaw } from './inflate.js';

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const SIG_DATA_DESCRIPTOR = 0x08074b50;
const FLAG_UTF8 = 0x0800;

/**
 * @param {Uint8Array} bytes
 * @param {number} value
 */
function writeU16(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} value
 */
function writeU32(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

/**
 * @typedef {object} ZipWriteOptions
 * @property {'preserve'|'store'|'deflate'} [compression] default `preserve`
 *   (`preserve` stores edited entries; unedited ones are always raw-copied)
 * @property {(data: Uint8Array) => Uint8Array} [deflateRaw] required for `deflate`
 */

/**
 * Serialize a parsed archive (with optional edits) back to ZIP bytes.
 *
 * @param {import('./reader.js').ZipArchive} archive
 * @param {ZipWriteOptions} [options]
 * @returns {Uint8Array}
 */
export function writeArchive(archive, options = {}) {
  return concat(zipArchiveChunks(archive, options));
}

/**
 * Check the unedited serialization without allocating a second full archive.
 * This verifies bytes represented by the current writer, not the semantics of
 * opaque extra fields after a particular entry is intentionally changed.
 * @param {import('./reader.js').ZipArchive} archive
 * @param {Uint8Array} original
 * @returns {boolean}
 */
export function isZipRoundTripExact(archive, original) {
  let offset = 0;
  for (const chunk of zipArchiveChunks(archive)) {
    if (chunk.length > original.length - offset) return false;
    for (let index = 0; index < chunk.length; index++) {
      if (chunk[index] !== original[offset + index]) return false;
    }
    offset += chunk.length;
  }
  return offset === original.length;
}

/**
 * @param {import('./reader.js').ZipArchive} archive
 * @param {ZipWriteOptions} [options]
 * @returns {Uint8Array[]}
 */
function zipArchiveChunks(archive, options = {}) {
  const compression = options.compression ?? 'preserve';
  const encoder = new TextEncoder();
  const chunks = [];
  let offset = 0;

  /** @type {{entry: any, nameBytes: Uint8Array, localOffset: number, crc: number, method: number, flags: number, compressedSize: number, uncompressedSize: number}[]} */
  const written = [];

  for (const entry of archive.entries) {
    const nameBytes = encoder.encode(entry.name);
    let payload;
    let method = entry.method;
    let crcValue = entry.crc;
    let compressed;
    let uncompressedSize = entry.uncompressedSize;
    let compressedSize = entry.compressedSize;
    const descriptor = (entry.flags & FLAG_DATA_DESCRIPTOR) ? entry.dataDescriptor : null;
    let flags = descriptor ? entry.flags : entry.flags & ~FLAG_DATA_DESCRIPTOR;
    if (nameBytes.length === entry.name.length && !isAscii(entry.name)) {
      // Non-ASCII names keep the UTF-8 flag even when byte length matches.
      flags |= FLAG_UTF8;
    }

    if (entry.isModified) {
      entry._requireReadable();
      payload = entry.replacement;
      crcValue = crc32(payload);
      uncompressedSize = payload.length;
      if (compression === 'deflate') {
        if (typeof options.deflateRaw !== 'function') {
          throw new BinaryError(
            "compression: 'deflate' requires a deflateRaw(data) implementation",
          );
        }
        // A caller-supplied compressor is not assumed to be correct or pure.
        // Give it a copy, retain a copy of its output, and verify the raw
        // DEFLATE stream against the unchanged input before writing anything.
        const encoded = options.deflateRaw(Uint8Array.from(payload));
        if (!(encoded instanceof Uint8Array)) throw new BinaryError('deflateRaw must return a Uint8Array');
        compressed = Uint8Array.from(encoded);
        let decoded;
        try {
          decoded = inflateRaw(compressed, { sizeHint: Math.min(payload.length, 1 << 16), maxSize: payload.length });
        } catch (error) {
          throw new BinaryError('deflateRaw returned invalid or oversized DEFLATE data', { cause: error });
        }
        if (decoded.length !== payload.length || decoded.some((value, index) => value !== payload[index])) {
          throw new BinaryError('deflateRaw output does not match its input');
        }
        method = 8;
      } else {
        compressed = payload;
        method = 0;
      }
      compressedSize = compressed.length;
    } else {
      compressed = entry.rawData;
      method = entry.method;
      crcValue = entry.crc;
      compressedSize = entry.compressedSize;
      uncompressedSize = entry.uncompressedSize;
    }

    if (compressedSize > 0xffffffff || uncompressedSize > 0xffffffff || offset > 0xffffffff) {
      throw new NotImplementedError('writing archives larger than 4 GiB is not supported yet');
    }

    const localExtra = entry.localExtra ?? new Uint8Array(0);
    const header = new Uint8Array(30 + nameBytes.length + localExtra.length);
    writeU32(header, 0, SIG_LOCAL);
    writeU16(header, 4, entry.versionNeeded || 20);
    writeU16(header, 6, flags);
    writeU16(header, 8, method);
    writeU16(header, 10, entry.time);
    writeU16(header, 12, entry.date);
    writeU32(header, 14, descriptor && descriptor.localCrc === 0 ? 0 : crcValue);
    writeU32(header, 18, descriptor && descriptor.localCompressedSize === 0 ? 0 : compressedSize);
    writeU32(header, 22, descriptor && descriptor.localUncompressedSize === 0 ? 0 : uncompressedSize);
    writeU16(header, 26, nameBytes.length);
    writeU16(header, 28, localExtra.length);
    header.set(nameBytes, 30);
    header.set(localExtra, 30 + nameBytes.length);

    const localOffset = offset;
    chunks.push(header, compressed);
    offset += header.length + compressed.length;
    if (descriptor) {
      const dataDescriptor = new Uint8Array(descriptor.signed ? 16 : 12);
      const at = descriptor.signed ? 4 : 0;
      if (descriptor.signed) writeU32(dataDescriptor, 0, SIG_DATA_DESCRIPTOR);
      writeU32(dataDescriptor, at, crcValue);
      writeU32(dataDescriptor, at + 4, compressedSize);
      writeU32(dataDescriptor, at + 8, uncompressedSize);
      chunks.push(dataDescriptor);
      offset += dataDescriptor.length;
    }

    written.push({
      entry,
      nameBytes,
      localOffset,
      crc: crcValue,
      method,
      flags,
      compressedSize,
      uncompressedSize,
    });
  }

  const centralStart = offset;
  for (const item of written) {
    const { entry, nameBytes } = item;
    const centralExtra = entry.centralExtra ?? new Uint8Array(0);
    const commentBytes = encoder.encode(entry.comment ?? '');
    const header = new Uint8Array(46 + nameBytes.length + centralExtra.length + commentBytes.length);
    writeU32(header, 0, SIG_CENTRAL);
    writeU16(header, 4, entry.versionMadeBy || 20);
    writeU16(header, 6, entry.versionNeeded || 20);
    writeU16(header, 8, item.flags);
    writeU16(header, 10, item.method);
    writeU16(header, 12, entry.time);
    writeU16(header, 14, entry.date);
    writeU32(header, 16, item.crc);
    writeU32(header, 20, item.compressedSize);
    writeU32(header, 24, item.uncompressedSize);
    writeU16(header, 28, nameBytes.length);
    writeU16(header, 30, centralExtra.length);
    writeU16(header, 32, commentBytes.length);
    writeU16(header, 34, 0);
    writeU16(header, 36, entry.internalAttributes ?? 0);
    writeU32(header, 38, entry.externalAttributes ?? 0);
    writeU32(header, 42, item.localOffset);
    header.set(nameBytes, 46);
    header.set(centralExtra, 46 + nameBytes.length);
    header.set(commentBytes, 46 + nameBytes.length + centralExtra.length);
    chunks.push(header);
    offset += header.length;
  }

  const comment = archive.comment ?? new Uint8Array(0);
  const eocd = new Uint8Array(22 + comment.length);
  writeU32(eocd, 0, SIG_EOCD);
  writeU16(eocd, 4, 0);
  writeU16(eocd, 6, 0);
  writeU16(eocd, 8, written.length);
  writeU16(eocd, 10, written.length);
  writeU32(eocd, 12, offset - centralStart);
  writeU32(eocd, 16, centralStart);
  writeU16(eocd, 20, comment.length);
  eocd.set(comment, 22);
  chunks.push(eocd);

  return chunks;
}

/**
 * @param {Uint8Array[]} chunks
 * @returns {Uint8Array}
 */
function concat(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function isAscii(text) {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}
