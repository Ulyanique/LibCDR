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
  EditError,
} from '../src/index.js';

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
  assert.deepEqual(objects[0].fill, { space: 'cmyk', c: 204, m: 156, y: 0, k: 21 });
  assert.equal(objects[2].stroke.widthMm.toFixed(3), '0.500');
  assert.equal(objects[0].stroke, null, 'no stroke requested');

  // The output is a normal document: it round-trips and exports.
  assert.equal(CdrDocument.open(result.bytes).write().length, result.bytes.length);
  const svg = doc.toSVG();
  assert.match(svg, /<rect[^>]+width="60"/);
  assert.match(svg, /<ellipse[^>]+rx="20"/);
  assert.match(svg, /fill="#2f5bea"/);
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
