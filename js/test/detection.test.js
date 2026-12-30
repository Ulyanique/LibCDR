/**
 * Object detection tests: what the lowering walk must find.
 *
 * The corpus is a set of small, regular files — real CorelDRAW drawings nest
 * lists differently, and a document that renders empty because one wrapper
 * list was unexpected is the worst failure mode this library has. These tests
 * build synthetic page trees and check the walk against them: a `gobj` without
 * a `layr`, an `obj` nested in an `obj`, a layer behind an extra list level,
 * and an object the tree hides somewhere the walk would not look.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CdrArchive,
  CdrDocument,
  CdrObject,
  encodeBbox,
  leafNode,
  listNode,
  serializeRiff,
  toRiffNode,
  walkRiff,
  writeArchive,
} from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.resolve(here, '../../samples');
const open = (name) => CdrDocument.open(new Uint8Array(readFileSync(path.join(samples, name))));

/** A drawable node with a bbox, the way Corel writes one. */
const drawable = (form, x = 0, y = 0) =>
  listNode(
    'LIST',
    [leafNode('bbox', encodeBbox({ x1: x, y1: y, x2: x + 1000, y2: y + 1000 }))],
    form,
  );

/**
 * Lower a synthetic page tree through the real document machinery.
 *
 * @param {object[]} children the page's children
 */
function lower(children) {
  const bytes = serializeRiff(
    listNode('RIFF', [listNode('LIST', children, 'page')], 'CDRT'),
  );
  const root = walkRiff(bytes);
  const pageChunk = root.children.find((chunk) => chunk.isList && chunk.form === 'page');
  assert.ok(pageChunk, 'the synthetic page chunk parses');
  const doc = open('re02_rect.cdr');
  const payloadFor = (chunk) =>
    chunk.kind === 'leaf'
      ? bytes.subarray(chunk.dataOffset, chunk.dataOffset + chunk.dataLength)
      : null;
  return /** @type {any} */ (doc)._lowerLayers(pageChunk, { payloadFor, refFor: () => null });
}

/** Every object of a layer forest, depth-first. */
function flatten(layers) {
  const out = [];
  const visit = (object) => {
    out.push(object);
    for (const child of object.children ?? []) visit(child);
  };
  for (const layer of layers) for (const object of layer.objects) visit(object);
  return out;
}

test('detection: a page that lists objects without a `layr` still yields them', () => {
  const layers = lower([listNode('LIST', [drawable('obj', 0), drawable('obj', 2000)], 'gobj')]);
  assert.equal(layers.length, 1);
  assert.equal(layers[0].objects.length, 2);
  assert.ok(layers[0].objects.every((object) => object.bbox), 'both carry their box');
});

test('detection: a `layr` behind an extra list level is found', () => {
  const layers = lower([
    listNode('LIST', [listNode('LIST', [listNode('LIST', [drawable('obj')], 'layr')], 'wrap')], 'gobj'),
  ]);
  assert.equal(layers.length, 1);
  assert.equal(layers[0].objects.length, 1);
});

test('detection: an object nested in an object is kept as its child', () => {
  const layers = lower([listNode('LIST', [drawable('obj')], 'obj')]);
  const objects = flatten(layers);
  assert.equal(objects.length, 2, 'the wrapper and the shape inside it');
  const [parent, child] = objects;
  assert.equal(parent.children.length, 1);
  assert.equal(parent.kind, 'group', 'a wrapper with a drawable inside is a group');
  assert.equal(child.kind, 'unknown', 'the leaf itself is not a group');
});

test('detection: a group keeps its children in paint order', () => {
  const layers = lower([
    listNode('LIST', [drawable('obj', 0), drawable('obj', 3000), drawable('grp', 6000)], 'grp'),
  ]);
  const [group] = layers[0].objects;
  assert.equal(group.kind, 'group');
  assert.equal(group.children.length, 3);
});

test('detection: linked groups remain in their layer and preserve paint order', () => {
  // A real Corel X8 drawing (oneight2/uniga, BAJU.cdr) contains lnkg groups
  // alongside ordinary objects; a descriptor-only lnkg is not a group.
  const linked = listNode('LIST', [drawable('obj', 2000), drawable('obj', 4000)], 'lnkg');
  const descriptor = listNode('LIST', [leafNode('flgs', new Uint8Array(4))], 'lnkg');
  const layers = lower([
    listNode('LIST', [listNode('LIST', [drawable('obj', 0), descriptor, linked, drawable('obj', 6000)], 'layr')], 'gobj'),
  ]);
  assert.equal(layers.length, 1);
  const objects = layers[0].objects;
  assert.deepEqual(objects.map((o) => o.source), ['obj', 'lnkg', 'obj']);
  assert.equal(objects[1].kind, 'group');
  assert.equal(objects[1].children.length, 2);
  assert.ok(flatten(layers).every((o) => !o.salvaged));
});

