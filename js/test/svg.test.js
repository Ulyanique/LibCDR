/**
 * SVG export tests.
 *
 * The exporter is a *preview* renderer, but the geometry it emits must be
 * pixel-faithful: Corel's own `previews/page1.png` thumbnails are the ground
 * truth, and the coordinate conventions pinned here (page-centre origin, Y-up →
 * Y-down flip, local coordinates + `matrix()`) were verified by rendering the
 * corpus and comparing against those thumbnails.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CdrDocument, cmykToCss, decodeLoda, documentToSvg, extractOutline, fontStack, rewriteLodaJson } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.resolve(here, '../../samples');
const open = (name) => CdrDocument.open(new Uint8Array(readFileSync(path.join(samples, `${name}.cdr`))));

/** Crude well-formedness check: every opened tag is closed. */
function assertBalanced(svg) {
  const stack = [];
  for (const match of svg.matchAll(/<(\/?)([a-zA-Z:]+)([^>]*?)(\/?)>/g)) {
    const [, closing, name, , selfClosing] = match;
    if (closing) {
      const expected = stack.pop();
      assert.equal(name, expected, `unbalanced </${name}> (expected </${expected}>)`);
    } else if (!selfClosing) {
      stack.push(name);
    }
  }
  assert.deepEqual(stack, [], `unclosed tags: ${stack.join(', ')}`);
}

