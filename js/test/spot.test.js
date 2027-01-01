import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CdrDocument, parseColorString } from '../src/index.js';
import { describe } from '../../web/convert.js';
import { approximateSpotCmyk, cmykToCss } from '../src/payload/common.js';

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

test('spot: SVG approximates CMYK tint without changing source colours or applying it twice', () => {
  const doc = CdrDocument.open(new Uint8Array(readFileSync(new URL('../../samples/re02_rect.cdr', import.meta.url))));
  const object = [...doc.objects()].find(o => o.geometry);
  const original = doc.write();
  const calls = [];
  const transform = color => { calls.push({ ...color }); return { r: color.c, g: color.m, b: color.y }; };
  object.fill = parseColorString(spot(50));
  const saved = JSON.stringify(object.fill);
  assert.match(doc.toSVG({ cmykTransform: transform }), /fill="#79004a"/);
  assert.equal(calls.at(-1).c, 121);
  assert.equal(calls.at(-1).y, 74);
  assert.equal(JSON.stringify(object.fill), saved);
  assert.deepEqual(doc.write(), original);
  object.fill = parseColorString(spot(0));
  assert.match(doc.toSVG({ cmykTransform: transform }), /fill="#000000"/);
  object.fill = parseColorString(spot(100));
  assert.match(doc.toSVG({ cmykTransform: transform }), /fill="#f20094"/);
  object.fill = parseColorString('SPOT,USER,1,50,palette,~,Example,1,RGB255,USER,10,20,30,100,zero');
  assert.match(doc.toSVG({ cmykTransform: transform }), /fill="#0a141e"/, 'RGB alternate tint is not guessed');
});

test('spot: fountain endpoints are tinted before interpolation, including outlines', () => {
  const doc = CdrDocument.open(new Uint8Array(readFileSync(new URL('../../samples/re02_rect.cdr', import.meta.url))));
  const object = [...doc.objects()].find(o => o.geometry);
  const from = parseColorString(spot(50));
  const to = { space: 'cmyk', c: 0, m: 0, y: 0, k: 0 };
  object.fillGradient = { angle: 0, from, to };
  object.stroke = { color: from, widthPt: 1, widthMm: 1 };
  const svg = doc.toSVG({ cmykTransform: color => ({ r: color.c, g: color.m, b: color.y }) });
  assert.match(svg, /<stop offset="0" stop-color="#79004a"\/>/);
  assert.match(svg, /<stop offset="1" stop-color="#000000"\/>/);
  assert.match(svg, /stroke="#79004a"/);
  assert.equal(from.space, 'cmyk');
  if (from.space === 'cmyk') assert.equal(from.c, 242, 'the source alternate is not modified');
});

test('spot: monochrome pattern tiles receive the CMYK approximation', () => {
  const doc = CdrDocument.open(new Uint8Array(readFileSync(new URL('../../samples/re02_rect.cdr', import.meta.url))));
  const object = [...doc.objects()].find(o => o.geometry);
  object.fillPattern = { kind: 'two-color', widthMm: 1, heightMm: 1, rowOffsetPct: 0,
    color1: parseColorString(spot(50)), color2: parseColorString(spot(0)),
    tile: { width: 1, height: 1, bits: Uint8Array.of(0) }, bitmap: null };
  const calls = [];
  const svg = doc.toSVG({ cmykTransform: color => { calls.push(color); return { r: 0, g: 0, b: 0 }; } });
  assert.match(svg, /<pattern /);
  assert.ok(calls.some(color => color.c === 121 && color.y === 74));
  assert.ok(calls.some(color => color.c === 0 && color.y === 0));
});


test('spot: preview scaling has safe endpoints and rejects invalid tints', () => {
  const color = /** @type {import('../src/payload/common.js').CmykColor} */ (parseColorString(spot(0)));
  assert.equal(cmykToCss(approximateSpotCmyk(color)), '#ffffff');
  color.spot.tint = 100;
  assert.equal(approximateSpotCmyk(color), color);
  color.spot.tint = 101;
  assert.equal(approximateSpotCmyk(color), color);
  color.spot.tint = NaN;
  assert.equal(approximateSpotCmyk(color), color);
});
