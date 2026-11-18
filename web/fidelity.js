/**
 * How close is our SVG to the preview CorelDRAW stores inside the file?
 *
 * Every ZCF document carries `previews/pageN.png` — the thumbnail CorelDRAW
 * itself rendered, so it is the only reference we have for "what the document
 * should look like". This module holds the DOM-free half of the comparison:
 * finding that PNG, and turning two RGBA buffers into a score and an overlay.
 * The page (`app.js`) adds the canvases that produce those buffers, because
 * rasterising SVG is a browser job.
 *
 * The score is deliberately blunt: a pixel counts as *matching* when every RGB
 * channel is within `tolerance` levels of the preview. A clean vector page
 * scores above 99 %; the residue is anti-aliasing of sub-pixel strokes, text
 * rasterisation and — for a handful of corpus files — a different CMYK profile
 * on the machine that made the thumbnail.
 *
 * @module web/fidelity
 */

import { base64Encode } from '../js/src/bitmap/base64.js';
import { bmpToPng, dibToPng } from '../js/src/bitmap/bmp.js';
import { BinaryError, ResourceLimitError } from '../js/src/errors.js';

// Decoding and comparison can keep several RGBA copies alive at once.
const MAX_PREVIEW_PIXELS = 4 * 1024 * 1024;
const MAX_PNG_PREVIEW_BYTES = 16 * 1024 * 1024;

/** Inspect PNG dimensions before passing untrusted bytes to the browser decoder.
 * This does not validate CRCs, compressed data, animation or metadata.
 * @param {Uint8Array} bytes
 */
function checkPngPreview(bytes) {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 33 || !signature.every((byte, i) => bytes[i] === byte)) {
    throw new BinaryError('PNG preview has a missing or truncated signature/IHDR');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8, false) !== 13 || String.fromCharCode(...bytes.subarray(12, 16)) !== 'IHDR') {
    throw new BinaryError('PNG preview must start with a 13-byte IHDR');
  }
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (!width || !height || width > 0x7fffffff || height > 0x7fffffff) {
    throw new BinaryError(`invalid PNG preview dimensions ${width}×${height}`);
  }
  if (width * height > MAX_PREVIEW_PIXELS) {
    throw new ResourceLimitError(`PNG preview ${width}×${height} exceeds maxPixels ${MAX_PREVIEW_PIXELS}`);
  }
}

/** Default channel tolerance: 24/255 ≈ 10 %, the usual "just noticeable" bar. */
export const DEFAULT_TOLERANCE = 24;

/**
 * The preview CorelDRAW saved for a page.
 *
 * Modern archives store `previews/pageN.png`; X7 stores the same thumbnail as
 * `metadata/thumbnails/pageN.bmp`, which is decoded and re-encoded here so the
 * rest of the comparison only ever deals with PNG. Bare `RIFF … CDRB`
 * documents have no ZIP at all: their thumbnail is the `DISP` chunk, an
 * 8-bit-per-pixel DIB, decoded through the same path. When the page has no
 * thumbnail (Corel only stores a handful, and X3-era files store one for the
 * whole document) the caller gets `null`.
 *
 * @param {import('../js/src/model/document.js').CdrDocument} doc
 * @param {number} pageIndex 1-based
 * @returns {{name: string, bytes: Uint8Array}|null}
 */
export function previewPng(doc, pageIndex) {
  if (!Number.isInteger(pageIndex) || pageIndex < 1) return null;
  const raw = dispPreview(doc, pageIndex);
  if (raw) return raw;
  for (const name of [`previews/page${pageIndex}.png`, `metadata/thumbnails/page${pageIndex}.bmp`]) {
    try {
      const entry = doc.archive.zip?.entry(name);
      if (!entry) continue;
      if (name.endsWith('.png') && Math.max(entry.uncompressedSize, entry.method === 0 ? entry.compressedSize : 0) > MAX_PNG_PREVIEW_BYTES) {
        throw new ResourceLimitError(`PNG preview exceeds ${MAX_PNG_PREVIEW_BYTES} bytes`);
      }
      const bytes = entry.data();
      if (!bytes || bytes.length === 0) continue;
      if (name.endsWith('.png')) {
        if (bytes.length > MAX_PNG_PREVIEW_BYTES) throw new ResourceLimitError(`PNG preview exceeds ${MAX_PNG_PREVIEW_BYTES} bytes`);
        checkPngPreview(bytes);
      }
      return { name, bytes: name.endsWith('.bmp') ? bmpToPng(bytes, { maxPixels: MAX_PREVIEW_PIXELS }) : bytes };
    } catch (error) {
      if (error instanceof ResourceLimitError || (name.endsWith('.png') && error instanceof BinaryError)) throw error;
      /* try the next preview flavour */
    }
  }
  return null;
}

