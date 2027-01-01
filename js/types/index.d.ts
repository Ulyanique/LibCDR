/**
 * Type definitions for `@libcdr/cdr`.
 *
 * The library is plain ESM JavaScript; these declarations describe the public
 * API surface only (`src/index.js`). Anything under `src/payload/*` is exported
 * so that research tooling can reuse the decoders, and is typed loosely where
 * the format itself is still labelled "hypothesis".
 */

// ──────────────────────────────────────────────────────────────────────────────
// Errors
// ──────────────────────────────────────────────────────────────────────────────

export type Confidence = 'verified' | 'likely' | 'hypothesis' | 'unknown';

export declare const CONFIDENCE: Readonly<Record<Confidence, Confidence>>;
export declare const CONFIDENCE_RANK: Readonly<Record<Confidence, number>>;

export declare class CdrError extends Error {
  constructor(message: string, options?: { cause?: unknown });
  readonly confidence: Confidence | null;
}
export declare class BinaryError extends CdrError {}
export declare class ResourceLimitError extends BinaryError {}
export declare class UnsupportedFormatError extends CdrError {}
export declare class NotImplementedError extends CdrError {}
export declare class EditError extends CdrError {}

// ──────────────────────────────────────────────────────────────────────────────
// Binary primitives
// ──────────────────────────────────────────────────────────────────────────────

export declare class ByteReader {
  constructor(bytes: Uint8Array, offset?: number, end?: number);
  readonly bytes: Uint8Array;
  readonly view: DataView;
  readonly start: number;
  readonly pos: number;
  readonly end: number;
  readonly position: number;
  readonly remaining: number;
  readonly data: Uint8Array;
  seek(position: number): this;
  skip(count: number): this;
  u8(): number;
  u16(): number;
  i16(): number;
  u32(): number;
  i32(): number;
  f32(): number;
  f64(): number;
  fourcc(): string;
  bytes_(count: number): Uint8Array;
  peek(count: number): Uint8Array;
  slice(offset: number, count: number): Uint8Array;
}

export declare class ByteWriter {
  constructor(capacity?: number);
  readonly length: number;
  u8(value: number): this;
  u16(value: number): this;
  u32(value: number): this;
  i32(value: number): this;
  f64(value: number): this;
  fourcc(id: string): this;
  bytes(data: Uint8Array): this;
  ascii(text: string): this;
  utf16le(text: string): this;
  zeros(count: number): this;
  patch(offset: number, data: Uint8Array): this;
  patchU32(offset: number, value: number): this;
  toBytes(): Uint8Array;
  toView(): Uint8Array;
}

export declare function u16(bytes: Uint8Array, offset: number): number;
export declare function u32(bytes: Uint8Array, offset: number): number;
export declare function i32(bytes: Uint8Array, offset: number): number;
export declare function f64(bytes: Uint8Array, offset: number): number;
export declare function fourccAt(bytes: Uint8Array, offset: number): string;
export declare function bytesEqual(a: Uint8Array, b: Uint8Array): boolean;
export declare function indexOfBytes(haystack: Uint8Array, needle: Uint8Array | number[], from?: number): number;
export declare function lastIndexOfBytes(haystack: Uint8Array, needle: Uint8Array | number[]): number;
export declare function decodeUtf16le(bytes: Uint8Array, zeroTerminated?: boolean): string;
export declare function decodeLatin1(bytes: Uint8Array, zeroTerminated?: boolean): string;
export declare function encodeUtf16le(text: string): Uint8Array;
export declare function encodeLatin1(text: string): Uint8Array;

// ──────────────────────────────────────────────────────────────────────────────
// ZIP container
// ──────────────────────────────────────────────────────────────────────────────

export declare const METHOD_STORED: 0;
export declare const METHOD_DEFLATE: 8;

export declare class ZipEntry {
  name: string;
  versionMadeBy: number;
  versionNeeded: number;
  flags: number;
  /** General-purpose bits from the local header (may differ from central flags). */
  localFlags: number;
  /** Either header has encryption/strong-encryption/header-masking bits; payload access is unsupported. */
  readonly hasEncryptionFlag: boolean;
  method: number;
  time: number;
  date: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  diskStart: number;
  internalAttributes: number;
  externalAttributes: number;
  /** Parse-time detected local/central header discrepancies; not a full ZIP validation. */
  readonly headerIssues: string[];
  /** Verified 32-bit data descriptor; null when absent or unrecognized. */
  readonly dataDescriptor: { signed: boolean; localCrc: number; localCompressedSize: number; localUncompressedSize: number } | null;
  readonly isDirectory: boolean;
  readonly isModified: boolean;
  data(): Uint8Array;
  /** Decompress and validate the entry size and CRC-32; throws on mismatch. */
  verifyCrc(): void;
  text(): string;
  setData(payload: Uint8Array | string): this;
}

export interface ZipLimits {
  /** Maximum declared uncompressed bytes of one entry (stored entries also count their stored size). */
  maxZipEntryBytes?: number;
  /** Maximum sum of declared uncompressed entry sizes; not a process memory limit. */
  maxZipTotalBytes?: number;
  maxZipEntries?: number;
}

export declare class ZipArchive {
  static parse(bytes: Uint8Array, limits?: ZipLimits): ZipArchive;
  readonly entries: ZipEntry[];
  readonly comment: Uint8Array;
  readonly names: string[];
  /** Detected local/central header or stored-size discrepancies. */
  hasHeaderIssues(): boolean;
  /** Comparison skips local CRC/sizes for ZIP64, data descriptors and encryption-flagged entries. */
  headerIssueSummary(): { entries: number; localSizeComparisonSkipped: number; examples: { name: string; issues: string[]; nameTruncated: boolean }[]; truncated: boolean };
  /** Entries carrying encryption-related flags, with up to 20 bounded examples. */
  encryptionFlagSummary(): { entries: number; examples: { name: string; flags: number; localFlags: number; nameTruncated: boolean }[]; truncated: boolean };
  /** True when decoded central-directory names are repeated. */
  hasDuplicateNames(): boolean;
  /** Counts duplicate names and extra entries; examples are capped at 20 and names at 256 characters. */
  duplicateNameSummary(): { groups: number; extraEntries: number; examples: { name: string; count: number; nameTruncated: boolean }[]; truncated: boolean };
  has(name: string): boolean;
  entry(name: string): ZipEntry | undefined;
  read(name: string): Uint8Array;
  /** Decompress and verify every entry, including normally unused entries. */
  verifyCrc(): void;
}

export declare function writeArchive(
  archive: ZipArchive,
  options?: {
    compression?: 'preserve' | 'store' | 'deflate';
    deflateRaw?: (data: Uint8Array) => Uint8Array;
    comment?: Uint8Array;
  },
): Uint8Array;

export declare function inflateRaw(
  data: Uint8Array,
  options?: { sizeHint?: number; maxSize?: number; verify?: boolean },
): Uint8Array;
export declare function inflateZlib(
  data: Uint8Array,
  options?: { sizeHint?: number; maxSize?: number; verify?: boolean },
): Uint8Array;
export declare function adler32(data: Uint8Array): number;
export declare function crc32(data: Uint8Array, crc?: number): number;

// ──────────────────────────────────────────────────────────────────────────────
// Container
// ──────────────────────────────────────────────────────────────────────────────

export declare const MIME_ZCF_MODERN: 'application/x-vnd.corel.zcf.draw.document+zip';
export declare const MIME_ZCF_LEGACY: 'application/x-vnd.corel.draw.document+zip';
export declare const ROOT_DAT: 'content/root.dat';
export declare const ROOT_DAT_X7: 'content/riffData.cdr';
export declare const DATA_FILE_LIST: 'content/dataFileList.dat';

export type ContainerLayout = 'modern' | 'legacy-x7' | 'unknown';

export interface CpngLimits {
  /** Maximum inflated output of a single CPng frame. */
  maxCpngFrameBytes?: number;
  /** Maximum combined inflated output of CPng frames in one root RIFF. */
  maxCpngTotalBytes?: number;
}

export interface CdrArchiveOptions extends ZipLimits, CpngLimits {
  strictMimetype?: boolean;
  /** Verify every ZIP entry before opening; raw RIFF has no ZIP CRC. Off by default. */
  verifyZipCrc?: boolean;
}

export interface CdrArchiveInfo {
  mimetype: string;
  layout: ContainerLayout;
  rootPath: string | null;
  riffForm: string | null;
  coreVersion: number | null;
  version: FormatVersionInfo | null;
  metadata: CdrMetadata;
  dataFileList: string[];
  entries: { name: string; size: number; compressedSize: number; method: string }[];
  warnings: string[];
}

