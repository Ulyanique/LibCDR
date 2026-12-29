/**
 * ZIP reader tuned for CorelDRAW ZCF archives.
 *
 * The reader is intentionally byte-faithful: besides the decompressed payload it
 * keeps the *raw* local header fields, extra fields and the compressed bytes of
 * every entry. The writer re-emits those bytes verbatim, so an unmodified
 * document round-trips **byte-identically** (see `test/corpus.test.js`).
 *
 * @module zip/reader
 */

import { BinaryError, ResourceLimitError, UnsupportedFormatError } from '../errors.js';
import { inflateRaw } from './inflate.js';
import { crc32 } from './crc32.js';

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_DATA_DESCRIPTOR = 0x08074b50;
// General-purpose bits for encryption, strong encryption, and masked local
// header values. This reader cannot decode any of these representations.
const ENCRYPTION_FLAGS = 0x2041;

/** Compression methods understood by the reader. */
export const METHOD_STORED = 0;
export const METHOD_DEFLATE = 8;

/**
 * One ZIP entry with raw-header fidelity.
 */
export class ZipEntry {
  /**
   * @param {object} init
   */
  constructor(init) {
    /** @type {string} UTF-8 entry name */
    this.name = init.name;
    /** @type {number} */
    this.versionMadeBy = init.versionMadeBy;
    /** @type {number} */
    this.versionNeeded = init.versionNeeded;
    /** @type {number} */
    this.flags = init.flags;
    /** @type {number} General-purpose flags from the local header. */
    this.localFlags = init.localFlags ?? init.flags;
    /** @type {number} */
    this.method = init.method;
    /** @type {number} */
    this.time = init.time;
    /** @type {number} */
    this.date = init.date;
    /** @type {number} */
    this.crc = init.crc;
    /** @type {number} */
    this.compressedSize = init.compressedSize;
    /** @type {number} */
    this.uncompressedSize = init.uncompressedSize;
    /** @type {number} */
    this.diskStart = init.diskStart;
    /** @type {number} */
    this.internalAttributes = init.internalAttributes;
    /** @type {number} */
    this.externalAttributes = init.externalAttributes;
    /** @type {Uint8Array} central-directory extra field */
    this.centralExtra = init.centralExtra;
    /** @type {string} entry comment */
    this.comment = init.comment;
    /** @type {Uint8Array} local-header extra field */
    this.localExtra = init.localExtra;
    /** @type {number} local header offset as stored */
    this.localHeaderOffset = init.localHeaderOffset;
    /** @type {number} actual data offset in the archive */
    this.dataOffset = init.dataOffset;
    /** @type {Uint8Array} raw (still compressed) bytes */
    this.rawData = init.rawData;
    /** @type {Uint8Array|null} replacement payload when edited */
    this.replacement = null;
    /** @type {boolean} true when the entry was parsed with ZIP64 extra fields */
    this.zip64 = Boolean(init.zip64);
    /** Local ZIP64 size markers may occur even if central sizes fit in 32 bits. @internal */
    this.localZip64Sizes = Boolean(init.localZip64Sizes);
    /** @type {{signed: boolean, localCrc: number, localCompressedSize: number, localUncompressedSize: number}|null} verified 32-bit data descriptor */
    this.dataDescriptor = init.dataDescriptor ?? null;
    /** @type {string[]} Parse-time header discrepancies; not a complete ZIP validation. */
    this.headerIssues = init.headerIssues ?? [];
  }

  /** Encryption-related bits in either header; does not authenticate contents. */
  get hasEncryptionFlag() {
    return Boolean((this.flags | this.localFlags) & ENCRYPTION_FLAGS);
  }

  /** Reject unsupported or conflicting headers rather than returning misleading bytes. @internal */
  _requireReadable() {
    if (this.hasEncryptionFlag) throw new UnsupportedFormatError(`ZIP entry '${this.name}' has unsupported encryption-related flags`);
    if (this.headerIssues.length) throw new BinaryError(`ZIP entry '${this.name}' has conflicting headers or sizes: ${this.headerIssues.join(', ')}`);
  }

