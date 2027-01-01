/**
 * ZCF container (ZIP based) handling.
 *
 * Two container layouts exist in the wild — both are **Verified** on the sample
 * corpus:
 *
 * | Layout        | Versions        | RIFF stream        | Stream table                    |
 * |---------------|-----------------|--------------------|---------------------------------|
 * | `modern`      | X8 … 2026 (16+) | `content/root.dat` | `content/data/` + `dataFileList.dat` |
 * | `legacy-x7`   | X7 (CoreVersion 1500) | `content/riffData.cdr` | — (no indirection model)   |
 * | `raw-riff`    | X3 … X6 (`CDRB`) | the file itself     | — (no ZIP at all)          |
 *
 * X7 also uses a different MIME type (`application/x-vnd.corel.draw.document+zip`)
 * and different sidecar paths (`metadata/metadata.xml`, `links.xml`).
 *
 * `raw-riff` is the pre-ZIP container: the file *is* a RIFF document
 * (`RIFF … CDRB`), its drawing sits in a `LIST cmpr` of `CPng` zlib frames, and
 * the chunk sizes come from a trailing `u32` table — the same compression
 * scheme X7 later reused inside its ZIP (`targetMark.cdr` is verified). Such
 * files carry no streams, so edits are refused rather than silently dropped.
 *
 * @module container/zcf
 */

import { BinaryError, EditError, ResourceLimitError, UnsupportedFormatError } from '../errors.js';
import { ZipArchive } from '../zip/reader.js';
import { fourccAt } from '../binary/reader.js';
import { isZipRoundTripExact, writeArchive } from '../zip/writer.js';
import { RiffFile } from '../riff.js';
import { decodeX7Riff, buildX7Riff } from './x7.js';
import { parseDataFileList, dataFilePath } from '../indirection.js';
import { parseMetadata } from '../xml.js';
import {
  MODERN_LAYOUT_MIN_CORE_VERSION,
  coreVersionForFormType,
  versionInfo,
} from '../format-version.js';

/** MIME type of modern (X8+) ZCF documents. */
export const MIME_ZCF_MODERN = 'application/x-vnd.corel.zcf.draw.document+zip';

/** MIME type of CorelDRAW X7 documents. */
export const MIME_ZCF_LEGACY = 'application/x-vnd.corel.draw.document+zip';

/** Modern root RIFF path. */
export const ROOT_DAT = 'content/root.dat';

/** X7 root RIFF path. */
export const ROOT_DAT_X7 = 'content/riffData.cdr';

/** Stream list path. */
export const DATA_FILE_LIST = 'content/dataFileList.dat';

/**
 * @typedef {'modern'|'legacy-x7'|'raw-riff'|'unknown'} ContainerLayout
 */

/** RIFF form letters of a bare (ZIP-less) CorelDRAW document. */
const RAW_RIFF_FORMS = new Set(['CDRB', 'CDRA', 'CDRC', 'CDRD', 'CDRE', 'CDR ']);

