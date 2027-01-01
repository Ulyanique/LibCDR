/**
 * Tests for the browser-side helpers in `web/`.
 *
 * `web/convert.js` and `web/svg-to-cdr.js` are DOM-free on purpose: the demo
 * page only adds canvas and drag & drop on top, so the conversion logic is
 * covered here by the same suite as the library itself.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CdrDocument, ResourceLimitError, bitmapToRgb, cmykToRgb, inkTargetsFor, parseBitmaps } from '../src/index.js';
import {
  openDocument,
  describe,
  pageSvg,
  chunkTree,
  bitmapPreview,
  splitName,
  formatBytes,
} from '../../web/convert.js';
import {
  PATH_TEMPLATE,
  RASTER_TEMPLATES,
  VECTOR_MARGIN_MM,
  VECTOR_TEMPLATE,
  buildRasterCdr,
  buildVectorCdr,
  fitBox,
  paintBitmaps,
} from '../../web/svg-to-cdr.js';
import { parsePathData, parseSvg, parseTransform } from '../../web/svg-parse.js';
import {
  columnMeans,
  compareColumns,
  comparePixels,
  contentCrop,
  diffOverlay,
  pngDataUrl,
  previewPng,
  regionStats,
  verdict,
} from '../../web/fidelity.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.resolve(here, '../../samples');
const file = (name) => new Uint8Array(readFileSync(path.join(samples, name)));
const open = (name) => openDocument(file(name));

test('web: describe() exposes geometry fallback diagnostics', () => {
  const doc = open('re02_rect.cdr');
  const object = [...doc.objects()].find((entry) => entry.geometry);
  object.geometry.fittedToBox = true;
  assert.deepEqual(describe(doc).diagnostics.geometryFallbacks, { shifted: 0, stretched: 1, synthesized: 0 });
});

test('web: master content is reported separately and excluded from normal page SVG', () => {
  const doc = open('re07_text_arial12.cdr');
  const layer = doc.pages.flatMap((page) => page.layers).find((entry) => entry.objects.some((object) => object.text));
  assert.ok(layer);
  assert.ok(doc.masterPage?.layers.length);
  const index = layer.objects.findIndex((object) => object.text);
  const object = layer.objects.splice(index, 1)[0];
  assert.ok(object.text);
  object.text.fontSizePt = null;
  doc.masterPage.layers[0].objects.push(object);
  const master = describe(doc).diagnostics.master;
  assert.equal(master.drawable, 1);
  assert.equal(master.textFallbacks.missingSize, 1);
  assert.equal(describe(doc).diagnostics.textFallbacks.missingSize, 0);
  assert.ok(!pageSvg(doc, 1).includes(object.text.content));
  assert.ok(doc.toSVG({ pageIndex: 1, includeMasterPage: true }).includes(object.text.content));
});

test('web: describe() exposes recognised spot-text counts for page and master', () => {
  const doc = open('re07_text_arial12.cdr');
  const object = [...doc.objects()].find(o => o.text);
  const text = object.text;
  const color = { space: /** @type {const} */ ('cmyk'), c: 0, m: 97, y: 242, k: 0,
    spot: { palette: 'PANTONEC', index: 74, tint: 100, paletteId: 'palette', name: 'PANTONE 137 C' } };
  object._textColorRuns = { text, fillSnapshot: JSON.stringify(object.fill), runs: [{ text: text.content, color }] };
  assert.deepEqual(describe(doc).diagnostics.textSpotColors, { objects: 1, segments: 1 });
  assert.deepEqual(describe(doc).diagnostics.master.textSpotColors, { objects: 0, segments: 0 });
});

test('web: describe() exposes missing paragraph frame layout', () => {
  const doc = open('req06_text_sizes/req06_text_sizes_v16.cdr');
  assert.equal(describe(doc).diagnostics.textLayout.paragraphFrames, 1);
  assert.equal(describe(doc).diagnostics.master.textLayout.paragraphFrames, 0);
  assert.equal(describe(doc).diagnostics.textDecoding.textObjects, 5);
  assert.equal(describe(doc).diagnostics.master.textDecoding.textObjects, 0);
  assert.deepEqual(describe(doc).diagnostics.textLinks, { checked: false, svgExports: false });
  assert.doesNotMatch(pageSvg(doc, 1), /<a(?:\s|>)/i);
});

test('web: describe() exposes RIFF warnings alongside unassigned text inventory', () => {
  const doc = open('re02_rect.cdr');
  const initial = describe(doc).diagnostics.unassignedTextSources;
  assert.equal(initial.riffWarnings, doc.rootRiff.warnings.length);
  doc.rootRiff.warnings.push('simulated incomplete tree');
  assert.equal(describe(doc).diagnostics.unassignedTextSources.riffWarnings, initial.riffWarnings + 1);
});

test('web: describe() summarises a document for the UI', () => {
  const doc = open('re02_rect.cdr');
  const info = describe(doc);
  assert.equal(info.product, '2026');
  assert.equal(info.coreVersion, 2600);
  assert.equal(info.form, 'CDRT');
  assert.equal(info.pages, 1);
  assert.equal(info.objects, 1);
  assert.deepEqual(info.pageSizeMm, { width: 210, height: 297 });
  assert.deepEqual(info.bitmaps, []);
  assert.equal(info.bitmapError, null);
  assert.deepEqual(info.warnings, []);
  // Every page reports its own millimetres: a document may mix page sizes.
  assert.deepEqual(info.pageList, [
    { index: 1, objects: 1, layers: 5, sizeMm: { width: 210, height: 297 } },
  ]);
  assert.equal(info.colorProfile.cmyk, 'ISO Coated v2 (ECI)');
  // The panel says what could not be decoded, so an empty page is explained.
  assert.equal(info.diagnostics.unsupported, 0);
  assert.equal(info.diagnostics.salvaged, 0);
  assert.equal(info.diagnostics.objects, 1);
  assert.deepEqual(info.diagnostics.types, { 3: 1 });
  assert.deepEqual(info.diagnostics.unknownChunks, [], 'every chunk in this file is decoded, so none are reported as lost');
});

test('web: unreadable rasters are not reported as a clean empty list', () => {
  const doc = open('re02_rect.cdr');
  doc.bitmaps = () => { throw new Error('broken bitmap stream'); };
  const info = describe(doc);
  assert.deepEqual(info.bitmaps, []);
  assert.equal(info.bitmapError, 'broken bitmap stream');
  doc.bitmaps = () => { throw new ResourceLimitError('bitmap budget exceeded'); };
  assert.throws(() => describe(doc), ResourceLimitError);
});

test('web: a failed diagnostic report is not presented as zero losses', () => {
  const doc = open('re02_rect.cdr');
  doc.diagnostics = () => { throw new Error('broken style table'); };
  const info = describe(doc);
  assert.equal(info.diagnostics, null);
  assert.equal(info.diagnosticsError, 'broken style table');
  assert.equal(info.objects, 1);
  doc.diagnostics = () => { throw new ResourceLimitError('font budget exceeded'); };
  assert.throws(() => describe(doc), ResourceLimitError);
});