  /** True for directory entries. */
  get isDirectory() {
    return this.name.endsWith('/');
  }

  /** True when a caller replaced the payload. */
  get isModified() {
    return this.replacement !== null;
  }

  /**
   * Decompressed payload.
   * @returns {Uint8Array}
   */
  data() {
    this._requireReadable();
    if (this.replacement) return this.replacement;
    if (this.method === METHOD_STORED) return this.rawData;
    if (this.method === METHOD_DEFLATE) {
      // ZIP metadata is untrusted: never allocate its claimed size up front,
      // and abort as soon as the stream exceeds the declared output length.
      const out = inflateRaw(this.rawData, {
        sizeHint: Math.min(this.uncompressedSize, 1 << 16),
        maxSize: this.uncompressedSize,
      });
      if (out.length !== this.uncompressedSize) {
        throw new BinaryError(
          `deflate size mismatch for '${this.name}': ${out.length} != ${this.uncompressedSize}`,
        );
      }
      return out;
    }
    throw new UnsupportedFormatError(
      `unsupported ZIP compression method ${this.method} for '${this.name}'`,
    );
  }

  /**
   * Verify the decompressed payload against the central directory CRC and size.
   * This reads the entire entry and can throw for unsupported compression.
   * CRC-32 detects accidental corruption; it is not authentication.
   * @returns {void}
   */
  verifyCrc() {
    const payload = this.data();
    if (payload.length !== this.uncompressedSize) {
      throw new BinaryError(`ZIP size mismatch for '${this.name}': ${payload.length} != ${this.uncompressedSize}`);
    }
    const actual = crc32(payload);
    if (actual !== (this.crc >>> 0)) {
      throw new BinaryError(`ZIP CRC-32 mismatch for '${this.name}': ${actual.toString(16).padStart(8, '0')} != ${(this.crc >>> 0).toString(16).padStart(8, '0')}`);
    }
  }

  /**
   * UTF-8 / Latin-1 text payload.
   * @returns {string}
   */
  text() {
    return new TextDecoder('utf-8', { fatal: false }).decode(this.data());
  }

  /**
   * Replace the payload (validated lazily on write).
   * @param {Uint8Array|string} payload
   */
  setData(payload) {
    this._requireReadable();
    this.replacement =
      typeof payload === 'string' ? new TextEncoder().encode(payload) : Uint8Array.from(payload);
    this.crc = crc32(this.replacement);
    this.uncompressedSize = this.replacement.length;
    return this;
  }
}

/** Parsed ZIP archive. */
export class ZipArchive {
  /**
   * @param {Uint8Array} bytes
   * @param {ZipEntry[]} entries
   * @param {{comment: Uint8Array, startOffset: number, eocdOffset: number}} tail
   */
  constructor(bytes, entries, tail) {
    /** @type {Uint8Array} */
    this.bytes = bytes;
    /** @type {ZipEntry[]} */
    this.entries = entries;
    /** @type {Uint8Array} archive comment */
    this.comment = tail.comment;
    /** @type {number} offset of the central directory (for diagnostics) */
    this.centralDirectoryOffset = tail.startOffset;
    /** @type {number} */
    this.eocdOffset = tail.eocdOffset;
    /** @type {Map<string, ZipEntry>} */
    this.byName = new Map(entries.map((e) => [e.name, e]));
  }

  /**
   * Parse a ZIP archive from bytes.
   * @param {Uint8Array} bytes
   * @param {{maxZipEntryBytes?: number, maxZipTotalBytes?: number, maxZipEntries?: number}} [limits]
   * @returns {ZipArchive}
   */
  static parse(bytes, limits = {}) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('ZipArchive.parse expects a Uint8Array');
    for (const name of ['maxZipEntryBytes', 'maxZipTotalBytes', 'maxZipEntries']) {
      const value = limits[name];
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw new RangeError(`${name} must be a non-negative safe integer`);
      }
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const eocd = findEocd(bytes);
    if (eocd < 0) throw new UnsupportedFormatError('not a ZIP archive: end-of-central-directory record not found');

