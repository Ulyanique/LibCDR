/**
 * Document Graph: pages → layers → objects, lowered from the RIFF object tree.
 *
 * ```text
 * LIST page (one per stream)
 *   └── LIST gobj
 *         └── LIST layr            (user layer)
 *               ├── LIST grp       (group container)
 *               │     └── LIST obj
 *               └── LIST obj       (shape / text)
 * ```
 *
 * Every typed value carries its source (`ref`: stream + offset + size) so that
 * edits can patch the original bytes in place instead of rewriting the RIFF.
 *
 * @module model/document
 */

import { EditError, ResourceLimitError } from '../errors.js';
import { CdrArchive } from '../container/zcf.js';
import { collectIndirections, payloadOf } from '../indirection.js';
import { decodeBbox, decodeObbx, encodeBbox } from '../payload/bbox.js';
import { decodeTrfd, patchTrfdMatrix, transformProperties } from '../payload/trfd.js';
import { patchBboxTranslate } from '../payload/bbox.js';
import {
  LODA_KIND,
  LODA_TYPE,
  decodeLoda,
  ellipseRadiiMm,
  extractInlineJson,
  patchLodaFill,
  patchLodaOutlineColor,
  patchLodaOutlineWidth,
  ellipseExtentsMm,
  rectExtentsMm,
  rectSizeMm,
} from '../payload/loda.js';
import { decodeStlt, decodeStltTextStyles, decodeObjectStyleTable } from '../payload/stlt.js';
import { inspectPageLoda } from '../payload/page-loda.js';
import { iccCmykTransform } from '../color/icc.js';
import { decodeTxsm } from '../payload/txsm.js';
import { decodeSpline } from '../payload/spline.js';
import { decodeFont, embeddedFontNames } from '../payload/font.js';
import { decodeEmbeddedFont, extractEmbeddedFontData } from '../container/embedded-font.js';
import { decodeFild, decodeBmpf } from '../payload/fild.js';
import { decodeOutl } from '../payload/outl.js';
import {
  decodeFillTransform,
  decodeSpnd,
  decodeSpriteId,
  parseBitmapsHeader,
} from '../payload/misc.js';
import { decodeTxtj } from '../payload/misc.js';
import { parseBitmaps, detectColorSpace, findBitmapsStream } from '../bitmap/bitmaps.js';
import { parseCompoundFile, extractOlePresentationBitmap } from '../container/cfb.js';
import {
  UNITS_PER_MM,
  extractUtf16StringsAnyParity,
  parseColorString,
  ptToUnits,
} from '../payload/common.js';
import { u32 } from '../binary/reader.js';
import { pageSizeMm } from '../xml.js';
import { documentToSvg } from '../export/svg.js';

/** FourCCs consumed into typed object fields. */
const OBJECT_CONSUMED = new Set([
  'bbox',
  'obbx',
  'trfd',
  'loda',
  'ftil',
  'txsm',
  'stlt',
  'spnd',
  'txtj',
  'flgs',
  'usdn',
  'spid',
  'olel',
  // `ttil` is the tile transform of a pattern/texture fill: the same
  // 6×f64 affine as `ftil` (identity on the corpus, so tiles paint
  // untransformed until a file says otherwise).
  'ttil',
]);

/**
 * Chunks a layer owns and the model reads: `loda` carries the layer name,
 * `flgs` its visibility/lock flags. Everything else under a layer that is not a
 * drawable is still listed as not understood.
 */
// `spnd` / `usdn` inside a layer's `lnkg` descriptor are layer-scope
// bookkeeping (the same records objects carry for text style / order);
// nothing paintable hides in them, so they are read as furniture here.
const LAYER_CONSUMED = new Set(['flgs', 'loda', 'txsm', 'mcfg', 'spid', 'bbox', 'obbx', 'spnd', 'usdn']);

/**
 * Page furniture, read or deliberately not: `flgs` are the page flags, `spid`
 * the spread's sprite id, `bbox`/`obbx` the paper box — which every X7 file
 * stores as a degenerate 4-unit square and whose real size the model takes from
 * `mcfg` / `metadata.xml` instead. Listing them as "not understood" on every
 * page would bury the chunks that are a real gap.
 */
const PAGE_CONSUMED = new Set(['flgs', 'spid', 'bbox', 'obbx']);

/**
 * @typedef {object} StyleResolution
 * @property {number} resolved references that produced a colour / a width
 * @property {number} empty references that landed on an explicit "none"
 * @property {number} unresolved references with no record behind them
 * @property {number} unsupported records that exist but carry an appearance
 *   this library does not decode yet (pattern / bitmap fills): a real loss,
 *   reported separately so it is not mistaken for "no fill"
 * @property {Set<number>} missing the ids that went missing (first 8 kept)
 */

/** @typedef {{resolved: number, empty: number, unresolved: number, unsupported: number, missing: number[]}} StyleSummary */
/** @typedef {{unavailable: number, invalid: number, empty: number, skipped: number, truncated: number}} TextSourceIssueCounts */

/** @returns {StyleResolution} */
function newStyleResolution() {
  return { resolved: 0, empty: 0, unresolved: 0, unsupported: 0, missing: new Set() };
}

/**
 * @param {StyleResolution} resolution
 * @param {number} id
 * @param {'resolved'|'empty'|'unresolved'|'unsupported'} outcome
 */
function noteStyle(resolution, id, outcome) {
  resolution[outcome] += 1;
  if (outcome === 'unresolved' && resolution.missing.size < 8) resolution.missing.add(id);
}

/**
 * @param {StyleResolution} resolution
 * @returns {StyleSummary}
 */
function summarizeStyles(resolution) {
  return {
    resolved: resolution.resolved,
    empty: resolution.empty,
    unresolved: resolution.unresolved,
    unsupported: resolution.unsupported,
    missing: [...resolution.missing],
  };
}

/** A drawable object (shape, text, group …). */
export class CdrObject {
  constructor(init) {
    /** @type {number} */
    this.id = init.id;
    /** @type {'shape'|'curve'|'text'|'group'|'bitmap'|'guide'|'unknown'} */
    this.kind = init.kind ?? 'unknown';
    /**
     * The object was found somewhere the format does not normally put a
     * drawable (an unreachable list, a stray `obj` on the page). Kept so the
     * viewer can still show it and the diagnostics can count it.
     * @type {boolean}
     */
    this.salvaged = init.salvaged ?? false;
    /** @type {'clpt'|'vect'|null} Source container for a provisionally placed subtree. */
    this.unplacedVectorContainer = null;
    /** @type {number|null} Immediate spnd of the root of a provisional container. */
    this.unplacedVectorId = null;
    /** @type {{status:'resolved', resourceId:number, sourceObjectId:number}|{status:'unresolved', resourceId:number, reason:string}|null} */
    this.containerFillLink = null;
    /** @type {string|null} */
    this.name = init.name ?? null;
    /** @type {{x: number, y: number, width: number, height: number}|null} millimetres */
    this.bbox = init.bbox ?? null;
    /** @type {object|null} tight + loose boxes in mm */
    this.obbx = init.obbx ?? null;
    /** @type {{matrix: object|null, rotationDeg: number|null, scaleX: number|null, scaleY: number|null, txMm: number|null, tyMm: number|null}|null} */
    this.transform = init.transform ?? null;
    /** @type {object|null} decoded `loda` summary (geometry) */
    this.geometry = init.geometry ?? null;
    /** @type {import('../payload/common.js').CmykColor|{space:'rgb',r:number,g:number,b:number}|null} */
    this.fill = init.fill ?? null;
    /**
     * Fountain (gradient) fill, when the object has one. `stops` is only set
     * when the document carries more than the two ends (a colour bar's tile is
     * blue → white → blue); `from`/`to` stay the flat fallback.
     * @type {{angle: number, from: object|null, to: object|null,
     *   stops?: {offset: number, color: object|null}[]}|null}
     */
    this.fillGradient = init.fillGradient ?? null;
    /**
     * `ftil`: the 2 × 3 matrix that places a pattern fill's tile inside the
     * object. Identity in every corpus file (no pattern fills in the corpus),
     * recorded so the chunk is decoded rather than merely noted.
     *
     * @type {{xx: number, xy: number, tx: number, yx: number, yy: number, ty: number, identity: boolean}|null}
     */
    this.fillTile = init.fillTile ?? null;
    /** @type {{color: object|null, widthPt: number|null, widthMm: number|null, caps?: number|null, join?: number|null, miterLimit?: number|null, behindFill?: boolean|null}|null} */
    this.stroke = init.stroke ?? null;
    /** @type {number|null} fill opacity 0..1 from the `0x1f40` `loda` argument */
    this.opacity = init.opacity ?? null;
    /** @type {{kind:'gradient'|'other', fillType:number, source:'inline-json', rendered:false, raw:object}|null} */
    this.transparency = init.transparency ?? null;
    /** @type {{content: string, fontFamily: string|null, fontSizePt: number|null, bold: boolean, italic: boolean, spnd: number|null, txtjField: number|null, sourceFrame?: import('../payload/modern-story.js').SourceTextFrame|null, sourceParagraphAlignment?: 'left'|'center'|'right'|'justify'|'force-justify'|null, inferredSpndStyle?: boolean, documentSizeFallback?: boolean}|null} */
    this.text = init.text ?? null;
    /** @type {{text: NonNullable<CdrObject['text']>, baseSize: number|null, runs: {text: string, fontSizePt: number}[]}|null} */
    this._textSizeRuns = null;
    /** @type {{text: NonNullable<CdrObject['text']>, baseSize: number|null, baseBold: boolean, baseItalic: boolean, runs: {text: string, fontSizePt: number, bold: boolean, italic: boolean}[]}|null} */
    this._textStyleRuns = null;
    /** @type {{text: NonNullable<CdrObject['text']>, baseFamily: string|null, runs: {text: string, fontFamily: string}[]}|null} */
    this._textFamilyRuns = null;
    /** @type {{text: NonNullable<CdrObject['text']>, fillSnapshot: string, runs: {text: string, color: import('../payload/modern-story.js').TextRunColor}[]}|null} */
    this._textColorRuns = null;
    /** @type {{text: NonNullable<CdrObject['text']>, strokeSnapshot: string, runs: {text: string, stroke: import('../payload/modern-story.js').TextRunStroke}[]}|null} */
    this._textStrokeRuns = null;
    /** @type {{text: NonNullable<CdrObject['text']>, runs: {text: string, underline: boolean}[]}|null} */
    this._textUnderlineRuns = null;
    /** @type {{text: NonNullable<CdrObject['text']>, content: string, alignment: 'center'|'right'}|null} */
    this._textArtisticAlignment = null;
    /** @type {{text: NonNullable<CdrObject['text']>, content: string, spacingMm: number}|null} */
    this._textArtisticLineSpacing = null;
    /** Object-scoped txsm records not fully examined; offsets are RIFF chunk offsets. Empty text is not necessarily an error.
     * @type {{chunkOffset: number, reason: 'unavailable'|'invalid'|'empty'|'skipped'|'truncated'}[]} */
    this.textSourceIssues = init.textSourceIssues ?? [];
    /** @type {CdrObject[]} */
    this.children = init.children ?? [];
    /** @type {number|null} raw `flgs` */
    this.flags = init.flags ?? null;
    /** @type {number|null} raw `usdn` */
    this.usdn = init.usdn ?? null;
    /** @type {string|null} `spid` guid */
    this.spriteId = init.spriteId ?? null;
    /** @type {object|null} full `loda` decode (raw JSON, strings, offsets) */
    this.loda = init.loda ?? null;
    /** @type {import('../bitmap/bitmaps.js').CdrBitmap|null} attached raster */
    this.bitmap = init.bitmap ?? null;
    /**
     * Pattern fill resolved from a `fild` type 7/9/11 record: the tile
     * geometry in millimetres plus the tile itself — packed 1-bit rows and
     * the two inks for a two-colour pattern, a decoded raster for a bitmap
     * pattern.
     * @type {{kind: string, widthMm: number, heightMm: number, rowOffsetPct: number,
     *   color1: object|null, color2: object|null,
     *   tile: {width: number, height: number, bits: Uint8Array}|null,
     *   bitmap: import('../bitmap/bitmaps.js').CdrBitmap|null}|null}
     */
    this.fillPattern = init.fillPattern ?? null;
    /**
     * @type {{storage: string, native: string|null, presented: boolean}|null}
     *   OLE embedding behind this object (`olel` → `ole2` compound file)
     */
    this.ole = init.ole ?? null;
    /** @type {{loda?: object, trfd?: object, bbox?: object}} payload locators */
    this.refs = init.refs ?? {};
    /**
     * Document style ids this object resolved its appearance from
     * (`fild` / `outl` records — the X7/X8 layout stores no inline colours).
     * @type {{fillId?: number, outlineId?: number, styleId?: number, styleFillId?: number, styleOutlineId?: number}|null}
     */
    this.styleRefs = init.styleRefs ?? null;
    /** @type {object[]} untyped leaf metadata */
    this.unknown = init.unknown ?? [];
    /** @type {string|null} */
    this.source = init.source ?? null;
  }

  /** Deep child count (all descendants). */
  get descendantCount() {
    return this.children.reduce((sum, child) => sum + 1 + child.descendantCount, 0);
  }

  /** Depth-first iteration over this object and its descendants. */
  *walk() {
    yield this;
    for (const child of this.children) yield* child.walk();
  }

  /**
   * Local outline points (page units, before the object transform).
   *
   * Used to recompute the axis-aligned bounding box after a transform edit —
   * Corel stores the object's `bbox` as the AABB of the transformed geometry.
   *
   * @returns {{x: number, y: number}[]}
   */
  localOutline() {
    const geometry = this.geometry;
    // The vertices of the section that was **accepted**, not necessarily the
    // first one the payload offered: an X7 object can name several candidate
    // sections, and measuring the rejected one is how a good contour used to be
    // thrown away.
    if (geometry?.type === 'path' && geometry.localPoints) return geometry.localPoints;
    if (geometry?.type === 'path' && this.loda?.geometry?.points) {
      return this.loda.geometry.points.map((p) => ({ x: p.x, y: p.y }));
    }
    if (geometry?.type === 'rectangle' && geometry.raw) {
      const { v0, v1 } = geometry.raw;
      return [
        { x: 0, y: 0 },
        { x: v0, y: 0 },
        { x: v0, y: v1 },
        { x: 0, y: v1 },
      ];
    }
    // Synthesized shapes have local millimetre dimensions rather than a raw
    // size section. Preserve an outline for bbox updates after transforms.
    if (geometry?.type === 'rectangle' && [geometry.localX, geometry.localY, geometry.localWidth, geometry.localHeight].every(Number.isFinite)) {
      const x = geometry.localX * UNITS_PER_MM;
      const y = geometry.localY * UNITS_PER_MM;
      const w = geometry.localWidth * UNITS_PER_MM;
      const h = geometry.localHeight * UNITS_PER_MM;
      return [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];
    }
    if (geometry?.type === 'ellipse' && !geometry.raw && [geometry.localX, geometry.localY, geometry.localRx, geometry.localRy].every(Number.isFinite)) {
      const cx = (geometry.localX + geometry.localRx) * UNITS_PER_MM;
      const cy = (geometry.localY + geometry.localRy) * UNITS_PER_MM;
      const rx = geometry.localRx * UNITS_PER_MM;
      const ry = geometry.localRy * UNITS_PER_MM;
      return Array.from({ length: 72 }, (_, i) => {
        const angle = i * Math.PI * 2 / 72;
        return { x: cx + rx * Math.cos(angle), y: cy + ry * Math.sin(angle) };
      });
    }
    if (geometry?.type === 'ellipse' && geometry.raw) {
      const a = geometry.raw.a;
      const b = geometry.raw.b;
      const cx = a / 2;
      const cy = b / 2;
      const rx = Math.abs(a) / 2;
      const ry = Math.abs(b) / 2;
      const points = [];
      for (let i = 0; i < 72; i += 1) {
        const angle = (i / 72) * Math.PI * 2;
        points.push({ x: cx + rx * Math.cos(angle), y: cy + ry * Math.sin(angle) });
      }
      return points;
    }
    return [];
  }

  /**
   * Axis-aligned box of the local outline mapped through `matrix` (page units).
   *
   * @param {{xx: number, xy: number, tx: number, yx: number, yy: number, ty: number}} matrix
   * @returns {{x1: number, y1: number, x2: number, y2: number}|null}
   */
  aabbWithMatrix(matrix) {
    if (this.geometry?.type === 'path' && this.geometry.commands?.length) {
      return curveExtents(this.geometry.commands, matrix);
    }
    const points = this.localOutline();
    if (!points.length) return null;
    let x1 = Infinity;
    let y1 = Infinity;
    let x2 = -Infinity;
    let y2 = -Infinity;
    for (const point of points) {
      const x = matrix.xx * point.x + matrix.xy * point.y + matrix.tx;
      const y = matrix.yx * point.x + matrix.yy * point.y + matrix.ty;
      if (x < x1) x1 = x;
      if (y < y1) y1 = y;
      if (x > x2) x2 = x;
      if (y > y2) y2 = y;
    }
    return { x1, y1, x2, y2 };
  }

  /** Serializable summary. */
  toJSON() {
    return {
      id: this.id,
      ...(this.unplacedVectorContainer ? { unplacedVectorContainer: this.unplacedVectorContainer } : {}),
      ...(this.unplacedVectorId !== null ? { unplacedVectorId: this.unplacedVectorId } : {}),
      ...(this.containerFillLink ? { containerFillLink: this.containerFillLink } : {}),
      kind: this.kind,
      name: this.name,
      bbox: this.bbox,
      transform: this.transform,
      geometry: summarizeGeometry(this.geometry),
      fill: this.fill,
      opacity: this.opacity,
      transparency: this.transparency,
      fillGradient: this.fillGradient,
      fillPattern: this.fillPattern
        ? {
            kind: this.fillPattern.kind,
            widthMm: this.fillPattern.widthMm,
            heightMm: this.fillPattern.heightMm,
            tile: this.fillPattern.tile
              ? { width: this.fillPattern.tile.width, height: this.fillPattern.tile.height }
              : this.fillPattern.bitmap
                ? { width: this.fillPattern.bitmap.width, height: this.fillPattern.bitmap.height }
                : null,
          }
        : null,
      bitmap: this.bitmap
        ? { index: this.bitmap.index, width: this.bitmap.width, height: this.bitmap.height }
        : null,
      stroke: this.stroke,
      text: this.text,
      ...(this.textSourceIssues.length ? { textSourceIssues: this.textSourceIssues } : {}),
      flags: this.flags,
      usdn: this.usdn,
      spriteId: this.spriteId,
      ...(this.styleRefs ? { styleRefs: this.styleRefs } : {}),
      ...(this.unknown.length ? { unknown: this.unknown } : {}),
      ...(this.children.length ? { children: this.children.map((c) => c.toJSON()) } : {}),
    };
  }
}

/** A layer inside a page. */
export class CdrLayer {
  constructor(init) {
    /** @type {number} */
    this.id = init.id;
    /** @type {string|null} */
    this.name = init.name ?? null;
    /** @type {number|null} */
    this.flags = init.flags ?? null;
    /** @type {string|null} `spid` guid */
    this.spriteId = init.spriteId ?? null;
    /** @type {{x: number, y: number, width: number, height: number}|null} layer box (legacy `lnkg/bbox`) */
    this.bbox = init.bbox ?? null;
    /** @type {CdrObject[]} */
    this.objects = init.objects ?? [];
    /** @type {object[]} */
    this.unknown = init.unknown ?? [];
  }

  get objectCount() {
    return this.objects.reduce((sum, o) => sum + 1 + o.descendantCount, 0);
  }

  toJSON() {
    return {
      id: this.id,
      name: this.name,
      flags: this.flags,
      spriteId: this.spriteId,
      bbox: this.bbox,
      objectCount: this.objectCount,
      objects: this.objects.map((o) => o.toJSON()),
    };
  }
}

/** A page (or the master page). */
export class CdrPage {
  constructor(init) {
    /** @type {number} 1-based index */
    this.index = init.index;
    /** @type {'page'|'master'} */
    this.spread = init.spread ?? 'page';
    /** @type {string|null} */
    this.name = init.name ?? null;
    /** @type {{width: number, height: number}|null} millimetres */
    this.size = init.size ?? null;
    /** @type {CdrLayer[]} */
    this.layers = init.layers ?? [];
    /** @type {object[]} */
    this.unknown = init.unknown ?? [];
    /** @type {string|null} which `content/data/*.dat` stream backs this page */
    this.stream = init.stream ?? null;
  }