export declare class CdrArchive {
  static open(input: Uint8Array | ArrayBuffer, options?: CdrArchiveOptions): CdrArchive;
  readonly bytes: Uint8Array;
  readonly zip: ZipArchive;
  readonly mimetype: string;
  readonly layout: ContainerLayout;
  readonly dataFileList: string[];
  readonly entries: ZipEntry[];
  readonly isModified: boolean;
  readonly metadata: CdrMetadata;
  readonly rootPath: string | null;
  readonly metadataPath: string | null;
  readonly containerXmlPath: string | null;

  has(path: string): boolean;
  /** Reads pending mutable streams and entry replacements before the original ZIP entry. */
  read(path: string): Uint8Array;
  readText(path: string): string;
  replaceEntry(path: string, payload: Uint8Array | string): this;
  riff(): RiffFile;
  coreVersion(): number | null;
  version(): FormatVersionInfo | null;
  streamByBasename(basename: string): Uint8Array | undefined;
  streamByPath(path: string): Uint8Array | undefined;
  /** Copy-on-write stream; starts from any pending entry replacement. */
  mutableStream(path: string): Uint8Array;
  streamPathForId(streamId: number): string | null;
  dataStreams(): Map<string, Uint8Array>;
  flush(): this;
  toBytes(options?: {
    compression?: 'preserve' | 'store' | 'deflate';
    deflateRaw?: (data: Uint8Array) => Uint8Array;
  }): Uint8Array;
  info(): CdrArchiveInfo;
}

export declare function openCdr(input: Uint8Array | ArrayBuffer, options?: CdrArchiveOptions): CdrArchive;
export declare function usesModernLayout(coreVersion: number | null): boolean;

// ──────────────────────────────────────────────────────────────────────────────
// X7 compressed RIFF layer
// ──────────────────────────────────────────────────────────────────────────────

export interface X7RiffPayload {
  /** Concatenation of every inflated CPng frame. */
  inflated: Uint8Array;
  /** Document bytes with the chunk-size frame removed. */
  body: Uint8Array;
  /** `u32` size table; a chunk header word is an index into it. */
  sizeTable: number[] | null;
  /** Offset of the size-table frame inside `riffData.cdr`. */
  tableOffset: number | null;
  blocks: { offset: number; compressedSize: number; uncompressedSize: number; tableSized: boolean }[];
  storedSize: number;
  warnings: string[];
  /** Inflated frames that are neither the document body nor the size table (e.g. an X5 bitmap table). */
  extraFrames: Uint8Array[];
}

export declare function decodeX7Riff(bytes: Uint8Array, options?: CpngLimits): X7RiffPayload;
/** Rebuild a RIFF tree from a decoded X7 payload (sizes from the table). */
export declare function buildX7Riff(
  payload: X7RiffPayload,
  options?: { source?: string; formType?: string; strict?: boolean },
): RiffFile;
export declare function isX7CompressedRiff(bytes: Uint8Array): boolean;

// ──────────────────────────────────────────────────────────────────────────────
// RIFF
// ──────────────────────────────────────────────────────────────────────────────

export declare const CHUNK_KIND: Readonly<{ RIFF: 'riff'; LIST: 'list'; LEAF: 'leaf' }>;

export interface RiffChunkInit {
  id: string;
  formType?: string | null;
  size: number;
  offset: number;
  headerSize: number;
  dataOffset: number;
  dataLength: number;
  kind: 'riff' | 'list' | 'leaf';
  children?: RiffChunk[];
  truncated?: boolean;
}

export declare class RiffChunk {
  readonly id: string;
  readonly name: string;
  readonly formType: string | null;
  readonly form: string | null;
  readonly size: number;
  readonly offset: number;
  readonly headerSize: number;
  readonly dataOffset: number;
  readonly dataLength: number;
  readonly kind: 'riff' | 'list' | 'leaf';
  readonly children: RiffChunk[];
  readonly parent: RiffChunk | null;
  readonly truncated: boolean;
  readonly isRiff: boolean;
  readonly isList: boolean;
  readonly isIndirectionCandidate: boolean;
  readonly nextOffset: number;
  walk(): Generator<RiffChunk>;
  kids(predicate?: (chunk: RiffChunk) => boolean): RiffChunk[];
  lists(form: string): RiffChunk[];
  find(name: string): RiffChunk | undefined;
  findAll(name: string): RiffChunk[];
  tree(options?: { bytes?: Uint8Array; showData?: boolean; maxDepth?: number }): string;
}

export declare class RiffFile {
  constructor(bytes: Uint8Array, root: RiffChunk, meta?: { source?: string; warnings: string[] });
  static parse(bytes: Uint8Array, options?: { source?: string; strict?: boolean }): RiffFile;
  readonly bytes: Uint8Array;
  readonly root: RiffChunk;
  readonly source: string | undefined;
  readonly warnings: string[];
  /** Inflated container frames that are neither body nor size table. */
  extraFrames: Uint8Array[];
  readonly formType: string;
  readonly size: number;
  readonly declaredSize: number;
  chunks(): Generator<RiffChunk>;
  histogram(): { id: string; count: number }[];
  payload(chunk: RiffChunk): Uint8Array;
  tree(options?: { showData?: boolean; maxDepth?: number }): string;
}

export declare function walkRiff(
  bytes: Uint8Array,
  options?: { source?: string; strict?: boolean },
): RiffChunk;

export declare function writeLeafChunk(
  target: Uint8Array,
  offset: number,
  id: string,
  payload: Uint8Array,
): void;

// ──────────────────────────────────────────────────────────────────────────────
// Format versions
// ──────────────────────────────────────────────────────────────────────────────

export interface FormatVersionInfo {
  coreVersion: number;
  form: string;
  product: string;
  generation: number;
  layout: 'modern' | 'legacy-x7';
  confidence: Confidence;
  detectedForm?: string;
  formMatches?: boolean;
}

export declare const FORMAT_VERSIONS: ReadonlyArray<FormatVersionInfo>;
export declare const MODERN_LAYOUT_MIN_CORE_VERSION: number;
export declare function formTypeForCoreVersion(coreVersion: number): string | null;
export declare function coreVersionForFormType(form: string): number | null;
export declare function versionInfo(coreVersion: number): FormatVersionInfo | null;

// ──────────────────────────────────────────────────────────────────────────────
// Indirection
// ──────────────────────────────────────────────────────────────────────────────

export declare const STREAM_IMMEDIATE: 0xffffffff;

export interface StreamTarget {
  streamId: number;
  basename: string | null;
  path: string | null;
  immediate: boolean;
}

export interface IndirectedChunk {
  chunk: RiffChunk;
  chunkId: string;
  record: IndirectionRecord;
  target: StreamTarget;
}

export declare class IndirectionRecord {
  constructor(streamId: number, size: number, offset: number, reserved?: number);
  static parse(bytes: Uint8Array): IndirectionRecord;
  streamId: number;
  size: number;
  offset: number;
  reserved: number;
  readonly isImmediate: boolean;
  readonly immediateValue: number;
  readonly end: number;
  toBytes(): Uint8Array;
  summary(): string;
  toJSON(): { streamId: number; size: number; offset: number; reserved: number; immediate: boolean };
}

export declare function parseDataFileList(text: string): string[];
export declare function dataFilePath(basename: string): string;
export declare function resolveStreamTarget(
  streamId: number,
  dataFileList: string[] | null,
  chunkId?: string,
): StreamTarget;
export declare function collectIndirections(
  root: RiffChunk,
  bytes: Uint8Array,
  dataFileList?: string[] | null,
): IndirectedChunk[];
export declare function sliceStream(record: IndirectionRecord, stream: Uint8Array): Uint8Array;
export declare function payloadOf(
  entry: IndirectedChunk,
  readStream: (path: string) => Uint8Array | undefined,
): Uint8Array | undefined;

// ──────────────────────────────────────────────────────────────────────────────
// XML sidecars
// ──────────────────────────────────────────────────────────────────────────────

/** Active colour-management settings, as named in `metadata.xml`. */
export interface CdrColorProfile {
  /** `inClr:CmykProfileName`, e.g. `ISO Coated v2 (ECI)` */
  cmyk: string | null;
  /** `inClr:RgbProfileName` */
  rgb: string | null;
  /** `inClr:GrayscaleProfileName`, e.g. `Dot Gain 20%` */
  grayscale: string | null;
  /** `inClr:ColorMode` (1 = CMYK document) */
  mode: number | null;
  /** `inClr:RenderingIntent` */
  intent: number | null;
}