test('web: describe() counts the objects it could not decode', () => {
  const info = describe(open('re13_group.cdr'));
  // The group's two shapes are decoded; the group itself is not a gap.
  assert.equal(info.objects, 3);
  assert.equal(info.diagnostics.unsupported, 0);
  assert.equal(info.diagnostics.salvaged, 0);
  assert.deepEqual(info.diagnostics.types, { 1: 1, 2: 1, none: 1 });
  assert.equal(info.diagnostics.objects, 3);
});

test('web: describe() reports the press the document was saved for', () => {
  // The UI shows this next to the facts: it is why the CMYK preview of the
  // same ink can look different in another application.
  assert.equal(
    describe(open('re13_group.cdr')).colorProfile.cmyk,
    'ISO Coated v2 (ECI)',
  );
  // X7/X8 documents predate the colour-management block.
  const x7 = 'Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла 15.cdr';
  assert.equal(describe(open(x7)).colorProfile, null);
});

test('web: pageSvg() exports a single page', () => {
  const doc = open('re25_page2.cdr');
  const first = pageSvg(doc, 1);
  const second = pageSvg(doc, 2);
  assert.match(first, /<svg[^>]+viewBox="0 0 210 297"/);
  assert.match(first, /data-page="1"/);
  assert.doesNotMatch(first, /data-page="2"/);
  assert.match(second, /data-page="2"/);
  assert.notEqual(first, second);
});

test('web: describe() lists embedded rasters', () => {
  const info = describe(open('btm04_256x256_red24.cdr'));
  assert.equal(info.bitmaps.length, 1);
  assert.equal(info.bitmaps[0].width, 256);
  assert.equal(info.bitmaps[0].bitsPerPixel, 24);
  assert.equal(info.bitmaps[0].bytes, 256 * 768);
});

test('web: bitmapPreview() prints a CMYK raster through the given press', () => {
  const [plate] = open('test.cdr').bitmaps();
  const swop = bitmapPreview(plate, 8);
  const iso = bitmapPreview(plate, 8, inkTargetsFor('ISO Coated v2 (ECI)'));
  assert.equal(iso.width, swop.width);
  assert.notDeepEqual(Array.from(iso.png), Array.from(swop.png));
});

test('web: bitmapPreview() downsamples and encodes a PNG', () => {
  const doc = open('btm04_256x256_red24.cdr');
  const [bitmap] = doc.bitmaps();
  const preview = bitmapPreview(bitmap, 64);
  assert.equal(preview.width, 64);
  assert.equal(preview.height, 64);
  assert.equal(preview.scale, 0.25);
  assert.deepEqual(Array.from(preview.png.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(preview.png.length < bitmap.pixelBytes, 'preview must be smaller than the raw raster');

  const untouched = bitmapPreview(bitmap, 1024);
  assert.equal(untouched.width, 256);
  assert.equal(untouched.scale, 1);
});

test('web: splitName() and formatBytes()', () => {
  assert.deepEqual(splitName('drawing.cdr'), { base: 'drawing', ext: '.cdr' });
  assert.deepEqual(splitName('plan.v2.SVG'), { base: 'plan.v2', ext: '.svg' });
  assert.deepEqual(splitName('noext'), { base: 'noext', ext: '' });
  assert.equal(formatBytes(999), '999 B');
  assert.equal(formatBytes(2048), '2 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5 MB');
});

test('web: fitBox() centres an aspect-preserving box', () => {
  assert.deepEqual(fitBox({ width: 210, height: 297 }, 15, 1), {
    x: -90,
    y: -90,
    width: 180,
    height: 180,
  });
  const portrait = fitBox({ width: 210, height: 297 }, 15, 0.5);
  assert.equal(portrait.height, 267);
  assert.equal(portrait.width, 133.5);
  assert.equal(portrait.x, -66.75);
  assert.equal(portrait.y, -133.5);
});

test('web: paintBitmaps() writes bottom-up BGR pixels into a Bitmaps.dat', () => {
  const doc = open('btm04_256x256_red24.cdr');
  const stream = doc.archive.streamByBasename('Bitmaps.dat');
  const width = 256;
  const height = 256;
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 3;
      rgb[at] = 10;
      rgb[at + 1] = 20;
      rgb[at + 2] = 30;
    }
  }
  const painted = paintBitmaps(stream, rgb);
  assert.equal(painted.length, stream.length, 'pixel area size is preserved');
  const bitmap = parseBitmaps(painted).bitmaps[0];
  const out = bitmapToRgb(bitmap);
  assert.deepEqual(Array.from(out.subarray(0, 3)), [10, 20, 30]);
  assert.deepEqual(Array.from(out.subarray(out.length - 3)), [10, 20, 30]);
  assert.equal(painted[bitmap.offset + bitmap.headerSize], 30, 'BGR: blue first');
  assert.throws(() => paintBitmaps(stream, new Uint8Array(3)), /pixel buffer/);
});

test('web: buildRasterCdr() produces a re-readable document with the new raster', () => {
  const template = file('btm04_256x256_red24.cdr');
  const width = RASTER_TEMPLATES.draft.width;
  const height = RASTER_TEMPLATES.draft.height;
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 3;
      rgb[at] = x % 256;
      rgb[at + 1] = y % 256;
      rgb[at + 2] = 128;
    }
  }
  const result = buildRasterCdr(template, { rgb, width, height, marginMm: 15 });
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.boxMm, { x: -90, y: -90, width: 180, height: 180 });
  assert.deepEqual(result.pageMm, { width: 210, height: 297 });

  const doc = CdrDocument.open(result.bytes);
  const object = [...doc.objects()][0];
  assert.ok(object.bbox);
  assert.equal(object.bbox.x, -90);
  assert.equal(object.bbox.y, -90);
  assert.equal(object.bbox.width, 180);
  assert.equal(object.bbox.height, 180);

  const bitmap = doc.bitmaps()[0];
  assert.equal(bitmap.width, 256);
  assert.equal(bitmap.height, 256);
  const pixels = bitmapToRgb(bitmap);
  assert.deepEqual(Array.from(pixels.subarray(0, 3)), [0, 0, 128], 'top-left');
  assert.deepEqual(Array.from(pixels.subarray(pixels.length - 3)), [255, 255, 128], 'bottom-right');

  // Everything else in the container is carried over untouched.
  assert.equal(doc.write().length, result.bytes.length);
  assert.deepEqual([...CdrDocument.open(doc.write()).pages].map((p) => p.index), [1]);
});

test('web: buildRasterCdr() refuses mismatched raster sizes', () => {
  const template = file('btm04_256x256_red24.cdr');
  assert.throws(
    () => buildRasterCdr(template, { rgb: new Uint8Array(16), width: 4, height: 4 }),
    /template raster is 256×256/,
  );
});

test('web: the template list stays in sync with the corpus', () => {
  for (const [key, template] of Object.entries(RASTER_TEMPLATES)) {
    const name = path.basename(template.path);
    const doc = open(name);
    const [bitmap] = doc.bitmaps();
    assert.equal(bitmap.width, template.width, `${key} width`);
    assert.equal(bitmap.height, template.height, `${key} height`);
  }
});

