/**
 * Tests for the two writers that make document generation possible:
 *
 * - `riff-writer.js` re-serializes a parsed RIFF tree with re-measured sizes;
 * - `model/build.js` clones template objects, patches verified fields and
 *   appends payloads to an existing stream.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CdrArchive,
  CdrDocument,
  RiffFile,
  buildShapeDocument,
  rgbToCmyk255,
  serializeRiff,
  serializeRiffFile,
  toRiffNode,
  leafNode,
  listNode,
  rewriteLodaJson,
  replaceJsonValue,
  applyAppearance,
  patchLodaGeometry,
  assertConsistent,
  lodaJsonSpan,
  decodeLoda,
  findGeometrySection,
  geometrySectionFromDirectory,
  EditError,
  splitLoda,
  joinLoda,
  buildPathLoda,
  polylinePoints,
  rotatedExtents,
  cmykToCss,
  cmykToRgb,
} from '../src/index.js';


/**
 * Offset just past the inline JSON of a payload.
 *
 * @param {Uint8Array} payload
 * @returns {number}
 */
function spanEnd(payload) {
  const span = lodaJsonSpan(payload);
  if (!span) throw new Error('no inline JSON');
  return span.end;
}

/**
 * Largest channel difference between what a stored CMYK fill renders as and
 * the RGB a caller asked for.
 *
 * @param {number[]|{c: number, m: number, y: number, k: number}} cmyk
 * @param {number[]} rgb
 * @returns {number}
 */
function channelError(cmyk, rgb) {
  const channels = Array.isArray(cmyk) ? cmyk : [cmyk.c, cmyk.m, cmyk.y, cmyk.k];
  const shown = cmykToRgb({
    space: 'cmyk',
    c: channels[0],
    m: channels[1],
    y: channels[2],
    k: channels[3],
  });
  return Math.max(
    Math.abs(shown.r - rgb[0]),
    Math.abs(shown.g - rgb[1]),
    Math.abs(shown.b - rgb[2]),
  );
}

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.resolve(here, '../../samples');
const file = (name) => new Uint8Array(readFileSync(path.join(samples, name)));
const open = (name) => CdrDocument.open(file(name));

/** @param {string} name */
function lodaPayload(name, index = 0) {
  const archive = CdrArchive.open(file(name));
  const riff = archive.riff();
  const view = new DataView(riff.bytes.buffer, riff.bytes.byteOffset, riff.bytes.byteLength);
  const found = [];
  for (const chunk of riff.root.walk()) {
    if (chunk.name !== 'loda' || chunk.kind !== 'leaf' || chunk.size !== 16) continue;
    const streamId = view.getUint32(chunk.dataOffset, true);
    const size = view.getUint32(chunk.dataOffset + 4, true);
    const offset = view.getUint32(chunk.dataOffset + 8, true);
    const stream = archive.streamByBasename(archive.dataFileList[streamId]);
    if (!stream) continue;
    found.push(stream.subarray(offset, offset + size));
  }
  const withJson = found.filter((payload) => new TextDecoder('latin1').decode(payload).includes('primaryColor'));
  const payload = withJson[index] ?? found[index];
  if (!payload) throw new Error(`no loda payload in ${name}`);
  return Uint8Array.from(payload);
}

test('build: riff writer re-serializes every modern corpus stream byte-identically', () => {
  const files = readdirSync(samples).filter((name) => name.endsWith('.cdr')).sort();
  let checked = 0;
  for (const name of files) {
    const archive = CdrArchive.open(file(name));
    if (archive.layout === 'legacy-x7') continue; // partially parsed by design
    const riff = archive.riff();
    const out = serializeRiffFile(riff);
    assert.equal(out.length, riff.bytes.length, `${name} length`);
    for (let i = 0; i < out.length; i += 1) {
      if (out[i] !== riff.bytes[i]) assert.fail(`${name}: first difference at byte ${i}`);
    }
    checked += 1;
  }
  assert.ok(checked >= 45, `expected most of the corpus, checked ${checked}`);
});