export interface CdrMetadata {
  coreVersion: number | null;
  appVersion: string | null;
  buildNumber: string | null;
  numPages: number | null;
  numLayers: number | null;
  title: string | null;
  author: string | null;
  revision: string | null;
  pageWidth: number | null;
  pageHeight: number | null;
  colorProfile: CdrColorProfile | null;
  fields: Record<string, string>;
  raw: string;
}

export declare function decodeEntities(text: string): string;
export declare function escapeXml(text: string): string;
export declare function xmlText(xml: string, path: string): string | null;
export declare function xmlTexts(xml: string, path: string): string[];
export declare function xmlNumber(xml: string, path: string): number | null;
export declare function xmlFields(xml: string): Record<string, string>;
/** Attributes of the first element with this local name (self-closing included). */
export declare function xmlAttributes(xml: string, localName: string): Record<string, string> | null;
export declare function xmlColorProfile(xml: string): CdrColorProfile | null;
export declare function parseMetadata(xml: string): CdrMetadata;
export declare function pageSizeMm(metadata: CdrMetadata): { width: number; height: number } | null;

// ──────────────────────────────────────────────────────────────────────────────
// Colours and units
// ──────────────────────────────────────────────────────────────────────────────

export interface SpotColorInfo {
  palette: string;
  index: number;
  /** Stored percentage; not yet applied to the alternate process colour. */
  tint: number;
  paletteId: string;
  name: string;
}

export interface CmykColor {
  /** Spot identity, if this process colour is an approximate alternate. */
  spot?: SpotColorInfo;
  space: 'cmyk';
  c: number;
  m: number;
  y: number;
  k: number;
}

export interface RgbColor {
  /** Spot identity, if this process colour is an approximate alternate. */
  spot?: SpotColorInfo;
  space: 'rgb';
  r: number;
  g: number;
  b: number;
}

export declare const UNITS_PER_MM: 10000;
export declare const UNITS_PER_INCH: number;
export declare const UNITS_PER_POINT: number;

export declare function unitsToMm(units: number): number;
export declare function mmToUnits(mm: number): number;
export declare function unitsToPt(units: number): number;
export declare function ptToUnits(pt: number): number;
export declare function cmyk(c: number, m: number, y: number, k: number): CmykColor;
export declare function cmykToRgb(color: CmykColor, targets?: InkTargets): RgbColor;
export declare function cmykToCss(color: CmykColor, targets?: InkTargets): string;

/** sRGB each 100 % ink mix prints as, measured on Corel's previews. */
export interface InkTargets {
  cmy: readonly [number, number, number];
  my: readonly [number, number, number];
  cy: readonly [number, number, number];
  cm: readonly [number, number, number];
  c: readonly [number, number, number];
  m: readonly [number, number, number];
  y: readonly [number, number, number];
  k: readonly [number, number, number];
  white: readonly [number, number, number];
}

/** The calibrated default press: U.S. Web Coated (SWOP) v2. */
export declare const INK_TARGETS: Readonly<InkTargets>;

/**
 * Ink patches for the CMYK profile a document names
 * (`inClr:CmykProfileName` in `metadata.xml`).
 */
export declare function inkTargetsFor(profileName: string | null | undefined): Readonly<InkTargets>;
export declare function parseColorString(text: string): CmykColor | RgbColor | null;

/**
 * Colour models Corel writes in front of a binary colour block.
 *
 * | model  | meaning                        |
 * |--------|--------------------------------|
 * | `0x00` | Pantone (CDR 1)                |
 * | `0x01` | CMYK, channels 0..100          |
 * | `0x02` | CMYK, channels 0..100          |
 * | `0x03` | CMYK, channels 0..255          |
 * | `0x04` | CMY                            |
 * | `0x05` | RGB, stored blue-first         |
 * | `0x06` | HSB                            |
 * | `0x07` | HLS                            |
 * | `0x08` | black & white                  |
 * | `0x09` | greyscale                      |
 * | `0x0b` | YIQ 255                        |
 * | `0x0c` | CIELab                         |
 * | `0x11` | CMYK, channels 0..255          |
 * | `0x12` | CIELab, `a`/`b` biased by 0x80 |
 * | `0x14` | registration grey, 0..100      |
 * | `0x15` | CMYK, channels 0..100          |
 * | `0x19` | spot colour: index + tint      |
 */
export declare const COLOR_MODEL: Readonly<{
  PANTONE: 0;
  CMYK100: 1;
  CMYK100_X2: 2;
  CMYK255: 3;
  CMY: 4;
  RGB: 5;
  HSB: 6;
  HLS: 7;
  BW: 8;
  GRAY: 9;
  YIQ255: 11;
  LAB: 12;
  CMYK255_X11: 17;
  LAB_X12: 18;
  REGISTRATION: 20;
  CMYK100_X15: 21;
  SPOT: 25;
}>;

/** Size of a binary colour block: model, palette, four reserved bytes, value. */
export declare const COLOR_BLOCK_SIZE: 12;

export declare function colorModelName(model: number): string;

export interface DecodedColor {
  model: number;
  palette: number;
  value: number;
  color: CmykColor | RgbColor | null;
  spot: { index: number; tint: number } | null;
}

/** Decode the model-tagged colour block at `at`. */
export declare function decodeColorBlock(bytes: Uint8Array, at: number): DecodedColor | null;
export declare function extractUtf16Strings(bytes: Uint8Array, minLength?: number): string[];
export declare function extractAsciiRuns(bytes: Uint8Array, minLength?: number): string[];
export declare function hexPreview(bytes: Uint8Array, max?: number): string;
export declare function extractUtf16StringsAnyParity(bytes: Uint8Array, minLength?: number): string[];
export declare function scaleCmyk100(value: number): number;
export declare function readUtf16Slot(bytes: Uint8Array, offset: number, slotLength: number): string;

// ──────────────────────────────────────────────────────────────────────────────
// Payload decoders
// ──────────────────────────────────────────────────────────────────────────────

