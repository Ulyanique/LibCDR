/**
 * Browser-side conversion helpers for the LibCDR web app.
 *
 * Everything here is DOM-free so the same functions run in Node (the web
 * tests import them directly) and inside the page.
 *
 * @module web/convert
 */

import {
  CdrDocument,
  ResourceLimitError,
  bitmapThumbnail,
  bitmapToRgb,
  encodePng,
} from '../js/src/index.js';

/**
 * Open a `.cdr` buffer.
 *
 * @param {Uint8Array|ArrayBuffer} input
 * @returns {CdrDocument}
 */
export function openDocument(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  // These per-resource budgets do not cap total process memory or time.
  return CdrDocument.open(bytes, {
    maxZipEntryBytes: 128 * 1024 * 1024,
    maxZipTotalBytes: 256 * 1024 * 1024,
    maxZipEntries: 10000,
    maxCpngFrameBytes: 128 * 1024 * 1024,
    maxCpngTotalBytes: 256 * 1024 * 1024,
    maxBitmapPixels: 16 * 1024 * 1024,
  });
}

/**
 * Everything the UI shows about a document, in one place.
 *
 * @param {CdrDocument} doc
 * @returns {{
 *   product: string|null, coreVersion: number|null, form: string|null,
 *   layout: string|null, pages: number, layers: number, objects: number,
 *   pageSizeMm: {width: number, height: number}, fonts: string[],
 *   colorProfile: {cmyk: string|null, rgb: string|null, grayscale: string|null,
 *     mode: number|null, intent: number|null}|null,
 *   bitmaps: {index: number, width: number, height: number, bitsPerPixel: number, bytes: number}[],
 *   warnings: string[],
 *   diagnostics: {unsupported: number, guides: number, salvaged: number, unplacedVectorObjects: number,
 *     containerFills: {resolved: number, unresolved: number, nested: number, rendered: false},
 *     outsidePage: number, patternFills: number,
 *     objects: number, types: Record<string, number>,
 *     spotColors: {objects: number, tinted: number, missingAlternate: number}, textSpotColors: {objects: number, segments: number},
 *     transparencyEffects: {gradient: number, other: number},
 *     geometryFallbacks: {shifted: number, stretched: number, synthesized: number},
 *     textFallbacks: {spndStyle: number, documentSize: number, missingSize: number},
 *     textLayout: {paragraphFrames: number, paragraphFrameSizeDecoded: number, paragraphFrameSizeUnresolved: number, paragraphFrameStyleJsonParsed: number, paragraphFrameStyleJsonUnresolved: number, uniformStyleObjects: number}, textDecoding: {textObjects: number, sourceIssues: import('../js/src/model/document.js').TextSourceIssueCounts},
 *     textLinks: {checked: false, svgExports: false},
 *     unassignedTextSources: {available: boolean, riffWarnings: number, page: number, master: number, outside: number, unknown: number,
 *       examples: {chunkOffset: number, pageOffset: number|null, parentForm: string|null, scope: 'page'|'master'|'outside'|'unknown'}[], truncated: boolean},
 *     zipDuplicateEntries: {available: boolean, groups: number, extraEntries: number, examples: {name: string, count: number, nameTruncated: boolean}[], truncated: boolean},
 *     zipEncryptionFlags: {available: boolean, entries: number, examples: {name: string, flags: number, localFlags: number, nameTruncated: boolean}[], truncated: boolean},
 *     zipHeaderIssues: {available: boolean, entries: number, localSizeComparisonSkipped: number, examples: {name: string, issues: string[], nameTruncated: boolean}[], truncated: boolean},
 *     pageSizeCandidates: {inspected: number, candidates: number, unresolved: number,
 *       conflicts: {page: number, modelMm: {width: number, height: number}, candidateMm: {width: number, height: number}, stream: string|null, offset: number, rawRiff: boolean}[]},
 *     master: {objects: number, drawable: number, unsupported: number, guides: number, chunks: number,
 *       unknownChunks: {name: string, path: string, count: number, size: number}[],
 *       textFallbacks: {spndStyle: number, documentSize: number, missingSize: number},
 *       textLayout: {paragraphFrames: number, paragraphFrameSizeDecoded: number, paragraphFrameSizeUnresolved: number, paragraphFrameStyleJsonParsed: number, paragraphFrameStyleJsonUnresolved: number, uniformStyleObjects: number}, textDecoding: {textObjects: number, sourceIssues: import('../js/src/model/document.js').TextSourceIssueCounts},
 *       textSpotColors: {objects: number, segments: number}},
 *     unknownChunkCount: number,
 *     unknownChunks: {name: string, path: string, count: number, size: number}[]}|null,
 *   diagnosticsError: string|null,
 *   bitmapError: string|null,
 *   pageList: {index: number, objects: number, layers: number}[],
 * }}
 */