test('build: whole-file RIFF serialization refuses unparsed data but preserves odd padding', () => {
  const clean = serializeRiff(listNode('RIFF', [leafNode('odd ', Uint8Array.of(0x42))], 'CDRT'));
  clean[clean.length - 1] = 0xa5;
  assert.deepEqual(serializeRiffFile(RiffFile.parse(clean)), clean, 'nonzero pad is preserved when layout is unchanged');

  const extra = new Uint8Array(clean.length + 2);
  extra.set(clean);
  extra.set([0xde, 0xad], clean.length);
  assert.throws(() => serializeRiffFile(RiffFile.parse(extra)), /cannot serialize RIFF file without changing source bytes/);
  const shortTail = new Uint8Array(clean.length + 2);
  shortTail.set(clean);
  shortTail.set([0xde, 0xad], clean.length);
  new DataView(shortTail.buffer).setUint32(4, shortTail.length - 8, true);
  assert.throws(() => serializeRiffFile(RiffFile.parse(shortTail)), /cannot serialize RIFF file without changing source bytes/);
});

test('build: indexed X7 body is not silently serialized as a conventional RIFF tree', () => {
  const bytes = file('req06_text_sizes/req06_text_sizes_v15.cdr');
  const doc = CdrDocument.open(bytes);
  assert.deepEqual(doc.write(), bytes);
  assert.throws(() => serializeRiffFile(doc.archive.riff()), /cannot serialize RIFF file without changing source bytes/);
  assert.throws(() => buildShapeDocument(bytes, [{ kind: 'rectangle', box: { x: 0, y: 0, width: 10, height: 10 }, fill: [1, 2, 3] }]),
    /cannot rebuild template RIFF without changing source bytes/);
});

test('build: riff writer measures added and removed children', () => {
  const node = listNode('RIFF', [
    leafNode('vrsn', Uint8Array.from([1, 2, 3, 4])),
    listNode('LIST', [leafNode('test', new Uint8Array(5))], 'doc '),
  ], 'CDRT');
  const bytes = serializeRiff(node);
  const view = new DataView(bytes.buffer);
  assert.equal(String.fromCharCode(...bytes.subarray(0, 4)), 'RIFF');
  assert.equal(view.getUint32(4, true), bytes.length - 8);
  // Odd payloads get a zero pad byte: 8 + 3 + 1, then LIST 12 + 8 + 5 + 1.
  assert.equal(bytes.length, 12 + 12 + 12 + 8 + 5 + 1);
  const listAt = 12 + 12;
  assert.equal(view.getUint32(listAt + 4, true), 4 + 8 + 5 + 1, 'LIST size includes the child pad');
  assert.equal(bytes.at(-1), 0, 'pad byte');
});

test('build: rgbToCmyk255 matches the corpus colour model', () => {
  assert.deepEqual(rgbToCmyk255([0, 0, 0]), [0, 0, 0, 255]);
  assert.deepEqual(rgbToCmyk255([255, 255, 255]), [0, 0, 0, 0]);
  const [c, m, y, k] = rgbToCmyk255([255, 0, 0]);
  assert.deepEqual([c, m, y, k], [0, 255, 255, 0]);
});

test('build: rgbToCmyk255 inverts the press model, not just the device formula', () => {
  // In-gamut colours come back within a couple of levels of the request...
  for (const rgb of [[0, 175, 239], [236, 38, 143], [255, 242, 0], [20, 160, 90], [200, 120, 30]]) {
    const cmyk = rgbToCmyk255(rgb);
    assert.ok(channelError(cmyk, rgb) <= 4, `${rgb} → ${cmyk}`);
  }
  // ...the device formula would have been dozens of levels off.
  const device = [204, 156, 0, 21]; // 255(1-c)(1-k) for #2f5bea
  assert.ok(channelError(device, [47, 91, 234]) > 60);
  assert.ok(channelError(rgbToCmyk255([47, 91, 234]), [47, 91, 234]) < channelError(device, [47, 91, 234]));
  // Neutrals stay on the black ramp, so black text is not turned into rich black.
  assert.deepEqual(rgbToCmyk255([0, 0, 0]), [0, 0, 0, 255]);
  assert.deepEqual(rgbToCmyk255([128, 128, 128]).slice(0, 3), [0, 0, 0]);
  assert.ok(channelError(rgbToCmyk255([128, 128, 128]), [128, 128, 128]) <= 3);
});