test('detection: an object the walk cannot reach is salvaged, not dropped', () => {
  // `obj` → `lgob` → `obj`: the inner shape is not a direct child of the
  // outer object, so the ordinary recursion never sees it.
  const layers = lower([
    listNode(
      'LIST',
      [listNode('LIST', [drawable('obj', 5000)], 'lgob')],
      'obj',
    ),
  ]);
  const objects = flatten(layers);
  assert.equal(objects.length, 2, 'both the reachable wrapper and the hidden shape');
  assert.ok(
    objects.every((object) => object.salvaged),
    'the wrapper and everything inside it are unplaced',
  );
  const hidden = objects.find((object) => object.bbox);
  assert.ok(hidden, 'the hidden shape still has its box, so it can be pointed at');
  assert.ok(
    layers.some((layer) => layer.name === 'Unplaced objects'),
    'salvaged objects get their own layer',
  );
});

test('detection: objects directly on the page are kept', () => {
  const layers = lower([drawable('obj')]);
  assert.equal(layers.length, 1);
  assert.equal(layers[0].objects.length, 1);
});

test('detection: every corpus object says what it is', () => {
  // The tolerant walk must not invent or duplicate objects on regular files,
  // and every lowered object should end up with a shape, a raster or text —
  // a rectangle whose size section did not parse now has its geometry
  // synthesised from the box, so `test.cdr` is 6 drawable objects out of 6.
  const expected = {
    'test.cdr': 6,
    're02_rect.cdr': 1,
    're10_two_shapes.cdr': 2,
    're13_group.cdr': 2,
    're25_page2.cdr': 1,
  };
  for (const [name, count] of Object.entries(expected)) {
    const doc = open(name);
    /** @type {any[]} */
    const all = [];
    const visit = (object) => {
      all.push(object);
      for (const child of object.children ?? []) visit(child);
    };
    for (const page of doc.pages) for (const layer of page.layers) for (const object of layer.objects) visit(object);
    const drawable = all.filter((object) => object.geometry || object.bitmap || object.text);
    assert.equal(drawable.length, count, `${name}: ${count} drawable objects`);
  }
});

test('detection: the diagnostics account for every object', () => {
  const doc = open('test.cdr');
  const report = doc.diagnostics();
  assert.equal(report.pages, 1, 'one drawing page');
  assert.equal(report.objects, 6, 'six objects on it');
  assert.equal(report.unsupported, 0, 'every object has a shape, a raster or text');
  assert.equal(report.types['20'], 1, 'the triangle is decoded as a polygon');
  assert.equal(report.salvaged, 0, 'nothing had to be salvaged');
  assert.deepEqual(report.kinds, { shape: 4, bitmap: 1, text: 1 }, 'four shapes, one raster, text');
  // The master page holds Corel's guides and desktop; counting them as
  // content would make every file look broken.
  assert.ok(report.master.objects > 0, 'the master page is reported separately');
  // Every chunk of this file is accounted for: the layer descriptor's
  // `spnd` / `usdn` records are layer furniture, consumed as such.
  assert.equal(report.unknownChunks.length, 0, 'and every chunk is accounted for');
});

test('detection: master text fallbacks are reported separately, including group children', () => {
  const doc = open('re07_text_arial12.cdr');
  const source = [...doc.objects()].find((object) => object.text);
  assert.ok(source?.text);
  assert.ok(doc.masterPage?.layers.length);
  const missing = { ...source, text: { ...source.text, fontSizePt: null, inferredSpndStyle: true }, children: [] };
  const general = { ...source, text: { ...source.text, documentSizeFallback: true }, children: [] };
  const group = { kind: 'group', children: [missing, general] };
  /** @type {any} */ (doc.masterPage.layers[0].objects).push(group);
  const report = doc.diagnostics();
  assert.deepEqual(report.master.textFallbacks, { spndStyle: 1, documentSize: 1, missingSize: 1 });
  assert.deepEqual(report.textFallbacks, { spndStyle: 0, documentSize: 0, missingSize: 0 });
  assert.ok(report.master.drawable >= 2);
});

test('detection: paragraph frame layout is counted separately for master and nested objects', () => {
  const doc = open('req06_text_sizes/req06_text_sizes_v16.cdr');
  const paragraph = [...doc.objects()].find(object => object.text && object.loda?.typeCode === 6);
  assert.ok(paragraph);
  assert.ok(doc.masterPage?.layers.length);
  const fakeParagraph = { ...paragraph, text: null, children: [] };
  const copy = { ...paragraph, children: [] };
  const group = { kind: 'group', children: [copy, fakeParagraph] };
  /** @type {any} */ (doc.masterPage.layers[0].objects).push(group);
  const report = doc.diagnostics();
  assert.equal(report.textLayout.paragraphFrames, 1);
  assert.equal(report.master.textLayout.paragraphFrames, 1);
  assert.equal(report.textLayout.uniformStyleObjects, 5);
  assert.equal(report.master.textLayout.uniformStyleObjects, 1);
  assert.equal(report.textDecoding.textObjects, 5);
  assert.equal(report.master.textDecoding.textObjects, 1);
  assert.deepEqual(report.textLinks, { checked: false, svgExports: false });
  assert.deepEqual(open('re01_empty.cdr').diagnostics().textLinks, { checked: false, svgExports: false },
    'not checked does not imply the presence or absence of links');
});

