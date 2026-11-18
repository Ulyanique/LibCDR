import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CdrDocument } from '../src/index.js';
import { describe } from '../../web/convert.js';

const open = (file) => CdrDocument.open(new Uint8Array(readFileSync(new URL(`../../samples/${file}`, import.meta.url))));

function setInlineEffect(doc, object, transparency) {
  const loda = { ...object.loda, inlineJson: { ...object.loda.inlineJson, transparency } };
  /** @type {any} */ (doc)._applyLoda(object, loda);
  return loda;
}

test('transparency: retain unsupported gradient in the model, diagnostics and JSON', () => {
  const doc = open('re02_rect.cdr');
  const object = [...doc.objects()].find((o) => o.loda && o.geometry);
  const raw = { fill: { type: '2', angle: '37.5', xScale: '1.7' }, startTransparency: '0', endTransparency: '1' };
  setInlineEffect(doc, object, raw);
  assert.deepEqual(object.transparency, { kind: 'gradient', fillType: 2, source: 'inline-json', rendered: false, raw });
  assert.deepEqual(doc.diagnostics().transparencyEffects, { gradient: 1, other: 0 });
  assert.deepEqual(describe(doc).diagnostics.transparencyEffects, { gradient: 1, other: 0 });
  assert.deepEqual(object.toJSON().transparency.raw, raw);
  assert.equal(object.toJSON().opacity, null);
  assert.equal(object.transparency.rendered, false);
});

test('transparency: default and uniform descriptors are not misreported as gradient masks', () => {
  const doc = open('re02_rect.cdr');
  const object = [...doc.objects()].find((o) => o.loda && o.geometry);
  setInlineEffect(doc, object, {});
  assert.deepEqual(doc.diagnostics().transparencyEffects, { gradient: 0, other: 0 });
  setInlineEffect(doc, object, { fill: { type: '1' }, uniformTransparency: '0.8' });
  assert.deepEqual(doc.diagnostics().transparencyEffects, { gradient: 0, other: 0 });
  setInlineEffect(doc, object, { fill: { type: '7' } });
  assert.deepEqual(doc.diagnostics().transparencyEffects, { gradient: 0, other: 1 });
});

test('transparency: existing uniform alpha survives JSON and is used for text and fallback boxes', () => {
  const doc = open('re19_text_hello_only.cdr');
  const text = [...doc.objects()].find((o) => o.text);
  text.opacity = 0.5;
  assert.equal(text.toJSON().opacity, 0.5);
  assert.match(doc.toSVG(), /<text[^>]*fill-opacity="0\.5"/);
  const shape = open('re02_rect.cdr');
  const object = [...shape.objects()].find((o) => o.geometry);
  object.geometry = null;
  object.opacity = 0.2;
  assert.match(shape.toSVG(), /<rect[^>]*fill-opacity="0\.2"/);
});