export interface BboxQuad {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface DecodedBbox {
  quad: BboxQuad;
  widthUnits: number;
  heightUnits: number;
  width: number;
  height: number;
  x: number;
  y: number;
  confidence: Confidence;
}

export interface AffineMatrix {
  xx: number;
  xy: number;
  tx: number;
  yx: number;
  yy: number;
  ty: number;
}

export interface TransformProperties {
  rotationDeg: number;
  scaleX: number;
  scaleY: number;
  txMm: number;
  tyMm: number;
  tx: number;
  ty: number;
}

export interface MatrixDecomposition {
  rotationDeg: number;
  scaleX: number;
  scaleY: number;
  shear: number;
  determinant: number;
}

export interface DecodedTrfd {
  matrix: AffineMatrix | null;
  raw: Uint8Array;
  confidence: Confidence;
}

export interface DecodedOutl {
  widthRaw: number | null;
  widthPt: number | null;
  color: CmykColor | RgbColor | null;
  raw: Uint8Array;
  confidence: Confidence;
}

export interface LodaOutline {
  widthRaw: number | null;
  widthPt: number | null;
  color: CmykColor | RgbColor | null;
  caps: number | null;
  join: number | null;
  miterLimit: number | null;
  /** Whether Corel paints the outline behind the fill, if specified. */
  behindFill: boolean | null;
}

export interface DecodedFild {
  color: CmykColor | RgbColor | null;
  raw: Uint8Array;
  confidence: Confidence;
}

export interface LodaGeometry {
  kind: 'path' | 'rectangle' | 'ellipse' | 'text' | 'unknown';
  commands?: PathCommand[];
  closed?: boolean;
  hasBezier?: boolean;
  pointCount?: number;
  points?: { x: number; y: number; flag: number }[];
  raw?: Record<string, number>;
  cornerRadius?: number | null;
}

export type PathCommand =
  | { op: 'move'; x: number; y: number }
  | { op: 'line'; x: number; y: number }
  | { op: 'cubic'; c1x: number; c1y: number; c2x: number; c2y: number; x: number; y: number };

/** Size fields only; neither a frame outline nor text layout. */
export type ParagraphFrame =
  | { status: 'decoded'; argumentOffset: number; prefixRaw: number; widthRaw: number; heightRaw: number; widthMm: number; heightMm: number }
  | { status: 'unresolved'; reason: string };
export declare function decodeParagraphFrame(bytes: Uint8Array, coreVersion?: number | null): ParagraphFrame;

/** Observed X7 container-fill argument; flags have no established interpretation. */
export type ContainerFill =
  | { status: 'decoded'; resourceId: number; flags: [number, number, number]; offset: number }
  | { status: 'unresolved'; reason: string };
export declare function decodeContainerFill(bytes: Uint8Array, coreVersion?: number | null): ContainerFill | null;

export interface DecodedLoda {
  declaredSize: number;
  sectionCount: number;
  offsets: number[];
  typeCode: number | null;
  /** Size fields for type 6; unresolved when version or data is unsupported. */
  paragraphFrame: ParagraphFrame | null;
  containerFill: ContainerFill | null;
  objectKind: 'rectangle' | 'ellipse' | 'path' | 'text' | 'unknown';
  geometrySectionOffset: number | null;
  geometry: LodaGeometry | null;
  fill: CmykColor | RgbColor | null;
  fountain: FountainFill | null;
  fillDescriptor: { type: number | null; primaryColor: string | null; secondaryColor: string | null } | null;
  outline: LodaOutline | null;
  fontFamily: string | null;
  inlineJson: Record<string, unknown> | null;
  strings: string[];
  asciiRuns: string[];
  raw: Uint8Array;
}

export declare function decodePayload(chunkId: string, bytes: Uint8Array): unknown;
export declare function rawPayload(bytes: Uint8Array): { raw: Uint8Array };
export declare function decodeBbox(bytes: Uint8Array): DecodedBbox;
export declare function decodeObbx(bytes: Uint8Array): {
  tight: BboxQuad | null;
  loose: BboxQuad | null;
  [field: string]: unknown;
};
export declare function decodeTrfd(bytes: Uint8Array): DecodedTrfd;
export declare function decodeFild(bytes: Uint8Array): DecodedFild;
export declare function decodeBmpf(
  bytes: Uint8Array,
): { id: number; width: number; height: number; bits: Uint8Array } | null;
export declare function decodeOutl(bytes: Uint8Array): DecodedOutl;
export interface DecodedFont {
  fontId: number;
  nameSlotBytes: number;
  styleBytes: number[];
  family: string | null;
  script: string | null;
  postscriptName: string | null;
  unknownTriad: [number, number, number];
}

export declare function decodeFont(bytes: Uint8Array): DecodedFont;
/** Candidate font family names named by a `font/fontTable.dat`. */
export declare function embeddedFontNames(bytes: Uint8Array): string[];
export declare function decodeStlt(bytes: Uint8Array): {
  fontSizeRaw: number | null;
  fontSizePt: number | null;
  objectId: number;
};
export declare function decodeStltTextStyles(bytes: Uint8Array): {
  fontSizePt: number;
  bold: boolean;
  italic: boolean;
}[];
export declare function decodeObjectStyleTable(bytes: Uint8Array): Map<
  number,
  { name: string | null; fillId: number | null; outlineId: number | null }
>;
export interface TxsmString {
  offset: number;
  length: number;
  text: string;
  encoding: 'ascii' | 'utf16le' | 'mixed';
}
export interface TxsmCharacterStyle {
  fontFamily: string | null;
  fontSizePt: number | null;
  bold: boolean;
  italic: boolean;
}
/** Raw frame-related story fields, not validated geometry or an editable layout. */
export interface SourceTextFrame {
  coordinateWords: [number, number, number, number];
  style: { status: 'parsed' | 'empty' | 'invalid' | 'too-large'; json: string | null; verticalJustifyRaw: number | null };
}
export declare function decodeTxsm(bytes: Uint8Array, coreVersion?: number | null): {
  strings: TxsmString[];
  text: string | null;
  character: TxsmCharacterStyle | null;
  /** Character-size segments, when all sizes and descriptor keys were resolved. */
  sizeRuns: { text: string; fontSizePt: number }[] | null;
  /** Resolved size, bold and italic segments for the supported modern subset. */
  styleRuns: { text: string; fontSizePt: number; bold: boolean; italic: boolean }[] | null;
  /** Resolved font-family segments for the supported modern subset. */
  familyRuns: { text: string; fontFamily: string }[] | null;
  /** Opaque RGB/CMYK and full-tint spot segments; spot colours use an approximate process alternate. */
  colorRuns: { text: string; color: RgbColor | CmykColor }[] | null;
  /** Resolved simple solid outline segments; widthMm zero means no stroke. */
  strokeRuns: { text: string; stroke: { widthMm: number; color: RgbColor | CmykColor | null;
    caps: number; join: number; miterLimit: number; behindFill: boolean } }[] | null;
  /** Simple underline segments, when all descriptor values resolve. */
  underlineRuns: { text: string; underline: boolean }[] | null;
  /** Frame records in the supported modern story subset. */
  sourceFrame: SourceTextFrame | null;
  /** Explicit source alignment; no defaults, inheritance, overrides or frame layout are resolved. */
  sourceParagraphAlignment: 'left' | 'center' | 'right' | 'justify' | 'force-justify' | null;
  /** Restricted candidate alignment for simple artistic text, not a paragraph frame layout. */
  artisticAlignment: 'center' | 'right' | null;
  /** Restricted absolute baseline spacing for simple artistic text, in local mm. */
  artisticLineSpacingMm: number | null;
};
export declare function decodeLoda(bytes: Uint8Array, coreVersion?: number | null): DecodedLoda;
export declare function extractFillDescriptor(bytes: Uint8Array): {
  type: number | null;
  primaryColor: string | null;
  secondaryColor: string | null;
} | null;
export declare function decodeTxtj(bytes: Uint8Array): {
  header: number;
  field: number;
  codeUnits: number[];
  uniqueCodeUnits: number[];
  text: string;
};
export declare function decodeSpriteId(bytes: Uint8Array): {
  bytes: Uint8Array;
  hex: string;
  guid: string;
};
export declare function decodeUsdn(value: number): { value: number };
export declare function decodeFlags(value: number): {
  value: number;
  bits: Record<string, boolean>;
  hex: string;
};
export declare function decodeFillTransform(bytes: Uint8Array): AffineMatrix;
export declare function decodeLinkRecord(bytes: Uint8Array): {
  totalSize: number;
  header: number[];
  rawPreview: string;
};
export declare function decodeVersion(
  bytes: Uint8Array,
  record?: IndirectionRecord | null,
): { coreVersion: number | null; form: 'immediate' | 'inline' | 'unknown' };
export declare function decodeSpnd(record: {
  size: number;
  offset: number;
}): { value: number; declaredSize: number };

export declare const LODA_KIND: Readonly<Record<string, string>>;
export declare const PATH_ROLE: Readonly<Record<string, number>>;
export declare const PATH_ATTR_CLOSE: number;
export declare function kindFromCode(code: number): DecodedLoda['objectKind'];
export declare function pathRole(flag: number): string;
export declare function pathCommands(
  points: { x: number; y: number; flag: number }[],
): PathCommand[];
export declare function extractInlineJson(
  bytes: Uint8Array,
): { json: Record<string, unknown>; offset: number; end: number; text: string } | null;
export declare function extractFill(bytes: Uint8Array): CmykColor | RgbColor | null;
export interface FountainFill {
  /** degrees, counter-clockwise from +X in page space */
  angle: number;
  from: CmykColor | RgbColor | null;
  to: CmykColor | RgbColor | null;
}
export declare function extractFountain(bytes: Uint8Array): FountainFill | null;
export declare function extractOutline(bytes: Uint8Array): LodaOutline | null;
export declare function extractFontFamily(bytes: Uint8Array): string | null;
export declare function findGeometrySection(bytes: Uint8Array): number;
/** Locate the geometry section through the payload directory (authoritative). */
export declare function geometrySectionFromDirectory(bytes: Uint8Array): number;
export declare function rectSizeMm(geometry: LodaGeometry): { width: number; height: number } | null;
/**
 * Local corner box of a rectangle / ellipse section in millimetres, keeping the
 * sign the file stores (Corel writes the corner opposite the object origin).
 */
export declare function rectExtentsMm(
  geometry: LodaGeometry,
): { x0: number; x1: number; y0: number; y1: number } | null;
export declare function ellipseExtentsMm(
  geometry: LodaGeometry,
): { x0: number; x1: number; y0: number; y1: number } | null;
export declare function ellipseRadiiMm(geometry: LodaGeometry): { rx: number; ry: number } | null;
export declare function lodaSummary(loda: DecodedLoda): Record<string, unknown>;

/**
 * Length-preserving payload patchers.
 *
 * They mutate the given buffer and throw {@link EditError} when the edited value
 * cannot keep the original byte width or the target JSON field cannot be safely
 * identified (see `docs/JS-LIBRARY.md#5-editing-limits`). Colour channels must
 * be integers in 0..255; `model` is retained for compatibility but the stored
 * model determines encoding. These low-level functions do not verify ownership.
 */
export declare function patchLodaFill(
  bytes: Uint8Array,
  channels: [number, number, number, number],
  options?: { model?: 'cmyk100' | 'cmyk255' },
): { replaced: string; offset: number };
export declare function patchLodaOutlineWidth(bytes: Uint8Array, widthRaw: number): void;
export declare function patchLodaOutlineColor(
  bytes: Uint8Array,
  channels: [number, number, number, number],
): void;

export declare const TRFD_MATRIX_OFFSET: number;
export declare const IDENTITY_MATRIX: Readonly<AffineMatrix>;
export declare function transformProperties(matrix: AffineMatrix): TransformProperties;
export declare function matrixDecomposition(matrix: AffineMatrix): MatrixDecomposition;
export declare function patchTrfdMatrix(bytes: Uint8Array, matrix: AffineMatrix): void;
export declare function encodeTrfd(matrix: AffineMatrix, template?: Uint8Array): Uint8Array;
export declare function patchTrfdTranslateMm(bytes: Uint8Array, dxMm: number, dyMm: number): void;
export declare function multiplyMatrices(a: AffineMatrix, b: AffineMatrix): AffineMatrix;
export declare function rotateMatrix(
  matrix: AffineMatrix,
  degrees: number,
  center?: { x: number; y: number },
): AffineMatrix;
export declare function scaleMatrix(
  matrix: AffineMatrix,
  sx: number,
  sy: number,
  center?: { x: number; y: number },
): AffineMatrix;

export declare function encodeBbox(quad: BboxQuad): Uint8Array;
export declare function readQuad(bytes: Uint8Array): BboxQuad;
export declare function patchBboxTranslate(bytes: Uint8Array, dx: number, dy: number): void;
export declare function patchFildCmyk(
  bytes: Uint8Array,
  channels: [number, number, number, number],
): void;
export declare function patchOutlWidth(bytes: Uint8Array, widthRaw: number): void;
export declare function patchOutlColor(
  bytes: Uint8Array,
  channels: [number, number, number, number],
): void;
export declare const STLT_FONT_SIZE_OFFSET: number;
export declare function patchStltFontSize(bytes: Uint8Array, raw: number): void;
export declare function encodeTxsm(
  bytes: Uint8Array,
  text: string,
  existing?: TxsmString,
): Uint8Array;
export declare function decodeConfigBlock(bytes: Uint8Array): { words: number[]; preview: string };

// ──────────────────────────────────────────────────────────────────────────────
// Embedded rasters (`Bitmaps.dat`)
// ──────────────────────────────────────────────────────────────────────────────

/** `'UI'` signature stored at `Bitmaps.dat + 0x08`. */
export declare const BITMAPS_SIGNATURE: 0x4955;
/** Record header size: pixel data begins at `record + 78`. */
export declare const BITMAP_RECORD_HEADER: 78;

export interface CdrBitmap {
  /** 0-based position in the stream. */
  index: number;
  offset: number;
  /** Bytes between `offset` and the first pixel byte (78 on the corpus). */
  headerSize: number;
  width: number;
  height: number;
  bitsPerPixel: number;
  /** Channel order of `pixels`; 32 bpp is CMYK for a CMYK document, BGRA otherwise. */
  colorSpace: 'bgr' | 'bgra' | 'cmyk';
  /** Bytes per row, padded to a 4-byte boundary. */
  stride: number;
  pixelBytes: number;
  compression: number;
  planes: number;
  imageCount: number;
  resolutionX: number;
  resolutionY: number;
  /** Raw rows in `colorSpace` order, padding included. */
  pixels: Uint8Array;
  hasRowPadding: boolean;
  /**
   * An 8-bpp record of the same size written directly after this one is its
   * transparency mask (255 = opaque); masked photos are stored this way.
   */
  mask: CdrBitmap | null;
}

export interface BitmapsFile {
  serial: number;
  bitmapCount: number;
  signature: number;
  totalBytes: number;
  bitmaps: CdrBitmap[];
  warnings: string[];
}

export declare function parseBitmaps(bytes: Uint8Array, options?: { maxPixels?: number }): BitmapsFile;
/** Locate a Bitmaps stream inside a larger buffer (e.g. an X5 `bmpt` frame). */
export declare function findBitmapsStream(bytes: Uint8Array): Uint8Array | null;
/** Parse an OLE2 compound file into its streams, by full path. */
export declare function parseCompoundFile(bytes: Uint8Array): Map<string, Uint8Array> | null;
/** Decode one `embed/embeddingN` payload (an sfnt font XORed with 0x50). */
export declare function decodeEmbeddedFont(bytes: Uint8Array): {
  format: 'truetype' | 'opentype';
  family: string | null;
  fullName: string | null;
  headerLength: number;
  fontSize: number;
} | null;
/** XOR-decode the font portion of an embedding payload. */
export declare function extractEmbeddedFontData(bytes: Uint8Array): Uint8Array | null;
/** Locate the obfuscated sfnt inside an embedding payload. */
export declare function locateEmbeddedFont(bytes: Uint8Array): { offset: number; xor: number } | null;
/** Obfuscation byte Corel XORs embedded fonts with. */
export declare const EMBEDDED_FONT_XOR: number;
/** Carve the first plausible DIB out of an OLE presentation stream. */
export declare function extractOlePresentationBitmap(bytes: Uint8Array): {
  width: number;
  height: number;
  bitsPerPixel: number;
  stride: number;
  pixelBytes: number;
  pixels: Uint8Array;
  topDown: boolean;
} | null;
export declare function bitmapToRgb(
  bitmap: CdrBitmap,
  options?: { flipY?: boolean; inkTargets?: InkTargets },
): Uint8Array;
/** Top-down RGBA: colour channels plus the record's mask as alpha, if any. */
export declare function bitmapToRgba(
  bitmap: CdrBitmap,
  options?: { flipY?: boolean; inkTargets?: InkTargets },
): Uint8Array;
export declare function bitmapToPng(
  bitmap: CdrBitmap,
  options?: { flipY?: boolean; inkTargets?: InkTargets },
): Uint8Array;
export declare function bitmapToPpm(bitmap: CdrBitmap, options?: { flipY?: boolean }): Uint8Array;
/** Box-filter downscale to `maxSize` px on the long edge, top-down RGB(A). */
export declare function bitmapThumbnail(
  bitmap: CdrBitmap,
  maxSize?: number,
  inkTargets?: InkTargets,
): { width: number; height: number; pixels: Uint8Array; channels: number };
export declare function detectColorSpace(
  bitsPerPixel: number,
  stride: number,
  width: number,
  height: number,
  pixels: Uint8Array,
): 'bgr' | 'bgra' | 'cmyk';
/** Base64 that works in Node and in the browser (no Buffer/btoa). */
export declare function base64Encode(bytes: Uint8Array): string;

/** Windows BMP file decoder (1/4/8/24/32 bpp, bottom-up or top-down). */
export declare function decodeBmp(bytes: Uint8Array, options?: { maxPixels?: number }): {
  width: number;
  height: number;
  bitsPerPixel: number;
  /** RGBA, top-down. */
  pixels: Uint8Array;
};
/** Decode a BMP file and re-encode it as PNG. */
export declare function bmpToPng(bytes: Uint8Array, options?: { maxPixels?: number }): Uint8Array;

/** PNG encoder (8-bit RGB/RGBA, stored-DEFLATE IDAT). */
export declare function encodePng(image: {
  width: number;
  height: number;
  pixels: Uint8Array;
  channels?: 3 | 4;
}): Uint8Array;
/** zlib stream built from stored DEFLATE blocks. */
export declare function zlibStore(raw: Uint8Array): Uint8Array;
export declare function decodeSpndValue(record: { size: number; offset: number }): {
  value: number;
  declaredSize: number;
};
export interface BitmapsHeader {
  /** Per-file counter stored at offset 0. */
  serial: number;
  bitmapCount: number;
  signature: number;
  totalBytes: number;
  /** Number of bitmap records actually parsed. */
  records: number;
  /** Byte length of the whole `Bitmaps.dat` stream (added by the document model). */
  size?: number;
}

export declare function parseBitmapsHeader(bytes: Uint8Array): BitmapsHeader;

// ──────────────────────────────────────────────────────────────────────────────
// Document graph
// ──────────────────────────────────────────────────────────────────────────────

export interface PayloadRef {
  stream: string;
  offset: number;
  size: number;
  chunkOffset?: number;
  descriptorOffset?: number;
}

export interface ObjectBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ObjectKind = 'shape' | 'curve' | 'text' | 'group' | 'bitmap' | 'guide' | 'unknown';

/** Provenance flags on the model geometry; flags may overlap. */
export interface GeometryFallback {
  /** Shift applied in local CDR units (10,000 units per mm). */
  fittedOrigin?: { x: number; y: number };
  fittedToBox?: boolean;
  synthesized?: boolean;
  fromTwoPointPath?: boolean;
}

/** Lowered object geometry, distinct from the decoded `LodaGeometry`. */
export type CdrGeometry = GeometryFallback & (
  | { type: 'path'; commands: PathCommand[]; closed?: boolean; hasBezier?: boolean;
      pointCount: number; localPoints: { x: number; y: number }[] | null }
  | { type: 'rectangle'; width: number; height: number; localX: number; localY: number;
      localWidth: number; localHeight: number; cornerRadius: number | null;
      sectionScale: { x: number; y: number }; raw?: { v0: number; v1: number } }
  | { type: 'ellipse'; rx: number; ry: number; localX: number; localY: number;
      localRx: number; localRy: number; angle0: number | null; angle1: number | null;
      raw?: { a: number; b: number } }
);

export declare class CdrObject {
  readonly id: number;
  readonly kind: ObjectKind;
  readonly name: string | null;
  /** Bounding box in millimetres, page coordinates (Y-up). */
  bbox: ObjectBox | null;
  obbx: Record<string, unknown> | null;
  transform: (TransformProperties & { matrix: AffineMatrix | null }) | null;
  geometry: CdrGeometry | null;
  fill: CmykColor | RgbColor | null;
  /** Two-stop fountain fill (`fill.type == "2"`), rendered as a linear gradient. */
  fillGradient: FountainFill | null;
  /**
   * Pattern fill resolved from a `fild` record of type 7/9/11: tile size in
   * millimetres, the two inks of a two-colour pattern and the tile itself
   * (packed 1-bit rows) or the document raster it tiles with.
   */
  fillPattern: {
    kind: 'two-color' | 'bitmap' | 'vector' | 'texture';
    widthMm: number;
    heightMm: number;
    rowOffsetPct: number;
    color1: CmykColor | RgbColor | null;
    color2: CmykColor | RgbColor | null;
    tile: { width: number; height: number; bits: Uint8Array } | null;
    bitmap: CdrBitmap | null;
  } | null;
  /** Fill opacity 0..1 from the `0x1f40` `loda` argument, or `null`. */
  opacity: number | null;
  /** Source for a subtree recovered outside pages; placement and ownership are unresolved. */
  unplacedVectorContainer: 'clpt' | 'vect' | null;
  /** Source root's immediate spnd, when available; not a page placement. */
  unplacedVectorId: number | null;
  /** Snapshot of a unique clpt link; it does not guarantee SVG clipping support. */
  containerFillLink: { status: 'resolved'; resourceId: number; sourceObjectId: number } |
    { status: 'unresolved'; resourceId: number; reason: string } | null;
  /** Non-uniform inline transparency, retained but not yet rendered. */
  transparency: { kind: 'gradient' | 'other'; fillType: number; source: 'inline-json'; rendered: false; raw: Record<string, unknown> } | null;
  /** Raster an object of `loda` type code 5 paints. */
  bitmap: CdrBitmap | null;
  /**
   * OLE embedding behind this object, when it has an `olel` record: the
   * `Embedding N` storage of the document's `ole2` compound file, the
   * native object's format magic (`8BPS` for a Photoshop image) and
   * whether the presentation Corel draws was carved out into `bitmap`.
   */
  ole: { storage: string; native: string | null; presented: boolean } | null;
  stroke: { color: CmykColor | RgbColor | null; widthPt: number | null; widthMm: number | null; caps?: number | null; join?: number | null; miterLimit?: number | null; behindFill?: boolean | null } | null;
  text: {
    content: string;
    fontFamily: string | null;
    fontSizePt: number | null;
    bold: boolean;
    italic: boolean;
    /** Text styling inferred by a corpus-calibrated but unproven spnd mapping. */
    inferredSpndStyle?: boolean;
    /** Font size taken from the document-level default rather than this object. */
    documentSizeFallback?: boolean;
    spnd: number | null;
    txtjField: number | null;
    /** Original frame record; not editable or applied to SVG. */
    sourceFrame?: SourceTextFrame | null;
    /** Original explicit paragraph property, not an editable or laid-out value. */
    sourceParagraphAlignment?: 'left' | 'center' | 'right' | 'justify' | 'force-justify' | null;
  } | null;
  /** Object-scoped txsm records not fully examined. Offsets refer to RIFF chunk headers.
   * `empty` may be an intentional empty story, and `skipped` follows a story already decoded. */
  textSourceIssues: { chunkOffset: number; reason: 'unavailable' | 'invalid' | 'empty' | 'skipped' | 'truncated' }[];
  children: CdrObject[];
  flags: number | null;
  usdn: number | null;
  spriteId: string | null;
  loda: DecodedLoda | null;
  refs: { loda?: PayloadRef; trfd?: PayloadRef; bbox?: PayloadRef; [chunk: string]: PayloadRef | undefined };
  unknown: unknown[];
  source: string | null;
  readonly descendantCount: number;
  walk(): Generator<CdrObject>;
  localOutline(): { x: number; y: number }[];
  aabbWithMatrix(matrix: AffineMatrix): { x1: number; y1: number; x2: number; y2: number } | null;
  toJSON(): Record<string, unknown>;
}

export declare class CdrLayer {
  readonly name: string | null;
  readonly objects: CdrObject[];
  readonly flags: number | null;
  readonly spriteId: string | null;
  readonly bbox: { x: number; y: number; width: number; height: number } | null;
  readonly unknown: unknown[];
  readonly objectCount: number;
  /** `false` for X7 documents, whose `usdn` contradicts the stored order. */
  readonly paintByUsdn: boolean;
  toJSON(): Record<string, unknown>;
}

export declare class CdrPage {
  readonly index: number;
  readonly spread: 'page' | 'master';
  readonly name: string | null;
  readonly size: { width: number; height: number } | null;
  readonly layers: CdrLayer[];
  readonly stream: string | null;
  readonly unknown: unknown[];
  readonly layerNames: (string | null)[];
  readonly objectCount: number;
  objects(): CdrObject[];
  toJSON(): Record<string, unknown>;
}

export interface DocumentSummary {
  mimetype: string;
  layout: ContainerLayout;
  riffForm: string | null;
  coreVersion: number | null;
  product: string | null;
  pages: number;
  layers: number;
  objects: number;
  pageSizeMm: { width: number; height: number };
  fonts: string[];
  warnings: string[];
}

/** What the parser decoded, and what it could not name. */
export interface TextSourceIssueCounts {
  unavailable: number;
  invalid: number;
  empty: number;
  skipped: number;
  truncated: number;
}

export interface DocumentDiagnostics {
  pages: number;
  layers: number;
  objects: number;
  drawable: number;
  groups: number;
  unsupported: number;
  guides: number;
  salvaged: number;
  /** Provisional objects recovered from clpt/vect outside pages, including descendants. */
  unplacedVectorObjects: number;
  /** Includes nested and master owners; clipping is not rendered by default. */
  containerFills: { resolved: number; unresolved: number; nested: number; rendered: false };
  /** Snapshot of parser warnings, including provisional placement of recovered content. */
  warnings: string[];
  types: Record<string, number>;
  kinds: Record<string, number>;
  /** Drawable objects that fall entirely outside their sheet. */
  outsidePage: number;
  /** Union box (mm) of everything drawable in the document, or `null`. */
  contentBox: { x: number; y: number; width: number; height: number } | null;
  /** Master-page content is excluded from ordinary SVG output unless includeMasterPage is set. */
  master: { objects: number; drawable: number; unsupported: number; guides: number; chunks: number;
    unknownChunks: { name: string; path: string; count: number; size: number }[];
    textFallbacks: { spndStyle: number; documentSize: number; missingSize: number };
    /** Decoded text objects with incomplete formatting and paragraph frames without frame layout. */
    textLayout: { paragraphFrames: number; paragraphFrameSizeDecoded: number; paragraphFrameSizeUnresolved: number; paragraphFrameStyleJsonParsed: number; paragraphFrameStyleJsonUnresolved: number; uniformStyleObjects: number };
    /** Text objects potentially affected by heuristic decoding, including edited text; not confirmed errors. */
    textDecoding: { textObjects: number; sourceIssues: TextSourceIssueCounts };
    /** Lower-bound parsed full-tint spot text objects and segments. */
    textSpotColors: { objects: number; segments: number } };
  styles: {
    fill: { resolved: number; empty: number; unresolved: number; missing: number[] };
    outline: { resolved: number; empty: number; unresolved: number; missing: number[] };
    style: { resolved: number; empty: number; unresolved: number; missing: number[] };
  };
  unknownChunks: { name: string; path: string; count: number; size: number }[];
  /** Inline spot objects; CMYK-alternate tint is approximate, RGB-alternate tint is not applied. */
  spotColors: { objects: number; tinted: number; missingAlternate: number };
  /** Lower-bound count of parsed full-tint spot text objects and segments, including stale source data after edits. */
  textSpotColors: { objects: number; segments: number };
  /** Non-uniform inline transparency effects retained but not rendered. */
  transparencyEffects: { gradient: number; other: number };
  /** Content-page objects whose final geometry was approximated using a box or heuristic. */
  geometryFallbacks: { shifted: number; stretched: number; synthesized: number };
  /** Content-page text objects with inferred/default sizes; missingSize renders as 12 pt in SVG. */
  textFallbacks: { spndStyle: number; documentSize: number; missingSize: number };
  /** Decoded content-page text counts: SVG only partially reproduces formatting and does not reflow paragraph frames.
   * The legacy-named uniformStyleObjects counts all text objects, not confirmed formatting errors. */
  textLayout: { paragraphFrames: number; paragraphFrameSizeDecoded: number; paragraphFrameSizeUnresolved: number; paragraphFrameStyleJsonParsed: number; paragraphFrameStyleJsonUnresolved: number; uniformStyleObjects: number };
  /** Text objects potentially affected by heuristic decoding, including edited text; not confirmed errors. */
  textDecoding: { textObjects: number; sourceIssues: TextSourceIssueCounts };
  /** Document-wide text-link capability: links are not checked or exported to SVG.
   * This is not evidence of links or their absence, including for undecoded or master text. */
  textLinks: { checked: false; svgExports: false };
  /** Visible RIFF txsm leaves not examined by a lowered object; may overlap unknownChunks.
   * Classification follows the model, not proven ownership. Examples are capped at 20.
   * riffWarnings counts root-RIFF parser warnings; even zero does not prove complete coverage. */
  unassignedTextSources: { available: boolean; riffWarnings: number; page: number; master: number; outside: number; unknown: number;
    examples: { chunkOffset: number; pageOffset: number | null; parentForm: string | null;
      scope: 'page' | 'master' | 'outside' | 'unknown' }[]; truncated: boolean };
  /** Duplicate decoded ZIP names; this reader uses the last entry. Examples and names are bounded. */
  zipDuplicateEntries: { available: boolean; groups: number; extraEntries: number;
    examples: { name: string; count: number; nameTruncated: boolean }[]; truncated: boolean };
  /** ZIP entries marked with unsupported encryption-related flags in either header; not an encryption detector. */
  zipEncryptionFlags: { available: boolean; entries: number;
    examples: { name: string; flags: number; localFlags: number; nameTruncated: boolean }[]; truncated: boolean };
  /** Detected ZIP header discrepancies; some local CRC/size comparisons are skipped, and zero issues is not full validation. */
  zipHeaderIssues: { available: boolean; entries: number; localSizeComparisonSkipped: number;
    examples: { name: string; issues: string[]; nameTruncated: boolean }[]; truncated: boolean };
  /** Provisional page-level loda observations; neither candidates nor conflicts change page size or SVG. */
  pageSizeCandidates: { inspected: number; candidates: number; unresolved: number;
    conflicts: { page: number; modelMm: { width: number; height: number };
      candidateMm: { width: number; height: number }; stream: string | null; offset: number; rawRiff: boolean }[] };
  embeddedFonts: { families: number; embeddings: number };
}

export interface SvgOptions {
  pageIndex?: number;
  defaultStroke?: string;
  defaultStrokeWidth?: number;
  includeMasterPage?: boolean;
  origin?: 'center' | 'bottom-left';
  background?: string;
  title?: string;
  /** Embed raster objects as `<image>` with an inline PNG (default true). */
  bitmaps?: boolean;
  /** Longest edge of an embedded raster in pixels (default 512). */
  maxBitmapPx?: number;
  /** Render provisionally placed clpt/vect subtrees (default true). False may omit real content. */
  includeUnplacedVectors?: boolean;
  /** Experimental approximation for some X7 container clips. Off by default; may render incorrectly. */
  experimentalContainerClips?: boolean;
  /** Order objects by `usdn` (default true; `false` draws in stored order). */
  sortByUsdn?: boolean;
  /** CMYK → sRGB through an ICC profile; defaults to the document's embedded one. */
  cmykTransform?: ((color: { c: number; m: number; y: number; k: number }) => {
    r: number;
    g: number;
    b: number;
  }) | null;
  /**
   * `'page'` (default) frames the sheet; `'content'` widens the viewBox to
   * the union of the sheet and everything drawn on the pasteboard around it.
   */
  frame?: 'page' | 'content';
}

export declare function iccCmykTransform(bytes: Uint8Array): ((color: {
  c: number;
  m: number;
  y: number;
  k: number;
}) => { r: number; g: number; b: number }) | null;

export interface CdrDocumentOptions extends CdrArchiveOptions {
  enrich?: boolean;
  /** Maximum pixels per Bitmaps.dat or embedded OLE presentation image. */
  maxBitmapPixels?: number;
}

export interface EditOptions {
  updateBbox?: boolean;
}

export declare class CdrDocument {
  static open(input: Uint8Array | ArrayBuffer, options?: CdrDocumentOptions): CdrDocument;
  constructor(archive: CdrArchive, options?: CdrDocumentOptions);

