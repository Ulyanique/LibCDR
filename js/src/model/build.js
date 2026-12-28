/**
 * Building documents from primitives.
 *
 * The library does not synthesise `loda` blobs from scratch — the layout is too
 * rich and too speculative for that. Instead this module **clones** objects that
 * CorelDRAW itself wrote in a template document, then patches the verified
 * fields:
 *
 * ```text
 * template.cdr                       new document
 *   LIST page                         LIST page
 *     LIST layr                         LIST layr
 *       LIST grp  ── remove ──►          LIST obj   ← cloned + patched
 *         LIST obj (rect)                  LIST obj
 *         LIST obj (ellipse)
 * ```
 *
 * Only three things move:
 *
 * 1. new payloads are appended to the existing data stream (`page1.dat`), so the
 *    container's ZIP entries keep their names and order;
 * 2. a new 16-byte descriptor is written for each payload — descriptors hold
 *    stream id + offset + size, so appending never invalidates the old ones;
 * 3. `root.dat` is rebuilt with the new object subtrees (see
 *    {@link import('../riff-writer.js')}), because chunk sizes change.
 *
 * Everything else — styles, layers, page setup, master page — is carried over
 * byte for byte, and every produced payload is re-decoded before it is used.
 *
 * Confidence: the descriptor / `bbox` / `obbx` / `trfd` semantics are
 * `verified`; the reconstruction itself has not been opened in CorelDRAW, so the
 * API is marked experimental.
 *
 * @module model/build
 */

import { EditError } from '../errors.js';
import { CdrDocument } from './document.js';
import { toRiffNode, serializeRiff, leafNode, listNode } from '../riff-writer.js';
import { decodeLoda, extractInlineJson } from '../payload/loda.js';
import { cmykToRgb } from '../payload/common.js';
import {
  applyAppearance,
  assertConsistent,
  patchLodaGeometry,
  rewriteLodaJson,
} from '../payload/loda-write.js';
import { buildPathLoda } from '../payload/loda-path.js';

/** Page units per millimetre (verified across the corpus). */
export const UNITS_PER_MM_BUILD = 10_000;

/**
 * @typedef {object} GradientPaint
 * @property {number} angleDeg front of the colour ramp in page space, degrees
 *   counter-clockwise from +X
 * @property {[number, number, number]} from RGB 0..255 at offset 0
 * @property {[number, number, number]} to RGB 0..255 at offset 1
 */

/**
 * A primitive to place on the page.
 *
 * @typedef {object} ShapeSpec
 * @property {'rectangle'|'ellipse'|'path'} kind
 * @property {{x: number, y: number, width: number, height: number}} box
 *   millimetres; `y` is the **bottom** edge in page coordinates, the same Y-up
 *   convention the document graph uses
 * @property {[number, number, number]|null} [fill] RGB 0..255, `null` = no fill
 * @property {GradientPaint} [fillGradient] two-stop linear gradient; wins over
 *   `fill` and is stored as a Corel fountain fill (`type "2"`)
 * @property {[number, number, number]|null} [stroke] RGB 0..255
 * @property {number} [strokeWidthMm]
 * @property {number} [strokeCap] 0 butt, 1 round, 2 square
 * @property {number} [strokeJoin] 0 miter, 1 round, 2 bevel
 * @property {number} [miterLimit]
 * @property {number} [cornerRadiusMm] rectangles only
 * @property {number} [rotationDeg] counter-clockwise rotation in page space;
 *   `box` stays the axis-aligned box of the **rotated** shape
 * @property {{width: number, height: number}} [size] untransformed size in mm,
 *   defaults to the size of `box`; needed when `rotationDeg` is set
 * @property {{x: number, y: number}[]} [points] absolute page mm, `kind: 'path'`
 * @property {{points: {x: number, y: number}[], closed?: boolean}[]} [contours]
 *   subpaths of one path object; takes precedence over `points`
 * @property {boolean} [closed] path only
 */

/**
 * @typedef {object} BuildResult
 * @property {Uint8Array} bytes the new `.cdr`
 * @property {number} pageIndex
 * @property {string[]} warnings
 * @property {{kind: string, boxMm: object, streamId: number, offset: number, size: number}[]} placed
 */