test('detection: master uncertainties are reported without merging them into page diagnostics', () => {
  const doc = open('re01_empty.cdr');
  assert.ok(doc.masterPage?.layers.length);
  const before = doc.diagnostics();
  const master = doc.masterPage;
  const layer = master.layers[0];
  const chunk = { name: 'myst', path: 'master/myst', size: 4 };
  /** @type {any} */ (master).unknown.push(chunk, { size: 3 });
  /** @type {any} */ (layer).unknown.push(chunk);
  /** @type {any} */ (layer.objects).push({ kind: 'group', children: [
    { kind: 'unknown', children: [], unknown: [{ name: 'othr', path: 'master/obj/othr', size: 7 }] },
    { kind: 'group', children: [], unknown: [] },
    { kind: 'guide', geometry: {}, children: [], unknown: [] },
  ], unknown: [] });
  const report = doc.diagnostics();
  assert.equal(report.master.unsupported, 2, 'unknown object and empty group are counted, not the enclosing group or guide');
  assert.equal(report.master.guides, before.master.guides + 1);
  assert.equal(report.master.drawable, before.master.drawable, 'guides are not rendered even if they carry geometry');
  assert.equal(report.master.chunks, 4, 'the unnamed entry is still counted');
  assert.deepEqual(report.master.unknownChunks, [
    { name: 'myst', path: 'master/myst', size: 8, count: 2 },
    { name: 'othr', path: 'master/obj/othr', size: 7, count: 1 },
  ]);
  assert.deepEqual(report.unknownChunks, before.unknownChunks);
  assert.equal(report.unsupported, before.unsupported);
});

test('detection: raw inline master and new pages retain their own unknown records', () => {
  const flag = (number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, number, true); return b; };
  const bytes = serializeRiff(listNode('RIFF', [
    listNode('LIST', [leafNode('flgs', flag(0x10000)), leafNode('mast', new Uint8Array([1, 2, 3]))], 'page'),
    listNode('LIST', [leafNode('flgs', flag(0)), listNode('LIST', [leafNode('test', new Uint8Array([4, 5]))], 'wrap')], 'page'),
  ], 'CDRB'));
  const doc = CdrDocument.open(bytes);
  assert.equal(doc.archive.layout, 'raw-riff');
  assert.equal(doc.pages.length, 1);
  assert.deepEqual(doc.masterPage?.unknown.map((entry) => [entry.name, entry.path, entry.size]), [['mast', 'mast', 3]]);
  assert.deepEqual(doc.pages[0].unknown.map((entry) => [entry.name, entry.path, entry.size]), [['test', 'wrap/test', 2]]);
  const report = doc.diagnostics();
  assert.deepEqual(report.master.unknownChunks.map((entry) => [entry.name, entry.count, entry.size]), [['mast', 1, 3]]);
  assert.deepEqual(report.unknownChunks.map((entry) => [entry.path, entry.count, entry.size]), [['wrap/test', 1, 2]]);
});

test('detection: unresolved object text stories are reported on content and master pages', () => {
  const flag = number => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, number, true); return b; };
  const good = Uint8Array.of(5, 0, 0, 0, 72, 101, 108, 108, 111);
  const object = children => listNode('LIST', children, 'obj');
  const bytes = serializeRiff(listNode('RIFF', [
    listNode('LIST', [leafNode('flgs', flag(0x10000)), object([leafNode('txsm', Uint8Array.of(1))])], 'page'),
    listNode('LIST', [leafNode('flgs', flag(0)),
      object([leafNode('txsm', Uint8Array.of(1)), leafNode('txsm', good), leafNode('txsm', good)]),
      object([leafNode('txsm', new Uint8Array(8))])], 'page'),
  ], 'CDRB'));
  const doc = CdrDocument.open(bytes);
  const report = doc.diagnostics();
  assert.deepEqual(report.textDecoding.sourceIssues, { unavailable: 0, invalid: 1, empty: 1, skipped: 1, truncated: 0 });
  assert.deepEqual(report.master.textDecoding.sourceIssues, { unavailable: 0, invalid: 1, empty: 0, skipped: 0, truncated: 0 });
  const objects = [...doc.objects()];
  const text = objects.find(o => o.text?.content === 'Hello');
  assert.ok(text);
  assert.deepEqual(text.textSourceIssues.map(i => i.reason), ['invalid', 'skipped']);
  const offsets = [...doc.rootRiff.root.walk()].filter(c => c.name === 'txsm').map(c => c.offset);
  assert.ok(text.textSourceIssues.every(i => offsets.includes(i.chunkOffset)));
  assert.deepEqual(text.toJSON().textSourceIssues, text.textSourceIssues);
  assert.equal(doc.masterPage.layers[0].objects[0].textSourceIssues[0].reason, 'invalid');
});

test('detection: missing and truncated txsm sources are visible', () => {
  const bytes = serializeRiff(listNode('RIFF', [listNode('LIST', [leafNode('txsm', Uint8Array.of(1))], 'obj')], 'CDRB'));
  const node = walkRiff(bytes).children[0];
  const doc = open('re02_rect.cdr');
  const lower = (payloadFor) => /** @type {any} */ (doc)._lowerObject(node, { payloadFor, refFor: () => null }, new Set());
  assert.equal(lower(() => undefined).textSourceIssues[0].reason, 'unavailable');
  node.children[0].truncated = true;
  assert.equal(lower(c => bytes.subarray(c.dataOffset, c.dataOffset + c.dataLength)).textSourceIssues[0].reason, 'truncated');
});