test('web: chunkTree() renders the root RIFF for the details panel', () => {
  const doc = open('re02_rect.cdr');
  const tree = chunkTree(doc);
  assert.ok(tree);
  assert.match(tree, /^RIFF 'CDRT'/);
  assert.match(tree, /LIST 'page'/);
  assert.match(tree, /loda/);
  const shallow = chunkTree(doc, { maxDepth: 0 });
  assert.equal(shallow.trim().split('\n').length, 1);
});

test('web: pageSvg() paints the page white by default and can stay transparent', () => {
  const doc = open('re02_rect.cdr');
  const white = pageSvg(doc, 1);
  assert.match(white, /<rect[^>]+fill="#ffffff"/);
  const transparent = pageSvg(doc, 1, { background: null });
  assert.doesNotMatch(transparent, /fill="#ffffff"/);
});

test('web: parseSvg() reads primitives, transforms and colours', () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50">
    <g transform="translate(5,5)">
      <rect x="10" y="10" width="30" height="20" fill="#2f5bea"/>
      <circle cx="70" cy="25" r="10" fill="rgb(230,60,40)" stroke="black" stroke-width="2"/>
    </g>
  </svg>`;
  const parsed = parseSvg(svg);
  assert.equal(parsed.shapes.length, 2);
  assert.deepEqual(parsed.shapes[0].fill, [47, 91, 234]);
  assert.deepEqual(parsed.shapes[1].fill, [230, 60, 40]);
  assert.deepEqual(parsed.shapes[1].stroke, [0, 0, 0]);
  assert.ok(parsed.shapes[1].strokeWidthMm > 0);
  // A 100 × 50 unit viewport is fitted into 180 mm of A4 (15 mm margins).
  assert.equal(parsed.viewportMm.width.toFixed(1), (100 * 25.4 / 96).toFixed(1));
  assert.equal(parsed.shapes[0].box.width, 30 * 1.8);
  assert.deepEqual(parsed.skipped, {});
});

test('web: parseSvg() maps the SVG Y axis onto the CDR one', () => {
  const parsed = parseSvg(
    '<svg width="100" height="100" viewBox="0 0 100 100"><rect x="0" y="0" width="50" height="50" fill="red"/></svg>',
  );
  const [shape] = parsed.shapes;
  // Square in the top-left corner of the viewport → top-left on the page,
  // where y is the *bottom* edge of the box (CDR Y is up).
  assert.ok(shape.box.x < 0, `x=${shape.box.x}`);
  // The top half of the viewport ends at the page centre, so the bottom edge
  // of the box sits at y = 0 and the box is 90 mm tall.
  assert.equal(shape.box.y, 0);
  assert.equal(shape.box.height, 90);
  assert.equal(shape.box.width, 90);
});

test('web: parseSvg() reports what it cannot convert', () => {
  const parsed = parseSvg(
    '<svg width="100" height="100"><image href="x.png"/><text>hi</text><use href="#a"/></svg>',
  );
  assert.equal(parsed.shapes.length, 0);
  assert.deepEqual(parsed.skipped, { image: 1, text: 1, use: 1 });
  assert.match(parsed.warnings.join(' '), /ни одной поддерживаемой фигуры/);
});

test('web: parseSvg() keeps the rotation angle instead of a fake box', () => {
  const parsed = parseSvg(
    '<svg width="100mm" height="100mm"><rect x="10" y="10" width="30" height="20" transform="rotate(45 25 20)"/></svg>',
  );
  assert.equal(parsed.rotated, 1);
  const [shape] = parsed.shapes;
  assert.equal(shape.kind, 'rectangle');
  assert.equal(shape.rotationDeg, -45); // the page axis is flipped, so SVG turns the other way
  // `size` is physical: 100 mm of viewport are fitted into 180 mm of page
  assert.ok(Math.abs(shape.size.width / shape.size.height - 1.5) < 0.001);
  assert.ok(shape.size.width < 30, 'millimetres, not user units');
  assert.match(parsed.warnings[0], /поворот записан матрицей/);
});

test('web: parseSvg() keeps the corner radius of a rounded rect', () => {
  const parsed = parseSvg('<svg width="100mm" height="100mm"><rect x="0" y="0" width="40" height="20" rx="5"/></svg>');
  const [shape] = parsed.shapes;
  // rx = 5 of a 20-unit side, so the radius is a quarter of the height.
  assert.ok(Math.abs(shape.cornerRadiusMm / shape.size.height - 0.25) < 1e-3);
  assert.match(parsed.warnings.join(' '), /скруглённые углы/);
});

test('web: parsePathData() reads the commands exported SVG uses', () => {
  const polygon = parsePathData('M 0 0 L 10 0 L 10 10 Z');
  assert.equal(polygon.length, 1);
  assert.equal(polygon[0].closed, true);
  assert.deepEqual(polygon[0].points, [
    [0, 0],
    [10, 0],
    [10, 10],
  ]);

  const relative = parsePathData('m 10 10 h 20 v 20 h -20 z');
  assert.deepEqual(relative[0].points.at(-1), [10, 30]);

  const curve = parsePathData('M 0 0 C 0 10 10 10 10 0');
  assert.ok(curve[0].points.length > 3, 'a cubic is flattened');

  const arc = parsePathData('M 0 0 A 10 10 0 0 1 20 0');
  const end = arc[0].points.at(-1);
  assert.ok(Math.abs(end[0] - 20) < 0.01 && Math.abs(end[1]) < 0.01);
});

test('web: parseSvg() turns paths, polygons and lines into path objects', () => {
  const parsed = parseSvg(
    `<svg width="100mm" height="100mm">
      <path d="M 10 10 L 40 10 L 25 40 Z" fill="#ff0000"/>
      <polygon points="50,10 90,10 70,40"/>
      <line x1="10" y1="60" x2="90" y2="60" stroke="#000000" stroke-width="2"/>
    </svg>`,
  );
  assert.deepEqual(parsed.skipped, {});
  assert.equal(parsed.shapes.length, 3);
  assert.deepEqual(
    parsed.shapes.map((shape) => [shape.kind, shape.closed]),
    [
      ['path', true],
      ['path', true],
      ['path', false],
    ],
  );
  const triangle = parsed.shapes[0];
  assert.equal(triangle.points.length, 3);
  // A 100 mm page fitted into 180 mm: 30 user units come out as 14.3 mm.
  assert.ok(Math.abs(triangle.box.width / triangle.box.height - 30 / 30) < 0.01);
  // A horizontal line keeps a zero-height box, exactly like Corel's own line.
  assert.equal(parsed.shapes[2].box.height, 0);
});

test('web: parseSvg() scales stroke-width with the element transform', () => {
  const parsed = parseSvg(
    `<svg width="100mm" height="100mm" viewBox="0 0 100 100">
      <rect x="0" y="0" width="20" height="20" fill="none" stroke="#000" stroke-width="2"/>
      <rect x="30" y="0" width="20" height="20" fill="none" stroke="#000" stroke-width="2" transform="scale(2)"/>
    </svg>`,
  );
  const [plain, scaled] = parsed.shapes;
  // The 100 mm viewport is fitted into 180 mm, so 2 user units are 3.6 mm.
  assert.ok(Math.abs(plain.strokeWidthMm - 3.6) < 0.01, 'fit scale only');
  assert.ok(Math.abs(scaled.strokeWidthMm / plain.strokeWidthMm - 2) < 0.01, 'follows scale()');
});

test('web: parseSvg() applies <style> classes like an exporter writes them', () => {
  const parsed = parseSvg(
    `<svg width="100mm" height="100mm" viewBox="0 0 100 100">
      <style>.cls-1{fill:#c00;stroke:#00c;stroke-width:2}.hidden{display:none}
             #named{fill:none;stroke:#0a0}rect.wide{fill:#0c0}</style>
      <rect class="cls-1 wide" x="10" y="10" width="30" height="30"/>
      <rect class="hidden" x="50" y="10" width="30" height="30"/>
      <ellipse id="named" cx="60" cy="70" rx="20" ry="10"/>
    </svg>`,
  );
  assert.equal(parsed.shapes.length, 2, 'the hidden rect is dropped');
  const [rect, ellipse] = parsed.shapes;
  // `rect.wide` (specificity 11) beats `.cls-1` (10).
  assert.deepEqual(rect.fill, [0, 204, 0]);
  assert.deepEqual(rect.stroke, [0, 0, 204]);
  assert.ok(rect.strokeWidthMm > 0);
  assert.equal(ellipse.fill, null);
  assert.deepEqual(ellipse.stroke, [0, 170, 0]);
  assert.match(parsed.warnings.join(' '), /скрытые элементы \(1\)/);
});

test('web: parseSvg() reports paint it cannot carry', () => {
  const parsed = parseSvg(
    `<svg width="100mm" height="100mm" viewBox="0 0 100 100">
      <defs><linearGradient id="g"><stop offset="0" stop-color="#f00"/></linearGradient></defs>
      <rect x="0" y="0" width="40" height="40" fill="url(#g)"/>
      <circle cx="70" cy="20" r="15" fill="#000" fill-opacity="0.4"/>
    </svg>`,
  );
  // Definitions are a library, not artwork: they never show up as "skipped".
  assert.deepEqual(parsed.skipped, {});
  assert.equal(parsed.shapes.length, 2);
  // A one-stop gradient has no ramp direction, so it stays flat.
  assert.match(parsed.warnings.join(' '), /радиальный градиент\/узор\/градиентная обводка \(1\)/);
  assert.match(parsed.warnings.join(' '), /прозрачность \(1\)/);
});

test('web: parseSvg() flattens translucent paint over the white page', () => {
  const parsed = parseSvg(
    `<svg width="100mm" height="100mm" viewBox="0 0 100 100">
      <circle cx="50" cy="50" r="30" fill="#000" fill-opacity="0.4"/>
      <rect x="0" y="0" width="10" height="10" fill="rgba(255,0,0,0.5)"/>
      <rect x="20" y="0" width="10" height="10" fill="#00ff0080"/>
    </svg>`,
  );
  // CDR's CMYK slots have no alpha: 40 % black on white is the grey Corel can
  // store, which is what the shape looks like in the browser.
  assert.deepEqual(parsed.shapes[0].fill, [153, 153, 153]);
  assert.deepEqual(parsed.shapes[1].fill, [255, 128, 128]);
  assert.deepEqual(parsed.shapes[2].fill, [127, 255, 127]);
  assert.match(parsed.warnings.join(' '), /прозрачность \(3\) сведена к белому фону/);
});

test('web: parseSvg() writes a sheared rectangle as an exact contour', () => {
  const parsed = parseSvg(
    `<svg width="100mm" height="100mm" viewBox="0 0 100 100">
      <rect x="20" y="20" width="40" height="30" fill="#08c" transform="skewX(25)"/>
    </svg>`,
  );
  assert.equal(parsed.shapes.length, 1);
  const [shape] = parsed.shapes;
  // A CDR rectangle stores rotation and scale, not shear: the outline travels as
  // a path so the parallelogram stays exact.
  assert.equal(shape.kind, 'path');
  assert.equal(shape.contours.length, 1);
  assert.equal(shape.contours[0].points.length, 4);
  assert.match(parsed.warnings.join(' '), /скошенный элемент записан контуром/);
});

test('web: parseSvg() carries stroke caps and joins, and reports dashes', () => {
  const parsed = parseSvg(
    `<svg width="100mm" height="100mm" viewBox="0 0 100 100">
      <path d="M10 50 L50 50 L50 90" fill="none" stroke="#000" stroke-width="10"
            stroke-linecap="round" stroke-linejoin="bevel" stroke-miterlimit="8"/>
      <path d="M10 10 L90 10" fill="none" stroke="#000" stroke-width="4" stroke-dasharray="10 6"/>
    </svg>`,
  );
  const [capped, dashed] = parsed.shapes;
  assert.equal(capped.strokeCap, 1);
  assert.equal(capped.strokeJoin, 2);
  assert.equal(capped.miterLimit, 8);
  assert.equal(dashed.strokeCap, undefined, 'no attribute means "leave the default"');
  assert.match(parsed.warnings.join(' '), /пунктирная обводка \(1\) записана сплошной/);
});

test('web: parseSvg() expands <use> references, including symbols', () => {
  const parsed = parseSvg(
    `<svg width="100mm" height="100mm" viewBox="0 0 100 100">
      <defs>
        <symbol id="dot" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="#c00"/></symbol>
        <g id="pair"><use href="#dot" x="0"/><use href="#dot" x="30"/></g>
      </defs>
      <use href="#pair" x="10" y="20"/>
      <use href="#missing" x="50"/>
    </svg>`,
  );
  // Two circles per group, one group: the sprite is cloned, not skipped.
  assert.equal(parsed.shapes.length, 2);
  assert.equal(parsed.shapes[0].kind, 'ellipse');
  // The unresolved reference is reported instead of vanishing.
  assert.equal(parsed.skipped.use, 1);
  assert.match(parsed.warnings.join(' '), /<use> \(1\) не разрешён/);
});

test('web: parseSvg() keeps linear gradients and flattens the rest', () => {
  const parsed = parseSvg(
    `<svg width="100mm" height="100mm" viewBox="0 0 100 100">
      <defs>
        <linearGradient id="base"><stop offset="0" stop-color="#000"/><stop offset="1" stop-color="#fff"/></linearGradient>
        <linearGradient id="inherited" href="#base"/>
        <radialGradient id="warm">
          <stop offset="0" stop-color="#f00"/><stop offset="0.5" stop-color="#f00"/>
          <stop offset="1" stop-color="#00f"/>
        </radialGradient>
      </defs>
      <rect x="0" y="0" width="40" height="40" fill="url(#inherited)"/>
      <rect x="50" y="0" width="40" height="40" fill="url(#warm)" stroke="url(#inherited)"/>
    </svg>`,
  );
  const [first, second] = parsed.shapes;
  // `href` inheritance is honoured: a two-stop linear gradient becomes a
  // fountain fill, and the flat CMYK fallback still carries the mid colour.
  assert.deepEqual(first.fill, [128, 128, 128]);
  assert.deepEqual(first.fillGradient, { angleDeg: 0, from: [0, 0, 0], to: [255, 255, 255] });
  // A radial gradient has no ramp direction; it stays flat and says so.
  assert.equal(second.fillGradient, undefined);
  assert.deepEqual(second.fill, [255, 0, 0]);
  // A gradient stroke cannot be a fountain fill in the template.
  assert.deepEqual(second.stroke, [128, 128, 128]);
  assert.match(parsed.warnings.join(' '), /фонтанная заливка \(1\)/);
  assert.match(parsed.warnings.join(' '), /радиальный градиент\/узор\/градиентная обводка \(1\)/);
});

test('web: parseSvg() takes the gradient angle from the ramp, not from the box', () => {
  // A ramp built along the box diagonal must report the diagonal's angle in
  // page space: `y` grows downwards in SVG, and the page is Y-up, so a ramp
  // towards the lower right is 315° here — exactly the angle Corel writes for
  // `samples/test.cdr` (306°) plus the 90° offset the CDR stores.
  const parsed = parseSvg(
    `<svg width="100mm" height="100mm" viewBox="0 0 100 100">
      <defs>
        <linearGradient id="d" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="10" y2="10">
          <stop offset="0" stop-color="#000"/><stop offset="1" stop-color="#fff"/>
        </linearGradient>
        <linearGradient id="h"><stop offset="0" stop-color="#f00"/><stop offset="0.5" stop-color="#0f0"/><stop offset="1" stop-color="#00f"/></linearGradient>
      </defs>
      <rect x="10" y="10" width="30" height="30" fill="url(#d)"/>
      <rect x="50" y="10" width="30" height="30" fill="url(#h)"/>
    </svg>`,
  );
  // `gradientUnits="userSpaceOnUse"` keeps the ramp in user units, so the
  // aspect ratio of the box does not bend it — only the element matrix does.
  assert.deepEqual(parsed.shapes[0].fillGradient, {
    angleDeg: 315,
    from: [0, 0, 0],
    to: [255, 255, 255],
  });
  // Three stops collapse to the two ends, and the object says so.
  assert.deepEqual(parsed.shapes[1].fillGradient, {
    angleDeg: 0,
    from: [255, 0, 0],
    to: [0, 0, 255],
  });

  // `gradientTransform` rotates the ramp inside the element: 90° clockwise on
  // screen is a downward ramp, i.e. 270° in the Y-up page space.
  const rotated = parseSvg(
    `<svg width="100mm" height="100mm" viewBox="0 0 100 100">
      <defs><linearGradient id="r" gradientTransform="rotate(90 0.5 0.5)">
        <stop offset="0" stop-color="#000"/><stop offset="1" stop-color="#fff"/>
      </linearGradient></defs>
      <rect x="10" y="10" width="40" height="40" fill="url(#r)"/>
    </svg>`,
  );
  assert.equal(rotated.shapes[0].fillGradient.angleDeg, 270);
  assert.match(parsed.warnings.join(' '), /сведён к двум цветам/);
});

test('web: parseSvg() reports clipping and masks it cannot carry', () => {
  const parsed = parseSvg(
    `<svg width="100mm" height="100mm" viewBox="0 0 100 100">
      <defs><clipPath id="c"><rect width="10" height="10"/></clipPath></defs>
      <rect x="0" y="0" width="40" height="40" fill="#0c0" clip-path="url(#c)"/>
      <rect x="50" y="0" width="40" height="40" fill="#00c" mask="url(#m)"/>
    </svg>`,
  );
  assert.equal(parsed.shapes.length, 2);
  assert.match(parsed.warnings.join(' '), /обрезка\/маска \(2\)/);
});

test('web: parseTransform() composes matrix/translate/scale/rotate', () => {
  assert.deepEqual(parseTransform('translate(10,5)'), { a: 1, b: 0, c: 0, d: 1, e: 10, f: 5 });
  const scaled = parseTransform('scale(2) translate(3,0)');
  assert.equal(scaled.a, 2);
  assert.equal(scaled.e, 6);
  const rotated = parseTransform('rotate(90)');
  assert.ok(Math.abs(rotated.a) < 1e-9 && Math.abs(rotated.b - 1) < 1e-9);
  assert.deepEqual(parseTransform(undefined), { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
});

test('web: buildVectorCdr() produces real CDR objects from SVG', () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200mm" height="120mm" viewBox="0 0 200 120">
    <rect x="10" y="10" width="80" height="50" fill="#2f5bea"/>
    <circle cx="150" cy="40" r="25" fill="rgb(230,60,40)"/>
    <ellipse cx="60" cy="95" rx="40" ry="18" fill="#14a05a" stroke="#000000" stroke-width="1.5"/>
  </svg>`;
  const template = file(path.basename(VECTOR_TEMPLATE.path));
  const result = buildVectorCdr(template, svg);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.skipped, {});
  assert.equal(result.placed.length, 3);
  assert.deepEqual(result.placed.map((item) => item.kind), ['rectangle', 'ellipse', 'ellipse']);

  const doc = CdrDocument.open(result.bytes);
  const objects = [...doc.objects()].filter((object) => object.bbox);
  assert.equal(objects.length, 3);
  assert.equal(objects[0].geometry.type, 'rectangle');
  assert.equal(objects[1].geometry.type, 'ellipse');
  // The stored CMYK is the inverse of the press model, so #2f5bea comes back as
  // the nearest printable blue instead of the washed-out device recipe.
  assert.equal(objects[0].fill.space, 'cmyk');
  const blue = cmykToRgb(objects[0].fill);
  assert.ok(blue.b > 180 && blue.g < 160, `blue renders as ${blue.r},${blue.g},${blue.b}`);
  // 1.5 user units on a 180 mm wide rendering of a 200-unit viewBox.
  const expectedStroke = 1.5 * (180 / 200);
  assert.ok(
    Math.abs(objects[2].stroke.widthMm - expectedStroke) < 0.05,
    `stroke ${objects[2].stroke.widthMm} vs ${expectedStroke}`,
  );
  // Aspect ratio of the 200 × 120 mm page is preserved.
  const widths = result.placed.map((item) => item.boxMm.width);
  assert.ok(Math.abs(widths[0] / result.placed[0].boxMm.height - 80 / 50) < 0.01);
});