/**
 * Corel's thumbnail from the `DISP` chunk of a bare RIFF document.
 *
 * `DISP` holds a `BITMAPINFOHEADER` + palette + pixels for the **first** page
 * only, so later pages report no preview rather than reusing page 1's.
 *
 * @param {import('../js/src/model/document.js').CdrDocument} doc
 * @returns {{name: string, bytes: Uint8Array}|null}
 */
function dispPreview(doc, pageIndex) {
  if (pageIndex !== 1) return null;
  const riff = doc.archive.outerRiff;
  if (!riff) return null;
  const chunk = [...riff.root.walk()].find((node) => node.name === 'DISP');
  if (!chunk) return null;
  try {
    const dib = riff.bytes.subarray(chunk.dataOffset, chunk.dataOffset + chunk.dataLength);
    return { name: 'DISP', bytes: dibToPng(dib, { maxPixels: MAX_PREVIEW_PIXELS }) };
  } catch (error) {
    if (error instanceof ResourceLimitError) throw error;
    return null;
  }
}

/**
 * `data:` URI for a preview PNG.
 *
 * A data URI (rather than an object URL) keeps the comparison free of
 * lifetime bookkeeping and serves the `<img>` and the `<a download>` alike.
 *
 * @param {Uint8Array} png
 * @returns {string}
 */
export function pngDataUrl(png) {
  return `data:image/png;base64,${base64Encode(png)}`;
}

/**
 * Compare two RGBA buffers of the same size.
 *
 * @param {Uint8ClampedArray|Uint8Array} actual our rendering
 * @param {Uint8ClampedArray|Uint8Array} expected Corel's preview
 * @param {{tolerance?: number}} [options]
 * @returns {{totalPixels: number, differingPixels: number, matchPct: number,
 *   meanError: number, maxError: number, p99Error: number, tolerance: number}}
 */
export function comparePixels(actual, expected, options = {}) {
  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
  if (actual.length !== expected.length || actual.length % 4 !== 0) {
    throw new Error('comparePixels needs two RGBA buffers of the same size');
  }
  const totalPixels = actual.length / 4;
  let differingPixels = 0;
  let sum = 0;
  let maxError = 0;
  /** @type {Uint8Array} histogram of the per-pixel error */
  const histogram = new Uint8Array(256);
  for (let at = 0; at < actual.length; at += 4) {
    const dr = Math.abs(actual[at] - expected[at]);
    const dg = Math.abs(actual[at + 1] - expected[at + 1]);
    const db = Math.abs(actual[at + 2] - expected[at + 2]);
    const error = dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db;
    sum += error;
    histogram[error] += 1;
    if (error > maxError) maxError = error;
    if (error > tolerance) differingPixels += 1;
  }
  let seen = 0;
  let p99Error = 0;
  for (let value = 0; value < histogram.length; value += 1) {
    seen += histogram[value];
    if (seen >= totalPixels * 0.99) {
      p99Error = value;
      break;
    }
  }
  return {
    totalPixels,
    differingPixels,
    matchPct: totalPixels === 0 ? 100 : ((totalPixels - differingPixels) / totalPixels) * 100,
    meanError: totalPixels === 0 ? 0 : sum / totalPixels,
    maxError,
    p99Error,
    tolerance,
  };
}

/**
 * Mean colour of every column of an RGBA buffer.
 *
 * A print colour bar is a 726 × 8 mm strip whose thumbnail Corel stores as
 * 256 × 2 px: a colour bar is two pixels wide, and per-pixel comparison there
 * measures where the resampler put the edges, not whether the bars are right.
 * Averaging each column over its (one or two) rows keeps the horizontal
 * ordering — the part that carries the information — and throws away the
 * vertical anti-aliasing that does not.
 *
 * @param {Uint8ClampedArray|Uint8Array} rgba
 * @param {number} width
 * @returns {number[]} flat `r, g, b` per column, left to right
 */
export function columnMeans(rgba, width) {
  if (width <= 0 || rgba.length % (4 * width) !== 0) {
    throw new Error('columnMeans needs an RGBA buffer that is a whole number of columns');
  }
  const height = rgba.length / 4 / width;
  const out = new Array(width * 3).fill(0);
  for (let y = 0; y < height; y += 1) {
    const row = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const at = row + x * 4;
      out[x * 3] += rgba[at];
      out[x * 3 + 1] += rgba[at + 1];
      out[x * 3 + 2] += rgba[at + 2];
    }
  }
  for (let at = 0; at < out.length; at += 1) out[at] = Math.round(out[at] / height);
  return out;
}

