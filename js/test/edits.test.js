/**
 * Editing tests.
 *
 * The strongest possible check for a CDR editor is reproducing a file that
 * CorelDRAW itself produced. The corpus contains differential pairs where a
 * single property was changed between two CorelDRAW saves, so every edit below
 * is verified against the **reference file**:
 *
 * | Base              | Edit            | Reference              |
 * |-------------------|-----------------|------------------------|
 * | `re02_rect`       | translate +10mm | `re11_rect_moved`      |
 * | `re02_rect`       | rotate 45°      | `re12_rect_rotated45`  |
 * | `re02_rect`       | scale ×2        | `re23_scale_2x`        |
 * | `re13_group`      | translate +10mm | `re24_group_moved`     |
 * | `re03` fill cyan  | → magenta       | `re04_rect_fill_m100`  |
 * | `re21` red stroke | → cyan          | (colour patched in place) |
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CdrDocument, EditError, extractInlineJson, leafNode, patchBboxTranslate, patchLodaFill, patchLodaOutlineColor,
  patchLodaOutlineWidth, patchTrfdMatrix, serializeRiff, toRiffNode } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.resolve(here, '../../samples');
const read = (name) => new Uint8Array(readFileSync(path.join(samples, `${name}.cdr`)));
const open = (name) => CdrDocument.open(read(name));
const firstObject = (doc) => [...doc.objects()].find((object) => object.bbox);

/** Close to within `units` page units (default 1 = 0.1 µm). */
function assertUnits(actual, expected, units, message) {
  assert.ok(
    Math.abs(actual - expected) <= units,
    `${message}: ${actual} vs ${expected} (tolerance ${units})`,
  );
}

test('edit: foreign objects from an identical file cannot modify this document or either model', () => {
  const operations = [
    (doc, object) => doc.translateObjectMm(object, 1, 0),
    (doc, object) => doc.rotateObjectDeg(object, 10),
    (doc, object) => doc.scaleObject(object, 2, 2),
    (doc, object) => doc.setObjectFill(object, { c: 0, m: 255, y: 0, k: 0 }),
    (doc, object) => doc.setObjectOutlineColor(object, { c: 255, m: 0, y: 0, k: 0 }),
    (doc, object) => doc.setObjectOutlineWidth(object, 1.13),
  ];
  for (const operation of operations) {
    const doc = open('re03_rect_fill_c100');
    const other = open('re03_rect_fill_c100');
    const own = firstObject(doc);
    const foreign = firstObject(other);
    const bytes = Uint8Array.from(doc.archive.streamByPath(own.refs.loda.stream));
    const beforeOwn = JSON.stringify(own.toJSON());
    const beforeForeign = JSON.stringify(foreign.toJSON());
    assert.throws(() => operation(doc, foreign), /does not belong to this document/);
    assert.equal(doc.archive.isModified, false);
    assert.equal(other.archive.isModified, false);
    assert.deepEqual(doc.archive.streamByPath(own.refs.loda.stream), bytes);
    assert.equal(JSON.stringify(own.toJSON()), beforeOwn);
    assert.equal(JSON.stringify(foreign.toJSON()), beforeForeign);
  }
});

test('edit: another object’s valid descriptors cannot be substituted as target references', () => {
  /** @type {[string, (doc: CdrDocument, object: any) => any][]} */
  const cases = [
    ['loda', (doc, object) => doc.setObjectFill(object, { c: 0, m: 255, y: 0, k: 0 })],
    ['trfd', (doc, object) => doc.translateObjectMm(object, 1, 0)],
    ['bbox', (doc, object) => doc.rotateObjectDeg(object, 10)],
  ];
  for (const [key, operation] of cases) {
    const doc = open('re10_two_shapes');
    const objects = [...doc.objects()].filter(object => object.refs[key]);
    assert.ok(objects.length >= 2, key);
    const [target, other] = objects;
    const path = target.refs[key].stream;
    const bytes = Uint8Array.from(doc.archive.streamByPath(path));
    const before = JSON.stringify(objects.map(object => object.toJSON()));
    target.refs[key] = { ...other.refs[key] };
    assert.throws(() => operation(doc, target), /payload reference changed since parsing/);
    assert.equal(doc.archive.isModified, false);
    assert.deepEqual(doc.archive.streamByPath(path), bytes);
    assert.equal(JSON.stringify(objects.map(object => object.toJSON())), before);
  }
});

test('edit: recursive translation rejects modified group membership without partial changes', () => {
  for (const mutation of [
    (group, other) => { group.children.push(firstObject(other)); },
    (group) => { group.children.reverse(); },
    (group) => { group.children.push(group); },
  ]) {
    const doc = open('re13_group');
    const other = open('re13_group');
    const group = firstObject(doc);
    const path = group.refs.trfd.stream;
    const bytes = Uint8Array.from(doc.archive.streamByPath(path));
    const originalChildren = [...group.children];
    const before = JSON.stringify(originalChildren.map(child => ({ bbox: child.bbox, transform: child.transform })));
    mutation(group, other);
    assert.throws(() => doc.translateObjectMm(group, 1, 0), /children changed since parsing/);
    assert.equal(doc.archive.isModified, false);
    assert.deepEqual(doc.archive.streamByPath(path), bytes);
    assert.equal(JSON.stringify(originalChildren.map(child => ({ bbox: child.bbox, transform: child.transform }))), before);
  }
});

test('edit: translate +10 mm reproduces re11_rect_moved', () => {
  const doc = open('re02_rect');
  const object = firstObject(doc);
  doc.translateObjectMm(object, 10, 0);

  const reopened = CdrDocument.open(doc.write());
  const ours = firstObject(reopened);
  const reference = firstObject(open('re11_rect_moved'));

  assertUnits(ours.transform.tx, reference.transform.tx, 1, 'trfd.tx');
  assertUnits(ours.transform.ty, reference.transform.ty, 1, 'trfd.ty');
  assertUnits(ours.bbox.x, reference.bbox.x, 1e-4, 'bbox.x');
  assertUnits(ours.bbox.y, reference.bbox.y, 1e-4, 'bbox.y');
  assert.deepEqual(ours.bbox, reference.bbox);
});