  readonly archive: CdrArchive;
  readonly metadata: CdrMetadata;
  readonly version: FormatVersionInfo | null;
  readonly pages: CdrPage[];
  readonly masterPage: CdrPage | null;
  readonly resources: {
    fonts: DecodedFont[];
    fillStyles: unknown[];
    outlineStyles: unknown[];
    bitmaps: BitmapsHeader | null;
    bitmapImages: { index: number; width: number; height: number; bitsPerPixel: number; pixelBytes: number }[];
  };
  readonly rootRiff: RiffFile | null;
  readonly warnings: string[];
  readonly objectCount: number;

  pageSizeMm(): { width: number; height: number };
  /** Union box (mm, page coordinates) of everything drawable, or `null`. */
  contentBox(pageIndex?: number | null, options?: { includeUnplacedVectors?: boolean }): { x: number; y: number; width: number; height: number } | null;
  /** `'content'` when a page's drawing lives entirely off the sheet. */
  pageFrame(pageIndex: number, options?: { includeUnplacedVectors?: boolean }): 'page' | 'content';
  bitmaps(): CdrBitmap[];
  /** Fonts embedded for editing: family names from `font/fontTable.dat` and the decoded `embed/embeddingN` payloads. */
  embeddedFonts(): {
    families: string[];
    embeddings: { entry: string; size: number; format: string | null; family: string | null }[];
  };
  /** Decoded sfnt bytes of one embedded font (`embed/embeddingN`), or `null`. */
  embeddedFontBytes(entry: string): Uint8Array | null;
  objects(): Generator<CdrObject>;
  findObject(predicate: (object: CdrObject) => boolean): CdrObject | undefined;
  summary(): DocumentSummary;
  diagnostics(): DocumentDiagnostics;
  cmykTransform(): ((color: { c: number; m: number; y: number; k: number }) => {
    r: number;
    g: number;
    b: number;
  }) | null;
  toJSON(): Record<string, unknown>;
  toSVG(options?: SvgOptions): string;
  /** Modified writes reject non-reproducible ZIPs and validate custom DEFLATE output; unmodified writes return original bytes. */
  write(options?: {
    compression?: 'preserve' | 'store' | 'deflate';
    deflateRaw?: (data: Uint8Array) => Uint8Array;
  }): Uint8Array;