/**
 * Convert RGB (0..255) to CMYK (0..255), the model the templates store.
 *
 * The naive `255(1-c)(1-k)` inverse is *device* CMYK: it says nothing about how
 * the ink actually prints, so a CSS blue of `#2f5bea` came back as `#4571a5`
 * when the document was read again — the round trip lost a third of the
 * saturation. This routine inverts the calibrated press model instead
 * ({@link cmykToRgb}): the four channels are searched so that the *rendered*
 * colour lands on the requested RGB, exactly the way CorelDRAW converts a
 * colour into the document space.
 *
 * Two rules keep the recipes printable and predictable:
 *
 * - neutrals (`max − min ≤ 8`) print with black ink alone, so `#000000` stays
 *   `K 100` and greys stay on the K ramp rather than becoming a rich mix;
 * - chromatic colours start from the naive recipe and refine it, keeping the
 *   result close to what a designer would write by hand, and the ink that
 *   cannot reach the target (the press gamut is smaller than sRGB) is clipped
 *   to the nearest printable colour.
 *
 * @param {number[]} rgb three channels, 0..255
 * @returns {[number, number, number, number]}
 */
export function rgbToCmyk255(rgb) {
  const [r, g, b] = rgb.map((value) => Math.max(0, Math.min(255, Math.round(value))));
  const key = `${r},${g},${b}`;
  const cached = CMYK_CACHE.get(key);
  if (cached) {
    return /** @type {[number, number, number, number]} */ ([...cached]);
  }

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const target = [r, g, b];

  // Neutrals print with black ink alone: `#000000` stays K 100 and greys stay
  // on the K ramp instead of turning into a rich mix of four inks. When the
  // target is darker than the K ramp can go, the search below takes over and
  // the colour becomes a rich black — which is what it takes to reach it.
  const neutral = max - min <= 8;
  const greyK = neutral ? searchBlack(r) : -1;
  if (neutral && (greyK === 255 || rendersTo(0, 0, 0, greyK, target) <= 3)) {
    return [0, 0, 0, greyK];
  }

  const miss = (c, m, y, k) => {
    const out = cmykToRgb({ space: 'cmyk', c, m, y, k });
    return Math.max(
      Math.abs(out.r - target[0]),
      Math.abs(out.g - target[1]),
      Math.abs(out.b - target[2]),
    );
  };

  // Several starting points: the device recipe, the same without black, black
  // only, and bare paper. Each descends to a local minimum; the winner is the
  // closest one, and among recipes that are visually tied we keep the simplest
  // (fewest inks, then least ink) — the one a prepress operator would write.
  const kDevice = Math.round((1 - max / 255) * 255);
  const device = (k) => {
    if (k >= 255) return [0, 0, 0, 255];
    const scale = 255 / (255 - k);
    return [
      clampChannel((255 - r - k) * scale),
      clampChannel((255 - g - k) * scale),
      clampChannel((255 - b - k) * scale),
      k,
    ];
  };
  /** @type {[number, number, number, number][]} */
  const candidates = [];
  for (const seed of [device(kDevice), device(0), [0, 0, 0, 0], [0, 0, 0, kDevice]]) {
    // Keep the seed itself: the plain device recipe is often within a level of
    // the optimum and is the one a human would write.
    candidates.push(/** @type {[number, number, number, number]} */ (seed.map(clampChannel)));
    candidates.push(descend(seed, miss, target));
  }

  let bestError = Infinity;
  for (const candidate of candidates) {
    bestError = Math.min(bestError, miss(candidate[0], candidate[1], candidate[2], candidate[3]));
  }
  const tied = candidates.filter(
    (candidate) => miss(candidate[0], candidate[1], candidate[2], candidate[3]) <= bestError + 3,
  );
  tied.sort((left, right) => {
    const inks = (ink) => ink.slice(0, 3).filter((value) => value > 0).length + (ink[3] > 0 ? 1 : 0);
    const sum = (ink) => ink[0] + ink[1] + ink[2] + ink[3];
    return inks(left) - inks(right) || sum(left) - sum(right);
  });
  const result = /** @type {[number, number, number, number]} */ (tied[0] ?? [0, 0, 0, 0]);
  if (CMYK_CACHE.size > 512) CMYK_CACHE.clear();
  CMYK_CACHE.set(key, [...result]);
  return result;
}

/**
 * The search costs a millisecond, and documents repeat their palette, so the
 * answers are memoised. Cleared wholesale once it grows past 512 colours.
 *
 * @type {Map<string, number[]>}
 */
const CMYK_CACHE = new Map();

/**
 * Coordinate descent on C, M, Y and K with a shrinking step.
 *
 * @param {number[]} start
 * @param {(c: number, m: number, y: number, k: number) => number} miss
 *   largest channel error of a recipe, 0..255
 * @param {number[]} target
 * @returns {[number, number, number, number]}
 */