test('detection: unassigned text sources are counted by RIFF page scope without inventing content', () => {
  const flag = n => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
  const leaf = () => leafNode('txsm', new Uint8Array([1]));
  const layer = () => listNode('LIST', [leaf()], 'layr');
  const page = (master, contents) => listNode('LIST', [leafNode('flgs', flag(master ? 0x10000 : 0)), ...contents], 'page');
  const bytes = serializeRiff(listNode('RIFF', [
    page(true, [listNode('LIST', [layer()], 'gobj')]),
    page(false, [leaf(), listNode('LIST', [layer(), listNode('LIST', [leaf()], 'obj')], 'gobj')]),
    leaf(),
  ], 'CDRB'));
  const doc = CdrDocument.open(bytes);
  const d = doc.diagnostics();
  assert.deepEqual({ available: d.unassignedTextSources.available, page: d.unassignedTextSources.page,
    master: d.unassignedTextSources.master, outside: d.unassignedTextSources.outside, unknown: d.unassignedTextSources.unknown },
  { available: true, page: 2, master: 1, outside: 1, unknown: 0 });
  assert.equal(d.textDecoding.sourceIssues.invalid, 1, 'object-owned bad record has its own diagnostic');
  assert.equal(d.unassignedTextSources.examples.length, 4);
  const txsmOffsets = [...doc.rootRiff.root.walk()].filter(c => c.name === 'txsm').map(c => c.offset);
  assert.ok(d.unassignedTextSources.examples.every(e => txsmOffsets.includes(e.chunkOffset)));
  assert.ok(d.unassignedTextSources.examples.some(e => e.scope === 'master' && e.pageOffset !== null));
  assert.ok(d.unassignedTextSources.examples.some(e => e.scope === 'outside' && e.pageOffset === null));
  assert.equal(doc.pages.flatMap(p => p.layers.flatMap(l => l.objects)).some(o => o.text), false);
  /** @type {any} */ (doc)._riffPageScopes.clear();
  const unknown = doc.diagnostics().unassignedTextSources;
  assert.equal(unknown.unknown, 3);
  assert.equal(unknown.outside, 1);
});

test('detection: unassigned text source examples are bounded and unavailable RIFF is explicit', () => {
  const bytes = serializeRiff(listNode('RIFF', Array.from({ length: 25 }, () => leafNode('txsm', Uint8Array.of(1))), 'CDRB'));
  const doc = CdrDocument.open(bytes);
  let unassigned = doc.diagnostics().unassignedTextSources;
  assert.equal(unassigned.outside, 25);
  assert.equal(unassigned.examples.length, 20);
  assert.equal(unassigned.truncated, true);
  doc.rootRiff = null;
  unassigned = doc.diagnostics().unassignedTextSources;
  assert.equal(unassigned.available, false);
  assert.equal(unassigned.outside, 0);
});

test('detection: RIFF warnings qualify the unassigned-text inventory without discarding observed leaves', () => {
  const bytes = serializeRiff(listNode('RIFF', [leafNode('txsm', Uint8Array.of(1))], 'CDRB'));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(4, view.getUint32(4, true) + 20, true);
  const doc = CdrDocument.open(bytes);
  const result = doc.diagnostics().unassignedTextSources;
  assert.equal(result.available, true);
  assert.equal(result.outside, 1);
  assert.ok(result.riffWarnings > 0);
  assert.equal(result.riffWarnings, doc.rootRiff.warnings.length);
  assert.equal(result.examples.length, 1);
});

test('detection: a short unparsed RIFF tail qualifies even an empty text inventory', () => {
  const base = serializeRiff(listNode('RIFF', [], 'CDRB'));
  const bytes = new Uint8Array(base.length + 3);
  bytes.set(base);
  bytes.set([0x74, 0x78, 0x73], base.length); // May be data or a partial header; do not infer a txsm.
  new DataView(bytes.buffer).setUint32(4, bytes.length - 8, true);
  const doc = CdrDocument.open(bytes);
  const result = doc.diagnostics().unassignedTextSources;
  assert.equal(result.available, true);
  assert.equal(result.outside, 0);
  assert.equal(result.riffWarnings, doc.rootRiff.warnings.length);
  assert.ok(result.riffWarnings >= 1);
  assert.ok(doc.rootRiff.warnings.some(w => /short unparsed tail/.test(w)));
});

test('detection: bytes after the RIFF root qualify a zero text-source count', () => {
  const root = serializeRiff(listNode('RIFF', [], 'CDRB'));
  const external = serializeRiff(listNode('RIFF', [leafNode('txsm', Uint8Array.of(1))], 'CDRB')).subarray(12);
  const bytes = new Uint8Array(root.length + external.length);
  bytes.set(root);
  bytes.set(external, root.length);
  const doc = CdrDocument.open(bytes);
  assert.equal(doc.diagnostics().unassignedTextSources.outside, 0, 'outside the RIFF root is not a parsed RIFF leaf');
  assert.ok(doc.diagnostics().unassignedTextSources.riffWarnings > 0);
  assert.ok(doc.rootRiff.warnings.some(w => /unparsed bytes after RIFF root/.test(w)));
  assert.deepEqual(doc.rootRiff.bytes.subarray(root.length), external);
});

