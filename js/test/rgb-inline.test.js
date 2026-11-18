import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CdrDocument, decodeLoda, extractFill, extractFountain, extractOutline,
  leafNode, listNode, rewriteLodaJson, serializeRiff, walkRiff,
} from '../src/index.js';

const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
const rgb = (r, g, b) => ({ space: 'rgb', r, g, b });

test('inline colour: RGB fills, outlines and gradient stops are retained', () => {
  const solid = encode({
    fill: { type: '1', primaryColor: 'RGB255,USER,245,232,92,100,guid' },
    outline: { width: '10000', color: 'RGB255,USER,0,0,102,100,guid' },
  });
  assert.deepEqual(extractFill(solid), rgb(245, 232, 92));
  assert.deepEqual(extractOutline(solid).color, rgb(0, 0, 102));
  assert.equal(extractOutline(encode({ outline: { width: '0', color: 'RGB255,USER,0,0,102' } })), null);
  assert.equal(extractFill(encode({ fill: { type: '0', primaryColor: 'RGB255,USER,255,0,0' } })), null);
  const gradient = extractFountain(encode({ fill: {
    type: '2', angle: '45', primaryColor: 'RGB255,USER,255,0,0', secondaryColor: 'CMYK,USER,0,0,0,100',
  } }));
  assert.deepEqual(gradient.from, rgb(255, 0, 0));
  assert.deepEqual(gradient.to, { space: 'cmyk', c: 0, m: 0, y: 0, k: 255 });
});

test('inline RGB: Corel object loda flows through model to SVG', () => {
  const doc = CdrDocument.open(new Uint8Array(readFileSync(new URL('../../samples/re02_rect.cdr', import.meta.url))));
  const original = [...doc.objects()].find((o) => o.loda && o.geometry);
  const modified = rewriteLodaJson(original.loda.raw, (text) => {
    const json = JSON.parse(text);
    json.fill = { type: '1', primaryColor: 'RGB255,USER,245,232,92,100,guid' };
    json.outline = { width: '10000', color: 'RGB255,USER,0,0,102,100,guid' };
    return JSON.stringify(json);
  });
  assert.deepEqual(decodeLoda(modified).fill, rgb(245, 232, 92));
  const bytes = serializeRiff(listNode('RIFF', [listNode('LIST', [
    listNode('LIST', [leafNode('loda', modified)], 'lgob'),
  ], 'obj')], 'CDRT'));
  const node = walkRiff(bytes).children[0];
  const lowered = /** @type {any} */ (doc)._lowerObject(node, {
    payloadFor: (c) => bytes.subarray(c.dataOffset, c.dataOffset + c.dataLength), refFor: () => null,
  }, new Set());
  // Keep the original geometry and transform; the synthetic node tests the
  // actual loda lowering independently of the archive's indirection layout.
  lowered.geometry = original.geometry;
  lowered.transform = original.transform;
  const layer = doc.pages.flatMap((p) => p.layers).find((l) => l.objects.includes(original));
  layer.objects = [lowered];
  assert.deepEqual(lowered.fill, rgb(245, 232, 92));
  assert.deepEqual(lowered.stroke.color, rgb(0, 0, 102));
  const svg = doc.toSVG();
  assert.match(svg, /fill="#f5e85c"/i);
  assert.match(svg, /stroke="#000066"/i);
});