function descend(start, miss, target) {
  const cost = (c, m, y, k) => {
    const error = miss(c, m, y, k);
    // A gentle ink term steers equal-error recipes towards less ink.
    return error * error + 0.01 * (c + m + y + k);
  };
  let best = start.map(clampChannel);
  let bestCost = cost(best[0], best[1], best[2], best[3]);
  let step = 64;
  while (step >= 1) {
    let improved = false;
    for (let axis = 0; axis < 4; axis += 1) {
      for (const direction of [1, -1]) {
        const candidate = [...best];
        candidate[axis] = clampChannel(candidate[axis] + direction * step);
        if (candidate[axis] === best[axis]) continue;
        const value = cost(candidate[0], candidate[1], candidate[2], candidate[3]);
        if (value < bestCost - 1e-9) {
          best = candidate;
          bestCost = value;
          improved = true;
        }
      }
    }
    if (!improved) step = step === 1 ? 0 : Math.ceil(step / 2);
  }
  return /** @type {[number, number, number, number]} */ (best);
}

/**
 * Largest channel error of a recipe against an RGB target.
 *
 * @param {number} c
 * @param {number} m
 * @param {number} y
 * @param {number} k
 * @param {number[]} target
 * @returns {number} 0..255
 */
function rendersTo(c, m, y, k, target) {
  const out = cmykToRgb({ space: 'cmyk', c, m, y, k });
  return Math.max(
    Math.abs(out.r - target[0]),
    Math.abs(out.g - target[1]),
    Math.abs(out.b - target[2]),
  );
}

/**
 * @param {number} value
 * @returns {number}
 */
function clampChannel(value) {
  return Math.max(0, Math.min(255, Math.round(value)));
}

/**
 * Black ink that renders closest to a neutral RGB triple.
 *
 * `cmykToRgb` darkens monotonically with K, so a binary search over 0..255 is
 * exact and cannot wander into a coloured recipe.
 *
 * @param {number} rgb target value, 0..255
 * @returns {number} K channel, 0..255
 */
function searchBlack(rgb) {
  let low = 0;
  let high = 255;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const { r } = cmykToRgb({ space: 'cmyk', c: 0, m: 0, y: 0, k: mid });
    if (r > rgb) low = mid;
    else high = mid - 1;
  }
  const at = cmykToRgb({ space: 'cmyk', c: 0, m: 0, y: 0, k: low });
  const above = Math.min(255, low + 1);
  const beyond = cmykToRgb({ space: 'cmyk', c: 0, m: 0, y: 0, k: above });
  return Math.abs(beyond.r - rgb) < Math.abs(at.r - rgb) ? above : low;
}

/**
 * @param {number} mm
 * @returns {number}
 */
function raw(mm) {
  return Math.round(mm * UNITS_PER_MM_BUILD);
}

/**
 * Drop floating-point noise so a 90° rotation stores exact zeros.
 *
 * @param {number} value
 * @returns {number}
 */
function clean(value) {
  return Math.abs(value) < 1e-12 ? 0 : value;
}

/**
 * Axis-aligned extents of the **local** template outline after a linear map.
 *
 * The cloned geometry sits below its origin (`x ∈ [0, w]`, `y ∈ [-h, 0]`), so
 * the identity map yields `minY = -h`. For an ellipse the extents are computed
 * analytically (`√((a·rx)² + (c·ry)²)`), because rotating the bounding rectangle
 * would overstate the drawn ellipse.
 *
 * @param {'rectangle'|'ellipse'} kind
 * @param {number} width mm
 * @param {number} height mm
 * @param {{xx: number, xy: number, yx: number, yy: number}} linear
 * @returns {{minX: number, minY: number, maxX: number, maxY: number}} millimetres
 */
export function rotatedExtents(kind, width, height, linear) {
  if (kind === 'ellipse') {
    const rx = width / 2;
    const ry = height / 2;
    const cx = width / 2;
    const cy = -height / 2;
    const centerX = linear.xx * cx + linear.xy * cy;
    const centerY = linear.yx * cx + linear.yy * cy;
    const halfX = Math.hypot(linear.xx * rx, linear.xy * ry);
    const halfY = Math.hypot(linear.yx * rx, linear.yy * ry);
    return {
      minX: centerX - halfX,
      maxX: centerX + halfX,
      minY: centerY - halfY,
      maxY: centerY + halfY,
    };
  }
  const corners = [
    [0, 0],
    [width, 0],
    [width, -height],
    [0, -height],
  ];
  const xs = corners.map(([x, y]) => linear.xx * x + linear.xy * y);
  const ys = corners.map(([x, y]) => linear.yx * x + linear.yy * y);
  return {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minY: Math.min(...ys),
    maxY: Math.max(...ys),
  };
}