  /** Layer names. */
  get layerNames() {
    return this.layers.map((l) => l.name);
  }

  /** Drawable count on this page (groups count their children). */
  get objectCount() {
    return this.layers.reduce((sum, layer) => sum + layer.objectCount, 0);
  }

  /** All objects on the page, flattened. */
  objects() {
    return this.layers.flatMap((layer) => layer.objects);
  }

  toJSON() {
    return {
      index: this.index,
      spread: this.spread,
      name: this.name,
      size: this.size,
      stream: this.stream,
      layers: this.layers.map((l) => l.toJSON()),
    };
  }
}

/** Open options. */
const DEFAULT_OPEN_OPTIONS = {
  strictMimetype: true,
  enrich: true,
};

// Private provenance of objects and their original retained references. Public
// object models are mutable, so a matching descriptor alone cannot establish
// that a caller supplied an object from this document or its own reference.
/** @type {WeakMap<CdrDocument, WeakMap<CdrObject, {refs: Record<string, object|null>, children: CdrObject[]}>>} */
const EDIT_PROVENANCE = new WeakMap();

/** A CorelDRAW document. */
export class CdrDocument {
  /**
   * @param {CdrArchive} archive
   * @param {{strictMimetype?: boolean, enrich?: boolean, maxBitmapPixels?: number}} [options]
   */
  constructor(archive, options = {}) {
    EDIT_PROVENANCE.set(this, new WeakMap());
    if (options.maxBitmapPixels !== undefined && (!Number.isSafeInteger(options.maxBitmapPixels) || options.maxBitmapPixels < 0)) {
      throw new RangeError('maxBitmapPixels must be a non-negative safe integer');
    }
    /** @type {CdrArchive} */
    this.archive = archive;
    /** @type {Record<string, any>} */
    this.metadata = archive.metadata;
    /** @type {object|null} */
    this.version = archive.version();
    /** @type {CdrPage[]} */
    this.pages = [];
    /** @type {CdrPage|null} master page (desktop / master-layer objects) */
    this.masterPage = null;
    /**
     * @type {{fonts: object[], fillStyles: object[], outlineStyles: object[], bitmaps: object|null,
     *   fillStylesById: Map<number, object>, outlineStylesById: Map<number, object>,
     *   styleIds: Set<number>, objectStylesById: Map<number, {name: string|null, fillId: number|null, outlineId: number|null}>,
     *   oleEmbeddings: Map<number, {storage: string, native: string|null, bitmap: import('../bitmap/bitmaps.js').CdrBitmap|null}>,
     *   patternBitmaps: Map<number, {id: number, width: number, height: number, bits: Uint8Array}>,
     *   vectorPatterns: Map<number, Uint8Array>}}
     */
    this.resources = {
      fonts: [],
      fillStyles: [],
      outlineStyles: [],
      bitmaps: null,
      fillStylesById: new Map(),
      outlineStylesById: new Map(),
      /** ids named by any record inside the `LIST stlt` object-style table */
      styleIds: new Set(),
      /** object styles decoded from the `LIST stlt` table, by style id */
      objectStylesById: new Map(),
      /**
       * OLE embeddings from `ole2` compound files, by embedding number:
       * the storage name, the native format magic and the presentation
       * raster Corel itself draws (when one could be carved out)
       * @type {Map<number, {storage: string, native: string|null, bitmap: import('../bitmap/bitmaps.js').CdrBitmap|null}>}
       */
      oleEmbeddings: new Map(),
      /**
       * 1-bit tiles of two-colour pattern fills (`bmpf` chunks), by pattern id
       * @type {Map<number, {id: number, width: number, height: number, bits: Uint8Array}>}
       */
      patternBitmaps: new Map(),
      /**
       * Vector pattern payloads (`vpat` chunks: an embedded CMX document per
       * fill id). Collected and exposed, not yet painted.
       * @type {Map<number, Uint8Array>}
       */
      vectorPatterns: new Map(),
    };
    /** @type {object|null} */
    this.rootRiff = null;
    /** @type {string[]} */
    this.warnings = [];
    /** @type {(((color: {c: number, m: number, y: number, k: number}) => {r: number, g: number, b: number})|null|undefined)} cached embedded-ICC CMYK transform */
    this._cmykTransform = undefined;
    /**
     * Whether `usdn` can be trusted as the painting order.
     *
     * Corpus documents (X8+) number objects consistently and the larger number
     * is drawn on top. X7-era files do not: `tests3.cdr` stores 304 / 314 for a
     * green and a yellow rectangle that Corel paints green-over-yellow, which is
     * the order they appear in the list. Those documents are painted by
     * reversing the stored (top-first) order instead.
     * @type {boolean}
     */
    this.paintByUsdn = archive.layout !== 'legacy-x7';
    /** @type {number} */
    this._nextId = 1;
    /** offsets → indirection entries, filled during enrichment */
    this._indirections = new Map();
    /**
     * RIFF offsets of every `obj`/`grp` that has been lowered into an object.
     * Shared across pages, so the salvage pass can tell a stray drawable from
     * one a page already claimed.
     * @type {Set<number>}
     */
    this._lowered = new Set();
    /** RIFF text source offsets examined or explicitly skipped while lowering objects. @type {Set<number>} */
    this._objectTextSourceOffsets = new Set();
    /** Model page classification by RIFF page offset; not proof of original ownership. @type {Map<number, 'page'|'master'>} */
    this._riffPageScopes = new Map();
    /**
     * How the document's appearance **style references** resolved. X7 objects
     * carry no colour of their own: each one names a `fild` / `outl` record and
     * only the style table says what it looks like. A reference that misses is
     * an object we can draw but cannot paint, which is exactly the kind of loss
     * `diagnostics()` exists to make visible.
     * @type {{fill: StyleResolution, outline: StyleResolution, style: StyleResolution}}
     */
    this._styles = {
      fill: newStyleResolution(),
      outline: newStyleResolution(),
      style: newStyleResolution(),
    };
    /** @type {import('../bitmap/bitmaps.js').CdrBitmap[]|null} lazily parsed rasters */
    this._bitmaps = null;
    /** @type {{families: string[], embeddings: {entry: string, size: number, format: string|null, family: string|null}[]}|null} */
    this._embeddedFonts = null;
    this._options = { ...DEFAULT_OPEN_OPTIONS, ...options };

    if (archive.zip) {
      const encryptionFlags = archive.zip.encryptionFlagSummary();
      if (encryptionFlags.entries) {
        this.warnings.push(`ZIP contains ${encryptionFlags.entries} encryption-flagged entry/entries; decoding is unsupported and modified writes are refused`);
      }
      const headerIssues = archive.zip.headerIssueSummary();
      if (headerIssues.entries) {
        this.warnings.push(`ZIP contains ${headerIssues.entries} entries with conflicting headers or sizes; their payloads and modified writes are unavailable`);
      }
      const duplicateNames = archive.zip.duplicateNameSummary();
      if (duplicateNames.groups) {
        this.warnings.push(`ZIP contains ${duplicateNames.groups} duplicate entry name(s); this reader selects the last, and object edits and modified writes are refused`);
      }
      try {
        if (!archive._originalZipRoundTripExact()) {
          this.warnings.push('ZIP container cannot be rewritten byte-exactly before edits; modified writes will be refused');
        }
      } catch {
        this.warnings.push('ZIP container rewrite safety could not be verified');
      }
    }
    if (this._options.enrich !== false) {
      this._enrich();
    }
  }

  /**
   * Open a `.cdr` file from bytes.
   *
   * @param {Uint8Array|ArrayBuffer} input
   * @param {{strictMimetype?: boolean, verifyZipCrc?: boolean, enrich?: boolean, maxZipEntryBytes?: number, maxZipTotalBytes?: number, maxZipEntries?: number, maxCpngFrameBytes?: number, maxCpngTotalBytes?: number, maxBitmapPixels?: number}} [options]
   * @returns {CdrDocument}
   */
  static open(input, options = {}) {
    const archive = CdrArchive.open(input, options);
    return new CdrDocument(archive, options);
  }

  /** Page size in mm (metadata first, then the first page). */
  pageSizeMm() {
    const fromMetadata = pageSizeMm(this.metadata);
    if (fromMetadata) return fromMetadata;
    if (this.pages[0]?.size) return this.pages[0].size;
    return { width: 210, height: 297 };
  }

  /**
   * Union box (mm, page coordinates) of everything drawable on one page —
   * or on all pages when `pageIndex` is omitted — or `null` when nothing
   * drawable has a box. Guides are furniture, not content, and groups add
   * nothing beyond their children.
   *
   * Modern files can keep the whole drawing **off the page**: Corel itself
   * renders `fruit_poster.cdr` (2026) as a blank A4 sheet with the poster
   * on the pasteboard to the left, and its `previews/page1.png` is white
   * while `previews/thumbnail.png` shows the poster. The box is how a
   * viewer can still show that content instead of an empty sheet.
   *
   * @param {number} [pageIndex] 1-based page index
   * @param {{includeUnplacedVectors?: boolean}} [options]
   * @returns {{x: number, y: number, width: number, height: number}|null}
   */
  contentBox(pageIndex = null, options = {}) {
    /** @type {{x: number, y: number, width: number, height: number}|null} */
    let box = null;
    /** @param {CdrObject} object */
    const visit = (object) => {
      if (options.includeUnplacedVectors === false && object.unplacedVectorContainer) return;
      if (object.kind !== 'group' && object.kind !== 'guide' && object.bbox) {
        if (object.geometry || object.bitmap || object.text) {
          if (!box) {
            box = { ...object.bbox };
          } else {
            const x1 = Math.max(box.x + box.width, object.bbox.x + object.bbox.width);
            const y1 = Math.max(box.y + box.height, object.bbox.y + object.bbox.height);
            box.x = Math.min(box.x, object.bbox.x);
            box.y = Math.min(box.y, object.bbox.y);
            box.width = x1 - box.x;
            box.height = y1 - box.y;
          }
        }
      }
      for (const child of object.children ?? []) visit(child);
    };
    for (const page of this.pages) {
      if (pageIndex !== null && page.index !== pageIndex) continue;
      for (const layer of page.layers) {
        for (const object of layer.objects) visit(object);
      }
    }
    return box;
  }

  /**
   * Which frame shows this page truthfully: `'page'` normally, `'content'`
   * when the page carries drawable objects but **none of them touches the
   * sheet** — the drawing lives entirely on the pasteboard, and framing the
   * page would show a blank sheet for a file that is full of content.
   *
   * @param {number} pageIndex 1-based page index
   * @param {{includeUnplacedVectors?: boolean}} [options]
   * @returns {'page'|'content'}
   */
  pageFrame(pageIndex, options = {}) {
    const page = this.pages.find((candidate) => candidate.index === pageIndex);
    if (!page?.size) return 'page';
    const box = this.contentBox(pageIndex, options);
    if (!box) return 'page';
    const intersects =
      box.x < page.size.width / 2 &&
      box.x + box.width > -page.size.width / 2 &&
      box.y < page.size.height / 2 &&
      box.y + box.height > -page.size.height / 2;
    return intersects ? 'page' : 'content';
  }

  /** Total object count on content pages. */
  get objectCount() {
    return this.pages.reduce(
      (sum, page) => sum + page.layers.reduce((s, layer) => s + layer.objectCount, 0),
      0,
    );
  }

  /**
   * Embedded rasters from `content/data/Bitmaps.dat` (parsed lazily).
   *
   * @returns {import('../bitmap/bitmaps.js').CdrBitmap[]}
   */
  bitmaps() {
    if (this._bitmaps) return this._bitmaps;
    let bytes = this.archive.streamByBasename('Bitmaps.dat');
    if (!bytes) {
      // The X5 writer keeps the bitmap table in a spare compressed
      // container frame (`LIST bmpt`) instead of a named stream.
      for (const frame of this.rootRiff?.extraFrames ?? []) {
        bytes = findBitmapsStream(frame);
        if (bytes) break;
      }
    }
    if (!bytes) {
      this._bitmaps = [];
      return this._bitmaps;
    }
    const parsed = parseBitmaps(bytes, { maxPixels: this._options.maxBitmapPixels });
    if (parsed.warnings.length) this.warnings.push(...parsed.warnings);
    this._bitmaps = parsed.bitmaps;
    return this._bitmaps;
  }

