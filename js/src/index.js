/**
 * `@libcdr/cdr` — CorelDRAW (CDR / ZCF) reader, editor, and lossless writer.
 *
 * Pure JavaScript, zero runtime dependencies, Node.js ≥ 18 and browsers.
 *
 * ```js
 * import { CdrDocument } from '@libcdr/cdr';
 * import { readFileSync, writeFileSync } from 'node:fs';
 *
 * const doc = CdrDocument.open(readFileSync('drawing.cdr'));
 * console.log(doc.summary());
 * writeFileSync('drawing.svg', doc.toSVG());
 *
 * const only = doc.findObject((o) => o.kind === 'shape');
 * doc.translateObjectMm(only, 10, 0);
 * writeFileSync('moved.cdr', doc.write());
 * ```
 *
 * Design rules (inherited from the Rust workspace in this repository):
 *
 * 1. Unknown bytes survive. Untouched ZIP entries are re-emitted verbatim.
 * 2. Nothing speculative is presented as fact: every decoder carries a
 *    confidence label (`verified`, `likely`, `hypothesis`, `unknown`).
 * 3. The Document Graph is the interchange core; exporters never touch ZIP/RIFF
 *    directly.
 *
 * @module @libcdr/cdr
 */

// Errors & confidence
export {
  CdrError,
  BinaryError,
  ResourceLimitError,
  UnsupportedFormatError,
  NotImplementedError,
  EditError,
  CONFIDENCE,
  CONFIDENCE_RANK,
} from './errors.js';

// Binary primitives
export {
  ByteReader,
  decodeUtf16le,
  decodeLatin1,
  u16,
  u32,
  i32,
  f64,
  fourccAt,
  bytesEqual,
  indexOfBytes,
  lastIndexOfBytes,
} from './binary/reader.js';
export { ByteWriter, encodeUtf16le, encodeLatin1 } from './binary/writer.js';
export { iccCmykTransform } from './color/icc.js';

// ZIP layer
export { ZipArchive, ZipEntry, METHOD_STORED, METHOD_DEFLATE } from './zip/reader.js';
export { writeArchive } from './zip/writer.js';
export { inflateRaw, inflateZlib, adler32 } from './zip/inflate.js';
export { crc32 } from './zip/crc32.js';

// Container
export {
  CdrArchive,
  openCdr,
  usesModernLayout,
  MIME_ZCF_MODERN,
  MIME_ZCF_LEGACY,
  ROOT_DAT,
  ROOT_DAT_X7,
  DATA_FILE_LIST,
} from './container/zcf.js';

// X7 compressed RIFF layer
export { decodeX7Riff, buildX7Riff, isX7CompressedRiff } from './container/x7.js';

// RIFF
export { RiffFile, RiffChunk, CHUNK_KIND, walkRiff, writeLeafChunk } from './riff.js';

// Format generations
export {
  FORMAT_VERSIONS,
  formTypeForCoreVersion,
  coreVersionForFormType,
  versionInfo,
  MODERN_LAYOUT_MIN_CORE_VERSION,
} from './format-version.js';

// Indirection
export {
  STREAM_IMMEDIATE,
  IndirectionRecord,
  parseDataFileList,
  dataFilePath,
  resolveStreamTarget,
  collectIndirections,
  sliceStream,
  payloadOf,
} from './indirection.js';

// XML sidecars
export {
  decodeEntities,
  escapeXml,
  xmlText,
  xmlTexts,
  xmlNumber,
  xmlFields,
  xmlAttributes,
  xmlColorProfile,
  parseMetadata,
  pageSizeMm,
} from './xml.js';