test('detection: missing RIFF alignment remains visible alongside text-source counts', () => {
  const bytes = serializeRiff(listNode('RIFF', [leafNode('txsm', Uint8Array.of(1))], 'CDRB'));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(4, view.getUint32(4, true) - 1, true);
  const doc = CdrDocument.open(bytes);
  const sources = doc.diagnostics().unassignedTextSources;
  assert.equal(sources.available, true);
  assert.equal(sources.outside, 1);
  assert.ok(sources.riffWarnings > 0);
  assert.ok(doc.rootRiff.warnings.some(w => /missing alignment byte after 'txsm'/.test(w)));
});

test('detection: out-of-range modern text stream indirection remains visible', () => {
  const archive = CdrArchive.open(new Uint8Array(readFileSync(path.join(samples, 're02_rect.cdr'))));
  const riff = archive.riff();
  const root = toRiffNode(riff.root, riff.bytes);
  /** @type {any[]} */ const pages = [];
  /** @param {any} node */ const collect = node => {
    if ((node.formType ?? '').trim() === 'page') pages.push(node);
    for (const child of node.children ?? []) collect(child);
  };
  collect(root);
  /** @type {any[]} */ const objects = [];
  /** @param {any} node */ const findObjects = node => {
    if ((node.formType ?? '').trim() === 'obj') objects.push(node);
    for (const child of node.children ?? []) findObjects(child);
  };
  findObjects(pages[1]);
  assert.ok(objects.length);
  const descriptor = new Uint8Array(16), view = new DataView(descriptor.buffer);
  view.setUint32(0, 2, true); view.setUint32(4, 20, true); view.setUint32(8, 0xffffffff, true);
  objects[0].children.push(leafNode('txsm', descriptor));
  archive.entries.find(entry => entry.name === 'content/root.dat').setData(serializeRiff(root));
  const doc = CdrDocument.open(writeArchive(archive.zip), { verifyZipCrc: true });
  assert.equal(doc.diagnostics().textDecoding.sourceIssues.unavailable, 1);
  const object = [...doc.objects()].find(o => o.textSourceIssues.length);
  assert.ok(object);
  assert.equal(object.textSourceIssues[0].reason, 'unavailable');
  assert.ok(Number.isInteger(object.textSourceIssues[0].chunkOffset));
});

test('detection: pre-created modern page and master retain inserted page records', () => {
  const archive = CdrArchive.open(new Uint8Array(readFileSync(path.join(samples, 're02_rect.cdr'))));
  const riff = archive.riff();
  const root = toRiffNode(riff.root, riff.bytes);
  /** @type {any[]} */
  const pages = [];
  /** @param {any} node */
  const collect = (node) => {
    if ((node.formType ?? '').trim() === 'page') pages.push(node);
    for (const child of node.children ?? []) collect(child);
  };
  collect(root);
  assert.equal(pages.length, 2, 'real sample has master and content page');
  pages[0].children.push(leafNode('mast', new Uint8Array([1, 2, 3])));
  pages[1].children.push(leafNode('test', new Uint8Array([4, 5])));
  archive.entries.find((entry) => entry.name === 'content/root.dat').setData(serializeRiff(root));
  const doc = CdrDocument.open(writeArchive(archive.zip));
  assert.ok(doc.masterPage?.unknown.some((entry) => entry.name === 'mast' && entry.size === 3));
  assert.ok(doc.pages[0].unknown.some((entry) => entry.name === 'test' && entry.size === 2));
  assert.equal(doc.diagnostics().master.unknownChunks.find((entry) => entry.name === 'mast')?.count, 1);
  assert.equal(doc.diagnostics().unknownChunks.find((entry) => entry.name === 'test')?.count, 1);
});

test('detection: a drawable outside every page is salvaged onto page 1', () => {
  // A writer that keeps the drawing beside the page list, not inside it.
  const bytes = serializeRiff(
    listNode('RIFF', [listNode('LIST', [drawable('obj')], 'gobj')], 'CDRT'),
  );
  const root = walkRiff(bytes);
  const doc = open('re02_rect.cdr');
  const payloadFor = (chunk) =>
    chunk.kind === 'leaf'
      ? bytes.subarray(chunk.dataOffset, chunk.dataOffset + chunk.dataLength)
      : null;
  /** @type {any} */ (doc)._salvageLeftovers({ root }, { payloadFor, refFor: () => null });
  const layer = doc.pages[0].layers.find((entry) => entry.name === 'Unplaced objects');
  assert.ok(layer, 'the stray object gets a layer of its own');
  assert.equal(layer.objects.length, 1);
  assert.equal(layer.objects[0].salvaged, true, 'and is marked as salvaged');
  assert.ok(
    doc.warnings.some((warning) => /outside the page list/.test(warning)),
    'the document says what it did',
  );
});

test('detection: salvaged vector-container content has an explicit placement warning', () => {
  const bytes = serializeRiff(listNode('RIFF', [
    listNode('LIST', [drawable('grp')], 'clpt'),
    listNode('LIST', [drawable('obj')], 'vect'),
  ], 'CDRT'));
  const root = walkRiff(bytes);
  const doc = open('re02_rect.cdr');
  const payloadFor = (chunk) => chunk.kind === 'leaf'
    ? bytes.subarray(chunk.dataOffset, chunk.dataOffset + chunk.dataLength) : null;
  /** @type {any} */ (doc)._salvageLeftovers({ root }, { payloadFor, refFor: () => null });
  const layer = doc.pages[0].layers.find((entry) => entry.name === 'Unplaced objects');
  assert.equal(layer.objects.length, 2);
  assert.ok(doc.warnings.some((warning) => /clpt, vect vector containers.*provisional/.test(warning)));
  const report = doc.diagnostics();
  assert.ok(report.warnings.some((warning) => /clpt, vect vector containers.*provisional/.test(warning)));
  report.warnings.length = 0;
  assert.ok(doc.warnings.length > 0, 'diagnostics returns a copy of the warnings');
});