test('web: buildVectorCdr() writes a gradient as a fountain fill', () => {
  const template = file(path.basename(VECTOR_TEMPLATE.path));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="120mm" height="120mm" viewBox="0 0 120 120">
    <defs>
      <linearGradient id="down" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="40" y2="40">
        <stop offset="0" stop-color="#000000"/><stop offset="1" stop-color="#ffffff"/>
      </linearGradient>
    </defs>
    <rect x="10" y="10" width="40" height="40" fill="url(#down)"/>
  </svg>`;
  const result = buildVectorCdr(template, svg, { pageMm: { width: 120, height: 120 } });
  assert.deepEqual(result.warnings, ['фонтанная заливка (1): два крайних цвета и угол градиента']);

  const doc = CdrDocument.open(result.bytes);
  const object = [...doc.objects()].find((item) => item.bbox);
  // The ramp points to the lower right, which is 315° in the Y-up page space.
  assert.ok(object.fillGradient, 'the fill came back as a fountain fill');
  assert.equal(object.fillGradient.angle, 315);
  assert.equal(object.fillGradient.from.k, 255);
  assert.equal(object.fillGradient.to.k, 0);

  // ...and the exporter turns it back into the same gradient line.
  const svgOut = doc.toSVG();
  const gradient = /<linearGradient id="grad-\d+" gradientUnits="userSpaceOnUse" x1="([-\d.]+)" y1="([-\d.]+)" x2="([-\d.]+)" y2="([-\d.]+)">/.exec(svgOut);
  assert.ok(gradient, 'the exported SVG carries a gradient');
  const [x1, y1, x2, y2] = gradient.slice(1).map(Number);
  assert.ok(x2 > x1 && y2 < y1, `ramp ${x1},${y1} → ${x2},${y2} keeps its direction`);
});

test('web: buildVectorCdr() reports skipped elements and refuses empty SVG', () => {
  const template = file(path.basename(VECTOR_TEMPLATE.path));
  const mixed = `<svg width="100" height="100"><rect width="40" height="40"/><text>x</text></svg>`;
  const result = buildVectorCdr(template, mixed);
  assert.deepEqual(result.skipped, { text: 1 });
  assert.equal(result.placed.length, 1);

  assert.throws(
    () => buildVectorCdr(template, '<svg width="10" height="10"><text>x</text></svg>'),
    /нет поддерживаемых фигур.*text/,
  );
});

test('web: buildVectorCdr() writes rotated objects as real matrices', () => {
  const template = file(path.basename(VECTOR_TEMPLATE.path));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200mm" height="200mm" viewBox="0 0 200 200">
    <rect x="60" y="80" width="60" height="30" fill="#dd2222" transform="rotate(30 90 95)"/>
  </svg>`;
  const pageMm = { width: 210, height: 297 };
  const parsed = parseSvg(svg, { pageMm, marginMm: 15 });
  const shape = parsed.shapes[0];
  assert.equal(shape.rotationDeg, -30);

  const result = buildVectorCdr(template, svg, { pageMm, marginMm: 15 });
  const doc = CdrDocument.open(result.bytes);
  const object = [...doc.objects()].find((item) => item.bbox);
  const matrix = object.transform.matrix;
  const angle = (shape.rotationDeg * Math.PI) / 180; // already in page space
  assert.ok(Math.abs(matrix.xx - Math.cos(angle)) < 1e-6, 'the rotation survives');
  assert.ok(Math.abs(matrix.yx - Math.sin(angle)) < 1e-6, 'the rotation survives');
  assert.ok(Math.abs(Math.hypot(matrix.xx, matrix.yx) - 1) < 1e-6, 'pure rotation, no scale');
  // The stored box is the box of the rotated rectangle, and it agrees with
  // what the SVG parser measured before writing.
  const placedBox = result.placed[0].boxMm;
  assert.ok(Math.abs(placedBox.height - shape.box.height) < 0.05, 'rotated box height');
  assert.ok(Math.abs(placedBox.width - shape.box.width) < 0.05, 'rotated box width');
});

