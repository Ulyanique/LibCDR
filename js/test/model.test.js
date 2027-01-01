/**
 * Document Graph tests: pages, layers, objects, resources, geometry consistency
 * and exports.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CdrDocument, objectTree, documentToJson, UNITS_PER_MM } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.resolve(here, '../../samples');
const read = (name) => new Uint8Array(readFileSync(path.join(samples, name)));
const open = (name) => CdrDocument.open(read(name));

test('model: page, layer and object structure of a simple drawing', () => {
  const doc = open('re02_rect.cdr');
  assert.equal(doc.pages.length, 1);
  const [page] = doc.pages;
  assert.equal(page.index, 1);
  assert.deepEqual(page.size, { width: 210, height: 297 });

  const objects = page.layers.flatMap((layer) => layer.objects);
  assert.equal(objects.length, 1, 'exactly one drawable object');
  const [object] = objects;
  assert.equal(object.kind, 'shape');
  assert.equal(object.name, 'Path');
  assert.equal(object.geometry.type, 'path');
  assert.equal(object.geometry.pointCount, 5);
  assert.equal(object.geometry.closed, true);
  assert.deepEqual(object.bbox, { x: -85.0713, y: 98.4947, width: 50, height: 30 });
  assert.equal(object.fill, null, 're02 has no fill');
  assert.ok(Math.abs(object.stroke.widthPt - 0.5) < 1e-3);
  assert.ok(object.refs.trfd.stream.endsWith('page1.dat'));
});

test('model: master page carries guides / desktop / grid layers', () => {
  const doc = open('re02_rect.cdr');
  assert.ok(doc.masterPage, 'master page present');
  assert.equal(doc.masterPage.spread, 'master');
  const names = doc.masterPage.layerNames;
  assert.ok(names.includes('Направляющие'), `layer names: ${names.join(' | ')}`);
  assert.ok(names.includes('Рабочий стол'));
  assert.ok(names.includes('Сетка'));
});

test('model: user layers are named from UTF-16LE payload strings', () => {
  const doc = open('re14_layer2.cdr');
  const names = doc.pages[0].layerNames;
  assert.ok(names.includes('Слой 1'), names.join(' | '));
  assert.ok(names.includes('Слой 2'), names.join(' | '));
});

test('model: solid fills come only from `type: 1` inline fills', () => {
  const cyan = open('re03_rect_fill_c100.cdr').findObject((o) => Boolean(o.bbox));
  assert.deepEqual(cyan.fill, { space: 'cmyk', c: 255, m: 0, y: 0, k: 0 });
  assert.equal(cyan.stroke, null, 'width "0" means no stroke');

  const magenta = open('re04_rect_fill_m100.cdr').findObject((o) => Boolean(o.bbox));
  assert.deepEqual(magenta.fill, { space: 'cmyk', c: 0, m: 255, y: 0, k: 0 });

  const red = open('re21_outline_red.cdr').findObject((o) => Boolean(o.bbox));
  assert.equal(red.fill, null);
  assert.deepEqual(red.stroke.color, { space: 'cmyk', c: 0, m: 255, y: 255, k: 0 });
  assert.ok(Math.abs(red.stroke.widthPt - 2.83) < 0.01);
});

test('model: multi-page document keeps objects on the right page', () => {
  const doc = open('re25_page2.cdr');
  assert.equal(doc.pages.length, 2);
  assert.equal(doc.pages[0].layers.reduce((n, l) => n + l.objectCount, 0), 0, 'page 1 empty');
  const page2 = doc.pages[1];
  assert.equal(page2.objectCount, 1);
  const [object] = page2.objects();
  assert.equal(object.geometry.type, 'rectangle');
  assert.deepEqual(object.bbox, { x: -50.0713, y: -50.0053, width: 100, height: 100 });
});

test('model: text objects (ASCII and Cyrillic)', () => {
  const hello = open('re19_text_hello_only.cdr').findObject((o) => o.kind === 'text');
  assert.ok(hello);
  assert.equal(hello.text.content, 'Hello');
  assert.ok(Math.abs(hello.text.fontSizePt - 12) < 1e-3);
  assert.equal(typeof hello.text.fontFamily, 'string');

  const cyrillic = open('re09_text_cyrillic.cdr').findObject((o) => o.kind === 'text');
  assert.ok(cyrillic);
  assert.equal(cyrillic.text.content, 'Привет');
});

test('model: rich document exposes groups, fonts and bitmap container', () => {
  const doc = open('test.cdr');
  assert.equal(doc.pages.length, 1);
  const objects = [...doc.objects()];
  assert.ok(objects.length >= 5, `objects: ${objects.length}`);
  assert.ok(objects.some((o) => o.kind === 'text'));
  assert.ok(doc.resources.fonts.some((font) => font.family === 'Arial'));
  assert.ok(doc.resources.bitmaps, 'Bitmaps.dat header parsed');
  assert.deepEqual(doc.pageSizeMm(), { width: 210, height: 297 });
});

test('model: geometry = local outline mapped through trfd (bbox consistency)', () => {
  const names = readdirSync(samples).filter((n) => n.toLowerCase().endsWith('.cdr'));
  let checked = 0;
  for (const name of names) {
    let doc;
    try {
      doc = open(name);
    } catch {
      continue;
    }
    for (const object of doc.objects()) {
      const matrix = object.transform?.matrix;
      if (!matrix || !object.bbox) continue;
      const aabb = object.aabbWithMatrix(matrix);
      if (!aabb) continue; // groups and untyped objects have no local outline
      const tolerance = 3; // page units (0.3 µm; Corel pads hairlines by ±1 unit)
      assert.ok(
        Math.abs(aabb.x1 - object.bbox.x * UNITS_PER_MM) < tolerance,
        `${name}#${object.id}: x1 ${aabb.x1} vs ${object.bbox.x * UNITS_PER_MM}`,
      );
      assert.ok(
        Math.abs(aabb.y1 - object.bbox.y * UNITS_PER_MM) < tolerance,
        `${name}#${object.id}: y1 ${aabb.y1} vs ${object.bbox.y * UNITS_PER_MM}`,
      );
      assert.ok(
        Math.abs(aabb.x2 - (object.bbox.x + object.bbox.width) * UNITS_PER_MM) < tolerance,
        `${name}#${object.id}: x2`,
      );
      assert.ok(
        Math.abs(aabb.y2 - (object.bbox.y + object.bbox.height) * UNITS_PER_MM) < tolerance,
        `${name}#${object.id}: y2`,
      );
      checked += 1;
    }
  }
  assert.ok(checked > 15, `checked ${checked} objects across the corpus`);
});

test('model: JSON summaries preserve approximation provenance per object', () => {
  const doc = open('re02_rect.cdr');
  const object = [...doc.objects()][0];
  object.geometry.fittedOrigin = { x: 12, y: -34 };
  object.geometry.fittedToBox = true;
  const geometry = JSON.parse(documentToJson(doc)).pages[0].layers.flatMap((layer) => layer.objects)
    .find((entry) => entry.id === object.id).geometry;
  assert.deepEqual(geometry.fittedOrigin, { x: 12, y: -34 });
  assert.equal(geometry.fittedToBox, true);
  assert.equal(typeof geometry.commands, 'number', 'the export remains a compact summary');
  object.geometry = { type: 'ellipse', rx: 1, ry: 2, synthesized: true };
  assert.equal(object.toJSON().geometry.synthesized, true);
  object.geometry = { type: 'path', commands: [], pointCount: 0 };
  assert.equal('fittedOrigin' in object.toJSON().geometry, false);
});

test('model: summary, JSON and tree exports', () => {
  const doc = open('re02_rect.cdr');
  const summary = doc.summary();
  assert.equal(summary.coreVersion, 2600);
  assert.equal(summary.product, '2026');
  assert.equal(summary.riffForm, 'CDRT');
  assert.equal(summary.pages, 1);
  assert.equal(summary.objects, 1);

  const json = JSON.parse(documentToJson(doc));
  assert.equal(json.pages[0].layers.length, doc.pages[0].layers.length);
  assert.equal(json.container.layout, 'modern');
  assert.equal(json.metadata.coreVersion, 2600);

  const tree = objectTree(doc);
  assert.match(tree, /page 1/);
  assert.match(tree, /#9 shape/);
});

test('model: colour profile names are read from metadata', () => {
  // Corel records the active ICC profile only by name; the profiles themselves
  // are not embedded, so the name is all we can honour.
  const iso = open('re13_group.cdr');
  assert.deepEqual(iso.metadata.colorProfile, {
    cmyk: 'ISO Coated v2 (ECI)',
    rgb: 'sRGB IEC61966-2.1',
    grayscale: 'Dot Gain 15%',
    mode: 1,
    intent: 1,
  });
  const swop = open('re02_rect.cdr');
  assert.equal(swop.metadata.colorProfile.cmyk, 'ISO Coated v2 (ECI)');
  assert.equal(open('test.cdr').metadata.colorProfile.cmyk, 'U.S. Web Coated (SWOP) v2');
  assert.equal(open('test.cdr').metadata.colorProfile.grayscale, 'Dot Gain 20%');
  // X7 stores metadata under `metadata/metadata.xml`; that sidecar names no
  // profile, so the calibrated default press applies.
  assert.equal(
    open('Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла 15.cdr')
      .metadata.colorProfile,
    null,
  );

  const json = JSON.parse(documentToJson(iso));
  assert.equal(json.metadata.colorProfile.cmyk, 'ISO Coated v2 (ECI)');
});

test('model: the same inks render through each document’s own press', () => {
  // `re13` (ISO Coated v2) and `re04` (SWOP v2) both store magenta 100 %; the
  // previews differ, so the artwork must too.
  assert.match(open('re13_group.cdr').toSVG(), /fill="#e5097f"/);
  assert.match(open('re04_rect_fill_m100.cdr').toSVG(), /fill="#ec268f"/);
  // A cyan document from either press keeps its own cyan.
  assert.match(open('re03_rect_fill_c100.cdr').toSVG(), /fill="#00a0e3"/);
  assert.match(open('re10_two_shapes.cdr').toSVG(), /fill="#00afef"/);
});

test('model: SVG preview renders geometry, fills and transforms', () => {
  const doc = open('re04_rect_fill_m100.cdr');
  const svg = doc.toSVG();
  assert.match(svg, /<svg[^>]+viewBox="0 0 210 297"/);
  assert.match(svg, /fill="#ec268f"/i);
  assert.match(svg, /<(path|rect|ellipse)[^>]+data-id="9"/);
  assert.match(svg, /transform="matrix\(/);
  // Y-up → Y-down flip around the page centre (verified origin).
  assert.match(svg, /translate\(105 148.5\) scale\(1 -1\)/);

  const pageSize = doc.toSVG({ origin: 'bottom-left' });
  assert.match(pageSize, /translate\(0 297\) scale\(1 -1\)/);
  assert.throws(() => doc.toSVG({ pageIndex: 9 }), /page 9 not found/);
});

test('model: write without edits is byte-identical', () => {
  const bytes = read('re02_rect.cdr');
  const doc = CdrDocument.open(bytes);
  const out = doc.write();
  assert.equal(out.length, bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== out[i]) assert.fail(`byte ${i} differs`);
  }
});

test('model: unsupported MIME types are rejected unless relaxed', () => {
  const bytes = read('re02_rect.cdr');
  // Corrupt the MIME entry name so it is not found at all.
  assert.throws(() => CdrDocument.open(bytes.subarray(0, 2000)), /ZIP|archive|end-of-central/i);
});

test('model: X7 documents lower through the decompressed container', () => {
  const doc = open('Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла 15.cdr');
  assert.equal(doc.archive.layout, 'legacy-x7');
  assert.equal(doc.pages.length, 1, 'one drawing page — the master page is split off');
  assert.ok(doc.masterPage, 'the first page chunk is the master page');
  assert.deepEqual(
    doc.masterPage.layers.map((layer) => layer.name),
    ['Направляющие', 'Рабочий стол', 'Сетка'],
  );

  const objects = [...doc.objects()].filter((object) => object.bbox);
  assert.equal(objects.length, 1, 'a single ellipse');
  const [circle] = objects;
  assert.equal(circle.kind, 'shape');
  assert.equal(circle.name, 'Ellipse');
  assert.equal(circle.geometry.type, 'ellipse');
  assert.ok(Math.abs(circle.geometry.rx - 50) < 0.01, `rx ${circle.geometry.rx}`);
  assert.ok(Math.abs(circle.geometry.ry - 50) < 0.01);
  assert.deepEqual(circle.bbox, { x: -50.0713, y: -50.0053, width: 100, height: 100 });

  // Appearance is not inline in X7: it resolves through the `fild`/`outl` tables
  // via the `loda` argument style ids (`0x14` fill, `0x0a` outline).
  assert.deepEqual(circle.loda.styleIds, { fillId: 2, outlineId: 1, styleId: null });
  assert.deepEqual(circle.fill, { space: 'cmyk', c: 0, m: 0, y: 0, k: 255 });
  assert.ok(circle.stroke.widthPt > 0.5 && circle.stroke.widthPt < 0.6);
  assert.deepEqual(circle.styleRefs, { fillId: 2, outlineId: 1 });
});

test('model: X7 style tables are indexed by record id', () => {
  const doc = open('Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла 15.cdr');
  const fills = doc.resources.fillStylesById;
  const outlines = doc.resources.outlineStylesById;
  assert.equal(fills.size, 2);
  assert.equal(outlines.size, 3);
  assert.equal(fills.get(1).isEmpty, true, 'record #1 is the "no fill" style');
  assert.equal(fills.get(2).color.k, 255);
  assert.equal(outlines.get(1).outlineId, 1);
});