test('build: replaceJsonValue keeps the rest of the JSON intact', () => {
  const json = '{"a":"1","fill":{"type":"0","primaryColor":"RGB255,USER,1,2,3,100,g"}}';
  const out = replaceJsonValue(json, '"type"', '"1"');
  assert.equal(out, '{"a":"1","fill":{"type":"1","primaryColor":"RGB255,USER,1,2,3,100,g"}}');
  assert.throws(() => replaceJsonValue(json, '"missing"', '"0"'), EditError);
});

test('build: applyAppearance rewrites only the fill and outline objects', () => {
  const payload = lodaPayload('re10_two_shapes.cdr');
  const span = lodaJsonSpan(payload);
  assert.ok(span);
  const text = new TextDecoder('latin1').decode(payload.subarray(span.start, span.end));
  const rest = text.slice(text.indexOf('"transparency"'));

  const out = applyAppearance(text, {
    fill: [0, 0, 255, 0],
    outline: { color: [255, 0, 0, 0], widthRaw: 3000 },
  });
  assert.match(out, /"primaryColor":"CMYK255,USER,0,0,255,0,/);
  assert.match(out, /"color":"CMYK,USER,100,0,0,0,/);
  assert.match(out, /"width":"3000"/);
  assert.ok(out.endsWith(rest), 'untouched tail must stay byte-identical');
});

test('build: applyAppearance writes outline caps only where the payload has the fields', () => {
  const withFields =
    '{"fill":{},"outline":{"color":"CMYK,USER,0,0,0,100,g","endCaps":"0","joinType":"0","miterLimit":"5","width":"1"}}';
  const out = applyAppearance(withFields, { outline: { caps: 1, join: 2, miterLimit: 10 } });
  assert.match(out, /"endCaps":"1"/);
  assert.match(out, /"joinType":"2"/);
  assert.match(out, /"miterLimit":"10"/);

  // Object payloads in the corpus carry only colour + width: adding a key there
  // would be guesswork, so it must stay untouched.
  const payload = lodaPayload('re10_two_shapes.cdr');
  const span = lodaJsonSpan(payload);
  const text = new TextDecoder('latin1').decode(payload.subarray(span.start, span.end));
  const untouched = applyAppearance(text, { outline: { caps: 1 } });
  assert.equal(untouched, text);
});

test('build: rewriteLodaJson shifts section offsets and keeps the payload decodable', () => {
  const payload = lodaPayload('re10_two_shapes.cdr');
  const before = decodeLoda(payload);
  const out = rewriteLodaJson(payload, (text) => applyAppearance(text, { fill: [255, 255, 255, 0] }));
  assert.notEqual(out.length, payload.length, 'this rewrite changes the length');
  const after = decodeLoda(out);
  assert.equal(after.objectKind, before.objectKind);
  assert.deepEqual(after.strings, before.strings);
  assert.equal(after.sectionCount, before.sectionCount);
  assert.equal(
    new DataView(out.buffer).getUint32(0, true),
    out.length,
    'total_size follows the new payload length',
  );
  // The directory (not the header words) is what moves: every section that
  // starts after the JSON gains the length delta, the JSON length follows.
  const viewBefore = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const viewAfter = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const dirOffset = viewBefore.getUint32(8, true);
  const sectionCount = viewBefore.getUint32(4, true);
  const delta = out.length - payload.length;
  let moved = 0;
  for (let index = 0; index <= sectionCount; index += 1) {
    const at = dirOffset + index * 4;
    const was = viewBefore.getUint32(at, true);
    const now = viewAfter.getUint32(at, true);
    const expected = was >= spanEnd(payload) ? was + delta : was;
    assert.equal(now - was, expected - was, `section ${index} offset`);
    if (now !== was) moved += 1;
  }
  assert.ok(moved > 0, 'at least one section start shifts');
  // Header words other than the total size stay put.
  assert.equal(viewAfter.getUint32(8, true), dirOffset, 'directory offset is untouched');
  assert.equal(viewAfter.getUint32(16, true), viewBefore.getUint32(16, true), 'type code is untouched');

  // Unknown payloads are refused instead of corrupted.
  assert.throws(() => rewriteLodaJson(payload.subarray(4), () => '{}'), EditError);
});

test('build: patchLodaGeometry writes the local extents', () => {
  const payload = lodaPayload('re10_two_shapes.cdr', 1); // rectangle template
  const out = patchLodaGeometry(payload, { kind: 'rectangle', width: 700_000, height: 350_000 });
  const decoded = decodeLoda(out);
  assert.equal(decoded.objectKind, 'rectangle');
  assert.equal(decoded.geometry.v0, 700_000);
  assert.equal(decoded.geometry.v1, -350_000);
  assert.throws(
    () => patchLodaGeometry(payload, { kind: 'ellipse', width: 1, height: 1 }),
    /holds a rectangle object/,
  );
});

test('build: assertConsistent rejects geometry that does not match', () => {
  const payload = lodaPayload('re10_two_shapes.cdr', 1);
  const out = patchLodaGeometry(payload, { kind: 'rectangle', width: 100_000, height: 100_000 });
  assertConsistent(payload, out, { kind: 'rectangle', width: 100_000, height: 100_000 });
  assert.throws(
    () => assertConsistent(payload, out, { kind: 'rectangle', width: 200_000, height: 100_000 }),
    /rectangle extents/,
  );
});

test('build: buildShapeDocument places rectangles and ellipses', () => {
  /** @type {import('../src/model/build.js').ShapeSpec[]} */
  const shapes = [
    { kind: 'rectangle', box: { x: -80, y: 40, width: 60, height: 40 }, fill: [47, 91, 234] },
    { kind: 'ellipse', box: { x: 10, y: 40, width: 40, height: 40 }, fill: [230, 60, 40] },
    {
      kind: 'rectangle',
      box: { x: -80, y: -60, width: 120, height: 50 },
      fill: [20, 160, 90],
      stroke: [0, 0, 0],
      strokeWidthMm: 0.5,
    },
  ];
  const result = buildShapeDocument(file('re10_two_shapes.cdr'), shapes);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.placed.length, 3);

  const doc = CdrDocument.open(result.bytes);
  assert.equal(doc.pages.length, 1);
  const objects = [...doc.objects()].filter((object) => object.bbox);
  assert.equal(objects.length, 3);
  objects.forEach((object, index) => {
    const expected = shapes[index].box;
    assert.equal(object.bbox.x, expected.x, `object ${index} x`);
    assert.equal(object.bbox.y, expected.y, `object ${index} y`);
    assert.equal(object.bbox.width, expected.width, `object ${index} width`);
    assert.equal(object.bbox.height, expected.height, `object ${index} height`);
  });
  assert.equal(objects[0].geometry.type, 'rectangle');
  assert.equal(objects[1].geometry.type, 'ellipse');
  // The fill is stored as CMYK, but chosen so that the *rendered* colour lands
  // on the requested RGB: #2f5bea is outside the press gamut, so it is clipped
  // to the nearest printable blue rather than to the device recipe (which used
  // to show #4571a5, i.e. 65 levels away on the green channel).
  assert.equal(objects[0].fill.space, 'cmyk');
  assert.ok(
    channelError(objects[0].fill, [47, 91, 234]) <= 50,
    `blue ${JSON.stringify(objects[0].fill)}`,
  );
  assert.ok(channelError(objects[1].fill, [230, 60, 40]) <= 10, 'red stays red');
  assert.ok(channelError(objects[2].fill, [20, 160, 90]) <= 4, 'green is exact');
  assert.equal(objects[2].stroke.widthMm.toFixed(3), '0.500');
  assert.equal(objects[0].stroke, null, 'no stroke requested');

  // The output is a normal document: it round-trips and exports.
  assert.equal(CdrDocument.open(result.bytes).write().length, result.bytes.length);
  const svg = doc.toSVG();
  assert.match(svg, /<rect[^>]+width="60"/);
  assert.match(svg, /<ellipse[^>]+rx="20"/);
  assert.match(svg, new RegExp(`fill="${cmykToCss(objects[0].fill)}"`));
});

test('build: refuses to rebuild templates with unparsed bytes or nonzero RIFF padding', () => {
  const shapes = [{ kind: /** @type {const} */ ('rectangle'), box: { x: 0, y: 0, width: 10, height: 10 }, fill: /** @type {[number, number, number]} */ ([1, 2, 3]) }];
  for (const mode of ['after-root', 'inside-root', 'nonzero-pad']) {
    const archive = CdrArchive.open(file('re10_two_shapes.cdr'));
    const root = archive.read(archive.rootPath);
    const suffix = mode === 'nonzero-pad'
      ? serializeRiff(listNode('RIFF', [leafNode('zzzz', Uint8Array.of(1))], 'CDRT')).subarray(12)
      : Uint8Array.of(0xde, 0xad);
    const modified = new Uint8Array(root.length + suffix.length);
    modified.set(root);
    modified.set(suffix, root.length);
    if (mode !== 'after-root') new DataView(modified.buffer).setUint32(4, modified.length - 8, true);
    if (mode === 'nonzero-pad') modified[modified.length - 1] = 0xa5;
    archive.replaceEntry(archive.rootPath, modified);
    const source = archive.toBytes();
    assert.deepEqual(CdrDocument.open(source).write(), source, 'unmodified document still writes the original bytes');
    assert.throws(() => buildShapeDocument(source, shapes), /cannot rebuild template RIFF without changing source bytes/, mode);
  }
});

test('build: buildShapeDocument keeps the template page setup and layers', () => {
  const template = open('re10_two_shapes.cdr');
  const result = buildShapeDocument(file('re10_two_shapes.cdr'), [
    { kind: 'ellipse', box: { x: 0, y: 0, width: 25, height: 25 }, fill: [0, 0, 0] },
  ]);
  const doc = CdrDocument.open(result.bytes);
  assert.deepEqual(doc.pageSizeMm(), template.pageSizeMm());
  assert.deepEqual(
    doc.pages[0].layers.map((layer) => layer.name),
    template.pages[0].layers.map((layer) => layer.name),
  );
  assert.equal(doc.summary().objects, 1, 'template objects are replaced, not duplicated');
});

test('build: buildShapeDocument validates its input', () => {
  assert.throws(() => buildShapeDocument(file('re10_two_shapes.cdr'), []), /at least one shape/);
  assert.throws(
    () => buildShapeDocument(file('re02_rect.cdr'), [
      { kind: 'ellipse', box: { x: 0, y: 0, width: 10, height: 10 }, fill: [0, 0, 0] },
    ]),
    /no ellipse object/,
  );
  assert.throws(
    () => buildShapeDocument(file('re10_two_shapes.cdr'), [
      { kind: 'rectangle', box: { x: 0, y: 0, width: 0, height: 10 }, fill: [0, 0, 0] },
    ]),
    /zero-sized rectangle/,
  );
});

test('build: splitLoda() and joinLoda() round-trip a path payload', () => {
  const payload = lodaPayload('re17_polyline_3pts.cdr');
  const parts = splitLoda(payload);
  assert.equal(parts.typeCode, 3);
  assert.equal(parts.sections.length, parts.sectionCount);
  const rebuilt = joinLoda(parts);
  assert.deepEqual(Buffer.from(rebuilt), Buffer.from(payload), 'byte-identical rebuild');
});

test('build: buildPathLoda() re-lays the geometry section', () => {
  const payload = lodaPayload('re17_polyline_3pts.cdr');
  const original = decodeLoda(payload).geometry.points;

  // Same points, new payload: the directory must be recomputed exactly.
  const same = buildPathLoda(payload, {
    points: original.map((point) => ({ x: point.x, y: point.y })),
  });
  assert.deepEqual(Buffer.from(same), Buffer.from(payload));

  // A closed triangle: three points plus the repeated closing point.
  const triangle = buildPathLoda(payload, {
    points: [
      { x: -500_000, y: -400_000 },
      { x: 500_000, y: -400_000 },
      { x: 0, y: 400_000 },
    ],
    closed: true,
  });
  const decoded = decodeLoda(triangle);
  assert.equal(decoded.objectKind, 'path');
  assert.equal(decoded.geometry.closed, true);
  assert.equal(decoded.geometry.points.length, 4);
  assert.deepEqual(decoded.geometry.points.map((point) => point.flag), [0x0c, 0x44, 0x44, 0x48]);
  assert.equal(decoded.geometry.points.at(-1).x, -500_000);
});

test('build: polylinePoints() marks contour starts and closes them', () => {
  const open = polylinePoints([{ x: 0, y: 0 }, { x: 10, y: 0 }], false);
  assert.deepEqual(open.map((point) => point.flag), [0x04, 0x44]);

  const closed = polylinePoints([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 5, y: 9 }], true);
  assert.equal(closed.length, 4);
  assert.equal(closed[0].flag, 0x0c);
  assert.equal(closed.at(-1).flag, 0x48);

  // A contour that already ends where it starts only gets its flag changed.
  const repeated = polylinePoints(
    [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 0, y: 0 },
    ],
    true,
  );
  assert.equal(repeated.length, 3);
  assert.equal(repeated.at(-1).flag, 0x48);
  assert.throws(() => polylinePoints([{ x: 0, y: 0 }], false), /two points/);
});