/**
 * Column-by-column score for a page whose thumbnail is thinner than the drawing.
 *
 * Returns the same shape as `comparePixels` so callers can swap one for the
 * other, plus `coarse`: a preview with two or fewer rows cannot resolve a bar
 * strip, and the number is then a regression signal rather than fidelity.
 *
 * @param {Uint8ClampedArray|Uint8Array} actual our rendering
 * @param {Uint8ClampedArray|Uint8Array} expected Corel's preview, same size
 * @param {number} width
 * @param {{tolerance?: number}} [options]
 * @returns {{totalPixels: number, differingPixels: number, matchPct: number,
 *   meanError: number, maxError: number, p99Error: number, tolerance: number,
 *   coarse: boolean, height: number}}
 */
export function compareColumns(actual, expected, width, options = {}) {
  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
  if (actual.length !== expected.length) {
    throw new Error('compareColumns needs two RGBA buffers of the same size');
  }
  const height = actual.length / 4 / width;
  const ours = columnMeans(actual, width);
  const theirs = columnMeans(expected, width);
  let sum = 0;
  let worst = 0;
  let differing = 0;
  /** @type {Uint8Array} histogram of the per-column error */
  const histogram = new Uint8Array(256);
  for (let at = 0; at < ours.length; at += 3) {
    // A column matches when all three channels are close: the same bar, or the
    // same piece of white padding.
    let error = 0;
    for (let channel = 0; channel < 3; channel += 1) {
      const delta = Math.abs(ours[at + channel] - theirs[at + channel]);
      if (delta > error) error = delta;
    }
    sum += error;
    histogram[error] += 1;
    if (error > worst) worst = error;
    if (error > tolerance) differing += 1;
  }
  let p99Error = 0;
  if (width > 0) {
    let seen = 0;
    for (let value = 0; value < histogram.length; value += 1) {
      seen += histogram[value];
      if (seen >= width * 0.99) {
        p99Error = value;
        break;
      }
    }
  }
  return {
    totalPixels: width,
    differingPixels: differing,
    matchPct: width === 0 ? 100 : ((width - differing) / width) * 100,
    meanError: width === 0 ? 0 : sum / width,
    maxError: worst,
    p99Error,
    tolerance,
    coarse: height <= 2,
    height,
  };
}

/**
 * Score one object's region of a whole-page comparison.
 *
 * The page is rasterised at thumbnail size, so a box in page millimetres maps
 * to a handful of pixels: `(x + width/2) / width * pixels` horizontally and the
 * same with Y flipped vertically (the model is Y-up, the raster is Y-down).
 * Edges are **rounded** rather than widened to whole pixels: at 181 px a 1 mm
 * object is 0.86 px, and floor/ceil would silently double it. Rects are clamped
 * to the page, and a box that lands on no pixel at all is reported as `null`
 * rather than as a perfect match — a 0.2 mm outline is honestly unmeasurable
 * at this size.
 *
 * @param {Uint8ClampedArray} actual RGBA, whole page
 * @param {Uint8ClampedArray} expected RGBA, same size
 * @param {number} width raster width in pixels
 * @param {{x: number, y: number, width: number, height: number}} box mm, Y-up
 * @param {{width: number, height: number}} pageMm
 * @param {{tolerance?: number}} [options]
 * @returns {{pixels: number, differingPixels: number, matchPct: number,
 *   meanError: number}|null}
 */
export function regionStats(actual, expected, width, box, pageMm, options = {}) {
  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
  if (actual.length !== expected.length || actual.length % 4 !== 0) {
    throw new Error('regionStats needs two RGBA buffers of the same size');
  }
  const height = actual.length / 4 / width;
  const x0 = Math.min(width, Math.max(0, Math.round((box.x / pageMm.width + 0.5) * width)));
  const x1 = Math.min(width, Math.max(0, Math.round(((box.x + box.width) / pageMm.width + 0.5) * width)));
  const y0 = Math.min(height, Math.max(0, Math.round((0.5 - (box.y + box.height) / pageMm.height) * height)));
  const y1 = Math.min(height, Math.max(0, Math.round((0.5 - box.y / pageMm.height) * height)));
  let pixels = 0;
  let differingPixels = 0;
  let sum = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const at = (y * width + x) * 4;
      const dr = Math.abs(actual[at] - expected[at]);
      const dg = Math.abs(actual[at + 1] - expected[at + 1]);
      const db = Math.abs(actual[at + 2] - expected[at + 2]);
      const error = dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db;
      pixels += 1;
      sum += error;
      if (error > tolerance) differingPixels += 1;
    }
  }
  if (pixels === 0) return null;
  return {
    pixels,
    differingPixels,
    matchPct: ((pixels - differingPixels) / pixels) * 100,
    meanError: sum / pixels,
  };
}