export function describe(doc) {
  const summary = doc.summary();
  /** @type {any[]} */
  let bitmaps = [];
  let bitmapError = null;
  try {
    bitmaps = doc.bitmaps().map((bitmap) => ({
      index: bitmap.index,
      width: bitmap.width,
      height: bitmap.height,
      bitsPerPixel: bitmap.bitsPerPixel,
      stride: bitmap.stride,
      bytes: bitmap.pixelBytes,
    }));
  } catch (error) {
    if (error instanceof ResourceLimitError) throw error;
    bitmapError = error instanceof Error ? error.message : String(error);
  }
  let diagnosticsError = null;
  const diagnostics = (() => {
    try {
      const report = doc.diagnostics();
      return {
        unsupported: report.unsupported,
        guides: report.guides,
        salvaged: report.salvaged,
        unplacedVectorObjects: report.unplacedVectorObjects,
        containerFills: report.containerFills,
        outsidePage: report.outsidePage ?? 0,
        patternFills: report.styles?.fill?.unsupported ?? 0,
        objects: report.objects,
        types: report.types,
        spotColors: report.spotColors,
        textSpotColors: report.textSpotColors,
        transparencyEffects: report.transparencyEffects,
        geometryFallbacks: report.geometryFallbacks,
        textFallbacks: report.textFallbacks,
        textLayout: report.textLayout,
        textDecoding: report.textDecoding,
        textLinks: report.textLinks,
        unassignedTextSources: report.unassignedTextSources,
        zipDuplicateEntries: report.zipDuplicateEntries,
        zipEncryptionFlags: report.zipEncryptionFlags,
        zipHeaderIssues: report.zipHeaderIssues,
        pageSizeCandidates: report.pageSizeCandidates,
        master: report.master,
        unknownChunkCount: report.unknownChunks.reduce((sum, entry) => sum + entry.count, 0),
        unknownChunks: report.unknownChunks.slice(0, 8),
      };
    } catch (error) {
      if (error instanceof ResourceLimitError) throw error;
      diagnosticsError = error instanceof Error ? error.message : String(error);
      return null;
    }
  })();
  return {
    product: summary.product ?? null,
    coreVersion: summary.coreVersion ?? null,
    form: summary.riffForm ?? null,
    layout: summary.layout ?? null,
    pages: summary.pages,
    layers: summary.layers,
    objects: summary.objects,
    // A failed report is unknown, not a clean report with zero losses.
    diagnostics,
    diagnosticsError,
    pageSizeMm: summary.pageSizeMm,
    fonts: summary.fonts,
    // The press the document was saved for; the preview is rendered through it.
    colorProfile: doc.metadata?.colorProfile ?? null,
    bitmaps,
    bitmapError,
    warnings: summary.warnings,
    // Each page carries its own size: a CorelDRAW document may mix A4 and A3,
    // and the viewer has to know which millimetres this page is.
    pageList: doc.pages.map((page) => ({
      index: page.index,
      objects: page.layers.reduce((sum, layer) => sum + layer.objects.length, 0),
      layers: page.layers.length,
      sizeMm: { width: page.size?.width ?? 0, height: page.size?.height ?? 0 },
    })),
  };
}

/**
 * The objects of one page, as the exporter sees them: every layer, in layer
 * order (the viewer re-sorts them into paint order for its list).
 *
 * @param {import('../js/src/model/document.js').CdrDocument} doc
 * @param {number} pageIndex 1-based
 * @returns {import('../js/src/model/document.js').CdrObject[]}
 */
export function pageObjects(doc, pageIndex) {
  const page = doc.pages[pageIndex - 1];
  if (!page) return [];
  return page.layers.flatMap((layer) => layer.objects);
}