test('edit: rotate 45° reproduces re12_rect_rotated45', () => {
  const doc = open('re02_rect');
  const object = firstObject(doc);
  doc.rotateObjectDeg(object, 45);
  assertUnits(object.transform.rotationDeg, 45, 1e-6, 'rotation');

  const opened = CdrDocument.open(doc.write());
  const ours = firstObject(opened);
  const reference = firstObject(open('re12_rect_rotated45'));

  // Translation and the axis-aligned box match Corel's output exactly; the
  // stored matrix differs because Corel re-expresses the geometry when rotating
  // (see `matrixDecomposition`).
  assertUnits(ours.transform.tx, reference.transform.tx, 1, 'trfd.tx');
  assertUnits(ours.transform.ty, reference.transform.ty, 1, 'trfd.ty');
  assertUnits(ours.bbox.x, reference.bbox.x, 1e-4, 'bbox.x');
  assertUnits(ours.bbox.y, reference.bbox.y, 1e-4, 'bbox.y');
  assertUnits(ours.bbox.width, reference.bbox.width, 1e-4, 'bbox.width');
  assertUnits(ours.bbox.height, reference.bbox.height, 1e-4, 'bbox.height');
  assertUnits(ours.bbox.width, (50 + 30) / Math.SQRT2, 1e-3, 'rotated AABB width');
});

test('edit: scale ×2 reproduces re23_scale_2x', () => {
  const doc = open('re02_rect');
  doc.scaleObject(firstObject(doc), 2, 2);
  const ours = firstObject(CdrDocument.open(doc.write()));
  const reference = firstObject(open('re23_scale_2x'));
  assert.deepEqual(ours.bbox, reference.bbox);
  assert.equal(ours.transform.tx, reference.transform.tx);
  assert.equal(ours.transform.ty, reference.transform.ty);
});

test('edit: failed rotate and scale leave both the model and pending streams unchanged', () => {
  for (const operation of ['rotate', 'scale']) for (const pending of [false, true]) {
    const doc = open('re02_rect');
    const object = firstObject(doc);
    const path = object.refs.trfd.stream;
    const held = pending ? doc.archive.mutableStream(path) : null;
    if (held) held[0] ^= 1;
    const beforeBytes = Uint8Array.from(doc.archive.streamByPath(path));
    const beforeModel = JSON.stringify({ transform: object.transform, bbox: object.bbox });
    const dirty = doc.archive.isModified;
    object.refs.bbox.size = 1;
    assert.throws(() => operation === 'rotate' ? doc.rotateObjectDeg(object, 45) : doc.scaleObject(object, 2, 2), /payload reference changed since parsing/);
    assert.equal(doc.archive.isModified, dirty);
    assert.deepEqual(doc.archive.streamByPath(path), beforeBytes);
    assert.equal(JSON.stringify({ transform: object.transform, bbox: object.bbox }), beforeModel);
    if (held) assert.equal(doc.archive.mutableStream(path), held);
  }
});

test('edit: transforms reject invalid matrices, bounds and overlapping payloads before commit', () => {
  const cases = [
    (doc, object) => doc.rotateObjectDeg(object, NaN),
    (doc, object) => doc.rotateObjectDeg(object, 45, { center: { x: Infinity, y: 0 } }),
    (doc, object) => doc.scaleObject(object, Infinity, 1),
    (doc, object) => doc.scaleObject(object, 1e200, 1),
  ];
  for (const operation of cases) {
    const doc = open('re02_rect');
    const object = firstObject(doc);
    const path = object.refs.trfd.stream;
    const before = Uint8Array.from(doc.archive.streamByPath(path));
    const model = JSON.stringify({ transform: object.transform, bbox: object.bbox });
    assert.throws(() => operation(doc, object), EditError);
    assert.equal(doc.archive.isModified, false);
    assert.deepEqual(doc.archive.streamByPath(path), before);
    assert.equal(JSON.stringify({ transform: object.transform, bbox: object.bbox }), model);
  }
  for (const kind of ['rotate', 'scale']) {
    const doc = open('re02_rect');
    const object = firstObject(doc);
    const path = object.refs.trfd.stream;
    const before = Uint8Array.from(doc.archive.streamByPath(path));
    object.refs.bbox = { ...object.refs.trfd, size: 16 };
    assert.throws(() => kind === 'rotate' ? doc.rotateObjectDeg(object, 45) : doc.scaleObject(object, 2, 2), /payload reference changed since parsing/);
    assert.equal(doc.archive.isModified, false);
    assert.deepEqual(doc.archive.streamByPath(path), before);
  }
});

test('edit: unknown outlines require explicit opt-out of bbox updates', () => {
  for (const kind of ['rotate', 'scale']) {
    const doc = open('re02_rect');
    const object = firstObject(doc);
    const path = object.refs.trfd.stream;
    const before = Uint8Array.from(doc.archive.streamByPath(path));
    object.geometry = null;
    const apply = (options = {}) => kind === 'rotate'
      ? doc.rotateObjectDeg(object, 45, options) : doc.scaleObject(object, 2, 2, options);
    assert.throws(() => apply(), /cannot update bbox without a decoded outline/);
    assert.equal(doc.archive.isModified, false);
    assert.deepEqual(doc.archive.streamByPath(path), before);
    const box = { ...object.bbox };
    apply({ updateBbox: false });
    assert.deepEqual(object.bbox, box);
  }
});

test('edit: updateBbox false retains the original box while transforming the matrix', () => {
  for (const kind of ['rotate', 'scale']) {
    const doc = open('re02_rect');
    const object = firstObject(doc);
    const originalBox = { ...object.bbox };
    object.refs.bbox.size = 1; // explicitly excluded from this operation
    if (kind === 'rotate') doc.rotateObjectDeg(object, 45, { updateBbox: false, center: { x: 0, y: 0 } });
    else doc.scaleObject(object, 2, 2, { updateBbox: false, center: { x: 0, y: 0 } });
    assert.deepEqual(object.bbox, originalBox);
    const saved = firstObject(CdrDocument.open(doc.write(), { verifyZipCrc: true }));
    assert.deepEqual(saved.bbox, originalBox);
    assert.ok(kind === 'rotate' ? Math.abs(saved.transform.rotationDeg - 45) < 1e-6 : Math.abs(saved.transform.scaleX - 2) < 1e-6);
  }
});