test('svg: document envelope and coordinate flip', () => {
  const svg = open('re02_rect').toSVG();
  assert.match(svg, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  assert.match(svg, /<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="210mm" height="297mm" viewBox="0 0 210 297">/);
  // Corel puts the page origin at the centre; SVG is Y-down.
  assert.match(svg, /translate\(105 148\.5\) scale\(1 -1\)/);
  assert.match(svg, /<g id="page-1" data-page="1">/);
  assert.match(svg, /<g class="layer" data-layer="/);
  assertBalanced(svg);
});

test('svg: text and shape outlines preserve behind-fill paint order', () => {
  const raw = new TextEncoder().encode(JSON.stringify({ fill: {}, outline: {
    width: '10000', color: 'RGB255,USER,255,255,255,100,guid',
    behindFill: '1', endCaps: '1', joinType: '1', miterLimit: '5',
  } }));
  const decoded = extractOutline(raw);
  assert.equal(decoded.behindFill, true);
  assert.equal(extractOutline(new TextEncoder().encode('{"fill":{},"outline":{"width":"10000","behindFill":"0"}}')).behindFill, false);
  assert.equal(extractOutline(new TextEncoder().encode('{"fill":{},"outline":{"width":"10000"}}')).behindFill, null);

  const doc = open('re19_text_hello_only');
  const object = [...doc.objects()].find((o) => o.text);
  const modified = rewriteLodaJson(object.loda.raw, (text) => {
    const json = JSON.parse(text);
    json.outline = { width: '10000', color: 'RGB255,USER,255,255,255,100,guid', behindFill: '1', joinType: '1' };
    return JSON.stringify(json);
  });
  /** @type {any} */ (doc)._applyLoda(object, decodeLoda(modified));
  assert.equal(object.stroke.behindFill, true);
  assert.equal(object.toJSON().stroke.behindFill, true);
  const text = doc.toSVG().match(/<text\b[^>]*>/)[0];
  assert.match(text, /stroke="#ffffff"/i);
  assert.match(text, /stroke-width="1"/);
  assert.match(text, /paint-order="stroke fill"/);
  assert.match(text, /stroke-linejoin="round"/);
  object.stroke.behindFill = false;
  assert.doesNotMatch(doc.toSVG().match(/<text\b[^>]*>/)[0], /paint-order/);
  object.stroke = null;
  assert.doesNotMatch(doc.toSVG().match(/<text\b[^>]*>/)[0], /stroke=/);

  const shape = open('re02_rect');
  const rect = [...shape.objects()].find((o) => o.geometry);
  rect.stroke = { color: { space: 'rgb', r: 1, g: 2, b: 3 }, widthPt: 1, widthMm: 1, behindFill: true };
  assert.match(shape.toSVG(), /<path\b[^>]*paint-order="stroke fill"/);
});

test('svg: path geometry keeps absolute millimetres and the trfd matrix', () => {
  const svg = open('re02_rect').toSVG();
  // 5-point closed path: move + 3 lines + close marker.
  const path = /<path[^>]*d="([^"]+)"/.exec(svg);
  assert.ok(path, 'path element present');
  const d = path[1];
  assert.match(d, /^M/);
  const numbers = d.match(/-?\d+(?:\.\d+)?/g).map(Number);
  // The rectangle is 50 × 30 mm, so its coordinates stay in that range.
  assert.ok(numbers.every((n) => Math.abs(n) < 200));
  assert.match(svg, /matrix\(/);
});

test('svg: fills, strokes and "no fill" rendering', () => {
  // Colours are the ones Corel's own preview prints for a solid ink patch (see
  // INK_TARGETS): cyan 100 % is #00a0e3, magenta 100 % is #ec268f, not the
  // textbook #00ffff / #ff00ff.
  const cyan = open('re03_rect_fill_c100').toSVG();
  assert.match(cyan, /fill="#00a0e3"/i);

  const magenta = open('re04_rect_fill_m100').toSVG();
  assert.match(magenta, /fill="#ec268f"/i);

  // No fill → the preview draws only the outline in the default stroke colour.
  const empty = open('re02_rect').toSVG();
  assert.match(empty, /fill="none"/);

  // Stroke widths are emitted in millimetres: re21's 10 000 page units = 1 mm
  // (10000 / 254000 in = 0.03937 in ≈ 2.83 pt).
  // The outline is CMYK magenta + yellow, so the preview prints the measured
  // two-ink red of the conversion table, not the textbook #ff0000.
  const redDoc = open('re21_outline_red');
  const red = redDoc.toSVG();
  const redStroke = [...redDoc.objects()].find((object) => object.stroke)?.stroke?.color;
  assert.ok(redStroke);
  assert.match(red, new RegExp(`stroke="${cmykToCss(redStroke)}"`));
  assert.match(red, /stroke-width="1"/);
});

test('svg: primitive geometry is emitted as rect / ellipse with local sizes', () => {
  const rounded = open('re18_rect_rounded').toSVG();
  assert.match(rounded, /<rect[^>]+rx="[1-9]/);

  const ellipse = open('re05_ellipse').toSVG();
  const ellipseTag = /<ellipse[^>]*rx="([\d.]+)"[^>]*ry="([\d.]+)"[^>]*transform="matrix\(([\d.-]+)/.exec(ellipse);
  assert.ok(ellipseTag, 'ellipse element present');
  // Local radii are scaled by `trfd`: 24.212 mm × 0.826 = 20 mm = the radius of
  // the 40 mm circle in the drawing.
  const [, rx, ry, scale] = ellipseTag;
  assert.ok(Math.abs(Number(rx) * Number(scale) - 20) < 0.01, `rx=${rx} × ${scale}`);
  assert.ok(Math.abs(Number(ry) * Number(scale) - 20) < 0.01, `ry=${ry} × ${scale}`);
  assert.ok(Math.abs(Number(rx) - Number(ry)) < 1e-6, 'circle, not ellipse');
});

test('svg: rotation is transcribed into the matrix attribute', () => {
  const svg = open('re12_rect_rotated45').toSVG();
  const matrix = /matrix\(([^)]+)\)/.exec(svg);
  assert.ok(matrix);
  const [a, b, c, d] = matrix[1].split(/[\s,]+/).map(Number);
  // A 45° rotation has |a| ≈ |b| (cos45).
  assert.ok(Math.abs(Math.abs(a) - Math.abs(b)) < 0.02, `a=${a} b=${b}`);
  assert.ok(Math.abs(Math.hypot(a, b) - 0.567) < 0.01, 'scale preserved from trfd');
  assert.ok(c !== undefined && d !== undefined);
});

test('svg: text is counter-flipped and carries font-size in points', () => {
  const svg = open('re19_text_hello_only').toSVG();
  const text = /<text[^>]*>([\s\S]*?)<\/text>/.exec(svg);
  assert.ok(text, 'text element present');
  // Font size is exported in millimetres: 12 pt = 4.2333 mm.
  const size = /font-size="([\d.]+)"/.exec(svg);
  assert.ok(Math.abs(Number(size[1]) - 12 * 0.352778) < 0.001, `font-size=${size[1]}`);
  assert.match(svg, /transform="scale\(1 -1\)"/);
  assert.match(text[1], /Hello/);
});

test('svg: size runs preserve escaped text and CRLF split across runs; edits suppress stale runs', () => {
  const doc = open('re19_text_hello_only');
  const object = [...doc.objects()].find(o => o.text);
  const text = object.text;
  text.content = 'A&\r\nB<>\n\nC';
  object._textSizeRuns = { text, baseSize: text.fontSizePt, runs: [
    { text: 'A&\r', fontSizePt: 12 }, { text: '\nB<>\n\nC', fontSizePt: 24 },
  ] };
  const svg = doc.toSVG();
  assert.match(svg, /<tspan font-size="4\.2333">A&amp;<\/tspan>/);
  assert.match(svg, /<tspan x="0" dy="1\.2em"><tspan font-size="8\.4667">B&lt;&gt;<\/tspan><\/tspan><tspan x="0" dy="1\.2em"><\/tspan><tspan x="0" dy="1\.2em"><tspan font-size="8\.4667">C<\/tspan><\/tspan>/);
  assertBalanced(svg);
  text.content = 'changed';
  assert.doesNotMatch(doc.toSVG(), /<tspan font-size="4\.2333">A&amp;/);
  text.content = 'A&\r\nB<>\n\nC';
  text.fontSizePt = 33;
  assert.doesNotMatch(doc.toSVG(), /<tspan font-size="4\.2333">A&amp;/);
});

test('svg: same-size face runs override the parent, and changed faces invalidate them', () => {
  const doc = open('re19_text_hello_only');
  const object = [...doc.objects()].find(o => o.text);
  const text = object.text;
  text.content = 'A&B'; text.bold = true; text.italic = true;
  object._textStyleRuns = { text, baseSize: text.fontSizePt, baseBold: true, baseItalic: true, runs: [
    { text: 'A&', fontSizePt: 12, bold: false, italic: false },
    { text: 'B', fontSizePt: 12, bold: true, italic: false },
  ] };
  const svg = doc.toSVG();
  assert.match(svg, /font-weight="normal" font-style="normal">A&amp;/);
  assert.match(svg, /font-weight="bold" font-style="normal">B/);
  assertBalanced(svg);
  text.bold = false;
  assert.doesNotMatch(doc.toSVG(), /font-weight="normal" font-style="normal">A&amp;/);
  text.bold = true; text.italic = false;
  assert.doesNotMatch(doc.toSVG(), /font-weight="normal" font-style="normal">A&amp;/);
});

test('svg: merge independent font-family and face runs, embed run fonts and suppress stale families', () => {
  const doc = open('re19_text_hello_only');
  const object = [...doc.objects()].find(o => o.text);
  const text = object.text;
  text.content = 'AB&C';
  object._textStyleRuns = { text, baseSize: text.fontSizePt, baseBold: text.bold, baseItalic: text.italic, runs: [
    { text: 'AB', fontSizePt: 12, bold: false, italic: false },
    { text: '&C', fontSizePt: 24, bold: true, italic: true },
  ] };
  object._textFamilyRuns = { text, baseFamily: text.fontFamily, runs: [
    { text: 'A', fontFamily: 'First Font' }, { text: 'B&C', fontFamily: 'Second Font' },
  ] };
  const fontData = new Map([['First Font', Uint8Array.of(0, 1, 0, 0)], ['Second Font', Uint8Array.of(0, 1, 0, 1)]]);
  const svg = doc.toSVG({ fontData });
  assert.match(svg, /@font-face \{ font-family: &apos;First Font&apos;/);
  assert.match(svg, /@font-face \{ font-family: &apos;Second Font&apos;/);
  assert.match(svg, /font-size="4\.2333" font-weight="normal" font-style="normal" font-family="&apos;First Font&apos;, sans-serif">A/);
  assert.match(svg, /font-size="4\.2333" font-weight="normal" font-style="normal" font-family="&apos;Second Font&apos;, sans-serif">B/);
  assert.match(svg, /font-size="8\.4667" font-weight="bold" font-style="italic" font-family="&apos;Second Font&apos;, sans-serif">&amp;C/);
  assertBalanced(svg);
  text.fontFamily = 'Changed';
  const changed = doc.toSVG({ fontData });
  assert.doesNotMatch(changed, /font-family="&apos;First Font&apos;, sans-serif">A/);
  assert.doesNotMatch(changed, /@font-face \{ font-family: &apos;Second Font&apos;/);
  assert.match(changed, /font-size="8\.4667" font-weight="bold" font-style="italic">&amp;C/, 'other run properties survive a family edit');
  text.fontFamily = object._textFamilyRuns.baseFamily;
  text.content = 'modified';
  assert.doesNotMatch(doc.toSVG({ fontData }), /@font-face \{ font-family: &apos;Second Font&apos;/);
});

test('svg: font-only runs and embedded master-page fonts survive without size runs', () => {
  const doc = open('re19_text_hello_only');
  const layer = doc.pages.flatMap(p => p.layers).find(l => l.objects.some(o => o.text));
  const index = layer.objects.findIndex(o => o.text);
  const [object] = layer.objects.splice(index, 1);
  const text = object.text;
  text.content = 'AB';
  object._textSizeRuns = null; object._textStyleRuns = null;
  object._textFamilyRuns = { text, baseFamily: text.fontFamily, runs: [
    { text: 'A', fontFamily: 'Master One' }, { text: 'B', fontFamily: 'Master Two' },
  ] };
  assert.ok(doc.masterPage?.layers.length);
  doc.masterPage.layers[0].objects.push(object);
  const fontData = new Map([['Master One', Uint8Array.of(0, 1, 0, 0)], ['Master Two', Uint8Array.of(0, 1, 0, 1)]]);
  assert.doesNotMatch(doc.toSVG({ fontData }), /Master One/);
  const svg = doc.toSVG({ fontData, includeMasterPage: true });
  assert.match(svg, /@font-face \{ font-family: &apos;Master One&apos;/);
  assert.match(svg, /<tspan font-family="&apos;Master One&apos;, sans-serif">A<\/tspan>/);
  assert.match(svg, /<tspan font-family="&apos;Master Two&apos;, sans-serif">B<\/tspan>/);
  assertBalanced(svg);
});

test('svg: RGB color runs merge with other boundaries and edits invalidate only colors', () => {
  const doc = open('re19_text_hello_only');
  const object = [...doc.objects()].find(o => o.text);
  const text = object.text;
  text.content = 'AB&C';
  object.fill = { space: 'rgb', r: 0, g: 0, b: 102 };
  object._textStyleRuns = { text, baseSize: text.fontSizePt, baseBold: text.bold, baseItalic: text.italic, runs: [
    { text: 'AB', fontSizePt: 12, bold: false, italic: false },
    { text: '&C', fontSizePt: 24, bold: true, italic: true },
  ] };
  object._textColorRuns = { text, fillSnapshot: JSON.stringify(object.fill), runs: [
    { text: 'A', color: { space: 'rgb', r: 0, g: 0, b: 102 } },
    { text: 'B&C', color: { space: 'rgb', r: 255, g: 0, b: 0 } },
  ] };
  const svg = doc.toSVG();
  assert.match(svg, /font-size="4\.2333" font-weight="normal" font-style="normal" fill="#000066">A/);
  assert.match(svg, /font-size="4\.2333" font-weight="normal" font-style="normal" fill="#ff0000">B/);
  assert.match(svg, /font-size="8\.4667" font-weight="bold" font-style="italic" fill="#ff0000">&amp;C/);
  assertBalanced(svg);
  object._textFamilyRuns = { text, baseFamily: text.fontFamily, runs: [
    { text: 'AB&', fontFamily: 'First Font' }, { text: 'C', fontFamily: 'Second Font' },
  ] };
  const combined = doc.toSVG();
  assert.match(combined, /font-family="&apos;First Font&apos;, sans-serif" fill="#ff0000">&amp;/);
  assert.match(combined, /font-family="&apos;Second Font&apos;, sans-serif" fill="#ff0000">C/);
  object._textFamilyRuns = null;
  object.fill.r = 5;
  const changed = doc.toSVG();
  assert.doesNotMatch(changed, /fill="#ff0000">B/);
  assert.match(changed, /font-size="8\.4667" font-weight="bold" font-style="italic">&amp;C/, 'independent face runs remain usable');
  object.fill.r = 0;
  text.content = 'changed';
  assert.doesNotMatch(doc.toSVG(), /fill="#ff0000">B/);
  text.content = 'AB&C';
  object.fill = { space: 'rgb', r: 1, g: 2, b: 3 };
  assert.doesNotMatch(doc.toSVG(), /fill="#ff0000">B/);
  /** @type {any} */ (object.fill).self = object.fill;
  assert.doesNotThrow(() => doc.toSVG(), 'a cyclic user-edited fill only disables the run snapshot');
});

test('svg: spot text uses the configured CMYK transform and is reported separately', () => {
  const doc = open('re19_text_hello_only');
  const layer = doc.pages.flatMap(p => p.layers).find(l => l.objects.some(o => o.text));
  const object = layer.objects.find(o => o.text);
  const text = object.text;
  text.content = 'AB';
  const spot = { space: /** @type {const} */ ('cmyk'), c: 0, m: 97, y: 242, k: 0,
    spot: { palette: 'PANTONEC', index: 74, tint: 100, paletteId: 'palette', name: 'PANTONE 137 C' } };
  object._textColorRuns = { text, fillSnapshot: JSON.stringify(object.fill), runs: [
    { text: 'A', color: { space: 'rgb', r: 0, g: 0, b: 0 } }, { text: 'B', color: spot },
  ] };
  let calls = 0;
  const svg = doc.toSVG({ cmykTransform: color => { if (color.spot?.name === 'PANTONE 137 C') calls++; return { r: 17, g: 34, b: 51 }; } });
  assert.ok(calls > 0);
  assert.match(svg, /<tspan fill="#112233">B<\/tspan>/);
  assert.deepEqual(doc.diagnostics().textSpotColors, { objects: 1, segments: 1 });
  assert.deepEqual(doc.diagnostics().master.textSpotColors, { objects: 0, segments: 0 });
  layer.objects.splice(layer.objects.indexOf(object), 1);
  doc.masterPage.layers[0].objects.push(object);
  assert.deepEqual(doc.diagnostics().textSpotColors, { objects: 0, segments: 0 });
  assert.deepEqual(doc.diagnostics().master.textSpotColors, { objects: 1, segments: 1 });
});

test('svg: stroke runs merge with color and line breaks, and reject stale or malformed edits', () => {
  const doc = open('re19_text_hello_only');
  const object = doc.pages.flatMap(p => p.layers).flatMap(l => l.objects).find(o => o.text);
  const text = object.text;
  text.content = 'A\rB';
  object.stroke = { color: { space: 'rgb', r: 1, g: 2, b: 3 }, widthMm: 2, widthPt: 5 };
  const stroke = { widthMm: 0.8467, color: { space: /** @type {const} */ ('rgb'), r: 255, g: 255, b: 255 }, caps: 1, join: 1, miterLimit: 45, behindFill: true };
  const none = { widthMm: 0, color: null, caps: 0, join: 0, miterLimit: 4, behindFill: false };
  object._textStrokeRuns = { text, strokeSnapshot: JSON.stringify(object.stroke), runs: [{ text: 'A\r', stroke }, { text: 'B', stroke: none }] };
  object._textColorRuns = { text, fillSnapshot: JSON.stringify(object.fill), runs: [
    { text: 'A', color: { space: 'rgb', r: 255, g: 0, b: 0 } }, { text: '\rB', color: { space: 'rgb', r: 0, g: 0, b: 255 } },
  ] };
  const svg = doc.toSVG();
  assert.match(svg, /fill="#ff0000" stroke="#ffffff" stroke-width="0\.8467"[^>]*>A<\/tspan>/);
  assert.match(svg, /<tspan x="0" dy="1\.2em"><tspan fill="#0000ff" stroke="none">B<\/tspan>/);
  stroke.caps = /** @type {any} */ ('1" onclick="alert(1)');
  assert.doesNotMatch(doc.toSVG(), /onclick/);
  assert.doesNotMatch(doc.toSVG(), /stroke="#ffffff"/);
  assert.match(doc.toSVG(), /fill="#ff0000"/);
  /** @type {any} */ (object.stroke).self = object.stroke;
  assert.doesNotThrow(() => doc.toSVG());
});

test('svg: underline spans merge with colour and lines without leaking to adjacent text', () => {
  const doc = open('re19_text_hello_only');
  const object = doc.pages.flatMap(p => p.layers).flatMap(l => l.objects).find(o => o.text);
  const text = object.text;
  text.content = 'A\rB&C';
  object._textUnderlineRuns = { text, runs: [{ text: 'A\rB', underline: true }, { text: '&C', underline: false }] };
  object._textColorRuns = { text, fillSnapshot: JSON.stringify(object.fill), runs: [
    { text: 'A\r', color: { space: 'rgb', r: 255, g: 0, b: 0 } }, { text: 'B&C', color: { space: 'rgb', r: 0, g: 0, b: 255 } },
  ] };
  const svg = doc.toSVG();
  assert.match(svg, /fill="#ff0000" text-decoration="underline">A<\/tspan>/);
  assert.match(svg, /<tspan x="0" dy="1\.2em"><tspan fill="#0000ff" text-decoration="underline">B<\/tspan><tspan fill="#0000ff">&amp;C<\/tspan>/);
  object._textUnderlineRuns.runs[0].underline = /** @type {any} */ ('1" onclick="alert(1)');
  assert.doesNotMatch(doc.toSVG(), /onclick|text-decoration="underline"/);
  assert.match(doc.toSVG(), /fill="#ff0000"/);
  text.content = 'edited';
  assert.doesNotMatch(doc.toSVG(), /text-decoration="underline"/);
});

test('svg: absolute text leading works with and without runs and invalidates on edits', () => {
  const doc = open('re19_text_hello_only');
  const object = doc.pages.flatMap(p => p.layers).flatMap(l => l.objects).find(o => o.text);
  const text = object.text;
  text.content = 'one\rtwo\rthree';
  object._textArtisticLineSpacing = { text, content: text.content, spacingMm: 6.0068 };
  let svg = doc.toSVG();
  assert.match(svg, /one<tspan x="0" dy="6\.0068">two<\/tspan><tspan x="0" dy="6\.0068">three<\/tspan>/);
  object._textUnderlineRuns = { text, runs: [{ text: 'one\rtwo', underline: true }, { text: '\rthree', underline: false }] };
  svg = doc.toSVG();
  assert.match(svg, /<tspan x="0" dy="6\.0068"><tspan text-decoration="underline">two<\/tspan><\/tspan>/);
  assert.match(svg, /<tspan x="0" dy="6\.0068"><tspan>three<\/tspan>/);
  object._textArtisticLineSpacing.spacingMm = /** @type {any} */ ('1" onclick="alert(1)');
  assert.doesNotMatch(doc.toSVG(), /onclick|dy="6\.0068"/);
  assert.match(doc.toSVG(), /dy="1\.2em"/);
  object._textArtisticLineSpacing.spacingMm = 6.0068;
  text.content = 'edited\rtext';
  assert.doesNotMatch(doc.toSVG(), /dy="6\.0068"/);
});

test('svg: artistic anchor applies to each line and invalidates on text edits', () => {
  const doc = open('re19_text_hello_only');
  const object = doc.pages.flatMap(p => p.layers).flatMap(l => l.objects).find(o => o.text);
  const text = object.text;
  text.content = 'one\rtwo';
  object._textArtisticAlignment = { text, content: text.content, alignment: 'right' };
  const svg = doc.toSVG();
  assert.match(svg, /text-anchor="end"[^>]*>one<tspan x="0" dy="1\.2em">two<\/tspan>/);
  object._textArtisticAlignment.alignment = 'center';
  assert.match(doc.toSVG(), /text-anchor="middle"[^>]*>one/);
  object._textArtisticAlignment.alignment = /** @type {any} */ ('right" onclick="alert(1)');
  assert.doesNotMatch(doc.toSVG(), /onclick|text-anchor="(?:middle|end)"/);
  object._textArtisticAlignment.alignment = 'center';
  text.content = 'edited';
  assert.doesNotMatch(doc.toSVG(), /text-anchor="middle"[^>]*>edited/);
  object.text = { ...text, content: 'one\rtwo' };
  assert.doesNotMatch(doc.toSVG(), /text-anchor="middle"[^>]*>one/);
});

test('svg: CSS font family quoting escapes quotes, backslashes and control characters', () => {
  assert.equal(fontStack("A'B\\C\nD"), "'A\\'B\\\\C\\a D', sans-serif");
});

test('svg: text carries a metric-compatible font stack and real line breaks', () => {
  // The corpus names Arial only; a machine without it must land on a face that
  // keeps the line lengths rather than on the browser's serif default.
  assert.equal(
    fontStack('Arial'),
    "'Arial', 'Helvetica Neue', 'Helvetica', 'Liberation Sans', 'DejaVu Sans', sans-serif",
  );
  assert.match(fontStack('Times New Roman'), /^'Times New Roman', 'Times', .*serif$/);
  assert.match(fontStack('Courier New'), /monospace$/);
  assert.match(fontStack('Verdana'), /'DejaVu Sans'/);
  // Unknown faces keep their name and get a guess at the generic family.
  assert.equal(fontStack('Some Script'), "'Some Script', sans-serif");
  assert.match(fontStack('Book Antiqua'), /serif$/);
  assert.match(fontStack('Book Antiqua'), /^'Book Antiqua', 'Palatino Linotype'/);
  assert.equal(fontStack(null), fontStack('Arial'));
  // A generic needs no quotes.
  assert.match(fontStack('sans-serif'), /^sans-serif/);

  const svg = open('re19_text_hello_only').toSVG();
  assert.match(svg, /font-family="(&apos;|&#39;|')Arial/);
  assert.match(svg, /&apos;DejaVu Sans&apos;|'DejaVu Sans'/);
  assertBalanced(svg);
});

test('svg: multi-page export and page selection', () => {
  const doc = open('re25_page2');
  const all = doc.toSVG();
  assert.equal((all.match(/<g id="page-/g) ?? []).length, 2);
  assert.equal((all.match(/<rect /g) ?? []).length, 1);

  const firstOnly = doc.toSVG({ pageIndex: 1 });
  assert.doesNotMatch(firstOnly, /<rect /);
  const secondOnly = doc.toSVG({ pageIndex: 2 });
  assert.match(secondOnly, /<rect /);
  assert.throws(() => doc.toSVG({ pageIndex: 5 }), /page 5 not found/);
});

test('svg: a selected page uses its own model size, not the document default', () => {
  const doc = open('re25_page2');
  doc.pages[1].size = { width: 150, height: 300 };
  const svg = doc.toSVG({ pageIndex: 2, background: '#ffffff' });
  assert.match(svg, /width="150mm" height="300mm" viewBox="0 0 150 300"/);
  assert.match(svg, /<rect x="0" y="0" width="150" height="300" fill="#ffffff"\/>/);
  assert.match(svg, /translate\(75 150\) scale\(1 -1\)/);
  assert.match(doc.toSVG({ pageIndex: 1 }), /width="210mm" height="297mm"/);
  assert.match(doc.toSVG(), /width="210mm" height="297mm"/, 'a composite retains the shared frame');
  assert.match(doc.toSVG({ pageIndex: 2, origin: 'bottom-left' }), /translate\(0 300\) scale\(1 -1\)/);
});

test('svg: content frame widens the viewBox past the sheet', () => {
  const doc = open('re03_rect_fill_c100');
  // Everything sits on the sheet here, so both frames agree.
  assert.equal(doc.pageFrame(1), 'page');
  const box = doc.contentBox(1);
  assert.ok(box && box.width >= 50 && box.height >= 30, JSON.stringify(box));
  const framed = doc.toSVG({ frame: 'content' });
  assert.match(framed, /viewBox="0 0 210 297"/);
  assert.equal(doc.diagnostics().outsidePage, 0);
});

test('svg: options (origin, background, title, default stroke)', () => {
  const doc = open('re02_rect');
  const bottomLeft = doc.toSVG({ origin: 'bottom-left' });
  assert.match(bottomLeft, /translate\(0 297\) scale\(1 -1\)/);

  // The page background / title are emitted verbatim (escaped).
  const styled = doc.toSVG({ background: '#ffffff', title: 'A & B' });
  assert.match(styled, /<rect x="0" y="0" width="210" height="297" fill="#ffffff"\/>/);
  assert.match(styled, /<title>A &amp; B<\/title>/);
  assertBalanced(styled);

  // An object with neither fill nor stroke falls back to `defaultStroke`.
  // `test.cdr` has such an object (the orange polygon) — the bitmap is turned
  // off so the fallback path, not the raster, is what gets rendered.
  const testDoc = CdrDocument.open(
    new Uint8Array(readFileSync(path.join(samples, 'test.cdr'))),
  );
  const fallback = testDoc.toSVG({
    defaultStroke: '#123456',
    defaultStrokeWidth: 0.3,
    bitmaps: false,
  });
  assert.match(fallback, /stroke="#123456"/);
  assert.match(fallback, /stroke-width="0\.3"/);
});

test('svg: fountain fills become a linearGradient along the stored angle', () => {
  const doc = open('test');
  const objects = [...doc.objects()].filter((object) => object.fillGradient);
  assert.ok(objects.length >= 2, 'the two tiles carry fountain fills');
  const first = objects[0];
  // Corel stores the ramp angle counter-clockwise from +X in page space;
  // 306.4° is the diagonal of the 85.35 × 59.14 mm tile.
  assert.ok(Math.abs(first.fillGradient.angle - 306.411015) < 1e-6);
  assert.equal(first.fillGradient.from.k, 255);
  assert.equal(first.fillGradient.to.k, 0);
  // The flat colour stays usable for renderers that ignore the gradient.
  assert.deepEqual(first.fill, first.fillGradient.from);

  const svg = doc.toSVG();
  assertBalanced(svg);
  const defs = /<defs>([\s\S]*?)<\/defs>/.exec(svg);
  assert.ok(defs, '<defs> is emitted before the shapes');
  const gradients = [...defs[1].matchAll(
    /<linearGradient id="(grad-\d+)" gradientUnits="userSpaceOnUse" x1="([-\d.]+)" y1="([-\d.]+)" x2="([-\d.]+)" y2="([-\d.]+)">/g,
  )];
  assert.equal(gradients.length, objects.length, 'one gradient per fountain-filled object');
  // The ramp runs towards the lower right: `x` grows, `y` shrinks (Y-down SVG).
  const [, id, x1, y1, x2, y2] = gradients[0].map(Number);
  assert.ok(x2 > x1 && y2 < y1, `ramp ${x1},${y1} → ${x2},${y2} points down-right`);
  // Stop 0 is the primary colour (CMYK 0 0 0 100 → print black #373435),
  // stop 1 the secondary one (no ink → white).
  assert.match(defs[1], /<stop offset="0" stop-color="#373435"\/>/);
  assert.match(defs[1], /<stop offset="1" stop-color="#ffffff"\/>/);
  // Both tiles reference their own gradient.
  assert.ok(svg.includes(`fill="url(#grad-${first.id})"`));
  assert.equal((svg.match(/fill="url\(#grad-/g) ?? []).length, objects.length);
});

test('svg: objects are painted bottom-up by usdn', () => {
  // Corel draws the larger `usdn` on top; the object arrays arrive top-first.
  // In `re13` the cyan circle (usdn 14) covers the magenta square (usdn 13).
  const doc = open('re13_group');
  const group = [...doc.objects()].find((object) => object.kind === 'group');
  assert.deepEqual(
    group.children.map((child) => child.fill.c > 0 ? 'cyan' : 'magenta'),
    ['cyan', 'magenta'],
    'children arrive top-first',
  );
  // `re13` is saved for ISO Coated v2, so its magenta prints `#e5097f` rather
  // than the SWOP `#ec268f` (see `inkTargetsFor`).
  const svg = doc.toSVG();
  const magentaAt = svg.indexOf('fill="#e5097f"');
  const cyanAt = svg.indexOf('fill="#00a0e3"');
  assert.ok(magentaAt > 0 && cyanAt > 0);
  assert.ok(magentaAt < cyanAt, 'the square is painted before the circle');

  // The same ordering puts the orange triangle of `test.cdr` above the plate.
  const testSvg = open('test').toSVG();
  assert.ok(testSvg.indexOf('data-id="13"') < testSvg.indexOf('data-id="12"'));
});

test('svg: bitmap objects are embedded as an <image>', () => {
  const doc = open('test');
  const [plate] = doc.bitmaps();
  const object = [...doc.objects()].find((item) => item.bitmap);
  assert.ok(object, 'the plate is a bitmap object');
  assert.equal(object.bitmap.width, 2097);
  assert.equal(object.bitmap.colorSpace, 'cmyk');

  const svg = doc.toSVG();
  const images = [...svg.matchAll(/<image ([^>]*)\/>/g)];
  assert.equal(images.length, 1, 'one raster, one <image>');
  const attrs = images[0][1];
  assert.match(attrs, /preserveAspectRatio="none"/);
  assert.match(attrs, /href="data:image\/png;base64,/);
  // Placed on the object's page box: the plate is 177.5 × 93.7 mm at the bottom.
  const width = Number(/width="([-\d.]+)"/.exec(attrs)[1]);
  const height = Number(/height="([-\d.]+)"/.exec(attrs)[1]);
  assert.ok(Math.abs(width - object.bbox.width) < 0.01);
  assert.ok(Math.abs(height - object.bbox.height) < 0.01);
  // The inline PNG is a thumbnail, not the 2097 × 1107 original.
  const base64 = /base64,([^"]+)/.exec(attrs)[1];
  const png = Buffer.from(base64, 'base64');
  assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG');
  assert.ok(png.length < 600_000, `${png.length} bytes inline`);
  assert.ok(png.length > 100_000, 'the raster is actually encoded');

  // `bitmaps: false` keeps the document text-only.
  assert.doesNotMatch(doc.toSVG({ bitmaps: false }), /<image /);
});

test('svg: master page is only rendered when requested', () => {
  const doc = open('re14_layer2');
  assert.doesNotMatch(doc.toSVG(), /id="master-page"/);
  assert.match(doc.toSVG({ includeMasterPage: true }), /id="master-page"/);
});

test('svg: groups nest children with their own transforms', () => {
  // A group's `trfd` repeats where the children already are (their matrices map
  // straight onto the page), so the group carries no transform of its own —
  // re-applying it would shift the whole group by the group translation.
  const group = open('re13_group').toSVG();
  assert.match(group, /<g data-id="9">/);
  const groupBody = group.slice(group.indexOf('data-id="9"'));
  assert.ok((groupBody.match(/data-id="/g) ?? []).length >= 3);
  // The children do carry matrices, and the union of their boxes is the group box.
  const children = [...groupBody.matchAll(/data-id="(1[01])"[^>]*matrix\(([^)]+)\)/g)];
  assert.equal(children.length, 2);

  // Moving the group moves every child matrix by the same amount.
  const tx = (svg, id) => {
    const match = new RegExp(`data-id="${id}"[^>]*matrix\\([^)]*\\)`).exec(svg);
    return match[0].split(/[\s,]+/).slice(-2).map(Number)[0];
  };
  const groupX = [10, 11].map((id) => tx(group, id));
  const movedX = [10, 11].map((id) => tx(open('re24_group_moved').toSVG(), id));
  assert.ok(movedX[0] > groupX[0] && movedX[1] > groupX[1], 'translated group moved');
  assert.ok(Math.abs((movedX[0] - groupX[0]) - (movedX[1] - groupX[1])) < 1e-6, 'by one delta');
});

test('svg: standalone exporter matches CdrDocument#toSVG', () => {
  const doc = open('re10_two_shapes');
  assert.equal(documentToSvg(doc), doc.toSVG());
  assert.equal(documentToSvg(doc, { pageIndex: 1 }), doc.toSVG({ pageIndex: 1 }));
});

test('svg: a rectangle stored to the left of its origin is drawn there', () => {
  // A bare document whose object list the exporter can walk. The geometry is
  // what `colorBarR5.cdr` writes for every second colour patch: the local box
  // starts at `-w`, not at `0`, so a renderer that ignores `localX` puts the
  // patch on top of its neighbour.
  const object = {
    id: 1,
    kind: 'shape',
    name: 'Patch',
    bbox: { x: -3.9, y: -1.95, width: 3.9, height: 3.9 },
    geometry: {
      type: 'rectangle',
      localX: -3.9,
      localY: -3.9,
      localWidth: 3.9,
      localHeight: 3.9,
      width: 3.9,
      height: 3.9,
      cornerRadius: null,
    },
    transform: {
      matrix: { xx: 1, xy: 0, tx: 0, yx: 0, yy: 1, ty: 0 },
      rotationDeg: 0,
      scaleX: 1,
      scaleY: 1,
      txMm: 0,
      tyMm: 0,
    },
    fill: { space: 'cmyk', c: 100, m: 0, y: 0, k: 0 },
    fillGradient: null,
    stroke: null,
    text: null,
    bitmap: null,
    children: [],
    unknown: [],
    usdn: null,
  };
  const doc = {
    pages: [{ index: 1, size: { width: 20, height: 10 }, layers: [{ objects: [object] }] }],
    resources: { fonts: [] },
    paintByUsdn: false,
    pageSizeMm: () => ({ width: 20, height: 10 }),
    metadata: {},
  };
  const rect = documentToSvg(/** @type {any} */ (doc))
    .split('\n')
    .find((line) => line.includes('<rect data-id="1"'));
  assert.ok(rect, 'the object produced a <rect>');
  assert.match(rect, /x="-3\.9"/);
  assert.match(rect, /y="-3\.9"/);
  assert.match(rect, /width="3\.9"/);
});