test('build: rotatedExtents() matches the geometry the reader sees', () => {
  const identity = { xx: 1, xy: 0, yx: 0, yy: 1 };
  assert.deepEqual(rotatedExtents('rectangle', 60, 30, identity), {
    minX: 0,
    maxX: 60,
    minY: -30,
    maxY: 0,
  });

  const quarter = { xx: 0, xy: -1, yx: 1, yy: 0 }; // 90° counter-clockwise
  const turned = rotatedExtents('rectangle', 60, 30, quarter);
  assert.equal(Math.round(turned.maxX - turned.minX), 30);
  assert.equal(Math.round(turned.maxY - turned.minY), 60);

  // An ellipse is measured analytically, so a 45° rotation of a 60×30 ellipse
  // gives 2·√((30·cos45)² + (15·sin45)²) and not the box of the rectangle.
  const cos = Math.SQRT1_2;
  const diagonal = { xx: cos, xy: -cos, yx: cos, yy: cos };
  const ellipse = rotatedExtents('ellipse', 60, 30, diagonal);
  const expected = 2 * Math.hypot(30 * cos, 15 * cos);
  assert.ok(Math.abs(ellipse.maxX - ellipse.minX - expected) < 1e-9);
});

test('build: buildShapeDocument() writes rotation as an object matrix', () => {
  /** @type {import('../src/model/build.js').ShapeSpec} */
  const shape = {
    kind: 'rectangle',
    box: { x: -30, y: -10, width: 66.9615, height: 55.9808 },
    size: { width: 60, height: 30 },
    rotationDeg: 30,
    fill: [200, 30, 30],
  };
  const result = buildShapeDocument(file('re10_two_shapes.cdr'), [shape]);
  const object = [...CdrDocument.open(result.bytes).objects()].find((item) => item.bbox);
  const matrix = object.transform.matrix;
  assert.ok(Math.abs(matrix.xx - Math.cos(Math.PI / 6)) < 1e-6);
  assert.ok(Math.abs(matrix.xy + Math.sin(Math.PI / 6)) < 1e-6);
  // The outline, mapped through the matrix, lands on the requested box.
  const drawn = object.aabbWithMatrix(matrix);
  const mm = (value) => value / 10_000;
  assert.ok(Math.abs(mm(drawn.x1) - shape.box.x) < 0.01);
  assert.ok(Math.abs(mm(drawn.y1) - shape.box.y) < 0.01);
  assert.ok(Math.abs(mm(drawn.x2 - drawn.x1) - shape.box.width) < 0.01);
  assert.ok(Math.abs(mm(drawn.y2 - drawn.y1) - shape.box.height) < 0.01);
});