test('edit: stale matrix or bbox prevents transformations without changing pending data', () => {
  const operations = [
    (doc, object) => doc.translateObjectMm(object, 1, 0),
    (doc, object) => doc.rotateObjectDeg(object, 45),
    (doc, object) => doc.scaleObject(object, 2, 2),
    (doc, object) => doc.rotateObjectDeg(object, 45, { updateBbox: false }),
  ];
  for (const mode of ['replace', 'mutable', 'zip']) for (const part of ['trfd', 'bbox']) for (const apply of operations) {
    const doc = open('re02_rect');
    const object = firstObject(doc);
    const ref = object.refs[part];
    const stream = Uint8Array.from(doc.archive.streamByPath(ref.stream));
    const payload = stream.subarray(ref.offset, ref.offset + ref.size);
    if (part === 'bbox') patchBboxTranslate(payload, 100000, 0);
    else patchTrfdMatrix(payload, { tx: object.transform.matrix.tx + 100000 });
    if (mode === 'replace') doc.archive.replaceEntry(ref.stream, stream);
    if (mode === 'mutable') doc.archive.mutableStream(ref.stream).set(stream);
    if (mode === 'zip') doc.archive.zip.entry(ref.stream).setData(stream);
    const pending = Uint8Array.from(doc.archive.streamByPath(ref.stream));
    const model = JSON.stringify({ bbox: object.bbox, transform: object.transform });
    assert.throws(() => apply(doc, object), /(?:transform matrix|bounding box) changed outside the object editor/, `${mode}/${part}`);
    assert.deepEqual(doc.archive.streamByPath(ref.stream), pending);
    assert.equal(JSON.stringify({ bbox: object.bbox, transform: object.transform }), model);
    assert.equal(doc.archive.isModified, true);
  }
});

test('edit: stale child bounds abort recursive translation atomically', () => {
  const doc = open('re13_group');
  const group = firstObject(doc);
  const last = group.children[group.children.length - 1];
  const ref = last.refs.bbox;
  const stream = doc.archive.mutableStream(ref.stream);
  patchBboxTranslate(stream.subarray(ref.offset, ref.offset + ref.size), 100000, 0);
  const pending = Uint8Array.from(stream);
  const models = JSON.stringify([group, ...group.children].map(object => ({ bbox: object.bbox, transform: object.transform })));
  assert.throws(() => doc.translateObjectMm(group, 1, 0), /bounding box changed outside the object editor/);
  assert.deepEqual(stream, pending);
  assert.equal(JSON.stringify([group, ...group.children].map(object => ({ bbox: object.bbox, transform: object.transform }))), models);
});

test('edit: reopening a low-level bounds change allows intentional subsequent edits', () => {
  const doc = open('re02_rect');
  const object = firstObject(doc);
  const ref = object.refs.bbox;
  const stream = doc.archive.mutableStream(ref.stream);
  patchBboxTranslate(stream.subarray(ref.offset, ref.offset + ref.size), 100000, 0);
  assert.throws(() => doc.rotateObjectDeg(object, 45), /bounding box changed outside/);
  const reopened = CdrDocument.open(doc.write(), { verifyZipCrc: true });
  const changed = firstObject(reopened);
  reopened.rotateObjectDeg(changed, 45);
  const saved = firstObject(CdrDocument.open(reopened.write(), { verifyZipCrc: true }));
  assert.deepEqual(saved.bbox, changed.bbox);
  assert.deepEqual(saved.transform, changed.transform);
});

test('edit: synthesized rectangle updates and persists its transformed box', () => {
  const doc = open('re02_rect');
  const object = firstObject(doc);
  // Model the fallback dimensions without changing the unrelated loda payload.
  object.geometry = { type: 'rectangle', localX: -2, localY: 3, localWidth: 4, localHeight: 5, synthesized: true };
  doc.scaleObject(object, 2, 3, { center: { x: 0, y: 0 } });
  const bounds = object.aabbWithMatrix(object.transform.matrix);
  assertUnits(object.bbox.x, bounds.x1 / 10000, 0.0001, 'x');
  assertUnits(object.bbox.y, bounds.y1 / 10000, 0.0001, 'y');
  assertUnits(object.bbox.width, (bounds.x2 - bounds.x1) / 10000, 0.0001, 'width');
  assertUnits(object.bbox.height, (bounds.y2 - bounds.y1) / 10000, 0.0001, 'height');
  assert.deepEqual(firstObject(CdrDocument.open(doc.write())).bbox, object.bbox);
});

test('edit: translating a group moves every child (re13 → re24)', () => {
  const doc = open('re13_group');
  const group = firstObject(doc);
  assert.equal(group.kind, 'group');
  doc.translateObjectMm(group, 10, 0);

  const ours = firstObject(CdrDocument.open(doc.write()));
  const reference = firstObject(open('re24_group_moved'));
  assertUnits(ours.transform.tx, reference.transform.tx, 1, 'group tx');
  assertUnits(ours.bbox.x, reference.bbox.x, 1e-4, 'group bbox x');
  assert.equal(ours.children.length, reference.children.length);
  for (let i = 0; i < ours.children.length; i += 1) {
    assertUnits(ours.children[i].transform.tx, reference.children[i].transform.tx, 1, `child ${i} tx`);
    assertUnits(ours.children[i].transform.ty, reference.children[i].transform.ty, 1, `child ${i} ty`);
  }
});

test('edit: failed group translation leaves model and streams unchanged', () => {
  for (const pending of [false, true]) {
    const doc = open('re13_group');
    const group = firstObject(doc);
    const path = group.refs.trfd.stream;
    const retained = pending ? doc.archive.mutableStream(path) : null;
    if (retained) retained[0] ^= 1;
    const beforeStream = Uint8Array.from(doc.archive.streamByPath(path));
    const beforeObjects = JSON.stringify([group, ...group.children].map(o => ({ bbox: o.bbox, transform: o.transform })));
    const modifiedBefore = doc.archive.isModified;
    group.children[group.children.length - 1].refs.bbox.size = 1;
    assert.throws(() => doc.translateObjectMm(group, 10, 0), /payload reference changed since parsing/);
    assert.equal(doc.archive.isModified, modifiedBefore);
    assert.deepEqual(doc.archive.streamByPath(path), beforeStream);
    assert.equal(JSON.stringify([group, ...group.children].map(o => ({ bbox: o.bbox, transform: o.transform }))), beforeObjects);
    if (retained) assert.equal(doc.archive.mutableStream(path), retained, 'pending mutable buffer keeps its identity');
  }
});