/**
 * SVG for one page (1-based index).
 *
 * @param {CdrDocument} doc
 * @param {number} pageIndex
 * @param {{background?: string|null, frame?: 'page'|'content', includeUnplacedVectors?: boolean, experimentalContainerClips?: boolean}} [options]
 *   `background: null` keeps the page transparent; the default paints it
 *   white like Corel's canvas. `frame: 'content'` widens the viewBox to
 *   include drawing content that lives off the sheet.
 * @returns {string}
 */
export function pageSvg(doc, pageIndex, options = {}) {
  return doc.toSVG({
    pageIndex,
    background: options.background === null ? undefined : (options.background ?? '#ffffff'),
    title: doc.metadata.title || undefined,
    frame: options.frame,
    includeUnplacedVectors: options.includeUnplacedVectors,
    experimentalContainerClips: options.experimentalContainerClips,
    fontData: embeddedFontData(doc),
  });
}

// Decoded embedded fonts (Corel keeps the full faces in the file), mapped
// by family so the SVG can carry them as @font-face. Cached per document:
// decoding a 1 MB font on every page switch would show.
const fontDataCache = new WeakMap();

/** @type {(doc: CdrDocument) => Map<string, Uint8Array>} */
function embeddedFontData(doc) {
  let cached = fontDataCache.get(doc);
  if (cached) return cached;
  cached = new Map();
  try {
    for (const embedding of doc.embeddedFonts().embeddings) {
      if (!embedding.family || cached.has(embedding.family)) continue;
      const bytes = doc.embeddedFontBytes(embedding.entry);
      if (bytes) cached.set(embedding.family, bytes);
    }
  } catch (error) {
    if (error instanceof ResourceLimitError) throw error;
    const message = `embedded fonts could not be prepared for SVG: ${error instanceof Error ? error.message : String(error)}`;
    if (!doc.warnings.includes(message)) doc.warnings.push(message);
  }
  fontDataCache.set(doc, cached);
  return cached;
}

/**
 * SVG for every page, in order.
 *
 * @param {CdrDocument} doc
 * @returns {{page: number, svg: string}[]}
 */
export function allPageSvgs(doc) {
  return doc.pages.map((page) => ({ page: page.index, svg: pageSvg(doc, page.index) }));
}

/**
 * Text tree of the root RIFF (`content/root.dat`), for the "inside this file"
 * details panel. Returns `null` when the layout has no parseable root.
 *
 * @param {CdrDocument} doc
 * @param {{maxDepth?: number}} [options]
 * @returns {string|null}
 */
export function chunkTree(doc, options = {}) {
  try {
    return doc.archive.riff().tree({ maxDepth: options.maxDepth ?? 5 });
  } catch {
    return null;
  }
}

/**
 * Downscale a bitmap and encode it as PNG (for previews and downloads — the
 * full-size PNG of a 2000 × 1500 raster is ~9 MB).
 *
 * The downsampling is delegated to `bitmapThumbnail`, which averages *ink*
 * rather than light: the press model runs once per output pixel, so a
 * 2097 × 1107 plate takes ~40 ms instead of converting all 2.3 M source pixels
 * (~1.5 s) and averaging the result.
 *
 * @param {import('../js/src/bitmap/bitmaps.js').CdrBitmap} bitmap
 * @param {number} [maxSize] longest edge in pixels
 * @param {typeof import('../js/src/payload/common.js').INK_TARGETS} [inkTargets] press
 *   for a CMYK raster, i.e. the document's own profile
 * @returns {{width: number, height: number, png: Uint8Array, scale: number}}
 */
export function bitmapPreview(bitmap, maxSize = 640, inkTargets) {
  const thumb = bitmapThumbnail(bitmap, maxSize, inkTargets);
  return {
    width: thumb.width,
    height: thumb.height,
    png: encodePng({
      width: thumb.width,
      height: thumb.height,
      pixels: thumb.pixels,
      channels: thumb.channels ?? 3,
    }),
    scale: Math.min(1, maxSize / Math.max(bitmap.width, bitmap.height)),
  };
}

/**
 * Split a file name into base and extension; used for download names.
 *
 * @param {string} name
 * @returns {{base: string, ext: string}}
 */
export function splitName(name) {
  const match = /^(.*?)(\.[^./\\]*)?$/.exec(name);
  return { base: match?.[1] || name, ext: (match?.[2] || '').toLowerCase() };
}

/**
 * Human readable byte size.
 *
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace('.0', '')} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace('.0', '')} MB`;
}