/**
 * @param {import('../riff-writer.js').RiffNode} node
 * @returns {import('../riff-writer.js').RiffNode}
 */
function cloneNode(node) {
  return {
    id: node.id,
    formType: node.formType ?? null,
    ...(node.children
      ? { children: node.children.map((child) => cloneNode(child)) }
      : { payload: node.payload ? Uint8Array.from(node.payload) : new Uint8Array(0) }),
  };
}

/**
 * @param {import('../riff-writer.js').RiffNode} node
 * @param {string} form e.g. `'layr'`; `null` matches any form type
 * @param {string} [id]
 * @returns {import('../riff-writer.js').RiffNode[]}
 */
function findNodes(node, form, id = 'LIST') {
  /** @type {import('../riff-writer.js').RiffNode[]} */
  const out = [];
  /** @param {import('../riff-writer.js').RiffNode} current */
  const visit = (current) => {
    if (current.id.trim() === id && (current.formType?.trim() ?? null) === form) out.push(current);
    for (const child of current.children ?? []) visit(child);
  };
  visit(node);
  return out;
}

/**
 * @param {import('../riff-writer.js').RiffNode} node
 * @param {string} id
 * @returns {import('../riff-writer.js').RiffNode|undefined}
 */
function childWithId(node, id) {
  return (node.children ?? []).find((child) => child.id.trim() === id);
}

/**
 * Read a 16-byte descriptor payload.
 *
 * @param {Uint8Array} payload
 * @returns {{streamId: number, size: number, offset: number, reserved: number}}
 */
function descriptorOf(payload) {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    streamId: view.getUint32(0, true),
    size: view.getUint32(4, true),
    offset: view.getUint32(8, true),
    reserved: view.getUint32(12, true),
  };
}

/**
 * @param {number} streamId
 * @param {number} size
 * @param {number} offset
 * @returns {Uint8Array}
 */
function descriptorBytes(streamId, size, offset) {
  const out = new Uint8Array(16);
  const view = new DataView(out.buffer);
  view.setUint32(0, streamId, true);
  view.setUint32(4, size, true);
  view.setUint32(8, offset, true);
  view.setUint32(12, 0, true);
  return out;
}

/**
 * A GUID-like 16-byte identifier (the corpus uses v4 UUIDs in `spid`).
 *
 * @param {number} seed
 * @returns {Uint8Array}
 */
function guidBytes(seed) {
  const out = new Uint8Array(16);
  let state = (0x9e3779b1 ^ (seed * 2654435761)) >>> 0;
  for (let i = 0; i < 16; i += 1) {
    state = (state * 1664525 + 1013904223) >>> 0;
    out[i] = (state >>> 24) & 0xff;
  }
  out[6] = (out[6] & 0x0f) | 0x40; // version 4
  out[8] = (out[8] & 0x3f) | 0x80; // variant 1
  return out;
}

/**
 * Build a document that contains exactly the given primitives on the last page.
 *
 * @param {Uint8Array} templateBytes a Corel-authored document that already has
 *   rectangle and/or ellipse objects with inline colours
 * @param {ShapeSpec[]} shapes
 * @param {{templateDocuments?: Uint8Array[]}} [options]
 *   `templateDocuments` supplies extra source documents whose objects can be
 *   cloned too — a document with path (polyline) objects is needed for
 *   `kind: 'path'`.
 * @returns {BuildResult}
 */