test('edit: translation rejects invalid values, overflowing coordinates and overlapping targets before commit', () => {
  for (const delta of [NaN, Infinity, -Infinity, 429496.7296]) {
    const doc = open('re02_rect');
    const object = firstObject(doc);
    const before = Uint8Array.from(doc.archive.streamByPath(object.refs.trfd.stream));
    assert.throws(() => doc.translateObjectMm(object, delta, 0), EditError);
    assert.equal(doc.archive.isModified, false);
    assert.deepEqual(doc.archive.streamByPath(object.refs.trfd.stream), before);
  }
  const doc = open('re13_group');
  const group = firstObject(doc);
  const path = group.refs.trfd.stream;
  const before = Uint8Array.from(doc.archive.streamByPath(path));
  group.children[1].refs.trfd = { ...group.children[0].refs.trfd };
  assert.throws(() => doc.translateObjectMm(group, 1, 0), /payload reference changed since parsing/);
  assert.equal(doc.archive.isModified, false);
  assert.deepEqual(doc.archive.streamByPath(path), before);
  for (const invalid of [{ offset: -1 }, { offset: Number.MAX_SAFE_INTEGER }, { stream: 'missing.dat' }]) {
    const fresh = open('re13_group');
    const g = firstObject(fresh);
    const original = Uint8Array.from(fresh.archive.streamByPath(g.refs.trfd.stream));
    Object.assign(g.children[1].refs.bbox, invalid);
    assert.throws(() => fresh.translateObjectMm(g, 1, 0), EditError);
    assert.equal(fresh.archive.isModified, false);
    assert.deepEqual(fresh.archive.streamByPath(g.refs.trfd.stream), original);
  }
});

test('edit: successful translation preserves pending mutable-stream identity and prior changes', () => {
  const doc = open('re02_rect');
  const object = firstObject(doc);
  const path = object.refs.trfd.stream;
  const current = doc.archive.mutableStream(path);
  const originalX = object.bbox.x;
  doc.translateObjectMm(object, 5, 0);
  assert.equal(doc.archive.mutableStream(path), current);
  assert.deepEqual(doc.archive.read(path), current);
  assertUnits(object.bbox.x, originalX + 5, 1e-4, 'model translated');
  assertUnits(firstObject(CdrDocument.open(doc.write(), { verifyZipCrc: true })).bbox.x, originalX + 5, 1e-4, 'persisted translation');
});

test('edit: known overlapping descriptors refuse object edits without changing data', () => {
  const cases = [
    { name: 're03_rect_fill_c100', key: 'loda', apply: (d, o) => d.setObjectFill(o, { c: 0, m: 255, y: 0, k: 0 }) },
    { name: 're02_rect', key: 'bbox', apply: (d, o) => d.translateObjectMm(o, 1, 0) },
    { name: 're02_rect', key: 'trfd', apply: (d, o) => d.rotateObjectDeg(o, 45) },
    { name: 're02_rect', key: 'trfd', apply: (d, o) => d.scaleObject(o, 2, 2) },
    { name: 're02_rect', key: 'loda', apply: (d, o) => d.setObjectOutlineWidth(o, 1.13) },
    { name: 're21_outline_red', key: 'loda', apply: (d, o) => d.setObjectOutlineColor(o, { c: 255, m: 0, y: 255, k: 0 }) },
  ];
  for (const spec of cases) for (const mode of ['exact', 'partial']) {
    const source = open(spec.name);
    const ref = firstObject(source).refs[spec.key];
    const riff = source.archive.riff();
    const descriptor = Uint8Array.from(riff.bytes.subarray(ref.chunkOffset + 8, ref.chunkOffset + 24));
    if (mode === 'partial') {
      const view = new DataView(descriptor.buffer);
      view.setUint32(4, 2, true);
      view.setUint32(8, ref.offset + ref.size - 1, true);
    }
    const root = toRiffNode(riff.root, riff.bytes);
    root.children.push(leafNode('zzzz', descriptor));
    source.archive.replaceEntry(source.archive.rootPath, serializeRiff(root));
    const doc = CdrDocument.open(source.write(), { verifyZipCrc: true });
    const object = firstObject(doc);
    const path = object.refs[spec.key].stream;
    const before = Uint8Array.from(doc.archive.streamByPath(path));
    const model = JSON.stringify({ transform: object.transform, bbox: object.bbox, fill: object.fill, stroke: object.stroke });
    assert.throws(() => spec.apply(doc, object), /payload may overlap 'zzzz'.*editing refused/, `${spec.name} ${mode}`);
    assert.equal(doc.archive.isModified, false);
    assert.deepEqual(doc.archive.streamByPath(path), before);
    assert.equal(JSON.stringify({ transform: object.transform, bbox: object.bbox, fill: object.fill, stroke: object.stroke }), model);
  }
});

test('edit: adjacent descriptor ranges are not overlaps', () => {
  const source = open('re03_rect_fill_c100');
  const ref = firstObject(source).refs.loda;
  const riff = source.archive.riff();
  const descriptor = Uint8Array.from(riff.bytes.subarray(ref.chunkOffset + 8, ref.chunkOffset + 24));
  const view = new DataView(descriptor.buffer);
  view.setUint32(4, 1, true);
  view.setUint32(8, ref.offset + ref.size, true);
  const root = toRiffNode(riff.root, riff.bytes);
  root.children.push(leafNode('zzzz', descriptor));
  source.archive.replaceEntry(source.archive.rootPath, serializeRiff(root));
  const doc = CdrDocument.open(source.write());
  doc.setObjectFill(firstObject(doc), { c: 0, m: 255, y: 0, k: 0 });
  assert.deepEqual(firstObject(CdrDocument.open(doc.write(), { verifyZipCrc: true })).fill,
    { space: 'cmyk', c: 0, m: 255, y: 0, k: 0 });
});