  /**
   * Fonts the document embeds for editing (modern layout).
   *
   * `font/fontTable.dat` names the families the document uses;
   * `embed/embeddingN` carries the font payloads themselves. Each
   * payload is a complete sfnt under a one-byte XOR, so an embedding
   * reports its own format and family from its `name` table — the two
   * lists stay separate because the writer does not index them alike,
   * but nothing embedded is silently dropped from the model.
   *
   * @returns {{families: string[], embeddings: {entry: string, size: number, format: string|null, family: string|null}[]}}
   */
  embeddedFonts() {
    if (this._embeddedFonts) return this._embeddedFonts;
    /** @type {string[]} */
    let families = [];
    if (this.archive.has('font/fontTable.dat')) {
      try {
        const table = this.archive.read('font/fontTable.dat');
        if (table) families = embeddedFontNames(table);
      } catch (error) {
        if (error instanceof ResourceLimitError) throw error;
        this._warnOnce(`embedded font table could not be read: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const embeddings = (this.archive.entries ?? [])
      .filter((entry) => /^embed\/embedding\d+$/i.test(entry.name ?? ''))
      .map((entry) => {
        /** @type {{entry: string, size: number, format: string|null, family: string|null}} */
        const info = { entry: entry.name, size: entry.uncompressedSize ?? 0, format: null, family: null };
        try {
          const decoded = decodeEmbeddedFont(this.archive.read(entry.name));
          if (decoded) {
            info.format = decoded.format;
            info.family = decoded.family;
            if (!decoded.family) this._warnOnce(`embedded font '${entry.name}' has no recognised family; SVG embedding may be unavailable`);
          } else {
            this._warnOnce(`embedded font '${entry.name}' could not be decoded`);
          }
        } catch (error) {
          if (error instanceof ResourceLimitError) throw error;
          this._warnOnce(`embedded font '${entry.name}' could not be read: ${error instanceof Error ? error.message : String(error)}`);
        }
        return info;
      });
    this._embeddedFonts = { families, embeddings };
    return this._embeddedFonts;
  }

  /** Record a recoverable parsing warning once, even across repeated reads. @private */
  _warnOnce(message) {
    if (!this.warnings.includes(message)) this.warnings.push(message);
  }

  /**
   * Decoded bytes of one embedded font, for consumers that can load
   * fonts (the viewer registers them with the browser so document text
   * renders in its real face).
   *
   * @param {string} entry archive path (`embed/embeddingN`)
   * @returns {Uint8Array|null}
   */
  embeddedFontBytes(entry) {
    try {
      const payload = this.archive.read(entry);
      const font = payload ? extractEmbeddedFontData(payload) : null;
      if (!font) this._warnOnce(`embedded font '${entry}' could not be decoded`);
      return font;
    } catch (error) {
      if (error instanceof ResourceLimitError) throw error;
      this._warnOnce(`embedded font '${entry}' could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** Depth-first search over every object on every page. */
  *objects() {
    for (const page of this.pages) {
      for (const layer of page.layers) {
        for (const object of layer.objects) yield* object.walk();
      }
    }
  }

  /**
   * First object matching a predicate.
   * @param {(object: CdrObject) => boolean} predicate
   * @returns {CdrObject|undefined}
   */
  findObject(predicate) {
    for (const object of this.objects()) if (predicate(object)) return object;
    return undefined;
  }

  /** Human summary. */
  summary() {
    return {
      mimetype: this.archive.mimetype,
      layout: this.archive.layout,
      riffForm: this.rootRiff?.formType ?? null,
      coreVersion: this.version?.coreVersion ?? null,
      product: this.version?.product ?? null,
      pages: this.pages.length,
      layers: this.pages.reduce((sum, p) => sum + p.layers.length, 0),
      objects: this.objectCount,
      pageSizeMm: this.pageSizeMm(),
      fonts: this.resources.fonts.map((f) => f.family).filter(Boolean),
      warnings: this.warnings,
    };
  }

  /**
   * Compare provisional page-level size arguments to current model sizes.
   * Records remain unknown and never alter page sizes or rendering. A raw-RIFF
   * page may deliberately use a frame around artwork instead of a paper size.
   * @private
   */
  _pageSizeCandidates() {
    /** @type {{page: number, modelMm: {width: number, height: number}, candidateMm: {width: number, height: number}, stream: string|null, offset: number, rawRiff: boolean}[]} */
    const conflicts = [];
    const result = { inspected: 0, candidates: 0, unresolved: 0, conflicts };
    if (!this.rootRiff || (this.version?.coreVersion ?? 0) < 600) return result;
    for (const page of this.pages) {
      for (const entry of /** @type {any[]} */ (page.unknown)) {
        // Only the observed page descriptor; do not assume other nested loda
        // records have page-level semantics.
        if (entry?.name !== 'loda' || entry.path !== 'lgob/loda') continue;
        result.inspected++;
        let bytes;
        try {
          bytes = entry.stream ? this.archive.streamByPath(entry.stream) : this.rootRiff.bytes;
        } catch (error) {
          if (error instanceof ResourceLimitError) throw error;
          result.unresolved++;
          continue;
        }
        if (!bytes || !Number.isSafeInteger(entry.offset) || !Number.isSafeInteger(entry.size) ||
            entry.offset < 0 || entry.size < 0 || entry.offset > bytes.length || entry.size > bytes.length - entry.offset) {
          result.unresolved++;
          continue;
        }
        const parsed = inspectPageLoda(bytes.subarray(entry.offset, entry.offset + entry.size));
        if (parsed.status === 'unresolved') { result.unresolved++; continue; }
        if (parsed.status !== 'candidate') continue;
        result.candidates++;
        const modelMm = page.size ?? this.pageSizeMm();
        if (Math.abs(modelMm.width - parsed.widthMm) <= 0.01 && Math.abs(modelMm.height - parsed.heightMm) <= 0.01) continue;
        conflicts.push({ page: page.index, modelMm: { ...modelMm },
          candidateMm: { width: parsed.widthMm, height: parsed.heightMm },
          stream: entry.stream ?? null, offset: entry.offset, rawRiff: this.archive.layout === 'raw-riff' });
      }
    }
    return result;
  }

  /**
   * Inventory txsm leaves which no lowered object's own-scope walk examined.
   * Page scopes reflect the model's existing classification, not proven ownership.
   * Unknown layouts may have a RIFF tree without an object/page lowering pass.
   * @private
   * @returns {{available: boolean, riffWarnings: number, page: number, master: number, outside: number, unknown: number,
   *   examples: {chunkOffset: number, pageOffset: number|null, parentForm: string|null, scope: 'page'|'master'|'outside'|'unknown'}[], truncated: boolean}}
   */
  _unassignedTextSources() {
    /** @type {{available: boolean, riffWarnings: number, page: number, master: number, outside: number, unknown: number,
     *   examples: {chunkOffset: number, pageOffset: number|null, parentForm: string|null, scope: 'page'|'master'|'outside'|'unknown'}[], truncated: boolean}} */
    const result = { available: Boolean(this.rootRiff?.root), riffWarnings: this.rootRiff?.warnings.length ?? 0,
      page: 0, master: 0, outside: 0, unknown: 0, examples: [], truncated: false };
    if (!this.rootRiff?.root) return result;
    for (const chunk of this.rootRiff.root.walk()) {
      if (chunk.isList || chunk.name !== 'txsm' || this._objectTextSourceOffsets.has(chunk.offset)) continue;
      let parentPage = chunk.parent;
      while (parentPage && !(parentPage.isList && parentPage.form === 'page')) parentPage = parentPage.parent;
      const scope = parentPage ? (this._riffPageScopes.get(parentPage.offset) ?? 'unknown') : 'outside';
      result[scope] += 1;
      if (result.examples.length < 20) {
        result.examples.push({ chunkOffset: chunk.offset, pageOffset: parentPage?.offset ?? null,
          parentForm: chunk.parent?.form ?? null, scope });
      } else result.truncated = true;
    }
    return result;
  }

  /**
   * What the parser found and what it could not name.
   *
   * A viewer shows a page; when a page looks empty, the useful question is
   * *what is in the file that we did not decode*. This walks the whole
   * document graph and reports object counts by kind and `loda` type code, the
   * objects that ended up without a shape, the ones salvaged from an unexpected
   * place in the tree, and a histogram of the chunk names we never consumed —
   * which is the shopping list for the next decoder.
   *
   * Guides (`kind: 'guide'`, chunk type 22) and the master page are reported
   * separately. A master page can contain both drawing furniture and drawable
   * content; whether that content belongs on a particular page is not inferred.
   *
   * @returns {{pages: number, layers: number, objects: number, drawable: number,
   *   groups: number, unsupported: number, salvaged: number, unplacedVectorObjects: number, types: Record<string, number>,
   *   containerFills: {resolved: number, unresolved: number, nested: number, rendered: false},
   *   kinds: Record<string, number>, guides: number, outsidePage: number,
   *   contentBox: {x: number, y: number, width: number, height: number}|null,
   *   master: {objects: number, drawable: number, unsupported: number, guides: number, chunks: number,
   *     unknownChunks: {name: string, path: string, count: number, size: number}[],
   *     textFallbacks: {spndStyle: number, documentSize: number, missingSize: number},
   *     textLayout: {paragraphFrames: number, paragraphFrameSizeDecoded: number, paragraphFrameSizeUnresolved: number, paragraphFrameStyleJsonParsed: number, paragraphFrameStyleJsonUnresolved: number, uniformStyleObjects: number}, textDecoding: {textObjects: number, sourceIssues: TextSourceIssueCounts},
   *     textSpotColors: {objects: number, segments: number}},
   *   styles: {fill: StyleSummary, outline: StyleSummary, style: StyleSummary},
   *   spotColors: {objects: number, tinted: number, missingAlternate: number},
   *   textSpotColors: {objects: number, segments: number},
   *   transparencyEffects: {gradient: number, other: number},
   *   geometryFallbacks: {shifted: number, stretched: number, synthesized: number},
   *   textFallbacks: {spndStyle: number, documentSize: number, missingSize: number},
   *   textLayout: {paragraphFrames: number, paragraphFrameSizeDecoded: number, paragraphFrameSizeUnresolved: number, paragraphFrameStyleJsonParsed: number, paragraphFrameStyleJsonUnresolved: number, uniformStyleObjects: number},
   *   textDecoding: {textObjects: number, sourceIssues: TextSourceIssueCounts},
   *   textLinks: {checked: false, svgExports: false},
   *   unassignedTextSources: {available: boolean, riffWarnings: number, page: number, master: number, outside: number, unknown: number,
   *     examples: {chunkOffset: number, pageOffset: number|null, parentForm: string|null, scope: 'page'|'master'|'outside'|'unknown'}[], truncated: boolean},
   *   zipDuplicateEntries: {available: boolean, groups: number, extraEntries: number, examples: {name: string, count: number, nameTruncated: boolean}[], truncated: boolean},
   *   zipEncryptionFlags: {available: boolean, entries: number, examples: {name: string, flags: number, localFlags: number, nameTruncated: boolean}[], truncated: boolean},
   *   zipHeaderIssues: {available: boolean, entries: number, localSizeComparisonSkipped: number, examples: {name: string, issues: string[], nameTruncated: boolean}[], truncated: boolean},
   *   pageSizeCandidates: {inspected: number, candidates: number, unresolved: number,
   *     conflicts: {page: number, modelMm: {width: number, height: number},
   *       candidateMm: {width: number, height: number}, stream: string|null, offset: number, rawRiff: boolean}[]},
   *   embeddedFonts: {families: number, embeddings: number},
   *   unknownChunks: {name: string, path: string, count: number, size: number}[],
   *   warnings: string[]}}
   *
   * `styles` counts how every `fillId` / `outlineId` reference resolved:
   * `resolved` (a colour or a width came back), `empty` (the record exists and
   * says "none") and `unresolved` (no record at all, with the ids kept in
   * `missing`). Only the last one is a loss.
   */
  diagnostics() {
    const report = {
      pages: this.pages.length,
      layers: 0,
      objects: 0,
      drawable: 0,
      groups: 0,
      unsupported: 0,
      guides: 0,
      salvaged: 0,
      unplacedVectorObjects: 0,
      containerFills: { resolved: 0, unresolved: 0, nested: 0, rendered: /** @type {const} */ (false) },
      warnings: [...this.warnings],
      types: {},
      kinds: {},
      outsidePage: 0,
      contentBox: null,
      master: { objects: 0, drawable: 0, unsupported: 0, guides: 0, chunks: 0,
        unknownChunks: /** @type {{name: string, path: string, count: number, size: number}[]} */ ([]),
        textFallbacks: { spndStyle: 0, documentSize: 0, missingSize: 0 },
        textLayout: { paragraphFrames: 0, paragraphFrameSizeDecoded: 0, paragraphFrameSizeUnresolved: 0, paragraphFrameStyleJsonParsed: 0, paragraphFrameStyleJsonUnresolved: 0, uniformStyleObjects: 0 },
        textDecoding: { textObjects: 0, sourceIssues: { unavailable: 0, invalid: 0, empty: 0, skipped: 0, truncated: 0 } },
        textSpotColors: { objects: 0, segments: 0 } },
      styles: {
        fill: summarizeStyles(this._styles.fill),
        outline: summarizeStyles(this._styles.outline),
        style: summarizeStyles(this._styles.style),
      },
      unknownChunks: [],
      // Spot identities survive in inline JSON, but rendering uses an
      // approximate process alternate. The SVG renderer approximates tint only
      // for CMYK alternatives; the original channels remain unchanged.
      spotColors: { objects: 0, tinted: 0, missingAlternate: 0 },
      // Lower-bound inventory of decoded full-tint spot text runs, not all spots.
      textSpotColors: { objects: 0, segments: 0 },
      transparencyEffects: { gradient: 0, other: 0 },
      geometryFallbacks: { shifted: 0, stretched: 0, synthesized: 0 },
      textFallbacks: { spndStyle: 0, documentSize: 0, missingSize: 0 },
      textLayout: { paragraphFrames: 0, paragraphFrameSizeDecoded: 0, paragraphFrameSizeUnresolved: 0, paragraphFrameStyleJsonParsed: 0, paragraphFrameStyleJsonUnresolved: 0, uniformStyleObjects: 0 },
      textDecoding: { textObjects: 0, sourceIssues: { unavailable: 0, invalid: 0, empty: 0, skipped: 0, truncated: 0 } },
      // This is a document-wide capability limitation, not detection of links.
      textLinks: { checked: /** @type {const} */ (false), svgExports: /** @type {const} */ (false) },
      unassignedTextSources: this._unassignedTextSources(),
      zipDuplicateEntries: this.archive.zip
        ? { available: true, ...this.archive.zip.duplicateNameSummary() }
        : { available: false, groups: 0, extraEntries: 0, examples: [], truncated: false },
      zipEncryptionFlags: this.archive.zip
        ? { available: true, ...this.archive.zip.encryptionFlagSummary() }
        : { available: false, entries: 0, examples: [], truncated: false },
      zipHeaderIssues: this.archive.zip
        ? { available: true, ...this.archive.zip.headerIssueSummary() }
        : { available: false, entries: 0, localSizeComparisonSkipped: 0, examples: [], truncated: false },
      pageSizeCandidates: this._pageSizeCandidates(),
      embeddedFonts: { families: 0, embeddings: 0 },
    };
    const embedded = this.embeddedFonts();
    report.embeddedFonts = { families: embedded.families.length, embeddings: embedded.embeddings.length };
    // Font decoding is lazy and may have added warnings during this call.
    report.warnings = [...this.warnings];
    /** @type {Map<string, {name: string, path: string, count: number, size: number}>} */
    const chunks = new Map();
    /** @type {Map<string, {name: string, path: string, count: number, size: number}>} */
    const masterChunks = new Map();
    /**
     * @param {any[]} unknown
     * @param {Map<string, {name: string, path: string, count: number, size: number}>} [target]
     */
    const noteChunks = (unknown, target = chunks) => {
      for (const entry of unknown ?? []) {
        if (!entry?.name) continue;
        const key = `${entry.path}|${entry.name}`;
        const seen = target.get(key);
        if (seen) {
          seen.count += 1;
          seen.size += entry.size ?? 0;
        } else {
          target.set(key, {
            name: entry.name,
            path: entry.path ?? entry.name,
            count: 1,
            size: entry.size ?? 0,
          });
        }
      }
    };
    /** @param {CdrObject} object @param {{objects: number, segments: number}} target */
    const noteTextSpots = (object, target) => {
      const runs = object._textColorRuns?.runs;
      const segments = Array.isArray(runs) ? runs.filter(run => run?.color?.spot).length : 0;
      if (segments) { target.objects++; target.segments += segments; }
    };
    /** @param {CdrObject} object */
    const noteContainerFill = object => {
      if (!object.loda?.containerFill) return;
      if (object.containerFillLink?.status === 'resolved') report.containerFills.resolved++;
      else report.containerFills.unresolved++;
      if (object.unplacedVectorContainer) report.containerFills.nested++;
    };
    /** @param {any} object */
    const visit = (object) => {
      noteContainerFill(object);
      report.objects += 1;
      report.kinds[object.kind ?? 'unknown'] = (report.kinds[object.kind ?? 'unknown'] ?? 0) + 1;
      if (object.kind === 'group') report.groups += 1;
      if (object.salvaged) report.salvaged += 1;
      if (object.unplacedVectorContainer) report.unplacedVectorObjects += 1;
      if (object.geometry?.fittedOrigin) report.geometryFallbacks.shifted += 1;
      if (object.geometry?.fittedToBox) report.geometryFallbacks.stretched += 1;
      if (object.geometry?.synthesized) report.geometryFallbacks.synthesized += 1;
      for (const issue of object.textSourceIssues ?? []) {
        if (Object.hasOwn(report.textDecoding.sourceIssues, issue.reason)) report.textDecoding.sourceIssues[issue.reason] += 1;
      }
      if (object.text?.inferredSpndStyle) report.textFallbacks.spndStyle += 1;
      if (object.text?.documentSizeFallback) report.textFallbacks.documentSize += 1;
      if (object.text && !object.text.fontSizePt) report.textFallbacks.missingSize += 1;
      // Type 6 is paragraph text. The SVG exporter does not reflow or align
      // its content within the Corel text frame, even when text is decoded.
      if (object.text) {
        noteTextSpots(object, report.textSpotColors);
        report.textLayout.uniformStyleObjects += 1;
        report.textDecoding.textObjects += 1;
        if (object.loda?.typeCode === 6) {
          report.textLayout.paragraphFrames += 1;
          if (object.loda.paragraphFrame?.status === 'decoded') report.textLayout.paragraphFrameSizeDecoded += 1;
          else report.textLayout.paragraphFrameSizeUnresolved += 1;
          if (object.text.sourceFrame?.style.status === 'parsed') report.textLayout.paragraphFrameStyleJsonParsed += 1;
          else report.textLayout.paragraphFrameStyleJsonUnresolved += 1;
        }
      }
      if (object.transparency?.kind === 'gradient') report.transparencyEffects.gradient += 1;
      else if (object.transparency?.kind === 'other') report.transparencyEffects.other += 1;
      // Inspect the original descriptors, including spot inks whose alternate
      // could not be decoded and therefore never made it into object.fill.
      const inline = object.loda?.inlineJson;
      const fill = inline?.fill;
      const outline = inline?.outline;
      const spotStrings = [];
      if (Number(fill?.type) === 1 || Number(fill?.type) === 2) {
        spotStrings.push(fill?.primaryColor);
        if (Number(fill?.type) === 2) spotStrings.push(fill?.secondaryColor);
      }
      if (outline && Number(outline.width) !== 0) spotStrings.push(outline.color);
      const spots = spotStrings.filter((value) => typeof value === 'string' && /^SPOT,/i.test(value));
      if (spots.length) {
        report.spotColors.objects += 1;
        const decoded = spots.map((value) => parseColorString(value));
        if (spots.some((value) => {
          const tint = /^SPOT,[^,]+,\d+,(\d+),/i.exec(value);
          return tint && Number(tint[1]) <= 100 && Number(tint[1]) !== 100;
        })) report.spotColors.tinted += 1;
        if (decoded.some((color) => !color)) report.spotColors.missingAlternate += 1;
      }
      const hasShape = Boolean(object.geometry || object.bitmap || object.text);
      // A guide is understood, just not drawing content: it is a non-printing
      // rule, so counting it as "unsupported" would hide forty objects that are
      // in fact decoded (`tests2.cdr`), and drawing it would invent blue lines
      // the preview does not have.
      if (object.kind === 'guide') report.guides += 1;
      // A group has no shape of its own: it is as decodable as its children.
      if (hasShape) report.drawable += 1;
      else if (object.kind === 'guide') {
        /* counted above */
      } else if (object.kind !== 'group' || (object.children ?? []).length === 0) report.unsupported += 1;
      const type = object.loda?.typeCode;
      const key = Number.isInteger(type) ? String(type) : 'none';
      report.types[key] = (report.types[key] ?? 0) + 1;
      noteChunks(object.unknown);
      for (const child of object.children ?? []) visit(child);
    };
    for (const page of this.pages) {
      for (const layer of page.layers) {
        report.layers += 1;
        noteChunks(layer.unknown);
        for (const object of layer.objects) visit(object);
      }
      noteChunks(page.unknown);
    }
    if (this.masterPage) {
      // Keep master uncertainties separate: some records may be guides or
      // page furniture, but others may be real content we do not understand.
      /** @param {any[]} unknown */
      const noteMasterChunks = (unknown) => {
        report.master.chunks += (unknown ?? []).length;
        noteChunks(unknown, masterChunks);
      };
      /** @param {any} object */
      const visitMaster = (object) => {
        noteContainerFill(object);
        report.master.objects += 1;
        const hasShape = Boolean(object.geometry || object.bitmap || object.text);
        if (object.kind === 'guide') report.master.guides += 1;
        else if (hasShape) report.master.drawable += 1;
        else if (object.kind !== 'group' || (object.children ?? []).length === 0) report.master.unsupported += 1;
        for (const issue of object.textSourceIssues ?? []) {
          if (Object.hasOwn(report.master.textDecoding.sourceIssues, issue.reason)) report.master.textDecoding.sourceIssues[issue.reason] += 1;
        }
        if (object.text?.inferredSpndStyle) report.master.textFallbacks.spndStyle += 1;
        if (object.text?.documentSizeFallback) report.master.textFallbacks.documentSize += 1;
        if (object.text && !object.text.fontSizePt) report.master.textFallbacks.missingSize += 1;
        if (object.text) {
          noteTextSpots(object, report.master.textSpotColors);
          report.master.textLayout.uniformStyleObjects += 1;
          report.master.textDecoding.textObjects += 1;
          if (object.loda?.typeCode === 6) {
            report.master.textLayout.paragraphFrames += 1;
            if (object.loda.paragraphFrame?.status === 'decoded') report.master.textLayout.paragraphFrameSizeDecoded += 1;
            else report.master.textLayout.paragraphFrameSizeUnresolved += 1;
            if (object.text.sourceFrame?.style.status === 'parsed') report.master.textLayout.paragraphFrameStyleJsonParsed += 1;
            else report.master.textLayout.paragraphFrameStyleJsonUnresolved += 1;
          }
        }
        noteMasterChunks(object.unknown);
        for (const child of object.children ?? []) visitMaster(child);
      };
      for (const layer of this.masterPage.layers) {
        noteMasterChunks(layer.unknown);
        for (const object of layer.objects) visitMaster(object);
      }
      noteMasterChunks(this.masterPage.unknown);
    }
    // Drawable objects that fall outside their sheet entirely (the whole
    // drawing can live on the pasteboard in modern files): decoded and
    // drawable, just not where a page-framed viewer would look.
    for (const page of this.pages) {
      const size = page.size ?? this.pageSizeMm();
      /** @param {CdrObject} object */
      const visitOutside = (object) => {
        if (
          object.kind !== 'group' &&
          object.kind !== 'guide' &&
          object.bbox &&
          (object.geometry || object.bitmap || object.text)
        ) {
          const box = object.bbox;
          const intersects =
            box.x < size.width / 2 &&
            box.x + box.width > -size.width / 2 &&
            box.y < size.height / 2 &&
            box.y + box.height > -size.height / 2;
          if (!intersects) report.outsidePage += 1;
        }
        for (const child of object.children ?? []) visitOutside(child);
      };
      for (const layer of page.layers) {
        for (const object of layer.objects) visitOutside(object);
      }
    }
    report.contentBox = this.contentBox();
    report.unknownChunks = [...chunks.values()].sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name),
    );
    report.master.unknownChunks = [...masterChunks.values()].sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name),
    );
    return report;
  }

  /** Document Graph JSON. */
  toJSON() {
    return {
      metadata: {
        coreVersion: this.version?.coreVersion ?? this.metadata.coreVersion ?? null,
        product: this.version?.product ?? null,
        riffForm: this.rootRiff?.formType ?? null,
        appVersion: this.metadata.appVersion,
        buildNumber: this.metadata.buildNumber,
        numPages: this.metadata.numPages,
        numLayers: this.metadata.numLayers,
        pageSizeMm: this.pageSizeMm(),
        title: this.metadata.title,
        author: this.metadata.author,
        revision: this.metadata.revision,
        colorProfile: this.metadata.colorProfile ?? null,
      },
      container: {
        mimetype: this.archive.mimetype,
        layout: this.archive.layout,
        rootPath: this.archive.rootPath,
        dataFileList: this.archive.dataFileList,
      },
      pages: this.pages.map((p) => p.toJSON()),
      ...(this.masterPage ? { masterPage: this.masterPage.toJSON() } : {}),
      resources: {
        fonts: this.resources.fonts,
        fillStyles: this.resources.fillStyles,
        outlineStyles: this.resources.outlineStyles,
        bitmaps: this.resources.bitmaps,
        bitmapImages: this.bitmaps().map((bitmap) => ({
          index: bitmap.index,
          width: bitmap.width,
          height: bitmap.height,
          bitsPerPixel: bitmap.bitsPerPixel,
          pixelBytes: bitmap.pixelBytes,
        })),
      },
      warnings: this.warnings,
    };
  }

  /** SVG rendering of the document (all pages or a single one). */
  toSVG(options = {}) {
    // X7 documents are painted by their stored order, not by `usdn` — see
    // `paintByUsdn`.
    return documentToSvg(this, {
      sortByUsdn: this.paintByUsdn,
      cmykTransform: this.cmykTransform() ?? undefined,
      ...options,
    });
  }

  /**
   * CMYK → sRGB through the ICC profile embedded in the file
   * (`color/profiles/cmyk/*.icc`), the way CorelDRAW renders its previews.
   * Parsed lazily and cached; null when the file embeds no readable profile.
   *
   * @returns {((color: {c: number, m: number, y: number, k: number}) => {r: number, g: number, b: number})|null}
   */
  cmykTransform() {
    if (this._cmykTransform === undefined) {
      this._cmykTransform = null;
      try {
        const entry = (this.archive.entries ?? []).find((e) =>
          /^color\/profiles\/cmyk\/.+\.icc$/i.test(e.name ?? ''),
        );
        if (entry) {
          this._cmykTransform = iccCmykTransform(this.archive.read(entry.name));
        }
      } catch {
        /* an unreadable profile falls back to the ink simulation */
      }
    }
    return this._cmykTransform;
  }

  /**
   * Serialize the document back to `.cdr` bytes.
   *
   * For an unmodified document this is byte-identical to the input.
   *
   * @param {{compression?: 'preserve'|'store'|'deflate', deflateRaw?: (data: Uint8Array) => Uint8Array}} [options]
   * @returns {Uint8Array}
   */
  write(options = {}) {
    return this.archive.toBytes(options);
  }

  // ────────────────────────────────────────────────────────────────────────────
  // Edits
  // ────────────────────────────────────────────────────────────────────────────

