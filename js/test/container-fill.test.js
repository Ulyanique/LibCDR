import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CdrDocument, CdrObject, decodeContainerFill, encodeBbox, leafNode, listNode, serializeRiff, walkRiff } from '../src/index.js';

// CoreVersion 1700 argument table, with types in reverse table order.
function record(entries) {
  const start = 20 + entries.length * 8;
  const size = start + entries.reduce((n, e) => n + e.words.length * 4, 0);
  const bytes = new Uint8Array(size), view = new DataView(bytes.buffer);
  view.setUint32(0, size, true); view.setUint32(4, entries.length, true);
  view.setUint32(8, 20, true); view.setUint32(12, 20 + entries.length * 4, true);
  view.setUint32(16, 2, true);
  let at = start;
  entries.forEach((entry, i) => {
    view.setUint32(20 + i * 4, at, true);
    view.setUint32(20 + entries.length * 4 + (entries.length - i - 1) * 4, entry.type, true);
    for (const word of entry.words) { view.setUint32(at, word, true); at += 4; }
  });
  return bytes;
}

test('container fill parses only bounded, unique X7 arguments', () => {
  const entry = { type: 0x1f45, words: [9, 1, 0, 1] };
  const bytes = record([{ type: 42, words: [7] }, entry, { type: 43, words: [8] }]);
  assert.deepEqual(decodeContainerFill(bytes, 1700), { status: 'decoded', resourceId: 9, flags: [1, 0, 1], offset: 48 });
  assert.equal(decodeContainerFill(record([{ type: 1, words: [9] }]), 1700), null);
  assert.deepEqual(decodeContainerFill(bytes, 1800), { status: 'unresolved', reason: 'unsupported-version' });
  assert.deepEqual(decodeContainerFill(record([entry, entry]), 1700), { status: 'unresolved', reason: 'ambiguous-argument' });
  assert.deepEqual(decodeContainerFill(record([{ type: 0x1f45, words: [9, 1, 0] }]), 1700), { status: 'unresolved', reason: 'invalid-argument-extent' });
  assert.deepEqual(decodeContainerFill(record([{ type: 0x1f45, words: [0, 1, 0, 1] }]), 1700), { status: 'unresolved', reason: 'zero-resource-id' });
  assert.equal(decodeContainerFill(bytes.subarray(0, bytes.length - 1), 1700), null);
  const overlapping = record([entry, { type: 4, words: [1] }]);
  new DataView(overlapping.buffer).setUint32(24, new DataView(overlapping.buffer).getUint32(20, true), true);
  assert.deepEqual(decodeContainerFill(overlapping, 1700), { status: 'unresolved', reason: 'invalid-argument-extent' });
});

test('container links require one clpt source; nested owners and uncertainty remain visible', () => {
  const doc = CdrDocument.open(readFileSync(new URL('../../samples/re02_rect.cdr', import.meta.url)));
  const layer = doc.pages[0].layers[0];
  const make = id => new CdrObject({ id, kind: 'shape' });
  const owner = make(10001), missing = make(10002), malformed = make(10003), nested = make(10004);
  const source = make(10005), vect = make(10006), duplicate = make(10007);
  const fill = id => ({ status: 'decoded', resourceId: id, flags: [1, 0, 1], offset: 28 });
  owner.loda = { containerFill: fill(9) }; missing.loda = { containerFill: fill(10) };
  malformed.loda = { containerFill: { status: 'unresolved', reason: 'unsupported-version' } };
  nested.loda = { containerFill: fill(9) }; nested.unplacedVectorContainer = 'clpt';
  source.unplacedVectorContainer = 'clpt'; source.unplacedVectorId = 9; source.children.push(nested);
  vect.unplacedVectorContainer = 'vect'; vect.unplacedVectorId = 9;
  layer.objects.push(owner, missing, malformed, source, vect);
  /** @type {any} */ (doc)._resolveContainerFillReferences();
  assert.deepEqual(owner.containerFillLink, { status: 'resolved', resourceId: 9, sourceObjectId: source.id });
  assert.deepEqual(nested.containerFillLink, owner.containerFillLink);
  assert.deepEqual(missing.containerFillLink, { status: 'unresolved', resourceId: 10, reason: 'missing-resource-id' });
  assert.deepEqual(doc.diagnostics().containerFills, { resolved: 2, unresolved: 2, nested: 1, rendered: false });
  assert.deepEqual(owner.toJSON().containerFillLink, owner.containerFillLink);
  assert.doesNotThrow(() => JSON.stringify(owner.toJSON()));
  duplicate.unplacedVectorContainer = 'clpt'; duplicate.unplacedVectorId = 9; layer.objects.push(duplicate);
  /** @type {any} */ (doc)._resolveContainerFillReferences();
  assert.deepEqual(owner.containerFillLink, { status: 'unresolved', resourceId: 9, reason: 'ambiguous-resource-id' });
});


test('container source id is taken from the immediate root spnd when salvaged', () => {
  const bytes = serializeRiff(listNode('RIFF', [listNode('LIST', [
    listNode('LIST', [leafNode('spnd', Uint8Array.of(0, 0, 0, 0)),
      leafNode('bbox', encodeBbox({ x1: 0, y1: 0, x2: 1000, y2: 1000 }))], 'obj'),
  ], 'clpt')], 'CDRT'));
  const root = walkRiff(bytes);
  const spnd = [...root.walk()].find(chunk => chunk.name === 'spnd');
  const doc = /** @type {any} */ (CdrDocument.open(readFileSync(new URL('../../samples/re02_rect.cdr', import.meta.url))));
  const owner = new CdrObject({ id: 10000, kind: 'shape' });
  owner.loda = { containerFill: { status: 'decoded', resourceId: 9, flags: [1, 0, 1], offset: 0 } };
  doc.pages[0].layers[0].objects.push(owner);
  doc._lowered = new Set();
  doc._indirections.set(spnd.offset, { record: { isImmediate: true, offset: 9 } });
  const payloadFor = chunk => chunk.kind === 'leaf' ? bytes.subarray(chunk.dataOffset, chunk.dataOffset + chunk.dataLength) : null;
  doc._salvageLeftovers({ root }, { payloadFor, refFor: () => null });
  doc._resolveContainerFillReferences();
  const source = doc.pages[0].layers.find(layer => layer.name === 'Unplaced objects').objects[0];
  assert.equal(source.unplacedVectorId, 9);
  assert.equal(source.unplacedVectorContainer, 'clpt');
  assert.deepEqual(owner.containerFillLink, { status: 'resolved', resourceId: 9, sourceObjectId: source.id });
});