test('build: buildShapeDocument() writes the corner radius', () => {
  const result = buildShapeDocument(file('re18_rect_rounded.cdr'), [
    {
      kind: 'rectangle',
      box: { x: 0, y: 0, width: 40, height: 20 },
      cornerRadiusMm: 5,
      fill: [0, 0, 0],
    },
  ]);
  const object = [...CdrDocument.open(result.bytes).objects()].find((item) => item.bbox);
  // Corel stores the radius as a fraction of half the shorter side.
  assert.ok(Math.abs(object.loda.geometry.cornerRadius - 0.5) < 1e-6);
});

test('build: buildShapeDocument() clones paths from a second template', () => {
  /** @type {import('../src/model/build.js').ShapeSpec[]} */
  const shapes = [
    {
      kind: 'path',
      box: { x: 0, y: 0, width: 1, height: 1 },
      points: [
        { x: -20, y: -20 },
        { x: 20, y: -20 },
        { x: 20, y: 20 },
      ],
      closed: true,
      fill: [20, 40, 200],
    },
  ];
  const result = buildShapeDocument(file('re10_two_shapes.cdr'), shapes, {
    templateDocuments: [file('re17_polyline_3pts.cdr')],
  });
  assert.equal(result.placed.length, 1);
  assert.deepEqual(result.placed[0].boxMm, { x: -20, y: -20, width: 40, height: 40 });
  assert.match(result.warnings.join(' '), /path template taken from a separate document/);

  const doc = CdrDocument.open(result.bytes);
  const object = [...doc.objects()].find((item) => item.bbox);
  assert.equal(object.geometry.type, 'path');
  assert.equal(object.loda.geometry.closed, true);
  assert.deepEqual(object.loda.geometry.points.map((point) => point.x).slice(0, 3), [
    -200_000, 200_000, 200_000,
  ]);
  assert.equal(object.fill.space, 'cmyk');

  assert.throws(
    () => buildShapeDocument(file('re10_two_shapes.cdr'), shapes),
    /template has no path object/,
  );
});