test('detection: a file with no page list still opens with its objects', () => {
  const bytes = serializeRiff(
    listNode('RIFF', [listNode('LIST', [drawable('obj')], 'obj')], 'CDRT'),
  );
  const root = walkRiff(bytes);
  const doc = open('re02_rect.cdr');
  const payloadFor = (chunk) =>
    chunk.kind === 'leaf'
      ? bytes.subarray(chunk.dataOffset, chunk.dataOffset + chunk.dataLength)
      : null;
  /** @type {any} */ (doc).pages = [];
  /** @type {any} */ (doc).masterPage = null;
  /** @type {any} */ (doc)._salvageLeftovers({ root }, { payloadFor, refFor: () => null });
  assert.equal(doc.pages.length, 1, 'a page is created from the metadata');
  assert.equal(doc.pages[0].layers.length, 1);
  assert.equal(doc.pages[0].layers[0].objects.length, 1, 'and it is not empty');
  assert.deepEqual(doc.pages[0].size, { width: 210, height: 297 });
});

test('detection: geometry fallbacks are counted without claiming exact conversion', () => {
  const doc = open('re02_rect.cdr');
  const object = [...doc.objects()].find((entry) => entry.geometry);
  assert.ok(object);
  assert.deepEqual(doc.diagnostics().geometryFallbacks, { shifted: 0, stretched: 0, synthesized: 0 });
  object.geometry.fittedOrigin = { x: 2, y: 3 };
  object.geometry.fittedToBox = true;
  object.geometry.synthesized = true;
  assert.deepEqual(doc.diagnostics().geometryFallbacks, { shifted: 1, stretched: 1, synthesized: 1 });
});

test('detection: synthesized ellipse exposes its local outline for transformed bounds', () => {
  const object = new CdrObject({ id: 1, kind: 'shape', geometry: {
    type: 'ellipse', localX: -2, localY: 3, localRx: 1, localRy: 2, synthesized: true,
  } });
  const bounds = object.aabbWithMatrix({ xx: 0, xy: -1, tx: 0, yx: 1, yy: 0, ty: 0 });
  assert.ok(Math.abs(bounds.x1 + 70000) < 1e-8);
  assert.ok(Math.abs(bounds.x2 + 30000) < 1e-8);
  assert.ok(Math.abs(bounds.y1 + 20000) < 1e-8);
  assert.ok(Math.abs(bounds.y2) < 1e-8);
});

test('detection: two-point rectangle retains the fallback used for its path', () => {
  const doc = /** @type {any} */ (open('re02_rect.cdr'));
  const object = new CdrObject({
    id: 1, kind: 'shape', fill: { space: 'rgb', r: 1, g: 2, b: 3 },
    geometry: { type: 'path', closed: false, localPoints: [{ x: 0, y: 0 }, { x: 10000, y: 20000 }],
      fittedOrigin: { x: 100, y: 200 }, fittedToBox: true },
  });
  doc._twoPointRectangle(object);
  assert.equal(object.geometry.type, 'rectangle');
  assert.equal(object.geometry.synthesized, true);
  assert.equal(object.geometry.fromTwoPointPath, true);
  assert.deepEqual(object.geometry.fittedOrigin, { x: 100, y: 200 });
  assert.equal(object.geometry.fittedToBox, true);
  assert.deepEqual(object.toJSON().geometry, { type: 'rectangle', width: 1, height: 2, cornerRadius: null,
    fittedOrigin: { x: 100, y: 200 }, fittedToBox: true, synthesized: true, fromTwoPointPath: true });
});

test('detection: the report says how every style reference resolved', () => {
  // X7 files give objects no colour of their own: the object names a `fild` /
  // `outl` record and the style table decides what it looks like. A reference
  // that misses is an object we can draw but cannot paint, so the report
  // counts all three outcomes instead of hiding them.
  const name = 'Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла 15.cdr';
  if (!existsSync(path.join(samples, name))) return;
  const report = open(name).diagnostics();
  assert.deepEqual(report.styles.fill, { resolved: 1, empty: 8, unresolved: 0, unsupported: 0, missing: [] });
  assert.deepEqual(report.styles.outline, { resolved: 9, empty: 0, unresolved: 0, unsupported: 0, missing: [] });
  assert.deepEqual(report.styles.style, { resolved: 0, empty: 0, unresolved: 0, unsupported: 0, missing: [] });
  // A file whose objects carry their colour inline references no styles at all.
  assert.deepEqual(open('re02_rect.cdr').diagnostics().styles, {
    fill: { resolved: 0, empty: 0, unresolved: 0, unsupported: 0, missing: [] },
    outline: { resolved: 0, empty: 0, unresolved: 0, unsupported: 0, missing: [] },
    style: { resolved: 0, empty: 0, unresolved: 0, unsupported: 0, missing: [] },
  });
});