    let entryCount = view.getUint16(eocd + 10, true);
    let cdSize = view.getUint32(eocd + 12, true);
    let cdOffset = view.getUint32(eocd + 16, true);
    const commentLength = view.getUint16(eocd + 20, true);
    const comment = bytes.subarray(eocd + 22, eocd + 22 + commentLength);

    // ZIP64 locator, when present.
    if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locator = findSignatureBackwards(bytes, SIG_ZIP64_LOCATOR, eocd);
      if (locator < 0 || locator + 20 > eocd) throw new BinaryError('ZIP64: missing or truncated locator');
      const z64 = Number(view.getBigUint64(locator + 8, true));
      if (!Number.isSafeInteger(z64) || z64 + 56 > locator) {
        throw new BinaryError('ZIP64: end-of-central-directory record out of bounds');
      }
      if (view.getUint32(z64, true) !== SIG_ZIP64_EOCD) {
        throw new BinaryError('ZIP64: bad end-of-central-directory signature');
      }
      const z64size = Number(view.getBigUint64(z64 + 4, true));
      if (!Number.isSafeInteger(z64size) || z64size < 44 || z64 + 12 + z64size > locator) {
        throw new BinaryError('ZIP64: invalid end-of-central-directory record size');
      }
      entryCount = Number(view.getBigUint64(z64 + 32, true));
      cdSize = Number(view.getBigUint64(z64 + 40, true));
      cdOffset = Number(view.getBigUint64(z64 + 48, true));
    }

    if (!Number.isSafeInteger(entryCount) || !Number.isSafeInteger(cdOffset) || !Number.isSafeInteger(cdSize)) {
      throw new BinaryError('ZIP: unsafe ZIP64 directory values');
    }
    const cdEnd = cdOffset + cdSize;
    if (!Number.isSafeInteger(cdEnd) || cdEnd > eocd) {
      throw new BinaryError('ZIP: central directory out of bounds');
    }
    if (limits.maxZipEntries !== undefined && entryCount > limits.maxZipEntries) {
      throw new ResourceLimitError(`ZIP: entry count ${entryCount} exceeds maxZipEntries ${limits.maxZipEntries}`);
    }
    const entries = [];
    let totalSize = 0;
    let pos = cdOffset;
    for (let i = 0; i < entryCount; i += 1) {
      if (pos + 46 > cdEnd) throw new BinaryError('ZIP: truncated central directory');
      if (view.getUint32(pos, true) !== SIG_CENTRAL) {
        throw new BinaryError(`ZIP: bad central directory signature at ${pos}`);
      }
      const versionMadeBy = view.getUint16(pos + 4, true);
      const versionNeeded = view.getUint16(pos + 6, true);
      const flags = view.getUint16(pos + 8, true);
      const method = view.getUint16(pos + 10, true);
      const time = view.getUint16(pos + 12, true);
      const date = view.getUint16(pos + 14, true);
      const crc = view.getUint32(pos + 16, true);
      let compressedSize = view.getUint32(pos + 20, true);
      let uncompressedSize = view.getUint32(pos + 24, true);
      const nameLength = view.getUint16(pos + 28, true);
      const extraLength = view.getUint16(pos + 30, true);
      const entryCommentLength = view.getUint16(pos + 32, true);
      const diskStart = view.getUint16(pos + 34, true);
      const internalAttributes = view.getUint16(pos + 36, true);
      const externalAttributes = view.getUint32(pos + 38, true);
      let localHeaderOffset = view.getUint32(pos + 42, true);
      const recordEnd = pos + 46 + nameLength + extraLength + entryCommentLength;
      if (recordEnd > cdEnd) throw new BinaryError('ZIP: central directory entry out of bounds');

      const nameBytes = bytes.subarray(pos + 46, pos + 46 + nameLength);
      const centralExtra = bytes.subarray(pos + 46 + nameLength, pos + 46 + nameLength + extraLength);
      const entryComment = bytes.subarray(
        pos + 46 + nameLength + extraLength,
        pos + 46 + nameLength + extraLength + entryCommentLength,
      );

      // ZIP64 extended information extra field (0x0001).
      let zip64 = false;
      const z64field = findExtraField(centralExtra, 0x0001);
      const needsZip64 = uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localHeaderOffset === 0xffffffff;
      if (needsZip64 && !z64field) throw new BinaryError('ZIP64: missing entry extra field');
      if (z64field) {
        zip64 = true;
        let p = 0;
        const read64 = () => {
          if (p + 8 > z64field.byteLength) throw new BinaryError('ZIP64: truncated entry extra field');
          const value = Number(z64field.getBigUint64(p, true));
          p += 8;
          return value;
        };
        if (uncompressedSize === 0xffffffff) uncompressedSize = read64();
        if (compressedSize === 0xffffffff) compressedSize = read64();
        if (localHeaderOffset === 0xffffffff) localHeaderOffset = read64();
      }

      if (![uncompressedSize, compressedSize, localHeaderOffset].every(Number.isSafeInteger)) {
        throw new BinaryError('ZIP: unsafe ZIP64 entry values');
      }
      // Preflight every entry, including ones not normally opened, before the
      // document parser can catch errors and accidentally hide a limit breach.
      // Stored data is returned directly, so account for its compressed size too.
      const budgetSize = method === METHOD_STORED ? Math.max(uncompressedSize, compressedSize) : uncompressedSize;
      if (limits.maxZipEntryBytes !== undefined && budgetSize > limits.maxZipEntryBytes) {
        throw new ResourceLimitError(`ZIP: entry '${decodeName(nameBytes)}' exceeds maxZipEntryBytes ${limits.maxZipEntryBytes}`);
      }
      totalSize += budgetSize;
      if (!Number.isSafeInteger(totalSize)) throw new BinaryError('ZIP: unsafe total size');
      if (limits.maxZipTotalBytes !== undefined && totalSize > limits.maxZipTotalBytes) {
        throw new ResourceLimitError(`ZIP: entries exceed maxZipTotalBytes ${limits.maxZipTotalBytes}`);
      }

      if (localHeaderOffset + 30 > bytes.length) throw new BinaryError('ZIP: bad local header offset');
      if (view.getUint32(localHeaderOffset, true) !== SIG_LOCAL) {
        throw new BinaryError(`ZIP: bad local header signature for '${decodeName(nameBytes)}'`);
      }
      const localNameLength = view.getUint16(localHeaderOffset + 26, true);
      const localExtraLength = view.getUint16(localHeaderOffset + 28, true);
      const localExtra = bytes.subarray(
        localHeaderOffset + 30 + localNameLength,
        localHeaderOffset + 30 + localNameLength + localExtraLength,
      );
      const dataOffset = localHeaderOffset + 30 + localNameLength + localExtraLength;
      const dataEnd = dataOffset + compressedSize;
      if (dataEnd > bytes.length) throw new BinaryError('ZIP: entry payload out of bounds');

      // Only recognize unambiguous standard 32-bit descriptors whose fields
      // match the central directory. Unknown/ZIP64 forms remain readable but
      // are not claimed by the writer's byte-exact rewrite check.
      /** @type {{signed: boolean, localCrc: number, localCompressedSize: number, localUncompressedSize: number}|null} */
      let dataDescriptor = null;
      const localFlags = view.getUint16(localHeaderOffset + 6, true);
      const localCrc = view.getUint32(localHeaderOffset + 14, true);
      const localCompressedSize = view.getUint32(localHeaderOffset + 18, true);
      const localUncompressedSize = view.getUint32(localHeaderOffset + 22, true);
      const localZip64Sizes = localCompressedSize === 0xffffffff || localUncompressedSize === 0xffffffff;
      const localName = bytes.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + localNameLength);
      /** @type {string[]} */
      const headerIssues = [];
      if (localName.length !== nameBytes.length || localName.some((value, index) => value !== nameBytes[index])) headerIssues.push('name');
      if (localFlags !== flags) headerIssues.push('flags');
      if (view.getUint16(localHeaderOffset + 8, true) !== method) headerIssues.push('method');
      const encryptionFlagged = Boolean((flags | localFlags) & ENCRYPTION_FLAGS);
      if (!encryptionFlagged && method === METHOD_STORED && compressedSize !== uncompressedSize) headerIssues.push('stored-size');
      // With a descriptor the local sizes may legitimately be zero; ZIP64
      // local sizes need their own extra-field interpretation. Neither case is
      // claimed as verified by this comparison.
      if (!encryptionFlagged && !((flags | localFlags) & 8) && !zip64 && !localZip64Sizes) {
        if (localCrc !== crc) headerIssues.push('crc');
        if (localCompressedSize !== compressedSize) headerIssues.push('compressed-size');
        if (localUncompressedSize !== uncompressedSize) headerIssues.push('uncompressed-size');
      }
      if ((flags & 8) && (localFlags & 8) && !zip64 &&
          (localCrc === 0 || localCrc === crc) &&
          (localCompressedSize === 0 || localCompressedSize === compressedSize) &&
          (localUncompressedSize === 0 || localUncompressedSize === uncompressedSize)) {
        /** @param {number} start */
        const matches = (start) => start + 12 <= cdOffset &&
          view.getUint32(start, true) === crc &&
          view.getUint32(start + 4, true) === compressedSize &&
          view.getUint32(start + 8, true) === uncompressedSize;
        const unsigned = matches(dataEnd);
        const signed = dataEnd + 16 <= cdOffset && view.getUint32(dataEnd, true) === SIG_DATA_DESCRIPTOR && matches(dataEnd + 4);
        if (signed !== unsigned) dataDescriptor = { signed, localCrc, localCompressedSize, localUncompressedSize };
      }

      entries.push(
        new ZipEntry({
          name: decodeName(nameBytes),
          versionMadeBy,
          versionNeeded,
          flags,
          localFlags,
          method,
          time,
          date,
          crc,
          compressedSize,
          uncompressedSize,
          diskStart: diskStart === 0xffff ? 0 : diskStart,
          internalAttributes,
          externalAttributes,
          centralExtra,
          comment: decodeName(entryComment),
          localExtra,
          localHeaderOffset,
          dataOffset,
          rawData: bytes.subarray(dataOffset, dataEnd),
          zip64,
          localZip64Sizes,
          dataDescriptor,
          headerIssues,
        }),
      );

      pos += 46 + nameLength + extraLength + entryCommentLength;
    }

    return new ZipArchive(bytes, entries, { comment, startOffset: cdOffset, eocdOffset: eocd });
  }

  /** True when a parsed entry has a detected local/central header conflict. */
  hasHeaderIssues() {
    return this.entries.some(entry => entry.headerIssues.length > 0);
  }

  /**
   * Summarize a bounded set of detected discrepancies. Local CRC/size
   * comparison is skipped for ZIP64, descriptor and encryption-flagged entries.
   * @returns {{entries: number, localSizeComparisonSkipped: number, examples: {name: string, issues: string[], nameTruncated: boolean}[], truncated: boolean}}
   */
  headerIssueSummary() {
    const result = { entries: 0, localSizeComparisonSkipped: 0,
      examples: /** @type {{name: string, issues: string[], nameTruncated: boolean}[]} */ ([]), truncated: false };
    for (const entry of this.entries) {
      if (entry.zip64 || entry.localZip64Sizes || ((entry.flags | entry.localFlags) & (8 | ENCRYPTION_FLAGS))) result.localSizeComparisonSkipped++;
      if (!entry.headerIssues.length) continue;
      result.entries++;
      if (result.examples.length < 20) result.examples.push({
        name: entry.name.slice(0, 256), issues: [...entry.headerIssues], nameTruncated: entry.name.length > 256,
      });
      else result.truncated = true;
    }
    return result;
  }

  /**
   * Count entries whose local or central header has encryption-related bits.
   * Examples are bounded and do not imply that the payload was decrypted.
   * @returns {{entries: number, examples: {name: string, flags: number, localFlags: number, nameTruncated: boolean}[], truncated: boolean}}
   */
  encryptionFlagSummary() {
    const result = { entries: 0, examples: /** @type {{name: string, flags: number, localFlags: number, nameTruncated: boolean}[]} */ ([]), truncated: false };
    for (const entry of this.entries) {
      if (!entry.hasEncryptionFlag) continue;
      result.entries++;
      if (result.examples.length < 20) result.examples.push({
        name: entry.name.slice(0, 256), flags: entry.flags, localFlags: entry.localFlags, nameTruncated: entry.name.length > 256,
      });
      else result.truncated = true;
    }
    return result;
  }

  /** Whether multiple central-directory entries decode to the same name. */
  hasDuplicateNames() {
    const seen = new Set();
    for (const entry of this.entries) {
      if (seen.has(entry.name)) return true;
      seen.add(entry.name);
    }
    return false;
  }

  /**
   * Inventory duplicate decoded names. Examples are bounded; callers can
   * inspect `entries` for the full list and individual payloads.
   * @returns {{groups: number, extraEntries: number, examples: {name: string, count: number, nameTruncated: boolean}[], truncated: boolean}}
   */
  duplicateNameSummary() {
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const entry of this.entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
    const result = { groups: 0, extraEntries: 0, examples: /** @type {{name: string, count: number, nameTruncated: boolean}[]} */ ([]), truncated: false };
    for (const [name, count] of counts) {
      if (count < 2) continue;
      result.groups++;
      result.extraEntries += count - 1;
      if (result.examples.length < 20) result.examples.push({ name: name.slice(0, 256), count, nameTruncated: name.length > 256 });
      else result.truncated = true;
    }
    return result;
  }

  /**
   * @param {string} name
   * @returns {boolean}
   */
  has(name) {
    return this.byName.has(name);
  }

  /**
   * @param {string} name
   * @returns {ZipEntry|undefined}
   */
  entry(name) {
    return this.byName.get(name);
  }

  /**
   * Decompressed payload of an entry.
   * @param {string} name
   * @returns {Uint8Array}
   */
  read(name) {
    const entry = this.byName.get(name);
    if (!entry) throw new BinaryError(`ZIP entry not found: '${name}'`);
    return entry.data();
  }

  /** Verify every entry, including entries the CDR model may not otherwise read. */
  verifyCrc() {
    for (const entry of this.entries) entry.verifyCrc();
  }

  /** Entry names in archive order. */
  get names() {
    return this.entries.map((e) => e.name);
  }
}

