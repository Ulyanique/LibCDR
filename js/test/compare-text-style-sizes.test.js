import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { CdrDocument } from '../src/index.js';
import { inspectDocument } from '../../tools/inspect-text-style-links.mjs';
import { compareTextStyleSizes } from '../../tools/compare-text-style-sizes.mjs';

const tool = fileURLToPath(new URL('../../tools/compare-text-style-sizes.mjs', import.meta.url));
const wrap = body => `<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`;
const doc = svg => new JSDOM(svg, { contentType: 'image/svg+xml' }).window.document;
const fixture = () => ({
  tables: [{ remainingBytes: 0, styles: [{ id: 1, fontRecord: 7, parent: 2 }, { id: 2, fontRecord: 8, parent: 0 }],
    fonts: [{ id: 7, sizeRaw: 12347 }, { id: 8, sizeRaw: 84667 }] }],
  stories: [0, 1].map(offset => ({ offset, text: '40', styleId: 1, remainingBytes: 0, runCount: 1,
    characterCount: 2, twoByteCharacters: 0, styleIndices: [0], textBytes: 2, runs: [{ flags: 0, flags2: 8 }] })),
});

test('compares direct font-size multisets without conflating repeated labels', () => {
  const inventory = fixture();
  const svg = wrap('<text><tspan font-size="3.5000">\n40</tspan></text><text><tspan font-size="3.5">\n40</tspan></text>');
  const result = compareTextStyleSizes(inventory, doc(svg));
  assert.equal(result.matched, 2);
  assert.equal(result.expectedOnly, 0);
  assert.equal(result.svgOnly, 0);
  const differing = compareTextStyleSizes(inventory, doc(wrap('<text><tspan font-size="5">40</tspan></text>')));
  assert.equal(differing.expectedOnly, 2);
  assert.equal(differing.svgOnly, 1);
});

test('compares several supplied pages without treating them as a complete document', () => {
  const a = doc(wrap('<text><tspan font-size="3.5">40</tspan></text>'));
  const b = doc(wrap('<text><tspan font-size="3.5">40</tspan></text>'));
  const result = compareTextStyleSizes(fixture(), [a, b]);
  assert.equal(result.svgPages, 2);
  assert.equal(result.svgTextElements, 2);
  assert.equal(result.matched, 2);
  assert.throws(() => compareTextStyleSizes(fixture(), []), /page count/);
  assert.throws(() => compareTextStyleSizes(fixture(), [a, doc('<other/>')]), /not an SVG/);
});

test('reports unsupported stories, SVG spans, and ambiguous table IDs', () => {
  const inventory = fixture();
  inventory.stories[0].runs[0].flags2 = 32;
  inventory.stories[1].runCount = 2;
  const result = compareTextStyleSizes(inventory, doc(wrap('<text><tspan font-size="3.5">a</tspan><tspan font-size="5">b</tspan></text>')));
  assert.equal(result.uninspectedStories, 2);
  assert.equal(result.uninspectedSvgTexts, 1);
  assert.equal(result.matched, 0);
  inventory.tables[0].styles.push(inventory.tables[0].styles[0]);
  assert.throws(() => compareTextStyleSizes(inventory, doc(wrap(''))), /duplicate/);
});

test('controlled v15 sample produces five direct font records', () => {
  const bytes = readFileSync(new URL('../../samples/req06_text_sizes/req06_text_sizes_v15.cdr', import.meta.url));
  const inventory = inspectDocument(CdrDocument.open(bytes, { verifyZipCrc: true }));
  const text = ['Arial 12', 'Arial 24 Bold', 'Arial 48 Italic', 'Привет, мир!',
    'Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed consequat felis scelerisque eros mattis, eget porta sem'];
  const sizes = [12, 24, 48, 18, 14];
  const syntheticSvg = wrap(text.map((s, i) => `<text><tspan font-size="${sizes[i]}">${s}</tspan></text>`).join(''));
  const result = compareTextStyleSizes(inventory, doc(syntheticSvg));
  assert.equal(result.inspectedStories, 5);
  assert.equal(result.matched, 5);
  assert.equal(result.expectedOnly, 0);
  assert.equal(result.svgOnly, 0);
});

test('CLI accepts distinct pages but refuses a repeated path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'libcdr-text-pages-'));
  try {
    const json = join(dir, 'inventory.json'), a = join(dir, 'a.svg'), b = join(dir, 'b.svg');
    writeFileSync(json, JSON.stringify(fixture()));
    const svg = wrap('<text><tspan font-size="3.5">40</tspan></text>');
    writeFileSync(a, svg); writeFileSync(b, svg);
    const run = (...paths) => spawnSync(process.execPath, [tool, json, ...paths], { encoding: 'utf8' });
    const ok = run(a, b);
    assert.equal(ok.status, 0, ok.stderr);
    const output = JSON.parse(ok.stdout);
    assert.equal(output.svgPages, 2);
    assert.equal(output.matched, 2);
    const duplicate = run(a, a);
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /duplicate SVG path/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI rejects a DOCTYPE before XML parsing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'libcdr-text-compare-'));
  try {
    const json = join(dir, 'inventory.json'), svg = join(dir, 'oracle.svg');
    writeFileSync(json, JSON.stringify(fixture()));
    writeFileSync(svg, '<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>');
    const result = spawnSync(process.execPath, [tool, json, svg], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /DOCTYPE/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