test('detection: a legacy layer descriptor (lnkg) gives the layer a box and an id', () => {
  // Pre-ZIP files wrap the layer's own record in `lnkg` (`lgob/loda`, `spid`,
  // `bbox`, `spnd`, `usdn`) where X7 stores the same fields in `layr` itself.
  // The wrapper used to surface in `unknownChunks` as four undecoded chunks.
  const doc = open('test.cdr');
  const layer = doc.pages[0].layers.find((l) => l.objects.length > 0);
  assert.ok(layer);
  assert.ok(layer.spriteId, 'the layer GUID is decoded from lnkg/spid');
  assert.ok(layer.bbox && layer.bbox.width > 0 && layer.bbox.height > 0, 'and its box from lnkg/bbox');
  const names = doc.diagnostics().unknownChunks.map((u) => u.name);
  assert.ok(!names.includes('bbox') && !names.includes('spid'), 'decoded chunks are not reported as lost');
});

test('detection: a path of the right size but the wrong origin is fitted onto the box', () => {
  // X7 writes a shape's outline in the drawing's local frame and puts it on the
  // page through `bbox`, leaving `trfd` identity — `gameboard.cdr` had twelve
  // such contours, and every one of them used to be dropped. Same size, wrong
  // place is not a bad parse, so the outline is shifted onto the box.
  const doc = /** @type {any} */ (open('re02_rect.cdr'));
  const object = new CdrObject({
    id: 1,
    kind: 'shape',
    bbox: { x: 10, y: 20, width: 1, height: 0.5 },
    transform: {
      matrix: { xx: 1, xy: 0, tx: 0, yx: 0, yy: 1, ty: 0 },
      rotationDeg: 0,
      scaleX: 1,
      scaleY: 1,
      txMm: 0,
      tyMm: 0,
    },
  });
  // Local contour at the origin, 10 000 × 5 000 units = 1 × 0.5 mm.
  const commands = [
    { op: 'move', x: 0, y: 0 },
    { op: 'line', x: 10_000, y: 0 },
    { op: 'line', x: 10_000, y: 5_000 },
    { op: 'line', x: 0, y: 5_000 },
  ];
  const points = commands.map(({ x, y }) => ({ x, y }));
  assert.equal(doc._fitLoosePath(object, [{ kind: 'path', commands, points }], 1, 1), true);
  assert.deepEqual(object.geometry.fittedOrigin, { x: 100_000, y: 200_000 });
  assert.deepEqual(object.geometry.commands[0], { op: 'move', x: 100_000, y: 200_000 });

  // A contour of the wrong size is still rejected: guessing would bury a bad
  // parse behind a plausible-looking shape.
  const other = new CdrObject({ id: 2, kind: 'shape', bbox: { x: 0, y: 0, width: 1, height: 1 }, transform: object.transform });
  assert.equal(doc._fitLoosePath(other, [{ kind: 'path', commands, points }], 1, 1), false);
  assert.equal(other.geometry, null);
});

test('detection: a curve is measured by its pixels, not by its control hull', () => {
  // Control points stand outside the curve, so a hull-based measurement makes a
  // rounded shape look 6–10 % too big and the fit above refuses it
  // (`snake_design.cdr`). This leaf is 1 × 0.75 mm as drawn, but its control
  // points span 1 × 1 mm.
  const doc = /** @type {any} */ (open('re02_rect.cdr'));
  const object = new CdrObject({
    id: 1,
    kind: 'shape',
    bbox: { x: 0, y: -3750, width: 1, height: 0.75 },
    transform: {
      matrix: { xx: 1, xy: 0, tx: 0, yx: 0, yy: 1, ty: 0 },
      rotationDeg: 0,
      scaleX: 1,
      scaleY: 1,
      txMm: 0,
      tyMm: 0,
    },
  });
  const geometry = {
    kind: 'path',
    commands: [
      { op: 'move', x: 0, y: 0 },
      { op: 'cubic', c1x: 0, c1y: 5000, c2x: 10_000, c2y: 5000, x: 10_000, y: 0 },
      { op: 'cubic', c1x: 10_000, c1y: -5000, c2x: 0, c2y: -5000, x: 0, y: 0 },
    ],
    points: [
      { x: 0, y: 0 },
      { x: 0, y: 5000 },
      { x: 10_000, y: 5000 },
      { x: 10_000, y: 0 },
      { x: 10_000, y: -5000 },
      { x: 0, y: -5000 },
    ],
  };
  assert.equal(doc._fitLoosePath(object, [geometry], 1, 1), true);
  assert.equal(object.geometry.pointCount, 6, 'the whole contour is kept');
});