test('web: buildVectorCdr() writes paths and polygons from the path template', () => {
  const template = file(path.basename(VECTOR_TEMPLATE.path));
  const pathTemplate = file(path.basename(PATH_TEMPLATE.path));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200mm" height="200mm" viewBox="0 0 200 200">
    <path d="M 20 20 L 80 20 L 50 70 Z" fill="#2040c0"/>
    <polyline points="100,20 160,40 100,70" fill="none" stroke="#000000" stroke-width="2"/>
    <path d="M 20 120 C 40 90 80 150 120 120" fill="none" stroke="#c02020"/>
  </svg>`;
  const result = buildVectorCdr(template, svg, { pathTemplateBytes: pathTemplate });
  assert.equal(result.placed.length, 3);
  assert.ok(result.placed.every((item) => item.kind === 'path'));

  const doc = CdrDocument.open(result.bytes);
  const objects = [...doc.objects()].filter((item) => item.bbox);
  assert.equal(objects.length, 3);
  const [triangle, polyline, curve] = objects;
  assert.equal(triangle.loda.geometry.closed, true);
  // A closed contour repeats its first point, exactly like Corel's own paths.
  assert.equal(triangle.loda.geometry.points.length, 4);
  assert.equal(polyline.loda.geometry.closed, false);
  assert.ok(curve.loda.geometry.points.length > 4, 'the curve is flattened into a polyline');
  assert.ok(curve.stroke.widthMm > 0, 'the stroke width is written');
  assert.equal(triangle.fill.space, 'cmyk');
});

test('web: parseSvg() keeps the subpaths of one <path> in one object', () => {
  // A filled square with a hole is ONE path with two subpaths, the inner one
  // wound the other way. Splitting them would fill the hole solid.
  const parsed = parseSvg(
    `<svg width="100mm" height="100mm" viewBox="0 0 100 100">
      <path d="M 10 10 H 90 V 90 H 10 Z M 35 35 V 65 H 65 V 35 Z" fill="#000"/>
    </svg>`,
  );
  assert.equal(parsed.shapes.length, 1);
  const [shape] = parsed.shapes;
  assert.equal(shape.kind, 'path');
  assert.equal(shape.contours.length, 2);
  assert.deepEqual(
    shape.contours.map((contour) => contour.points.length),
    [4, 4],
  );
  assert.equal(shape.points.length, 8, 'points stay flattened for the writer');
  assert.equal(shape.closed, true);
});

test('web: buildVectorCdr() keeps a hole a hole', () => {
  const template = file(path.basename(VECTOR_TEMPLATE.path));
  const pathTemplate = file(path.basename(PATH_TEMPLATE.path));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100mm" height="100mm" viewBox="0 0 100 100">
    <path d="M 10 10 H 90 V 90 H 10 Z M 35 35 V 65 H 65 V 35 Z" fill="#000000"/>
  </svg>`;
  const result = buildVectorCdr(template, svg, { pathTemplateBytes: pathTemplate });
  assert.equal(result.placed.length, 1, 'one object, not two');
  const doc = CdrDocument.open(result.bytes);
  const object = [...doc.objects()].find((item) => item.bbox);
  const points = object.loda.geometry.points;
  // Four corners per square, each contour repeats its first point to close.
  assert.equal(points.length, 10);
  // Both contours carry the "closed contour" start marker.
  assert.deepEqual(
    points.filter((point) => (point.flag & 0x08) !== 0 && (point.flag & 0xc0) === 0).length,
    2,
  );
  assert.equal(object.loda.geometry.closed, true);
});