  /**
   * Refuse edits whose known RIFF descriptor ranges may be shared. All 16-byte
   * leaf records are candidates, so this can conservatively reject false
   * positives and cannot prove that opaque records do not contain references.
   * @private
   * @param {{stream: string, offset: number, size: number, chunkOffset?: number}[]} refs
   */
  _assertExclusivePayloads(refs) {
    if (!refs.length) return;
    if (this.archive.zip?.hasDuplicateNames()) {
      throw new EditError('cannot edit object in ZIP with duplicate entry names; readers may select different entries');
    }
    if (this.archive.zip?.encryptionFlagSummary().entries) {
      throw new EditError('cannot edit object in ZIP with encryption-related flags; entry handling is unsupported');
    }
    if (this.archive.zip?.hasHeaderIssues()) {
      throw new EditError('cannot edit object in ZIP with conflicting entry headers or sizes');
    }
    if (!this.rootRiff || this.rootRiff.warnings.length || this.archive._hasPendingReferenceIndexEdit()) {
      throw new EditError('cannot verify payload ownership: RIFF index or stream mapping is unavailable, has warnings, or has pending edits');
    }
    const targetStreams = new Set(refs.map(ref => ref.stream));
    /** @type {Map<string, {start: number, end: number, chunkOffset: number, name: string}[]>} */
    const byStream = new Map();
    for (const entry of this._indirections.values()) {
      const path = entry.target.path;
      if (!path || !targetStreams.has(path) || entry.record.isImmediate || entry.record.size === 0) continue;
      const list = byStream.get(path) ?? [];
      list.push({ start: entry.record.offset, end: entry.record.offset + entry.record.size,
        chunkOffset: entry.chunk.offset, name: entry.chunkId });
      byStream.set(path, list);
    }
    // Prefix maxima allow each overlap query to skip its own descriptor in
    // O(log n), even when many ranges are nested or share the same start.
    /** @type {Map<string, {start: number, first: any, second: any}[]>} */
    const indexes = new Map();
    for (const [path, list] of byStream) {
      list.sort((a, b) => a.start - b.start || a.chunkOffset - b.chunkOffset);
      let first = null, second = null;
      indexes.set(path, list.map(item => {
        if (!first || item.end > first.end) { second = first; first = item; }
        else if (!second || item.end > second.end) second = item;
        return { start: item.start, first, second };
      }));
    }
    for (const ref of refs) {
      const own = this._indirections.get(ref.chunkOffset);
      if (!own || own.record.isImmediate || own.target.path !== ref.stream ||
          own.record.offset !== ref.offset || own.record.size !== ref.size) {
        throw new EditError('cannot verify payload ownership: reference does not match its original RIFF descriptor');
      }
      if (!ref.size) continue;
      const index = indexes.get(ref.stream) ?? [];
      let lo = 0, hi = index.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (index[mid].start < ref.offset + ref.size) lo = mid + 1;
        else hi = mid;
      }
      if (!lo) continue;
      const best = index[lo - 1];
      const other = best.first?.chunkOffset === ref.chunkOffset ? best.second : best.first;
      if (other && other.end > ref.offset) {
        throw new EditError(`payload may overlap '${other.name}' at RIFF @${other.chunkOffset} in '${ref.stream}'; editing refused`);
      }
    }
  }

  /**
   * Check the object identity and retained references captured when it was
   * lowered. RIFF overlap checks remain necessary; this does not prove that
   * opaque data cannot reference the payload.
   * @private
   * @param {CdrObject} object
   * @param {string[]} keys
   * @param {boolean} [checkChildren]
   */
  _assertEditableObject(object, keys, checkChildren = false) {
    const original = object && EDIT_PROVENANCE.get(this)?.get(object);
    if (!original) throw new EditError('object does not belong to this document');
    for (const key of keys) {
      const expected = original.refs[key];
      const actual = object.refs?.[key];
      if (!expected && !actual) continue;
      if (!expected || !actual || ['stream', 'offset', 'size', 'chunkOffset', 'descriptorOffset'].some(field => expected[field] !== actual[field])) {
        throw new EditError(`object ${key} payload reference changed since parsing`);
      }
    }
    if (checkChildren && (!Array.isArray(object.children) || object.children.length !== original.children.length ||
      object.children.some((child, index) => child !== original.children[index]))) {
      throw new EditError('object children changed since parsing; recursive translation refused');
    }
  }

  /** @private @param {CdrObject} object @param {import('../payload/trfd.js').AffineMatrix} matrix */
  _assertCurrentMatrix(object, matrix) {
    const previous = object.transform?.matrix;
    if (!previous || ['xx', 'xy', 'tx', 'yx', 'yy', 'ty'].some(key => previous[key] !== matrix[key])) {
      throw new EditError('transform matrix changed outside the object editor; write and reopen the document');
    }
  }

  /** @private @param {CdrObject} object @param {{x: number, y: number, width: number, height: number}} box */
  _assertCurrentBox(object, box) {
    const previous = object.bbox;
    if (!previous || ['x', 'y', 'width', 'height'].some(key => previous[key] !== box[key])) {
      throw new EditError('bounding box changed outside the object editor; write and reopen the document');
    }
  }

  /**
   * Translate an object (and, for groups, its children) by millimetres.
   *
   * Prepares the object's and descendants' `trfd`/`bbox` changes on copies,
   * verifies them and commits only after all target payloads pass validation.
   * Overlap among target payloads is rejected. Other objects or unparsed data
   * may still reference the same bytes; this does not establish ownership.
   *
   * @param {CdrObject} object
   * @param {number} dxMm
   * @param {number} dyMm
   * @returns {CdrObject}
   */
  translateObjectMm(object, dxMm, dyMm) {
    const dxUnits = Math.round(dxMm * UNITS_PER_MM);
    const dyUnits = Math.round(dyMm * UNITS_PER_MM);
    if (!Number.isSafeInteger(dxUnits) || !Number.isSafeInteger(dyUnits)) {
      throw new EditError('translation must be finite and within safe integer units');
    }
    /** @type {Map<string, Uint8Array>} */
    const copies = new Map();
    /** @type {{stream: string, start: number, end: number}[]} */
    const ranges = [];
    /** @type {{stream: string, offset: number, size: number, chunkOffset?: number}[]} */
    const targetRefs = [];
    /** @type {{target: CdrObject, transform?: any, bbox?: any}[]} */
    const updates = [];
    /** @param {{stream: string, offset: number, size: number}} ref */
    const viewFor = (ref) => {
      if (typeof ref.stream !== 'string' || !Number.isSafeInteger(ref.offset) || !Number.isSafeInteger(ref.size) || ref.offset < 0 || ref.size < 0) {
        throw new EditError('invalid payload reference for translation');
      }
      let stream = copies.get(ref.stream);
      if (!stream) {
        const original = this.archive.streamByPath(ref.stream);
        if (!original) throw new EditError(`stream not found: '${ref.stream}'`);
        stream = Uint8Array.from(original);
        copies.set(ref.stream, stream);
      }
      if (ref.offset > stream.length || ref.size > stream.length - ref.offset) {
        throw new EditError(`payload out of bounds in '${ref.stream}'`);
      }
      if (ref.size) ranges.push({ stream: ref.stream, start: ref.offset, end: ref.offset + ref.size });
      targetRefs.push(ref);
      return stream.subarray(ref.offset, ref.offset + ref.size);
    };
    /** @param {CdrObject} target */
    const prepare = (target) => {
      this._assertEditableObject(target, ['trfd', 'bbox'], true);
      /** @type {{target: CdrObject, transform?: any, bbox?: any}} */
      const update = { target };
      const trfdRef = target.refs.trfd;
      if (trfdRef) {
        const view = viewFor(trfdRef);
        const { matrix } = decodeTrfd(view);
        if (!matrix) throw new EditError('trfd has no matrix to translate');
        this._assertCurrentMatrix(target, matrix);
        const next = { ...matrix, tx: matrix.tx + dxUnits, ty: matrix.ty + dyUnits };
        if (!Number.isFinite(next.tx) || !Number.isFinite(next.ty)) throw new EditError('translated matrix is not finite');
        patchTrfdMatrix(view, { tx: next.tx, ty: next.ty });
        const decoded = decodeTrfd(view).matrix;
        if (!decoded || Object.keys(next).some(key => decoded[key] !== next[key])) {
          throw new EditError('trfd translation could not be verified');
        }
        update.transform = { matrix: next, ...transformProperties(next) };
      }
      const bboxRef = target.refs.bbox;
      if (bboxRef) {
        const view = viewFor(bboxRef);
        const currentBox = decodeBbox(view);
        this._assertCurrentBox(target, currentBox);
        const { quad } = currentBox;
        const coordinates = [quad.x1 + dxUnits, quad.y1 + dyUnits, quad.x2 + dxUnits, quad.y2 + dyUnits];
        if (coordinates.some(value => !Number.isSafeInteger(value) || value < -2147483648 || value > 2147483647)) {
          throw new EditError('translated bbox exceeds signed 32-bit coordinates');
        }
        patchBboxTranslate(view, dxUnits, dyUnits);
        const decoded = decodeBbox(view);
        update.bbox = { x: decoded.x, y: decoded.y, width: decoded.width, height: decoded.height };
      }
      updates.push(update);
      for (const child of target.children) prepare(child);
    };
    prepare(object);
    ranges.sort((a, b) => a.stream < b.stream ? -1 : a.stream > b.stream ? 1 : a.start - b.start || a.end - b.end);
    for (let i = 1; i < ranges.length; i++) {
      const previous = ranges[i - 1];
      const current = ranges[i];
      if (current.stream === previous.stream && current.start < previous.end && current.end > current.start) {
        throw new EditError(`overlapping payloads in '${current.stream}' during translation`);
      }
    }
    this._assertExclusivePayloads(targetRefs);
    this.archive._commitStreamCopies(copies);
    for (const update of updates) {
      if (update.transform) update.target.transform = update.transform;
      if (update.bbox) update.target.bbox = update.bbox;
    }
    return object;
  }

  /**
   * Rotate an object by degrees around a page point.
   *
   * Corel rotates around the object's bounding-box centre and then rebuilds the
   * stored `bbox` as the axis-aligned box of the rotated geometry — verified on
   * the differential pair `re02` (0°) → `re12` (45°):
   *
   * - `tx`/`ty` follow `R(45°)` about the box centre,
   * - the new box is 56.5686 × 56.5686 mm = `(50 + 30) / √2`.
   *
   * Reproducing `re12` from `re02` is covered by `test/edits.test.js`.
   *
   * @param {CdrObject} object
   * @param {number} degrees
   * @param {{center?: {x: number, y: number}, updateBbox?: boolean}} [options]
   *        `center` in page units (defaults to the bbox centre).
   */
  rotateObjectDeg(object, degrees, options = {}) {
    if (!Number.isFinite(degrees)) throw new EditError('rotation must be finite');
    return this._stageMatrixTransform(object, options, (matrix, center) => {
      const radians = (degrees * Math.PI) / 180;
      const cos = Math.cos(radians);
      const sin = Math.sin(radians);
      // R_c · M with R_c = translate(c) · R(θ) · translate(-c).
      return {
        xx: cos * matrix.xx + -sin * matrix.yx,
        xy: cos * matrix.xy + -sin * matrix.yy,
        tx: center.x + cos * (matrix.tx - center.x) - sin * (matrix.ty - center.y),
        yx: sin * matrix.xx + cos * matrix.yx,
        yy: sin * matrix.xy + cos * matrix.yy,
        ty: center.y + sin * (matrix.tx - center.x) + cos * (matrix.ty - center.y),
      };
    });
  }

  /**
   * Scale an object about a page point (defaults to the bbox centre).
   *
   * @param {CdrObject} object
   * @param {number} sx
   * @param {number} sy
   * @param {{center?: {x: number, y: number}, updateBbox?: boolean}} [options]
   */
  scaleObject(object, sx, sy, options = {}) {
    if (!Number.isFinite(sx) || !Number.isFinite(sy)) throw new EditError('scale factors must be finite');
    return this._stageMatrixTransform(object, options, (matrix, center) => ({
      xx: sx * matrix.xx,
      xy: sx * matrix.xy,
      tx: center.x + sx * (matrix.tx - center.x),
      yx: sy * matrix.yx,
      yy: sy * matrix.yy,
      ty: center.y + sy * (matrix.ty - center.y),
    }));
  }

  /**
   * Prepare a matrix and optional box on copies, then commit both together.
   * @private
   * @param {CdrObject} object
   * @param {{center?: {x: number, y: number}, updateBbox?: boolean}} options
   * @param {(matrix: import('../payload/trfd.js').AffineMatrix, center: {x: number, y: number}) => import('../payload/trfd.js').AffineMatrix} compute
   * @returns {CdrObject}
   */
  _stageMatrixTransform(object, options, compute) {
    const needsBox = options.updateBbox !== false || options.center == null;
    this._assertEditableObject(object, needsBox ? ['trfd', 'bbox'] : ['trfd']);
    const ref = object.refs.trfd;
    if (!ref) throw new EditError('object has no retained trfd payload');
    const center = options.center ?? this._bboxCenterUnits(object);
    if (!Number.isFinite(center.x) || !Number.isFinite(center.y)) throw new EditError('transform center must be finite');
    /** @type {Map<string, Uint8Array>} */
    const copies = new Map();
    /** @type {{stream: string, start: number, end: number}[]} */
    const ranges = [];
    /** @type {{stream: string, offset: number, size: number, chunkOffset?: number}[]} */
    const targetRefs = [];
    /** @param {{stream: string, offset: number, size: number}} source */
    const viewFor = (source) => {
      if (typeof source.stream !== 'string' || !Number.isSafeInteger(source.offset) || !Number.isSafeInteger(source.size) || source.offset < 0 || source.size < 0) {
        throw new EditError('invalid payload reference for transform');
      }
      let stream = copies.get(source.stream);
      if (!stream) {
        const original = this.archive.streamByPath(source.stream);
        if (!original) throw new EditError(`stream not found: '${source.stream}'`);
        stream = Uint8Array.from(original);
        copies.set(source.stream, stream);
      }
      if (source.offset > stream.length || source.size > stream.length - source.offset) {
        throw new EditError(`payload out of bounds in '${source.stream}'`);
      }
      const start = source.offset;
      const end = start + source.size;
      if (source.size && ranges.some(range => range.stream === source.stream && start < range.end && range.start < end)) {
        throw new EditError(`overlapping payloads in '${source.stream}' during transform`);
      }
      if (source.size) ranges.push({ stream: source.stream, start, end });
      targetRefs.push(source);
      return stream.subarray(start, end);
    };
    const view = viewFor(ref);
    const { matrix } = decodeTrfd(view);
    if (!matrix) throw new EditError('trfd has no matrix');
    this._assertCurrentMatrix(object, matrix);
    let boxView = null;
    if (needsBox && object.refs.bbox) {
      boxView = options.updateBbox === false ? this._payloadView(object.refs.bbox) : viewFor(object.refs.bbox);
      this._assertCurrentBox(object, decodeBbox(boxView));
    }
    const next = compute(matrix, center);
    if (!Object.values(next).every(Number.isFinite)) throw new EditError('transformed matrix is not finite');
    patchTrfdMatrix(view, next);
    const verified = decodeTrfd(view).matrix;
    if (!verified || Object.keys(next).some(key => verified[key] !== next[key])) {
      throw new EditError('trfd transform could not be verified');
    }
    /** @type {{x: number, y: number, width: number, height: number}|null} */
    let nextBox = null;
    if (options.updateBbox !== false && boxView) {
      const aabb = object.aabbWithMatrix(next);
      if (!aabb) throw new EditError('cannot update bbox without a decoded outline; use updateBbox: false to leave it unchanged');
      const quad = { x1: Math.round(aabb.x1), y1: Math.round(aabb.y1), x2: Math.round(aabb.x2), y2: Math.round(aabb.y2) };
      if (Object.values(quad).some(value => !Number.isSafeInteger(value) || value < -2147483648 || value > 2147483647)) {
        throw new EditError('transformed bbox exceeds signed 32-bit coordinates');
      }
      boxView.set(encodeBbox(quad), 0);
      nextBox = {
        x: Math.min(quad.x1, quad.x2) / UNITS_PER_MM,
        y: Math.min(quad.y1, quad.y2) / UNITS_PER_MM,
        width: Math.abs(quad.x2 - quad.x1) / UNITS_PER_MM,
        height: Math.abs(quad.y2 - quad.y1) / UNITS_PER_MM,
      };
    }
    this._assertExclusivePayloads(targetRefs);
    this.archive._commitStreamCopies(copies);
    object.transform = { matrix: next, ...transformProperties(next) };
    if (nextBox) object.bbox = nextBox;
    return object;
  }

  /**
   * Bounding-box centre in page units (falls back to the matrix translation).
   *
   * @param {CdrObject} object
   * @returns {{x: number, y: number}}
   */
  _bboxCenterUnits(object) {
    if (object.bbox) {
      return {
        x: (object.bbox.x + object.bbox.width / 2) * UNITS_PER_MM,
        y: (object.bbox.y + object.bbox.height / 2) * UNITS_PER_MM,
      };
    }
    const matrix = object.transform?.matrix;
    return { x: matrix?.tx ?? 0, y: matrix?.ty ?? 0 };
  }

  /**
   * Set an object's solid fill.
   *
   * The fill is written into the inline appearance JSON of the object's `loda`
   * payload, keeping the colour model Corel stored (`CMYK,USER` = 0..100,
   * `CMYK100,USER` / `CMYK255,USER` = 0..255). Channel digits are rewritten
   * **in place**, so no stream offset changes.
   *
   * @param {CdrObject} object
   * @param {{c: number, m: number, y: number, k: number}} channels 0..255
   * @param {{model?: 'cmyk100'|'cmyk255'}} [options]
   */
  setObjectFill(object, channels, options = {}) {
    this._assertEditableObject(object, ['loda']);
    const ref = this._requireLodaRef(object);
    const payload = this._payloadCopy(ref);
    this._assertCurrentInlineAppearance(object, payload);
    patchLodaFill(payload, [channels?.c, channels?.m, channels?.y, channels?.k], options);
    const decoded = decodeLoda(payload, this.version?.coreVersion ?? null);
    if (!decoded.fill) throw new EditError('cannot set an inactive or unsupported solid fill by changing its colour alone');
    this._commitPayload(ref, payload);
    object.fill = decoded.fill;
    object.loda = decoded;
    return object;
  }

  /**
   * Set an object's outline width in points.
   *
   * Corel stores the width as an ASCII integer number of page units inside the
   * inline JSON; the digit count is fixed by the file, so widths that would need
   * more or fewer digits are rejected with {@link EditError}.
   *
   * @param {CdrObject} object
   * @param {number} widthPt
   */
  setObjectOutlineWidth(object, widthPt) {
    this._assertEditableObject(object, ['loda']);
    const ref = this._requireLodaRef(object);
    const payload = this._payloadCopy(ref);
    this._assertCurrentInlineAppearance(object, payload);
    if (!Number.isFinite(widthPt) || widthPt < 0) throw new EditError('outline width must be a finite nonnegative number');
    const raw = Math.round(ptToUnits(widthPt));
    patchLodaOutlineWidth(payload, raw);
    const decoded = decodeLoda(payload, this.version?.coreVersion ?? null);
    if (raw !== 0 && (!decoded.outline || decoded.outline.widthRaw !== raw)) {
      throw new EditError('outline width could not be verified');
    }
    this._commitPayload(ref, payload);
    object.loda = decoded;
    object.stroke = decoded.outline ? {
      color: decoded.outline.color,
      widthPt: decoded.outline.widthPt,
      widthMm: decoded.outline.widthPt !== null ? (decoded.outline.widthPt * 25.4) / 72 : null,
      caps: decoded.outline.caps,
      join: decoded.outline.join,
      miterLimit: decoded.outline.miterLimit,
      behindFill: decoded.outline.behindFill,
    } : null;
    return object;
  }

  /**
   * Set an object's outline colour (0..255 CMYK channels).
   *
   * Channel digits are patched in place; a replacement that changes the
   * length of the original slot is rejected with `EditError`.
   *
   * @param {CdrObject} object
   * @param {{c: number, m: number, y: number, k: number}} channels
   * @param {{keepColorModel?: boolean}} [options]
   */
  setObjectOutlineColor(object, channels, options = {}) {
    this._assertEditableObject(object, ['loda']);
    const ref = this._requireLodaRef(object);
    const payload = this._payloadCopy(ref);
    this._assertCurrentInlineAppearance(object, payload);
    patchLodaOutlineColor(payload, [channels?.c, channels?.m, channels?.y, channels?.k]);
    const decoded = decodeLoda(payload, this.version?.coreVersion ?? null);
    if (!decoded.outline?.color) throw new EditError('cannot set colour of an inactive or unsupported outline');
    this._commitPayload(ref, payload);
    object.loda = decoded;
    object.stroke = {
      color: decoded.outline.color,
      widthPt: decoded.outline.widthPt,
      widthMm: decoded.outline.widthPt !== null ? (decoded.outline.widthPt * 25.4) / 72 : null,
      caps: decoded.outline.caps,
      join: decoded.outline.join,
      miterLimit: decoded.outline.miterLimit,
      behindFill: decoded.outline.behindFill,
    };
    return object;
  }

  /**
   * An archive-level replacement can change an unrelated appearance field
   * without updating the object model. Do not patch one field and leave the
   * others stale. This is a semantic JSON comparison, not byte-level payload
   * provenance or a check for unrelated binary geometry changes.
   * @private
   * @param {CdrObject} object
   * @param {Uint8Array} payload
   */
  _assertCurrentInlineAppearance(object, payload) {
    const inline = extractInlineJson(payload);
    let previous;
    try { previous = JSON.stringify(object.loda?.inlineJson ?? null); }
    catch { throw new EditError('object inline appearance model cannot be verified'); }
    if (!inline || JSON.stringify(inline.json) !== previous) {
      throw new EditError('inline appearance changed outside the object editor; write and reopen the document');
    }
  }

  /**
   * Copy the current bytes of a retained payload region.
   * @param {{stream: string, offset: number, size: number}} ref
   * @returns {Uint8Array}
   */
  _payloadCopy(ref) {
    return Uint8Array.from(this._payloadView(ref));
  }

  /**
   * @param {{stream: string, offset: number, size: number}} ref
   * @returns {Uint8Array}
   */
  _payloadView(ref) {
    if (typeof ref.stream !== 'string' || !Number.isSafeInteger(ref.offset) || !Number.isSafeInteger(ref.size) || ref.offset < 0 || ref.size < 0) {
      throw new EditError('invalid payload reference');
    }
    const stream = this.archive.streamByPath(ref.stream);
    if (!stream) throw new EditError(`stream not found: '${ref.stream}'`);
    if (ref.offset > stream.length || ref.size > stream.length - ref.offset) {
      throw new EditError(`payload out of bounds in '${ref.stream}'`);
    }
    return stream.subarray(ref.offset, ref.offset + ref.size);
  }

  /**
   * Store a payload back into its stream.
   *
   * CDR payloads are referenced by `(offset, size)` pairs and, in the case of
   * `loda`, contain their own offset table; growing a payload would invalidate
   * both. Edits are therefore **length-preserving**: the patched bytes must
   * have exactly the original size.
   *
   * @param {{stream: string, offset: number, size: number}} ref
   * @param {Uint8Array} payload
   */
  _commitPayload(ref, payload) {
    if (payload.length !== ref.size) {
      throw new EditError(
        `payload edit changed the size (${ref.size} → ${payload.length} bytes); ` +
          'CDR payloads are fixed-size — see docs/JS-LIBRARY.md#5-editing-limits',
      );
    }
    this._assertExclusivePayloads([ref]);
    this.archive.mutableStream(ref.stream).set(payload, ref.offset);
  }

  /**
   * Read the inline appearance JSON of an object's `loda` payload.
   * @param {CdrObject} object
   * @returns {object|null}
   */
  objectInlineJson(object) {
    const ref = this._requireLodaRef(object);
    const stream = this.archive.streamByPath(ref.stream);
    if (!stream) return null;
    return extractInlineJson(stream.subarray(ref.offset, ref.offset + ref.size))?.json ?? null;
  }

  /**
   * @param {CdrObject} object
   * @returns {{stream: string, offset: number, size: number}}
   */
  _requireLodaRef(object) {
    const ref = object.refs.loda;
    if (!ref) throw new EditError(`object #${object.id} has no retained loda payload`);
    return ref;
  }

  // ────────────────────────────────────────────────────────────────────────────
  // Enrichment
  // ────────────────────────────────────────────────────────────────────────────

  /** @private */
  _enrich() {
    const archive = this.archive;
    if (archive.layout === 'unknown') {
      this.warnings.push(
        `container layout '${archive.layout}' is only partially supported (see docs/CDR-FORMAT-SPEC.md)`,
      );
      if (archive.rootPath) {
        this.rootRiff = archive.riff();
        if (this.rootRiff.warnings.length) this.warnings.push(...this.rootRiff.warnings);
        this.version = archive.version();
      }
      this._enrichPagesFromMetadata();
      return;
    }

    const riff = archive.riff();
    this.rootRiff = riff;
    if (riff.warnings.length) this.warnings.push(...riff.warnings);

    const streams = archive.dataStreams();
    // X7 and bare `CDRB` files keep every payload inline in the RIFF stream:
    // there are no 16-byte indirection records and no `data/*.dat` streams, so
    // the fallback inside `payloadFor` (a slice of `riff.bytes`) already
    // returns the right bytes.
    const indirections = archive.inlinePayloads
      ? []
      : collectIndirections(riff.root, riff.bytes, archive.dataFileList);
    for (const entry of indirections) this._indirections.set(entry.chunk.offset, entry);

    /** @param {import('../riff.js').RiffChunk} chunk @returns {Uint8Array|undefined} */
    const payloadFor = (chunk) => {
      const entry = this._indirections.get(chunk.offset);
      if (!entry) {
        if (chunk.kind !== 'leaf') return undefined;
        return riff.bytes.subarray(chunk.dataOffset, chunk.dataOffset + chunk.dataLength);
      }
      return payloadOf(entry, (path) => streams.get(path));
    };

    /** @param {import('../riff.js').RiffChunk} chunk @returns {object|undefined} */
    const refFor = (chunk) => {
      const entry = this._indirections.get(chunk.offset);
      if (!entry || !entry.target.path || entry.record.isImmediate) return undefined;
      return {
        stream: entry.target.path,
        offset: entry.record.offset,
        size: entry.record.size,
        chunkOffset: entry.chunk.offset,
        descriptorOffset: entry.chunk.dataOffset,
      };
    };

    this._collectResources(riff, payloadFor);
    // X7 page chunks are in document order (master page first, then page 1…N),
    // so pages are created from the chunks themselves and metadata is only the
    // fallback when the body carries none.
    if (!archive.inlinePayloads) this._enrichPagesFromMetadata();

    const pageChunks = [...riff.root.walk()].filter(
      (chunk) => chunk.isList && chunk.form === 'page',
    );

    for (const pageChunk of pageChunks) {
      const streamName = this._primaryPageStream(pageChunk);
      const isMaster = streamName === 'masterPage.dat' || this._pageChunkIsMaster(pageChunk);
      this._riffPageScopes.set(pageChunk.offset, isMaster ? 'master' : 'page');
      const page = isMaster ? null : this._pageForStream(streamName);
      const layers = this._lowerLayers(pageChunk, { payloadFor, refFor });
      const unknown = this._collectUnknown(pageChunk, payloadFor, refFor, PAGE_CONSUMED);

      if (isMaster) {
        this.masterPage = new CdrPage({
          index: 0,
          spread: 'master',
          name: 'Master page',
          size: this.pageSizeMm(),
          layers,
          unknown,
          stream: streamName,
        });
      } else if (page) {
        page.stream = streamName;
        page.layers = layers;
        page.unknown = unknown;
      } else {
        this.pages.push(
          new CdrPage({
            index: this.pages.length + 1,
            spread: 'page',
            name: `Page ${this.pages.length + 1}`,
            size: this.pageSizeMm(),
            layers,
            unknown,
            stream: streamName,
          }),
        );
      }
    }
    if (this.pages.length === 0) this._enrichPagesFromMetadata();
    this._framePagesToDrawing();
    this._salvageLeftovers(riff, { payloadFor, refFor });
    this._resolveContainerFillReferences();
    // With a configured limit, validate the raster stream even if no decoded
    // object referenced it; do not open a document that violates the budget.
    if (this._options.maxBitmapPixels !== undefined) this.bitmaps();
  }

  /**
   * Frame pages that have no paper size of their own around their content.
   *
   * A bare `RIFF … CDRB` document carries no `metadata.xml` and its `mcfg`
   * header is not a page rectangle, so the pages would otherwise fall back to
   * A4 and the drawing would sit as a speck in the middle of the sheet —
   * whereas Corel's own `DISP` thumbnail is cropped to the drawing. Framing the
   * page to the union of the object boxes (plus a 10 % margin) makes the SVG
   * export, the viewer and the thumbnail comparable.
   *
   * @private
   */
  _framePagesToDrawing() {
    if (this.archive.layout !== 'raw-riff') return;
    if (pageSizeMm(this.metadata)) return;
    for (const page of this.pages) {
      /** @type {{x: number, y: number, width: number, height: number}|null} */
      let box = null;
      for (const root of page.layers.flatMap((layer) => layer.objects)) {
        for (const object of root.walk()) {
          const objectBox = object.bbox;
          if (!objectBox) continue;
          box = box
            ? {
                x: Math.min(box.x, objectBox.x),
                y: Math.min(box.y, objectBox.y),
                width: Math.max(box.x + box.width, objectBox.x + objectBox.width) - Math.min(box.x, objectBox.x),
                height: Math.max(box.y + box.height, objectBox.y + objectBox.height) - Math.min(box.y, objectBox.y),
              }
            : { ...objectBox };
        }
      }
      if (!box || box.width <= 0 || box.height <= 0) continue;
      const margin = Math.max(1, Math.max(box.width, box.height) * 0.1);
      page.size = {
        width: box.width + margin * 2,
        height: box.height + margin * 2,
      };
    }
  }

  /**
   * Put every drawable no page claimed onto the first page.
   *
   * The page loop only walks the subtree of each `LIST page`, so an object that
   * hangs off the document root — a writer that stores the drawing outside the
   * page list, a file whose page chunks we failed to recognise, a stray `obj`
   * next to the pages — would never be seen, and the viewer would show an empty
   * sheet. This last pass finds those and lowers them into an `Unplaced
   * objects` layer, flagged so the UI can say where they came from.
   *
   * @private
   * @param {import('../riff.js').RiffFile} riff
   * @param {{payloadFor: Function, refFor: Function}} helpers
   */
  _salvageLeftovers(riff, helpers) {
    /** @type {import('../riff.js').RiffChunk[]} */
    const roots = [];
    for (const node of riff.root.walk()) {
      if (!isDrawableNode(node)) continue;
      if (this._lowered.has(node.offset)) continue;
      // Only the outermost drawable of a branch: lowering it takes its
      // descendants along, and an inner `obj` in its own layer would be a
      // duplicate of the same shape.
      let ancestor = node.parent;
      let nested = false;
      while (ancestor) {
        if (isDrawableNode(ancestor)) {
          nested = true;
          break;
        }
        ancestor = ancestor.parent;
      }
      if (!nested) roots.push(node);
    }
    if (roots.length === 0) return;

    /** @type {CdrObject[]} */
    const objects = [];
    for (const node of roots) {
      if (this._lowered.has(node.offset)) continue;
      const lowered = this._lowerObject(node, helpers, this._lowered, true);
      /** @type {'clpt'|'vect'|null} */
      let container = null;
      let inPage = false;
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (parent.isList && parent.form === 'page') inPage = true;
        if (!container && parent.isList && (parent.form === 'clpt' || parent.form === 'vect')) container = parent.form;
      }
      if (lowered) {
        if (container && !inPage) {
          for (const object of lowered.walk()) object.unplacedVectorContainer = container;
          const ids = node.children.filter(child => child.name === 'spnd' && !child.truncated);
          const entry = ids.length === 1 ? this._indirections.get(ids[0].offset) : null;
          if (entry?.record.isImmediate && entry.record.offset) lowered.unplacedVectorId = entry.record.offset >>> 0;
        }
        objects.push(lowered);
      }
    }
    if (objects.length === 0) return;

    if (this.pages.length === 0) {
      // No page chunk at all: make the sheet the metadata describes and fill it.
      this._enrichPagesFromMetadata();
      if (this.pages.length === 0) {
        this.pages.push(
          new CdrPage({
            index: 1,
            spread: 'page',
            name: 'Page 1',
            size: this.pageSizeMm(),
            layers: [],
          }),
        );
      }
    }
    const page = this.pages[0];
    page.layers.push(
      new CdrLayer({
        id: page.layers.length + 1,
        name: 'Unplaced objects',
        flags: null,
        objects,
        unknown: [],
      }),
    );
    this.warnings.push(
      `${objects.length} object(s) were found outside the page list and placed on page 1`,
    );
    // libcdr treats these containers as vector content, rather than ordinary
    // page objects. Until references and ownership are understood, keep the
    // existing salvage behavior but make its potentially incorrect placement
    // explicit instead of presenting it as confirmed page content.
    const vectorContainers = new Set();
    for (const node of roots) {
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (parent.isList && (parent.form === 'clpt' || parent.form === 'vect')) {
          vectorContainers.add(parent.form);
        }
      }
    }
    if (vectorContainers.size) {
      this.warnings.push(
        `Unplaced objects include content from ${[...vectorContainers].sort().join(', ')} vector containers; placement on page 1 is provisional and may be incorrect`,
      );
    }
  }

  /** Resolve only unique source roots; the reference does not yet imply correct layout. @private */
  _resolveContainerFillReferences() {
    /** @type {Map<number, CdrObject[]>} */
    const roots = new Map();
    const pages = [...(this.masterPage ? [this.masterPage] : []), ...this.pages];
    for (const page of pages) for (const layer of page.layers) for (const object of layer.objects) {
      if (object.unplacedVectorId === null || object.unplacedVectorContainer !== 'clpt') continue;
      const group = roots.get(object.unplacedVectorId) ?? [];
      group.push(object);
      roots.set(object.unplacedVectorId, group);
    }
    for (const page of pages) for (const layer of page.layers) for (const root of layer.objects) for (const object of root.walk()) {
      object.containerFillLink = null;
      const fill = object.loda?.containerFill;
      if (!fill || fill.status !== 'decoded') continue;
      const candidates = roots.get(fill.resourceId) ?? [];
      if (candidates.length === 1) {
        object.containerFillLink = { status: 'resolved', resourceId: fill.resourceId, sourceObjectId: candidates[0].id };
      } else {
        object.containerFillLink = { status: 'unresolved', resourceId: fill.resourceId,
          reason: candidates.length ? 'ambiguous-resource-id' : 'missing-resource-id' };
      }
    }
  }

  /**
   * Whether a page chunk is the **master page**.
   *
   * Modern archives say so through an indirection to `masterPage.dat`. X7 has
   * no indirections, so the page `flgs` word decides: master pages carry
   * `0x00010000` (`0x90010040` vs `0x90000040` on the corpus, and the modern
   * sample chunks carry the very same values).
   *
   * @private
   * @param {import('../riff.js').RiffChunk} pageChunk
   * @returns {boolean}
   */
  _pageChunkIsMaster(pageChunk) {
    if (!this.archive.inlinePayloads) return false;
    const flags = this._immediateValue(pageChunk, 'flgs');
    return typeof flags === 'number' && (flags & 0x00010000) !== 0;
  }

  /** @private Fallback for X7 / unknown layouts: metadata only. */
  _enrichPagesFromMetadata() {
    const count = this.metadata.numPages ?? 1;
    if (this.pages.length === 0) {
      for (let i = 1; i <= count; i += 1) {
        this.pages.push(
          new CdrPage({
            index: i,
            spread: 'page',
            name: `Page ${i}`,
            size: this.pageSizeMm(),
          }),
        );
      }
    }
  }

  /**
   * @private
   * @param {import('../riff.js').RiffChunk} pageChunk
   * @returns {string|null}
   */
  _primaryPageStream(pageChunk) {
    const list = this.archive.dataFileList;
    /** @type {Map<string, number>} */
    const votes = new Map();
    for (const chunk of pageChunk.walk()) {
      const entry = this._indirections.get(chunk.offset);
      if (!entry?.target.basename) continue;
      const name = entry.target.basename;
      if (!/^page\d+\.dat$/i.test(name) && name !== 'masterPage.dat') continue;
      votes.set(name, (votes.get(name) ?? 0) + 1);
    }
    let best = null;
    for (const [name, count] of votes) {
      if (!best || count > best.count) best = { name, count };
    }
    return best?.name ?? null;
  }

  /**
   * @private
   * @param {string|null} streamName
   */
  _pageForStream(streamName) {
    if (!streamName) return null;
    const match = /^page(\d+)\.dat$/i.exec(streamName);
    if (!match) return null;
    const index = Number(match[1]);
    let page = this.pages.find((p) => p.index === index);
    if (!page) {
      // Fill gaps so that page2 exists even if page1 is empty.
      for (let i = this.pages.length + 1; i <= index; i += 1) {
        this.pages.push(
          new CdrPage({
            index: i,
            spread: 'page',
            name: `Page ${i}`,
            size: this.pageSizeMm(),
          }),
        );
      }
      page = this.pages.find((p) => p.index === index) ?? null;
    }
    return page;
  }

  /** @private */
  _collectResources(riff, payloadFor) {
    // The X7 object-style table (`LIST stlt`) is not chunk-structured: its body
    // is a sequence of style records (named styles such as
    // `CorelDefaultID_5008`, inheritance links and fill/outline references).
    // Collect every aligned word so an object's `styleId` can be checked
    // against the table while objects are lowered, and decode the table
    // itself (`decodeObjectStyleTable`) so a style-only object can be painted
    // the way Corel paints it.
    for (const chunk of riff.root.walk()) {
      if (!chunk.isList || chunk.form !== 'stlt') continue;
      const bytes = riff.bytes;
      if (!bytes) continue;
      const start = chunk.dataOffset ?? 0;
      // `dataOffset` points at the `stlt` form word, and `size` spans the
      // form plus the body, so the table ends exactly at start + size (the
      // next chunk starts there). Cutting at size - 8 would truncate the
      // last child-style record, which ends flush with the table.
      const end = Math.min(bytes.length, start + Math.max(0, chunk.size ?? 0));
      for (let at = start; at + 4 <= end; at += 4) {
        const id = u32(bytes, at);
        if (id) this.resources.styleIds.add(id);
      }
      try {
        for (const [id, style] of decodeObjectStyleTable(bytes.subarray(start, end))) {
          this.resources.objectStylesById.set(id, style);
        }
      } catch {
        /* a malformed style table must not abort the open */
      }
    }
    // Embedded OLE objects: the `ole2` chunk is a compound file whose
    // `Embedding N` storages hold the native object plus the presentation
    // Corel draws for it. Carve the presentations out up front; the objects
    // themselves point here through their `olel` record.
    for (const chunk of riff.root.walk()) {
      if (chunk.isList || chunk.name !== 'ole2') continue;
      const payload = payloadFor(chunk);
      if (!payload) continue;
      const streams = parseCompoundFile(payload);
      if (!streams) continue;
      /** @type {Map<string, {native: string|null, presentation: Uint8Array|null}>} */
      const byStorage = new Map();
      for (const [path, data] of streams) {
        const slash = path.indexOf('/');
        if (slash < 0) continue;
        const storage = path.slice(0, slash);
        if (!/^Embedding \d+$/.test(storage)) continue;
        const name = path.slice(slash + 1);
        const entry = byStorage.get(storage) ?? { native: null, presentation: null };
        if (name === 'CONTENTS' && data.length >= 4) {
          const magic = String.fromCharCode(...data.subarray(0, 4));
          entry.native = /^[\x20-\x7e]{4}$/.test(magic) ? magic : null;
        } else if (name.includes('OlePres')) {
          entry.presentation = data;
        }
        byStorage.set(storage, entry);
      }
      for (const [storage, entry] of byStorage) {
        const index = Number(storage.slice('Embedding '.length));
        /** @type {import('../bitmap/bitmaps.js').CdrBitmap|null} */
        let bitmap = null;
        const dib = entry.presentation ? extractOlePresentationBitmap(entry.presentation) : null;
        if (dib) {
          if (this._options.maxBitmapPixels !== undefined && dib.width * dib.height > this._options.maxBitmapPixels) {
            throw new ResourceLimitError(`OLE presentation ${storage}: ${dib.width}×${dib.height} exceeds maxBitmapPixels ${this._options.maxBitmapPixels}`);
          }
          let pixels = dib.pixels;
          if (dib.topDown) {
            // CdrBitmap rows are bottom-up; flip a top-down DIB once here.
            pixels = new Uint8Array(dib.pixelBytes);
            for (let y = 0; y < dib.height; y += 1) {
              pixels.set(
                dib.pixels.subarray(y * dib.stride, (y + 1) * dib.stride),
                (dib.height - 1 - y) * dib.stride,
              );
            }
          }
          bitmap = {
            index: -1,
            offset: 0,
            headerSize: 40,
            width: dib.width,
            height: dib.height,
            bitsPerPixel: dib.bitsPerPixel,
            colorSpace: detectColorSpace(dib.bitsPerPixel, dib.stride, dib.width, dib.height, pixels),
            stride: dib.stride,
            pixelBytes: dib.pixelBytes,
            compression: 1,
            planes: 1,
            imageCount: 1,
            resolutionX: 0,
            resolutionY: 0,
            pixels,
            hasRowPadding: dib.stride !== Math.ceil((dib.width * dib.bitsPerPixel) / 8),
            mask: null,
          };
        }
        this.resources.oleEmbeddings.set(index, { storage, native: entry.native, bitmap });
      }
    }
    for (const chunk of riff.root.walk()) {
      if (chunk.kind !== 'leaf') continue;
      const payload = payloadFor(chunk);
      if (!payload) continue;
      if (chunk.name === 'font') {
        try {
          this.resources.fonts.push(decodeFont(payload));
        } catch {
          /* keep going: a bad font record must not abort the open */
        }
      } else if (chunk.name === 'fild') {
        try {
          const decoded = decodeFild(payload);
          this.resources.fillStyles.push(decoded);
          if (Number.isFinite(decoded.fillId)) {
            this.resources.fillStylesById.set(decoded.fillId, decoded);
          }
        } catch {
          /* ignore */
        }
      } else if (chunk.name === 'bmpf') {
        try {
          const tile = decodeBmpf(payload);
          if (tile) this.resources.patternBitmaps.set(tile.id, tile);
        } catch {
          /* ignore */
        }
      } else if (chunk.name === 'vpat') {
        // `u32 fill_id` + the embedded CMX document. Kept whole: a consumer
        // that understands CMX gets the exact bytes Corel stored.
        if (payload.length > 4) {
          this.resources.vectorPatterns.set(u32(payload, 0), payload.subarray(4));
        }
      } else if (chunk.name === 'outl') {
        try {
          const decoded = decodeOutl(payload);
          this.resources.outlineStyles.push(decoded);
          if (Number.isFinite(decoded.outlineId)) {
            this.resources.outlineStylesById.set(decoded.outlineId, decoded);
          }
        } catch {
          /* ignore */
        }
      }
    }

    if (this.archive.has('content/data/Bitmaps.dat')) {
      try {
        const bytes = this.archive.read('content/data/Bitmaps.dat');
        this.resources.bitmaps = { ...parseBitmapsHeader(bytes), size: bytes.length };
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * @private
   * @param {import('../riff.js').RiffChunk} pageChunk
   * @param {{payloadFor: Function, refFor: Function}} helpers
   * @returns {CdrLayer[]}
   */
  _lowerLayers(pageChunk, helpers) {
    /** @type {CdrLayer[]} */
    const layers = [];
    // Every `obj`/`grp` that produced a CdrObject, by RIFF offset. The set lives
    // on the document so that the sweep after the page loop can tell which
    // drawables no page claimed.
    const visited = this._lowered;

    /**
     * Collect the drawables directly under a container.
     *
     * @param {import('../riff.js').RiffChunk} container
     * @returns {import('../riff.js').RiffChunk[]}
     */
    const drawables = (container) =>
      container.children.filter(
        (node) => isDrawableNode(node),
      );

    /** @param {import('../riff.js').RiffChunk} layr */
    const addLayer = (layr, name, flags) => {
      const objects = [];
      for (const node of drawables(layr)) {
        const lowered = this._lowerObject(node, helpers, visited);
        if (lowered) objects.push(lowered);
      }
      let spriteId = null;
      const spidChunk = layr.children.find((c) => !c.isList && c.name === 'spid');
      if (spidChunk) {
        const payload = helpers.payloadFor(spidChunk);
        if (payload && payload.length >= 16) {
          try {
            spriteId = decodeSpriteId(payload).guid;
          } catch {
            /* ignore */
          }
        }
      }
      // Legacy files wrap the layer's own descriptor in `lnkg` (the layer's
      // `lgob/loda`, `spid`, `bbox`, …) where X7 puts the same fields straight
      // in `layr`. Read the box and the id from there too, so the legacy layer
      // is as described as the X7 one.
      let bbox = null;
      const lnkg = layr.children.find((c) => c.isList && c.form === 'lnkg' && !isDrawableNode(c));
      if (lnkg) {
        if (!spriteId) {
          const inner = lnkg.children.find((c) => !c.isList && c.name === 'spid');
          const payload = inner ? helpers.payloadFor(inner) : null;
          if (payload && payload.length >= 16) {
            try {
              spriteId = decodeSpriteId(payload).guid;
            } catch {
              /* ignore */
            }
          }
        }
        const bboxChunk = lnkg.children.find((c) => !c.isList && c.name === 'bbox');
        const payload = bboxChunk ? helpers.payloadFor(bboxChunk) : null;
        if (payload) {
          try {
            const decoded = decodeBbox(payload);
            bbox = { x: decoded.x, y: decoded.y, width: decoded.width, height: decoded.height };
          } catch {
            /* not a coordinate quad: leave the layer without a box */
          }
        }
      }
      layers.push(
        new CdrLayer({
          id: layers.length + 1,
          name,
          flags,
          spriteId,
          bbox,
          objects,
          unknown: this._collectUnknown(layr, helpers.payloadFor, helpers.refFor, LAYER_CONSUMED),
        }),
      );
    };

    // `gobj` is the usual wrapper, but files differ in how deep the layers sit
    // and some writers skip `layr` altogether — a real CorelDRAW drawing must
    // not come out empty because of one extra list level.
    const containers = [pageChunk, ...pageChunk.walk()].filter(
      (chunk) => chunk.isList && chunk.form === 'gobj',
    );
    for (const gobj of containers) {
      const layrs = [gobj, ...gobj.walk()].filter(
        (chunk) => chunk.isList && chunk.form === 'layr',
      );
      if (layrs.length > 0) {
        for (const layr of layrs) {
          addLayer(
            layr,
            this._layerName(layr, helpers) ?? `Layer ${layers.length + 1}`,
            this._immediateValue(layr, 'flgs'),
          );
        }
        continue;
      }
      if (drawables(gobj).length > 0) {
        addLayer(gobj, 'Layer 1', this._immediateValue(gobj, 'flgs'));
      }
    }

    // Drawables that hang straight off the page, and any `obj` the walk above
    // never reached: better an object with an unknown shape than a document
    // that looks empty. Each salvaged object is flagged so the viewer and the
    // diagnostics can say so.
    const loose = pageChunk.children.filter(
      (node) => isDrawableNode(node) && !visited.has(node.offset),
    );
    const orphans = [...pageChunk.walk()].filter(
      (node) =>
        isDrawableNode(node) &&
        node !== pageChunk &&
        !visited.has(node.offset),
    );
    const seen = new Set();
    const extra = [...loose, ...orphans].filter((node) => {
      if (seen.has(node.offset)) return false;
      seen.add(node.offset);
      return true;
    });
    if (extra.length > 0) {
      const objects = [];
      for (const node of extra) {
        // Lowering an outer node also lowers its nested drawables, so a
        // candidate can be gone by the time the loop reaches it.
        if (visited.has(node.offset)) continue;
        const lowered = this._lowerObject(node, helpers, visited, true);
        if (lowered) objects.push(lowered);
      }
      if (objects.length > 0) {
        layers.push(
          new CdrLayer({
            id: layers.length + 1,
            name: 'Unplaced objects',
            flags: null,
            objects,
            unknown: [],
          }),
        );
      }
    }
    return layers;
  }

  /**
   * @private
   * @param {import('../riff.js').RiffChunk} layr
   * @param {{payloadFor: Function}} helpers
   */
  _layerName(layr, helpers) {
    for (const chunk of layr.walk()) {
      if (chunk.name !== 'loda') continue;
      const payload = helpers.payloadFor(chunk);
      if (!payload) continue;
      const name = pickLayerName(payload);
      if (name) return name;
    }
    return null;
  }

  /**
   * @private
   * @param {import('../riff.js').RiffChunk} node
   * @param {{payloadFor: Function, refFor: Function}} helpers
   * @returns {CdrObject|null}
   */
  _lowerObject(node, helpers, visited, salvaged = false) {
    if (visited) visited.add(node.offset);
    const isGroup = node.form === 'grp' || node.form === 'lnkg';
    const object = new CdrObject({
      id: this._nextId++,
      kind: isGroup ? 'group' : 'unknown',
      name: isGroup ? 'Group' : null,
      source: node.form,
      salvaged,
    });

    // Nested drawables are not always wrapped in `grp`: a plain `obj` may hold
    // another `obj`. Lower them too, so the parent still describes the shape
    // it contains.
    /** @type {CdrObject[]} */
    const children = [];
    for (const child of node.children) {
      if (!isDrawableNode(child)) continue;
      const lowered = this._lowerObject(child, helpers, visited, salvaged);
      if (lowered) children.push(lowered);
    }
    object.children = children;
    if (children.length > 0 && object.kind === 'unknown') {
      object.kind = 'group';
      if (!object.name) object.name = 'Group';
    }

    // Own `bbox` / `obbx` are direct children (siblings of `lgob`).
    const bboxChunk = node.children.find((c) => c.name === 'bbox');
    if (bboxChunk) {
      const payload = helpers.payloadFor(bboxChunk);
      if (payload) {
        try {
          const bbox = decodeBbox(payload);
          object.bbox = { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height };
          const ref = helpers.refFor(bboxChunk);
          if (ref) object.refs.bbox = ref;
        } catch {
          /* ignore non-coordinate bbox */
        }
      }
    }

    const obbxChunk = node.children.find((c) => c.name === 'obbx');
    if (obbxChunk) {
      const payload = helpers.payloadFor(obbxChunk);
      if (payload && payload.length >= 32) {
        try {
          const decoded = decodeObbx(payload);
          object.obbx = { tight: decoded.tightMm, loose: decoded.looseMm };
        } catch {
          /* ignore */
        }
      }
    }

    // Own transform lives under this node's `lgob` (groups must not take a
    // child's trfd).
    const ownChunks = ownScopeChunks(node);
    const lgob = node.children.find((c) => c.isList && c.form === 'lgob');
    // Without an lgob, scan only this object's scope: a linked group may
    // otherwise pick up its first child's transform and loda as its own.
    const scopeChunks = lgob ? [...lgob.walk()] : ownChunks;
    for (const chunk of scopeChunks) {
      if (chunk.name === 'trfd') {
        const payload = helpers.payloadFor(chunk);
        if (!payload) continue;
        const { matrix } = decodeTrfd(payload);
        if (matrix) {
          object.transform = { matrix, ...transformProperties(matrix) };
          const ref = helpers.refFor(chunk);
          if (ref) object.refs.trfd = ref;
          break;
        }
      }
    }

    // Per-object `loda` (geometry + inline appearance).
    for (const chunk of scopeChunks) {
      if (chunk.name === 'loda') {
        const payload = helpers.payloadFor(chunk);
        if (!payload) continue;
        try {
          const loda = decodeLoda(payload, this.version?.coreVersion ?? null);
          if (chunk.truncated && loda.typeCode === 6) loda.paragraphFrame = { status: 'unresolved', reason: 'truncated-loda' };
          if (chunk.truncated && loda.containerFill) loda.containerFill = { status: 'unresolved', reason: 'truncated-loda' };
          object.loda = loda;
          const ref = helpers.refFor(chunk);
          if (ref) object.refs.loda = ref;
          this._applyLoda(object, loda);
          break;
        } catch {
          /* ignore */
        }
      }
    }

    // An OLE object carries no paintable payload of its own; its `olel`
    // record names the embedding whose presentation stands in for it.
    const olelChunk = ownChunks.find((c) => c.name === 'olel');
    if (olelChunk) this._attachOle(object, olelChunk, helpers);

    // Text story + style. `txsm` / `stlt` / `txtj` may sit either inside `lgob`
    // or directly under `LIST obj` (verified on `re19`), so the object's own
    // chunk set is used — nested child objects of a group are excluded.
    let textContent = null;
    /** @type {{text: string, fontSizePt: number}[]|null} */
    let textSizeRuns = null;
    /** @type {{text: string, fontSizePt: number, bold: boolean, italic: boolean}[]|null} */
    let textStyleRuns = null;
    /** @type {{text: string, fontFamily: string}[]|null} */
    let textFamilyRuns = null;
    /** @type {{text: string, color: import('../payload/modern-story.js').TextRunColor}[]|null} */
    let textColorRuns = null;
    /** @type {{text: string, stroke: import('../payload/modern-story.js').TextRunStroke}[]|null} */
    let textStrokeRuns = null;
    /** @type {{text: string, underline: boolean}[]|null} */
    let textUnderlineRuns = null;
    /** @type {'center'|'right'|null} */
    let textArtisticAlignment = null;
    /** @type {'left'|'center'|'right'|'justify'|'force-justify'|null} */
    let sourceParagraphAlignment = null;
    /** @type {import('../payload/modern-story.js').SourceTextFrame|null} */
    let sourceFrame = null;
    /** @type {number|null} */
    let textArtisticLineSpacingMm = null;
    let fontSizePt = null;
    let spnd = null;
    let txtjField = null;
    /** @type {import('../payload/txsm.js').TxsmCharacterStyle|null} */
    let characterStyle = null;
    for (const chunk of ownChunks) {
      if (chunk.name === 'txsm') {
        if (!chunk.isList) this._objectTextSourceOffsets.add(chunk.offset);
        if (textContent !== null) {
          object.textSourceIssues.push({ chunkOffset: chunk.offset, reason: 'skipped' });
          continue;
        }
        const payload = helpers.payloadFor(chunk);
        if (!payload) {
          object.textSourceIssues.push({ chunkOffset: chunk.offset, reason: 'unavailable' });
          continue;
        }
        try {
          const decoded = decodeTxsm(payload, this.version?.coreVersion ?? null);
          characterStyle = decoded.character ?? characterStyle;
          if (decoded.text) {
            textContent = decoded.text;
            textSizeRuns = chunk.truncated ? null : decoded.sizeRuns;
            textStyleRuns = chunk.truncated ? null : decoded.styleRuns;
            textFamilyRuns = chunk.truncated ? null : decoded.familyRuns;
            textColorRuns = chunk.truncated ? null : decoded.colorRuns;
            textStrokeRuns = chunk.truncated ? null : decoded.strokeRuns;
            textUnderlineRuns = chunk.truncated ? null : decoded.underlineRuns;
            textArtisticAlignment = chunk.truncated ? null : decoded.artisticAlignment;
            sourceParagraphAlignment = chunk.truncated ? null : decoded.sourceParagraphAlignment;
            sourceFrame = chunk.truncated ? null : decoded.sourceFrame;
            textArtisticLineSpacingMm = chunk.truncated ? null : decoded.artisticLineSpacingMm;
            object.kind = 'text';
            object.name = decoded.text;
            if (chunk.truncated) object.textSourceIssues.push({ chunkOffset: chunk.offset, reason: 'truncated' });
          } else {
            object.textSourceIssues.push({ chunkOffset: chunk.offset, reason: chunk.truncated ? 'truncated' : 'empty' });
          }
        } catch (error) {
          if (error instanceof ResourceLimitError) throw error;
          object.textSourceIssues.push({ chunkOffset: chunk.offset, reason: chunk.truncated ? 'truncated' : 'invalid' });
        }
      } else if (chunk.name === 'stlt' && fontSizePt === null) {
        const payload = helpers.payloadFor(chunk);
        if (payload) {
          try {
            const decoded = decodeStlt(payload);
            fontSizePt = decoded.fontSizePt;
          } catch {
            /* ignore */
          }
        }
      } else if (chunk.name === 'spnd' && spnd === null) {
        const entry = this._indirections.get(chunk.offset);
        if (entry?.record.isImmediate) {
          spnd = decodeSpnd(entry.record).value;
        } else {
          // Older writers (req06 v15) store the index inline instead of
          // as an immediate indirection: a bare `u32` payload.
          const payload = helpers.payloadFor(chunk);
          if (payload && payload.length >= 4) {
            const value = u32(payload, 0);
            if (value > 0 && value <= 4096) spnd = value;
          }
        }
      } else if (chunk.name === 'txtj' && txtjField === null) {
        const payload = helpers.payloadFor(chunk);
        if (payload) {
          try {
            txtjField = decodeTxtj(payload).field;
          } catch {
            /* ignore */
          }
        }
      }
    }
    if (textContent !== null) {
      // This positional association is a heuristic calibrated on req06 v15;
      // `spnd` is not proven to be a general text-style key.
      const spndStyle = characterStyle ? null : this._textStyleForSpnd(spnd);
      const documentSize = characterStyle?.fontSizePt == null && spndStyle?.fontSizePt == null && fontSizePt == null
        ? this._documentFontSizePt() : null;
      object.text = {
        content: textContent,
        // The `txsm` character style is the object's own typography; the
        // `stlt` value is only a fallback (its first record is a document
        // default — 12 pt on req06, whatever the object's real size).
        fontFamily:
          characterStyle?.fontFamily ??
          object.loda?.fontFamily ??
          this.resources.fonts.find((f) => f.family)?.family ??
          null,
        fontSizePt:
          characterStyle?.fontSizePt ?? spndStyle?.fontSizePt ?? fontSizePt ?? documentSize,
        bold: characterStyle?.bold ?? spndStyle?.bold ?? false,
        italic: characterStyle?.italic ?? spndStyle?.italic ?? false,
        ...(spndStyle ? { inferredSpndStyle: true } : {}),
        ...(documentSize !== null ? { documentSizeFallback: true } : {}),
        spnd,
        txtjField,
        sourceParagraphAlignment,
        sourceFrame,
      };
      if (textSizeRuns) object._textSizeRuns = { text: object.text, baseSize: object.text.fontSizePt, runs: textSizeRuns };
      if (textStyleRuns) object._textStyleRuns = { text: object.text, baseSize: object.text.fontSizePt,
        baseBold: object.text.bold, baseItalic: object.text.italic, runs: textStyleRuns };
      if (textFamilyRuns) object._textFamilyRuns = { text: object.text, baseFamily: object.text.fontFamily, runs: textFamilyRuns };
      if (textArtisticAlignment && object.loda?.typeCode === 4) {
        object._textArtisticAlignment = { text: object.text, content: object.text.content, alignment: textArtisticAlignment };
      }
      if (textArtisticLineSpacingMm !== null && object.loda?.typeCode === 4) {
        object._textArtisticLineSpacing = { text: object.text, content: object.text.content, spacingMm: textArtisticLineSpacingMm };
      }
      if (textUnderlineRuns) object._textUnderlineRuns = { text: object.text, runs: textUnderlineRuns };
      if (textStrokeRuns && !(textStrokeRuns.length === 1 && textStrokeRuns[0].stroke.widthMm === 0 && !object.stroke)) {
        object._textStrokeRuns = { text: object.text, strokeSnapshot: JSON.stringify(object.stroke), runs: textStrokeRuns };
      }
      if (textColorRuns) {
        const fillSnapshot = JSON.stringify(object.fill);
        // A single process colour equal to the object fill needs no SVG overlay.
        // Keep spot metadata for diagnostics, and any differing uniform colour.
        if (textColorRuns.length !== 1 || textColorRuns[0].color.spot || JSON.stringify(textColorRuns[0].color) !== fillSnapshot) {
          object._textColorRuns = { text: object.text, fillSnapshot, runs: textColorRuns };
        }
      }
    }

    // Fill *tile* transform: where a pattern fill repeats inside the object.
    // All 1293 decoded corpus chunks are the identity and no file in the corpus
    // has a pattern fill (every `fild` is solid, fountain or none), so the value
    // is recorded rather than used — but it is no longer "not understood".
    const ftilChunk = ownChunks.find((c) => c.name === 'ftil');
    if (ftilChunk) {
      const payload = helpers.payloadFor(ftilChunk);
      if (payload) {
        try {
          const transform = decodeFillTransform(payload);
          object.fillTile = {
            ...transform,
            identity:
              transform.xx === 1 &&
              transform.yy === 1 &&
              transform.xy === 0 &&
              transform.yx === 0 &&
              transform.tx === 0 &&
              transform.ty === 0,
          };
        } catch {
          /* an inline stub rather than a matrix: leave it unread */
        }
      }
    }

    object.flags = this._immediateValue(node, 'flgs');
    object.usdn = this._immediateValue(node, 'usdn');
    const spidChunk = ownChunks.find((c) => c.name === 'spid');
    if (spidChunk) {
      const payload = helpers.payloadFor(spidChunk);
      if (payload && payload.length >= 16) {
        try {
          object.spriteId = decodeSpriteId(payload).guid;
        } catch {
          /* ignore */
        }
      }
    }

    // Type 38 stores its spline control points in ppdt, not in the loda
    // geometry argument. Keep the chunk unknown if decoding fails. Older
    // pre-v6 files use 16-bit coordinates and are deliberately not guessed.
    let splineDecoded = false;
    if (object.loda?.typeCode === 38 && (this.version?.coreVersion ?? 0) >= 600) {
      const ppdts = ownChunks.filter((c) => c.name === 'ppdt');
      // Multiple tables have unclear ownership; leave them visible rather
      // than silently discarding all but the first.
      const payload = ppdts.length === 1 ? helpers.payloadFor(ppdts[0]) : null;
      const spline = payload ? decodeSpline(payload) : null;
      if (spline) {
        this._setGeometry(object, spline, 1, 1);
        splineDecoded = true;
      }
    }
    object.unknown = this._collectUnknown(node, helpers.payloadFor, helpers.refFor, OBJECT_CONSUMED);
    if (splineDecoded) object.unknown = object.unknown.filter((entry) => entry.name !== 'ppdt');
    EDIT_PROVENANCE.get(this).set(object, {
      refs: Object.fromEntries(['loda', 'trfd', 'bbox'].map(key => [key, object.refs[key] ? { ...object.refs[key] } : null])),
      children: [...object.children],
    });
    return object;
  }

  /**
   * The raster a bitmap object paints.
   *
   * Corel writes bitmap objects as `loda` type code 5 whose geometry argument
   * holds the pixel size (`samples/test.cdr`: 2097 × 1107 at offset 36 of the
   * section) but names no record in `Bitmaps.dat`. With a single raster the
   * association is unambiguous; with several, the first blob that contains a
   * matching `(width, height)` pair wins.
   *
   * @private
   * @param {CdrObject} object
   * @returns {import('../bitmap/bitmaps.js').CdrBitmap|null}
   */
  /**
   * Resolve a decoded pattern descriptor to the tile it paints with.
   *
   * Two-colour patterns (type 7) tile with the 1-bit `bmpf` bitmap stored
   * under the pattern id; bitmap/texture patterns (9/11) tile with the
   * document raster of the same index. Vector patterns (10) carry an
   * embedded CMX this build does not paint, and a pattern whose tile is
   * absent resolves to `null` — the caller counts it as a loss rather than
   * drawing something else in its place.
   *
   * @private
   * @param {import('../payload/fild.js').FildPattern} pattern
   * @returns {object|null}
   */
  _fillPatternFor(pattern) {
    const base = {
      kind: pattern.kind,
      widthMm: pattern.widthMm,
      heightMm: pattern.heightMm,
      rowOffsetPct: pattern.rowOffsetPct,
      color1: pattern.color1,
      color2: pattern.color2,
      tile: null,
      bitmap: null,
    };
    if (!(base.widthMm > 0) || !(base.heightMm > 0)) return null;
    if (pattern.kind === 'two-color') {
      const tile = this.resources.patternBitmaps.get(pattern.id);
      if (!tile) return null;
      return { ...base, tile };
    }
    if (pattern.kind === 'bitmap' || pattern.kind === 'texture') {
      const bitmap = this.bitmaps().find((entry) => entry.index === pattern.id) ?? null;
      if (!bitmap) return null;
      return { ...base, bitmap };
    }
    return null;
  }

  _bitmapFor(object) {
    // A transparency mask stays in the record list (its colour record points
    // at it through `.mask`), but it is not a picture an object can paint:
    // counting it makes a one-photo document look like a two-image one and
    // the photo never attaches (`cap.cdr`: one 1118×1118 photo + its mask,
    // and the only object on the page drew nothing).
    const all = this.bitmaps();
    const masks = new Set(all.map((bitmap) => bitmap.mask).filter(Boolean));
    const bitmaps = all.filter((bitmap) => !masks.has(bitmap));
    if (bitmaps.length === 0) return null;
    if (bitmaps.length === 1) return bitmaps[0];
    const raw = object.loda?.raw;
    if (!raw) return null;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    // The pixel size sits inside a variable-length file reference inside the
    // `loda` payload, at an arbitrary even offset (a real 2026 file puts it
    // at 882, which a 4-byte stride misses).
    for (let i = 0; i + 8 <= raw.length; i += 2) {
      const width = view.getUint32(i, true);
      const height = view.getUint32(i + 4, true);
      const hit = bitmaps.find((bitmap) => bitmap.width === width && bitmap.height === height);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * Attach an OLE embedding to its object.
   *
   * The `olel` record names the embedding (`u32` index at +4 → the
   * `Embedding N` storage of the document's `ole2` compound file). The
   * native object (a PSD on the corpus) is not decoded, but the storage's
   * presentation is what Corel draws in its place, so the object paints
   * as a bitmap and says what it really is through `object.ole`.
   *
   * @private
   * @param {CdrObject} object
   * @param {import('../riff.js').RiffChunk} chunk
   * @param {{payloadFor: Function}} helpers
   */
  _attachOle(object, chunk, helpers) {
    const payload = helpers.payloadFor(chunk);
    let entry;
    if (payload && payload.length >= 8) {
      entry = this.resources.oleEmbeddings.get(u32(payload, 4));
    }
    if (!entry && this.resources.oleEmbeddings.size === 1) {
      entry = [...this.resources.oleEmbeddings.values()][0];
    }
    if (!entry) return;
    object.ole = { storage: entry.storage, native: entry.native, presented: entry.bitmap !== null };
    if (entry.bitmap) {
      object.bitmap = entry.bitmap;
      if (object.kind === 'unknown') object.kind = 'bitmap';
    }
  }

  /**
   * @private
   * @param {CdrObject} object
   * @param {object} loda
   */
  /**
   * Turn a decoded `loda` geometry into the object model's outline.
   *
   * @private
   * @param {CdrObject} object
   * @param {import('../payload/loda.js').LodaGeometry} geometry
   * @param {number} scaleX
   * @param {number} scaleY
   */
  _setGeometry(object, geometry, scaleX, scaleY) {
    if (geometry.kind === 'path') {
      object.geometry = {
        type: 'path',
        // Path vertices are local coordinates; the `trfd` matrix maps them to
        // the page (verified on `re16`: a vertex at -580 333 + tx 96 603
        // equals the bbox edge -483 730).
        commands: geometry.commands,
        closed: geometry.closed,
        hasBezier: geometry.hasBezier,
        pointCount: geometry.points?.length ?? 0,
        localPoints: geometry.points?.map((point) => ({ x: point.x, y: point.y })) ?? null,
      };
    } else if (geometry.kind === 'rectangle') {
      // The section stores the local **corner opposite the origin**, and both
      // signs occur: `re18` has `+87.19 / -87.19` (box `[0, w] × [-h, 0]`),
      // the colour bars of `colorBarR5.cdr` have `-3.9 / -3.9` (box
      // `[-w, 0] × [-h, 0]`). Keeping the signs is what makes those patches
      // tile instead of stacking on their neighbours.
      const box = rectExtentsMm(geometry) ?? { x0: 0, y0: 0, x1: 0, y1: 0 };
      const width = box.x1 - box.x0;
      const height = box.y1 - box.y0;
      object.geometry = {
        type: 'rectangle',
        width: width * scaleX,
        height: height * scaleY,
        localX: box.x0,
        localY: box.y0,
        localWidth: width,
        localHeight: height,
        cornerRadius: geometry.cornerRadius,
        sectionScale: { x: geometry.scaleX, y: geometry.scaleY },
        raw: { v0: geometry.v0, v1: geometry.v1 },
      };
    } else if (geometry.kind === 'ellipse') {
      const local = ellipseRadiiMm(geometry);
      const box = ellipseExtentsMm(geometry) ?? { x0: 0, y0: 0 };
      object.geometry = {
        type: 'ellipse',
        rx: local.rx * scaleX,
        ry: local.ry * scaleY,
        localX: box.x0,
        localY: box.y0,
        localRx: local.rx,
        localRy: local.ry,
        angle0: geometry.angle0,
        angle1: geometry.angle1,
        raw: { a: geometry.a, b: geometry.b },
      };
    }
  }

  /**
   * Does the decoded outline land on the object's own `bbox`?
   *
   * A geometry section read with the wrong layout still decodes into a
   * well-formed path, but it lands somewhere else on the page. The stored
   * `bbox` sits next to the geometry and is the cheapest arbiter there is;
   * 2 % of the object's diagonal is slack for hairlines and rounding.
   *
   * @private
   * @param {CdrObject} object
   * @returns {boolean}
   */
  /**
   * Move a path whose contour has the right size but the wrong origin onto the
   * object's `bbox`.
   *
   * @private
   * @param {CdrObject} object
   * @param {(object|null)[]} candidates decoded `loda` geometries, best first
   * @param {number} scaleX
   * @param {number} scaleY
   * @returns {boolean} whether a contour was accepted
   */
  _fitLoosePath(object, candidates, scaleX, scaleY) {
    const matrix = object.transform?.matrix;
    if (!matrix || !object.bbox) return false;
    const det = matrix.xx * matrix.yy - matrix.xy * matrix.yx;
    if (Math.abs(det) < 1e-12) return false;
    const wantWidth = object.bbox.width * UNITS_PER_MM;
    const wantHeight = object.bbox.height * UNITS_PER_MM;
    for (const geometry of candidates) {
      if (geometry?.kind !== 'path' || !geometry.commands?.length) continue;
      this._setGeometry(object, geometry, scaleX, scaleY);
      const aabb = object.geometry ? curveExtents(geometry.commands ?? [], matrix) : null;
      if (!aabb) {
        object.geometry = null;
        continue;
      }
      const width = Math.abs(aabb.x2 - aabb.x1);
      const height = Math.abs(aabb.y2 - aabb.y1);
      const tolerance = Math.max(3, 0.02 * Math.hypot(wantWidth, wantHeight));
      if (Math.abs(width - wantWidth) > tolerance || Math.abs(height - wantHeight) > tolerance) {
        object.geometry = null;
        continue;
      }
      // The shift is computed on the page and pulled back through the matrix,
      // so a rotated object works too (its `bbox` is the extents of the turned
      // outline).
      const shiftX = object.bbox.x * UNITS_PER_MM - aabb.x1;
      const shiftY = object.bbox.y * UNITS_PER_MM - aabb.y1;
      const dx = (matrix.yy * shiftX - matrix.xy * shiftY) / det;
      const dy = (matrix.xx * shiftY - matrix.yx * shiftX) / det;
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
        object.geometry = null;
        continue;
      }
      const shift = (point) => ({
        ...point,
        x: point.x + dx,
        y: point.y + dy,
        ...(Number.isFinite(point.c1x) ? { c1x: point.c1x + dx, c1y: point.c1y + dy } : {}),
        ...(Number.isFinite(point.c2x) ? { c2x: point.c2x + dx, c2y: point.c2y + dy } : {}),
      });
      object.geometry = {
        ...object.geometry,
        commands: object.geometry.commands.map(shift),
        localPoints: object.geometry.localPoints
          ? object.geometry.localPoints.map((point) => ({ x: point.x + dx, y: point.y + dy }))
          : null,
        fittedOrigin: { x: dx, y: dy },
      };
      return true;
    }
    return false;
  }

  /**
   * Last-resort placement: stretch a path candidate so its local AABB
   * becomes the object's box (pulled back through the transform).
   *
   * @private
   * @param {CdrObject} object
   * @param {object[]} candidates
   * @returns {boolean}
   */
  _fitPathToBox(object, candidates) {
    if (!object.bbox || object.children.length) return false;
    const matrix = object.transform?.matrix;
    // The box in the local frame: page corners pulled through the
    // inverse matrix (identity when the object has no transform).
    let tx1 = object.bbox.x * UNITS_PER_MM;
    let ty1 = object.bbox.y * UNITS_PER_MM;
    let tx2 = (object.bbox.x + object.bbox.width) * UNITS_PER_MM;
    let ty2 = (object.bbox.y + object.bbox.height) * UNITS_PER_MM;
    if (matrix) {
      const det = matrix.xx * matrix.yy - matrix.xy * matrix.yx;
      if (Math.abs(det) < 1e-12) return false;
      const inv = (x, y) => ({
        x: (matrix.yy * (x - matrix.tx) - matrix.xy * (y - matrix.ty)) / det,
        y: (matrix.xx * (y - matrix.ty) - matrix.yx * (x - matrix.tx)) / det,
      });
      const corners = [inv(tx1, ty1), inv(tx2, ty1), inv(tx1, ty2), inv(tx2, ty2)];
      tx1 = Math.min(...corners.map((p) => p.x));
      tx2 = Math.max(...corners.map((p) => p.x));
      ty1 = Math.min(...corners.map((p) => p.y));
      ty2 = Math.max(...corners.map((p) => p.y));
    }
    for (const geometry of candidates) {
      if (geometry?.kind !== 'path' || !geometry.commands?.length) continue;
      const xs = geometry.commands.map((c) => c.x);
      const ys = geometry.commands.map((c) => c.y);
      const lx1 = Math.min(...xs);
      const lx2 = Math.max(...xs);
      const ly1 = Math.min(...ys);
      const ly2 = Math.max(...ys);
      if (!(lx2 > lx1) || !(ly2 > ly1)) continue;
      const sx = (tx2 - tx1) / (lx2 - lx1);
      const sy = (ty2 - ty1) / (ly2 - ly1);
      if (!Number.isFinite(sx) || !Number.isFinite(sy) || sx === 0 || sy === 0) continue;
      const mapX = (x) => tx1 + (x - lx1) * sx;
      const mapY = (y) => ty1 + (y - ly1) * sy;
      const commands = geometry.commands.map((c) => ({
        ...c,
        x: mapX(c.x),
        y: mapY(c.y),
        ...(Number.isFinite(c.c1x) ? { c1x: mapX(c.c1x), c1y: mapY(c.c1y) } : {}),
        ...(Number.isFinite(c.c2x) ? { c2x: mapX(c.c2x), c2y: mapY(c.c2y) } : {}),
      }));
      this._setGeometry(object, { ...geometry, commands, points: commands.map((c) => ({ x: c.x, y: c.y, flag: 0 })) }, 1, 1);
      if (object.geometry) {
        object.geometry.fittedToBox = true;
        return true;
      }
    }
    return false;
  }

  _geometryFitsBox(object) {
    const matrix = object.transform?.matrix;
    if (!matrix || !object.bbox) return true;
    // Path extents exclude control points that do not lie on the curve.
    const aabb = object.aabbWithMatrix(matrix);
    if (!aabb) return true;
    const tolerance = Math.max(3, 0.02 * Math.hypot(aabb.x2 - aabb.x1, aabb.y2 - aabb.y1));
    const want = object.bbox;
    return (
      Math.abs(aabb.x1 - want.x * UNITS_PER_MM) <= tolerance &&
      Math.abs(aabb.y1 - want.y * UNITS_PER_MM) <= tolerance &&
      Math.abs(aabb.x2 - (want.x + want.width) * UNITS_PER_MM) <= tolerance &&
      Math.abs(aabb.y2 - (want.y + want.height) * UNITS_PER_MM) <= tolerance
    );
  }

  _applyLoda(object, loda) {
    if (!object.name && loda.objectKind !== LODA_KIND.UNKNOWN) {
      const kindName = {
        [LODA_KIND.RECTANGLE]: 'Rectangle',
        [LODA_KIND.ELLIPSE]: 'Ellipse',
        [LODA_KIND.PATH]: 'Path',
        [LODA_KIND.POLYGON]: 'Polygon',
        [LODA_KIND.TEXT]: 'Text',
        [LODA_KIND.GUIDE]: 'Guide',
      };
      object.name = /** @type {Record<string, string>} */ (kindName)[loda.objectKind] ?? null;
    }
    if (object.kind !== 'text' && !object.children.length) {
      if (loda.objectKind === LODA_KIND.TEXT) object.kind = 'text';
      // A guide is a hairline object Corel keeps on a `Guides` layer and never
      // prints; calling it a shape would put forty blue rules of zero width
      // into the export and into the "understood" count.
      else if (loda.objectKind === LODA_KIND.GUIDE) object.kind = 'guide';
      else if (loda.objectKind !== LODA_KIND.UNKNOWN) object.kind = 'shape';
    }

    const scaleX = object.transform ? Math.abs(object.transform.scaleX ?? 1) : 1;
    const scaleY = object.transform ? Math.abs(object.transform.scaleY ?? 1) : 1;
    // The payload may name more than one plausible geometry section — a tagged
    // one (corpus) and a bare one (X7). Apply them in order and keep the first
    // whose outline lands on the object's own box: a wrong parse is worse than
    // no parse, because the synthesis below is always right for a rectangle.
    for (const geometry of [loda.geometry, ...(loda.geometryAlternates ?? [])]) {
      if (!geometry) continue;
      this._setGeometry(object, geometry, scaleX, scaleY);
      if (object.geometry && this._geometryFitsBox(object)) break;
      object.geometry = null;
    }
    // A path that matches the object's box **in size but not in place** is not
    // a bad parse: X7 writes the outline in the drawing's local frame and puts
    // the object on the page through `bbox`, while `trfd` stays identity
    // (`gameboard.cdr` has twelve such outlines). Shifting the contour onto the
    // box recovers the shape; refusing it leaves a hole in the page.
    if (!object.geometry) this._fitLoosePath(object, [loda.geometry, ...(loda.geometryAlternates ?? [])], scaleX, scaleY);
    // Legacy writers can store an outline in its creation frame at a size
    // the object's transform does not reproduce (an X3 polygon keeps the
    // pentagon it was drawn as; the resize lives only in the box). When
    // no candidate lands on the box, stretch the outline onto it: the
    // box is authoritative for where the shape sits, and a fitted
    // outline beats an invisible object.
    if (!object.geometry) this._fitPathToBox(object, [loda.geometry, ...(loda.geometryAlternates ?? [])]);

    // A rectangle or ellipse whose size section did not parse still has a box
    // and a type code: say what it is, so consumers (the viewer's labels, the
    // JSON export, hit-testing) do not see an anonymous box. Rotation makes the
    // box the axis-aligned extent rather than the local size, so it is left
    // alone there and the exporter keeps drawing the box.
    if (!object.geometry && object.bbox && !this._isRotated(object)) {
      // A synthesised shape is fitted to the stored `bbox`, not to the transform
      // origin: Corel's local frame may start at the box's far corner
      // (`colorBarR5.cdr` writes `bbox.x = -130.2` with `tx = -126.3`), so the
      // local origin has to be solved from the two.
      const originX = (object.bbox.x - (object.transform?.txMm ?? 0)) / (scaleX || 1);
      const originY = (object.bbox.y - (object.transform?.tyMm ?? 0)) / (scaleY || 1);
      if (loda.typeCode === LODA_TYPE.RECTANGLE) {
        object.geometry = {
          type: 'rectangle',
          width: object.bbox.width,
          height: object.bbox.height,
          localX: originX,
          localY: originY,
          localWidth: object.bbox.width / scaleX,
          localHeight: object.bbox.height / scaleY,
          cornerRadius: null,
          sectionScale: { x: 1, y: 1 },
          synthesized: true,
        };
      } else if (loda.typeCode === LODA_TYPE.ELLIPSE) {
        object.geometry = {
          type: 'ellipse',
          rx: object.bbox.width / 2,
          ry: object.bbox.height / 2,
          localX: originX,
          localY: originY,
          localRx: object.bbox.width / 2 / scaleX,
          localRy: object.bbox.height / 2 / scaleY,
          angle0: null,
          angle1: null,
          synthesized: true,
        };
      }
    }

    if (loda.typeCode === LODA_TYPE.BITMAP) {
      object.bitmap = this._bitmapFor(object);
      if (object.kind === 'unknown') object.kind = 'bitmap';
    }
    if (loda.fill) object.fill = loda.fill;
    if (typeof loda.opacity === 'number') object.opacity = loda.opacity;
    // Unlike uniform alpha, non-uniform transparency needs a mask. Preserve
    // its full JSON descriptor and report it instead of silently painting the
    // shape opaque. Type 0/1 may be default/none or uniform; only type 2 and
    // higher are treated as a non-uniform effect here.
    const transparency = loda.inlineJson?.transparency;
    const transparencyType = Number(transparency?.fill?.type);
    object.transparency = null;
    if (Number.isInteger(transparencyType) && transparencyType >= 2) {
      object.transparency = {
        kind: transparencyType === 2 ? 'gradient' : 'other',
        fillType: transparencyType,
        source: 'inline-json',
        rendered: false,
        raw: transparency,
      };
    }
    if (loda.fountain) {
      // Keep a solid colour as well: consumers that cannot draw a gradient
      // still show the object instead of dropping it.
      object.fillGradient = loda.fountain;
      if (!object.fill) object.fill = loda.fountain.from;
    }
    if (loda.outline) {
      object.stroke = {
        color: loda.outline.color,
        widthPt: loda.outline.widthPt,
        widthMm: loda.outline.widthPt !== null ? (loda.outline.widthPt * 25.4) / 72 : null,
        caps: loda.outline.caps,
        join: loda.outline.join,
        miterLimit: loda.outline.miterLimit,
        behindFill: loda.outline.behindFill,
      };
    }
    this._applyStyleIds(object, loda);
    this._twoPointRectangle(object);
  }

  /**
   * Corel's pre-2019 writer stores some filled rectangles as a **two-point
   * path**: the node list holds just the opposite corners, and Corel paints
   * the rectangle between them. `Mahal.cdr` (2017) is built from 88 such
   * shapes — minaret strips 2.7 × 88 mm whose previews are solid at every
   * height, which neither the open segment (a stroke) nor its closed
   * triangle (half the strip at the base, nothing at the top) can explain.
   * An unfilled two-point path stays a line: without a fill the rectangle
   * reading would invent a box outline Corel never draws.
   *
   * @private
   * @param {CdrObject} object
   */
  _twoPointRectangle(object) {
    const geometry = object.geometry;
    if (!geometry || geometry.type !== 'path' || geometry.closed) return;
    if (!object.fill && !object.fillGradient) return;
    const points = geometry.localPoints;
    if (!points || points.length !== 2) return;
    const x0 = Math.min(points[0].x, points[1].x) / UNITS_PER_MM;
    const x1 = Math.max(points[0].x, points[1].x) / UNITS_PER_MM;
    const y0 = Math.min(points[0].y, points[1].y) / UNITS_PER_MM;
    const y1 = Math.max(points[0].y, points[1].y) / UNITS_PER_MM;
    if (x1 - x0 < 1e-9 || y1 - y0 < 1e-9) return;
    const scaleX = object.transform ? Math.abs(object.transform.scaleX ?? 1) : 1;
    const scaleY = object.transform ? Math.abs(object.transform.scaleY ?? 1) : 1;
    object.geometry = {
      type: 'rectangle',
      width: (x1 - x0) * scaleX,
      height: (y1 - y0) * scaleY,
      localX: x0,
      localY: y0,
      localWidth: x1 - x0,
      localHeight: y1 - y0,
      cornerRadius: null,
      sectionScale: { x: 1, y: 1 },
      synthesized: true,
      fromTwoPointPath: true,
      ...(geometry.fittedOrigin ? { fittedOrigin: geometry.fittedOrigin } : {}),
      ...(geometry.fittedToBox ? { fittedToBox: true } : {}),
    };
  }

  /**
   * Does the object's matrix contain a rotation or a skew?
   *
   * @private
   * @param {CdrObject} object
   * @returns {boolean}
   */
  _isRotated(object) {
    const matrix = object.transform?.matrix;
    if (!matrix) return false;
    return Math.abs(matrix.xy ?? 0) > 1e-6 || Math.abs(matrix.yx ?? 0) > 1e-6;
  }

  /**
   * Resolve appearance through the document **style tables**.
   *
   * X7 objects carry no inline appearance: their `loda` argument table instead
   * points at a `fild` (fill) and an `outl` (outline) record by id. Modern files
   * embed the colour in the `loda` JSON as well, so this only fills the gaps and
   * never overrides an inline value.
   *
   * @private
   * @param {CdrObject} object
   * @param {object} loda decoded `loda` (`styleIds` from `readLodaStyleIds`)
   */
  _applyStyleIds(object, loda) {
    // Modern payloads embed an appearance JSON, but it is not always
    // complete: genuine pre-2019 files (e.g. CorelDRAW 2017) point at the
    // `fild`/`outl` tables by id *and* carry a JSON block, and either side
    // can hold the colour the other lacks. The id references are explicit
    // in the same `loda`, so resolving them is never a guess; the guards
    // below only fill gaps and never override an inline value.
    const ids = loda.styleIds;
    if (!ids) return;
    // An aspect the inline JSON describes is authoritative even when it
    // describes *nothing* (`"width":"0"` = no outline, a colour slot with
    // no fill type = no fill): the table record behind the id is the
    // document default the object started from, and borrowing it back
    // would repaint what the author removed. Only aspects the JSON does
    // not mention at all may fall back to the tables.
    const json = loda.inlineJson;
    const jsonFill = !!json && typeof json.fill === 'object' && json.fill !== null;
    const jsonOutline = !!json && typeof json.outline === 'object' && json.outline !== null;
    if (ids.styleId) {
      // The object-style reference used to be dropped unless a fill or outline
      // also resolved. Keep it, and say whether the document's `stlt` table
      // actually defines it: a style we cannot decode yet is still a reference
      // we can account for, and a missing one is a real loss.
      object.styleRefs = { ...object.styleRefs, styleId: ids.styleId };
      noteStyle(
        this._styles.style,
        ids.styleId,
        this.resources.objectStylesById.has(ids.styleId) || this.resources.styleIds.has(ids.styleId)
          ? 'resolved'
          : 'unresolved',
      );
    }
    // A pattern fill is the one appearance the inline JSON cannot express:
    // it names the pattern type and the two inks, but the tile geometry and
    // the tile itself live only in the `fild` record behind the id (every
    // Corel 2017+ pattern document does this — `req01` in the samples).
    // For patterns the table is therefore authoritative even when the JSON
    // describes a fill.
    const jsonPatternType = loda.fillDescriptor?.type;
    if (
      ids.fillId &&
      typeof jsonPatternType === 'number' &&
      jsonPatternType >= 7 &&
      jsonPatternType <= 11 &&
      !object.fillPattern
    ) {
      const outcome = this._applyFillRef(object, ids.fillId, 'fillId');
      noteStyle(this._styles.fill, ids.fillId, outcome);
    } else if (!jsonFill && object.fill == null && ids.fillId) {
      const outcome = this._applyFillRef(object, ids.fillId, 'fillId');
      noteStyle(this._styles.fill, ids.fillId, outcome);
    }
    if (!jsonOutline && !object.stroke && ids.outlineId) {
      const outcome = this._applyOutlineRef(object, ids.outlineId, 'outlineId');
      noteStyle(this._styles.outline, ids.outlineId, outcome);
    }
    // No direct fill/outline reference: the object style (`stlt` table) is
    // the appearance of last resort. This is how Corel paints the style-only
    // rectangles in `tests3.cdr` — no fill, 0.216 pt black outline — where we
    // used to invent a default stroke and could not tell “styled” from “lost”.
    const style = ids.styleId ? this.resources.objectStylesById.get(ids.styleId) : undefined;
    if (style) {
      if (!jsonFill && object.fill == null && !ids.fillId && style.fillId) {
        this._applyFillRef(object, style.fillId, 'styleFillId');
      }
      if (!jsonOutline && !object.stroke && !ids.outlineId && style.outlineId) {
        this._applyOutlineRef(object, style.outlineId, 'styleOutlineId');
      }
    }
  }

  /**
   * Paint an object from a `fild` record, whether the reference came from
   * the object itself (`fillId`) or from its object style (`styleFillId`).
   *
   * @private
   * @param {CdrObject} object
   * @param {number} fillId
   * @param {'fillId'|'styleFillId'} refKey provenance recorded in `styleRefs`
   * @returns {'resolved'|'empty'|'unresolved'|'unsupported'}
   */
  _applyFillRef(object, fillId, refKey) {
    const style = this.resources.fillStylesById.get(fillId);
    if (style?.pattern) {
      object.styleRefs = { ...object.styleRefs, [refKey]: fillId };
      const fillPattern = this._fillPatternFor(style.pattern);
      if (fillPattern) {
        object.fillPattern = fillPattern;
        // The background ink is the honest flat colour underneath the tile.
        if (style.color) object.fill = { ...style.color };
        return 'resolved';
      }
      // The record is understood but its tile is not in hand (a vector
      // pattern's CMX, a bitmap id this build cannot place): still a loss,
      // still counted.
      return 'unsupported';
    }
    if (style?.color || style?.gradient) {
      if (style.gradient) {
        // A fountain fill lives in the same style record: draw the ramp and
        // keep its first stop as the flat colour for exporters that cannot.
        const stops = style.gradient.stops;
        object.fillGradient = {
          angle: style.gradient.angle,
          from: stops[0]?.color ?? null,
          to: stops[stops.length - 1]?.color ?? null,
          stops: stops.map((stop) => ({ offset: stop.offset, color: stop.color })),
        };
        object.fill = object.fillGradient.from ?? { ...style.color };
      } else {
        object.fill = { ...style.color };
      }
      object.styleRefs = { ...object.styleRefs, [refKey]: fillId };
      return 'resolved';
    }
    if (style) {
      object.styleRefs = { ...object.styleRefs, [refKey]: fillId };
      // A record that carries a fill we do not decode yet (pattern type 7,
      // bitmap types 9/10 — see `readFild` upstream) is not "no fill": the
      // object loses its appearance, and the count must say so.
      if (style.fillType) return 'unsupported';
      // A record that exists but declares "no fill": not a loss.
      return 'empty';
    }
    return 'unresolved';
  }

  /**
   * Give an object its outline from an `outl` record (`outlineId` on the
   * object itself, `styleOutlineId` through its object style).
   *
   * @private
   * @param {CdrObject} object
   * @param {number} outlineId
   * @param {'outlineId'|'styleOutlineId'} refKey provenance recorded in `styleRefs`
   * @returns {'resolved'|'empty'|'unresolved'}
   */
  _applyOutlineRef(object, outlineId, refKey) {
    const style = this.resources.outlineStylesById.get(outlineId);
    if (style?.widthRaw) {
      object.stroke = {
        color: style.color ?? null,
        widthPt: style.widthPt,
        widthMm: style.widthPt !== null ? (style.widthPt * 25.4) / 72 : null,
        caps: style.caps ?? null,
        join: style.join ?? null,
        miterLimit: style.miterLimit ?? null,
      };
      object.styleRefs = { ...object.styleRefs, [refKey]: outlineId };
      return 'resolved';
    }
    if (style) {
      object.styleRefs = { ...object.styleRefs, [refKey]: outlineId };
      return 'empty';
    }
    return 'unresolved';
  }

  /**
   * @private
   * @param {import('../riff.js').RiffChunk} node
   * @param {string} name
   * @returns {number|null}
   */
  _immediateValue(node, name) {
    for (const chunk of node.walk()) {
      if (chunk.name !== name) continue;
      const entry = this._indirections.get(chunk.offset);
      if (entry?.record.isImmediate) return entry.record.offset >>> 0;
      if (chunk.kind === 'leaf' && chunk.size >= 4) {
        const bytes = this.rootRiff.bytes;
        return (
          (bytes[chunk.dataOffset] |
            (bytes[chunk.dataOffset + 1] << 8) |
            (bytes[chunk.dataOffset + 2] << 16) |
            (bytes[chunk.dataOffset + 3] << 24)) >>>
          0
        );
      }
    }
    return null;
  }

  /**
   * Text style from the document `stlt` records for an object's `spnd`
   * index (`records[spnd % count]` — see `decodeStltTextStyles`).
   *
   * @private
   * @param {number|null} spnd
   * @returns {{fontSizePt: number, bold: boolean, italic: boolean}|null}
   */
  _textStyleForSpnd(spnd) {
    if (!spnd || !this.rootRiff) return null;
    if (this._stltTextStyles === undefined) {
      this._stltTextStyles = null;
      for (const chunk of this.rootRiff.chunks()) {
        let payload = null;
        if (chunk.isList && chunk.form === 'stlt') {
          const bytes = this.rootRiff.bytes;
          const start = chunk.dataOffset ?? 0;
          const end = Math.min(bytes.length, start + Math.max(0, chunk.size ?? 0));
          payload = bytes.subarray(start, end);
        } else if (chunk.name === 'stlt') {
          const entry = this._indirections.get(chunk.offset);
          if (!entry?.target.path) continue;
          const stream = this.archive.streamByPath(entry.target.path);
          if (!stream) continue;
          payload = stream.subarray(entry.record.offset, entry.record.end);
        } else {
          continue;
        }
        try {
          const styles = decodeStltTextStyles(payload);
          if (styles.length >= 2) {
            this._stltTextStyles = styles;
            break;
          }
        } catch {
          /* keep looking */
        }
      }
    }
    const styles = this._stltTextStyles;
    if (!styles) return null;
    return styles[spnd % styles.length] ?? null;
  }

  /**
   * @private
   * @returns {number|null}
   */
  _documentFontSizePt() {
    for (const chunk of this.rootRiff.root.walk()) {
      if (chunk.name !== 'stlt') continue;
      const entry = this._indirections.get(chunk.offset);
      if (!entry?.target.path) continue;
      const stream = this.archive.streamByPath(entry.target.path);
      if (!stream) continue;
      try {
        const payload = stream.subarray(entry.record.offset, entry.record.end);
        const decoded = decodeStlt(payload);
        if (decoded.fontSizePt) return decoded.fontSizePt;
      } catch {
        /* ignore */
      }
    }
    return null;
  }

  /**
   * Collect untyped leaf chunks (recursively, skipping nested drawables).
   *
   * @private
   */
  _collectUnknown(node, payloadFor, refFor, consumed) {
    /** @type {object[]} */
    const out = [];
    const visit = (parent, prefix, skipDrawables) => {
      for (const child of parent.children) {
        if (child.isList) {
          if (isDrawableNode(child) || (skipDrawables && ['gobj', 'layr'].includes(child.form))) continue;
          visit(child, prefix ? `${prefix}/${child.form}` : child.form, false);
          continue;
        }
        const name = child.name;
        if (!name || consumed.has(name)) continue;
        const path = prefix ? `${prefix}/${name}` : name;
        const ref = refFor(child);
        out.push({
          name,
          path,
          form: child.form,
          size: ref ? ref.size : child.dataLength,
          ...(ref ? { stream: ref.stream, offset: ref.offset } : { offset: child.dataOffset }),
        });
      }
    };
    visit(node, '', true);
    return out;
  }
}

/**
 * Linked groups (`lnkg`) can also be layer descriptors. Only treat one as
 * a drawable when it directly contains a drawable; descriptor-only lists
 * must not create phantom objects. libcdr also treats lnkg as a group.
 * @param {import('../riff.js').RiffChunk} node
 * @returns {boolean}
 */
function isDrawableNode(node) {
  if (!node.isList) return false;
  if (node.form === 'obj' || node.form === 'grp') return true;
  return node.form === 'lnkg' && node.children.some(isDrawableNode);
}

/**
 * All chunks belonging to a single `LIST obj` / `LIST grp`, excluding nested
 * child objects (`LIST obj` / `LIST grp` deeper in the tree).
 *
 * @param {import('../riff.js').RiffChunk} node
 * @returns {import('../riff.js').RiffChunk[]}
 */
function ownScopeChunks(node) {
  /** @type {import('../riff.js').RiffChunk[]} */
  const out = [];
  const visit = (current) => {
    for (const child of current.children) {
      if (isDrawableNode(child)) continue;
      out.push(child);
      if (child.isList) visit(child);
    }
  };
  visit(node);
  return out;
}

/**
 * Heuristic layer-name extraction.
 *
 * Layer names are plain UTF-16LE strings stored near the end of the layer's
 * `loda` payload, sometimes at an odd byte offset. Misaligned reads produce CJK
 * lookalikes, so candidates are filtered and scored (strings with a space or a
 * Cyrillic/Latin letter win).
 *
 * @param {Uint8Array} payload
 * @returns {string|null}
 */
function pickLayerName(payload) {
  const junk = /[\u0500-\u052f\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;
  /** @type {{text: string, score: number, offset: number}[]} */
  const candidates = [];
  for (const entry of extractUtf16StringsAnyParity(payload, 2)) {
    const text = entry.text.trim();
    if (text.length < 2 || text.length > 48) continue;
    if (junk.test(text)) continue;
    if (!/^[\p{L}\p{N} .,'()_+-]+$/u.test(text)) continue;
    if (!/\p{L}/u.test(text)) continue;
    const letters = [...text].filter((ch) => /\p{L}/u.test(ch)).length;
    if (letters < 2) continue;
    let score = letters;
    if (/\s/.test(text)) score += 3;
    if (/[A-Za-z\u0400-\u04ff]/.test(text)) score += 3;
    candidates.push({ text, score, offset: entry.offset });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score || b.offset - a.offset);
  return candidates[0].text;
}

/**
 * @param {object} geometry
 * @returns {object|null}
 */
/**
 * Geometric path extents in page units, excluding stroke. A cubic's extrema
 * occur at its endpoints or at roots of its derivative after the transform.
 * Unlike control-hull bounds or sampling, these also capture narrow extrema.
 *
 * @param {{op: string, x?: number, y?: number, c1x?: number, c1y?: number,
 *   c2x?: number, c2y?: number}[]} commands
 * @param {{xx: number, xy: number, tx: number, yx: number, yy: number, ty: number}} matrix
 * @returns {{x1: number, y1: number, x2: number, y2: number}|null}
 */
function curveExtents(commands, matrix) {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  const map = (x, y) => ({ x: matrix.xx * x + matrix.xy * y + matrix.tx,
    y: matrix.yx * x + matrix.yy * y + matrix.ty });
  const add = (p) => {
    x1 = Math.min(x1, p.x); y1 = Math.min(y1, p.y);
    x2 = Math.max(x2, p.x); y2 = Math.max(y2, p.y);
  };
  // Derivative / 3: a*t² + b*t + c. Scaling the near-zero test avoids
  // treating a nearly linear derivative as an unstable quadratic.
  const roots = (p0, p1, p2, p3) => {
    const a = -p0 + 3 * p1 - 3 * p2 + p3;
    const b = 2 * (p0 - 2 * p1 + p2);
    const c = p1 - p0;
    const epsilon = 1e-12 * Math.max(1, Math.abs(a), Math.abs(b), Math.abs(c));
    if (Math.abs(a) <= epsilon) return Math.abs(b) <= epsilon ? [] : [-c / b];
    const discriminant = b * b - 4 * a * c;
    if (discriminant < 0) return [];
    const square = Math.sqrt(discriminant);
    // This form avoids cancellation in one root; the other follows from c/a.
    const q = -0.5 * (b + (b >= 0 ? square : -square));
    return q === 0 ? [-b / (2 * a)] : [q / a, c / q];
  };
  let last = map(0, 0);
  for (const command of commands) {
    if (command.op === 'move' || command.op === 'line') {
      last = map(command.x, command.y);
      add(last);
    } else if (command.op === 'cubic') {
      const p0 = last;
      const p1 = map(command.c1x, command.c1y);
      const p2 = map(command.c2x, command.c2y);
      const p3 = map(command.x, command.y);
      add(p0); add(p3);
      for (const t of [...roots(p0.x, p1.x, p2.x, p3.x), ...roots(p0.y, p1.y, p2.y, p3.y)]) {
        if (!(t > 0 && t < 1)) continue;
        const u = 1 - t;
        add({ x: u ** 3 * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t ** 3 * p3.x,
          y: u ** 3 * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t ** 3 * p3.y });
      }
      last = p3;
    }
  }
  if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) return null;
  return { x1, y1, x2, y2 };
}

function summarizeGeometry(geometry) {
  if (!geometry) return null;
  // Summaries intentionally omit the full path, but must retain provenance:
  // consumers of JSON otherwise cannot locate the approximated objects.
  const fallback = {
    ...(geometry.fittedOrigin ? { fittedOrigin: { ...geometry.fittedOrigin } } : {}),
    ...(geometry.fittedToBox ? { fittedToBox: true } : {}),
    ...(geometry.synthesized ? { synthesized: true } : {}),
    ...(geometry.fromTwoPointPath ? { fromTwoPointPath: true } : {}),
  };
  if (geometry.type === 'path') {
    return {
      type: 'path',
      pointCount: geometry.pointCount,
      closed: geometry.closed,
      hasBezier: geometry.hasBezier,
      commands: geometry.commands?.length ?? 0,
      ...fallback,
    };
  }
  if (geometry.type === 'rectangle') {
    return { type: 'rectangle', width: geometry.width, height: geometry.height, cornerRadius: geometry.cornerRadius, ...fallback };
  }
  if (geometry.type === 'ellipse') {
    return { type: 'ellipse', rx: geometry.rx, ry: geometry.ry, ...fallback };
  }
  return geometry;
}