test('detection: transformed cubic bounds include extrema between sample points', () => {
  const doc = /** @type {any} */ (open('re02_rect.cdr'));
  const object = new CdrObject({ id: 1, kind: 'shape' });
  doc._setGeometry(object, {
    kind: 'path', commands: [
      { op: 'move', x: 0, y: 0 },
      { op: 'cubic', c1x: 1, c1y: 1, c2x: 2, c2y: 0, x: 3, y: -1 },
    ],
    points: [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 0 }, { x: 3, y: -1 }],
  }, 1, 1);
  // Rotation maps y to x, so the off-grid y extremum becomes the right edge.
  const box = object.aabbWithMatrix({ xx: 0, xy: 1, tx: 10, yx: -1, yy: 0, ty: 20 });
  const t = 1 - Math.SQRT1_2;
  const maximum = 3 * t - 6 * t * t + 2 * t * t * t;
  assert.ok(Math.abs(box.x2 - (10 + maximum)) < 1e-10);
  assert.ok(Math.abs(box.x1 - 9) < 1e-10);
  assert.ok(Math.abs(box.y1 - 17) < 1e-10);
  assert.ok(Math.abs(box.y2 - 20) < 1e-10);
  doc._setGeometry(object, {
    kind: 'path', commands: [
      { op: 'move', x: 0, y: 0 },
      { op: 'cubic', c1x: 1, c1y: 1, c2x: 2, c2y: -1, x: 3, y: 0 },
    ], points: [],
  }, 1, 1);
  const twoExtrema = object.aabbWithMatrix({ xx: 1, xy: 0, tx: 0, yx: 0, yy: 1, ty: 0 });
  assert.ok(Math.abs(twoExtrema.y1 + Math.sqrt(3) / 6) < 1e-10);
  assert.ok(Math.abs(twoExtrema.y2 - Math.sqrt(3) / 6) < 1e-10);
});

test('detection: candidate box check measures the curve rather than its control hull', () => {
  const doc = /** @type {any} */ (open('re02_rect.cdr'));
  const object = new CdrObject({
    id: 1, kind: 'shape', bbox: { x: 0, y: 0, width: 1, height: 0.375 },
    transform: { matrix: { xx: 1, xy: 0, tx: 0, yx: 0, yy: 1, ty: 0 } },
  });
  const geometry = {
    kind: 'path', commands: [
      { op: 'move', x: 0, y: 0 },
      { op: 'cubic', c1x: 0, c1y: 5000, c2x: 10000, c2y: 5000, x: 10000, y: 0 },
    ],
    points: [{ x: 0, y: 0 }, { x: 0, y: 5000 }, { x: 10000, y: 5000 }, { x: 10000, y: 0 }],
  };
  doc._setGeometry(object, geometry, 1, 1);
  assert.equal(doc._geometryFitsBox(object), true);
  object.bbox.height = 0.5;
  assert.equal(doc._geometryFitsBox(object), false, 'a box matching only the control hull is not a curve match');
});

test('unplaced clpt/vect provenance can be filtered in SVG without losing data or ordinary objects', () => {
  const bytes = serializeRiff(listNode('RIFF', [
    listNode('LIST', [listNode('LIST', [drawable('obj', 15000000, 0)], 'grp')], 'clpt'),
    listNode('LIST', [drawable('obj', 14000000, 0)], 'vect'),
    listNode('LIST', [drawable('obj', 12000000, 0)], 'other'),
    listNode('LIST', [listNode('LIST', [drawable('obj', 13000000, 0)], 'clpt')], 'page'),
  ], 'CDRT'));
  const root = walkRiff(bytes);
  const doc = open('re02_rect.cdr');
  const originalBytes = doc.write();
  /** @type {any} */ (doc)._lowered = new Set();
  const payloadFor = chunk => chunk.kind === 'leaf' ? bytes.subarray(chunk.dataOffset, chunk.dataOffset + chunk.dataLength) : null;
  /** @type {any} */ (doc)._salvageLeftovers({ root }, { payloadFor, refFor: () => null });
  const layer = doc.pages[0].layers.find(l => l.name === 'Unplaced objects');
  assert.deepEqual(layer.objects.map(o => o.unplacedVectorContainer), ['clpt', 'vect', null, null]);
  assert.equal(layer.objects[0].children[0].unplacedVectorContainer, 'clpt');
  assert.equal(layer.objects[0].toJSON().unplacedVectorContainer, 'clpt');
  assert.equal(doc.diagnostics().unplacedVectorObjects, 3);
  for (const rootObject of layer.objects) for (const object of rootObject.walk()) {
    if (object.kind === 'group') continue;
    object.geometry = { type: 'rectangle', localX: 0, localY: 0, localWidth: 1, localHeight: 1 };
  }
  const defaultSvg = doc.toSVG();
  assert.equal(defaultSvg, doc.toSVG({ includeUnplacedVectors: true }));
  const filtered = doc.toSVG({ includeUnplacedVectors: false });
  for (const object of layer.objects.slice(0, 2)) assert.doesNotMatch(filtered, new RegExp(`data-id="${object.id}"`));
  for (const object of layer.objects.slice(2)) assert.match(filtered, new RegExp(`data-id="${object.id}"`));
  assert.ok(doc.contentBox(1).width > doc.contentBox(1, { includeUnplacedVectors: false }).width);
  const svgWithContent = doc.toSVG({ frame: 'content' });
  const svgWithoutContent = doc.toSVG({ frame: 'content', includeUnplacedVectors: false });
  const viewWidth = svg => Number(/viewBox="[^"]*? ([0-9.]+) [0-9.]+"/.exec(svg)[1]);
  assert.ok(viewWidth(svgWithContent) > viewWidth(svgWithoutContent));
  assert.deepEqual(doc.write(), originalBytes, 'filtering and source tags never modify the file');
  assert.deepEqual(layer.objects.map(o => o.unplacedVectorContainer), ['clpt', 'vect', null, null]);
});