test('web: buildVectorCdr() asks for the path template explicitly', () => {
  const template = file(path.basename(VECTOR_TEMPLATE.path));
  assert.throws(
    () => buildVectorCdr(template, '<svg width="100" height="100"><path d="M0 0 L 10 10 Z"/></svg>'),
    /pathTemplateBytes/,
  );
});

test('web: the vector template list stays in sync with the corpus', () => {
  const doc = open(path.basename(VECTOR_TEMPLATE.path));
  const kinds = [...doc.objects()].filter((object) => object.bbox).map((object) => object.geometry?.type);
  assert.ok(kinds.includes('rectangle'), 'template has a rectangle');
  assert.ok(kinds.includes('ellipse'), 'template has an ellipse');
});

/* --------------------------------------------------- preview fidelity check */

test('web: previewPng() finds CorelDRAW’s own thumbnail', () => {
  const doc = open('test.cdr');
  const preview = previewPng(doc, 1);
  assert.ok(preview);
  assert.equal(preview.name, 'previews/page1.png');
  // PNG signature: the bytes are a real image, not a placeholder.
  assert.deepEqual([...preview.bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal(previewPng(doc, 2), null, 'single-page documents have one preview');
});

test('web: PNG preview dimensions and byte size are checked before browser decoding', () => {
  const doc = open('test.cdr');
  const entry = doc.archive.zip.entry('previews/page1.png');
  const original = entry.data();
  const oversized = original.slice();
  new DataView(oversized.buffer, oversized.byteOffset, oversized.byteLength).setUint32(16, 5000, false);
  new DataView(oversized.buffer, oversized.byteOffset, oversized.byteLength).setUint32(20, 5000, false);
  entry.setData(oversized);
  assert.throws(() => previewPng(doc, 1), /maxPixels/);
  const boundary = original.slice();
  const header = new DataView(boundary.buffer, boundary.byteOffset, boundary.byteLength);
  header.setUint32(16, 2048, false);
  header.setUint32(20, 2048, false);
  entry.setData(boundary);
  assert.equal(previewPng(doc, 1).bytes.length, boundary.length);
  header.setUint32(16, 0, false);
  entry.setData(boundary);
  assert.throws(() => previewPng(doc, 1), /invalid PNG preview dimensions/);

  const malformed = original.slice();
  malformed[0] = 0;
  entry.setData(malformed);
  assert.throws(() => previewPng(doc, 1), /signature\/IHDR/);

  // Declared size is checked before inflating or reading any bytes.
  entry.uncompressedSize = 16 * 1024 * 1024 + 1;
  entry.data = () => { throw new Error('unexpected read'); };
  assert.throws(() => previewPng(doc, 1), /PNG preview exceeds/);
});

test('web: previewPng() follows the page index', () => {
  const doc = open('re25_page2.cdr');
  assert.ok(previewPng(doc, 1));
  assert.ok(previewPng(doc, 2));
  assert.equal(previewPng(doc, 3), null);
  assert.equal(previewPng(doc, 0), null);
});

test('web: pngDataUrl() emits a PNG data URI', () => {
  const url = pngDataUrl(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  assert.match(url, /^data:image\/png;base64,iVBORw/);
});

test('web: comparePixels() scores identical renders as a full match', () => {
  const pixels = new Uint8ClampedArray([255, 255, 255, 255, 10, 20, 30, 255]);
  const stats = comparePixels(pixels, pixels);
  assert.equal(stats.totalPixels, 2);
  assert.equal(stats.differingPixels, 0);
  assert.equal(stats.matchPct, 100);
  assert.equal(stats.meanError, 0);
  assert.equal(stats.maxError, 0);
});

test('web: comparePixels() keeps small colour shifts inside the tolerance', () => {
  const ours = new Uint8ClampedArray([229, 9, 127, 255, 229, 9, 127, 255]);
  const theirs = new Uint8ClampedArray([229, 33, 127, 255, 229, 9, 60, 255]);
  const stats = comparePixels(ours, theirs, { tolerance: 30 });
  assert.equal(stats.differingPixels, 1, 'the second pixel is 67 levels out');
  assert.equal(stats.maxError, 67);
  assert.equal(stats.matchPct, 50);
  assert.equal(stats.meanError, 45.5, '(24 + 67) / 2');
});

test('web: comparePixels() rejects buffers of different sizes', () => {
  assert.throws(() => comparePixels(new Uint8ClampedArray(8), new Uint8ClampedArray(4)));
});

test('web: columnMeans() averages each column over the rows', () => {
  // Two rows: a red column shading 200 → 100, a blue one shading 100 → 200.
  const rgba = new Uint8ClampedArray([
    200, 0, 0, 255, 0, 0, 100, 255,
    100, 0, 0, 255, 0, 0, 200, 255,
  ]);
  assert.deepEqual(columnMeans(rgba, 2), [150, 0, 0, 0, 0, 150]);
  assert.throws(() => columnMeans(new Uint8ClampedArray(8), 3));
});

test('web: compareColumns() scores a two-pixel-tall strip column by column', () => {
  // A 726 × 8 mm strip whose thumbnail is four columns wide and two rows tall:
  // per-pixel comparison would count both rows, and both rows say the same.
  const ours = new Uint8ClampedArray(4 * 2 * 4);
  const theirs = new Uint8ClampedArray(4 * 2 * 4);
  const paint = (buffer, column, rgb) => {
    for (let y = 0; y < 2; y += 1) buffer.set([...rgb, 255], (y * 4 + column) * 4);
  };
  paint(ours, 0, [0, 0, 0]);
  paint(ours, 1, [255, 0, 0]);
  paint(ours, 2, [255, 255, 255]);
  paint(ours, 3, [0, 0, 255]);
  paint(theirs, 0, [0, 0, 0]);
  paint(theirs, 1, [255, 0, 0]);
  paint(theirs, 2, [255, 255, 255]);
  paint(theirs, 3, [0, 0, 200]);
  const stats = compareColumns(ours, theirs, 4);
  assert.equal(stats.totalPixels, 4, 'one sample per column, not per pixel');
  assert.equal(stats.differingPixels, 1, 'only the blue column is 55 levels out');
  assert.equal(stats.matchPct, 75);
  assert.equal(stats.maxError, 55);
  assert.equal(stats.coarse, true, 'two rows cannot resolve a bar strip');
  assert.equal(stats.height, 2);
  assert.throws(() => compareColumns(new Uint8ClampedArray(8), new Uint8ClampedArray(4), 2));
});

test('web: diffOverlay() paints matches white and misses red', () => {
  const same = new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 255]);
  const other = new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 255]);
  const overlay = diffOverlay(same, other);
  assert.equal(overlay.length, 8);
  assert.deepEqual([...overlay.subarray(0, 4)], [255, 255, 255, 255]);

  const big = new Uint8ClampedArray([0, 0, 0, 255]);
  const far = new Uint8ClampedArray([255, 255, 255, 255]);
  const hot = diffOverlay(big, far);
  assert.equal(hot[0], 255, 'red stays saturated');
  assert.ok(hot[1] < 60 && hot[2] < 60, 'green/blue are pushed down');
});

