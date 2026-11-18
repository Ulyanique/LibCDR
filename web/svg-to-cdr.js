/**
 * Experimental raster bridge: SVG → CDR.
 *
 * CorelDRAW's vector object format (`loda`) is **read-only** in this project —
 * nothing here invents vector geometry. What this module does instead is
 * deliberately small and auditable:
 *
 * 1. take a raster the browser produced from an SVG (RGBA pixels);
 * 2. paint it into the pixel area of the `Bitmaps.dat` stream of a Corel-authored
 *    template document, keeping record dimensions identical;
 * 3. patch three numeric fields that are fully verified by the reader —
 *    `bbox`, `obbx` and the `trfd` matrix — so the image sits in the page;
 * 4. re-serialize the ZIP with the library's own writer.
 *
 * No chunk is added, removed or resized, so every byte Corel wrote about styles,
 * layers and the container stays intact. The result is verified structurally by
 * this project's parser; it has **not** been validated against CorelDRAW itself,
 * which is why the web app labels the download "experimental".
 *
 * @module web/svg-to-cdr
 */

import { CdrDocument, buildShapeDocument, parseBitmaps } from '../js/src/index.js';
import { fitBox, parseSvg } from './svg-parse.js';

export { fitBox };

/**
 * Template documents bundled with the corpus, with the raster size each one
 * contains. The generated file keeps these dimensions so no descriptor has to
 * change length.
 *
 * @typedef {object} RasterTemplate
 * @property {string} path file served by the web server
 * @property {number} width raster width in pixels
 * @property {number} height raster height in pixels
 * @property {string} label human label for the UI
 * @property {string} note size hint
 */

/** Template with a rectangle *and* an ellipse that both carry inline fills. */
export const VECTOR_TEMPLATE = Object.freeze({
  path: '/samples/re10_two_shapes.cdr',
  label: 'Векторный шаблон',
  note: 're10: прямоугольник + эллипс с inline-заливками',
});

/**
 * Template with a free-form polyline. Path payloads are rebuilt from it: the
 * geometry section is regenerated, so the point count is not fixed.
 */
export const PATH_TEMPLATE = Object.freeze({
  path: '/samples/re17_polyline_3pts.cdr',
  label: 'Шаблон контуров',
  note: 're17: полилиния из трёх точек',
});

/** @type {Record<string, RasterTemplate>} */
export const RASTER_TEMPLATES = Object.freeze({
  draft: {
    path: '/samples/btm04_256x256_red24.cdr',
    width: 256,
    height: 256,
    label: 'Черновик · 256 × 256',
    note: '≈ 250 КБ, быстро',
  },
  high: {
    path: '/samples/btm05_2000x1500_red24.cdr',
    width: 2000,
    height: 1500,
    label: 'Высокое · 2000 × 1500',
    note: '≈ 9 МБ, детально',
  },
});

/**
 * @typedef {object} RasterCdrResult
 * @property {Uint8Array} bytes the generated `.cdr`
 * @property {{x: number, y: number, width: number, height: number}} boxMm
 *   where the image was placed on the page, in millimetres
 * @property {{width: number, height: number}} pageMm
 * @property {string[]} warnings
 */

/**
 * Locate the bitmap-bearing object subtree: the first `obj` whose `lgob/loda`
 * mentions `StackedBitmapEffects` (present in every raster document).
 *
 * @param {import('../js/src/riff.js').RiffChunk} root
 * @param {import('../js/src/container/zcf.js').CdrArchive} archive
 * @returns {{object: import('../js/src/riff.js').RiffChunk, bbox: import('../js/src/riff.js').RiffChunk, obbx: import('../js/src/riff.js').RiffChunk, trfd: import('../js/src/riff.js').RiffChunk}|null}
 */
function findRasterObject(root, archive) {
  const bytes = archive.riff().bytes;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  /** @param {import('../js/src/riff.js').RiffChunk} chunk */
  const descriptor = (chunk) => ({
    streamId: view.getUint32(chunk.dataOffset, true),
    size: view.getUint32(chunk.dataOffset + 4, true),
    offset: view.getUint32(chunk.dataOffset + 8, true),
  });
  /** @param {number} streamId */
  const streamOf = (streamId) => {
    const basename = archive.dataFileList[streamId];
    return basename ? archive.streamByBasename(basename) : undefined;
  };

  for (const chunk of root.walk()) {
    if (chunk.form !== 'obj' || chunk.kind !== 'list') continue;
    const lgob = chunk.children.find((child) => child.form === 'lgob');
    const loda = lgob?.children.find((child) => child.name === 'loda');
    if (!loda) continue;
    const record = descriptor(loda);
    const stream = streamOf(record.streamId);
    if (!stream) continue;
    const text = new TextDecoder('latin1').decode(
      stream.subarray(record.offset, record.offset + record.size),
    );
    if (!text.includes('StackedBitmapEffects')) continue;

    const bbox = chunk.children.find((child) => child.name === 'bbox');
    const obbx = chunk.children.find((child) => child.name === 'obbx');
    const trfl = lgob?.children.find((child) => child.form === 'trfl');
    const trfd = trfl?.children.find((child) => child.name === 'trfd');
    if (!bbox || !obbx || !trfd) continue;
    return { object: chunk, bbox, obbx, trfd };
  }
  return null;
}