// Payload decoders
export {
  decodePayload,
  raw as rawPayload,
  decodeBbox,
  decodeObbx,
  decodeTrfd,
  decodeFild,
  decodeBmpf,
  decodeOutl,
  decodeFont,
  embeddedFontNames,
  decodeStlt,
  decodeStltTextStyles,
  decodeObjectStyleTable,
  decodeTxsm,
  decodeLoda,
  decodeTxtj,
  decodeSpriteId,
  decodeFlags,
  decodeFillTransform,
  decodeLinkRecord,
  decodeVersion,
  decodeSpnd,
  decodeUsdn,
} from './payload/index.js';
export {
  UNITS_PER_MM,
  UNITS_PER_INCH,
  UNITS_PER_POINT,
  unitsToMm,
  mmToUnits,
  unitsToPt,
  ptToUnits,
  cmyk,
  cmykToRgb,
  cmykToCss,
  INK_TARGETS,
  inkTargetsFor,
  parseColorString,
  extractUtf16Strings,
  extractUtf16StringsAnyParity,
  extractAsciiRuns,
  readUtf16Slot,
  scaleCmyk100,
  hexPreview,
  COLOR_MODEL,
  COLOR_BLOCK_SIZE,
  colorModelName,
  decodeColorBlock,
} from './payload/common.js';
export {
  LODA_KIND,
  PATH_ROLE,
  PATH_ATTR_CLOSE,
  kindFromCode,
  pathRole,
  pathCommands,
  extractInlineJson,
  extractFill,
  extractFountain,
  extractFillDescriptor,
  extractOutline,
  extractFontFamily,
  findGeometrySection,
  geometrySectionFromDirectory,
  rectSizeMm,
  ellipseRadiiMm,
  rectExtentsMm,
  ellipseExtentsMm,
  lodaSummary,
  patchLodaFill,
  patchLodaOutlineWidth,
  patchLodaOutlineColor,
} from './payload/loda.js';
export {
  TRFD_MATRIX_OFFSET,
  IDENTITY_MATRIX,
  transformProperties,
  matrixDecomposition,
  patchTrfdMatrix,
  encodeTrfd,
  patchTrfdTranslateMm,
  multiplyMatrices,
  rotateMatrix,
  scaleMatrix,
} from './payload/trfd.js';
export { decodeParagraphFrame } from './payload/paragraph-frame.js';
export { decodeContainerFill } from './payload/container-fill.js';
export { encodeBbox, readQuad, patchBboxTranslate } from './payload/bbox.js';
export { patchFildCmyk } from './payload/fild.js';
export { patchOutlWidth, patchOutlColor } from './payload/outl.js';
export { STLT_FONT_SIZE_OFFSET, patchStltFontSize } from './payload/stlt.js';
export { encodeTxsm } from './payload/txsm.js';
export {
  decodeConfigBlock,
  decodeSpnd as decodeSpndValue,
  parseBitmapsHeader,
} from './payload/misc.js';

// Document Graph
export { CdrDocument, CdrPage, CdrLayer, CdrObject } from './model/document.js';

// Building documents from primitives (experimental, template-based)
export {
  buildShapeDocument,
  rgbToCmyk255,
  rotatedExtents,
  UNITS_PER_MM_BUILD,
} from './model/build.js';

// Structural RIFF writer (sizes are re-measured from the tree)
export {
  serializeRiff,
  serializeRiffFile,
  serializeRiffNode,
  toRiffNode,
  leafNode,
  listNode,
} from './riff-writer.js';

// `loda` payload surgery (length-changing JSON rewrites are self-checked)
export {
  lodaJsonSpan,
  jsonObjectSpan,
  rewriteLodaJson,
  replaceJsonValue,
  applyAppearance,
  colorStringWithChannels,
  patchLodaGeometry,
  assertConsistent,
} from './payload/loda-write.js';

// Path payloads: variable-length geometry, rebuilt around the template
export {
  splitLoda,
  joinLoda,
  buildPathLoda,
  polylinePoints,
  PATH_FLAG_MOVE,
  PATH_FLAG_MOVE_CLOSED,
  PATH_FLAG_LINE,
  PATH_FLAG_CLOSE,
  PATH_FLAG_CONTROL,
  PATH_FLAG_CURVE,
  PATH_FLAG_CURVE_END,
} from './payload/loda-path.js';

// Bitmaps
export {
  parseBitmaps,
  findBitmapsStream,
  bitmapToRgb,
  bitmapToRgba,
  bitmapToPng,
  bitmapToPpm,
  bitmapThumbnail,
  detectColorSpace,
  BITMAPS_SIGNATURE,
  BITMAP_RECORD_HEADER,
} from './bitmap/bitmaps.js';
export { encodePng, zlibStore } from './bitmap/png.js';
export { parseCompoundFile, extractOlePresentationBitmap } from './container/cfb.js';
export {
  decodeEmbeddedFont,
  extractEmbeddedFontData,
  locateEmbeddedFont,
  EMBEDDED_FONT_XOR,
} from './container/embedded-font.js';
export { decodeBmp, bmpToPng } from './bitmap/bmp.js';
export { base64Encode } from './bitmap/base64.js';

// Exporters
export { documentToSvg, fontStack } from './export/svg.js';
export { documentToJson, objectTree } from './export/json.js';