/** Opened CDR archive: container + sidecars + RIFF access. */
export class CdrArchive {
  /**
   * @param {Uint8Array} bytes
   * @param {ZipArchive|null} zip `null` for a bare RIFF document
   * @param {{strictMimetype?: boolean, maxCpngFrameBytes?: number, maxCpngTotalBytes?: number}} [options]
   */
  constructor(bytes, zip, options = {}) {
    for (const name of ['maxCpngFrameBytes', 'maxCpngTotalBytes']) {
      const value = options[name];
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw new RangeError(`${name} must be a non-negative safe integer`);
      }
    }
    this._cpngLimits = { maxCpngFrameBytes: options.maxCpngFrameBytes, maxCpngTotalBytes: options.maxCpngTotalBytes };
    /** @type {Uint8Array} original archive bytes */
    this.bytes = bytes;
    /** @type {ZipArchive|null} */
    this.zip = zip;
    /** @type {string[]} warnings collected while parsing the container layout */
    this._layoutWarnings = [];
    const mimetypeEntry = zip ? zip.entry('mimetype') : null;
    /** @type {string} */
    this.mimetype = mimetypeEntry ? mimetypeEntry.text().trim() : '';
    /** @type {boolean} */
    this.strictMimetype = options.strictMimetype ?? true;
    /** @type {ContainerLayout} */
    this.layout = this.detectLayout();
    // A bare RIFF document has no MIME type and no streams to check: the form
    // letter is the container.
    if (this.strictMimetype && this.layout !== 'raw-riff' && !this.isKnownMimetype(this.mimetype)) {
      // X7-era writers often store no `mimetype` entry at all (`colorBarR7.cdr`
      // and the rest of that set). A CorelDRAW RIFF inside the ZIP identifies
      // the container just as well as the MIME string does, so the check only
      // rejects archives that carry neither.
      if (this.layout === 'unknown') {
        throw new UnsupportedFormatError(
          `unsupported MIME type '${this.mimetype}' (expected a CorelDRAW ZCF document)`,
        );
      }
      this._layoutWarnings.push(
        `archive carries no CorelDRAW mimetype; recognised by its ${this.rootPath} entry`,
      );
    }
    /** @type {string[]} */
    this.dataFileList = this.readDataFileList();
    /** @type {RiffFile|null} lazily parsed root RIFF */
    this._riff = null;
    /** @type {RiffFile|null} container tree of a bare RIFF document */
    this._outerRiff = null;
    /** @type {Map<string, Uint8Array>} dirty stream buffers */
    this._streamOverrides = new Map();
    /** @type {Map<string, Uint8Array>} dirty non-stream entries */
    this._entryOverrides = new Map();
    /** @type {Record<string, any>|null} */
    this._metadata = null;

  }

  /**
   * Parse a `.cdr` file from bytes.
   *
   * @param {Uint8Array|ArrayBuffer} input
   * @param {{strictMimetype?: boolean, verifyZipCrc?: boolean, maxZipEntryBytes?: number, maxZipTotalBytes?: number, maxZipEntries?: number, maxCpngFrameBytes?: number, maxCpngTotalBytes?: number}} [options]
   * @returns {CdrArchive}
   */
  static open(input, options = {}) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (isRawRiffDocument(bytes)) return new CdrArchive(bytes, null, options);
    const zip = ZipArchive.parse(bytes, options);
    // Verify outside best-effort sidecar parsing, which can suppress read errors.
    // This is opt-in: every entry is decompressed, including unused resources.
    if (options.verifyZipCrc) zip.verifyCrc();
    return new CdrArchive(bytes, zip, options);
  }

  /** `true` when every payload lives inline in the RIFF (no `data/*.dat`). */
  get inlinePayloads() {
    return this.layout === 'legacy-x7' || this.layout === 'raw-riff';
  }

  /**
   * @param {string} mimetype
   * @returns {boolean}
   */
  isKnownMimetype(mimetype) {
    return mimetype === MIME_ZCF_MODERN || mimetype === MIME_ZCF_LEGACY;
  }

  /** @returns {ContainerLayout} */
  detectLayout() {
    if (!this.zip) return 'raw-riff';
    if (this.zip.has(ROOT_DAT) && this.zip.has(DATA_FILE_LIST)) return 'modern';
    if (this.zip.has(ROOT_DAT)) return 'modern';
    if (this.zip.has(ROOT_DAT_X7)) return 'legacy-x7';
    return 'unknown';
  }

  /** @returns {string[]} */
  readDataFileList() {
    const entry = this.zip ? this.zip.entry(DATA_FILE_LIST) : null;
    if (!entry) return [];
    try {
      return parseDataFileList(entry.text());
    } catch {
      return [];
    }
  }

  /** Archive entry names in file order. */
  get entries() {
    return this.zip ? this.zip.entries : [];
  }

  /** @param {string} path */
  has(path) {
    return this._entryOverrides.has(path) || Boolean(this.zip?.has(path));
  }

  /**
   * Read an entry (original or edited).
   * @param {string} path
   * @returns {Uint8Array}
   */
  read(path) {
    this.zip?.entry(path)?._requireReadable();
    const stream = this._streamOverrides.get(path);
    if (stream) return stream;
    const override = this._entryOverrides.get(path);
    if (override) return override;
    if (!this.zip) throw new BinaryError(`raw RIFF document has no entries: '${path}'`);
    return this.zip.read(path);
  }

  /**
   * Read an entry as UTF-8 text.
   * @param {string} path
   * @returns {string}
   */
  readText(path) {
    return new TextDecoder('utf-8', { fatal: false }).decode(this.read(path));
  }

  /**
   * Replace an archive entry (marks the archive dirty).
   * @param {string} path
   * @param {Uint8Array|string} payload
   */
  replaceEntry(path, payload) {
    this.zip?.entry(path)?._requireReadable();
    const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
    this._entryOverrides.set(path, bytes);
    this._streamOverrides.delete(path);
    this._riff = null;
    return this;
  }

  /** Metadata sidecar path for this layout. */
  get metadataPath() {
    if (!this.zip) return null;
    if (this.zip.has('META-INF/metadata.xml')) return 'META-INF/metadata.xml';
    if (this.zip.has('metadata/metadata.xml')) return 'metadata/metadata.xml';
    return null;
  }

  /** `META-INF/container.xml` (modern layout only). */
  get containerXmlPath() {
    return this.zip?.has('META-INF/container.xml') ? 'META-INF/container.xml' : null;
  }

  /** Parsed document metadata. */
  get metadata() {
    if (this._metadata) return this._metadata;
    const path = this.metadataPath;
    if (!path) {
      this._metadata = parseMetadata('');
      return this._metadata;
    }
    this._metadata = parseMetadata(this.readText(path));
    return this._metadata;
  }

  /** Root RIFF path for this layout. */
  get rootPath() {
    if (!this.zip) return null;
    if (this.zip.has(ROOT_DAT)) return ROOT_DAT;
    if (this.zip.has(ROOT_DAT_X7)) return ROOT_DAT_X7;
    return null;
  }

  /**
   * Parsed root RIFF (cached).
   *
   * For `legacy-x7` archives this is the **decompressed** tree: the CPng frames
   * are inflated and the chunk sizes taken from the trailing size table, so
   * `bytes` is the body (`LIST 'doc ' …`, no `RIFF` wrapper) rather than the
   * stored `riffData.cdr`. Use {@link CdrArchive#read} for the stored bytes.
   *
   * @returns {RiffFile}
   */
  riff() {
    if (this._riff) return this._riff;
    if (this.layout === 'raw-riff') {
      this._riff = this._parseRawRiff();
      return this._riff;
    }
    const path = this.rootPath;
    if (!path) throw new UnsupportedFormatError('archive has no RIFF root (root.dat / riffData.cdr)');
    const bytes = this.read(path);
    this._riff =
      this.layout === 'legacy-x7' ? this._parseLegacyRiff(bytes, path) : RiffFile.parse(bytes, { source: path });
    return this._riff;
  }

  /**
   * Bare `RIFF … CDRB`: the drawing is a `LIST cmpr` of `CPng` frames plus a
   * size table, exactly like X7's `riffData.cdr` (the ZIP was added in X7, the
   * compression was not). Files without frames are read as a plain RIFF tree.
   *
   * @private
   * @returns {RiffFile}
   */
  _parseRawRiff() {
    const form = fourccAt(this.bytes, 8).trim();
    // The container-level tree (`vrsn`, `DISP`, `LIST cmpr`, `iccp`…) is what
    // `previews` and colour-profile queries walk; the document body below is a
    // different byte range.
    this._outerRiff = RiffFile.parse(this.bytes, { source: 'raw-riff' });
    /** @type {import('./x7.js').X7RiffPayload|null} */
    let payload = null;
    try {
      payload = decodeX7Riff(this.bytes, this._cpngLimits);
    } catch (error) {
      if (error instanceof ResourceLimitError) throw error;
      this._layoutWarnings.push(`raw RIFF body could not be inflated: ${error.message}`);
    }
    if (payload?.sizeTable) {
      try {
        const riff = buildX7Riff(payload, { source: 'raw-riff', formType: form });
        riff.warnings.unshift(...this._layoutWarnings, ...payload.warnings);
        return riff;
      } catch (error) {
        this._layoutWarnings.push(`raw RIFF body could not be rebuilt: ${error.message}`);
      }
    } else if (payload) {
      this._layoutWarnings.push(...payload.warnings);
    }
    const fallback = RiffFile.parse(this.bytes, { source: 'raw-riff' });
    fallback.warnings.unshift(...this._layoutWarnings);
    return fallback;
  }

  /**
   * X7: inflate the block container, then rebuild the tree from the size table.
   * Falls back to a tolerant plain RIFF walk when the table cannot be found.
   *
   * @private
   * @param {Uint8Array} bytes stored `content/riffData.cdr`
   * @param {string} path
   * @returns {RiffFile}
   */
  _parseLegacyRiff(bytes, path) {
    /** @type {import('./x7.js').X7RiffPayload|null} */
    let payload = null;
    try {
      payload = decodeX7Riff(bytes, this._cpngLimits);
    } catch (error) {
      if (error instanceof ResourceLimitError) throw error;
      this._layoutWarnings.push(`X7 container could not be inflated: ${error.message}`);
    }
    if (payload?.sizeTable) {
      try {
        const riff = buildX7Riff(payload, { source: path, formType: fourccAt(bytes, 8) });
        const inherited = [...this._layoutWarnings, ...payload.warnings];
        riff.warnings.unshift(...inherited);
        return riff;
      } catch (error) {
        this._layoutWarnings.push(`X7 body could not be rebuilt: ${error.message}`);
      }
    } else if (payload) {
      this._layoutWarnings.push(...payload.warnings);
    }
    const fallback = RiffFile.parse(bytes, { source: path });
    fallback.warnings.unshift(...this._layoutWarnings);
    return fallback;
  }

  /**
   * Container-level RIFF tree of a bare `CDRB` file (the stored bytes).
   *
   * The document body that {@link CdrArchive#riff} returns is decompressed and
   * starts at `LIST 'doc '`; `DISP`, `iccp` and `vrsn` sit beside it in the
   * original file, so anything that needs the *stored* tree uses this.
   *
   * @returns {RiffFile|null}
   */
  get outerRiff() {
    if (this.layout === 'raw-riff' && !this._outerRiff) this._parseRawRiff();
    return this._outerRiff ?? null;
  }

  /**
   * Declared CoreVersion: metadata first, then the RIFF form letter.
   * @returns {number|null}
   */
  coreVersion() {
    const fromMetadata = this.metadata.coreVersion;
    if (typeof fromMetadata === 'number') return fromMetadata;
    const form = this.riff().formType;
    return form ? coreVersionForFormType(form) : null;
  }

  /** Full version record. */
  version() {
    const coreVersion = this.coreVersion();
    if (coreVersion === null) return null;
    const info = versionInfo(coreVersion);
    if (!info) return null;
    const form = this.riff().formType.trim();
    const consistent = info.form === form;
    return { ...info, detectedForm: form, formMatches: consistent };
  }

  /**
   * Stream buffer for `content/data/<basename>` (lazily cached, copy-on-write).
   * @param {string} basename
   * @returns {Uint8Array|undefined}
   */
  streamByBasename(basename) {
    const path = dataFilePath(basename);
    return this.streamByPath(path);
  }

  /**
   * Stream buffer by archive path, with pending edits applied.
   * @param {string} path
   * @returns {Uint8Array|undefined}
   */
  streamByPath(path) {
    this.zip?.entry(path)?._requireReadable();
    if (this._streamOverrides.has(path)) return this._streamOverrides.get(path);
    if (this._entryOverrides.has(path)) return this._entryOverrides.get(path);
    if (!this.zip?.has(path)) return undefined;
    return this.zip.read(path);
  }

  /**
   * Mutable (copy-on-write) stream buffer, registered for write-back.
   * @param {string} path
   * @returns {Uint8Array}
   */
  mutableStream(path) {
    if (!this.zip) {
      throw new UnsupportedFormatError(
        'raw RIFF (CDRB) documents keep their payloads inline; editing them is not supported',
      );
    }
    this.zip.entry(path)?._requireReadable();
    const existing = this._streamOverrides.get(path);
    if (existing) return existing;
    if (!this.zip.has(path)) throw new BinaryError(`stream not found: '${path}'`);
    // A whole-entry replacement may already be pending. Copy that version,
    // not the original ZIP entry, so a later patch cannot discard it.
    const copy = Uint8Array.from(this.read(path));
    this._streamOverrides.set(path, copy);
    return copy;
  }

  /**
   * Commit already prepared fixed-size copies together, after validating every
   * destination. Existing mutable buffers retain identity for callers.
   * @internal
   * @param {Map<string, Uint8Array>} copies
   */
  _commitStreamCopies(copies) {
    if (!copies.size) return;
    if (!this.zip) throw new UnsupportedFormatError('raw RIFF (CDRB) documents keep their payloads inline; editing them is not supported');
    for (const [path, bytes] of copies) {
      if (!this.zip.has(path)) throw new BinaryError(`stream not found: '${path}'`);
      const current = this.streamByPath(path);
      if (!current || current.length !== bytes.length) throw new BinaryError(`stream size changed while editing: '${path}'`);
    }
    for (const [path, bytes] of copies) {
      const existing = this._streamOverrides.get(path);
      if (existing) existing.set(bytes);
      else this._streamOverrides.set(path, bytes);
    }
  }

  /** Whether the RIFF index or stream-id mapping has pending byte edits. @internal */
  _hasPendingReferenceIndexEdit() {
    const paths = [this.rootPath, DATA_FILE_LIST];
    return paths.some(path => Boolean(path && (this._entryOverrides.has(path) || this._streamOverrides.has(path) || this.zip?.entry(path)?.isModified)));
  }

  /** Convert a stream id into an archive path, or `null`. */
  streamPathForId(streamId) {
    const basename = this.dataFileList[streamId];
    return basename ? dataFilePath(basename) : null;
  }

  /**
   * All `content/data/*` streams as a map (lazily read, edits applied).
   * @returns {Map<string, Uint8Array>}
   */
  dataStreams() {
    const out = new Map();
    if (!this.zip) return out;
    const names = new Set(this.dataFileList.map(dataFilePath));
    for (const entry of this.zip.entries) {
      if (entry.name.startsWith('content/data/')) names.add(entry.name);
    }
    for (const name of names) {
      if (!this.has(name)) continue;
      out.set(name, this.read(name));
    }
    return out;
  }

  /** True when the archive, a stream, or an exposed ZIP entry has pending edits. */
  get isModified() {
    return this._entryOverrides.size > 0 || this._streamOverrides.size > 0 ||
      Boolean(this.zip?.entries.some(entry => entry.isModified));
  }

  /**
   * Flush pending stream edits into the ZIP entry overrides.
   * @returns {this}
   */
  flush() {
    for (const [path, bytes] of this._streamOverrides) {
      this._entryOverrides.set(path, bytes);
    }
    this._streamOverrides.clear();
    return this;
  }

  /** Check the original, not the mutable entry objects. @internal */
  _originalZipRoundTripExact() {
    if (!this.zip) return false;
    const original = ZipArchive.parse(this.bytes, { maxZipEntries: this.zip.entries.length });
    return isZipRoundTripExact(original, this.bytes);
  }

  /**
   * Serialize the archive.
   *
   * With no edits the result is **byte-identical** to the input. Edited entries
   * are re-encoded (stored by default, or deflated when `deflateRaw` is given).
   *
   * @param {{compression?: 'preserve'|'store'|'deflate', deflateRaw?: (data: Uint8Array) => Uint8Array}} [options]
   * @returns {Uint8Array}
   */
  toBytes(options = {}) {
    if (!this.isModified) return this.bytes;
    if (!this.zip) throw new UnsupportedFormatError('raw RIFF (CDRB) documents cannot be rewritten');
    if (this.zip.hasDuplicateNames()) throw new EditError('cannot rewrite ZIP with duplicate entry names; readers may select different entries');
    if (this.zip.encryptionFlagSummary().entries) throw new EditError('cannot rewrite ZIP with encryption-related flags; entry handling is unsupported');
    if (this.zip.hasHeaderIssues()) throw new EditError('cannot rewrite ZIP with conflicting entry headers or sizes');
    // Test the original ZIP rather than the mutable entry objects: setData()
    // changes their metadata. The current writer normalizes some structures
    // (e.g. ZIP64, data descriptors, prefixes and trailing bytes); refuse to
    // silently discard any that were present before the intentional edits.
    if (!this._originalZipRoundTripExact()) {
      throw new EditError('cannot rewrite ZIP without changing original container bytes outside the requested edits');
    }
    // Prepare replacement entries without mutating the exposed ZIP entries or
    // flushing pending stream buffers. A failed compressor or invalid entry
    // must leave callers' existing buffers and pending state untouched.
    const overrides = new Map([...this._entryOverrides, ...this._streamOverrides]);
    const stagedEntries = [...this.zip.entries];
    const indexes = new Map(stagedEntries.map((entry, index) => [entry.name, index]));
    for (const [path, bytes] of overrides) {
      const index = indexes.get(path);
      if (index === undefined) throw new BinaryError(`cannot write unknown entry '${path}'`);
      const original = stagedEntries[index];
      const staged = /** @type {import('../zip/reader.js').ZipEntry} */ (
        Object.assign(Object.create(Object.getPrototypeOf(original)), original)
      );
      staged.replacement = bytes;
      stagedEntries[index] = staged;
    }
    const stagedZip = new ZipArchive(this.zip.bytes, stagedEntries, {
      comment: this.zip.comment,
      startOffset: this.zip.centralDirectoryOffset,
      eocdOffset: this.zip.eocdOffset,
    });
    const result = writeArchive(stagedZip, {
      compression: options.compression ?? 'preserve',
      deflateRaw: options.deflateRaw,
    });
    this.flush();
    for (const [path, bytes] of this._entryOverrides) this.zip.entry(path).setData(bytes);
    return result;
  }

  /** Container summary for `info`. */
  info() {
    const metadata = this.metadata;
    const version = this.version();
    return {
      mimetype: this.mimetype,
      layout: this.layout,
      rootPath: this.rootPath,
      riffForm: this.rootPath || this.layout === 'raw-riff' ? this.riff().formType : null,
      coreVersion: this.coreVersion(),
      version,
      metadata,
      dataFileList: this.dataFileList,
      entries: this.entries.map((e) => ({
        name: e.name,
        size: e.uncompressedSize,
        compressedSize: e.compressedSize,
        method: e.method === 0 ? 'stored' : e.method === 8 ? 'deflate' : `method-${e.method}`,
      })),
      warnings: this.rootPath || this.layout === 'raw-riff' ? this.riff().warnings : [],
    };
  }
}

/**
 * Whether the bytes are a bare CorelDRAW RIFF document (`RIFF … CDRB`).
 *
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function isRawRiffDocument(bytes) {
  if (bytes.length < 12) return false;
  if (fourccAt(bytes, 0) !== 'RIFF') return false;
  return RAW_RIFF_FORMS.has(fourccAt(bytes, 8));
}

/**
 * Open a `.cdr` from bytes (convenience wrapper).
 *
 * @param {Uint8Array|ArrayBuffer} input
 * @param {{strictMimetype?: boolean}} [options]
 * @returns {CdrArchive}
 */
export function openCdr(input, options) {
  return CdrArchive.open(input, options);
}

/**
 * Whether a CoreVersion uses the modern layout.
 * @param {number|null} coreVersion
 */
export function usesModernLayout(coreVersion) {
  return typeof coreVersion === 'number' ? coreVersion >= MODERN_LAYOUT_MIN_CORE_VERSION : true;
}