test('edit: overlap index agrees with brute force for nested, equal and adjacent ranges', () => {
  const doc = open('re02_rect');
  const internal = /** @type {any} */ (doc);
  let state = 0x12345678;
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state; };
  for (let trial = 0; trial < 40; trial++) {
    internal._indirections.clear();
    const records = [];
    for (let i = 0; i < 12; i++) {
      const start = next() % 32, size = next() % 16 + 1, chunkOffset = 100 + i;
      const entry = { target: { path: 'stream.dat' }, record: { isImmediate: false, offset: start, size },
        chunk: { offset: chunkOffset }, chunkId: 'test' };
      internal._indirections.set(chunkOffset, entry);
      records.push({ stream: 'stream.dat', offset: start, size, chunkOffset });
    }
    for (const ref of records) {
      const overlaps = records.some(other => other.chunkOffset !== ref.chunkOffset &&
        other.offset < ref.offset + ref.size && ref.offset < other.offset + other.size);
      if (overlaps) assert.throws(() => internal._assertExclusivePayloads([ref]), /payload may overlap/);
      else assert.doesNotThrow(() => internal._assertExclusivePayloads([ref]));
    }
  }
});

test('edit: absent provenance, RIFF warnings and pending root edits refuse unverified edits', () => {
  for (const mode of ['provenance', 'warnings', 'root-edit', 'root-zip-edit']) {
    const doc = open('re03_rect_fill_c100');
    const object = firstObject(doc);
    const path = object.refs.loda.stream;
    if (mode === 'provenance') delete object.refs.loda.chunkOffset;
    if (mode === 'warnings') doc.rootRiff.warnings.push('simulated incomplete RIFF tree');
    if (mode === 'root-edit') doc.archive.replaceEntry(doc.archive.rootPath, Uint8Array.from(doc.archive.read(doc.archive.rootPath)));
    if (mode === 'root-zip-edit') doc.archive.zip.entry(doc.archive.rootPath).setData(doc.archive.read(doc.archive.rootPath));
    const dirty = doc.archive.isModified;
    const before = Uint8Array.from(doc.archive.streamByPath(path));
    assert.throws(() => doc.setObjectFill(object, { c: 0, m: 255, y: 0, k: 0 }), /cannot verify payload ownership|payload reference changed since parsing/, mode);
    assert.equal(doc.archive.isModified, dirty);
    assert.deepEqual(doc.archive.streamByPath(path), before);
  }
});

test('edit: pending stream-id mapping changes refuse every object editor without additional changes', () => {
  /** @type {[string, (doc: CdrDocument, object: any) => any][]} */
  const operations = [
    ['re02_rect', (doc, object) => doc.translateObjectMm(object, 1, 0)],
    ['re02_rect', (doc, object) => doc.rotateObjectDeg(object, 10)],
    ['re02_rect', (doc, object) => doc.scaleObject(object, 2, 2)],
    ['re03_rect_fill_c100', (doc, object) => doc.setObjectFill(object, { c: 0, m: 255, y: 0, k: 0 })],
    ['re02_rect', (doc, object) => doc.setObjectOutlineColor(object, { c: 255, m: 0, y: 0, k: 0 })],
    ['re02_rect', (doc, object) => doc.setObjectOutlineWidth(object, 1.13)],
  ];
  for (const mode of ['replace', 'mutable', 'zip']) for (const [fixture, operation] of operations) {
    const doc = open(fixture);
    const object = firstObject(doc);
    const stream = object.refs.loda.stream;
    const mapping = 'content/dataFileList.dat';
    const changed = [...doc.archive.dataFileList];
    [changed[0], changed[2]] = [changed[2], changed[0]];
    const replacement = new TextEncoder().encode(changed.join('\n'));
    if (mode === 'replace') doc.archive.replaceEntry(mapping, replacement);
    if (mode === 'mutable') {
      // A registered mutable mapping is conservatively rejected even when its
      // bytes happen to be identical; callers can write and reopen first.
      doc.archive.mutableStream(mapping);
    }
    if (mode === 'zip') doc.archive.zip.entry(mapping).setData(replacement);
    const before = Uint8Array.from(doc.archive.streamByPath(stream));
    const beforeMapping = Uint8Array.from(doc.archive.read(mapping));
    const model = JSON.stringify(object.toJSON());
    assert.equal(doc.archive.isModified, true);
    assert.throws(() => operation(doc, object), /cannot verify payload ownership.*stream mapping/, mode);
    assert.deepEqual(doc.archive.streamByPath(stream), before);
    assert.deepEqual(doc.archive.read(mapping), beforeMapping);
    assert.equal(JSON.stringify(object.toJSON()), model);
    assert.equal(doc.archive.isModified, true);
  }
});

test('edit: writing and reopening an unchanged mapping restores object editing', () => {
  const doc = open('re03_rect_fill_c100');
  const path = 'content/dataFileList.dat';
  doc.archive.replaceEntry(path, Uint8Array.from(doc.archive.read(path)));
  const object = firstObject(doc);
  assert.throws(() => doc.setObjectFill(object, { c: 0, m: 255, y: 0, k: 0 }), /stream mapping/);
  const reopened = CdrDocument.open(doc.write(), { verifyZipCrc: true });
  reopened.setObjectFill(firstObject(reopened), { c: 0, m: 255, y: 0, k: 0 });
  const saved = CdrDocument.open(reopened.write(), { verifyZipCrc: true });
  assert.deepEqual(firstObject(saved).fill, { space: 'cmyk', c: 0, m: 255, y: 0, k: 0 });
});

test('edit: pending stream mapping also prevents partial recursive group translation', () => {
  const doc = open('re13_group');
  const group = firstObject(doc);
  const path = group.refs.trfd.stream;
  const before = Uint8Array.from(doc.archive.streamByPath(path));
  const models = [group, ...group.children].map(object => JSON.stringify(object.toJSON()));
  doc.archive.replaceEntry('content/dataFileList.dat', 'page1.dat\nmasterPage.dat\ndata1.dat\n');
  assert.throws(() => doc.translateObjectMm(group, 1, 0), /cannot verify payload ownership.*stream mapping/);
  assert.deepEqual(doc.archive.streamByPath(path), before);
  assert.deepEqual([group, ...group.children].map(object => JSON.stringify(object.toJSON())), models);
});