/**
 * Paint RGB pixels into the template's `Bitmaps.dat` pixels, keeping every
 * header field (dimensions, stride, offsets) untouched.
 *
 * @param {Uint8Array} templateStream original `Bitmaps.dat`
 * @param {Uint8Array} rgb source pixels, top-down, 3 bytes per pixel
 * @returns {Uint8Array}
 */
export function paintBitmaps(templateStream, rgb) {
  const parsed = parseBitmaps(templateStream);
  const bitmap = parsed.bitmaps[0];
  if (!bitmap) throw new Error('template has no bitmap record');
  if (rgb.length !== bitmap.width * bitmap.height * 3) {
    throw new Error(
      `pixel buffer is ${rgb.length} bytes, template expects ${bitmap.width * bitmap.height * 3}`,
    );
  }
  const out = Uint8Array.from(templateStream);
  const bytesPerPixel = bitmap.bitsPerPixel / 8;
  const pixelStart = bitmap.offset + bitmap.headerSize;
  for (let y = 0; y < bitmap.height; y += 1) {
    // CDR rows are bottom-up, the browser hands us top-down rows.
    const source = (bitmap.height - 1 - y) * bitmap.width * 3;
    const target = pixelStart + y * bitmap.stride;
    for (let x = 0; x < bitmap.width; x += 1) {
      const at = target + x * bytesPerPixel;
      out[at] = rgb[source + x * 3 + 2]; // B
      out[at + 1] = rgb[source + x * 3 + 1]; // G
      out[at + 2] = rgb[source + x * 3]; // R
      if (bytesPerPixel === 4) out[at + 3] = 0xff;
    }
  }
  return out;
}

/**
 * Build a `.cdr` that shows the given raster on page 1.
 *
 * @param {Uint8Array} templateBytes a Corel-authored document with one bitmap
 * @param {object} options
 * @param {Uint8Array} options.rgb top-down RGB pixels, `width × height × 3`
 * @param {number} options.width
 * @param {number} options.height
 * @param {number} [options.marginMm] page margin around the image
 * @param {number} [options.dpi] raster resolution used when computing size
 * @returns {RasterCdrResult}
 */
export function buildRasterCdr(templateBytes, options) {
  const { width, height, rgb, marginMm = 15 } = options;
  const warnings = [];
  const doc = CdrDocument.open(templateBytes);
  const archive = doc.archive;
  const riff = archive.riff();
  const found = findRasterObject(riff.root, archive);
  if (!found) throw new Error('template has no bitmap object');

  const templateBitmapStream = archive.streamByBasename('Bitmaps.dat');
  if (!templateBitmapStream) throw new Error('template has no Bitmaps.dat');
  const templateBitmap = parseBitmaps(templateBitmapStream).bitmaps[0];
  if (templateBitmap.width !== width || templateBitmap.height !== height) {
    throw new Error(
      `template raster is ${templateBitmap.width}×${templateBitmap.height}, got ${width}×${height}`,
    );
  }

  archive.replaceEntry('content/data/Bitmaps.dat', paintBitmaps(templateBitmapStream, rgb));

  const bytes = riff.bytes;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  /** @param {import('../js/src/riff.js').RiffChunk} chunk */
  const descriptor = (chunk) => ({
    streamId: view.getUint32(chunk.dataOffset, true),
    size: view.getUint32(chunk.dataOffset + 4, true),
    offset: view.getUint32(chunk.dataOffset + 8, true),
  });
  /** @param {number} streamId */
  const streamPath = (streamId) => `content/data/${archive.dataFileList[streamId]}`;

  const page = doc.pageSizeMm();
  const box = fitBox(page, marginMm, width / height);

  const x0 = Math.round(box.x * 10_000);
  const y0 = Math.round(box.y * 10_000);
  const x1 = Math.round((box.x + box.width) * 10_000);
  const y1 = Math.round((box.y + box.height) * 10_000);

  const writeBox = (chunk, copies) => {
    const record = descriptor(chunk);
    const stream = archive.mutableStream(streamPath(record.streamId));
    const streamView = new DataView(stream.buffer, stream.byteOffset, stream.length);
    for (let copy = 0; copy < copies; copy += 1) {
      const at = record.offset + copy * 16;
      streamView.setInt32(at, x0, true);
      streamView.setInt32(at + 4, y1, true);
      streamView.setInt32(at + 8, x1, true);
      streamView.setInt32(at + 12, y0, true);
    }
  };
  writeBox(found.bbox, 1);
  writeBox(found.obbx, Math.floor(descriptor(found.obbx).size / 16));

  const trfd = descriptor(found.trfd);
  const trfdStream = archive.mutableStream(streamPath(trfd.streamId));
  const trfdView = new DataView(trfdStream.buffer, trfdStream.byteOffset, trfdStream.length);
  const matrix = trfd.offset + 0x28;
  trfdView.setFloat64(matrix, 1, true); // xx
  trfdView.setFloat64(matrix + 8, 0, true); // xy
  trfdView.setFloat64(matrix + 16, x0, true); // tx
  trfdView.setFloat64(matrix + 24, 0, true); // yx
  trfdView.setFloat64(matrix + 32, 1, true); // yy
  trfdView.setFloat64(matrix + 40, y0, true); // ty

  const out = doc.write();

  // Structural self-check: the produced file must parse and agree with the box.
  const check = CdrDocument.open(out);
  const checkBitmap = check.bitmaps()[0];
  if (!checkBitmap || checkBitmap.width !== width || checkBitmap.height !== height) {
    throw new Error('self-check failed: raster dimensions did not survive serialization');
  }
  const checkObject = [...check.objects()][0];
  if (!checkObject?.bbox) {
    throw new Error('self-check failed: no object found after serialization');
  }
  const expected = { width: box.width, height: box.height };
  if (
    Math.abs(checkObject.bbox.width - expected.width) > 0.01 ||
    Math.abs(checkObject.bbox.height - expected.height) > 0.01
  ) {
    warnings.push(
      `self-check: object box ${checkObject.bbox.width}×${checkObject.bbox.height} mm, expected ${expected.width}×${expected.height}`,
    );
  }

  return {
    bytes: out,
    boxMm: box,
    pageMm: page,
    warnings,
  };
}

