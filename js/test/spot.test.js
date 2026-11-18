import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CdrDocument, parseColorString } from '../src/index.js';
import { describe } from '../../web/convert.js';

// Structure observed in Corel X8 wisuda.cdr; all palette IDs and names here
// are synthetic, no external document is required by the test.
const spot = (tint = 31) => `SPOT,PANTONEC,13,${tint},palette-guid,~,Example Green,2,CMYK255,USER,242,0,148,0,100,zero,~,RGB255,USER,0,179,148,100,zero`;

test('spot: retains the identity and tint next to its process alternate', () => {
  assert.deepEqual(parseColorString(spot()), {
    space: 'cmyk', c: 242, m: 0, y: 148, k: 0,
    spot: { palette: 'PANTONEC', index: 13, tint: 31, paletteId: 'palette-guid', name: 'Example Green' },
  });
  assert.equal(parseColorString('SPOT,broken,CMYK255,USER,0,255,0,0'), null);
  assert.equal(parseColorString(spot(101)), null);
  const rgb = parseColorString('SPOT,USER,1,100,palette,~,Example,1,RGB255,USER,1,2,3,100,zero');
  assert.equal(rgb.space, 'rgb');
  assert.equal(rgb.spot.name, 'Example');
  const rgbFirst = parseColorString('SPOT,USER,1,100,palette,~,Example,2,RGB255,USER,1,2,3,100,zero,~,CMYK255,USER,4,5,6,7,100,zero');
  assert.equal(rgbFirst.space, 'rgb', 'the first supported alternate wins');
  assert.equal(parseColorString('SPOT,USER,1,50,palette,~,Example,1,UNKNOWN,USER,0,~,CMYK255,USER,4,5,6,7'), null);
});

test('spot: diagnostics and viewer summary distinguish approximate and missing alternates', () => {
  const doc = CdrDocument.open(new Uint8Array(readFileSync(new URL('../../samples/re02_rect.cdr', import.meta.url))));
  const object = [...doc.objects()].find((o) => o.loda);
  object.loda.inlineJson = { fill: { type: '1', primaryColor: spot() }, outline: { width: '0' } };
  object.fill = parseColorString(spot());
  assert.deepEqual(doc.diagnostics().spotColors, { objects: 1, tinted: 1, missingAlternate: 0 });
  assert.deepEqual(describe(doc).diagnostics.spotColors, { objects: 1, tinted: 1, missingAlternate: 0 });
  object.loda.inlineJson.fill.primaryColor = 'SPOT,USER,1,50,palette,~,Example,1,UNKNOWN,USER,0';
  assert.deepEqual(doc.diagnostics().spotColors, { objects: 1, tinted: 1, missingAlternate: 1 });
  object.loda.inlineJson.fill.type = '0';
  assert.deepEqual(doc.diagnostics().spotColors, { objects: 0, tinted: 0, missingAlternate: 0 });
});