test('edit: invalid appearance payload references do not read or change unrelated bytes', () => {
  for (const invalid of [{ offset: -1 }, { offset: Number.MAX_SAFE_INTEGER }, { size: -1 }]) {
    const doc = open('re03_rect_fill_c100');
    const object = firstObject(doc);
    const ref = object.refs.loda;
    const before = Uint8Array.from(doc.archive.streamByPath(ref.stream));
    Object.assign(ref, invalid);
    assert.throws(() => doc.setObjectFill(object, { c: 0, m: 255, y: 0, k: 0 }), EditError);
    assert.equal(doc.archive.isModified, false);
    assert.deepEqual(doc.archive.streamByPath(ref.stream), before);
  }
});

test('edit: fill cyan → magenta matches re04 (length-preserving)', () => {
  const doc = open('re03_rect_fill_c100');
  const object = firstObject(doc);
  assert.deepEqual(object.fill, { space: 'cmyk', c: 255, m: 0, y: 0, k: 0 });

  const before = doc.archive.read('content/data/page1.dat').length;
  doc.setObjectFill(object, { c: 0, m: 255, y: 0, k: 0 });
  assert.equal(
    doc.archive.read('content/data/page1.dat').length,
    before,
    'only channel digits are rewritten — no stream growth',
  );

  const reopened = CdrDocument.open(doc.write());
  const ours = firstObject(reopened);
  assert.deepEqual(ours.fill, { space: 'cmyk', c: 0, m: 255, y: 0, k: 0 });

  const reference = firstObject(open('re04_rect_fill_m100'));
  assert.deepEqual(ours.fill, reference.fill);
});

test('edit: colour edits refuse to change the total digit width', () => {
  const doc = open('re03_rect_fill_c100');
  const object = firstObject(doc);
  // "255,0,0,0" → "7,0,0,0" would shrink the payload and shift every later offset.
  assert.throws(() => doc.setObjectFill(object, { c: 7, m: 0, y: 0, k: 0 }), EditError);

  const red = open('re21_outline_red');
  // Red `0,255,255,0` (11 chars) → cyan `255,0,0,0` (9 chars) does not fit.
  assert.throws(
    () => red.setObjectOutlineColor(firstObject(red), { c: 255, m: 0, y: 0, k: 0 }),
    /must keep its width/,
  );
});

test('edit: outline colour targets its property when fill has the same colour model', () => {
  const doc = open('re02_rect');
  const object = firstObject(doc);
  const before = structuredClone(doc.objectInlineJson(object));
  doc.setObjectOutlineColor(object, { c: 254, m: 0, y: 0, k: 0 });
  const after = doc.objectInlineJson(object);
  assert.deepEqual(after.fill, before.fill, 'default fill fields are untouched');
  assert.match(after.outline.color, /^CMYK,USER,100,0,0,0,/);
  assert.deepEqual(object.stroke.color, { space: 'cmyk', c: 255, m: 0, y: 0, k: 0 }, '100-scale round-trip is reflected in the model');
  const reopened = CdrDocument.open(doc.write(), { verifyZipCrc: true });
  const saved = firstObject(reopened);
  assert.deepEqual(reopened.objectInlineJson(saved), after);
  assert.deepEqual(saved.stroke, object.stroke);
});

test('edit: appearance patchers target exact JSON properties despite repeated fields and UTF-8', () => {
  const text = JSON.stringify({ note: 'Другой цвет 😀', fill: { type: '1', width: '1764',
    primaryColor: 'CMYK,USER,0,0,0,100,100,GUID', secondaryColor: 'CMYK,USER,0,0,0,100,100,GUID' },
    nested: { outline: { color: 'CMYK,USER,0,0,0,100,100,GUID', width: '1764' } },
    outline: { color: 'CMYK,USER,0,0,0,100,100,GUID', width: '1764' } });
  const bytes = new TextEncoder().encode(text);
  const original = JSON.parse(text);
  patchLodaOutlineColor(bytes, [255, 0, 0, 0]);
  patchLodaOutlineWidth(bytes, 4000);
  const first = extractInlineJson(bytes).json;
  assert.deepEqual(first.fill, original.fill);
  assert.deepEqual(first.nested, original.nested);
  assert.equal(first.outline.color, 'CMYK,USER,100,0,0,0,100,GUID');
  assert.equal(first.outline.width, '4000');
  patchLodaFill(bytes, [0, 255, 0, 0]);
  const next = extractInlineJson(bytes).json;
  assert.equal(next.fill.primaryColor, 'CMYK,USER,0,100,0,0,100,GUID');
  assert.equal(next.fill.secondaryColor, original.fill.secondaryColor);
  assert.deepEqual(next.outline, first.outline);
  assert.equal(next.note, original.note);
});

test('edit: ambiguous or escaped target JSON is rejected without modifying bytes', () => {
  const samples = [
    '{"fill":{},"outline":{"color":"CMYK,USER,0,0,0,100,100,G"},"outline":{"color":"CMYK,USER,0,0,0,100,100,G"}}',
    '{"fill":{},"outline":{"color":"CMYK,USER,0,0,0,100,100,G","\\u0063olor":"CMYK,USER,0,0,0,100,100,G"}}',
    '{"fill":{},"outline":{"color":"CMYK\\u002cUSER,0,0,0,100,100,G"}}',
  ];
  for (const text of samples) {
    const bytes = new TextEncoder().encode(text);
    const before = Uint8Array.from(bytes);
    assert.throws(() => patchLodaOutlineColor(bytes, [255, 0, 0, 0]), EditError);
    assert.deepEqual(bytes, before);
  }
  const duplicateWidth = new TextEncoder().encode('{"fill":{},"outline":{"width":"1764","\\u0077idth":"1764"}}');
  const originalWidth = Uint8Array.from(duplicateWidth);
  assert.throws(() => patchLodaOutlineWidth(duplicateWidth, 4000), EditError);
  assert.deepEqual(duplicateWidth, originalWidth);
  const otherWidth = new TextEncoder().encode('{"fill":{"width":"1764"},"outline":{"color":"CMYK,USER,0,0,0,100,100,G"}}');
  const before = Uint8Array.from(otherWidth);
  assert.throws(() => patchLodaOutlineWidth(otherWidth, 4000), EditError);
  assert.deepEqual(otherWidth, before);
});