/**
 * A picture of where the two renders disagree, for the "различия" toggle.
 *
 * Matching pixels come out white, differing ones red — the deeper the red, the
 * larger the error — so the eye lands on the objects that still need work
 * instead of on a uniform haze of anti-aliasing.
 *
 * @param {Uint8ClampedArray|Uint8Array} actual
 * @param {Uint8ClampedArray|Uint8Array} expected
 * @param {{tolerance?: number, gain?: number}} [options]
 * @returns {Uint8ClampedArray} RGBA, same size as the inputs
 */
export function diffOverlay(actual, expected, options = {}) {
  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
  const gain = options.gain ?? 2.4;
  if (actual.length !== expected.length || actual.length % 4 !== 0) {
    throw new Error('diffOverlay needs two RGBA buffers of the same size');
  }
  const out = new Uint8ClampedArray(actual.length);
  for (let at = 0; at < actual.length; at += 4) {
    const dr = Math.abs(actual[at] - expected[at]);
    const dg = Math.abs(actual[at + 1] - expected[at + 1]);
    const db = Math.abs(actual[at + 2] - expected[at + 2]);
    const error = dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db;
    if (error <= tolerance) {
      // Under the bar: a faint grey, so page structure stays legible.
      const shade = 255 - Math.round((error / Math.max(1, tolerance)) * 28);
      out[at] = shade;
      out[at + 1] = shade;
      out[at + 2] = shade;
    } else {
      const heat = Math.min(1, (error - tolerance) / (255 - tolerance));
      out[at] = 255;
      out[at + 1] = Math.round(210 * (1 - heat) ** gain);
      out[at + 2] = Math.round(210 * (1 - heat) ** gain);
    }
    out[at + 3] = 255;
  }
  return out;
}

/**
 * Where the shapes of an SVG land on the page of the CDR we just wrote.
 *
 * SVG → CDR fits the drawing into the template page with a margin, so the new
 * document is *not* a copy of the source: the same picture sits smaller and in
 * the middle. Comparing whole pages would report that shift as a conversion
 * error, so the rebuilt page is cropped to exactly the box the writer used and
 * compared with the source rendered at the same aspect.
 *
 * @param {{pageMm: {width: number, height: number}, aspect: number,
 *   marginMm: number, width: number}} options `aspect` is width / height of the
 *   source SVG, `width` the width of the reference bitmap in pixels
 * @returns {{reference: {width: number, height: number},
 *   page: {width: number, height: number},
 *   crop: {sx: number, sy: number, sw: number, sh: number}}}
 */
export function contentCrop({ pageMm, aspect, marginMm, width }) {
  const availableWidth = Math.max(1, pageMm.width - 2 * marginMm);
  const availableHeight = Math.max(1, pageMm.height - 2 * marginMm);
  let boxWidth = availableWidth;
  let boxHeight = boxWidth / aspect;
  if (boxHeight > availableHeight) {
    boxHeight = availableHeight;
    boxWidth = boxHeight * aspect;
  }
  const referenceWidth = Math.max(1, Math.round(width));
  const referenceHeight = Math.max(1, Math.round(referenceWidth / aspect));
  const perMm = referenceWidth / boxWidth;
  return {
    reference: { width: referenceWidth, height: referenceHeight },
    page: {
      width: Math.max(1, Math.round(pageMm.width * perMm)),
      height: Math.max(1, Math.round(pageMm.height * perMm)),
    },
    crop: {
      sx: (pageMm.width / 2 - boxWidth / 2) * perMm,
      sy: (pageMm.height / 2 - boxHeight / 2) * perMm,
      sw: boxWidth * perMm,
      sh: boxHeight * perMm,
    },
  };
}

/**
 * One-line verdict for the UI.
 *
 * @param {{matchPct: number, meanError: number, tolerance: number}} stats
 * @param {string} [reference] what was compared against, e.g. "превью Corel"
 * @returns {{label: string, tone: 'ok'|'warn'|'off'}}
 */
export function verdict(stats, reference = 'превью Corel') {
  const pct = stats.matchPct;
  const label =
    `совпадение с ${reference} ${pct.toFixed(1).replace('.', ',')} %` +
    ` · среднее отклонение ${stats.meanError.toFixed(1).replace('.', ',')}/255`;
  if (pct >= 99) return { label, tone: 'ok' };
  if (pct >= 90) return { label, tone: 'warn' };
  return { label, tone: 'off' };
}
