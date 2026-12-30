import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { CdrDocument } from '../src/index.js';
import { inspectModernDocument } from '../../tools/inspect-modern-text-styles.mjs';
import { compareModernSegments } from '../../tools/compare-modern-text-segments.mjs';

const script = fileURLToPath(new URL('../../tools/compare-modern-text-segments.mjs', import.meta.url));
const wrap = body => `<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`;
const doc = body => new JSDOM(wrap(body), { contentType: 'image/svg+xml' }).window.document;
const simple = () => ({ stories: [{ status: 'inspected', chunkOffset: 42, characterCount: 3,
  descriptorText: { status: 'candidate', text: 'A\rB' }, baseStyle: { sizeRaw: '42333' },
  runCount: 2, runs: [{ key: 0, override: null }, { key: 2, override: { sizeRaw: '84667' } }],
  segmentCount: 2, keySegmentsTruncated: false,
  keySegments: [{ key: 0, startUnit: 0, unitCount: 2 }, { key: 2, startUnit: 2, unitCount: 1 }] }] });
const svg = '<text><tspan font-size="12">\nA\n</tspan><tspan font-size="24">\nB</tspan></text>';

test('compares candidate text and size by UTF-16 unit, including line-ending normalization', () => {
  const report = compareModernSegments(simple(), doc(svg), 42);
  assert.equal(report.status, 'compared');
  assert.equal(report.units, 3);
  assert.equal(report.matchingUnits, 3);
  assert.equal(report.mismatches, 0);
  const different = compareModernSegments(simple(), doc(svg.replace('font-size="24"', 'font-size="30"')), 42);
  assert.equal(different.mismatches, 1);
  assert.deepEqual(different.examples, [{ unitOffset: 2, expectedSizePt: 24, svgSizePt: 30 }]);
});

test('font-family comparison is independent, exact, and unresolved if a family is missing', () => {
  const input = simple();
  input.stories[0].baseStyle.font = 'First';
  input.stories[0].runs[1].override.font = 'Second';
  const page = '<text><tspan font-size="12" font-family="First">\nA\n</tspan><tspan font-size="24" font-family="Second">\nB</tspan></text>';
  const report = compareModernSegments(input, doc(page), 42);
  assert.equal(report.familyComparison.status, 'compared');
  assert.equal(report.familyComparison.matchingUnits, 3);
  const mismatch = compareModernSegments(input, doc(page.replace('font-family="Second"', 'font-family="Other"')), 42);
  assert.deepEqual(mismatch.familyComparison.examples, [{ unitOffset: 2, expectedFamily: 'Second', svgFamily: 'Other' }]);
  assert.equal(mismatch.familyComparison.mismatches, 1);
  assert.equal(compareModernSegments(input, doc(page.replace(' font-family="Second"', '')), 42).familyComparison.status, 'unresolved');
  delete input.stories[0].runs[1].override.font;
  delete input.stories[0].baseStyle.font;
  const missing = compareModernSegments(input, doc(page), 42);
  assert.equal(missing.status, 'compared', 'font ambiguity does not hide an independently valid size comparison');
  assert.equal(missing.familyComparison.status, 'unresolved');
});

test('RGB fill comparison is independent and rejects missing or unsupported fills', () => {
  const input = simple();
  input.stories[0].baseStyle.fill = { status: 'rgb', color: '#000066' };
  input.stories[0].runs[1].override.fill = { status: 'rgb', color: '#ff0000' };
  const page = '<text><tspan font-size="12" fill="#000066">\nA\n</tspan><tspan font-size="24" fill="#FF0000">\nB</tspan></text>';
  const report = compareModernSegments(input, doc(page), 42);
  assert.equal(report.colorComparison.status, 'compared');
  assert.equal(report.colorComparison.matchingUnits, 3);
  const mismatch = compareModernSegments(input, doc(page.replace('#FF0000', '#000000')), 42);
  assert.deepEqual(mismatch.colorComparison.examples, [{ unitOffset: 2, expectedColor: '#ff0000', svgColor: '#000000' }]);
  assert.equal(compareModernSegments(input, doc(page.replace(' fill="#FF0000"', '')), 42).colorComparison.status, 'unresolved');
  input.stories[0].runs[1].override.fill = { status: 'unsupported', color: null };
  const unsupported = compareModernSegments(input, doc(page), 42);
  assert.equal(unsupported.status, 'compared');
  assert.equal(unsupported.colorComparison.status, 'unresolved');
});