test('edit: invalid colours, widths and inactive fills are refused without changes', () => {
  for (const value of [NaN, Infinity, -1, 256, 1.5]) {
    const doc = open('re03_rect_fill_c100');
    const object = firstObject(doc);
    const path = object.refs.loda.stream;
    const before = Uint8Array.from(doc.archive.streamByPath(path));
    assert.throws(() => doc.setObjectFill(object, { c: value, m: 0, y: 0, k: 0 }), EditError);
    assert.equal(doc.archive.isModified, false);
    assert.deepEqual(doc.archive.streamByPath(path), before);
  }
  for (const width of [NaN, Infinity, -1]) {
    const doc = open('re02_rect');
    const object = firstObject(doc);
    assert.throws(() => doc.setObjectOutlineWidth(object, width), EditError);
    assert.equal(doc.archive.isModified, false);
  }
  const doc = open('re02_rect');
  const object = firstObject(doc);
  const before = doc.objectInlineJson(object);
  assert.throws(() => doc.setObjectFill(object, { c: 255, m: 0, y: 0, k: 0 }), /inactive or unsupported solid fill/);
  assert.equal(doc.archive.isModified, false);
  assert.deepEqual(doc.objectInlineJson(object), before);
});

test('edit: outline colour red → green (same digit width)', () => {
  const doc = open('re21_outline_red');
  const object = firstObject(doc);
  // `0,255,255,0` → `255,0,255,0`: same 11 characters, so the byte layout holds.
  doc.setObjectOutlineColor(object, { c: 255, m: 0, y: 255, k: 0 });
  const reopened = firstObject(CdrDocument.open(doc.write()));
  assert.deepEqual(reopened.stroke.color, { space: 'cmyk', c: 255, m: 0, y: 255, k: 0 });
});

test('edit: outline width patches in place', () => {
  const doc = open('re02_rect');
  const object = firstObject(doc);
  doc.setObjectOutlineWidth(object, 1.13); // ≈ 4000 raw units, same digit width
  const reopened = firstObject(CdrDocument.open(doc.write()));
  assert.ok(Math.abs(reopened.stroke.widthPt - 1.13) < 0.01, `got ${reopened.stroke.widthPt}`);
});

test('edit: outline width digit change is rejected', () => {
  const doc = open('re02_rect');
  const object = firstObject(doc);
  assert.throws(() => doc.setObjectOutlineWidth(object, 4), EditError);
});

test('edit: writes keep the archive readable and unmodified entries intact', () => {
  const doc = open('re02_rect');
  doc.translateObjectMm(firstObject(doc), 0, -5);
  const bytes = doc.write();
  const reopened = CdrDocument.open(bytes);
  assert.equal(reopened.pages.length, 1);
  assert.equal(reopened.metadata.coreVersion, 2600);
  // Non-stream entries such as previews stay byte-identical.
  assert.deepEqual(
    Array.from(reopened.archive.read('previews/thumbnail.png')),
    Array.from(doc.archive.read('previews/thumbnail.png')),
  );
});

test('edit: externally changed inline appearance cannot leave another model field stale', () => {
  /** @type {[string, (bytes: Uint8Array) => void, (doc: CdrDocument, object: any) => any][]} */
  const cases = [
    ['re03_rect_fill_c100', bytes => patchLodaOutlineWidth(bytes, 1),
      (doc, object) => doc.setObjectFill(object, { c: 0, m: 255, y: 0, k: 0 })],
    ['re02_rect', bytes => { patchLodaFill(bytes, [255, 0, 0, 0]); },
      (doc, object) => doc.setObjectOutlineColor(object, { c: 255, m: 0, y: 0, k: 0 })],
    ['re02_rect', bytes => { patchLodaFill(bytes, [255, 0, 0, 0]); },
      (doc, object) => doc.setObjectOutlineWidth(object, 1.13)],
  ];
  for (const mode of ['replace', 'mutable', 'zip']) for (const [fixture, modify, apply] of cases) {
    const doc = open(fixture);
    const object = firstObject(doc);
    const ref = object.refs.loda;
    const stream = Uint8Array.from(doc.archive.streamByPath(ref.stream));
    modify(stream.subarray(ref.offset, ref.offset + ref.size));
    if (mode === 'replace') doc.archive.replaceEntry(ref.stream, stream);
    if (mode === 'mutable') doc.archive.mutableStream(ref.stream).set(stream);
    if (mode === 'zip') doc.archive.zip.entry(ref.stream).setData(stream);
    const before = Uint8Array.from(doc.archive.streamByPath(ref.stream));
    const model = JSON.stringify(object.toJSON());
    assert.throws(() => apply(doc, object), /inline appearance changed outside the object editor/, mode);
    assert.deepEqual(doc.archive.streamByPath(ref.stream), before);
    assert.equal(JSON.stringify(object.toJSON()), model);
    assert.equal(doc.archive.isModified, true);
  }
});

test('edit: a low-level appearance change can be saved and then edited after reopen', () => {
  const doc = open('re03_rect_fill_c100');
  const object = firstObject(doc);
  const ref = object.refs.loda;
  const stream = doc.archive.mutableStream(ref.stream);
  patchLodaOutlineWidth(stream.subarray(ref.offset, ref.offset + ref.size), 1);
  assert.throws(() => doc.setObjectFill(object, { c: 0, m: 255, y: 0, k: 0 }), /inline appearance changed outside/);
  const reopened = CdrDocument.open(doc.write(), { verifyZipCrc: true });
  const changed = firstObject(reopened);
  assert.ok(changed.stroke);
  reopened.setObjectFill(changed, { c: 0, m: 255, y: 0, k: 0 });
  const saved = firstObject(CdrDocument.open(reopened.write(), { verifyZipCrc: true }));
  assert.deepEqual(saved.fill, changed.fill);
  assert.deepEqual(saved.stroke, changed.stroke);
});

