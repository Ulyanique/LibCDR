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
 *
 * X7 also uses a different MIME type (`application/x-vnd.corel.draw.document+zip`)
 * and different sidecar paths (`metadata/metadata.xml`, `links.xml`).
 *
 * @module container/zcf
 */

import { BinaryError, UnsupportedFormatError } from '../errors.js';
import { ZipArchive } from '../zip/reader.js';
import { fourccAt } from '../binary/reader.js';
import { writeArchive } from '../zip/writer.js';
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
 * @typedef {'modern'|'legacy-x7'|'unknown'} ContainerLayout
 */

/** Opened CDR archive: container + sidecars + RIFF access. */
export class CdrArchive {
  /**
   * @param {Uint8Array} bytes
   * @param {ZipArchive} zip
   * @param {{strictMimetype?: boolean}} [options]
   */
  constructor(bytes, zip, options = {}) {
    /** @type {Uint8Array} original archive bytes */
    this.bytes = bytes;
    /** @type {ZipArchive} */
    this.zip = zip;
    const mimetypeEntry = zip.entry('mimetype');
    /** @type {string} */
    this.mimetype = mimetypeEntry ? mimetypeEntry.text().trim() : '';
    /** @type {boolean} */
    this.strictMimetype = options.strictMimetype ?? true;
    if (this.strictMimetype && !this.isKnownMimetype(this.mimetype)) {
      throw new UnsupportedFormatError(
        `unsupported MIME type '${this.mimetype}' (expected a CorelDRAW ZCF document)`,
      );
    }
    /** @type {ContainerLayout} */
    this.layout = this.detectLayout();
    /** @type {string[]} */
    this.dataFileList = this.readDataFileList();
    /** @type {RiffFile|null} lazily parsed root RIFF */
    this._riff = null;
    /** @type {Map<string, Uint8Array>} dirty stream buffers */
    this._streamOverrides = new Map();
    /** @type {Map<string, Uint8Array>} dirty non-stream entries */
    this._entryOverrides = new Map();
    /** @type {Record<string, any>|null} */
    this._metadata = null;
    /** @type {string[]} warnings collected while parsing the container layout */
    this._layoutWarnings = [];
  }

  /**
   * Parse a `.cdr` file from bytes.
   *
   * @param {Uint8Array|ArrayBuffer} input
   * @param {{strictMimetype?: boolean}} [options]
   * @returns {CdrArchive}
   */
  static open(input, options = {}) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const zip = ZipArchive.parse(bytes);
    return new CdrArchive(bytes, zip, options);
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
    if (this.zip.has(ROOT_DAT) && this.zip.has(DATA_FILE_LIST)) return 'modern';
    if (this.zip.has(ROOT_DAT)) return 'modern';
    if (this.zip.has(ROOT_DAT_X7)) return 'legacy-x7';
    return 'unknown';
  }

  /** @returns {string[]} */
  readDataFileList() {
    const entry = this.zip.entry(DATA_FILE_LIST);
    if (!entry) return [];
    try {
      return parseDataFileList(entry.text());
    } catch {
      return [];
    }
  }

  /** Archive entry names in file order. */
  get entries() {
    return this.zip.entries;
  }

  /** @param {string} path */
  has(path) {
    return this._entryOverrides.has(path) || this.zip.has(path);
  }

  /**
   * Read an entry (original or edited).
   * @param {string} path
   * @returns {Uint8Array}
   */
  read(path) {
    return this._entryOverrides.get(path) ?? this.zip.read(path);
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
    const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
    this._entryOverrides.set(path, bytes);
    this._streamOverrides.delete(path);
    this._riff = null;
    return this;
  }

  /** Metadata sidecar path for this layout. */
  get metadataPath() {
    if (this.zip.has('META-INF/metadata.xml')) return 'META-INF/metadata.xml';
    if (this.zip.has('metadata/metadata.xml')) return 'metadata/metadata.xml';
    return null;
  }

  /** `META-INF/container.xml` (modern layout only). */
  get containerXmlPath() {
    return this.zip.has('META-INF/container.xml') ? 'META-INF/container.xml' : null;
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
    const path = this.rootPath;
    if (!path) throw new UnsupportedFormatError('archive has no RIFF root (root.dat / riffData.cdr)');
    const bytes = this.read(path);
    this._riff =
      this.layout === 'legacy-x7' ? this._parseLegacyRiff(bytes, path) : RiffFile.parse(bytes, { source: path });
    return this._riff;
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
      payload = decodeX7Riff(bytes);
    } catch (error) {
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
    if (this._streamOverrides.has(path)) return this._streamOverrides.get(path);
    if (!this.zip.has(path)) return undefined;
    return this.zip.read(path);
  }

  /**
   * Mutable (copy-on-write) stream buffer, registered for write-back.
   * @param {string} path
   * @returns {Uint8Array}
   */
  mutableStream(path) {
    const existing = this._streamOverrides.get(path);
    if (existing) return existing;
    if (!this.zip.has(path)) throw new BinaryError(`stream not found: '${path}'`);
    const copy = Uint8Array.from(this.zip.read(path));
    this._streamOverrides.set(path, copy);
    return copy;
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

  /** True when the archive (or a stream) has pending edits. */
  get isModified() {
    return this._entryOverrides.size > 0 || this._streamOverrides.size > 0;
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
    this.flush();
    // Apply overrides to a shallow copy of the entry list.
    const entriesByName = new Map(this.zip.entries.map((e) => [e.name, e]));
    for (const [path, bytes] of this._entryOverrides) {
      const entry = entriesByName.get(path);
      if (!entry) throw new BinaryError(`cannot write unknown entry '${path}'`);
      entry.setData(bytes);
    }
    return writeArchive(this.zip, {
      compression: options.compression ?? 'preserve',
      deflateRaw: options.deflateRaw,
    });
  }

  /** Container summary for `info`. */
  info() {
    const metadata = this.metadata;
    const version = this.version();
    return {
      mimetype: this.mimetype,
      layout: this.layout,
      rootPath: this.rootPath,
      riffForm: this.rootPath ? this.riff().formType : null,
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
      warnings: this.rootPath ? this.riff().warnings : [],
    };
  }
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