export function buildShapeDocument(templateBytes, shapes, options = {}) {
  if (!Array.isArray(shapes) || shapes.length === 0) {
    throw new EditError('buildShapeDocument needs at least one shape');
  }
  const doc = CdrDocument.open(templateBytes);
  const archive = doc.archive;
  const riff = archive.riff();
  const rootNode = toRiffNode(riff.root, riff.bytes);
  // This builder rewrites the target tree using serializeRiff (which writes
  // zero padding). Refuse templates whose source tree cannot survive that
  // exact operation; RIFF warnings alone do not cover every possible loss.
  const rebuiltTemplate = serializeRiff(rootNode);
  if (rebuiltTemplate.length !== riff.bytes.length || rebuiltTemplate.some((byte, index) => byte !== riff.bytes[index])) {
    throw new EditError('cannot rebuild template RIFF without changing source bytes; tree may be incomplete, indexed, or contain nonzero padding');
  }

  /** @type {string[]} */
  const warnings = [];

  const pages = findNodes(rootNode, 'page');
  if (pages.length === 0) throw new EditError('template has no LIST page');
  const page = pages[pages.length - 1]; // master page comes first in the corpus
  const gobj = findNodes(page, 'gobj')[0];
  if (!gobj) throw new EditError('template page has no LIST gobj');

  /** @type {import('../riff-writer.js').RiffNode|undefined} */
  let layer;
  for (const candidate of findNodes(gobj, 'layr')) {
    if (findNodes(candidate, 'obj').length > 0 || findNodes(candidate, 'grp').length > 0) {
      layer = candidate;
      break;
    }
  }
  if (!layer) throw new EditError('template page has no layer with objects');

  // Collect the template objects (rect / ellipse / path) with real inline
  // colours. The main template supplies geometry templates; extra documents
  // (see `options.templateDocuments`) supply kinds the main one lacks.
  /** @typedef {{name: string, streamId: number, loda: Uint8Array, ftil: Uint8Array|null, trfd: Uint8Array, obbxSize: number, flgs: Uint8Array}} Clonable */
  /** @type {Map<string, Clonable>} */
  const templates = new Map();
  /** @type {Map<string, number>} stream id in the *target* archive, per kind */
  const sourceStreams = new Map();

  /**
   * @param {import('../riff-writer.js').RiffNode} node
   * @param {import('../container/zcf.js').CdrArchive} sourceArchive
   * @param {Map<string, Clonable>} into
   * @returns {void}
   */
  const collect = (node, sourceArchive, into) => {
    for (const obj of findNodes(node, 'obj')) {
      const lgob = findNodes(obj, 'lgob')[0];
      const lodaNode = lgob && childWithId(lgob, 'loda');
      if (!lodaNode?.payload) continue;
      const record = descriptorOf(lodaNode.payload);
      const stream = sourceArchive.streamByBasename(sourceArchive.dataFileList[record.streamId]);
      if (!stream) continue;
      const payload = stream.subarray(record.offset, record.offset + record.size);
      const decoded = decodeLoda(payload);
      const kind = decoded.objectKind;
      if (kind !== 'rectangle' && kind !== 'ellipse' && kind !== 'path') continue;
      if (!into.has(kind) && decoded.inlineJson?.fill?.primaryColor) {
        const trfl = findNodes(lgob, 'trfl')[0];
        const trfdNode = trfl && childWithId(trfl, 'trfd');
        const ftilNode = childWithId(lgob, 'ftil');
        /** @param {import('../riff-writer.js').RiffNode|undefined} owner */
        const readPayload = (owner) => {
          if (!owner?.payload) return null;
          const desc = descriptorOf(owner.payload);
          const source = sourceArchive.streamByBasename(sourceArchive.dataFileList[desc.streamId]);
          if (!source) return null;
          return source.subarray(desc.offset, desc.offset + desc.size);
        };
        const obbxNode = childWithId(obj, 'obbx');
        const flgsNode = childWithId(obj, 'flgs');
        if (!trfdNode?.payload) continue;
        into.set(kind, {
          name: kind,
          streamId: record.streamId,
          loda: Uint8Array.from(payload),
          ftil: readPayload(ftilNode),
          trfd: /** @type {Uint8Array} */ (readPayload(trfdNode)),
          obbxSize: obbxNode?.payload ? descriptorOf(obbxNode.payload).size : 32,
          flgs: flgsNode?.payload ? Uint8Array.from(flgsNode.payload) : new Uint8Array(16),
        });
      }
    }
  };

  collect(rootNode, archive, templates);
  for (const [kind, template] of templates) sourceStreams.set(kind, template.streamId);

  for (const extra of options.templateDocuments ?? []) {
    const extraDoc = CdrDocument.open(extra);
    const extraRiff = extraDoc.archive.riff();
    const extraRoot = toRiffNode(extraRiff.root, extraRiff.bytes);
    /** @type {Map<string, Clonable>} */
    const extraTemplates = new Map();
    collect(extraRoot, extraDoc.archive, extraTemplates);
    for (const [kind, template] of extraTemplates) {
      if (templates.has(kind)) continue;
      templates.set(kind, template);
      warnings.push(`${kind} template taken from a separate document`);
    }
  }

  const needed = new Set(shapes.map((shape) => shape.kind));
  for (const kind of needed) {
    if (!templates.has(kind)) {
      throw new EditError(`template has no ${kind} object with an inline fill to clone`);
    }
  }

  // The stream that will receive every new payload (always from the main
  // template, so its descriptor ids stay valid for this archive).
  const mainKind = [...templates.keys()].find((kind) => sourceStreams.has(kind)) ?? [...templates.keys()][0];
  const targetStreamId = templates.get(mainKind).streamId;
  const streamPath = `content/data/${archive.dataFileList[targetStreamId]}`;
  const baseStream = archive.streamByPath(streamPath);
  if (!baseStream) throw new EditError(`template stream ${streamPath} is missing`);
  /** @type {Uint8Array[]} */
  const appended = [];
  let cursor = baseStream.length;
  if (cursor % 4 !== 0) {
    const pad = new Uint8Array(4 - (cursor % 4));
    appended.push(pad);
    cursor += pad.length;
  }

  // Remove the template's own objects from the content layer.
  layer.children = (layer.children ?? []).filter((child) => {
    const form = child.formType?.trim();
    return form !== 'obj' && form !== 'grp';
  });

  /** @type {BuildResult['placed']} */
  const placed = [];
  // Which outline fields the template objects actually carry. A template whose
  // inline JSON has only `color` / `width` cannot store caps or joins, and
  // saying so once beats silently drawing butt caps.
  /** @type {Map<string, {caps: boolean, join: boolean}>} */
  const outlineFields = new Map();
  const warnedOutline = new Set();
  let nextUsdn = 1;
  let guidSeed = 1;

  // A gradient turns the flat colour into a fountain fill (`type "2"`): the
  // two stops land in `primaryColor` / `secondaryColor`, the ramp direction in
  // `angle`.
  /**
   * @param {GradientPaint} gradient
   * @returns {import('../payload/loda-write.js').FountainPaint}
   */
  const fountainPaint = (gradient) => ({
    type: 'fountain',
    angleDeg: gradient.angleDeg,
    from: rgbToCmyk255(gradient.from),
    to: rgbToCmyk255(gradient.to),
  });

  /**
   * Append a payload and return a descriptor leaf for it.
   *
   * @param {string} id
   * @param {Uint8Array} payload
   * @returns {import('../riff-writer.js').RiffNode}
   */
  const appendPayload = (id, payload) => {
    const offset = cursor;
    appended.push(payload);
    cursor += payload.length;
    return leafNode(id, descriptorBytes(targetStreamId, payload.length, offset));
  };

  for (const shape of shapes) {
    const template = templates.get(shape.kind);
    if (!template) throw new EditError(`no template for ${shape.kind}`);

    const fillCmyk = shape.fillGradient
      ? fountainPaint(shape.fillGradient)
      : shape.fill
        ? rgbToCmyk255(shape.fill)
        : null;
    const strokeCmyk = shape.stroke ? rgbToCmyk255(shape.stroke) : null;
    const widthRawMm = shape.strokeWidthMm
      ? Math.max(1, Math.round(shape.strokeWidthMm * UNITS_PER_MM_BUILD))
      : shape.stroke
        ? 1764
        : 0;
    if (shape.strokeCap !== undefined || shape.strokeJoin !== undefined) {
      if (!outlineFields.has(shape.kind)) {
        const outline = extractInlineJson(template.loda)?.json?.outline ?? {};
        const fields = {
          caps: Object.prototype.hasOwnProperty.call(outline, 'endCaps'),
          join: Object.prototype.hasOwnProperty.call(outline, 'joinType'),
        };
        outlineFields.set(shape.kind, fields);
      }
      const fields = /** @type {{caps: boolean, join: boolean}} */ (outlineFields.get(shape.kind));
      const missing =
        (shape.strokeCap !== undefined && !fields.caps) ||
        (shape.strokeJoin !== undefined && !fields.join);
      if (missing && !warnedOutline.has(shape.kind)) {
        warnedOutline.add(shape.kind);
        warnings.push(
          `${shape.kind} template does not store outline caps/joins: the stroke keeps butt caps and miter joins`,
        );
      }
    }
    const appearance = {
      fill: fillCmyk,
      outline: {
        color: strokeCmyk,
        widthRaw: widthRawMm,
        caps: shape.strokeCap,
        join: shape.strokeJoin,
        miterLimit: shape.miterLimit,
      },
    };

    /** @type {Uint8Array} */
    let loda;
    /** @type {{x: number, y: number, width: number, height: number}} */
    let box = shape.box;
    /** @type {{xx: number, xy: number, yx: number, yy: number, tx: number, ty: number}} */
    let matrix;

    if (shape.kind === 'path') {
      // Several subpaths are one object: the contour flags (`0x04` / `0x0C`)
      // separate them, and a reversed subpath is exactly what makes a hole.
      const contours = shape.contours?.length
        ? shape.contours
        : [{ points: shape.points ?? [], closed: Boolean(shape.closed) }];
      const points = contours.flatMap((contour) =>
        (contour.points ?? []).map((point) => ({
          x: raw(point.x),
          y: raw(point.y),
        })),
      );
      if (points.length < 2) throw new EditError('a path shape needs at least two points');
      const xs = points.map((point) => point.x);
      const ys = points.map((point) => point.y);
      const minX = Math.min(...xs);
      const minY = Math.min(...ys);
      const maxX = Math.max(...xs);
      const maxY = Math.max(...ys);
      if (maxX === minX && maxY === minY) {
        throw new EditError('a path shape needs a non-zero extent');
      }
      box = {
        x: minX / UNITS_PER_MM_BUILD,
        y: minY / UNITS_PER_MM_BUILD,
        width: (maxX - minX) / UNITS_PER_MM_BUILD,
        height: (maxY - minY) / UNITS_PER_MM_BUILD,
      };
      loda = buildPathLoda(template.loda, {
        contours: contours.map((contour) => ({
          points: (contour.points ?? []).map((point) => ({ x: raw(point.x), y: raw(point.y) })),
          closed: Boolean(contour.closed),
        })),
        appearance,
      });
      // Path points are absolute page coordinates; the matrix stays identity.
      matrix = { xx: 1, xy: 0, yx: 0, yy: 1, tx: 0, ty: 0 };
    } else {
      const size = shape.size ?? { width: shape.box.width, height: shape.box.height };
      const widthRaw = raw(size.width);
      const heightRaw = raw(size.height);
      if (widthRaw <= 0 || heightRaw <= 0) {
        throw new EditError(`zero-sized ${shape.kind} (${size.width} × ${size.height} mm)`);
      }
      // Corner radius is stored as a fraction of half the shorter side.
      const cornerRadius =
        shape.kind === 'rectangle' && shape.cornerRadiusMm
          ? Math.min(1, (2 * shape.cornerRadiusMm) / Math.min(size.width, size.height))
          : 0;
      loda = patchLodaGeometry(template.loda, {
        kind: shape.kind,
        width: widthRaw,
        height: heightRaw,
        cornerRadius,
      });
      loda = rewriteLodaJson(loda, (text) => applyAppearance(text, appearance));
      assertConsistent(template.loda, loda, {
        kind: shape.kind,
        width: widthRaw,
        height: heightRaw,
      });

      // The cloned geometry hangs *below* its own origin (rect y in [-h, 0],
      // ellipse likewise). Rotate it in page space, then shift the rotated
      // outline so its axis-aligned box is the requested one.
      const angle = ((shape.rotationDeg ?? 0) * Math.PI) / 180;
      const cos = clean(Math.cos(angle));
      const sin = clean(Math.sin(angle));
      const linear = { xx: cos, xy: -sin, yx: sin, yy: cos };
      const extents = rotatedExtents(shape.kind, size.width, size.height, linear);
      matrix = {
        ...linear,
        tx: raw(box.x) - Math.round(extents.minX * UNITS_PER_MM_BUILD),
        ty: raw(box.y) - Math.round(extents.minY * UNITS_PER_MM_BUILD),
      };
    }

    const x0 = raw(box.x);
    const y0 = raw(box.y);
    const x1 = raw(box.x + box.width);
    const y1 = raw(box.y + box.height);

    const bbox = new Uint8Array(16);
    const bboxView = new DataView(bbox.buffer);
    bboxView.setInt32(0, x0, true);
    bboxView.setInt32(4, y1, true);
    bboxView.setInt32(8, x1, true);
    bboxView.setInt32(12, y0, true);

    const obbx = new Uint8Array(template.obbxSize === 16 ? 16 : 32);
    for (let at = 0; at + 16 <= obbx.length; at += 16) obbx.set(bbox, at);

    const trfd = Uint8Array.from(template.trfd);
    const trfdView = new DataView(trfd.buffer);
    trfdView.setFloat64(0x28, matrix.xx, true);
    trfdView.setFloat64(0x30, matrix.xy, true);
    trfdView.setFloat64(0x38, matrix.tx, true);
    trfdView.setFloat64(0x40, matrix.yx, true);
    trfdView.setFloat64(0x48, matrix.yy, true);
    trfdView.setFloat64(0x50, matrix.ty, true);

    const lgobChildren = [
      appendPayload('loda', loda),
      ...(template.ftil ? [appendPayload('ftil', Uint8Array.from(template.ftil))] : []),
      listNode('LIST', [appendPayload('trfd', trfd)], 'trfl'),
    ];
    const usdn = new Uint8Array(16);
    new DataView(usdn.buffer).setUint32(0, 0xffffffff, true);
    new DataView(usdn.buffer).setUint32(4, 4, true);
    new DataView(usdn.buffer).setUint32(8, nextUsdn, true);
    nextUsdn += 1;

    const object = {
      id: 'LIST',
      formType: 'obj ',
      children: [
        leafNode('flgs', Uint8Array.from(template.flgs)),
        appendPayload('spid', guidBytes(guidSeed++)),
        appendPayload('bbox', bbox),
        appendPayload('obbx', obbx),
        leafNode('usdn', usdn),
        listNode('LIST', lgobChildren, 'lgob'),
      ],
    };
    layer.children = layer.children ?? [];
    layer.children.push(object);
    placed.push({
      kind: shape.kind,
      boxMm: box,
      streamId: targetStreamId,
      offset: cursor,
      size: loda.length,
    });
  }

  // Assemble the data stream and the rebuilt root.
  const totalLength = cursor;
  const stream = new Uint8Array(totalLength);
  stream.set(baseStream, 0);
  let at = baseStream.length;
  for (const part of appended) {
    stream.set(part, at);
    at += part.length;
  }
  archive.replaceEntry(streamPath, stream);
  archive.replaceEntry(archive.rootPath ?? 'content/root.dat', serializeRiff(rootNode));
  const bytes = doc.write();

  // Self-check: the produced document must parse back with the requested boxes.
  const reopened = CdrDocument.open(bytes);
  const objects = [...reopened.objects()].filter((object) => object.bbox);
  const expectedCount = placed.length;
  if (objects.length !== expectedCount) {
    throw new EditError(
      `self-check failed: rebuilt document has ${objects.length} objects, expected ${expectedCount}`,
    );
  }
  for (const [index, object] of objects.entries()) {
    const expected = placed[index].boxMm;
    const ok =
      Math.abs(object.bbox.x - expected.x) < 0.01 &&
      Math.abs(object.bbox.y - expected.y) < 0.01 &&
      Math.abs(object.bbox.width - expected.width) < 0.01 &&
      Math.abs(object.bbox.height - expected.height) < 0.01;
    if (!ok) {
      throw new EditError(
        `self-check failed for object ${index}: ${JSON.stringify(object.bbox)} != ${JSON.stringify(expected)}`,
      );
    }

    // The `bbox` chunk is metadata: it can say the right thing while the
    // geometry sits elsewhere. Map the local outline through the written
    // `trfd` matrix and compare *that* with the requested box.
    const matrix = object.transform?.matrix;
    const drawn = matrix ? object.aabbWithMatrix(matrix) : null;
    if (drawn) {
      const drawnBox = {
        x: drawn.x1 / UNITS_PER_MM_BUILD,
        y: drawn.y1 / UNITS_PER_MM_BUILD,
        width: (drawn.x2 - drawn.x1) / UNITS_PER_MM_BUILD,
        height: (drawn.y2 - drawn.y1) / UNITS_PER_MM_BUILD,
      };
      // A sampled ellipse outline sits a hair inside its true extents, so the
      // tolerance grows with the shape; a misplaced object is off by whole
      // millimetres and is still caught.
      const tolerance = Math.max(0.05, 0.002 * Math.max(expected.width, expected.height));
      const drawnOk =
        Math.abs(drawnBox.x - expected.x) < tolerance &&
        Math.abs(drawnBox.y - expected.y) < tolerance &&
        Math.abs(drawnBox.width - expected.width) < tolerance &&
        Math.abs(drawnBox.height - expected.height) < tolerance;
      if (!drawnOk) {
        throw new EditError(
          `self-check failed for object ${index}: drawn geometry is at ${JSON.stringify(drawnBox)}, expected ${JSON.stringify(expected)}`,
        );
      }
    }
  }

  return { bytes, pageIndex: reopened.pages.length, warnings, placed };
}