test('edit: replacing a stream before editing an object does not discard the replacement', () => {
  const doc = open('re03_rect_fill_c100');
  const object = firstObject(doc);
  const path = object.refs.loda.stream;
  const original = doc.archive.streamByPath(path);
  const replacement = new Uint8Array(original.length + 4);
  replacement.set(original);
  replacement.set([0xde, 0xad, 0xbe, 0xef], original.length);
  doc.archive.replaceEntry(path, replacement);
  assert.deepEqual(doc.archive.read(path), replacement);
  assert.deepEqual(doc.archive.streamByPath(path), replacement);

  doc.setObjectFill(object, { c: 0, m: 255, y: 0, k: 0 });
  const pending = doc.archive.streamByPath(path);
  assert.deepEqual(pending.subarray(-4), Uint8Array.of(0xde, 0xad, 0xbe, 0xef));
  assert.deepEqual(doc.archive.read(path), pending, 'read sees the pending object edit');
  const reopened = CdrDocument.open(doc.write(), { verifyZipCrc: true });
  assert.deepEqual(reopened.archive.read(path).subarray(-4), Uint8Array.of(0xde, 0xad, 0xbe, 0xef));
  assert.deepEqual(firstObject(reopened).fill, { space: 'cmyk', c: 0, m: 255, y: 0, k: 0 });
  doc.setObjectFill(object, { c: 255, m: 0, y: 0, k: 0 });
  const twice = CdrDocument.open(doc.write(), { verifyZipCrc: true });
  assert.deepEqual(twice.archive.read(path).subarray(-4), Uint8Array.of(0xde, 0xad, 0xbe, 0xef));
  assert.deepEqual(firstObject(twice).fill, { space: 'cmyk', c: 255, m: 0, y: 0, k: 0 });
});

test('edit: exposed ZIP entry replacements are detected and survive document writes', () => {
  for (const payload of [Uint8Array.of(1, 2, 3, 4), new Uint8Array(0)]) {
    const doc = open('re02_rect');
    const archive = doc.archive;
    const path = 'previews/thumbnail.png';
    const entry = archive.zip.entry(path);
    assert.ok(entry);
    assert.equal(archive.isModified, false);
    entry.setData(payload);
    assert.equal(archive.isModified, true);
    assert.deepEqual(archive.read(path), payload);
    assert.deepEqual(archive.streamByPath(path), payload);
    const written = doc.write();
    const reopened = CdrDocument.open(written, { verifyZipCrc: true });
    assert.deepEqual(reopened.archive.read(path), payload);
    const twice = CdrDocument.open(doc.write(), { verifyZipCrc: true });
    assert.deepEqual(twice.archive.read(path), payload);
    entry.setData(Uint8Array.of(9, 8));
    const changedAgain = CdrDocument.open(doc.write(), { verifyZipCrc: true });
    assert.deepEqual(changedAgain.archive.read(path), Uint8Array.of(9, 8));
  }
});

test('edit: archive overrides take precedence over exposed ZIP entry replacements', () => {
  const doc = open('re02_rect');
  const archive = doc.archive;
  const path = 'previews/thumbnail.png';
  const entry = archive.zip.entry(path);
  entry.setData(Uint8Array.of(1));
  archive.replaceEntry(path, Uint8Array.of(2));
  entry.setData(Uint8Array.of(3));
  assert.deepEqual(archive.read(path), Uint8Array.of(2));
  let reopened = CdrDocument.open(doc.write(), { verifyZipCrc: true });
  assert.deepEqual(reopened.archive.read(path), Uint8Array.of(2));
  archive.mutableStream(path)[0] = 4;
  entry.setData(Uint8Array.of(5));
  assert.deepEqual(archive.read(path), Uint8Array.of(4));
  reopened = CdrDocument.open(doc.write(), { verifyZipCrc: true });
  assert.deepEqual(reopened.archive.read(path), Uint8Array.of(4));
});

test('edit: stream and entry replacements follow last-write order across flush and write', () => {
  const doc = open('re02_rect');
  const path = firstObject(doc).refs.loda.stream;
  const archive = doc.archive;
  const first = Uint8Array.of(1, 2, 3);
  archive.replaceEntry(path, first);
  assert.deepEqual(archive.streamByPath(path), first);
  const mutable = archive.mutableStream(path);
  mutable[1] = 4;
  assert.deepEqual(archive.read(path), Uint8Array.of(1, 4, 3));
  assert.deepEqual(archive.dataStreams().get(path), Uint8Array.of(1, 4, 3));
  assert.deepEqual(first, Uint8Array.of(1, 2, 3), 'copy-on-write does not mutate the entry replacement');
  archive.flush();
  assert.deepEqual(archive.read(path), Uint8Array.of(1, 4, 3));
  assert.deepEqual(archive.streamByPath(path), Uint8Array.of(1, 4, 3));
  archive.replaceEntry(path, Uint8Array.of(9, 8, 7));
  assert.deepEqual(archive.read(path), Uint8Array.of(9, 8, 7));
  archive.mutableStream(path)[2] = 6;
  assert.deepEqual(archive.read(path), Uint8Array.of(9, 8, 6));
  const written = archive.toBytes();
  assert.deepEqual(CdrDocument.open(written, { verifyZipCrc: true }).archive.read(path), Uint8Array.of(9, 8, 6));
});

test('edit: edits can be chained and survive a write/reopen cycle', () => {
  const doc = open('re02_rect');
  const object = firstObject(doc);
  doc.rotateObjectDeg(object, 30);
  doc.scaleObject(object, 1.5, 1.5);
  const beforeMove = object.bbox.x;
  doc.translateObjectMm(object, 5, 0);

  const reopened = CdrDocument.open(doc.write());
  const result = firstObject(reopened);
  assertUnits(result.transform.rotationDeg, 30, 1e-6, 'rotation kept');
  assert.ok(result.bbox.width > 50, `scaled up: ${result.bbox.width}`);
  assertUnits(result.bbox.x - beforeMove, 5, 1e-4, 'translated right by 5 mm');
  assertUnits(result.bbox.height, object.bbox.height, 1e-4, 'height unchanged by translation');
});
