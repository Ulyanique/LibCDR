import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CdrDocument, leafNode, listNode, serializeRiff, walkRiff } from '../src/index.js';
import { decodeSpline } from '../src/payload/spline.js';

function payload(points, flags = points.map(() => 0)) {
  const bytes = new Uint8Array(6 + 12 * points.length);
  const v = new DataView(bytes.buffer);
  v.setUint16(0, points.length, true);
  v.setUint32(2, 1, true);
  points.forEach(([x, y], i) => {
    v.setInt32(6 + 8 * i, x, true);
    v.setInt32(10 + 8 * i, y, true);
    v.setUint32(6 + 8 * points.length + 4 * i, flags[i], true);
  });
  return bytes;
}
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} != ${b}`);

test('ppdt: lines, quadratic segments and knot boundaries', () => {
  const g = decodeSpline(payload([[0, 0], [3, 0], [6, 3], [9, 0]], [0, 1, 0, 0]));
  assert.equal(g.commands.length, 3);
  assert.deepEqual(g.commands[1], { op: 'line', x: 3, y: 0 });
  const c = g.commands[2];
  assert.equal(c.op, 'cubic');
  near(c.c1x, 5); near(c.c1y, 2); near(c.c2x, 7); near(c.c2y, 2);
  assert.deepEqual([c.x, c.y], [9, 0]);
});

test('ppdt: a clamped cubic B-spline is emitted as exact Bezier spans', () => {
  const g = decodeSpline(payload([[0, 0], [6, 0], [6, 6], [12, 6], [12, 12]]));
  assert.equal(g.commands.length, 3);
  const a = g.commands[1], b = g.commands[2];
  assert.equal(a.op, 'cubic'); assert.equal(b.op, 'cubic');
  near(a.c1x, 6); near(a.c1y, 0); near(a.c2x, 6); near(a.c2y, 3);
  near(a.x, 7.5); near(a.y, 4.5);
  near(b.c1x, 9); near(b.c1y, 6); near(b.c2x, 12); near(b.c2y, 6);
  near(b.x, 12); near(b.y, 12);
});

test('ppdt: rejects short and truncated records', () => {
  assert.equal(decodeSpline(new Uint8Array(5)), null);
  assert.equal(decodeSpline(payload([[1, 2], [3, 4]]).subarray(0, 29)), null);
});

test('ppdt: type 38 object lowers its spline, malformed data stays unknown', () => {
  const doc = CdrDocument.open(new Uint8Array(readFileSync(new URL('../../samples/re02_rect.cdr', import.meta.url))));
  const shape = [...doc.objects()].find(o => o.loda);
  const loda = shape.loda.raw.slice();
  new DataView(loda.buffer, loda.byteOffset, loda.byteLength).setUint32(16, 38, true);
  const lower = (ppdt, type = 38, extra = []) => {
    const objectLoda = loda.slice();
    new DataView(objectLoda.buffer, objectLoda.byteOffset, objectLoda.byteLength).setUint32(16, type, true);
    const bytes = serializeRiff(listNode('RIFF', [listNode('LIST', [
      listNode('LIST', [leafNode('loda', objectLoda)], 'lgob'),
      listNode('LIST', [leafNode('ppdt', ppdt), ...extra], 'npps'),
    ], 'obj')], 'CDRT'));
    const node = walkRiff(bytes).children[0];
    return /** @type {any} */ (doc)._lowerObject(node, {
      payloadFor: (c) => bytes.subarray(c.dataOffset, c.dataOffset + c.dataLength),
      refFor: () => null,
    }, new Set());
  };
  const good = lower(payload([[0, 0], [1000, 2000], [2000, 0]]));
  assert.equal(good.geometry.type, 'path');
  assert.equal(good.geometry.commands[1].op, 'cubic');
  assert.equal(good.unknown.some(c => c.name === 'ppdt'), false);
  const bad = lower(new Uint8Array(5));
  assert.equal(bad.unknown.some(c => c.name === 'ppdt'), true);

  // A valid-looking ppdt also occurs on type 3 in real files. It must not
  // replace that object's own path or be hidden from the unknown inventory.
  const curve = payload([[0, 0], [1000, 2000], [2000, 0]]);
  const ordinaryPath = lower(curve, 3);
  assert.equal(ordinaryPath.loda.typeCode, 3);
  assert.equal(ordinaryPath.unknown.filter(c => c.name === 'ppdt').length, 1);
  const noPpdt = lower(new Uint8Array(5), 3);
  assert.deepEqual(ordinaryPath.geometry, noPpdt.geometry);

  // Ambiguous ownership: preserve both tables rather than choosing one.
  const ambiguous = lower(curve, 38, [leafNode('ppdt', curve)]);
  assert.equal(ambiguous.unknown.filter(c => c.name === 'ppdt').length, 2);
});