test('half-point hypothesis is separate and uses unrounded raw sizes', () => {
  const data = simple();
  data.stories[0].baseStyle.sizeRaw = '28075';
  const page = doc('<text><tspan font-size="8">\nA\n</tspan><tspan font-size="24">\nB</tspan></text>');
  const report = compareModernSegments(data, page, 42);
  assert.equal(report.mismatches, 2);
  assert.equal(report.halfPointHypothesis.mismatches, 0);
  data.stories[0].baseStyle.sizeRaw = '43215'; // 12.249921... pt, below the half-point threshold
  const boundary = compareModernSegments(data, doc('<text><tspan font-size="12">\nA\n</tspan><tspan font-size="24">\nB</tspan></text>'), 42);
  assert.equal(boundary.examples[0].expectedSizePt, 12.25);
  assert.equal(boundary.halfPointHypothesis.mismatches, 0);
});

test('unit offsets handle surrogate pairs and mismatch examples are bounded', () => {
  const data = simple();
  const story = data.stories[0];
  story.descriptorText.text = '😀' + 'A'.repeat(30);
  story.characterCount = story.descriptorText.text.length;
  story.segmentCount = 1;
  story.keySegments = [{ key: 0, startUnit: 0, unitCount: story.characterCount }];
  const result = compareModernSegments(data, doc(`<text><tspan font-size="24">\n${story.descriptorText.text}</tspan></text>`), 42);
  assert.equal(result.units, 32);
  assert.equal(result.mismatches, 32);
  assert.equal(result.examples.length, 20);
  assert.equal(result.examplesTruncated, true);
  assert.equal(result.examples[1].unitOffset, 1);
});

test('refuses unsupported or incomplete hypotheses and ambiguous matches', () => {
  /** @type {Array<[(data: any) => void, RegExp]>} */
  const cases = [
    [data => { data.stories[0].status = 'probed'; }, /not inspected/],
    [data => { data.stories[0].keySegmentsTruncated = true; }, /incomplete segments/],
    [data => { data.stories[0].keySegments[1].startUnit = 1; }, /segment coverage/],
    [data => { data.stories[0].keySegments[1].key = 4; }, /unknown key/],
    [data => { data.stories[0].runs[1].key = 0; }, /duplicate run/],
    [data => { data.stories[0].runs[1].override.sizeRaw = 'bogus'; }, /invalid size/],
    [data => { data.stories[0].descriptorText.text = 'A\r\nB'; data.stories[0].characterCount = 4; }, /CRLF/],
    [data => { data.stories.push({ ...data.stories[0], chunkOffset: 43 }); }, /not unique/],
  ];
  for (const [mutate, reason] of cases) {
    const data = simple(); mutate(data);
    const result = compareModernSegments(data, doc(svg), 42);
    assert.equal(result.status, 'unresolved');
    assert.match(result.reason, reason);
  }
  assert.match(compareModernSegments(simple(), doc(svg + svg), 42).reason, /ambiguous/);
  assert.match(compareModernSegments(simple(), doc('<text>direct</text>' + svg), 42).reason, /unsupported/);
  assert.match(compareModernSegments(simple(), doc('<text><tspan font-size="12px">A</tspan></text>'), 42).reason, /unsupported/);
  assert.match(compareModernSegments(simple(), doc(''), 42).reason, /missing or ambiguous/);
  assert.match(compareModernSegments(simple(), doc(svg), 99).reason, /missing or ambiguous/);
});

test('controlled real backup compares with synthetic SVG segments without changing the model', () => {
  const bytes = readFileSync(new URL('../../samples/req06_text_sizes/Резервная_копия_req06_text_sizes_v21.cdr', import.meta.url));
  const cdr = CdrDocument.open(bytes, { verifyZipCrc: true });
  const before = cdr.toSVG({ pageIndex: 1 });
  const inventory = inspectModernDocument(cdr);
  const text = '<text><tspan font-size="12">\nArial 12\n</tspan><tspan font-size="24">\nArial 24 Bold</tspan>' +
    '<tspan font-size="12">\n\n</tspan><tspan font-size="48">\nArial 48 Italic</tspan>' +
    '<tspan font-size="12">\n\n</tspan><tspan font-size="18">\nПривет, мир!</tspan></text>';
  const report = compareModernSegments(inventory, doc(text), 3840);
  assert.equal(report.status, 'compared');
  assert.equal(report.matchingUnits, 51);
  assert.equal(report.mismatches, 0);
  assert.equal(cdr.toSVG({ pageIndex: 1 }), before);
});

test('CLI reports unresolved status, rejects XML doctype, and compares inputs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'libcdr-segments-'));
  try {
    const input = join(dir, 'in.json'), page = join(dir, 'page.svg');
    writeFileSync(input, JSON.stringify(simple()));
    writeFileSync(page, wrap(svg));
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    const ok = run(input, page, '42');
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).matchingUnits, 3);
    const missing = run(input, page, '99');
    assert.notEqual(missing.status, 0);
    assert.equal(JSON.parse(missing.stdout).status, 'unresolved');
    writeFileSync(page, '<!DOCTYPE svg>' + wrap(svg));
    const bad = run(input, page, '42');
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /DOCTYPE/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