  /** Requires original objects, references and child order, with matrices and bounds matching the model; also checks known payload overlaps. */
  translateObjectMm(object: CdrObject, dxMm: number, dyMm: number): CdrObject;
  /** Validates and prepares the target before committing; updateBbox: false deliberately leaves the box unchanged. */
  rotateObjectDeg(
    object: CdrObject,
    degrees: number,
    options?: EditOptions & { center?: { x: number; y: number } },
  ): CdrObject;
  /** Validates and prepares the target before committing; updateBbox: false deliberately leaves the box unchanged. */
  scaleObject(
    object: CdrObject,
    sx: number,
    sy: number,
    options?: EditOptions & { center?: { x: number; y: number } },
  ): CdrObject;
  /** Appearance setters require this document's object/reference and inline JSON matching the decoded model. */
  setObjectFill(
    object: CdrObject,
    channels: { c: number; m: number; y: number; k: number },
    options?: { model?: 'cmyk100' | 'cmyk255' },
  ): CdrObject;
  setObjectOutlineWidth(object: CdrObject, widthPt: number): CdrObject;
  setObjectOutlineColor(
    object: CdrObject,
    channels: { c: number; m: number; y: number; k: number },
  ): CdrObject;
  objectInlineJson(object: CdrObject): Record<string, unknown> | null;
}

// ──────────────────────────────────────────────────────────────────────────────
// Exporters
// ──────────────────────────────────────────────────────────────────────────────

export declare function documentToSvg(doc: CdrDocument, options?: SvgOptions): string;

/**
 * The document's font family followed by metric-compatible faces, as a CSS
 * `font-family` list (e.g. `'Arial', 'Helvetica Neue', …, sans-serif`).
 */
export declare function fontStack(family?: string | null): string;
export declare function documentToJson(
  doc: CdrDocument,
  options?: { pretty?: boolean },
): string | Record<string, unknown>;
export declare function objectTree(doc: CdrDocument): string;

// ──────────────────────────────────────────────────────────────────────────────
// Structural RIFF writer
// ──────────────────────────────────────────────────────────────────────────────

/** Writer-friendly RIFF chunk: a leaf (`payload`) or a container (`children`). */
export interface RiffNode {
  /** Raw fourcc, spaces preserved (`'obj '`). */
  id: string;
  /** Form / list type; `null` (or absent) for plain leaves. */
  formType?: string | null;
  /** Leaf payload, copied verbatim. */
  payload?: Uint8Array;
  /** Container children. */
  children?: RiffNode[];
}

export declare function toRiffNode(
  chunk: import('./src/riff.js').RiffChunk,
  bytes: Uint8Array,
): RiffNode;
export declare function serializeRiffNode(node: RiffNode): Uint8Array;
export declare function serializeRiff(root: RiffNode): Uint8Array;
/** Re-serialize a parsed stream, preserving the original pad bytes. */
/** Re-serialize only if byte-identical to the input, otherwise throw EditError;
 * indexed/headerless RIFF bodies are not supported. For deliberate tree edits,
 * serializeRiff(toRiffNode(...)) can discard unparsed data and original padding. */
export declare function serializeRiffFile(file: import('./src/riff.js').RiffFile): Uint8Array;
export declare function leafNode(id: string, payload: Uint8Array): RiffNode;
export declare function listNode(id: string, children: RiffNode[], formType?: string | null): RiffNode;

// ──────────────────────────────────────────────────────────────────────────────
// `loda` payload surgery
// ──────────────────────────────────────────────────────────────────────────────

export interface LodaJsonSpan {
  /** Offset of the opening `{`. */
  start: number;
  /** Offset just past the closing `}`. */
  end: number;
  /** Offset of the `u32` that stores the JSON length. */
  lengthField: number;
}

export declare function lodaJsonSpan(bytes: Uint8Array): LodaJsonSpan | null;
export declare function jsonObjectSpan(text: string, key: string): { start: number; end: number } | null;
export declare function rewriteLodaJson(
  bytes: Uint8Array,
  transform: (text: string) => string,
): Uint8Array;
export declare function replaceJsonValue(text: string, key: string, value: string): string;
export declare function applyAppearance(
  text: string,
  settings: {
    fill?: [number, number, number, number] | null;
    outline?: {
      color?: [number, number, number, number] | null;
      widthRaw?: number | null;
    };
  },
): string;
export declare function colorStringWithChannels(
  value: string,
  channels: [number, number, number, number],
): string;
export declare function patchLodaGeometry(
  bytes: Uint8Array,
  shape: {
    kind: 'rectangle' | 'ellipse';
    width: number;
    height: number;
    cornerRadius?: number;
  },
): Uint8Array;
export declare function assertConsistent(
  before: Uint8Array,
  after: Uint8Array,
  expected: {
    kind: string;
    width: number;
    height: number;
    fill?: [number, number, number, number] | null;
  },
): void;

// ──────────────────────────────────────────────────────────────────────────────
// Building documents from primitives (experimental)
// ──────────────────────────────────────────────────────────────────────────────

export interface ShapeSpec {
  kind: 'rectangle' | 'ellipse' | 'path';
  /** Millimetres; `y` is the bottom edge in page coordinates. */
  box: { x: number; y: number; width: number; height: number };
  /** Untransformed size in mm; defaults to the size of `box`. */
  size?: { width: number; height: number };
  /** Counter-clockwise rotation in page space; `box` is the rotated box. */
  rotationDeg?: number;
  /** Absolute page millimetres, `kind: 'path'` only. */
  points?: { x: number; y: number }[];
  /** Close the contour, `kind: 'path'` only. */
  closed?: boolean;
  /** RGB 0..255; `null` or absent = no fill. */
  fill?: [number, number, number] | null;
  stroke?: [number, number, number] | null;
  strokeWidthMm?: number;
  cornerRadiusMm?: number;
}

export interface BuildResult {
  bytes: Uint8Array;
  pageIndex: number;
  warnings: string[];
  placed: {
    kind: string;
    boxMm: { x: number; y: number; width: number; height: number };
    streamId: number;
    offset: number;
    size: number;
  }[];
}

/** Page units per millimetre. */
export declare const UNITS_PER_MM_BUILD: number;
/** Convert RGB 0..255 to the CMYK 0..255 model the templates store. */
export declare function rgbToCmyk255(rgb: [number, number, number]): [number, number, number, number];
/**
 * Build a document from primitives by cloning template objects.
 *
 * Experimental: the output is re-parsed and self-checked, but has not been
 * validated against CorelDRAW itself. Throws EditError if the main template's
 * RIFF cannot be rebuilt byte-identically before intentional modifications.
 */
export declare function buildShapeDocument(
  templateBytes: Uint8Array,
  shapes: ShapeSpec[],
  options?: { templateDocuments?: Uint8Array[] },
): BuildResult;

/** Axis-aligned extents of the local outline after a linear map, in mm. */
export declare function rotatedExtents(
  kind: 'rectangle' | 'ellipse',
  width: number,
  height: number,
  linear: { xx: number; xy: number; yx: number; yy: number },
): { minX: number; minY: number; maxX: number; maxY: number };

// ──────────────────────────────────────────────────────────────────────────────
// Path payloads (`loda` geometry of type 3)
// ──────────────────────────────────────────────────────────────────────────────

export interface LodaPathPoint {
  /** Page units (1/10 000 mm). */
  x: number;
  y: number;
  flag: number;
}

export interface LodaParts {
  sectionCount: number;
  typeCode: number;
  leading: Uint8Array;
  sections: Uint8Array[];
}

/** Start of an open contour (`0x04`). */
export declare const PATH_FLAG_MOVE: number;
/** Start of a closed contour (`0x0c`). */
export declare const PATH_FLAG_MOVE_CLOSED: number;
/** Straight segment endpoint (`0x44`). */
export declare const PATH_FLAG_LINE: number;
/** Closing point, a copy of the first (`0x48`). */
export declare const PATH_FLAG_CLOSE: number;
/** Cubic control point (`0xc0`). */
export declare const PATH_FLAG_CONTROL: number;
/** Cubic segment endpoint (`0x94`). */
export declare const PATH_FLAG_CURVE: number;
/** Cubic endpoint that ends an open path (`0x84`). */
export declare const PATH_FLAG_CURVE_END: number;

/** Split a path `loda` payload into its directory, leading block and sections. */
export declare function splitLoda(bytes: Uint8Array): LodaParts;
/** Assemble a `loda` payload, recomputing the header and every offset. */
export declare function joinLoda(parts: LodaParts): Uint8Array;
/** Add contour markers to a point list and close it when asked. */
export declare function polylinePoints(
  points: { x: number; y: number; flag?: number }[],
  closed: boolean,
): LodaPathPoint[];
/** Build a path `loda` from a template payload plus absolute page points. */
export declare function buildPathLoda(
  templateLoda: Uint8Array,
  options: {
    points: { x: number; y: number; flag?: number }[];
    closed?: boolean;
    appearance?: {
      fill?: [number, number, number, number] | null;
      outline?: {
        color?: [number, number, number, number] | null;
        widthRaw?: number | null;
      };
    };
  },
): Uint8Array;