test('build: buildShapeDocument() rejects a path without extents', () => {
  assert.throws(
    () =>
      buildShapeDocument(
        file('re10_two_shapes.cdr'),
        [{ kind: 'path', box: { x: 0, y: 0, width: 0, height: 0 }, points: [{ x: 0, y: 0 }, { x: 0, y: 0 }] }],
        { templateDocuments: [file('re17_polyline_3pts.cdr')] },
      ),
    /non-zero extent/,
  );
});

test('build: the geometry section is found through the directory, not a byte scan', () => {
  // A coordinate of 9 page units is stored as `09 00 00 00` — exactly the
  // geometry tag. Scanning for the *last* marker then lands inside the point
  // data, which is why the payload directory is consulted first.
  const payload = lodaPayload('re17_polyline_3pts.cdr');
  const trap = buildPathLoda(payload, {
    points: [
      { x: 100_000, y: 100_000 },
      { x: 200_000, y: 100_000 },
      { x: 200_000, y: 9 },
    ],
    closed: false,
  });
  const decoded = decodeLoda(trap);
  assert.equal(decoded.geometry?.kind, 'path');
  assert.equal(decoded.geometry.points.length, 3);
  assert.equal(decoded.geometry.points.at(-1).x, 200_000);
  assert.equal(geometrySectionFromDirectory(trap), findGeometrySection(trap));
});

test('build: directory and marker scans agree on the whole corpus', () => {
  for (const name of readdirSync(samples).filter((entry) => entry.endsWith('.cdr'))) {
    const doc = open(name);
    for (const object of doc.objects()) {
      const raw = object.loda?.raw;
      if (!raw) continue;
      assert.equal(
        geometrySectionFromDirectory(raw),
        findGeometrySection(raw),
        `${name}: object ${object.id}`,
      );
    }
  }
});