/**
 * Free space the vector writer leaves around the drawing, in millimetres.
 * The UI needs it to know where the shapes ended up on the page.
 */
export const VECTOR_MARGIN_MM = 15;

/**
 * @typedef {object} VectorCdrResult
 * @property {Uint8Array} bytes
 * @property {{kind: string, boxMm: object}[]} placed
 * @property {Record<string, number>} skipped
 * @property {string[]} warnings
 */

/**
 * Build a **vector** CDR from an SVG document.
 *
 * Rectangles, circles, ellipses, paths, polygons, polylines and lines become
 * real Corel objects (with fill, stroke, rotation and corner radius). Anything
 * else is counted in `skipped`, so the UI can say what was left out instead of
 * pretending the export is complete.
 *
 * @param {Uint8Array} templateBytes document with rect + ellipse templates
 * @param {string} svgText
 * @param {{pageMm?: {width: number, height: number}, marginMm?: number, maxShapes?: number,
 *   pathTemplateBytes?: Uint8Array}} [options]
 *   `pathTemplateBytes` is required as soon as the SVG contains paths; it is a
 *   Corel document with a free-form contour (see {@link PATH_TEMPLATE}).
 * @returns {VectorCdrResult}
 */
export function buildVectorCdr(templateBytes, svgText, options = {}) {
  const pageMm = options.pageMm ?? pageSizeOf(templateBytes);
  const parsed = parseSvg(svgText, {
    pageMm,
    marginMm: options.marginMm ?? VECTOR_MARGIN_MM,
    maxShapes: options.maxShapes ?? 200,
  });
  if (parsed.shapes.length === 0) {
    const reasons = Object.entries(parsed.skipped)
      .map(([name, count]) => `<${name}> × ${count}`)
      .join(', ');
    throw new Error(
      `в SVG нет поддерживаемых фигур${reasons ? ` (пропущено: ${reasons})` : ''}; используйте растровый режим`,
    );
  }
  const needsPath = parsed.shapes.some((shape) => shape.kind === 'path');
  if (needsPath && !options.pathTemplateBytes) {
    throw new Error('для контуров нужен шаблонный CDR с полилинией (pathTemplateBytes)');
  }
  const result = buildShapeDocument(templateBytes, parsed.shapes, {
    templateDocuments: options.pathTemplateBytes ? [options.pathTemplateBytes] : [],
  });
  return {
    bytes: result.bytes,
    placed: result.placed.map((item) => ({ kind: item.kind, boxMm: item.boxMm })),
    skipped: parsed.skipped,
    warnings: [...parsed.warnings, ...result.warnings.map(localizeWarning)],
  };
}


/**
 * The writer speaks English (it is part of the library); the page speaks
 * Russian. Only warnings the page can show are translated.
 *
 * @param {string} warning
 * @returns {string}
 */
function localizeWarning(warning) {
  const template = /^(\w+) template taken from a separate document$/.exec(warning);
  if (template) return `шаблон для ${template[1]} взят из отдельного документа`;
  const caps = /^(\w+) template does not store outline caps\/joins/.exec(warning);
  if (caps) return `шаблон не хранит форму концов и соединений линии: обводка остаётся с прямыми концами`;
  return warning;
}

/**
 * Page size of a template document, in millimetres.
 *
 * @param {Uint8Array} bytes
 * @returns {{width: number, height: number}}
 */
function pageSizeOf(bytes) {
  try {
    return CdrDocument.open(bytes).pageSizeMm();
  } catch {
    return { width: 210, height: 297 };
  }
}