/**
 * Locate the end-of-central-directory record.
 * @param {Uint8Array} bytes
 * @returns {number} offset or -1
 */
function findEocd(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const min = Math.max(0, bytes.length - 0xffff - 22);
  for (let i = bytes.length - 22; i >= min; i -= 1) {
    if (view.getUint32(i, true) === SIG_EOCD) {
      const commentLength = view.getUint16(i + 20, true);
      if (i + 22 + commentLength <= bytes.length) return i;
    }
  }
  return -1;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} signature
 * @param {number} until
 * @returns {number}
 */
function findSignatureBackwards(bytes, signature, until) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = until - 4; i >= 0; i -= 1) {
    if (view.getUint32(i, true) === signature) return i;
  }
  return -1;
}

/**
 * Find an extra-field block by header id.
 * @param {Uint8Array} extra
 * @param {number} headerId
 * @returns {DataView|null}
 */
function findExtraField(extra, headerId) {
  const view = new DataView(extra.buffer, extra.byteOffset, extra.byteLength);
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const id = view.getUint16(pos, true);
    const size = view.getUint16(pos + 2, true);
    if (pos + 4 + size > extra.length) return null;
    if (id === headerId) {
      return new DataView(extra.buffer, extra.byteOffset + pos + 4, size);
    }
    pos += 4 + size;
  }
  return null;
}

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function decodeName(bytes) {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}