test('web: verdict() grades the match', () => {
  assert.equal(verdict({ matchPct: 99.5, meanError: 0.2, tolerance: 24 }).tone, 'ok');
  assert.equal(verdict({ matchPct: 95, meanError: 2, tolerance: 24 }).tone, 'warn');
  assert.equal(verdict({ matchPct: 60, meanError: 9, tolerance: 24 }).tone, 'off');
  assert.match(
    verdict({ matchPct: 98.94, meanError: 1.2, tolerance: 24 }).label,
    /98,9 % · среднее отклонение 1,2\/255/,
  );
  assert.match(
    verdict({ matchPct: 100, meanError: 0, tolerance: 24 }, 'исходным SVG').label,
    /^совпадение с исходным SVG 100,0 %/,
  );
});

test('web: contentCrop() finds the box the vector writer used', () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200mm" height="120mm" viewBox="0 0 200 120">
    <rect x="10" y="10" width="80" height="50" fill="#2f5bea"/>
    <rect x="120" y="60" width="60" height="40" fill="#e63c28"/>
  </svg>`;
  const template = file(path.basename(VECTOR_TEMPLATE.path));
  const result = buildVectorCdr(template, svg);
  const page = CdrDocument.open(result.bytes).pageSizeMm();
  const plan = contentCrop({
    pageMm: page,
    aspect: 200 / 120,
    marginMm: VECTOR_MARGIN_MM,
    width: 512,
  });

  assert.equal(plan.reference.width, 512);
  assert.ok(Math.abs(plan.reference.height - 512 / (200 / 120)) <= 1, 'reference keeps the aspect');
  assert.ok(Math.abs(plan.page.width / plan.page.height - page.width / page.height) < 0.01);

  // The crop, converted back to millimetres, is the centred page minus margins.
  const perMm = plan.page.width / page.width;
  const crop = {
    x: plan.crop.sx / perMm - page.width / 2,
    y: page.height / 2 - (plan.crop.sy + plan.crop.sh) / perMm,
    width: plan.crop.sw / perMm,
    height: plan.crop.sh / perMm,
  };
  assert.ok(Math.abs(crop.width - (page.width - 2 * VECTOR_MARGIN_MM)) < 0.5, 'full width inside margins');
  assert.ok(Math.abs(crop.x + crop.width / 2) < 0.5, 'horizontally centred');
  assert.ok(Math.abs(crop.y + crop.height / 2) < 0.5, 'vertically centred');
  for (const placed of result.placed) {
    const box = placed.boxMm;
    assert.ok(box.x >= crop.x - 0.1 && box.x + box.width <= crop.x + crop.width + 0.1, 'inside the crop');
    assert.ok(box.y >= crop.y - 0.1 && box.y + box.height <= crop.y + crop.height + 0.1, 'inside the crop');
  }
});

test('web: contentCrop() letterboxes a tall drawing', () => {
  const pageMm = { width: 210, height: 297 };
  const plan = contentCrop({ pageMm, aspect: 0.5, marginMm: 15, width: 400 });
  const perMm = plan.page.width / pageMm.width;
  // 0.5 aspect is taller than the margins allow, so height is the limit.
  assert.ok(Math.abs(plan.crop.sh / perMm - 267) < 0.5);
  assert.ok(Math.abs(plan.crop.sw / perMm - 267 * 0.5) < 0.5);
});

test('web: regionStats() scores one object out of a whole page', () => {
  // A 10 × 10 page for a 10 × 10 mm sheet: one pixel is one millimetre.
  const width = 10;
  const height = 10;
  const white = new Uint8ClampedArray(width * height * 4).fill(255);
  const actual = new Uint8ClampedArray(white);
  const expected = new Uint8ClampedArray(white);
  // A 3 × 3 px black square at x 1…3, y 2…4, only in our render.
  for (let y = 2; y < 5; y += 1) {
    for (let x = 1; x < 4; x += 1) {
      const at = (y * width + x) * 4;
      actual[at] = 0;
      actual[at + 1] = 0;
      actual[at + 2] = 0;
    }
  }
  const pageMm = { width: 10, height: 10 };
  // The model is Y-up, so rows 2…4 are y 0…3 mm; columns 1…3 are x −4…−1 mm.
  const box = { x: -4, y: 0, width: 3, height: 3 };
  const stats = regionStats(actual, expected, width, box, pageMm);
  assert.equal(stats.pixels, 9);
  assert.equal(stats.differingPixels, 9);
  assert.equal(stats.matchPct, 0);
  assert.equal(stats.meanError, 255);

  // Nothing there: an exact match, not an empty region.
  const clean = regionStats(actual, expected, width, { x: 1, y: -4, width: 4, height: 3 }, pageMm);
  assert.equal(clean.matchPct, 100);
  assert.ok(clean.pixels > 0);

  // A box that clamps away entirely reports null instead of 100 %.
  assert.equal(regionStats(actual, expected, width, { x: -100, y: -100, width: 1, height: 1 }, pageMm), null);
  // ...and a box that runs off the page is clamped, not an error.
  const clamped = regionStats(actual, expected, width, { x: -50, y: -50, width: 100, height: 100 }, pageMm);
  assert.equal(clamped.pixels, width * height);
  // Buffers of different sizes are a programming error.
  assert.throws(() => regionStats(actual, expected.subarray(4), width, box, pageMm), /same size/);
});

test('web: provisional vector toggle is forwarded to the SVG exporter', () => {
  const doc = open('re02_rect.cdr');
  const object = [...doc.objects()].find(o => o.geometry);
  object.unplacedVectorContainer = 'clpt';
  object.salvaged = true;
  assert.equal(describe(doc).diagnostics.unplacedVectorObjects, 1);
  object.loda.containerFill = { status: 'unresolved', reason: 'unsupported-version' };
  assert.deepEqual(describe(doc).diagnostics.containerFills, { resolved: 0, unresolved: 1, nested: 1, rendered: false });
  assert.match(pageSvg(doc, 1), new RegExp(`data-id="${object.id}"`));
  assert.doesNotMatch(pageSvg(doc, 1, { includeUnplacedVectors: false }), new RegExp(`data-id="${object.id}"`));
  assert.match(pageSvg(doc, 1, { includeUnplacedVectors: true }), new RegExp(`data-id="${object.id}"`));
});

test('web: filtered frame and page detection ignore omitted off-page subtrees', () => {
  const doc = open('re02_rect.cdr');
  const object = [...doc.objects()].find(o => o.geometry);
  object.unplacedVectorContainer = 'clpt';
  object.bbox = { x: 1000, y: 1000, width: 10, height: 10 };
  assert.equal(doc.pageFrame(1), 'content');
  assert.equal(doc.pageFrame(1, { includeUnplacedVectors: false }), 'page');
  assert.equal(doc.contentBox(1, { includeUnplacedVectors: false }), null);
  assert.match(pageSvg(doc, 1, { frame: 'content', includeUnplacedVectors: false }), /viewBox="0 0 210 297"/);
});


test('web: pageSvg forwards the experimental container option without enabling it by default', () => {
  const doc = open('re02_rect.cdr');
  const original = doc.toSVG.bind(doc);
  /** @type {any[]} */ const calls = [];
  doc.toSVG = options => { calls.push(options); return original(options); };
  pageSvg(doc, 1);
  pageSvg(doc, 1, { experimentalContainerClips: true });
  assert.equal(calls[0].experimentalContainerClips, undefined);
  assert.equal(calls[1].experimentalContainerClips, true);
});
